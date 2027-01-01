package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) leadMemberUpdate(ctx context.Context, room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	// Guardrail #1.5: Lead cannot modify itself via member update.
	if id == leadMem.CoworkerID {
		m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s reason=cannot_update_self", room.ID, leadMem.CoworkerID))
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: Room Lead cannot modify itself via member update", ErrForbidden)
	}
	if in.RoomMandate != nil {
		if err := m.validateStaffingTextSecrets(room.ID, leadMem.CoworkerID, "room_mandate", *in.RoomMandate); err != nil {
			return CoworkerMemberActionResult{}, err
		}
	}

	freshRoom, freshLeadMem, err := m.lockAndVerifyLeadStaffingRoom(room.ID, leadMem.CoworkerID, "coworker_member_update")
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}
	target, ok := findRoomMemberByID(freshRoom, id)
	if !ok {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, id, freshRoom.ID)
	}

	// Guardrail #3: Never assign role_tag=lead.
	var nextRole *string
	if strings.TrimSpace(in.RoleTag) != "" {
		rt, rerr := validateNonLeadRoleTag(in.RoleTag)
		if rerr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=role_lead_forbidden", freshRoom.ID, freshLeadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, rerr
		}
		nextRole = &rt
	}

	var nextAccess *map[string]string
	accessTightened := false
	if in.WorkspaceAccess != nil {
		capped, aerr := validateAndCapWorkspaceAccess(freshRoom, freshLeadMem, in.WorkspaceAccess, &target)
		if aerr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=workspace_access_ceiling", freshRoom.ID, freshLeadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, aerr
		}
		for _, ws := range freshRoom.Workspaces {
			prevEff := effectiveMemberMountAccess(ws, target)
			if prevEff == WorkspaceAccessRW && capped[ws.ID] != WorkspaceAccessRW {
				accessTightened = true
			}
		}
		// High #1 & P1-3: Always validate target blueprint runtime & permissions against
		// Lead ceiling and read-only/privileged agent_mode invariants whenever workspace_access
		// is updated (both widening ro->rw and tightening rw->ro).
		allAfterRO := areAccessMapMountsRO(freshRoom, capped)
		detail, derr := m.loadMemberBlueprint(freshRoom.ID, target)
		if derr != nil {
			m.groupSyncMu.Unlock()
			return CoworkerMemberActionResult{}, derr
		}
		leadCeiling, _ := m.effectiveLeadPermissionCeiling(freshRoom, freshLeadMem)
		if perr := m.validateStaffingRuntimeAndPerm(
			detail.Summary.Runtime.CLI,
			detail.Summary.Runtime.Model,
			detail.Summary.Runtime.Effort,
			detail.Summary.Runtime.AgentMode,
			detail.Summary.Permissions.CLIPermission,
			allAfterRO,
			leadCeiling,
		); perr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=blueprint_permission_or_mode_policy", freshRoom.ID, freshLeadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, perr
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

	if accessTightened {
		m.resetMemberSessionOnPolicyChange(ctx, freshRoom.ID, updatedMember, "Session reset after Lead tightened workspace_access permissions.")
		if freshMem, ferr := m.store.GetWorkroomMember(freshRoom.ID, id); ferr == nil {
			updatedMember = freshMem
		}
		if fr, ferr := m.store.GetWorkroom(freshRoom.ID); ferr == nil {
			updatedRoom = fr
		}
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

	// Guardrail #3.1 / #4: Pre-validate --destroy BEFORE removing or tearing down runtime.
	if in.Destroy && !member.Ephemeral {
		if strings.TrimSpace(member.ScopeRoot) != "" {
			m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=repo_local_protected_destroy", room.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot destroy repo-local coworker %q", ErrForbidden, id)
		}
		preRoom, preLead, lerr := m.lockAndVerifyLeadStaffingRoom(room.ID, leadMem.CoworkerID, "coworker_member_remove")
		if lerr != nil {
			return CoworkerMemberActionResult{}, lerr
		}
		detail, gerr := m.roster.Get(member.ScopeRoot, id)
		if gerr != nil {
			m.groupSyncMu.Unlock()
			return CoworkerMemberActionResult{}, gerr
		}
		if !isLeadCreatedBy(detail.Summary.CreatedBy) || strings.TrimSpace(detail.Summary.OriginRoomID) != preRoom.ID {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=owner_or_foreign_room_protected_destroy", preRoom.ID, preLead.CoworkerID, id))
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot destroy global coworker %q not created by this workroom's Lead (remove without --destroy instead)", ErrForbidden, id)
		}
		if refErr := m.checkGlobalCoworkerUnreferencedLocked(member.ScopeRoot, id, preRoom.ID); refErr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=referenced_elsewhere", preRoom.ID, preLead.CoworkerID, id))
			return CoworkerMemberActionResult{}, refErr
		}
		m.groupSyncMu.Unlock()
	}

	m.cancelAutoRotateForMember(room.ID, id)
	m.teardownMemberRuntime(ctx, room.ID, member)
	m.releaseEphemeralImagesForMember(room.ID, id)

	freshRoom, freshLeadMem, err := m.lockAndVerifyLeadStaffingRoom(room.ID, leadMem.CoworkerID, "coworker_member_remove")
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}
	freshMember, ok := findRoomMemberByID(freshRoom, id)
	if !ok {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, id, freshRoom.ID)
	}
	reattached, err := m.store.RemoveWorkroomMemberWithReattach(freshRoom.ID, id)
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, err
	}
	// Cleanup .tok/.ctx strictly AFTER DB removal (serialized with writeMemberAuthFilesIfPresent
	// via m.authFileMu) so concurrent turns/refreshes can never resurrect removed credentials.
	m.CleanupMemberTokenFile(freshRoom.ID, id)
	m.refreshActiveRoomLeadCache(freshRoom.ID)

	eventKind := RosterEventKindMemberLeft
	destroyedGlobal := false
	var destroyConflictErr error
	if in.Destroy {
		if freshMember.Ephemeral {
			eventKind = RosterEventKindMemberDestroyed
			_ = m.roster.DeleteRoomCoworker(freshRoom.ID, id)
		} else {
			// TOCTOU re-check under groupSyncMu after lock-free teardown: if another room or
			// Work Group referenced this global coworker during teardown, do NOT delete disk.
			if refErr := m.checkGlobalCoworkerUnreferencedLocked(freshMember.ScopeRoot, id, freshRoom.ID); refErr != nil {
				destroyConflictErr = refErr
			} else {
				eventKind = RosterEventKindMemberDestroyed
				destroyedGlobal = true
				_ = m.roster.Delete(freshMember.ScopeRoot, id)
			}
		}
	}

	m.recordRosterChangeAndNotify(freshRoom.ID, eventKind, protocol.WorkroomMessageMeta{
		RosterEventKind: eventKind,
		ActorID:         freshLeadMem.CoworkerID,
		RemovedMembers:  []string{id},
		UpdatedMembers:  reattached,
	}, false)

	updatedRoom, rerr := m.store.GetWorkroom(freshRoom.ID)
	m.groupSyncMu.Unlock()
	if rerr != nil {
		return CoworkerMemberActionResult{}, rerr
	}

	m.drainPendingRoomDeliveries(freshRoom.ID)
	if destroyedGlobal {
		m.emitRosterUpdated(freshMember.ScopeRoot)
	}
	m.emitWorkroomUpdated(updatedRoom)
	if destroyConflictErr != nil {
		m.recordStaffingAudit("coworker_member_remove", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=toctou_referenced_elsewhere", freshRoom.ID, freshLeadMem.CoworkerID, id))
		return CoworkerMemberActionResult{}, destroyConflictErr
	}
	m.recordStaffingAudit("coworker_member_remove", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s destroy=%v ephemeral=%v", freshRoom.ID, freshLeadMem.CoworkerID, id, in.Destroy, freshMember.Ephemeral))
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
	// Guardrail #1.5: Lead cannot refresh itself via member refresh (use /v1/coworker/refresh).
	if id == leadMem.CoworkerID {
		m.recordStaffingAudit("coworker_member_refresh", "rejected", fmt.Sprintf("room_id=%s actor=%s reason=cannot_refresh_self", room.ID, leadMem.CoworkerID))
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: Room Lead cannot refresh itself via member refresh (use coworker refresh instead)", ErrForbidden)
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
