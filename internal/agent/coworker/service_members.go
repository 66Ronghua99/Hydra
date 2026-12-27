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
	return protocol.WorkroomMember{
		RoomID:          roomID,
		CoworkerID:      detail.Summary.ID,
		ScopeRoot:       detail.Summary.ScopeRoot,
		DisplayName:     detail.Summary.Name,
		Title:           detail.Summary.Title,
		Avatar:          detail.Summary.Avatar,
		Color:           detail.Summary.Color,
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
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	if len(room.Members) >= MaxMembersPerWorkroom {
		return nil, fmt.Errorf("%w: workroom %q reached maximum member limit (%d)", ErrInvalidInput, req.RoomID, MaxMembersPerWorkroom)
	}

	memberSpec := protocol.WorkroomMemberInviteSpec{
		CoworkerID:      req.CoworkerID,
		ScopeRoot:       req.ScopeRoot,
		WorkspaceAccess: req.WorkspaceAccess,
	}
	member, err := m.validateAndBuildMember(room.ID, memberSpec)
	if err != nil {
		return nil, err
	}

	added, err := m.store.AddWorkroomMember(member)
	if err != nil {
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
		leadID := added.CoworkerID
		if _, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{LeadCoworkerID: &leadID}); err != nil {
			return nil, err
		}
		meta.LeadCoworkerID = leadID
	}

	m.recordRosterChangeAndNotify(room.ID, RosterEventKindMemberJoined, meta, boolOrDefault(req.NotifyLead, true))

	updated, err := m.store.GetWorkroom(room.ID)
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

	m.teardownMemberRuntime(ctx, room.ID, member)

	m.releaseEphemeralImagesForMember(room.ID, member.CoworkerID)
	m.CleanupMemberTokenFile(room.ID, member.CoworkerID)

	if err := m.store.RemoveWorkroomMember(room.ID, member.CoworkerID); err != nil {
		return nil, err
	}
	if room.LeadCoworkerID == member.CoworkerID {
		empty := ""
		_, _ = m.store.UpdateWorkroom(room.ID, WorkroomPatch{LeadCoworkerID: &empty})
	}

	m.recordRosterChangeAndNotify(room.ID, RosterEventKindMemberLeft, protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberLeft,
		RemovedMembers:  []string{member.CoworkerID},
	}, boolOrDefault(req.NotifyLead, true))

	updated, err := m.store.GetWorkroom(room.ID)
	if err != nil {
		return nil, err
	}
	m.emitWorkroomUpdated(updated)
	return &protocol.RemoveWorkroomMemberResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) SetWorkroomLead(_ context.Context, req protocol.SetWorkroomLeadRequest) (*protocol.SetWorkroomLeadResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}

	leadID := strings.TrimSpace(req.LeadCoworkerID)
	if leadID != "" {
		if _, err := m.store.GetWorkroomMember(room.ID, leadID); err != nil {
			return nil, fmt.Errorf("%w: coworker %q is not a member of workroom %q", ErrNotFound, leadID, room.ID)
		}
	}

	changed := leadID != room.LeadCoworkerID
	updated, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{LeadCoworkerID: &leadID})
	if err != nil {
		return nil, err
	}
	if changed {
		m.recordRosterChangeAndNotify(room.ID, RosterEventKindLeadChanged, protocol.WorkroomMessageMeta{
			RosterEventKind: RosterEventKindLeadChanged,
			LeadCoworkerID:  leadID,
		}, false)
		if fresh, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
			updated = fresh
		}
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
