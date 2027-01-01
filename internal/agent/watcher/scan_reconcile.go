package watcher

import (
	"context"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

type preparedDiscoveredRecord struct {
	rec                  adapters.SessionRecord
	rawAdapterStatus     string
	rawAdapterUpdatedAt  int64
	key                  string
	hadPrevBefore        bool
	hasOverlay           bool
	hasLiveError         bool
	isRunning            bool
	isBot                bool
	everRemote           bool
	createdRemotely      bool
	nativeTakeoverPaneID string
	effectiveAutomated   bool
}

func preferDiscoveredRecord(candidate, existing adapters.SessionRecord) bool {
	if candidate.IsAutomated != existing.IsAutomated {
		return !candidate.IsAutomated
	}
	candPrimary := strings.TrimSpace(candidate.AppDataDir) == ""
	existPrimary := strings.TrimSpace(existing.AppDataDir) == ""
	if candPrimary != existPrimary {
		return candPrimary
	}
	if candidate.UpdatedAt != existing.UpdatedAt {
		return candidate.UpdatedAt > existing.UpdatedAt
	}
	if candidate.LatestAssistantSeq != existing.LatestAssistantSeq {
		return candidate.LatestAssistantSeq > existing.LatestAssistantSeq
	}
	if candidate.LatestUserSeq != existing.LatestUserSeq {
		return candidate.LatestUserSeq > existing.LatestUserSeq
	}
	candHasPath := strings.TrimSpace(candidate.FilePath) != ""
	existHasPath := strings.TrimSpace(existing.FilePath) != ""
	if candHasPath != existHasPath {
		return candHasPath
	}
	return candidate.FilePath < existing.FilePath
}

func (m *Manager) dedupeDiscoveredRecords(recs []adapters.SessionRecord) []adapters.SessionRecord {
	if len(recs) <= 1 {
		return recs
	}
	indexByKey := make(map[string]int, len(recs))
	out := make([]adapters.SessionRecord, 0, len(recs))
	for _, rec := range recs {
		key := m.runs.Key(rec.AgentType, rec.SessionID)
		if idx, exists := indexByKey[key]; exists {
			if preferDiscoveredRecord(rec, out[idx]) {
				out[idx] = rec
			}
			continue
		}
		indexByKey[key] = len(out)
		out = append(out, rec)
	}
	return out
}

func (m *Manager) prepareAdapterRecords(
	ctx context.Context,
	recs []adapters.SessionRecord,
	initialBaseline bool,
	seen map[string]struct{},
) ([]preparedDiscoveredRecord, bool) {
	// Deduplicate allowed records per (agentType, sessionID) before mutating state.db
	// or emitting events so colliding files from any adapter cannot thrash unread cursors.
	allowedRecs := make([]adapters.SessionRecord, 0, len(recs))
	for _, rec := range recs {
		if ctx.Err() != nil {
			return nil, false
		}
		if !m.isSessionPathAllowed(rec.AgentType, rec.SessionID, rec.ProjectPath) {
			continue
		}
		allowedRecs = append(allowedRecs, rec)
	}
	dedupedRecs := m.dedupeDiscoveredRecords(allowedRecs)

	prepared := make([]preparedDiscoveredRecord, 0, len(dedupedRecs))
	for _, rec := range dedupedRecs {
		if ctx.Err() != nil {
			return nil, false
		}
		rawAdapterStatus := rec.Status
		rawAdapterUpdatedAt := rec.UpdatedAt
		key := m.runs.Key(rec.AgentType, rec.SessionID)
		seen[key] = struct{}{}

		m.mu.RLock()
		_, hadPrevBefore := m.sessions[key]
		wasChildAuto := m.childAutomated[key]
		m.mu.RUnlock()

		if !initialBaseline && !hadPrevBefore && rec.AppDataDir == "" {
			if matched := m.correlatePendingCreate(rec); matched {
				if m.state != nil {
					_ = m.state.MarkCreatedRemotely(rec.AgentType, rec.SessionID)
				}
			}
		}

		var everRemote, createdRemotely bool
		var takeoverPaneID string
		var dismissedErrorAt int64
		if m.state != nil {
			if existingSt, getErr := m.state.Get(rec.AgentType, rec.SessionID); getErr == nil && existingSt != nil {
				everRemote = existingSt.EverRemote
				createdRemotely = existingSt.CreatedRemotely
				takeoverPaneID = existingSt.NativeTakeoverPaneID
				dismissedErrorAt = existingSt.DismissedErrorAt
			}
		}
		if rec.Status == "error" && isErrorDismissed(rec.LastErrorAt, rec.UpdatedAt, dismissedErrorAt) {
			rec.Status = "idle"
			rec.LastError = ""
			rec.LastErrorAt = 0
		}
		isBot := m.isBotOrInternalSession(rec.AgentType, rec.SessionID, rec.ProjectPath)
		effectiveAutomated := (rec.IsAutomated || wasChildAuto) && !everRemote
		var ov runtime.SessionOverlay
		var hasOverlay bool
		if rt := m.runtimeMgr(); rt != nil {
			ov, hasOverlay = rt.OverlaySummary(rec.AgentType, rec.SessionID)
			// If an external isolated host (e.g. Orca) started a newer turn on disk while Hydra
			// still held a stale idle handle, release Hydra's idle handle and honor disk "running".
			if rec.AppDataDir != "" && hasOverlay && ov.Status == "idle" && rec.Status == "running" && rec.UpdatedAt > ov.LastActivityAt {
				rt.CloseSession(ctx, rec.AgentType, rec.SessionID)
				hasOverlay = false
			}
		}
		isRunning := m.isSessionRunning(rec.AgentType, rec.SessionID)
		hasLiveError, effectiveAutomated := m.resolvePreparedSessionStatus(
			key, &rec, rawAdapterStatus, rawAdapterUpdatedAt, ov, hasOverlay, isRunning, effectiveAutomated,
		)
		if isBot {
			effectiveAutomated = true
		}
		prepared = append(prepared, preparedDiscoveredRecord{
			rec:                  rec,
			rawAdapterStatus:     rawAdapterStatus,
			rawAdapterUpdatedAt:  rawAdapterUpdatedAt,
			key:                  key,
			hadPrevBefore:        hadPrevBefore,
			hasOverlay:           hasOverlay,
			hasLiveError:         hasLiveError,
			isRunning:            isRunning,
			isBot:                isBot,
			everRemote:           everRemote,
			createdRemotely:      createdRemotely,
			nativeTakeoverPaneID: takeoverPaneID,
			effectiveAutomated:   effectiveAutomated,
		})
	}
	return prepared, true
}

func (m *Manager) resolvePreparedSessionStatus(
	key string,
	rec *adapters.SessionRecord,
	rawAdapterStatus string,
	rawAdapterUpdatedAt int64,
	ov runtime.SessionOverlay,
	hasOverlay bool,
	isRunning bool,
	effectiveAutomated bool,
) (bool, bool) {
	hasLiveError := false
	switch {
	case hasOverlay:
		switch ov.Status {
		case "running", "waiting_input":
			rec.Status = ov.Status
			rec.LastError = ""
			rec.LastErrorAt = 0
			effectiveAutomated = false
			m.clearStaleRunning(key)
			m.ClearNativeTurnError(rec.AgentType, rec.SessionID)
		case "error":
			rec.Status = "error"
			hasLiveError = true
			if ov.LastError != "" {
				rec.LastError = ov.LastError
				rec.LastErrorAt = ov.LastErrorAt
			}
		case "idle":
			if clidesc.HasBackgroundRunState(rec.AgentType) &&
				rawAdapterStatus == "running" &&
				m.isBackgroundRunningFresh(key, rawAdapterUpdatedAt, ov.LastTurnStartedAt) {
				rec.Status = "running"
				rec.LastError = ""
				rec.LastErrorAt = 0
				m.clearStaleRunning(key)
				m.ClearNativeTurnError(rec.AgentType, rec.SessionID)
			} else if ov.HasExecutedTurn {
				rec.Status = "idle"
				rec.LastError = ""
				rec.LastErrorAt = 0
				m.clearStaleRunning(key)
				m.ClearNativeTurnError(rec.AgentType, rec.SessionID)
			} else {
				if rec.Status == "running" {
					rec.Status = "idle"
				}
				m.mu.Lock()
				hasLiveError = m.applyNativeErrorLocked(key, rec)
				m.mu.Unlock()
			}
		default:
			if ov.Status != "" {
				rec.Status = ov.Status
			}
		}
	case isRunning:
		rec.Status = "running"
		rec.LastError = ""
		rec.LastErrorAt = 0
		effectiveAutomated = false
		m.clearStaleRunning(key)
		m.ClearNativeTurnError(rec.AgentType, rec.SessionID)
	default:
		m.mu.Lock()
		if sup, suppressed := m.staleRunning[key]; suppressed {
			if rec.Status != "running" || rec.UpdatedAt > sup.untilUnix {
				delete(m.staleRunning, key)
			} else {
				rec.Status = sup.status
			}
		}
		hasLiveError = m.applyNativeErrorLocked(key, rec)
		m.mu.Unlock()
	}
	return hasLiveError, effectiveAutomated
}

func (m *Manager) reconcileScannedSession(
	ctx context.Context,
	item preparedDiscoveredRecord,
	matchedPane *tmux.PaneInfo,
	defaultMode string,
	initialBaseline bool,
	activeRuntimePaths []string,
) {
	rec := item.rec
	key := item.key
	effectiveAutomated := item.effectiveAutomated
	if !initialBaseline && !item.hadPrevBefore && rec.AppDataDir == "" && !item.isBot && !item.everRemote && !item.createdRemotely && !item.hasOverlay && !item.isRunning && matchedPane == nil {
		if matchesAnyActiveRuntimePath(activeRuntimePaths, rec.ProjectPath) {
			m.mu.Lock()
			m.childAutomated[key] = true
			m.mu.Unlock()
			effectiveAutomated = true
		}
	}
	mode := defaultMode
	if matchedPane != nil {
		mode = "local_tmux"
	}

	suppressUnread := initialBaseline || effectiveAutomated
	st, hasNewContent, err := m.state.SyncSessionBaselineOrUpdate(
		rec.AgentType, rec.SessionID,
		rec.LatestAssistantSeq, rec.LatestAssistantMarkdown,
		rec.LatestUserSeq, suppressUnread,
		clidesc.ParserVersion(rec.AgentType),
	)
	if err != nil {
		return
	}
	if !item.hasLiveError && rec.Status == "error" && isErrorDismissed(rec.LastErrorAt, rec.UpdatedAt, st.DismissedErrorAt) {
		rec.Status = "idle"
		rec.LastError = ""
		rec.LastErrorAt = 0
	}

	hasUnread := st.HasUnread() && !effectiveAutomated && rec.Status != "running" && rec.Status != "waiting_input"
	if !hasUnread {
		m.cancelGraceTimer(key)
	}

	var pendingDiskUserCount int
	var pendingHasDiskMsgs bool
	var pendingMergedUserSeq int64
	checkPending := m.hasPendingUserMessages(key)
	if checkPending {
		var prefixLen, prefixUserCount int
		if st.HistoryPrefixJSON != "" {
			prefix := parseHistoryPrefix(st.HistoryPrefixJSON)
			prefixLen = len(prefix)
			prefixUserCount = countUserMessages(prefix)
		}
		if len(rec.Messages) > 0 {
			pendingHasDiskMsgs = true
			pendingDiskUserCount = prefixUserCount + countUserMessages(rec.Messages)
		} else if rec.UserMessageCount > 0 {
			pendingHasDiskMsgs = true
			pendingDiskUserCount = prefixUserCount + rec.UserMessageCount
		} else if rec.LatestUserSeq > 0 {
			pendingMergedUserSeq = int64(prefixLen) + rec.LatestUserSeq
		}
	}

	m.mu.Lock()
	pendingEvicted := false
	if checkPending {
		pendingEvicted = m.reconcilePendingUserMessagesLocked(
			key,
			pendingDiskUserCount,
			pendingHasDiskMsgs,
			pendingMergedUserSeq,
			m.now(),
		)
	}
	prev, hadPrev := m.sessions[key]
	evaluatedSeq := prev.evaluatedSeq
	evaluatedHash := prev.evaluatedHash
	if initialBaseline || effectiveAutomated || st.LastContentSeq < evaluatedSeq {
		evaluatedSeq = st.LastContentSeq
		evaluatedHash = st.LastContentHash
	}
	turnProgressed := st.LastContentSeq > evaluatedSeq ||
		(st.LastContentSeq > 0 && st.LastContentSeq == evaluatedSeq && st.LastContentHash != evaluatedHash)
	shouldEvaluateTurn := !initialBaseline &&
		!effectiveAutomated &&
		rec.Status == "idle" &&
		hasUnread &&
		(hasNewContent || (hadPrev && (prev.rec.Status == "running" || prev.rec.Status == "waiting_input" || prev.pendingTurnEval))) &&
		turnProgressed
	if shouldEvaluateTurn {
		evaluatedSeq = st.LastContentSeq
		evaluatedHash = st.LastContentHash
	}

	bgSettled := hadPrev &&
		clidesc.HasBackgroundRunState(rec.AgentType) &&
		prev.rawAdapterStatus == "running" &&
		item.rawAdapterStatus != "running"

	cs := cachedSession{
		rec:                 rec,
		rawAdapterStatus:    item.rawAdapterStatus,
		rawAdapterUpdatedAt: item.rawAdapterUpdatedAt,
		mode:                mode,
		pane:                matchedPane,
		hasUnread:           hasUnread,
		isBot:               item.isBot,
		effectiveAutomated:  effectiveAutomated,
		createdRemotely:     item.createdRemotely,
		evaluatedSeq:        evaluatedSeq,
		evaluatedHash:       evaluatedHash,
		contentHash:         st.LastContentHash,
	}
	if matchedPane != nil {
		cs.paneID = matchedPane.PaneID
	}
	m.sessions[key] = cs
	m.mu.Unlock()

	if !initialBaseline && bgSettled {
		m.onAdapterBackgroundIdle(ctx, rec.AgentType, rec.SessionID)
	}

	if !initialBaseline {
		statusChanged := !hadPrev || prev.rec.Status != rec.Status
		errChanged := hadPrev && (prev.rec.LastError != rec.LastError || prev.rec.LastErrorAt != rec.LastErrorAt)
		unreadChanged := hadPrev && prev.hasUnread != hasUnread
		modeChanged := hadPrev && (prev.mode != mode || prev.paneID != cs.paneID)
		userChanged := hadPrev && prev.rec.LatestUserSeq != rec.LatestUserSeq
		hashChanged := hadPrev && prev.contentHash != st.LastContentHash
		botOrAutoChanged := hadPrev && (prev.isBot != item.isBot || prev.effectiveAutomated != effectiveAutomated)
		if hasNewContent || statusChanged || errChanged || unreadChanged || modeChanged || userChanged || hashChanged || botOrAutoChanged || pendingEvicted {
			m.emitSessionUpdated(ctx, cs, &st)
		}
		if shouldEvaluateTurn {
			m.handleTurnCompleted(ctx, cs, st)
		}
	}
}

// pruneMissingSessions removes cached sessions that disappeared from disk for
// adapters that succeeded in the current scan (unless currently running in RunManager).
func (m *Manager) pruneMissingSessions(ctx context.Context, succeededAdapters map[string]bool, seen map[string]struct{}) {
	var prunedKeys []string
	m.mu.Lock()
	for key, cs := range m.sessions {
		if !succeededAdapters[cs.rec.AgentType] {
			continue
		}
		if _, ok := seen[key]; ok {
			continue
		}
		if m.isSessionRunning(cs.rec.AgentType, cs.rec.SessionID) {
			continue
		}
		delete(m.sessions, key)
		delete(m.staleRunning, key)
		delete(m.nativeErrors, key)
		delete(m.childAutomated, key)
		delete(m.pendingUserMsgs, key)
		delete(m.lastNativeTurnEndedAt, key)
		prunedKeys = append(prunedKeys, key)
	}
	m.mu.Unlock()

	for _, key := range prunedKeys {
		m.cancelGraceTimer(key)
		m.clearPromptQueueByKey(ctx, key, "", "")
	}
	m.prunePendingCreates()
}
