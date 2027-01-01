package coworker

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newWorkroomID() (string, error) {
	var raw [6]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate workroom id: %w", err)
	}
	return "rm-" + hex.EncodeToString(raw[:]), nil
}

func (m *Manager) ListWorkrooms(_ context.Context, req protocol.ListWorkroomsRequest) (*protocol.ListWorkroomsResponse, error) {
	rooms, needsBoss, err := m.store.ListWorkrooms(req.Status, req.IncludeArchived)
	if err != nil {
		return nil, err
	}
	if rooms == nil {
		rooms = []protocol.WorkroomSummary{}
	}
	return &protocol.ListWorkroomsResponse{
		MachineID:      m.machineID,
		Workrooms:      rooms,
		NeedsBossCount: needsBoss,
	}, nil
}

func (m *Manager) GetWorkroom(_ context.Context, req protocol.GetWorkroomRequest) (*protocol.GetWorkroomResponse, error) {
	if req.BeforeMsgID < 0 {
		return nil, fmt.Errorf("%w: before_msg_id must be >= 0", ErrInvalidInput)
	}
	if req.AfterMsgID < 0 {
		return nil, fmt.Errorf("%w: after_msg_id must be >= 0", ErrInvalidInput)
	}
	scope := strings.TrimSpace(req.Scope)
	switch scope {
	case "", "current_epoch", "all":
	default:
		return nil, fmt.Errorf("%w: unsupported scope %q (want current_epoch or all)", ErrInvalidInput, req.Scope)
	}

	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}

	var (
		msgs    []protocol.WorkroomMessage
		hasMore bool
	)
	if req.BeforeMsgID == 0 && req.AfterMsgID == 0 && scope != "all" && room.FeedEpochMsgID > 0 {
		msgs, hasMore, err = m.store.ListMessagesInEpoch(req.RoomID, room.FeedEpochMsgID, req.Limit)
	} else {
		msgs, hasMore, err = m.store.ListMessages(req.RoomID, req.BeforeMsgID, req.AfterMsgID, req.Limit)
	}
	if err != nil {
		return nil, err
	}
	if msgs == nil {
		msgs = []protocol.WorkroomMessage{}
	}

	// Derive missing ref_msg_id targets strictly server-side from returned messages.
	presentIDs := make(map[int64]struct{}, len(msgs))
	for _, msg := range msgs {
		presentIDs[msg.ID] = struct{}{}
	}
	var missingRefIDs []int64
	for _, msg := range msgs {
		if msg.RefMsgID > 0 {
			if _, ok := presentIDs[msg.RefMsgID]; !ok {
				missingRefIDs = append(missingRefIDs, msg.RefMsgID)
			}
		}
	}
	var refMsgs []protocol.WorkroomMessage
	if len(missingRefIDs) > 0 {
		refMsgs, err = m.store.ListReferencedMessagePreviews(req.RoomID, missingRefIDs)
		if err != nil {
			return nil, err
		}
	}

	return &protocol.GetWorkroomResponse{
		Workroom:           room,
		Messages:           msgs,
		HasMore:            hasMore,
		ReferencedMessages: refMsgs,
	}, nil
}

// DeleteWorkroom deletes a Workroom, cleans up its room-scoped disk state, and
// emits roster updates when any pending memory candidates were cascade-deleted.
func (m *Manager) DeleteWorkroom(roomID string) error {
	roomID = strings.TrimSpace(roomID)
	m.cancelAutoRotateForRoom(roomID)
	m.clearPendingRoomDeliveries(roomID)
	if m.store != nil {
		if existing, rerr := m.store.GetWorkroom(roomID); rerr == nil {
			for _, mem := range existing.Members {
				m.teardownMemberRuntime(context.Background(), roomID, mem)
			}
		}
	}
	var affectedScopes []string
	if m.store != nil {
		if pending, err := m.store.ListMemoryCandidates("", "", roomID, MemoryCandidateStatusPending); err == nil && len(pending) > 0 {
			seen := make(map[string]struct{}, len(pending))
			for _, cand := range pending {
				if _, ok := seen[cand.ScopeRoot]; !ok {
					seen[cand.ScopeRoot] = struct{}{}
					affectedScopes = append(affectedScopes, cand.ScopeRoot)
				}
			}
		}
	}
	if err := m.store.DeleteWorkroom(roomID); err != nil {
		return err
	}
	m.clearPendingRoomDeliveries(roomID)
	m.refreshActiveRoomLeadCache(roomID)
	m.CleanupRoomMemoryDir(roomID)
	m.CleanupRoomTokenFile(roomID)
	for _, scopeRoot := range affectedScopes {
		m.emitRosterUpdated(scopeRoot)
	}
	return nil
}

func (m *Manager) CreateWorkroom(ctx context.Context, req protocol.CreateWorkroomRequest) (*protocol.CreateWorkroomResponse, error) {
	title := strings.TrimSpace(req.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	charter, err := ValidateGroupCharter(req.Charter)
	if err != nil {
		return nil, err
	}
	stallWarnSec, stallHardSec, err := ResolveTurnStallConfig(req.TurnStallWarnSec, req.TurnStallHardSec, m.defaultTurnStallHardSec)
	if err != nil {
		return nil, err
	}
	if req.MaxConcurrentTurns != nil {
		if err := ValidateMaxConcurrentTurns(*req.MaxConcurrentTurns); err != nil {
			return nil, err
		}
	}

	// Pre-validate linked groups before creating worktrees so invalid group IDs or sync modes fail fast.
	type resolvedGroupLink struct {
		group           StoredCoworkerGroup
		syncMode        string
		syncedMemberIDs []string
	}
	linkedPlans := make([]resolvedGroupLink, 0, len(req.LinkedGroups))
	seenLinkedGroups := make(map[string]struct{}, len(req.LinkedGroups))
	for _, spec := range req.LinkedGroups {
		gid := strings.TrimSpace(spec.GroupID)
		if gid == "" {
			return nil, fmt.Errorf("%w: linked_groups.group_id is required", ErrInvalidInput)
		}
		if _, dup := seenLinkedGroups[gid]; dup {
			continue
		}
		seenLinkedGroups[gid] = struct{}{}
		syncMode, smErr := ValidateGroupSyncMode(spec.SyncMode)
		if smErr != nil {
			return nil, smErr
		}
		grp, gErr := m.store.GetCoworkerGroup(gid)
		if gErr != nil {
			return nil, gErr
		}
		linkedPlans = append(linkedPlans, resolvedGroupLink{
			group:    grp,
			syncMode: syncMode,
		})
	}

	roomID, err := newWorkroomID()
	if err != nil {
		return nil, err
	}

	mounts, createdWorktrees, err := m.prepareWorkroomMounts(ctx, roomID, req.Workspaces, nil)
	if err != nil {
		return nil, err
	}
	cleanupWorktrees := func() {
		for _, opt := range createdWorktrees {
			_ = RemoveWorkroomWorktree(context.Background(), opt)
		}
	}

	members := make([]protocol.WorkroomMember, 0, len(req.Members))
	seenMembers := make(map[string]protocol.WorkroomMember, len(req.Members))
	explicitOrgOverride := make(map[string]bool, len(req.Members))
	for _, spec := range req.Members {
		member, err := m.validateAndBuildMember(roomID, spec)
		if err != nil {
			cleanupWorktrees()
			return nil, err
		}
		if _, dup := seenMembers[member.CoworkerID]; dup {
			continue
		}
		if len(members) >= MaxMembersPerWorkroom {
			cleanupWorktrees()
			return nil, fmt.Errorf("%w: workroom exceeds maximum member limit (%d)", ErrInvalidInput, MaxMembersPerWorkroom)
		}
		if strings.TrimSpace(spec.RoleTag) != "" || strings.TrimSpace(spec.ReportsTo) != "" || strings.TrimSpace(spec.RoomMandate) != "" {
			explicitOrgOverride[member.CoworkerID] = true
		}
		seenMembers[member.CoworkerID] = member
		members = append(members, member)
	}

	// Merge linked_groups members with exact deduplication, real-time Trust + Project-Local
	// same-scope verification, capacity cap, and Charter inheritance.
	wsScopeKeys := buildRoomWorkspaceScopeKeys(mounts)
	var importReports []protocol.GroupSyncReport
	var groupLeadCandidates []string
	seenLeadCandidates := make(map[string]struct{})

	// Track which members inherit org hierarchy/mandates from each linked group (including
	// pre-selected req.Members whose org fields were left empty by NewWorkroomModal) so we
	// can coordinate multi-group hierarchies once the unique top Lead is resolved.
	groupAddedMemberSets := make([]map[string]struct{}, len(linkedPlans))
	claimedByLinkedGroup := make(map[string]bool)

	for idx := range linkedPlans {
		lp := &linkedPlans[idx]
		groupAddedMemberSets[idx] = make(map[string]struct{})
		report := protocol.GroupSyncReport{
			GroupID:   lp.group.ID,
			GroupName: lp.group.Name,
			TargetRev: lp.group.Revision,
		}
		if charter == "" && strings.TrimSpace(lp.group.DefaultCharter) != "" {
			charter = strings.TrimSpace(lp.group.DefaultCharter)
		}
		for _, gm := range lp.group.Members {
			if existing, exists := seenMembers[gm.CoworkerID]; exists {
				if sameCanonicalScope(existing.ScopeRoot, gm.ScopeRoot) {
					report.SkippedExisting = append(report.SkippedExisting, gm.CoworkerID)
					// Explicit member matches this linked group's member; track under synced_member_ids_json.
					lp.syncedMemberIDs = append(lp.syncedMemberIDs, gm.CoworkerID)
					// If caller did not pass explicit org overrides in req.Members (e.g. NewWorkroomModal
					// pre-selecting group members) and no earlier group claimed this member, inherit
					// hierarchy/mandate from this linked group via CoordinateImportedGroupOrg.
					if !explicitOrgOverride[gm.CoworkerID] && !claimedByLinkedGroup[gm.CoworkerID] {
						claimedByLinkedGroup[gm.CoworkerID] = true
						groupAddedMemberSets[idx][gm.CoworkerID] = struct{}{}
					}
				} else {
					report.SkippedConflict = append(report.SkippedConflict, protocol.GroupSyncSkippedMember{
						CoworkerID: gm.CoworkerID,
						ScopeRoot:  gm.ScopeRoot,
						Reason:     "coworker id already exists in workroom under a different scope",
					})
				}
				continue
			}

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
			if len(members) >= MaxMembersPerWorkroom {
				report.SkippedCapacity = append(report.SkippedCapacity, protocol.GroupSyncSkippedMember{
					CoworkerID: gm.CoworkerID,
					ScopeRoot:  detail.Summary.ScopeRoot,
					Reason:     fmt.Sprintf("workroom member limit (%d) reached", MaxMembersPerWorkroom),
				})
				continue
			}

			mem := protocol.WorkroomMember{
				RoomID:          roomID,
				CoworkerID:      detail.Summary.ID,
				ScopeRoot:       detail.Summary.ScopeRoot,
				DisplayName:     detail.Summary.Name,
				Title:           detail.Summary.Title,
				Avatar:          detail.Summary.Avatar,
				Color:           detail.Summary.Color,
				RoleTag:         gm.RoleTag,
				ReportsTo:       gm.DefaultReportsTo,
				RoomMandate:     gm.DefaultMandate,
				WorkspaceAccess: buildMemberWorkspaceAccessForRoom(mounts, gm.DefaultAccess),
				Status:          MemberStatusIdle,
			}
			seenMembers[mem.CoworkerID] = mem
			members = append(members, mem)
			report.Added = append(report.Added, mem.CoworkerID)
			lp.syncedMemberIDs = append(lp.syncedMemberIDs, mem.CoworkerID)
			claimedByLinkedGroup[mem.CoworkerID] = true
			groupAddedMemberSets[idx][mem.CoworkerID] = struct{}{}
		}
		if lp.group.DefaultLeadID != "" {
			if _, inRoom := seenMembers[lp.group.DefaultLeadID]; inRoom {
				if _, dup := seenLeadCandidates[lp.group.DefaultLeadID]; !dup {
					seenLeadCandidates[lp.group.DefaultLeadID] = struct{}{}
					groupLeadCandidates = append(groupLeadCandidates, lp.group.DefaultLeadID)
				}
			}
		}
		importReports = append(importReports, report)
	}

	leadID := strings.TrimSpace(req.LeadCoworkerID)
	if leadID == "" && len(groupLeadCandidates) == 1 {
		leadID = groupLeadCandidates[0]
	}
	if leadID != "" {
		if _, ok := seenMembers[leadID]; !ok {
			cleanupWorktrees()
			return nil, fmt.Errorf("%w: lead_coworker_id %q must be one of the workroom members", ErrInvalidInput, leadID)
		}
	}

	// Coordinate multi-group org hierarchies (demoting secondary group default Leads to
	// sub_lead under the unique top Lead and keeping depth <= MaxOrgDepth) and validate
	// all 5 org-tree invariants before persisting.
	if len(linkedPlans) > 0 {
		for idx, lp := range linkedPlans {
			if len(groupAddedMemberSets[idx]) == 0 {
				continue
			}
			// Pass non-this-group members as existingMembers so CoordinateImportedGroupOrg
			// resolves reports_to against the entire merged room.
			otherMembers := make([]protocol.WorkroomMember, 0, len(members))
			for _, mem := range members {
				if _, fromThis := groupAddedMemberSets[idx][mem.CoworkerID]; !fromThis {
					otherMembers = append(otherMembers, mem)
				}
			}
			coordinated := CoordinateImportedGroupOrg(otherMembers, leadID, lp.group, groupAddedMemberSets[idx])
			for i := range members {
				if orgNode, ok := coordinated[members[i].CoworkerID]; ok {
					members[i].RoleTag = orgNode.RoleTag
					members[i].ReportsTo = orgNode.ReportsTo
					members[i].RoomMandate = orgNode.Mandate
				}
			}
		}
	}
	if len(members) > 0 {
		orgNodes := make([]OrgNode, len(members))
		for i, mem := range members {
			orgNodes[i] = OrgNode{
				ID:        mem.CoworkerID,
				RoleTag:   mem.RoleTag,
				ReportsTo: mem.ReportsTo,
				Mandate:   mem.RoomMandate,
			}
		}
		validatedOrg, orgErr := ValidateOrgTree(orgNodes, leadID)
		if orgErr != nil {
			cleanupWorktrees()
			return nil, orgErr
		}
		for i := range members {
			members[i].RoleTag = validatedOrg[i].RoleTag
			members[i].ReportsTo = validatedOrg[i].ReportsTo
			members[i].RoomMandate = validatedOrg[i].Mandate
		}
	}

	m.groupSyncMu.Lock()
	room, err := m.store.CreateWorkroom(CreateWorkroomInput{
		ID:                 roomID,
		Title:              title,
		Goal:               strings.TrimSpace(req.Goal),
		Charter:            charter,
		LeadCoworkerID:     leadID,
		Workspaces:         mounts,
		Members:            members,
		MaxAutonomousTurns: req.MaxAutonomousTurns,
		SoftEscalateTurns:  req.SoftEscalateTurns,
		TurnStallWarnSec:   &stallWarnSec,
		TurnStallHardSec:   &stallHardSec,
		AllowLeadStaffing:  req.AllowLeadStaffing,
		MaxConcurrentTurns: req.MaxConcurrentTurns,
		AutoRotateOnIdle:   req.AutoRotateOnIdle,
	})
	if err != nil {
		m.groupSyncMu.Unlock()
		cleanupWorktrees()
		return nil, err
	}
	for _, lp := range linkedPlans {
		if lerr := m.store.UpsertWorkroomGroupLink(room.ID, lp.group.ID, lp.syncMode, lp.group.Revision, lp.syncedMemberIDs); lerr != nil {
			_ = m.store.DeleteWorkroom(room.ID)
			m.groupSyncMu.Unlock()
			cleanupWorktrees()
			return nil, lerr
		}
	}
	m.groupSyncMu.Unlock()
	if len(linkedPlans) > 0 {
		if hydrated, herr := m.store.GetWorkroom(room.ID); herr == nil {
			room = hydrated
		}
	}
	if tok, terr := m.store.GetWorkroomToken(room.ID); terr == nil && strings.TrimSpace(tok) != "" {
		for _, mem := range room.Members {
			_, _, _ = m.writeMemberAuthFiles(room.ID, mem.CoworkerID, tok)
		}
	}
	for _, ws := range room.Workspaces {
		m.rememberScopeRoot(ws.Path)
	}

	m.refreshActiveRoomLeadCache(room.ID)
	m.emitWorkroomUpdated(room)
	if len(linkedPlans) > 0 {
		m.emitGroupsUpdated()
	}
	return &protocol.CreateWorkroomResponse{
		OK:            true,
		Workroom:      room,
		ImportReports: importReports,
	}, nil
}

func (m *Manager) UpdateWorkroom(ctx context.Context, req protocol.UpdateWorkroomRequest) (*protocol.UpdateWorkroomResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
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
	var createdWorktrees []RemoveWorktreeOptions
	if req.Workspaces != nil {
		mounts, created, err := m.prepareWorkroomMounts(ctx, room.ID, *req.Workspaces, room.Workspaces)
		if err != nil {
			return nil, err
		}
		createdWorktrees = created
		patch.Workspaces = &mounts
	}

	updated, err := m.store.UpdateWorkroom(room.ID, patch)
	if err != nil {
		for _, opt := range createdWorktrees {
			_ = RemoveWorkroomWorktree(context.Background(), opt)
		}
		return nil, err
	}
	if req.AutoRotateOnIdle != nil && !*req.AutoRotateOnIdle {
		m.cancelAutoRotateForRoom(room.ID)
	}
	if req.MaxConcurrentTurns != nil && updated.Status == WorkroomStatusActive && !m.isReadOnly() {
		m.drainPendingRoomDeliveries(updated.ID)
	}
	if req.Workspaces != nil {
		for _, ws := range updated.Workspaces {
			m.rememberScopeRoot(ws.Path)
		}
	}

	m.emitWorkroomUpdated(updated)
	return &protocol.UpdateWorkroomResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) PostWorkroomMessage(ctx context.Context, req protocol.PostWorkroomMessageRequest) (*protocol.PostWorkroomMessageResponse, error) {
	msg, room, err := m.PostMessage(ctx, PostMessageInput{
		RoomID:      req.RoomID,
		SenderType:  SenderTypeOwner,
		SenderID:    "owner",
		Recipients:  req.Recipients,
		Kind:        req.Kind,
		RefMsgID:    req.RefMsgID,
		BodyMD:      req.BodyMD,
		Attachments: req.Attachments,
	})
	if err != nil {
		return nil, err
	}
	return &protocol.PostWorkroomMessageResponse{
		OK:       true,
		Message:  msg,
		Workroom: &room,
	}, nil
}

func (m *Manager) PauseWorkroom(ctx context.Context, req protocol.PauseWorkroomRequest) (*protocol.PauseWorkroomResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	m.cancelAutoRotateForRoom(room.ID)
	m.clearPendingRoomDeliveries(room.ID)

	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = PauseReasonOwnerPaused
	}
	if err := ValidatePauseReason(reason); err != nil {
		return nil, err
	}
	status := WorkroomStatusPaused
	updated, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
		Status:      &status,
		PauseReason: &reason,
	})
	if err != nil {
		return nil, err
	}
	m.refreshActiveRoomLeadCache(room.ID)

	for _, member := range updated.Members {
		if member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput {
			_, _ = m.abortMemberInternal(ctx, room.ID, member.CoworkerID, false)
		}
	}

	refreshed, err := m.store.GetWorkroom(room.ID)
	if err != nil {
		refreshed = updated
	}
	m.emitWorkroomUpdated(refreshed)
	return &protocol.PauseWorkroomResponse{
		OK:       true,
		Workroom: refreshed,
	}, nil
}

func (m *Manager) ResumeWorkroom(ctx context.Context, req protocol.ResumeWorkroomRequest) (*protocol.ResumeWorkroomResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}

	status := WorkroomStatusActive
	noReason := PauseReasonNone
	emptySummary := ""
	zero := 0
	noAttention := false
	updated, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
		Status:                    &status,
		PauseReason:               &noReason,
		CompletionSummary:         &emptySummary,
		AutonomousTurnsSinceOwner: &zero,
		NeedsOwnerAttention:       &noAttention,
	})
	if err != nil {
		return nil, err
	}
	falseVal := false
	_ = m.store.UpdateWorkroomRuntimeState(room.ID, &falseVal, &zero)
	m.refreshActiveRoomLeadCache(room.ID)

	if prompt := strings.TrimSpace(req.Prompt); prompt != "" {
		_, updatedAfterPost, err := m.PostMessage(ctx, PostMessageInput{
			RoomID:     room.ID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Kind:       MessageKindMessage,
			BodyMD:     prompt,
		})
		if err != nil {
			return nil, err
		}
		return &protocol.ResumeWorkroomResponse{
			OK:       true,
			Workroom: updatedAfterPost,
		}, nil
	}

	m.emitWorkroomUpdated(updated)
	for _, member := range updated.Members {
		if member.Status == MemberStatusIdle {
			m.scheduleDelivery(updated.ID, member.CoworkerID, false)
		}
	}
	return &protocol.ResumeWorkroomResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) AcknowledgeWorkroom(_ context.Context, req protocol.AcknowledgeWorkroomRequest) (*protocol.AcknowledgeWorkroomResponse, error) {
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

	// Idempotent non-mutating dismissal: ONLY clear needs_owner_attention.
	// Never alter status, pause_reason, autonomous_turns_since_owner,
	// soft_escalated_at_turn, watchdog_nudged, or schedule member deliveries.
	updated := room
	if room.NeedsOwnerAttention {
		noAttention := false
		updated, err = m.store.UpdateWorkroom(room.ID, WorkroomPatch{
			NeedsOwnerAttention: &noAttention,
		})
		if err != nil {
			return nil, err
		}
	}

	m.emitWorkroomUpdated(updated)
	return &protocol.AcknowledgeWorkroomResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) UnarchiveWorkroom(ctx context.Context, req protocol.UnarchiveWorkroomRequest) (*protocol.UnarchiveWorkroomResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status != WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is not archived (status=%s)", ErrConflict, req.RoomID, room.Status)
	}

	// Fail-closed: verify every mounted workspace and managed worktree still exists
	// and passes containment + fsPolicy + git validation BEFORE writing token file or mutating DB.
	if err := m.validateWorkroomWorkspacesForUnarchive(ctx, room); err != nil {
		return nil, err
	}

	roomToken, err := m.store.GetWorkroomToken(room.ID)
	if err != nil {
		return nil, fmt.Errorf("load workroom token: %w", err)
	}
	if strings.TrimSpace(roomToken) == "" {
		return nil, fmt.Errorf("%w: workroom %q token is missing", ErrConflict, room.ID)
	}

	for _, mem := range room.Members {
		if _, _, err := m.writeMemberAuthFiles(room.ID, mem.CoworkerID, roomToken); err != nil {
			m.CleanupRoomTokenFile(room.ID)
			return nil, fmt.Errorf("restore workroom auth files: %w", err)
		}
	}

	// Restore to paused (owner_paused) with archived_at = 0, needs_owner_attention = false,
	// and empty completion_summary so stale prior completion text cannot leak into paused/active banners.
	// Never set active, never wake members, never reset autonomous_turns_since_owner.
	status := WorkroomStatusPaused
	pauseReason := PauseReasonOwnerPaused
	emptySummary := ""
	noAttention := false
	zeroArchivedAt := int64(0)
	updated, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
		Status:              &status,
		PauseReason:         &pauseReason,
		CompletionSummary:   &emptySummary,
		NeedsOwnerAttention: &noAttention,
		ArchivedAt:          &zeroArchivedAt,
	})
	if err != nil {
		m.CleanupRoomTokenFile(room.ID)
		return nil, err
	}

	m.emitWorkroomUpdated(updated)
	return &protocol.UnarchiveWorkroomResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}

func (m *Manager) ArchiveWorkroom(ctx context.Context, req protocol.ArchiveWorkroomRequest) (*protocol.ArchiveWorkroomResponse, error) {
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	m.cancelAutoRotateForRoom(room.ID)
	m.clearPendingRoomDeliveries(room.ID)

	// Mark archived in SQLite FIRST so concurrent UDS sends, PostWorkroomMessage,
	// or in-flight turn completions immediately observe the archived state and
	// cannot append messages, recreate the token file, or schedule new deliveries
	// while cleanup is in progress.
	status := WorkroomStatusArchived
	noReason := PauseReasonNone
	noAttention := false
	now := time.Now().Unix()
	updated, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
		Status:              &status,
		PauseReason:         &noReason,
		NeedsOwnerAttention: &noAttention,
		ArchivedAt:          &now,
	})
	if err != nil {
		return nil, err
	}
	m.refreshActiveRoomLeadCache(room.ID)

	for _, member := range room.Members {
		m.teardownMemberRuntime(ctx, room.ID, member)
	}

	m.clearEphemeralImagesForRoom(room.ID)
	m.CleanupRoomTokenFile(room.ID)

	if req.RemoveWorktrees {
		policy := m.fsPolicy()
		for _, ws := range room.Workspaces {
			if ws.GitWorktree != nil && ws.GitWorktree.Enabled {
				_ = RemoveWorkroomWorktree(ctx, RemoveWorktreeOptions{
					GlobalDir:    m.globalDir,
					RoomID:       room.ID,
					MountID:      ws.ID,
					RepoPath:     ws.Path,
					WorktreePath: ws.GitWorktree.WorktreePath,
					Force:        true,
					Policy:       policy,
				})
			}
		}
	}

	if latest, err := m.store.GetWorkroom(room.ID); err == nil {
		updated = latest
	}
	m.emitWorkroomUpdated(updated)
	return &protocol.ArchiveWorkroomResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}
