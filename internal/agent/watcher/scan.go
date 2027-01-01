package watcher

import (
	"context"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

func parseAdapterSessionMetadata(a adapters.AgentAdapter, filePath string) (*adapters.SessionRecord, error) {
	if mp, ok := a.(adapters.MetadataParser); ok {
		return mp.ParseSessionMetadata(filePath)
	}
	return a.ParseSessionFile(filePath)
}

func (m *Manager) newDiscoverContext(ctx context.Context) (context.Context, []string) {
	discoverRoots := append([]string(nil), m.currentConfig().AllowedRoots...)
	m.lifeMu.Lock()
	wtDirs := m.managedWorktreeDirsLocked()
	m.lifeMu.Unlock()
	return adapters.WithManagedWorktreeDirs(ctx, wtDirs), discoverRoots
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
	discoverCtx, discoverRoots := m.newDiscoverContext(ctx)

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
