package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) validateAndBuildMember(roomID string, spec protocol.WorkroomMemberInviteSpec) (protocol.WorkroomMember, error) {
	cowID := strings.TrimSpace(spec.CoworkerID)
	if err := ValidateCoworkerID(cowID); err != nil {
		return protocol.WorkroomMember{}, err
	}
	detail, err := m.roster.Get(spec.ScopeRoot, cowID)
	if err != nil {
		return protocol.WorkroomMember{}, err
	}
	if detail.Summary.TrustStatus != TrustStatusTrusted {
		return protocol.WorkroomMember{}, fmt.Errorf("%w: coworker %q is %s and must be trusted before joining a workroom", ErrUntrusted, cowID, detail.Summary.TrustStatus)
	}
	if err := m.validateRuntimeSpec(detail.Summary.Runtime.CLI, detail.Summary.Runtime.Model, detail.Summary.Runtime.Effort, detail.Summary.Runtime.AgentMode); err != nil {
		return protocol.WorkroomMember{}, err
	}
	access := make(map[string]string, len(spec.WorkspaceAccess))
	for k, v := range spec.WorkspaceAccess {
		v = strings.TrimSpace(v)
		if err := ValidateWorkspaceAccess(v); err != nil {
			return protocol.WorkroomMember{}, err
		}
		access[strings.TrimSpace(k)] = v
	}
	roleTag := strings.TrimSpace(spec.RoleTag)
	if roleTag != "" {
		var rerr error
		roleTag, rerr = NormalizeRoleTag(roleTag)
		if rerr != nil {
			return protocol.WorkroomMember{}, rerr
		}
	}
	reportsTo := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(spec.ReportsTo), "@"))
	if reportsTo != "" {
		if err := ValidateCoworkerID(reportsTo); err != nil {
			return protocol.WorkroomMember{}, fmt.Errorf("%w: invalid reports_to %q", ErrInvalidInput, spec.ReportsTo)
		}
	}
	mandate, err := ValidateRoomMandate(spec.RoomMandate)
	if err != nil {
		return protocol.WorkroomMember{}, err
	}
	return protocol.WorkroomMember{
		RoomID:          roomID,
		CoworkerID:      detail.Summary.ID,
		ScopeRoot:       detail.Summary.ScopeRoot,
		DisplayName:     detail.Summary.Name,
		Title:           detail.Summary.Title,
		Avatar:          detail.Summary.Avatar,
		Color:           detail.Summary.Color,
		RoleTag:         roleTag,
		ReportsTo:       reportsTo,
		RoomMandate:     mandate,
		WorkspaceAccess: access,
		Status:          MemberStatusIdle,
	}, nil
}

func (m *Manager) teardownMemberRuntime(ctx context.Context, roomID string, member protocol.WorkroomMember) {
	_, _ = m.abortMemberInternal(ctx, roomID, member.CoworkerID, false)
	if m.rt != nil && member.SessionID != "" && member.SessionAgentType != "" {
		m.rt.CloseSession(ctx, member.SessionAgentType, member.SessionID)
	}
	mk := memberKey{roomID: roomID, coworkerID: member.CoworkerID}
	m.mu.Lock()
	if st, ok := m.members[mk]; ok {
		delete(m.sessionIndex, st.sessionKey)
		delete(m.members, mk)
	}
	m.mu.Unlock()
}

func (m *Manager) InviteWorkroomMember(_ context.Context, req protocol.InviteWorkroomMemberRequest) (*protocol.InviteWorkroomMemberResponse, error) {
	m.groupSyncMu.Lock()
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	if len(room.Members) >= MaxMembersPerWorkroom {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: workroom %q reached maximum member limit (%d)", ErrInvalidInput, req.RoomID, MaxMembersPerWorkroom)
	}

	memberSpec := protocol.WorkroomMemberInviteSpec{
		CoworkerID:      req.CoworkerID,
		ScopeRoot:       req.ScopeRoot,
		WorkspaceAccess: req.WorkspaceAccess,
		RoleTag:         req.RoleTag,
		ReportsTo:       req.ReportsTo,
		RoomMandate:     req.RoomMandate,
	}
	member, err := m.validateAndBuildMember(room.ID, memberSpec)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}

	// Validate org tree invariants before inserting (including SetAsLead rebalance if requested).
	nextTopLead := room.LeadCoworkerID
	if req.SetAsLead {
		nextTopLead = member.CoworkerID
		member.RoleTag = RoleTagLead
		member.ReportsTo = ""
	}
	candidateNodes := make([]OrgNode, 0, len(room.Members)+1)
	for _, existing := range room.Members {
		role := existing.RoleTag
		if room.LeadCoworkerID != "" && existing.CoworkerID == room.LeadCoworkerID {
			role = RoleTagLead
		} else if role == "" {
			role = RoleTagMember
		}
		candidateNodes = append(candidateNodes, OrgNode{
			ID:        existing.CoworkerID,
			RoleTag:   role,
			ReportsTo: existing.ReportsTo,
			Mandate:   existing.RoomMandate,
		})
	}
	candidateNodes = append(candidateNodes, OrgNode{
		ID:        member.CoworkerID,
		RoleTag:   member.RoleTag,
		ReportsTo: member.ReportsTo,
		Mandate:   member.RoomMandate,
	})
	var rebalancedNodes []OrgNode
	if req.SetAsLead && room.LeadCoworkerID != "" && room.LeadCoworkerID != member.CoworkerID {
		candidateNodes, _ = RebalanceOnLeadChange(candidateNodes, room.LeadCoworkerID, member.CoworkerID)
		rebalancedNodes = candidateNodes
	}
	validatedOrg, err := ValidateOrgTree(candidateNodes, nextTopLead)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	for _, n := range validatedOrg {
		if n.ID == member.CoworkerID {
			member.RoleTag = n.RoleTag
			member.ReportsTo = n.ReportsTo
			member.RoomMandate = n.Mandate
		}
	}

	added, err := m.store.AddWorkroomMember(member)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if tok, terr := m.store.GetWorkroomToken(room.ID); terr == nil && strings.TrimSpace(tok) != "" {
		_, _, _ = m.writeMemberAuthFiles(room.ID, added.CoworkerID, tok)
	}

	meta := protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberJoined,
		AddedMembers:    []string{added.CoworkerID},
	}
	if req.SetAsLead {
		if len(rebalancedNodes) > 0 {
			if err := m.store.ApplyWorkroomOrgTx(room.ID, added.CoworkerID, room.Charter, validatedOrg); err != nil {
				m.groupSyncMu.Unlock()
				return nil, err
			}
		} else {
			leadID := added.CoworkerID
			if _, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{LeadCoworkerID: &leadID}); err != nil {
				m.groupSyncMu.Unlock()
				return nil, err
			}
		}
		m.refreshActiveRoomLeadCache(room.ID)
		meta.LeadCoworkerID = added.CoworkerID
	}

	m.recordRosterChangeAndNotify(room.ID, RosterEventKindMemberJoined, meta, boolOrDefault(req.NotifyLead, true))

	updated, err := m.store.GetWorkroom(room.ID)
	m.groupSyncMu.Unlock()
	if err != nil {
		return nil, err
	}
	m.emitWorkroomUpdated(updated)
	return &protocol.InviteWorkroomMemberResponse{
		OK:       true,
		Member:   added,
		Workroom: updated,
	}, nil
}

func (m *Manager) RemoveWorkroomMember(ctx context.Context, req protocol.RemoveWorkroomMemberRequest) (*protocol.RemoveWorkroomMemberResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}

	member, err := m.store.GetWorkroomMember(room.ID, req.CoworkerID)
	if err != nil {
		return nil, err
	}
	m.cancelAutoRotateForMember(room.ID, req.CoworkerID)

	// Keep potentially blocking runtime cancellation outside groupSyncMu.
	m.teardownMemberRuntime(ctx, room.ID, member)

	m.releaseEphemeralImagesForMember(room.ID, member.CoworkerID)
	m.CleanupMemberTokenFile(room.ID, member.CoworkerID)

	m.groupSyncMu.Lock()
	reattached, err := m.store.RemoveWorkroomMemberWithReattach(room.ID, member.CoworkerID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	m.refreshActiveRoomLeadCache(room.ID)

	m.recordRosterChangeAndNotify(room.ID, RosterEventKindMemberLeft, protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberLeft,
		RemovedMembers:  []string{member.CoworkerID},
		UpdatedMembers:  reattached,
	}, boolOrDefault(req.NotifyLead, true))

	updated, err := m.store.GetWorkroom(room.ID)
	m.groupSyncMu.Unlock()
	if err != nil {
		return nil, err
	}
	m.drainPendingRoomDeliveries(room.ID)
	m.emitWorkroomUpdated(updated)
	return &protocol.RemoveWorkroomMemberResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) SetWorkroomLead(_ context.Context, req protocol.SetWorkroomLeadRequest) (*protocol.SetWorkroomLeadResponse, error) {
	m.groupSyncMu.Lock()
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}

	leadID := strings.TrimSpace(req.LeadCoworkerID)
	if leadID != "" {
		if _, err := m.store.GetWorkroomMember(room.ID, leadID); err != nil {
			m.groupSyncMu.Unlock()
			return nil, fmt.Errorf("%w: coworker %q is not a member of workroom %q", ErrNotFound, leadID, room.ID)
		}
	}

	changed := leadID != room.LeadCoworkerID
	var updatedMembers []string
	if changed {
		nodes := make([]OrgNode, len(room.Members))
		for i, mem := range room.Members {
			role := mem.RoleTag
			if room.LeadCoworkerID != "" && mem.CoworkerID == room.LeadCoworkerID {
				role = RoleTagLead
			} else if role == "" {
				role = RoleTagMember
			}
			nodes[i] = OrgNode{
				ID:        mem.CoworkerID,
				RoleTag:   role,
				ReportsTo: mem.ReportsTo,
				Mandate:   mem.RoomMandate,
			}
		}
		rebalanced, changedIDs := RebalanceOnLeadChange(nodes, room.LeadCoworkerID, leadID)
		validated, verr := ValidateOrgTree(rebalanced, leadID)
		if verr != nil {
			m.groupSyncMu.Unlock()
			return nil, verr
		}
		if err := m.store.ApplyWorkroomOrgTx(room.ID, leadID, room.Charter, validated); err != nil {
			m.groupSyncMu.Unlock()
			return nil, err
		}
		updatedMembers = changedIDs
		m.refreshActiveRoomLeadCache(room.ID)
		m.recordRosterChangeAndNotify(room.ID, RosterEventKindLeadChanged, protocol.WorkroomMessageMeta{
			RosterEventKind: RosterEventKindLeadChanged,
			LeadCoworkerID:  leadID,
			UpdatedMembers:  updatedMembers,
		}, false)
	}
	updated, err := m.store.GetWorkroom(room.ID)
	m.groupSyncMu.Unlock()
	if err != nil {
		return nil, err
	}
	m.emitWorkroomUpdated(updated)
	return &protocol.SetWorkroomLeadResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) RefreshWorkroomMember(ctx context.Context, req protocol.RefreshWorkroomMemberRequest) (*protocol.RefreshWorkroomMemberResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	mode, err := normalizeRefreshMode(req.Mode)
	if err != nil {
		return nil, err
	}
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	member, err := m.store.GetWorkroomMember(req.RoomID, req.CoworkerID)
	if err != nil {
		return nil, err
	}

	status, updated, err := m.refreshSingleMember(ctx, room, member, mode, req.Note, req.HandoffSummary)
	if err != nil {
		return nil, err
	}
	return &protocol.RefreshWorkroomMemberResponse{
		OK:     true,
		Mode:   mode,
		Status: status,
		Member: updated,
	}, nil
}

func (m *Manager) RefreshWorkroomAll(ctx context.Context, req protocol.RefreshWorkroomAllRequest) (*protocol.RefreshWorkroomAllResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	mode, err := normalizeRefreshMode(req.Mode)
	if err != nil {
		return nil, err
	}
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	trimmedNote := strings.TrimSpace(req.Note)
	if len(trimmedNote) > MaxRefreshNoteBytes {
		return nil, fmt.Errorf("%w: refresh note exceeds maximum length (%d > %d bytes)", ErrInvalidInput, len(trimmedNote), MaxRefreshNoteBytes)
	}

	// Atomically record room-level feed epoch marker BEFORE member refreshes so all
	// member context_refresh rows deterministically land at id > epochMarkerID, and
	// do not emitWorkroomMessage separately (broadcast atomically via emitWorkroomUpdated).
	epochMarkerID, err := m.store.AdvanceFeedEpoch(room.ID, trimmedNote, m.nowTime().Unix())
	if err != nil {
		return nil, err
	}

	resp := &protocol.RefreshWorkroomAllResponse{
		OK:               true,
		Mode:             mode,
		EpochMarkerMsgID: epochMarkerID,
	}
	var startWrapups []func()
	for _, member := range room.Members {
		status, _, startWrapup, rerr := m.prepareRefreshSingleMember(ctx, room, member, mode, trimmedNote, "")
		if rerr != nil {
			for _, fn := range startWrapups {
				fn()
			}
			return nil, rerr
		}
		if startWrapup != nil {
			startWrapups = append(startWrapups, startWrapup)
		}
		switch status {
		case RefreshStatusWrappingUp:
			resp.WrappingUp = append(resp.WrappingUp, member.CoworkerID)
		case RefreshStatusQueued:
			resp.Queued = append(resp.Queued, member.CoworkerID)
		case RefreshStatusReset:
			resp.Reset = append(resp.Reset, member.CoworkerID)
		case RefreshStatusSkipped:
			resp.Skipped = append(resp.Skipped, member.CoworkerID)
		}
	}
	latest, err := m.store.GetWorkroom(room.ID)
	if err != nil {
		for _, fn := range startWrapups {
			fn()
		}
		return nil, err
	}
	resp.Workroom = latest
	m.emitWorkroomUpdated(latest)
	for _, fn := range startWrapups {
		fn()
	}
	return resp, nil
}

func (m *Manager) AbortWorkroomMember(ctx context.Context, req protocol.AbortWorkroomMemberRequest) (*protocol.AbortWorkroomMemberResponse, error) {
	member, err := m.AbortMember(ctx, req.RoomID, req.CoworkerID)
	if err != nil {
		return nil, err
	}
	return &protocol.AbortWorkroomMemberResponse{
		OK:     true,
		Member: member,
	}, nil
}
