package watcher

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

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
		m.refreshCachedSessionNow(adapter, key, cs.rec.FilePath)
		return
	}

	// Fallback for newly created sessions not yet cached or adapters with out-of-band
	// background run state (e.g. agy conversation_summaries.db): bounded single-adapter discover.
	m.discoverAndUpdateSessionNow(ctx, scanCtx, adapter, agentType, sessionID, key)
}

func (m *Manager) refreshCachedSessionNow(adapter adapters.AgentAdapter, key, filePath string) {
	rec, err := parseAdapterSessionMetadata(adapter, filePath)
	if err != nil || rec == nil {
		return
	}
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

func (m *Manager) discoverAndUpdateSessionNow(
	ctx context.Context,
	scanCtx context.Context,
	adapter adapters.AgentAdapter,
	agentType, sessionID, key string,
) {
	discoverCtx, discoverRoots := m.newDiscoverContext(scanCtx)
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

	targeted, discoverAdapters, ok := m.classifyDirtyPaths(ctx, dirtyPaths)
	if !ok || (len(targeted) == 0 && len(discoverAdapters) == 0) {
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
		fallbackAdapter, ok := m.refreshTargetedDirtyFile(ctx, fp, prevCS, rt, activeRuntimePaths)
		if !ok {
			return
		}
		if fallbackAdapter != nil {
			discoverAdapters[agentType] = fallbackAdapter
		}
	}

	if len(discoverAdapters) == 0 || ctx.Err() != nil {
		return
	}

	m.discoverScopedAdaptersLocked(ctx, discoverAdapters, rt, activeRuntimePaths)
}

func (m *Manager) classifyDirtyPaths(
	ctx context.Context,
	dirtyPaths []string,
) (map[string]cachedSession, map[string]adapters.AgentAdapter, bool) {
	// Build fast lookup from cleaned transcript FilePath -> cachedSession.
	m.mu.RLock()
	byFile := make(map[string]cachedSession, len(m.sessions))
	for _, cs := range m.sessions {
		if fp := strings.TrimSpace(cs.rec.FilePath); fp != "" {
			byFile[filepath.Clean(fp)] = cs
		}
	}
	m.mu.RUnlock()

	enabled := m.enabledAdapters()

	// Precompute extra watch file filters per adapter so DB/WAL writes map directly
	// to scoped adapter Discover.
	adapterExtraFilters := make(map[string]map[string]map[string]struct{})
	for name, a := range enabled {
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
			return nil, nil, false
		}
		cleanPath := filepath.Clean(rawPath)

		// 1. Check extra watch files (e.g. agy conversation_summaries.db / -wal).
		matchedExtra := false
		for name, filter := range adapterExtraFilters {
			if matchesExtraWatchEvent(cleanPath, filter) {
				discoverAdapters[name] = enabled[name]
				matchedExtra = true
			}
		}
		if matchedExtra {
			continue
		}

		// 2. Direct hit on a known cached transcript file (or sibling transcript_full.jsonl).
		if cs, ok := byFile[cleanPath]; ok {
			if _, exists := enabled[cs.rec.AgentType]; exists {
				targeted[cleanPath] = cs
				continue
			}
		}
		if filepath.Base(cleanPath) == "transcript_full.jsonl" {
			sibling := filepath.Join(filepath.Dir(cleanPath), "transcript.jsonl")
			if cs, ok := byFile[sibling]; ok {
				if _, exists := enabled[cs.rec.AgentType]; exists {
					targeted[sibling] = cs
					continue
				}
			}
		}

		// 3. Unknown/new file or index file under an adapter's WatchRoots -> scoped Discover for that adapter.
		for name, a := range enabled {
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

	return targeted, discoverAdapters, true
}

func (m *Manager) refreshTargetedDirtyFile(
	ctx context.Context,
	fp string,
	prevCS cachedSession,
	rt RuntimeCoordinator,
	activeRuntimePaths []string,
) (adapters.AgentAdapter, bool) {
	agentType := prevCS.rec.AgentType
	a := m.enabledAdapters()[agentType]
	if a == nil {
		return nil, true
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
		return a, true
	}
	rec, err := parseAdapterSessionMetadata(a, fp)
	if err != nil || rec == nil {
		// File removed, replaced with symlink, or unreadable: fall back to scoped adapter Discover.
		if inv, ok := a.(adapters.CacheInvalidator); ok {
			inv.InvalidateCaches()
		}
		return a, true
	}
	mergeTargetedSessionMetadata(rec, prevCS)

	seenOne := make(map[string]struct{}, 1)
	prepared, ok := m.prepareAdapterRecords(ctx, []adapters.SessionRecord{*rec}, false, seenOne)
	if !ok {
		return nil, false
	}
	if len(prepared) == 0 {
		return a, true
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
	return nil, true
}

// mergeTargetedSessionMetadata preserves summary-DB / external-source metadata overlay
// that lives outside the JSONL transcript file during targeted single-file refreshes.
func mergeTargetedSessionMetadata(rec *adapters.SessionRecord, prevCS cachedSession) {
	agentType := prevCS.rec.AgentType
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
}

// discoverScopedAdaptersLocked runs Discover only for adapters that received new files,
// removals, or DB/index events, then binds tmux panes, reconciles, and prunes missing sessions.
func (m *Manager) discoverScopedAdaptersLocked(
	ctx context.Context,
	discoverAdapters map[string]adapters.AgentAdapter,
	rt RuntimeCoordinator,
	activeRuntimePaths []string,
) {
	var panes []tmux.PaneInfo
	if m.tmux != nil {
		panes, _ = m.tmux.ListPanes(ctx)
	}
	seen := make(map[string]struct{})
	succeededAdapters := make(map[string]bool, len(discoverAdapters))
	discoverCtx, discoverRoots := m.newDiscoverContext(ctx)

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
