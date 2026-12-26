package watcher

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

func parseAdapterSessionMetadata(a adapters.AgentAdapter, filePath string) (*adapters.SessionRecord, error) {
	if mp, ok := a.(adapters.MetadataParser); ok {
		return mp.ParseSessionMetadata(filePath)
	}
	return a.ParseSessionFile(filePath)
}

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

// ScanSessionNow performs a targeted, single-session transcript rescan bounded to 1 second
// so turn-end projection handoff observes fresh disk watermarks before releasing activeTurn.
func (m *Manager) ScanSessionNow(ctx context.Context, agentType, sessionID string) {
	if m.isStopping() {
		return
	}
	adapter, ok := m.enabledAdapters()[agentType]
	if !ok || adapter == nil {
		return
	}
	if ctx == nil {
		ctx = m.baseCtx
		if ctx == nil {
			ctx = context.Background()
		}
	}
	scanCtx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if scanCtx.Err() != nil {
		return
	}

	// Per [W2-3], ScanSessionNow bypasses any stale tmux cache.
	m.invalidateTmuxCache()

	key := m.runs.Key(agentType, sessionID)
	m.mu.RLock()
	cs, hasCached := m.sessions[key]
	m.mu.RUnlock()

	if hasCached && !clidesc.HasBackgroundRunState(agentType) && strings.TrimSpace(cs.rec.FilePath) != "" && adapters.IsUnderAnyRoot(cs.rec.FilePath, adapter.WatchRoots()) {
		rec, err := parseAdapterSessionMetadata(adapter, cs.rec.FilePath)
		if err == nil && rec != nil {
			m.mu.Lock()
			if cur, exists := m.sessions[key]; exists {
				if rec.LatestAssistantSeq > cur.rec.LatestAssistantSeq {
					cur.rec.LatestAssistantSeq = rec.LatestAssistantSeq
				}
				if rec.LatestUserSeq > cur.rec.LatestUserSeq {
					cur.rec.LatestUserSeq = rec.LatestUserSeq
				}
				if rec.LatestAssistantMarkdown != "" {
					cur.rec.LatestAssistantMarkdown = rec.LatestAssistantMarkdown
				}
				if rec.UpdatedAt > cur.rec.UpdatedAt {
					cur.rec.UpdatedAt = rec.UpdatedAt
				}
				if rec.Title != "" && cur.rec.Title == "" {
					cur.rec.Title = rec.Title
				}
				m.sessions[key] = cur
			}
			m.mu.Unlock()
		}
		return
	}

	// Fallback for newly created sessions not yet cached or adapters with out-of-band
	// background run state (e.g. agy conversation_summaries.db): bounded single-adapter discover.
	discoverRoots := append([]string(nil), m.currentConfig().AllowedRoots...)
	m.lifeMu.Lock()
	wtDirs := m.managedWorktreeDirsLocked()
	m.lifeMu.Unlock()
	discoverCtx := adapters.WithManagedWorktreeDirs(scanCtx, wtDirs)
	recs, err := adapter.Discover(discoverCtx, discoverRoots)
	if err != nil {
		return
	}
	var best adapters.SessionRecord
	found := false
	for _, rec := range recs {
		if rec.SessionID != sessionID {
			continue
		}
		if !m.isSessionPathAllowed(rec.AgentType, rec.SessionID, rec.ProjectPath) {
			continue
		}
		if !found || preferDiscoveredRecord(rec, best) {
			best = rec
			found = true
		}
	}
	if !found {
		return
	}
	rec := best
	bgSettled := false
	m.mu.Lock()
	if cur, exists := m.sessions[key]; exists {
		prevRawStatus := cur.rawAdapterStatus
		wasSynthetic := strings.TrimSpace(cur.rec.FilePath) == ""
		if rec.FilePath != "" {
			cur.rec.FilePath = rec.FilePath
		}
		cur.rawAdapterStatus = rec.Status
		cur.rawAdapterUpdatedAt = rec.UpdatedAt
		if clidesc.HasBackgroundRunState(agentType) && prevRawStatus == "running" && rec.Status != "running" {
			bgSettled = true
		}
		if wasSynthetic && strings.TrimSpace(rec.FilePath) != "" {
			cur.rec.LatestAssistantSeq = rec.LatestAssistantSeq
			cur.rec.LatestUserSeq = rec.LatestUserSeq
		} else {
			if rec.LatestAssistantSeq > cur.rec.LatestAssistantSeq {
				cur.rec.LatestAssistantSeq = rec.LatestAssistantSeq
			}
			if rec.LatestUserSeq > cur.rec.LatestUserSeq {
				cur.rec.LatestUserSeq = rec.LatestUserSeq
			}
		}
		if rec.LatestAssistantMarkdown != "" {
			cur.rec.LatestAssistantMarkdown = rec.LatestAssistantMarkdown
		}
		if rec.UpdatedAt > cur.rec.UpdatedAt {
			cur.rec.UpdatedAt = rec.UpdatedAt
		}
		m.sessions[key] = cur
	} else {
		m.sessions[key] = cachedSession{
			rec:                 rec,
			rawAdapterStatus:    rec.Status,
			rawAdapterUpdatedAt: rec.UpdatedAt,
			mode:                "native",
		}
	}
	m.mu.Unlock()
	if bgSettled {
		m.onAdapterBackgroundIdle(ctx, agentType, sessionID)
	}
}

// TriggerScan runs a non-baseline discovery scan (e.g. immediately after a native turn completes).
func (m *Manager) TriggerScan(ctx context.Context) {
	if m.isStopping() {
		return
	}
	if ctx == nil {
		ctx = m.baseCtx
		if ctx == nil {
			ctx = context.Background()
		}
	}
	if ctx.Err() != nil {
		return
	}
	// Per [W2-3], explicit TriggerScan invalidates cached tmux state.
	m.invalidateTmuxCache()
	m.scanAll(ctx, false)
}

// scanDirty performs an event-driven targeted incremental refresh for fsnotify dirty paths.
// Known transcript writes re-parse ONLY the single modified file (via byte-offset tail)
// without walking directories, invoking tmux/ps, or touching unrelated adapters.
// Unknown/new files or index/summary DB updates scope Discover() strictly to affected adapters.
func (m *Manager) scanDirty(ctx context.Context, dirtyPaths []string) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !m.acquireScanLock(ctx) {
		return
	}
	defer m.releaseScanLock()
	if !m.isBaselined() {
		m.scanAllLocked(ctx, true)
		if ctx.Err() == nil {
			m.markBaselined()
		}
		return
	}
	m.scanDirtyLocked(ctx, dirtyPaths)
}

func (m *Manager) scanDirtyLocked(ctx context.Context, dirtyPaths []string) {
	if len(dirtyPaths) == 0 {
		m.scanAllLocked(ctx, false)
		return
	}

	// Build fast lookup from cleaned transcript FilePath -> cachedSession.
	m.mu.RLock()
	byFile := make(map[string]cachedSession, len(m.sessions))
	for _, cs := range m.sessions {
		if fp := strings.TrimSpace(cs.rec.FilePath); fp != "" {
			byFile[filepath.Clean(fp)] = cs
		}
	}
	m.mu.RUnlock()

	// Precompute extra watch file filters per adapter so DB/WAL writes map directly
	// to scoped adapter Discover.
	adapterExtraFilters := make(map[string]map[string]map[string]struct{})
	for name, a := range m.enabledAdapters() {
		if provider, ok := a.(adapters.ExtraWatchFilesProvider); ok {
			if ef := provider.ExtraWatchFiles(); len(ef) > 0 {
				adapterExtraFilters[name] = buildExtraParentFilters(ef)
			}
		}
	}

	discoverAdapters := make(map[string]adapters.AgentAdapter)
	targeted := make(map[string]cachedSession) // clean FilePath -> previous cachedSession

	for _, rawPath := range dirtyPaths {
		if ctx.Err() != nil {
			return
		}
		cleanPath := filepath.Clean(rawPath)

		// 1. Check extra watch files (e.g. agy conversation_summaries.db / -wal).
		matchedExtra := false
		for name, filter := range adapterExtraFilters {
			if matchesExtraWatchEvent(cleanPath, filter) {
				discoverAdapters[name] = m.enabledAdapters()[name]
				matchedExtra = true
			}
		}
		if matchedExtra {
			continue
		}

		// 2. Direct hit on a known cached transcript file (or sibling transcript_full.jsonl).
		if cs, ok := byFile[cleanPath]; ok {
			if _, exists := m.enabledAdapters()[cs.rec.AgentType]; exists {
				targeted[cleanPath] = cs
				continue
			}
		}
		if filepath.Base(cleanPath) == "transcript_full.jsonl" {
			sibling := filepath.Join(filepath.Dir(cleanPath), "transcript.jsonl")
			if cs, ok := byFile[sibling]; ok {
				if _, exists := m.enabledAdapters()[cs.rec.AgentType]; exists {
					targeted[sibling] = cs
					continue
				}
			}
		}

		// 3. Unknown/new file or index file under an adapter's WatchRoots -> scoped Discover for that adapter.
		for name, a := range m.enabledAdapters() {
			roots := a.WatchRoots()
			cleanRoots := make([]string, 0, len(roots))
			for _, r := range roots {
				if trimmed := strings.TrimSpace(r); trimmed != "" {
					cleanRoots = append(cleanRoots, filepath.Clean(trimmed))
				}
			}
			if _, under := minDepthUnderRoots(cleanPath, cleanRoots); under {
				discoverAdapters[name] = a
			}
		}
	}

	if len(targeted) == 0 && len(discoverAdapters) == 0 {
		return
	}

	activeRuntimePaths := m.collectActiveRuntimePaths()
	rt := m.runtimeMgr()

	// Fast path: targeted single-file incremental refresh (0 WalkDir, 0 tmux/ps forks).
	for fp, prevCS := range targeted {
		if ctx.Err() != nil {
			return
		}
		agentType := prevCS.rec.AgentType
		if _, fullAdapter := discoverAdapters[agentType]; fullAdapter {
			continue
		}
		a := m.enabledAdapters()[agentType]
		if a == nil {
			continue
		}
		// Security guard: before fast-path single-file parsing, verify fp is still a
		// non-symlink regular file confined to this adapter's WatchRoots. If not (e.g.
		// replaced at runtime with a symlink escaping WatchRoots), invalidate caches
		// and fall back to scoped Discover so pruneMissingSessions evicts the session.
		lInfo, lErr := os.Lstat(fp)
		if lErr != nil || lInfo.Mode()&os.ModeSymlink != 0 || !lInfo.Mode().IsRegular() || !adapters.IsUnderAnyRoot(fp, a.WatchRoots()) {
			if inv, ok := a.(adapters.CacheInvalidator); ok {
				inv.InvalidateCaches()
			}
			discoverAdapters[agentType] = a
			continue
		}
		rec, err := parseAdapterSessionMetadata(a, fp)
		if err != nil || rec == nil {
			// File removed, replaced with symlink, or unreadable: fall back to scoped adapter Discover.
			if inv, ok := a.(adapters.CacheInvalidator); ok {
				inv.InvalidateCaches()
			}
			discoverAdapters[agentType] = a
			continue
		}
		// Preserve summary-DB / external-source metadata overlay that lives outside the JSONL file.
		if rec.SessionID == "" {
			rec.SessionID = prevCS.rec.SessionID
		}
		if strings.TrimSpace(rec.ProjectPath) == "" {
			rec.ProjectPath = prevCS.rec.ProjectPath
		}
		if prevCS.rec.Title != "" && (clidesc.HasBackgroundRunState(agentType) || rec.Title == "") {
			rec.Title = prevCS.rec.Title
		}
		if prevCS.rec.AppDataDir != "" && rec.AppDataDir == "" {
			rec.AppDataDir = prevCS.rec.AppDataDir
		}
		if prevCS.rec.ExternalSource != "" && rec.ExternalSource == "" {
			rec.ExternalSource = prevCS.rec.ExternalSource
		}
		if prevCS.rec.IsAutomated {
			rec.IsAutomated = true
		}
		if clidesc.HasBackgroundRunState(agentType) && prevCS.rawAdapterStatus == "running" && rec.Status == "idle" {
			rec.Status = "running"
		}
		if prevCS.rec.UpdatedAt > rec.UpdatedAt {
			rec.UpdatedAt = prevCS.rec.UpdatedAt
		}

		seenOne := make(map[string]struct{}, 1)
		prepared, ok := m.prepareAdapterRecords(ctx, []adapters.SessionRecord{*rec}, false, seenOne)
		if !ok {
			return
		}
		if len(prepared) == 0 {
			discoverAdapters[agentType] = a
			continue
		}
		defaultMode := "managed"
		if rt != nil && rt.HasNativeDriver(agentType) {
			defaultMode = "native"
		}
		var prevPane *tmux.PaneInfo
		if prevCS.pane != nil {
			cp := *prevCS.pane
			prevPane = &cp
		}
		m.reconcileScannedSession(ctx, prepared[0], prevPane, defaultMode, false, activeRuntimePaths)
	}

	if len(discoverAdapters) == 0 || ctx.Err() != nil {
		return
	}

	// Scoped Discover only for adapters that received new files, removals, or DB/index events.
	var panes []tmux.PaneInfo
	if m.tmux != nil {
		panes, _ = m.tmux.ListPanes(ctx)
	}
	seen := make(map[string]struct{})
	succeededAdapters := make(map[string]bool, len(discoverAdapters))
	discoverRoots := append([]string(nil), m.currentConfig().AllowedRoots...)
	m.lifeMu.Lock()
	wtDirs := m.managedWorktreeDirsLocked()
	m.lifeMu.Unlock()
	discoverCtx := adapters.WithManagedWorktreeDirs(ctx, wtDirs)

	for name, a := range discoverAdapters {
		if ctx.Err() != nil {
			return
		}
		recs, err := a.Discover(discoverCtx, discoverRoots)
		if err != nil {
			continue
		}
		succeededAdapters[name] = true
		prepared, ok := m.prepareAdapterRecords(ctx, recs, false, seen)
		if !ok {
			return
		}
		paneBySession := m.bindLocalTmuxPanes(a, panes, prepared)
		defaultMode := "managed"
		if rt != nil && rt.HasNativeDriver(name) {
			defaultMode = "native"
		}
		for _, item := range prepared {
			if ctx.Err() != nil {
				return
			}
			m.reconcileScannedSession(ctx, item, paneBySession[item.key], defaultMode, false, activeRuntimePaths)
		}
	}
	if ctx.Err() != nil {
		return
	}
	m.pruneMissingSessions(ctx, succeededAdapters, seen)
}

func (m *Manager) ensureScanInit() {
	m.scanInitOnce.Do(func() {
		if m.scanSem == nil {
			m.scanSem = make(chan struct{}, 1)
		}
		if m.baselineDone == nil {
			m.baselineDone = make(chan struct{})
		}
	})
}

func (m *Manager) acquireScanLock(ctx context.Context) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false
	}
	m.ensureScanInit()
	select {
	case m.scanSem <- struct{}{}:
		if ctx.Err() != nil {
			<-m.scanSem
			return false
		}
		return true
	case <-ctx.Done():
		return false
	}
}

func (m *Manager) releaseScanLock() {
	<-m.scanSem
}

func (m *Manager) isBaselined() bool {
	return m.baselined.Load()
}

func (m *Manager) markBaselined() {
	m.ensureScanInit()
	m.baselined.Store(true)
	m.baselineOnce.Do(func() {
		close(m.baselineDone)
	})
}

func (m *Manager) ensureBaseline(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if m.isBaselined() {
		return nil
	}
	m.ensureScanInit()
	select {
	case <-m.baselineDone:
		return ctx.Err()
	case <-ctx.Done():
		return ctx.Err()
	case m.scanSem <- struct{}{}:
		defer m.releaseScanLock()
		if err := ctx.Err(); err != nil {
			return err
		}
		if m.isBaselined() {
			return nil
		}
		m.scanAllLocked(ctx, true)
		if err := ctx.Err(); err != nil {
			return err
		}
		m.markBaselined()
		return nil
	}
}

func (m *Manager) scanAllOrBaseline(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !m.acquireScanLock(ctx) {
		return
	}
	defer m.releaseScanLock()
	initial := !m.isBaselined()
	m.scanAllLocked(ctx, initial)
	if initial && ctx.Err() == nil {
		m.markBaselined()
	}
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

func (m *Manager) scanAll(ctx context.Context, initialBaseline bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !m.acquireScanLock(ctx) {
		return
	}
	defer m.releaseScanLock()
	m.scanAllLocked(ctx, initialBaseline)
	if initialBaseline && ctx.Err() == nil {
		m.markBaselined()
	}
}

func (m *Manager) scanAllLocked(ctx context.Context, initialBaseline bool) {
	var panes []tmux.PaneInfo
	if m.tmux != nil {
		panes, _ = m.tmux.ListPanes(ctx)
	}

	seen := make(map[string]struct{})
	succeededAdapters := make(map[string]bool, len(m.enabledAdapters()))
	activeRuntimePaths := m.collectActiveRuntimePaths()

	discoverRoots := append([]string(nil), m.currentConfig().AllowedRoots...)
	m.lifeMu.Lock()
	wtDirs := m.managedWorktreeDirsLocked()
	m.lifeMu.Unlock()
	discoverCtx := adapters.WithManagedWorktreeDirs(ctx, wtDirs)

	for _, a := range m.enabledAdapters() {
		if ctx.Err() != nil {
			return
		}
		recs, err := a.Discover(discoverCtx, discoverRoots)
		if err != nil {
			continue
		}
		succeededAdapters[a.Name()] = true

		prepared, ok := m.prepareAdapterRecords(ctx, recs, initialBaseline, seen)
		if !ok {
			return
		}

		paneBySession := m.bindLocalTmuxPanes(a, panes, prepared)

		rt := m.runtimeMgr()
		defaultMode := "managed"
		if rt != nil && rt.HasNativeDriver(a.Name()) {
			defaultMode = "native"
		}

		for _, item := range prepared {
			if ctx.Err() != nil {
				return
			}
			m.reconcileScannedSession(ctx, item, paneBySession[item.key], defaultMode, initialBaseline, activeRuntimePaths)
		}
	}

	if ctx.Err() != nil {
		return
	}

	m.pruneMissingSessions(ctx, succeededAdapters, seen)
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
		hasLiveError := false
		if rt := m.runtimeMgr(); rt != nil {
			ov, hasOverlay = rt.OverlaySummary(rec.AgentType, rec.SessionID)
			// If an external isolated host (e.g. Orca) started a newer turn on disk while ACtrls
			// still held a stale idle handle, release ACtrls's idle handle and honor disk "running".
			if rec.AppDataDir != "" && hasOverlay && ov.Status == "idle" && rec.Status == "running" && rec.UpdatedAt > ov.LastActivityAt {
				rt.CloseSession(ctx, rec.AgentType, rec.SessionID)
				hasOverlay = false
			}
		}
		isRunning := m.isSessionRunning(rec.AgentType, rec.SessionID)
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
					hasLiveError = m.applyNativeErrorLocked(key, &rec)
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
			hasLiveError = m.applyNativeErrorLocked(key, &rec)
			m.mu.Unlock()
		}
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
