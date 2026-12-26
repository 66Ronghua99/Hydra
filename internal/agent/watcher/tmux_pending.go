package watcher

import (
	"context"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

// bindLocalTmuxPanes performs exclusive 1-to-1 local_tmux pane binding for an adapter's
// prepared sessions. Sessions explicitly taken over by the native runtime skip re-binding
// to the taken-over pane.
func (m *Manager) bindLocalTmuxPanes(
	adapter adapters.AgentAdapter,
	panes []tmux.PaneInfo,
	prepared []preparedDiscoveredRecord,
) map[string]*tmux.PaneInfo {
	paneBySession := make(map[string]*tmux.PaneInfo)
	if adapter == nil || len(panes) == 0 || len(prepared) == 0 {
		return paneBySession
	}
	usedPane := make(map[string]bool)
	isTakenOver := func(item preparedDiscoveredRecord, paneID string) bool {
		return item.nativeTakeoverPaneID != "" && (item.nativeTakeoverPaneID == "*" || item.nativeTakeoverPaneID == paneID)
	}

	for i := range panes {
		p := &panes[i]
		if usedPane[p.PaneID] ||
			p.CurrentCommand != adapter.BinaryName() ||
			strings.TrimSpace(p.CurrentPath) == "" ||
			!adapters.IsProjectPathAllowed(p.CurrentPath, m.currentConfig().AllowedRoots) {
			continue
		}
		if p.BoundSessionID != "" {
			usedPane[p.PaneID] = true
			for _, item := range prepared {
				if item.rec.AppDataDir != "" {
					continue
				}
				if _, alreadyBound := paneBySession[item.key]; alreadyBound {
					continue
				}
				if isTakenOver(item, p.PaneID) {
					continue
				}
				if item.rec.SessionID == p.BoundSessionID &&
					item.rec.ProjectPath != "" &&
					samePath(p.CurrentPath, item.rec.ProjectPath) {
					paneCopy := *p
					paneBySession[item.key] = &paneCopy
					break
				}
			}
		}
	}
	for i := range panes {
		p := &panes[i]
		if usedPane[p.PaneID] ||
			p.BoundSessionID != "" ||
			p.CurrentCommand != adapter.BinaryName() ||
			strings.TrimSpace(p.CurrentPath) == "" ||
			!adapters.IsProjectPathAllowed(p.CurrentPath, m.currentConfig().AllowedRoots) {
			continue
		}
		bestIdx := -1
		for idx, item := range prepared {
			if item.rec.AppDataDir != "" {
				continue
			}
			if _, alreadyBound := paneBySession[item.key]; alreadyBound {
				continue
			}
			if isTakenOver(item, p.PaneID) {
				continue
			}
			if item.effectiveAutomated || item.createdRemotely || m.isSessionRunning(item.rec.AgentType, item.rec.SessionID) {
				continue
			}
			if item.rec.ProjectPath == "" || !samePath(p.CurrentPath, item.rec.ProjectPath) {
				continue
			}
			if bestIdx < 0 || item.rec.UpdatedAt > prepared[bestIdx].rec.UpdatedAt {
				bestIdx = idx
			}
		}
		if bestIdx >= 0 {
			usedPane[p.PaneID] = true
			paneCopy := *p
			paneBySession[prepared[bestIdx].key] = &paneCopy
		}
	}
	return paneBySession
}

func (m *Manager) clearStaleTmuxPane(key, paneID string) {
	rt := m.runtimeMgr()
	m.mu.Lock()
	if cur, ok := m.sessions[key]; ok && cur.paneID == paneID {
		cur.paneID = ""
		cur.pane = nil
		if rt != nil && rt.HasNativeDriver(cur.rec.AgentType) {
			cur.mode = "native"
		} else {
			cur.mode = "managed"
		}
		m.sessions[key] = cur
	}
	m.mu.Unlock()
}

func (m *Manager) verifyLiveTmuxPane(ctx context.Context, adapter adapters.AgentAdapter, cs cachedSession) (matched bool, pathForbidden bool) {
	if m.tmux == nil || adapter == nil || strings.TrimSpace(cs.paneID) == "" {
		return false, false
	}
	// Per [W2-3], write-path pane verification MUST bypass cached tmux state.
	panes, err := m.listTmuxPanesFresh(ctx)
	if err != nil {
		return false, false
	}
	for _, p := range panes {
		if p.PaneID != cs.paneID {
			continue
		}
		if p.CurrentCommand != adapter.BinaryName() {
			return false, false
		}
		if strings.TrimSpace(p.CurrentPath) == "" || !adapters.IsProjectPathAllowed(p.CurrentPath, m.currentConfig().AllowedRoots) {
			return false, true
		}
		if !samePath(p.CurrentPath, cs.rec.ProjectPath) {
			return false, false
		}
		if p.BoundSessionID != "" && p.BoundSessionID != cs.rec.SessionID {
			return false, false
		}
		// local_tmux: never allow an unbound personal pane to hijack a remotely created session.
		if p.BoundSessionID == "" && cs.createdRemotely {
			return false, false
		}
		return true, false
	}
	return false, false
}

func (m *Manager) registerPendingCreate(pc *pendingCreate) {
	m.pendingMu.Lock()
	m.pendingCreates = append(m.pendingCreates, pc)
	m.pendingMu.Unlock()
}

func (m *Manager) removePendingCreate(target *pendingCreate) {
	m.pendingMu.Lock()
	for i, pc := range m.pendingCreates {
		if pc == target {
			m.pendingCreates = append(m.pendingCreates[:i], m.pendingCreates[i+1:]...)
			break
		}
	}
	m.pendingMu.Unlock()
}

func (m *Manager) markPendingCreateExited(target *pendingCreate) {
	m.pendingMu.Lock()
	target.exitedAt = time.Now()
	m.pendingMu.Unlock()
}

func (m *Manager) correlatePendingCreate(rec adapters.SessionRecord) bool {
	if rec.AppDataDir != "" {
		return false
	}
	now := m.now()
	m.pendingMu.Lock()
	defer m.pendingMu.Unlock()
	for _, pc := range m.pendingCreates {
		if pc.claimedSessionID != "" {
			continue
		}
		if pc.agentType != rec.AgentType {
			continue
		}
		if !samePath(pc.projectPath, rec.ProjectPath) {
			continue
		}
		if _, known := pc.knownIDs[rec.SessionID]; known {
			continue
		}
		if !pc.exitedAt.IsZero() && now.Sub(pc.exitedAt) > pendingCreateExitGrace {
			continue
		}
		pc.claimedSessionID = rec.SessionID
		return true
	}
	return false
}

func (m *Manager) prunePendingCreates() {
	now := m.now()
	m.pendingMu.Lock()
	kept := m.pendingCreates[:0]
	for _, pc := range m.pendingCreates {
		if pc.exitedAt.IsZero() {
			kept = append(kept, pc)
			continue
		}
		if pc.claimedSessionID == "" && now.Sub(pc.exitedAt) <= pendingCreateExitGrace {
			kept = append(kept, pc)
		}
	}
	m.pendingCreates = kept
	m.pendingMu.Unlock()
}

func (m *Manager) pendingRunKeyForSession(agentType, sessionID string) string {
	m.pendingMu.Lock()
	defer m.pendingMu.Unlock()
	for _, pc := range m.pendingCreates {
		if pc.agentType == agentType && (pc.pendingID == sessionID || pc.claimedSessionID == sessionID) {
			return pc.runKey
		}
	}
	return ""
}
