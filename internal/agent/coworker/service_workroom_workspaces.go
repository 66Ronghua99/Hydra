package coworker

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// UpdateWorkroom updates mutable room-level settings, including dynamic workspace mounts,
// charter, turn limits (preserving 0=unlimited while rejecting soft > max when max > 0),
// stall thresholds, concurrency, and staffing.
func (m *Manager) UpdateWorkroom(ctx context.Context, req protocol.UpdateWorkroomRequest) (*protocol.UpdateWorkroomResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(req.RoomID)
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}

	patch := WorkroomPatch{
		Title:              req.Title,
		Goal:               req.Goal,
		MaxAutonomousTurns: req.MaxAutonomousTurns,
		SoftEscalateTurns:  req.SoftEscalateTurns,
		TurnStallWarnSec:   req.TurnStallWarnSec,
		TurnStallHardSec:   req.TurnStallHardSec,
		AllowLeadStaffing:  req.AllowLeadStaffing,
		MaxConcurrentTurns: req.MaxConcurrentTurns,
		AutoRotateOnIdle:   req.AutoRotateOnIdle,
	}

	if req.Charter != nil {
		charter, err := ValidateGroupCharter(*req.Charter)
		if err != nil {
			return nil, err
		}
		patch.Charter = &charter
	}
	// Fast pre-validation of autonomous turn bounds before touching git worktrees.
	// 0 preserves unlimited / disabled sentinel; negative values are always invalid.
	if req.MaxAutonomousTurns != nil && *req.MaxAutonomousTurns < 0 {
		return nil, fmt.Errorf("%w: max_autonomous_turns must be >= 0", ErrInvalidInput)
	}
	if req.SoftEscalateTurns != nil && *req.SoftEscalateTurns < 0 {
		return nil, fmt.Errorf("%w: soft_escalate_turns must be >= 0", ErrInvalidInput)
	}
	if req.MaxAutonomousTurns != nil && req.SoftEscalateTurns != nil && *req.MaxAutonomousTurns > 0 && *req.SoftEscalateTurns > *req.MaxAutonomousTurns {
		return nil, fmt.Errorf("%w: soft_escalate_turns (%d) must be <= max_autonomous_turns (%d)", ErrInvalidInput, *req.SoftEscalateTurns, *req.MaxAutonomousTurns)
	}

	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}

	var (
		createdWorktrees []RemoveWorktreeOptions
		preparedMounts   []protocol.WorkroomWorkspaceMount
		reusedWTPaths    map[string]string // mountID -> reused worktree path
	)
	cleanupCreated := func() {
		for _, opt := range createdWorktrees {
			_ = RemoveWorkroomWorktree(context.Background(), opt)
		}
	}

	if req.Workspaces != nil {
		normalized, nerr := normalizeWorkroomWorkspacePrimaries(*req.Workspaces)
		if nerr != nil {
			return nil, nerr
		}
		mounts, created, perr := m.prepareWorkroomMounts(ctx, room.ID, normalized, room.Workspaces)
		if perr != nil {
			return nil, perr
		}
		createdWorktrees = created
		preparedMounts = mounts
		patch.Workspaces = &preparedMounts

		createdSet := make(map[string]struct{}, len(created))
		for _, opt := range created {
			createdSet[opt.WorktreePath] = struct{}{}
		}
		reusedWTPaths = make(map[string]string)
		for _, ws := range preparedMounts {
			if ws.GitWorktree != nil && ws.GitWorktree.Enabled && strings.TrimSpace(ws.GitWorktree.WorktreePath) != "" {
				if _, isNew := createdSet[ws.GitWorktree.WorktreePath]; !isNew {
					reusedWTPaths[ws.ID] = ws.GitWorktree.WorktreePath
				}
			}
		}
	}

	// Acquire groupSyncMu and re-verify state against freshRoom to eliminate TOCTOU.
	freshRoom, ferr := m.lockNonArchivedWorkroom(room.ID)
	if ferr != nil {
		cleanupCreated()
		return nil, ferr
	}
	if m.isReadOnly() {
		m.groupSyncMu.Unlock()
		cleanupCreated()
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}

	var (
		affectedMembers       []protocol.WorkroomMember
		removedWorktreeMounts []protocol.WorkroomWorkspaceMount
		memberAccessUpdates   map[string]map[string]string
		wsChanged             bool
	)
	if req.Workspaces != nil {
		// [H1] Verify reused worktree paths still match freshRoom to prevent concurrent TOCTOU.
		if len(reusedWTPaths) > 0 {
			freshWTByID := make(map[string]string, len(freshRoom.Workspaces))
			for _, ws := range freshRoom.Workspaces {
				if ws.GitWorktree != nil && ws.GitWorktree.Enabled {
					freshWTByID[ws.ID] = strings.TrimSpace(ws.GitWorktree.WorktreePath)
				}
			}
			for mountID, wtPath := range reusedWTPaths {
				if freshWTByID[mountID] != wtPath {
					m.groupSyncMu.Unlock()
					cleanupCreated()
					return nil, fmt.Errorf("%w: workspace mount %q changed concurrently; retry update", ErrConflict, mountID)
				}
			}
		}
		wsChanged = workspacesChanged(freshRoom.Workspaces, preparedMounts)
		removedWorktreeMounts = collectRemovedWorktreeMounts(freshRoom.Workspaces, preparedMounts)

		nextMountByID := make(map[string]protocol.WorkroomWorkspaceMount, len(preparedMounts))
		for _, ws := range preparedMounts {
			nextMountByID[ws.ID] = ws
		}
		memberAccessUpdates = make(map[string]map[string]string)
		for _, prevMem := range freshRoom.Members {
			nextMem := prevMem
			pruned, changed := pruneMemberWorkspaceAccess(prevMem.WorkspaceAccess, nextMountByID)
			if changed {
				memberAccessUpdates[prevMem.CoworkerID] = pruned
				nextMem.WorkspaceAccess = pruned
			}
			if memberAffectedByWorkspaceChange(freshRoom.Workspaces, preparedMounts, prevMem, nextMem) {
				affectedMembers = append(affectedMembers, nextMem)
			}
		}
	}

	// [H1]/[H3] Commit workrooms row + pruned/tightened member workspace_access atomically
	// inside one SQLite transaction (including merged turn-limit and stall-config checks).
	updated, err := m.store.UpdateWorkroomAtomic(freshRoom.ID, patch, memberAccessUpdates)
	if err != nil {
		m.groupSyncMu.Unlock()
		cleanupCreated()
		return nil, err
	}

	if req.Workspaces != nil && wsChanged {
		meta := protocol.WorkroomMessageMeta{
			RosterEventKind: RosterEventKindWorkspacesUpdated,
		}
		m.recordRosterChangeAndNotify(freshRoom.ID, RosterEventKindWorkspacesUpdated, meta, false)
		if reloaded, rerr := m.store.GetWorkroom(freshRoom.ID); rerr == nil {
			updated = reloaded
		}
	}
	m.groupSyncMu.Unlock()

	// Outside m.groupSyncMu: handle timers, queue drains, active/in-flight session resets, and worktree cleanup.
	if req.AutoRotateOnIdle != nil && !*req.AutoRotateOnIdle {
		m.cancelAutoRotateForRoom(room.ID)
	}
	if req.MaxConcurrentTurns != nil && updated.Status == WorkroomStatusActive && !m.isReadOnly() {
		m.drainPendingRoomDeliveries(updated.ID)
	}

	var (
		resetMembers     []string
		removedWorktrees []string
	)
	if req.Workspaces != nil {
		for _, ws := range updated.Workspaces {
			m.rememberScopeRoot(ws.Path)
		}
		for _, mem := range affectedMembers {
			latest := mem
			if freshMem, gerr := m.store.GetWorkroomMember(freshRoom.ID, mem.CoworkerID); gerr == nil {
				latest = freshMem
			}
			// [C4] Covers both active SessionID and in-flight cold-starting turns.
			if m.resetMemberSessionOnPolicyChange(ctx, freshRoom.ID, latest, "Session reset after Workroom workspace configuration changed.") {
				resetMembers = append(resetMembers, latest.CoworkerID)
			}
		}
		if len(resetMembers) > 0 {
			if reloaded, rerr := m.store.GetWorkroom(freshRoom.ID); rerr == nil {
				updated = reloaded
			}
		}
		if req.RemoveRemovedWorktrees && len(removedWorktreeMounts) > 0 {
			removedWorktrees = m.removeManagedWorktrees(ctx, freshRoom.ID, removedWorktreeMounts)
		}
	}

	m.emitWorkroomUpdated(updated)
	return &protocol.UpdateWorkroomResponse{
		OK:               true,
		Workroom:         updated,
		ResetMembers:     resetMembers,
		RemovedWorktrees: removedWorktrees,
	}, nil
}

// normalizeWorkroomWorkspacePrimaries enforces at most one primary mount (400 if >1)
// and defaults index 0 to primary when non-empty and none is flagged.
func normalizeWorkroomWorkspacePrimaries(mounts []protocol.WorkroomWorkspaceMount) ([]protocol.WorkroomWorkspaceMount, error) {
	if len(mounts) == 0 {
		return []protocol.WorkroomWorkspaceMount{}, nil
	}
	out := make([]protocol.WorkroomWorkspaceMount, len(mounts))
	copy(out, mounts)
	primaryCount := 0
	for _, ws := range out {
		if ws.IsPrimary {
			primaryCount++
		}
	}
	if primaryCount > 1 {
		return nil, fmt.Errorf("%w: at most one workspace mount may have is_primary=true (got %d)", ErrInvalidInput, primaryCount)
	}
	if primaryCount == 0 {
		out[0].IsPrimary = true
	}
	return out, nil
}

func pruneMemberWorkspaceAccess(current map[string]string, nextMounts map[string]protocol.WorkroomWorkspaceMount) (map[string]string, bool) {
	if len(current) == 0 {
		return current, false
	}
	pruned := make(map[string]string, len(current))
	changed := false
	for mountID, access := range current {
		ws, ok := nextMounts[mountID]
		if !ok {
			changed = true
			continue
		}
		eff := access
		if ws.Access == WorkspaceAccessRO && access == WorkspaceAccessRW {
			eff = WorkspaceAccessRO
			changed = true
		}
		pruned[mountID] = eff
	}
	return pruned, changed
}

func primaryEffectivePath(workspaces []protocol.WorkroomWorkspaceMount) string {
	if len(workspaces) == 0 {
		return ""
	}
	for _, ws := range workspaces {
		if ws.IsPrimary {
			return effectiveMountPath(ws)
		}
	}
	return effectiveMountPath(workspaces[0])
}

func memberAffectedByWorkspaceChange(
	prevWorkspaces, nextWorkspaces []protocol.WorkroomWorkspaceMount,
	prevMem, nextMem protocol.WorkroomMember,
) bool {
	if !samePathFold(primaryEffectivePath(prevWorkspaces), primaryEffectivePath(nextWorkspaces)) {
		return true
	}
	if len(prevWorkspaces) != len(nextWorkspaces) {
		return true
	}
	prevByID := make(map[string]protocol.WorkroomWorkspaceMount, len(prevWorkspaces))
	for _, ws := range prevWorkspaces {
		prevByID[ws.ID] = ws
	}
	for _, nextWS := range nextWorkspaces {
		prevWS, exists := prevByID[nextWS.ID]
		if !exists {
			return true
		}
		if !samePathFold(effectiveMountPath(prevWS), effectiveMountPath(nextWS)) {
			return true
		}
		if effectiveMemberMountAccess(prevWS, prevMem) != effectiveMemberMountAccess(nextWS, nextMem) {
			return true
		}
	}
	return false
}

func workspacesChanged(prev, next []protocol.WorkroomWorkspaceMount) bool {
	if len(prev) != len(next) {
		return true
	}
	for i := range prev {
		a, b := prev[i], next[i]
		if a.ID != b.ID ||
			!samePathFold(a.Path, b.Path) ||
			a.Label != b.Label ||
			a.Access != b.Access ||
			a.IsPrimary != b.IsPrimary {
			return true
		}
		aWT := a.GitWorktree != nil && a.GitWorktree.Enabled
		bWT := b.GitWorktree != nil && b.GitWorktree.Enabled
		if aWT != bWT {
			return true
		}
		if aWT && bWT {
			if a.GitWorktree.Branch != b.GitWorktree.Branch ||
				a.GitWorktree.BaseRef != b.GitWorktree.BaseRef ||
				!samePathFold(a.GitWorktree.WorktreePath, b.GitWorktree.WorktreePath) {
				return true
			}
		}
	}
	return false
}

func collectRemovedWorktreeMounts(prev, next []protocol.WorkroomWorkspaceMount) []protocol.WorkroomWorkspaceMount {
	activeWTPaths := make(map[string]struct{}, len(next))
	for _, ws := range next {
		if ws.GitWorktree != nil && ws.GitWorktree.Enabled {
			if p := strings.TrimSpace(ws.GitWorktree.WorktreePath); p != "" {
				activeWTPaths[filepath.Clean(p)] = struct{}{}
			}
		}
	}
	var removed []protocol.WorkroomWorkspaceMount
	for _, ws := range prev {
		if ws.GitWorktree == nil || !ws.GitWorktree.Enabled {
			continue
		}
		p := strings.TrimSpace(ws.GitWorktree.WorktreePath)
		if p == "" {
			continue
		}
		if _, stillUsed := activeWTPaths[filepath.Clean(p)]; !stillUsed {
			removed = append(removed, ws)
		}
	}
	return removed
}
