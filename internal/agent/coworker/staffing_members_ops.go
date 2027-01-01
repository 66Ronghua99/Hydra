package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) leadMemberUpdate(room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}

	freshRoom, err := m.lockAndLoadNonArchivedRoom(room.ID)
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}
	target, ok := findRoomMemberByID(freshRoom, id)
	if !ok {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, id, freshRoom.ID)
	}

	// Guardrail #3: Never assign role_tag=lead or alter the top Lead's role/reporting line.
	var nextRole *string
	if strings.TrimSpace(in.RoleTag) != "" {
		if id == freshRoom.LeadCoworkerID {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=cannot_change_lead_role", freshRoom.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot change Room Lead role_tag", ErrForbidden)
		}
		rt, rerr := validateNonLeadRoleTag(in.RoleTag)
		if rerr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=role_lead_forbidden", freshRoom.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, rerr
		}
		nextRole = &rt
	}
	if in.ReportsTo != nil && id == freshRoom.LeadCoworkerID && strings.TrimSpace(*in.ReportsTo) != "" {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: Room Lead must report directly to @owner", ErrForbidden)
	}

	var nextAccess *map[string]string
	if in.WorkspaceAccess != nil {
		capped, aerr := validateAndCapWorkspaceAccess(freshRoom, leadMem, in.WorkspaceAccess, &target)
		if aerr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=workspace_access_ceiling", freshRoom.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, aerr
		}
		nextAccess = &capped
	}

	// Validate org tree invariants before persisting any org change.
	nodes := buildOrgNodesForRoom(freshRoom)
	for i := range nodes {
		if nodes[i].ID != id {
			continue
		}
		if nextRole != nil {
			nodes[i].RoleTag = *nextRole
		}
		if in.ReportsTo != nil {
			nodes[i].ReportsTo = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(*in.ReportsTo), "@"))
		}
		if in.RoomMandate != nil {
			mandate, merr := ValidateRoomMandate(*in.RoomMandate)
			if merr != nil {
				m.groupSyncMu.Unlock()
				return CoworkerMemberActionResult{}, merr
			}
			nodes[i].Mandate = mandate
		}
	}
	validatedOrg, orgErr := ValidateOrgTree(nodes, freshRoom.LeadCoworkerID)
	if orgErr != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, orgErr
	}

	var patch MemberPatch
	for _, n := range validatedOrg {
		if n.ID == id {
			rt := n.RoleTag
			rep := n.ReportsTo
			mand := n.Mandate
			patch.RoleTag = &rt
			patch.ReportsTo = &rep
			patch.RoomMandate = &mand
			break
		}
	}
	if nextAccess != nil {
		patch.WorkspaceAccess = nextAccess
	}

	updatedMember, uerr := m.store.UpdateWorkroomMember(freshRoom.ID, id, patch)
	if uerr != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, uerr
	}

	meta := protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberUpdated,
		ActorID:         leadMem.CoworkerID,
		UpdatedMembers:  []string{id},
	}
	m.recordRosterChangeAndNotify(freshRoom.ID, RosterEventKindMemberUpdated, meta, false)

	updatedRoom, rerr := m.store.GetWorkroom(freshRoom.ID)
	m.groupSyncMu.Unlock()
	if rerr != nil {
		updatedRoom = freshRoom
	}

	m.recordStaffingAudit("coworker_member_update", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s", freshRoom.ID, leadMem.CoworkerID, id))
	m.emitWorkroomUpdated(updatedRoom)
	return CoworkerMemberActionResult{
		OK:       true,
		Action:   "update",
		Member:   &updatedMember,
		Workroom: &updatedRoom,
	}, nil
}

func (m *Manager) leadMemberRemove(ctx context.Context, room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	// Guardrail #3: Lead may never remove itself.
	if id == leadMem.CoworkerID {
		m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s reason=cannot_remove_self", room.ID, leadMem.CoworkerID))
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: Room Lead cannot remove itself from the workroom", ErrForbidden)
	}

	member, ok := findRoomMemberByID(room, id)
	if !ok {
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, id, room.ID)
	}

	// Guardrail #4: Pre-validate --destroy BEFORE removing or tearing down runtime.
	if in.Destroy && !member.Ephemeral {
		detail, gerr := m.roster.Get(member.ScopeRoot, id)
		if gerr != nil {
			return CoworkerMemberActionResult{}, gerr
		}
		if !isLeadCreatedBy(detail.Summary.CreatedBy) {
			m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=owner_protected_destroy", room.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot destroy Owner-created global coworker %q (remove without --destroy instead)", ErrForbidden, id)
		}
		activeRooms, rerr := m.store.ListNonArchivedRoomsForMember(member.ScopeRoot, id)
		if rerr != nil {
			return CoworkerMemberActionResult{}, rerr
		}
		var otherRooms []string
		for _, rid := range activeRooms {
			if rid != room.ID {
				otherRooms = append(otherRooms, rid)
			}
		}
		if len(otherRooms) > 0 {
			m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=in_other_active_rooms", room.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot destroy global coworker %q while it belongs to other non-archived workroom(s): %s", ErrConflict, id, strings.Join(otherRooms, ", "))
		}
	}

	m.cancelAutoRotateForMember(room.ID, id)
	m.teardownMemberRuntime(ctx, room.ID, member)
	m.releaseEphemeralImagesForMember(room.ID, id)
	m.CleanupMemberTokenFile(room.ID, id)

	m.groupSyncMu.Lock()
	reattached, err := m.store.RemoveWorkroomMemberWithReattach(room.ID, id)
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, err
	}
	m.refreshActiveRoomLeadCache(room.ID)

	eventKind := RosterEventKindMemberLeft
	if in.Destroy {
		eventKind = RosterEventKindMemberDestroyed
		if member.Ephemeral {
			_ = m.roster.DeleteRoomCoworker(room.ID, id)
		} else {
			_ = m.roster.Delete(member.ScopeRoot, id)
		}
	}

	m.recordRosterChangeAndNotify(room.ID, eventKind, protocol.WorkroomMessageMeta{
		RosterEventKind: eventKind,
		ActorID:         leadMem.CoworkerID,
		RemovedMembers:  []string{id},
		UpdatedMembers:  reattached,
	}, false)

	updatedRoom, rerr := m.store.GetWorkroom(room.ID)
	m.groupSyncMu.Unlock()
	if rerr != nil {
		return CoworkerMemberActionResult{}, rerr
	}

	m.drainPendingRoomDeliveries(room.ID)
	m.recordStaffingAudit("coworker_member_remove", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s destroy=%v ephemeral=%v", room.ID, leadMem.CoworkerID, id, in.Destroy, member.Ephemeral))
	if in.Destroy && !member.Ephemeral {
		m.emitRosterUpdated(member.ScopeRoot)
	}
	m.emitWorkroomUpdated(updatedRoom)
	return CoworkerMemberActionResult{
		OK:       true,
		Action:   "remove",
		Workroom: &updatedRoom,
	}, nil
}

func (m *Manager) leadMemberAbort(ctx context.Context, room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	if id == leadMem.CoworkerID {
		m.recordStaffingAudit("coworker_member_abort", "rejected", fmt.Sprintf("room_id=%s actor=%s reason=cannot_abort_self", room.ID, leadMem.CoworkerID))
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: Room Lead cannot abort its own active turn", ErrForbidden)
	}
	if _, ok := findRoomMemberByID(room, id); !ok {
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, id, room.ID)
	}

	updatedMember, err := m.AbortMember(ctx, room.ID, id)
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}

	meta := protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberAborted,
		ActorID:         leadMem.CoworkerID,
		UpdatedMembers:  []string{id},
	}
	m.appendStaffingSystemNotice(room.ID, RosterEventKindMemberAborted, meta)
	m.recordStaffingAudit("coworker_member_abort", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s", room.ID, leadMem.CoworkerID, id))
	if freshRoom, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
		m.emitWorkroomUpdated(freshRoom)
	}

	return CoworkerMemberActionResult{
		OK:     true,
		Action: "abort",
		Member: &updatedMember,
	}, nil
}

func normalizeLeadRefreshMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", RefreshModeGraceful:
		return RefreshModeGraceful, nil
	case "hard", RefreshModeForce:
		return RefreshModeForce, nil
	default:
		return "", fmt.Errorf("%w: unsupported refresh mode %q (want graceful or hard)", ErrInvalidInput, raw)
	}
}

func (m *Manager) leadMemberRefresh(ctx context.Context, room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	targetMember, ok := findRoomMemberByID(room, id)
	if !ok {
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, id, room.ID)
	}
	mode, err := normalizeLeadRefreshMode(in.Mode)
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}

	status, updatedMember, err := m.refreshSingleMember(ctx, room, targetMember, mode, in.Note, "")
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}

	meta := protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberRefreshed,
		ActorID:         leadMem.CoworkerID,
		UpdatedMembers:  []string{id},
	}
	m.appendStaffingSystemNotice(room.ID, RosterEventKindMemberRefreshed, meta)
	m.recordStaffingAudit("coworker_member_refresh", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s mode=%s status=%s", room.ID, leadMem.CoworkerID, id, mode, status))
	if freshRoom, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
		m.emitWorkroomUpdated(freshRoom)
	}

	return CoworkerMemberActionResult{
		OK:     true,
		Action: "refresh",
		Status: status,
		Member: &updatedMember,
	}, nil
}

func (m *Manager) appendStaffingSystemNotice(roomID, kind string, meta protocol.WorkroomMessageMeta) {
	body := formatRosterSystemNoticeBody(kind, meta, false, "")
	msg, err := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeSystem,
		SenderID:   "system",
		Recipients: []string{},
		Kind:       MessageKindSystemNotice,
		BodyMD:     body,
		Meta:       &meta,
	})
	if err == nil {
		m.emitWorkroomMessage(roomID, msg)
	}
}
