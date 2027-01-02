package coworker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// DeleteWorkroomRPC permanently deletes a Workroom (active, paused, completed, or archived),
// tears down member runtimes outside m.groupSyncMu, removes SQLite + room-scoped disk state
// under m.groupSyncMu, optionally removes ONLY verified managed Git worktrees outside the lock,
// and emits EventWorkroomDeleted + affected roster updates.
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

func (m *Manager) deleteWorkroomInternal(ctx context.Context, roomID string, removeWorktrees bool) ([]string, error) {
	roomID = strings.TrimSpace(roomID)
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	if ctx == nil {
		ctx = context.Background()
	}

	// Fast pre-check outside lock so deleting a non-existent room does not touch runtime state.
	var initialMembers []protocol.WorkroomMember
	if m.store != nil {
		existing, err := m.store.GetWorkroom(roomID)
		if err != nil {
			return nil, err
		}
		initialMembers = existing.Members
	}

	// Step 1 (outside m.groupSyncMu): cancel timers/queues, teardown active member runtimes,
	// and release ephemeral in-memory images.
	m.cancelAutoRotateForRoom(roomID)
	m.clearPendingRoomDeliveries(roomID)
	for _, mem := range initialMembers {
		m.teardownMemberRuntime(ctx, roomID, mem)
	}
	m.clearEphemeralImagesForRoom(roomID)

	// Step 2 (inside m.groupSyncMu): reload fresh room, snapshot workspaces/members/pending scopes,
	// delete SQLite row + room disk dir + token files + spawn quota buckets + active lead cache.
	// Strict lock order: groupSyncMu -> {roster.mu, roomMemMu, authFileMu, m.mu}.
	m.groupSyncMu.Lock()
	freshRoom, err := m.store.GetWorkroom(roomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	workspacesSnapshot := freshRoom.Workspaces
	membersSnapshot := freshRoom.Members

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
	m.CleanupRoomMemoryDir(roomID)
	m.CleanupRoomTokenFile(roomID)
	m.clearRoomSpawnTimes(roomID)
	m.refreshActiveRoomLeadCache(roomID)
	m.groupSyncMu.Unlock()

	// Step 3 (outside m.groupSyncMu): teardown any member runtime that spun up concurrently
	// between Step 1 and Step 2, drain queues/images, re-sweep room dir/tokens if an in-flight
	// turn recreated scratch/ before observing deletion, and optionally remove managed worktrees.
	for _, mem := range membersSnapshot {
		m.teardownMemberRuntime(ctx, roomID, mem)
	}
	m.clearPendingRoomDeliveries(roomID)
	m.clearEphemeralImagesForRoom(roomID)
	m.groupSyncMu.Lock()
	if _, gerr := m.store.GetWorkroom(roomID); errors.Is(gerr, ErrNotFound) {
		m.CleanupRoomMemoryDir(roomID)
		m.CleanupRoomTokenFile(roomID)
	}
	m.groupSyncMu.Unlock()

	var removedWorktrees []string
	if removeWorktrees && len(workspacesSnapshot) > 0 {
		removedWorktrees = m.removeManagedWorktrees(ctx, roomID, workspacesSnapshot)
	}

	// Step 4: broadcast deletion and roster candidate refreshes.
	m.emitWorkroomDeleted(roomID)
	for _, scopeRoot := range affectedScopes {
		m.emitRosterUpdated(scopeRoot)
	}
	return removedWorktrees, nil
}

// UpdateWorkroom updates mutable room-level settings, including dynamic workspace mounts,
// charter, turn limits (enforcing soft <= max > 0), stall thresholds, concurrency, and staffing.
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
	if req.MaxAutonomousTurns != nil && *req.MaxAutonomousTurns <= 0 {
		return nil, fmt.Errorf("%w: max_autonomous_turns must be > 0", ErrInvalidInput)
	}
	if req.SoftEscalateTurns != nil && *req.SoftEscalateTurns <= 0 {
		return nil, fmt.Errorf("%w: soft_escalate_turns must be > 0", ErrInvalidInput)
	}
	if req.MaxAutonomousTurns != nil && req.SoftEscalateTurns != nil && *req.SoftEscalateTurns > *req.MaxAutonomousTurns {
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
	if req.MaxAutonomousTurns != nil || req.SoftEscalateTurns != nil {
		effMax := freshRoom.MaxAutonomousTurns
		if req.MaxAutonomousTurns != nil {
			effMax = *req.MaxAutonomousTurns
		}
		effSoft := freshRoom.SoftEscalateTurns
		if req.SoftEscalateTurns != nil {
			effSoft = *req.SoftEscalateTurns
		}
		if effMax <= 0 {
			m.groupSyncMu.Unlock()
			cleanupCreated()
			return nil, fmt.Errorf("%w: max_autonomous_turns must be > 0", ErrInvalidInput)
		}
		if effSoft <= 0 {
			m.groupSyncMu.Unlock()
			cleanupCreated()
			return nil, fmt.Errorf("%w: soft_escalate_turns must be > 0", ErrInvalidInput)
		}
		if effSoft > effMax {
			m.groupSyncMu.Unlock()
			cleanupCreated()
			return nil, fmt.Errorf("%w: soft_escalate_turns (%d) must be <= max_autonomous_turns (%d)", ErrInvalidInput, effSoft, effMax)
		}
	}

	var (
		affectedMembers       []protocol.WorkroomMember
		removedWorktreeMounts []protocol.WorkroomWorkspaceMount
		wsChanged             bool
	)
	if req.Workspaces != nil {
		// Guard against concurrent workspace updates invalidating reused worktree references.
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
	}

	updated, err := m.store.UpdateWorkroom(freshRoom.ID, patch)
	if err != nil {
		m.groupSyncMu.Unlock()
		cleanupCreated()
		return nil, err
	}

	if req.Workspaces != nil {
		nextMountByID := make(map[string]protocol.WorkroomWorkspaceMount, len(preparedMounts))
		for _, ws := range preparedMounts {
			nextMountByID[ws.ID] = ws
		}
		for _, prevMem := range freshRoom.Members {
			nextMem := prevMem
			pruned, changed := pruneMemberWorkspaceAccess(prevMem.WorkspaceAccess, nextMountByID)
			if changed {
				if um, uerr := m.store.UpdateWorkroomMember(freshRoom.ID, prevMem.CoworkerID, MemberPatch{
					WorkspaceAccess: &pruned,
				}); uerr == nil {
					nextMem = um
				} else {
					nextMem.WorkspaceAccess = pruned
				}
			}
			if memberAffectedByWorkspaceChange(freshRoom.Workspaces, preparedMounts, prevMem, nextMem) {
				affectedMembers = append(affectedMembers, nextMem)
			}
		}
		if wsChanged {
			meta := protocol.WorkroomMessageMeta{
				RosterEventKind: RosterEventKindWorkspacesUpdated,
			}
			m.recordRosterChangeAndNotify(freshRoom.ID, RosterEventKindWorkspacesUpdated, meta, false)
		}
		if reloaded, rerr := m.store.GetWorkroom(freshRoom.ID); rerr == nil {
			updated = reloaded
		}
	}
	m.groupSyncMu.Unlock()

	// Outside m.groupSyncMu: handle timers, queue drains, active session resets, and worktree cleanup.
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
			if strings.TrimSpace(latest.SessionID) == "" {
				continue
			}
			m.resetMemberSessionOnPolicyChange(ctx, freshRoom.ID, latest, "Session reset after Workroom workspace configuration changed.")
			resetMembers = append(resetMembers, latest.CoworkerID)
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

// UpdateWorkroomMemberAccess updates an existing member's per-mount workspace access overrides
// (Owner signed write RPC). Rejects unknown mount IDs, invalid access modes, and any attempt
// to grant "rw" on a room-level read-only ("ro") mount. Resets active sessions when effective
// access changes.
func (m *Manager) UpdateWorkroomMemberAccess(ctx context.Context, req protocol.UpdateWorkroomMemberAccessRequest) (*protocol.UpdateWorkroomMemberAccessResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(req.RoomID)
	coworkerID := strings.TrimSpace(req.CoworkerID)
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return nil, err
	}

	room, err := m.lockNonArchivedWorkroom(roomID)
	if err != nil {
		return nil, err
	}
	if m.isReadOnly() {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	target, ok := findRoomMemberByID(room, coworkerID)
	if !ok {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, room.ID)
	}

	mountsByID := make(map[string]protocol.WorkroomWorkspaceMount, len(room.Workspaces))
	for _, ws := range room.Workspaces {
		mountsByID[ws.ID] = ws
	}

	normalized := make(map[string]string, len(req.WorkspaceAccess))
	for rawMountID, rawAccess := range req.WorkspaceAccess {
		mountID := strings.TrimSpace(rawMountID)
		access := strings.ToLower(strings.TrimSpace(rawAccess))
		if err := ValidateMountID(mountID); err != nil {
			m.groupSyncMu.Unlock()
			return nil, err
		}
		ws, exists := mountsByID[mountID]
		if !exists {
			m.groupSyncMu.Unlock()
			return nil, fmt.Errorf("%w: unknown workspace mount_id %q", ErrInvalidInput, mountID)
		}
		if err := ValidateWorkspaceAccess(access); err != nil {
			m.groupSyncMu.Unlock()
			return nil, err
		}
		if ws.Access == WorkspaceAccessRO && access == WorkspaceAccessRW {
			m.groupSyncMu.Unlock()
			return nil, fmt.Errorf("%w: workspace mount %q is read-only at room level and cannot be granted rw access", ErrForbidden, mountID)
		}
		normalized[mountID] = access
	}

	candidate := target
	candidate.WorkspaceAccess = normalized
	effectiveChanged := false
	for _, ws := range room.Workspaces {
		if effectiveMemberMountAccess(ws, target) != effectiveMemberMountAccess(ws, candidate) {
			effectiveChanged = true
			break
		}
	}

	updatedMember, uerr := m.store.UpdateWorkroomMember(room.ID, coworkerID, MemberPatch{
		WorkspaceAccess: &normalized,
	})
	if uerr != nil {
		m.groupSyncMu.Unlock()
		return nil, uerr
	}
	updatedRoom, rerr := m.store.GetWorkroom(room.ID)
	m.groupSyncMu.Unlock()
	if rerr != nil {
		updatedRoom = room
	}

	sessionReset := false
	if effectiveChanged {
		latest := updatedMember
		if freshMem, gerr := m.store.GetWorkroomMember(room.ID, coworkerID); gerr == nil {
			latest = freshMem
		}
		if strings.TrimSpace(latest.SessionID) != "" {
			m.resetMemberSessionOnPolicyChange(ctx, room.ID, latest, "Session reset after Owner updated workspace_access permissions.")
			sessionReset = true
			if freshMem, gerr := m.store.GetWorkroomMember(room.ID, coworkerID); gerr == nil {
				updatedMember = freshMem
			}
			if reloaded, gerr := m.store.GetWorkroom(room.ID); gerr == nil {
				updatedRoom = reloaded
			}
		}
	}

	m.emitWorkroomUpdated(updatedRoom)
	return &protocol.UpdateWorkroomMemberAccessResponse{
		OK:           true,
		Member:       updatedMember,
		Workroom:     updatedRoom,
		SessionReset: sessionReset,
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

// removeManagedWorktrees safely removes ONLY verified managed Workroom Git worktrees
// strictly contained under <globalDir>/workroom-worktrees/. Native user repository
// directories are NEVER removed.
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
		isManaged, err := IsManagedWorkroomWorktree(ctx, m.globalDir, wtPath, policy)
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
