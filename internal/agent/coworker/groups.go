package coworker

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	goruntime "runtime"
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

type groupSyncOptions struct {
	DryRun             bool
	SyncMode           string
	ApplyLead          bool
	ApplyCharter       bool
	ApplyRemovals      bool
	ForceRemoveRunning bool
	NotifyLead         bool
	EventKind          string
	UpdateLink         bool
}

func canonicalScopeKey(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if eval, err := filepath.EvalSymlinks(clean); err == nil && strings.TrimSpace(eval) != "" {
		clean = filepath.Clean(eval)
	}
	slash := filepath.ToSlash(clean)
	if goruntime.GOOS == "windows" || goruntime.GOOS == "darwin" {
		slash = strings.ToLower(slash)
	}
	return strings.TrimRight(slash, "/")
}

func sameCanonicalScope(a, b string) bool {
	return canonicalScopeKey(a) == canonicalScopeKey(b)
}

func buildRoomWorkspaceScopeKeys(workspaces []protocol.WorkroomWorkspaceMount) map[string]struct{} {
	keys := make(map[string]struct{}, len(workspaces)*2)
	for _, ws := range workspaces {
		if k := canonicalScopeKey(ws.Path); k != "" {
			keys[k] = struct{}{}
		}
		if eff := effectiveMountPath(ws); eff != "" {
			if k := canonicalScopeKey(eff); k != "" {
				keys[k] = struct{}{}
			}
		}
	}
	return keys
}

func buildMemberWorkspaceAccessForRoom(workspaces []protocol.WorkroomWorkspaceMount, defaultAccess string) map[string]string {
	access := strings.TrimSpace(strings.ToLower(defaultAccess))
	if access != WorkspaceAccessRW {
		access = WorkspaceAccessRO
	}
	out := make(map[string]string, len(workspaces))
	for _, ws := range workspaces {
		eff := access
		if ws.Access == WorkspaceAccessRO {
			eff = WorkspaceAccessRO
		}
		out[ws.ID] = eff
	}
	return out
}

func (m *Manager) evaluateAndApplyGroupSync(
	ctx context.Context,
	room protocol.WorkroomSummary,
	group StoredCoworkerGroup,
	opts groupSyncOptions,
) (protocol.WorkroomSummary, protocol.GroupSyncReport, error) {
	report := protocol.GroupSyncReport{
		GroupID:   group.ID,
		GroupName: group.Name,
		DryRun:    opts.DryRun,
		TargetRev: group.Revision,
	}

	roomMembersByID := make(map[string]protocol.WorkroomMember, len(room.Members))
	for _, mem := range room.Members {
		roomMembersByID[mem.CoworkerID] = mem
	}
	wsScopeKeys := buildRoomWorkspaceScopeKeys(room.Workspaces)

	existingLink, hasLink, err := m.store.GetWorkroomGroupLink(room.ID, group.ID)
	if err != nil {
		return protocol.WorkroomSummary{}, report, err
	}

	// Build union of current member IDs belonging to OTHER linked groups of this room
	// so multi-group shared members are never removed when dropped from one group.
	otherGroupMemberIDs := make(map[string]struct{})
	if allLinks, lerr := m.store.ListLinkedGroupsForRoom(room.ID); lerr == nil {
		for _, other := range allLinks {
			if other.GroupID == group.ID {
				continue
			}
			if og, gerr := m.store.GetCoworkerGroup(other.GroupID); gerr == nil {
				for _, om := range og.Members {
					otherGroupMemberIDs[om.CoworkerID] = struct{}{}
				}
			}
		}
	}

	// Track exact synced_member_ids_json for this (room, group) binding.
	nextSyncedSet := make(map[string]struct{})
	if hasLink {
		for _, sid := range existingLink.SyncedMemberIDs {
			if _, inRoom := roomMembersByID[sid]; inRoom {
				nextSyncedSet[sid] = struct{}{}
			}
		}
	}

	curGroupMemberSet := make(map[string]struct{}, len(group.Members))
	for _, gm := range group.Members {
		curGroupMemberSet[gm.CoworkerID] = struct{}{}
	}

	// 1. Evaluate removals FIRST when ApplyRemovals is enabled so freed slots are
	//    visible to additions (and running members are never force-killed unless confirmed).
	var toRemove []protocol.WorkroomMember
	if hasLink && (opts.ApplyRemovals || opts.DryRun) {
		for _, syncedID := range existingLink.SyncedMemberIDs {
			mem, inRoom := roomMembersByID[syncedID]
			if !inRoom {
				continue
			}
			if _, stillInGroup := curGroupMemberSet[syncedID]; stillInGroup {
				continue
			}
			if _, inOtherGroup := otherGroupMemberIDs[syncedID]; inOtherGroup {
				// Still owned by another linked group; drop from this group's tracked set without kicking.
				delete(nextSyncedSet, syncedID)
				continue
			}
			if isMemberStatusActive(mem.Status) || m.isMemberInFlight(room.ID, syncedID) {
				if opts.ForceRemoveRunning && !opts.DryRun {
					toRemove = append(toRemove, mem)
					report.Removed = append(report.Removed, syncedID)
					delete(nextSyncedSet, syncedID)
				} else {
					report.PendingRemovalsRunning = append(report.PendingRemovalsRunning, syncedID)
					// Keep in nextSyncedSet until actually removed or unbound.
					nextSyncedSet[syncedID] = struct{}{}
				}
			} else {
				toRemove = append(toRemove, mem)
				report.Removed = append(report.Removed, syncedID)
				delete(nextSyncedSet, syncedID)
			}
		}
	}

	// 2. Evaluate additions through the strict Fail-Closed verification pipeline.
	projectedCount := len(room.Members) - len(toRemove)
	var toAdd []protocol.WorkroomMember
	for _, gm := range group.Members {
		if existing, exists := roomMembersByID[gm.CoworkerID]; exists {
			if sameCanonicalScope(existing.ScopeRoot, gm.ScopeRoot) {
				report.SkippedExisting = append(report.SkippedExisting, gm.CoworkerID)
			} else {
				report.SkippedConflict = append(report.SkippedConflict, protocol.GroupSyncSkippedMember{
					CoworkerID: gm.CoworkerID,
					ScopeRoot:  gm.ScopeRoot,
					Reason:     "coworker id already exists in workroom under a different scope",
				})
			}
			continue
		}

		// Live blueprint + ConfigHash + TrustStatus verification from disk.
		detail, gerr := m.roster.Get(gm.ScopeRoot, gm.CoworkerID)
		if gerr != nil {
			report.SkippedUntrusted = append(report.SkippedUntrusted, protocol.GroupSyncSkippedMember{
				CoworkerID: gm.CoworkerID,
				ScopeRoot:  gm.ScopeRoot,
				Reason:     "coworker blueprint not found on disk",
			})
			continue
		}
		if detail.Summary.TrustStatus != TrustStatusTrusted {
			report.SkippedUntrusted = append(report.SkippedUntrusted, protocol.GroupSyncSkippedMember{
				CoworkerID: gm.CoworkerID,
				ScopeRoot:  gm.ScopeRoot,
				Reason:     fmt.Sprintf("coworker trust_status is %s", detail.Summary.TrustStatus),
			})
			continue
		}
		if rerr := m.validateRuntimeSpec(detail.Summary.Runtime.CLI, detail.Summary.Runtime.Model, detail.Summary.Runtime.Effort, detail.Summary.Runtime.AgentMode); rerr != nil {
			report.SkippedUntrusted = append(report.SkippedUntrusted, protocol.GroupSyncSkippedMember{
				CoworkerID: gm.CoworkerID,
				ScopeRoot:  gm.ScopeRoot,
				Reason:     "runtime policy restricted: " + rerr.Error(),
			})
			continue
		}

		// Project-Local same-scope check: repo-local coworker MUST match a mounted workroom workspace.
		if strings.TrimSpace(detail.Summary.ScopeRoot) != "" {
			if _, ok := wsScopeKeys[canonicalScopeKey(detail.Summary.ScopeRoot)]; !ok {
				report.SkippedScopeMismatch = append(report.SkippedScopeMismatch, protocol.GroupSyncSkippedMember{
					CoworkerID: gm.CoworkerID,
					ScopeRoot:  detail.Summary.ScopeRoot,
					Reason:     "project-local coworker scope does not match any mounted workroom workspace",
				})
				continue
			}
		}

		if projectedCount >= MaxMembersPerWorkroom {
			report.SkippedCapacity = append(report.SkippedCapacity, protocol.GroupSyncSkippedMember{
				CoworkerID: gm.CoworkerID,
				ScopeRoot:  detail.Summary.ScopeRoot,
				Reason:     fmt.Sprintf("workroom member limit (%d) reached", MaxMembersPerWorkroom),
			})
			continue
		}

		access := buildMemberWorkspaceAccessForRoom(room.Workspaces, gm.DefaultAccess)
		toAdd = append(toAdd, protocol.WorkroomMember{
			RoomID:          room.ID,
			CoworkerID:      detail.Summary.ID,
			ScopeRoot:       detail.Summary.ScopeRoot,
			DisplayName:     detail.Summary.Name,
			Title:           detail.Summary.Title,
			Avatar:          detail.Summary.Avatar,
			Color:           detail.Summary.Color,
			WorkspaceAccess: access,
			Status:          MemberStatusIdle,
		})
		projectedCount++
		report.Added = append(report.Added, detail.Summary.ID)
		nextSyncedSet[detail.Summary.ID] = struct{}{}
	}

	if opts.DryRun {
		return room, report, nil
	}

	// 3. Apply removals safely (never force-killing running/waiting_input/inFlight members unless ForceRemoveRunning=true),
	//    atomically re-attaching subordinates of any removed middle node.
	var reattachedMembers []string
	reattachedSeen := make(map[string]struct{})
	for _, mem := range toRemove {
		m.cancelAutoRotateForMember(room.ID, mem.CoworkerID)
		m.teardownMemberRuntime(ctx, room.ID, mem)
		m.releaseEphemeralImagesForMember(room.ID, mem.CoworkerID)
		m.CleanupMemberTokenFile(room.ID, mem.CoworkerID)
		reattached, err := m.store.RemoveWorkroomMemberWithReattach(room.ID, mem.CoworkerID)
		if err != nil {
			return protocol.WorkroomSummary{}, report, err
		}
		for _, rid := range reattached {
			if _, dup := reattachedSeen[rid]; !dup {
				reattachedSeen[rid] = struct{}{}
				reattachedMembers = append(reattachedMembers, rid)
			}
		}
		if room.LeadCoworkerID == mem.CoworkerID {
			room.LeadCoworkerID = ""
		}
		m.drainPendingRoomDeliveries(room.ID)
	}

	// Reload surviving room members so org coordination sees accurate current state.
	survivingRoom := room
	if len(toRemove) > 0 {
		if fresh, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
			survivingRoom = fresh
		}
	}
	effectiveTopLead := survivingRoom.LeadCoworkerID
	if opts.ApplyLead && group.DefaultLeadID != "" && effectiveTopLead == "" {
		effectiveTopLead = group.DefaultLeadID
	}
	addedIDSet := make(map[string]struct{}, len(toAdd))
	for _, mem := range toAdd {
		addedIDSet[mem.CoworkerID] = struct{}{}
	}
	coordinatedOrg := CoordinateImportedGroupOrg(survivingRoom.Members, effectiveTopLead, group, addedIDSet)

	// 4. Apply additions (new members remain strictly idle; zero cold-start processes spawned).
	// If a concurrent InviteWorkroomMember filled the 16-member cap or inserted the same coworker
	// between evaluation and DB insert, degrade cleanly to SkippedCapacity / SkippedExisting so
	// report.Added and synced_member_ids_json stay strictly consistent with SQLite.
	roomToken, _ := m.store.GetWorkroomToken(room.ID)
	actualAdded := make([]string, 0, len(toAdd))
	for _, mem := range toAdd {
		if orgNode, ok := coordinatedOrg[mem.CoworkerID]; ok {
			mem.RoleTag = orgNode.RoleTag
			mem.ReportsTo = orgNode.ReportsTo
			mem.RoomMandate = orgNode.Mandate
		}
		added, err := m.store.AddWorkroomMember(mem)
		if err != nil {
			delete(nextSyncedSet, mem.CoworkerID)
			if errors.Is(err, ErrInvalidInput) && strings.Contains(err.Error(), "maximum member limit") {
				report.SkippedCapacity = append(report.SkippedCapacity, protocol.GroupSyncSkippedMember{
					CoworkerID: mem.CoworkerID,
					ScopeRoot:  mem.ScopeRoot,
					Reason:     fmt.Sprintf("workroom member limit (%d) reached", MaxMembersPerWorkroom),
				})
				continue
			}
			if errors.Is(err, ErrConflict) {
				report.SkippedExisting = append(report.SkippedExisting, mem.CoworkerID)
				continue
			}
			return protocol.WorkroomSummary{}, report, err
		}
		actualAdded = append(actualAdded, added.CoworkerID)
		if strings.TrimSpace(roomToken) != "" {
			_, _, _ = m.writeMemberAuthFiles(room.ID, added.CoworkerID, roomToken)
		}
	}
	report.Added = actualAdded

	// 5. Optional Lead & Charter inheritance on import.
	leadChanged := false
	newLeadID := survivingRoom.LeadCoworkerID
	if opts.ApplyLead && group.DefaultLeadID != "" && survivingRoom.LeadCoworkerID != group.DefaultLeadID {
		if freshRoom, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
			hasTarget := false
			orgNodes := make([]OrgNode, len(freshRoom.Members))
			for i, mem := range freshRoom.Members {
				if mem.CoworkerID == group.DefaultLeadID {
					hasTarget = true
				}
				orgNodes[i] = OrgNode{ID: mem.CoworkerID, RoleTag: mem.RoleTag, ReportsTo: mem.ReportsTo, Mandate: mem.RoomMandate}
			}
			if hasTarget {
				rebalanced, changedIDs := RebalanceOnLeadChange(orgNodes, freshRoom.LeadCoworkerID, group.DefaultLeadID)
				if uerr := m.store.ApplyWorkroomOrgTx(room.ID, group.DefaultLeadID, freshRoom.Charter, rebalanced); uerr == nil {
					leadChanged = true
					newLeadID = group.DefaultLeadID
					for _, cid := range changedIDs {
						if _, dup := reattachedSeen[cid]; !dup {
							reattachedSeen[cid] = struct{}{}
							reattachedMembers = append(reattachedMembers, cid)
						}
					}
					m.refreshActiveRoomLeadCache(room.ID)
				}
			}
		}
	}
	if opts.ApplyCharter && strings.TrimSpace(room.Charter) == "" && strings.TrimSpace(group.DefaultCharter) != "" {
		ch := strings.TrimSpace(group.DefaultCharter)
		_, _ = m.store.UpdateWorkroom(room.ID, WorkroomPatch{Charter: &ch})
	}

	// 6. Persist workroom_linked_groups state (advance last_synced_rev ONLY when no running removals remain).
	if opts.UpdateLink {
		syncMode := opts.SyncMode
		if syncMode == "" {
			if hasLink {
				syncMode = existingLink.SyncMode
			} else {
				syncMode = GroupSyncModeManual
			}
		}
		nextSyncedRev := group.Revision
		if len(report.PendingRemovalsRunning) > 0 {
			if hasLink && existingLink.LastSyncedRev < group.Revision {
				nextSyncedRev = existingLink.LastSyncedRev
			} else if group.Revision > 1 {
				nextSyncedRev = group.Revision - 1
			}
		}
		nextSyncedIDs := make([]string, 0, len(nextSyncedSet))
		for cid := range nextSyncedSet {
			nextSyncedIDs = append(nextSyncedIDs, cid)
		}
		if err := m.store.UpsertWorkroomGroupLink(room.ID, group.ID, syncMode, nextSyncedRev, nextSyncedIDs); err != nil {
			return protocol.WorkroomSummary{}, report, err
		}
	}

	// 7. Record atomic roster_rev + single merged system_notice + optional Lead-only gentle wakeup.
	if len(report.Added) > 0 || len(report.Removed) > 0 || len(reattachedMembers) > 0 || leadChanged {
		eventKind := opts.EventKind
		if eventKind == "" {
			eventKind = RosterEventKindGroupSynced
		}
		meta := protocol.WorkroomMessageMeta{
			RosterEventKind: eventKind,
			GroupID:         group.ID,
			GroupName:       group.Name,
			AddedMembers:    report.Added,
			RemovedMembers:  report.Removed,
			UpdatedMembers:  reattachedMembers,
		}
		if leadChanged {
			meta.LeadCoworkerID = newLeadID
		}
		m.recordRosterChangeAndNotify(room.ID, eventKind, meta, opts.NotifyLead)
	}

	updatedRoom, err := m.store.GetWorkroom(room.ID)
	if err != nil {
		return protocol.WorkroomSummary{}, report, err
	}
	return updatedRoom, report, nil
}

// recordRosterChangeAndNotify atomically bumps workrooms.roster_rev, appends a
// bounded workroom_roster_events row, writes ONE merged system_notice message
// carrying structured WorkroomMessageMeta, and optionally gently wakes ONLY the
// single Room Lead (never charging autonomous_turns_since_owner and never waking
// non-Lead members or cold-starting newly added idle members).
func (m *Manager) recordRosterChangeAndNotify(roomID, kind string, meta protocol.WorkroomMessageMeta, notifyLead bool) {
	payload := RosterEventPayload{
		GroupID:        meta.GroupID,
		GroupName:      meta.GroupName,
		AddedMembers:   meta.AddedMembers,
		RemovedMembers: meta.RemovedMembers,
		UpdatedMembers: meta.UpdatedMembers,
		CharterUpdated: meta.CharterUpdated,
		LeadCoworkerID: meta.LeadCoworkerID,
	}
	newRev, err := m.store.RecordRosterEvent(roomID, kind, payload)
	if err != nil {
		return
	}
	meta.RosterEventKind = kind
	meta.RosterRev = newRev

	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return
	}

	shouldNotifyLead := notifyLead &&
		room.Status == WorkroomStatusActive &&
		!m.isReadOnly() &&
		strings.TrimSpace(room.LeadCoworkerID) != ""

	// Avoid self-waking a newly added member who was immediately set as the only Lead join.
	if shouldNotifyLead && kind == RosterEventKindMemberJoined && len(meta.AddedMembers) == 1 && meta.AddedMembers[0] == room.LeadCoworkerID {
		shouldNotifyLead = false
	}

	var recipients []string
	if shouldNotifyLead {
		recipients = []string{room.LeadCoworkerID}
	} else {
		recipients = []string{}
	}

	body := formatRosterSystemNoticeBody(kind, meta, shouldNotifyLead, room.LeadCoworkerID)
	msg, err := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeSystem,
		SenderID:   "system",
		Recipients: recipients,
		Kind:       MessageKindSystemNotice,
		BodyMD:     body,
		Meta:       &meta,
	})
	if err != nil {
		return
	}
	m.emitWorkroomMessage(room.ID, msg)

	if shouldNotifyLead {
		m.scheduleDelivery(room.ID, room.LeadCoworkerID, false)
	}
}

func formatAtMentions(ids []string) string {
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		t := strings.TrimSpace(id)
		if t != "" {
			parts = append(parts, "@"+t)
		}
	}
	return strings.Join(parts, ", ")
}

func formatRosterSystemNoticeBody(kind string, meta protocol.WorkroomMessageMeta, notifyLead bool, leadID string) string {
	var summary string
	switch kind {
	case RosterEventKindMemberJoined:
		summary = fmt.Sprintf("Roster update: %s joined the workroom.", formatAtMentions(meta.AddedMembers))
	case RosterEventKindMemberLeft:
		summary = fmt.Sprintf("Roster update: %s left the workroom.", formatAtMentions(meta.RemovedMembers))
	case RosterEventKindLeadChanged:
		if strings.TrimSpace(meta.LeadCoworkerID) != "" {
			summary = fmt.Sprintf("Roster update: @%s is now Room Lead.", strings.TrimSpace(meta.LeadCoworkerID))
		} else {
			summary = "Roster update: Room Lead assignment was cleared."
		}
	case RosterEventKindGroupImported:
		groupLabel := strings.TrimSpace(meta.GroupName)
		if groupLabel == "" {
			groupLabel = meta.GroupID
		}
		if len(meta.AddedMembers) > 0 {
			summary = fmt.Sprintf("Work Group %q imported: added %s.", groupLabel, formatAtMentions(meta.AddedMembers))
		} else {
			summary = fmt.Sprintf("Work Group %q linked to the workroom.", groupLabel)
		}
	case RosterEventKindGroupSynced:
		groupLabel := strings.TrimSpace(meta.GroupName)
		if groupLabel == "" {
			groupLabel = meta.GroupID
		}
		var changes []string
		if len(meta.AddedMembers) > 0 {
			changes = append(changes, "added "+formatAtMentions(meta.AddedMembers))
		}
		if len(meta.RemovedMembers) > 0 {
			changes = append(changes, "removed "+formatAtMentions(meta.RemovedMembers))
		}
		if len(changes) > 0 {
			summary = fmt.Sprintf("Work Group %q synced: %s.", groupLabel, strings.Join(changes, "; "))
		} else {
			summary = fmt.Sprintf("Work Group %q synced.", groupLabel)
		}
	case RosterEventKindOrgUpdated:
		var parts []string
		if meta.CharterUpdated {
			parts = append(parts, "charter updated")
		}
		if strings.TrimSpace(meta.LeadCoworkerID) != "" {
			parts = append(parts, fmt.Sprintf("Room Lead set to @%s", strings.TrimSpace(meta.LeadCoworkerID)))
		}
		if len(meta.UpdatedMembers) > 0 {
			parts = append(parts, "updated org/mandates for "+formatAtMentions(meta.UpdatedMembers))
		}
		if len(parts) > 0 {
			summary = "Organization update: " + strings.Join(parts, "; ") + "."
		} else {
			summary = "Workroom organization updated."
		}
	default:
		summary = "Workroom roster updated."
	}

	if notifyLead && strings.TrimSpace(leadID) != "" {
		if kind == RosterEventKindOrgUpdated {
			return summary + "\n\nRoom Lead (@" + strings.TrimSpace(leadID) + "): please double-check the updated Room Charter, reporting hierarchy, and member mandates; confirm or propose adjustments to `@owner`, or run `<cw> idle` if everything looks good."
		}
		return summary + "\n\nRoom Lead (@" + strings.TrimSpace(leadID) + "): please review whether any active or pending work should be split or delegated to keep your main thread light; run `<cw> idle` if no rebalance is needed."
	}
	return summary
}

// BuildRosterDeltaPrompt formats a bounded (<= MaxRosterDeltaBytes) incremental
// [Workroom Org Update] block for already-bootstrapped members whose seen_roster_rev
// lags behind room.RosterRev.
func (m *Manager) BuildRosterDeltaPrompt(room protocol.WorkroomSummary, afterRev, targetRev int64) string {
	if targetRev <= afterRev {
		return ""
	}
	events, gap, err := m.store.ListRosterEventsAfter(room.ID, afterRev, targetRev)
	if err != nil {
		return ""
	}

	memberByID := make(map[string]protocol.WorkroomMember, len(room.Members))
	for _, mem := range room.Members {
		memberByID[mem.CoworkerID] = mem
	}

	var b strings.Builder
	fmt.Fprintf(&b, "[Workroom Org Update (rev %d -> %d)]\n", afterRev, targetRev)
	if !gap && len(events) > 0 {
		for _, ev := range events {
			for _, cid := range ev.Payload.AddedMembers {
				if mem, ok := memberByID[cid]; ok {
					access := formatMemberAccessSummary(room.Workspaces, mem)
					titlePart := ""
					if t := strings.TrimSpace(mem.Title); t != "" {
						titlePart = t + ", "
					}
					groupSuffix := ""
					if g := strings.TrimSpace(ev.Payload.GroupName); g != "" {
						groupSuffix = fmt.Sprintf(" via group %q", g)
					}
					fmt.Fprintf(&b, "- + @%s (%saccess: %s) joined%s\n", cid, titlePart, access, groupSuffix)
				} else {
					fmt.Fprintf(&b, "- + @%s joined\n", cid)
				}
			}
			for _, cid := range ev.Payload.RemovedMembers {
				fmt.Fprintf(&b, "- - @%s left the workroom\n", cid)
			}
			if ev.Payload.CharterUpdated {
				b.WriteString("- * Workroom Charter was updated (run `<cw> roster` to read the latest charter)\n")
			}
			for _, cid := range ev.Payload.UpdatedMembers {
				if mem, ok := memberByID[cid]; ok {
					roleTag := mem.RoleTag
					if roleTag == "" {
						roleTag = RoleTagMember
					}
					repPart := ""
					if strings.TrimSpace(mem.ReportsTo) != "" {
						repPart = " -> @" + strings.TrimSpace(mem.ReportsTo)
					}
					mandatePart := ""
					if strings.TrimSpace(mem.RoomMandate) != "" {
						safeM := strings.NewReplacer("<", "&lt;", ">", "&gt;").Replace(singleLinePreview(mem.RoomMandate, 96))
						mandatePart = fmt.Sprintf(" | mandate: %s", safeM)
					}
					fmt.Fprintf(&b, "- ~ @%s [%s]%s%s\n", cid, roleTag, repPart, mandatePart)
				}
			}
			if ev.Kind == RosterEventKindLeadChanged || strings.TrimSpace(ev.Payload.LeadCoworkerID) != "" {
				if lead := strings.TrimSpace(ev.Payload.LeadCoworkerID); lead != "" {
					fmt.Fprintf(&b, "- * Room Lead is now @%s\n", lead)
				} else if ev.Kind == RosterEventKindLeadChanged {
					b.WriteString("- * Room Lead assignment was cleared\n")
				}
			}
		}
		b.WriteString("- Run `<cw> roster` anytime for the full current roster.")
	}

	out := b.String()
	if gap || len(events) == 0 || len(out) > MaxRosterDeltaBytes {
		return buildCompactFallbackRosterDelta(room, afterRev, targetRev)
	}
	return out
}

func buildCompactFallbackRosterDelta(room protocol.WorkroomSummary, afterRev, targetRev int64) string {
	var b strings.Builder
	fmt.Fprintf(&b, "[Workroom Org Update (rev %d -> %d)]\n", afterRev, targetRev)
	ids := make([]string, 0, len(room.Members))
	for _, mem := range room.Members {
		tag := "@" + mem.CoworkerID
		if mem.CoworkerID == room.LeadCoworkerID {
			tag += " (★ Lead)"
		}
		ids = append(ids, tag)
	}
	line := "Current roster: " + strings.Join(ids, ", ") + ".\n"
	trailer := "Run `<cw> roster` for full current roster details."
	maxLineBytes := MaxRosterDeltaBytes - b.Len() - len(trailer) - 8
	if maxLineBytes < 32 {
		maxLineBytes = 32
	}
	if len(line) > maxLineBytes {
		line = truncateUTF8Bytes(line, maxLineBytes) + "...\n"
	}
	b.WriteString(line)
	b.WriteString(trailer)
	return b.String()
}

// RosterMemberView is returned by the read-only UDS /v1/coworker/roster endpoint.
type RosterMemberView struct {
	CoworkerID    string `json:"coworker_id"`
	DisplayName   string `json:"display_name"`
	Title         string `json:"title,omitempty"`
	RoleTag       string `json:"role_tag,omitempty"`
	ReportsTo     string `json:"reports_to,omitempty"`
	RoomMandate   string `json:"room_mandate,omitempty"`
	Status        string `json:"status"`
	IsLead        bool   `json:"is_lead"`
	AccessSummary string `json:"access_summary"`
}

// WorkroomRosterView is the read-only snapshot returned to Coworker sessions via `/v1/coworker/roster`.
type WorkroomRosterView struct {
	RoomID         string             `json:"room_id"`
	Title          string             `json:"title"`
	RosterRev      int64              `json:"roster_rev"`
	LeadCoworkerID string             `json:"lead_coworker_id,omitempty"`
	Charter        string             `json:"charter,omitempty"`
	Members        []RosterMemberView `json:"members"`
}

// RosterForCoworker returns a strictly read-only snapshot of the Workroom's current
// members, Lead, hierarchy/mandates, roster_rev, and optional Charter for an authenticated member.
func (m *Manager) RosterForCoworker(roomID, _ string) (WorkroomRosterView, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return WorkroomRosterView{}, err
	}
	members := make([]RosterMemberView, 0, len(room.Members))
	for _, mem := range room.Members {
		roleTag := mem.RoleTag
		if roleTag == "" {
			if room.LeadCoworkerID != "" && mem.CoworkerID == room.LeadCoworkerID {
				roleTag = RoleTagLead
			} else {
				roleTag = RoleTagMember
			}
		}
		members = append(members, RosterMemberView{
			CoworkerID:    mem.CoworkerID,
			DisplayName:   mem.DisplayName,
			Title:         mem.Title,
			RoleTag:       roleTag,
			ReportsTo:     mem.ReportsTo,
			RoomMandate:   mem.RoomMandate,
			Status:        mem.Status,
			IsLead:        room.LeadCoworkerID != "" && mem.CoworkerID == room.LeadCoworkerID,
			AccessSummary: formatMemberAccessSummary(room.Workspaces, mem),
		})
	}
	return WorkroomRosterView{
		RoomID:         room.ID,
		Title:          room.Title,
		RosterRev:      room.RosterRev,
		LeadCoworkerID: room.LeadCoworkerID,
		Charter:        room.Charter,
		Members:        members,
	}, nil
}
