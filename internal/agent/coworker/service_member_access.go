package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// UpdateWorkroomMemberAccess replaces an existing member's per-mount workspace access overrides
// (Owner signed write RPC). Full-replacement semantics: passing an empty map clears all member
// overrides and falls back to room-level mount access. Rejects unknown mount IDs, invalid access
// modes, and any attempt to grant "rw" on a room-level read-only ("ro") mount. Resets active or
// in-flight cold-starting sessions when effective access changes.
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
		// [C4] Covers both active SessionID and in-flight cold-starting turns.
		if m.resetMemberSessionOnPolicyChange(ctx, room.ID, latest, "Session reset after Owner updated workspace_access permissions.") {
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
