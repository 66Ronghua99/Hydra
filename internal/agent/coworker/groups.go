package coworker

import (
	"context"
	"fmt"
	"strings"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func isMemberStatusActive(status string) bool {
	return status == MemberStatusRunning || status == MemberStatusWaitingInput
}

func (m *Manager) isMemberInFlight(roomID, coworkerID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	st, ok := m.members[memberKey{roomID: roomID, coworkerID: coworkerID}]
	return ok && st.inFlight
}

func boolOrDefault(ptr *bool, fallback bool) bool {
	if ptr == nil {
		return fallback
	}
	return *ptr
}

func slugifyGroupID(name string) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			prevDash = false
		case r == '-' || r == '_' || unicode.IsSpace(r):
			if b.Len() > 0 && !prevDash {
				b.WriteByte('-')
				prevDash = true
			}
		}
		if b.Len() >= 40 {
			break
		}
	}
	slug := strings.Trim(b.String(), "-_")
	if slug == "" {
		slug = "group"
	}
	if !((slug[0] >= 'a' && slug[0] <= 'z') || (slug[0] >= '0' && slug[0] <= '9')) {
		slug = "g-" + slug
	}
	if len(slug) > 40 {
		slug = slug[:40]
	}
	return slug
}

func (m *Manager) allocateGroupID(requestedID, name string) (string, error) {
	id := strings.TrimSpace(requestedID)
	if id != "" {
		if err := ValidateCoworkerID(id); err != nil {
			return "", fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, requestedID)
		}
		return id, nil
	}
	base := slugifyGroupID(name)
	if _, err := m.store.GetCoworkerGroup(base); err != nil {
		return base, nil
	}
	for i := 2; i <= 99; i++ {
		cand := fmt.Sprintf("%s-%d", base, i)
		if len(cand) > 48 {
			cand = fmt.Sprintf("%s-%d", base[:48-len(fmt.Sprintf("-%d", i))], i)
		}
		if _, err := m.store.GetCoworkerGroup(cand); err != nil {
			return cand, nil
		}
	}
	suffix, err := randomHex(3)
	if err != nil {
		return "", err
	}
	if len(base) > 41 {
		base = base[:41]
	}
	return base + "-" + suffix, nil
}

func (m *Manager) hydrateGroupDTO(g StoredCoworkerGroup) protocol.CoworkerGroup {
	members := make([]protocol.CoworkerGroupMemberView, 0, len(g.Members))
	for _, gm := range g.Members {
		view := protocol.CoworkerGroupMemberView{
			CoworkerID:       gm.CoworkerID,
			ScopeRoot:        gm.ScopeRoot,
			DefaultAccess:    gm.DefaultAccess,
			RoleTag:          gm.RoleTag,
			DefaultReportsTo: gm.DefaultReportsTo,
			DefaultMandate:   gm.DefaultMandate,
			SortOrder:        gm.SortOrder,
			TrustStatus:      "missing",
		}
		if detail, err := m.roster.Get(gm.ScopeRoot, gm.CoworkerID); err == nil {
			view.DisplayName = detail.Summary.Name
			view.Title = detail.Summary.Title
			view.Avatar = detail.Summary.Avatar
			view.Color = detail.Summary.Color
			view.TrustStatus = detail.Summary.TrustStatus
			view.CLI = detail.Summary.Runtime.CLI
		}
		members = append(members, view)
	}
	return protocol.CoworkerGroup{
		ID:              g.ID,
		Name:            g.Name,
		Description:     g.Description,
		DefaultLeadID:   g.DefaultLeadID,
		DefaultCharter:  g.DefaultCharter,
		Revision:        g.Revision,
		Members:         members,
		LinkedRoomCount: g.LinkedRoomCount,
		CreatedAt:       g.CreatedAt,
		UpdatedAt:       g.UpdatedAt,
	}
}

func (m *Manager) emitGroupsUpdated() {
	if m.onEvent == nil {
		return
	}
	stored, err := m.store.ListCoworkerGroups()
	if err != nil {
		return
	}
	groups := make([]protocol.CoworkerGroup, 0, len(stored))
	for _, g := range stored {
		groups = append(groups, m.hydrateGroupDTO(g))
	}
	m.onEvent(protocol.EventCoworkerGroupsUpdated, protocol.CoworkerGroupsUpdatedEvent{
		MachineID: m.machineID,
		Groups:    groups,
	})
}

func (m *Manager) normalizeGroupMemberSpecs(specs []protocol.CoworkerGroupMemberSpec) ([]StoredCoworkerGroupMember, error) {
	out := make([]StoredCoworkerGroupMember, 0, len(specs))
	for i, spec := range specs {
		normScope := ""
		if strings.TrimSpace(spec.ScopeRoot) != "" {
			var err error
			normScope, err = NormalizeScopeRoot(spec.ScopeRoot, m.fsPolicy())
			if err != nil {
				return nil, err
			}
		}
		out = append(out, StoredCoworkerGroupMember{
			CoworkerID:       strings.TrimSpace(spec.CoworkerID),
			ScopeRoot:        normScope,
			DefaultAccess:    strings.TrimSpace(spec.DefaultAccess),
			RoleTag:          strings.TrimSpace(spec.RoleTag),
			DefaultReportsTo: strings.TrimSpace(spec.DefaultReportsTo),
			DefaultMandate:   strings.TrimSpace(spec.DefaultMandate),
			SortOrder:        i,
		})
	}
	return out, nil
}

// --- Work Group Read RPCs ---

func (m *Manager) ListCoworkerGroups(_ context.Context, _ protocol.ListCoworkerGroupsRequest) (*protocol.ListCoworkerGroupsResponse, error) {
	stored, err := m.store.ListCoworkerGroups()
	if err != nil {
		return nil, err
	}
	groups := make([]protocol.CoworkerGroup, 0, len(stored))
	for _, g := range stored {
		groups = append(groups, m.hydrateGroupDTO(g))
	}
	return &protocol.ListCoworkerGroupsResponse{
		MachineID: m.machineID,
		Groups:    groups,
	}, nil
}

func (m *Manager) GetCoworkerGroup(_ context.Context, req protocol.GetCoworkerGroupRequest) (*protocol.GetCoworkerGroupResponse, error) {
	stored, err := m.store.GetCoworkerGroup(req.GroupID)
	if err != nil {
		return nil, err
	}
	return &protocol.GetCoworkerGroupResponse{
		Group: m.hydrateGroupDTO(stored),
	}, nil
}

func (m *Manager) PreviewWorkroomGroupSync(ctx context.Context, req protocol.PreviewWorkroomGroupSyncRequest) (*protocol.PreviewWorkroomGroupSyncResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	group, err := m.store.GetCoworkerGroup(req.GroupID)
	if err != nil {
		return nil, err
	}
	_, hasLink, err := m.store.GetWorkroomGroupLink(room.ID, group.ID)
	if err != nil {
		return nil, err
	}
	_, report, err := m.evaluateAndApplyGroupSync(ctx, room, group, groupSyncOptions{
		DryRun:        true,
		ApplyRemovals: hasLink,
	})
	if err != nil {
		return nil, err
	}
	return &protocol.PreviewWorkroomGroupSyncResponse{
		Report: report,
	}, nil
}

// --- Work Group Write RPCs ---

func (m *Manager) CreateCoworkerGroup(_ context.Context, req protocol.CreateCoworkerGroupRequest) (*protocol.CreateCoworkerGroupResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if _, err := ValidateGroupName(req.Name); err != nil {
		return nil, err
	}
	members, err := m.normalizeGroupMemberSpecs(req.Members)
	if err != nil {
		return nil, err
	}
	groupID, err := m.allocateGroupID(req.ID, req.Name)
	if err != nil {
		return nil, err
	}
	created, err := m.store.CreateCoworkerGroup(StoredCoworkerGroup{
		ID:             groupID,
		Name:           req.Name,
		Description:    req.Description,
		DefaultLeadID:  req.DefaultLeadID,
		DefaultCharter: req.DefaultCharter,
		Members:        members,
	})
	if err != nil {
		return nil, err
	}
	m.emitGroupsUpdated()
	return &protocol.CreateCoworkerGroupResponse{
		OK:    true,
		Group: m.hydrateGroupDTO(created),
	}, nil
}

func (m *Manager) UpdateCoworkerGroup(ctx context.Context, req protocol.UpdateCoworkerGroupRequest) (*protocol.UpdateCoworkerGroupResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	patch := GroupPatch{
		Name:           req.Name,
		Description:    req.Description,
		DefaultLeadID:  req.DefaultLeadID,
		DefaultCharter: req.DefaultCharter,
	}
	if req.Members != nil {
		members, err := m.normalizeGroupMemberSpecs(*req.Members)
		if err != nil {
			return nil, err
		}
		patch.Members = &members
	}

	updated, err := m.store.UpdateCoworkerGroup(req.GroupID, patch)
	if err != nil {
		return nil, err
	}
	m.emitGroupsUpdated()

	links, err := m.store.ListLinkedRoomsForGroup(updated.ID)
	if err != nil {
		return nil, err
	}

	resp := &protocol.UpdateCoworkerGroupResponse{
		OK:    true,
		Group: m.hydrateGroupDTO(updated),
	}
	if len(links) > 0 {
		resp.RoomReports = make(map[string]protocol.GroupSyncReport)
	}

	// Propagate per linked room in isolated transactions (never touch archived/completed or read-only).
	for _, link := range links {
		m.groupSyncMu.Lock()
		room, rerr := m.store.GetWorkroom(link.RoomID)
		if rerr != nil {
			m.groupSyncMu.Unlock()
			continue
		}
		if room.Status != WorkroomStatusActive && room.Status != WorkroomStatusPaused {
			m.groupSyncMu.Unlock()
			continue
		}
		// Re-check latest link & group state under groupSyncMu to prevent stale snapshots.
		freshLink, hasLink, lerr := m.store.GetWorkroomGroupLink(room.ID, updated.ID)
		if lerr != nil || !hasLink {
			m.groupSyncMu.Unlock()
			continue
		}
		freshGroup, gerr := m.store.GetCoworkerGroup(updated.ID)
		if gerr != nil {
			m.groupSyncMu.Unlock()
			continue
		}
		if freshLink.SyncMode == GroupSyncModeAuto && !m.isReadOnly() {
			syncedRoom, report, serr := m.evaluateAndApplyGroupSync(ctx, room, freshGroup, groupSyncOptions{
				DryRun:             false,
				SyncMode:           GroupSyncModeAuto,
				ApplyRemovals:      true,
				ForceRemoveRunning: false,
				NotifyLead:         true,
				EventKind:          RosterEventKindGroupSynced,
				UpdateLink:         true,
			})
			m.groupSyncMu.Unlock()
			if serr != nil {
				continue
			}
			resp.SyncedRoomIDs = append(resp.SyncedRoomIDs, room.ID)
			resp.RoomReports[room.ID] = report
			m.emitWorkroomUpdated(syncedRoom)
		} else {
			m.groupSyncMu.Unlock()
			// Manual mode: zero member mutation; re-read room so hydrated LinkedGroups
			// reflects out_of_sync=true & pending counts, and push workroom.updated.
			resp.PendingRoomIDs = append(resp.PendingRoomIDs, room.ID)
			m.emitWorkroomUpdated(room)
		}
	}

	return resp, nil
}

func (m *Manager) DeleteCoworkerGroup(_ context.Context, req protocol.DeleteCoworkerGroupRequest) (*protocol.DeleteCoworkerGroupResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	linkedRoomIDs, err := m.store.DeleteCoworkerGroup(req.GroupID)
	if err != nil {
		return nil, err
	}
	m.emitGroupsUpdated()
	for _, rid := range linkedRoomIDs {
		if rm, gerr := m.store.GetWorkroom(rid); gerr == nil {
			m.emitWorkroomUpdated(rm)
		}
	}
	return &protocol.DeleteCoworkerGroupResponse{OK: true}, nil
}

func (m *Manager) ImportGroupToWorkroom(ctx context.Context, req protocol.ImportGroupToWorkroomRequest) (*protocol.ImportGroupToWorkroomResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	syncMode, err := ValidateGroupSyncMode(req.SyncMode)
	if err != nil {
		return nil, err
	}

	m.groupSyncMu.Lock()
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if room.Status == WorkroomStatusArchived || room.Status == WorkroomStatusCompleted {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: workroom %q is %s", ErrConflict, req.RoomID, room.Status)
	}
	group, err := m.store.GetCoworkerGroup(req.GroupID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}

	updatedRoom, report, err := m.evaluateAndApplyGroupSync(ctx, room, group, groupSyncOptions{
		DryRun:        false,
		SyncMode:      syncMode,
		ApplyLead:     req.ApplyLead,
		ApplyCharter:  true,
		ApplyRemovals: false,
		NotifyLead:    boolOrDefault(req.NotifyLead, true),
		EventKind:     RosterEventKindGroupImported,
		UpdateLink:    true,
	})
	m.groupSyncMu.Unlock()
	if err != nil {
		return nil, err
	}
	m.emitWorkroomUpdated(updatedRoom)
	m.emitGroupsUpdated()
	return &protocol.ImportGroupToWorkroomResponse{
		OK:       true,
		Workroom: updatedRoom,
		Report:   report,
	}, nil
}

func (m *Manager) SyncWorkroomGroup(ctx context.Context, req protocol.SyncWorkroomGroupRequest) (*protocol.SyncWorkroomGroupResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}

	m.groupSyncMu.Lock()
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if room.Status == WorkroomStatusArchived || room.Status == WorkroomStatusCompleted {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: workroom %q is %s", ErrConflict, req.RoomID, room.Status)
	}
	group, err := m.store.GetCoworkerGroup(req.GroupID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	link, hasLink, err := m.store.GetWorkroomGroupLink(room.ID, group.ID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if !hasLink {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: group %q is not linked to workroom %q", ErrNotFound, group.ID, room.ID)
	}

	updatedRoom, report, err := m.evaluateAndApplyGroupSync(ctx, room, group, groupSyncOptions{
		DryRun:             false,
		SyncMode:           link.SyncMode,
		ApplyRemovals:      req.ApplyRemovals,
		ForceRemoveRunning: req.ForceRemoveRunning,
		NotifyLead:         boolOrDefault(req.NotifyLead, true),
		EventKind:          RosterEventKindGroupSynced,
		UpdateLink:         true,
	})
	m.groupSyncMu.Unlock()
	if err != nil {
		return nil, err
	}
	m.emitWorkroomUpdated(updatedRoom)
	return &protocol.SyncWorkroomGroupResponse{
		OK:       true,
		Workroom: updatedRoom,
		Report:   report,
	}, nil
}

func (m *Manager) UpdateWorkroomGroupLink(_ context.Context, req protocol.UpdateWorkroomGroupLinkRequest) (*protocol.UpdateWorkroomGroupLinkResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	if req.Unbind {
		if err := m.store.DeleteWorkroomGroupLink(room.ID, req.GroupID); err != nil {
			return nil, err
		}
	} else {
		if req.SyncMode == nil {
			return nil, fmt.Errorf("%w: sync_mode or unbind is required", ErrInvalidInput)
		}
		if err := m.store.UpdateWorkroomGroupLinkSyncMode(room.ID, req.GroupID, *req.SyncMode); err != nil {
			return nil, err
		}
	}
	updated, err := m.store.GetWorkroom(room.ID)
	if err != nil {
		return nil, err
	}
	m.emitWorkroomUpdated(updated)
	m.emitGroupsUpdated()
	return &protocol.UpdateWorkroomGroupLinkResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

// --- Shared Fail-Closed Import & Sync Pipeline ---
