package coworker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// DeleteWorkroomRPC permanently deletes a Workroom (active, paused, completed, or archived),
// truncating DB & room state FIRST under m.groupSyncMu so concurrent writers cannot resurrect
// member processes, then tearing down runtimes and verified managed Git worktrees outside the lock.
func (m *Manager) DeleteWorkroomRPC(ctx context.Context, req protocol.DeleteWorkroomRequest) (*protocol.DeleteWorkroomResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(req.RoomID)
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	removedWorktrees, err := m.deleteWorkroomInternal(ctx, roomID, req.RemoveWorktrees)
	if err != nil {
		return nil, err
	}
	return &protocol.DeleteWorkroomResponse{
		OK:               true,
		RoomID:           roomID,
		RemovedWorktrees: removedWorktrees,
	}, nil
}

// deleteWorkroomInternal is the single source of truth shared by DeleteWorkroom and DeleteWorkroomRPC.
// Strictly follows "Phase A (DB truncation + state purge under groupSyncMu -> m.mu) -> Phase B (out-of-lock teardown)".
func (m *Manager) deleteWorkroomInternal(ctx context.Context, roomID string, removeWorktrees bool) ([]string, error) {
	roomID = strings.TrimSpace(roomID)
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	if ctx == nil {
		ctx = context.Background()
	}

	// Phase A (inside m.groupSyncMu): truncate DB row FIRST so no concurrent PostWorkroomMessage,
	// ResumeWorkroom, schedule_loop, or Lead UDS spawn can observe the room or resurrect auth/sessions.
	// Lock order strictly preserved: groupSyncMu -> {roomMemMu, authFileMu, m.mu}.
	m.groupSyncMu.Lock()
	freshRoom, err := m.store.GetWorkroom(roomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	membersSnapshot := freshRoom.Members
	workspacesSnapshot := freshRoom.Workspaces

	var affectedScopes []string
	if pending, perr := m.store.ListMemoryCandidates("", "", roomID, MemoryCandidateStatusPending); perr == nil && len(pending) > 0 {
		seen := make(map[string]struct{}, len(pending))
		for _, cand := range pending {
			if _, ok := seen[cand.ScopeRoot]; !ok {
				seen[cand.ScopeRoot] = struct{}{}
				affectedScopes = append(affectedScopes, cand.ScopeRoot)
			}
		}
	}

	if err := m.store.DeleteWorkroom(roomID); err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	m.CleanupRoomTokenFile(roomID)
	m.CleanupRoomMemoryDir(roomID)
	m.clearRoomSpawnTimes(roomID)

	// Purge in-memory queues, active lead cache, member runtime entries, and collect every
	// active SessionKey for this room under m.mu before releasing groupSyncMu.
	orphanedKeys := make(map[runtime.SessionKey]struct{})
	m.mu.Lock()
	delete(m.pendingDeliveries, roomID)
	delete(m.activeRoomLead, roomID)
	for mk, st := range m.members {
		if mk.roomID != roomID {
			continue
		}
		m.stopTurnStallWatchLocked(st)
		m.stopWrapupWatchLocked(st)
		m.stopAutoRotateTimerLocked(st)
		st.turnGen++
		st.aborting = true
		st.inFlight = false
		st.turnDispatched = false
		st.claimedMsgIDs = nil
		if st.sessionKey.AgentType != "" && st.sessionKey.SessionID != "" {
			orphanedKeys[st.sessionKey] = struct{}{}
			delete(m.sessionIndex, st.sessionKey)
		}
		delete(m.members, mk)
	}
	for key, mk := range m.sessionIndex {
		if mk.roomID != roomID {
			continue
		}
		if key.AgentType != "" && key.SessionID != "" {
			orphanedKeys[key] = struct{}{}
		}
		delete(m.sessionIndex, key)
	}
	m.mu.Unlock()
	m.groupSyncMu.Unlock()

	// Phase B (outside m.groupSyncMu): cancel timers, drop ephemeral images, teardown every
	// member and collected sessionIndex key, re-sweep room dirs, and optionally clean managed worktrees.
	m.cancelAutoRotateForRoom(roomID)
	m.clearEphemeralImagesForRoom(roomID)

	for _, mem := range membersSnapshot {
		if strings.TrimSpace(mem.SessionAgentType) != "" && strings.TrimSpace(mem.SessionID) != "" {
			orphanedKeys[runtime.SessionKey{
				AgentType: strings.TrimSpace(mem.SessionAgentType),
				SessionID: strings.TrimSpace(mem.SessionID),
			}] = struct{}{}
		}
	}
	if m.rt != nil {
		for key := range orphanedKeys {
			_, _ = m.rt.CancelTurn(ctx, key.AgentType, key.SessionID), struct{}{}
			m.rt.CloseSession(ctx, key.AgentType, key.SessionID)
		}
	}

	// Re-sweep disk directories in case an in-flight deliverTurn recreated scratch/ before seeing ErrNotFound.
	m.groupSyncMu.Lock()
	if _, gerr := m.store.GetWorkroom(roomID); errors.Is(gerr, ErrNotFound) {
		m.CleanupRoomTokenFile(roomID)
		m.CleanupRoomMemoryDir(roomID)
	}
	m.groupSyncMu.Unlock()

	var removedWorktrees []string
	if removeWorktrees && len(workspacesSnapshot) > 0 {
		removedWorktrees = m.removeManagedWorktrees(ctx, roomID, workspacesSnapshot)
	}

	m.emitWorkroomDeleted(roomID)
	for _, scopeRoot := range affectedScopes {
		m.emitRosterUpdated(scopeRoot)
	}
	return removedWorktrees, nil
}

// removeManagedWorktrees safely removes ONLY verified room-owned managed Workroom Git worktrees
// strictly contained under `<globalDir>/workroom-worktrees/<roomID>/<mountID>`.
// Native user repository directories and other rooms' worktrees are NEVER removed.
func (m *Manager) removeManagedWorktrees(ctx context.Context, roomID string, mounts []protocol.WorkroomWorkspaceMount) []string {
	policy := m.fsPolicy()
	var removed []string
	for _, ws := range mounts {
		if ws.GitWorktree == nil || !ws.GitWorktree.Enabled {
			continue
		}
		wtPath := strings.TrimSpace(ws.GitWorktree.WorktreePath)
		if wtPath == "" {
			continue
		}
		isManaged, err := IsManagedWorkroomWorktreeForRoom(ctx, m.globalDir, roomID, wtPath, policy)
		if err != nil || !isManaged {
			continue
		}
		if err := RemoveWorkroomWorktree(ctx, RemoveWorktreeOptions{
			GlobalDir:    m.globalDir,
			RoomID:       roomID,
			MountID:      ws.ID,
			RepoPath:     ws.Path,
			WorktreePath: wtPath,
			Force:        true,
			Policy:       policy,
		}); err == nil {
			removed = append(removed, wtPath)
		}
	}
	// Best-effort removal of the now-empty <globalDir>/workroom-worktrees/<roomID> parent dir.
	if len(removed) > 0 {
		if wtRoot, err := WorkroomWorktreesRoot(m.globalDir); err == nil {
			roomWTDir := filepath.Join(wtRoot, roomID)
			if ensureContainedPath(wtRoot, roomWTDir) == nil {
				_ = os.Remove(roomWTDir)
			}
		}
	}
	return removed
}
