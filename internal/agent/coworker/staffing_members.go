package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CoworkerMemberActionInput carries a POST /v1/coworker/members request from a Room Lead.
type CoworkerMemberActionInput struct {
	Action          string                        `json:"action"` // "spawn"|"invite"|"update"|"remove"|"abort"|"refresh"
	ID              string                        `json:"id"`
	ScopeRoot       string                        `json:"scope_root,omitempty"`
	Global          bool                          `json:"global,omitempty"`
	CloneFrom       string                        `json:"clone_from,omitempty"`
	Template        string                        `json:"template,omitempty"`
	Name            string                        `json:"name,omitempty"`
	Title           string                        `json:"title,omitempty"`
	Description     string                        `json:"description,omitempty"`
	Runtime         *protocol.CoworkerRuntimeSpec `json:"runtime,omitempty"`
	CLIPermission   string                        `json:"cli_permission,omitempty"`
	SoulMD          string                        `json:"soul_md,omitempty"`
	Skills          []string                      `json:"skills,omitempty"`
	RoleTag         string                        `json:"role_tag,omitempty"`
	ReportsTo       *string                       `json:"reports_to,omitempty"`
	RoomMandate     *string                       `json:"room_mandate,omitempty"`
	WorkspaceAccess map[string]string             `json:"workspace_access,omitempty"`
	Task            string                        `json:"task,omitempty"`
	Destroy         bool                          `json:"destroy,omitempty"`
	Mode            string                        `json:"mode,omitempty"` // "graceful" | "hard" | "force"
	Note            string                        `json:"note,omitempty"`
}

// CoworkerMemberActionResult is returned by POST /v1/coworker/members.
type CoworkerMemberActionResult struct {
	OK        bool                      `json:"ok"`
	Action    string                    `json:"action"`
	Member    *protocol.WorkroomMember  `json:"member,omitempty"`
	Coworker  *protocol.CoworkerSummary `json:"coworker,omitempty"`
	MessageID int64                     `json:"message_id,omitempty"`
	Workroom  *protocol.WorkroomSummary `json:"workroom,omitempty"`
	Status    string                    `json:"status,omitempty"`
}

// CoworkerMemberOp serves POST /v1/coworker/members (strictly Lead-only with full write gates).
func (m *Manager) CoworkerMemberOp(ctx context.Context, roomID, coworkerID string, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	action := strings.ToLower(strings.TrimSpace(in.Action))
	auditAction := "coworker_member_" + action
	room, leadMem, err := m.requireLeadStaffingWrite(roomID, coworkerID, auditAction)
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}

	switch action {
	case "spawn":
		return m.leadMemberSpawn(ctx, room, leadMem, in)
	case "invite":
		return m.leadMemberInvite(ctx, room, leadMem, in)
	case "update":
		return m.leadMemberUpdate(ctx, room, leadMem, in)
	case "remove":
		return m.leadMemberRemove(ctx, room, leadMem, in)
	case "abort":
		return m.leadMemberAbort(ctx, room, leadMem, in)
	case "refresh":
		return m.leadMemberRefresh(ctx, room, leadMem, in)
	default:
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: unsupported member action %q (want spawn, invite, update, remove, abort, or refresh)", ErrInvalidInput, in.Action)
	}
}

func validateNonLeadRoleTag(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == RoleTagLead {
		return "", fmt.Errorf("%w: cannot assign role_tag %q via lead staffing", ErrForbidden, RoleTagLead)
	}
	return NormalizeRoleTag(trimmed)
}

func findRoomMemberByID(room protocol.WorkroomSummary, id string) (protocol.WorkroomMember, bool) {
	for _, mem := range room.Members {
		if mem.CoworkerID == id {
			return mem, true
		}
	}
	return protocol.WorkroomMember{}, false
}

func buildOrgNodesForRoom(room protocol.WorkroomSummary) []OrgNode {
	nodes := make([]OrgNode, 0, len(room.Members))
	for _, existing := range room.Members {
		role := existing.RoleTag
		if room.LeadCoworkerID != "" && existing.CoworkerID == room.LeadCoworkerID {
			role = RoleTagLead
		} else if role == "" {
			role = RoleTagMember
		}
		nodes = append(nodes, OrgNode{
			ID:        existing.CoworkerID,
			RoleTag:   role,
			ReportsTo: existing.ReportsTo,
			Mandate:   existing.RoomMandate,
		})
	}
	return nodes
}

func lookupStarterTemplate(templateID string) (protocol.CoworkerTemplate, bool) {
	target := strings.TrimSpace(templateID)
	for _, tpl := range StarterTemplates() {
		if tpl.ID == target {
			return tpl, true
		}
	}
	return protocol.CoworkerTemplate{}, false
}

func parseLeadMemberOrgInput(in CoworkerMemberActionInput) (roleTag, reportsTo, mandate string, err error) {
	roleTag, err = validateNonLeadRoleTag(in.RoleTag)
	if err != nil {
		return "", "", "", err
	}
	if in.ReportsTo != nil {
		reportsTo = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(*in.ReportsTo), "@"))
	}
	if in.RoomMandate != nil {
		mandate, err = ValidateRoomMandate(*in.RoomMandate)
		if err != nil {
			return "", "", "", err
		}
	}
	return roleTag, reportsTo, mandate, nil
}

func validateAddMemberOrgTree(room protocol.WorkroomSummary, id, roleTag, reportsTo, mandate string) (string, string, string, error) {
	candidateNodes := append(buildOrgNodesForRoom(room), OrgNode{
		ID:        id,
		RoleTag:   roleTag,
		ReportsTo: reportsTo,
		Mandate:   mandate,
	})
	validatedOrg, err := ValidateOrgTree(candidateNodes, room.LeadCoworkerID)
	if err != nil {
		return "", "", "", err
	}
	for _, n := range validatedOrg {
		if n.ID == id {
			return n.RoleTag, n.ReportsTo, n.Mandate, nil
		}
	}
	return roleTag, reportsTo, mandate, nil
}

func (m *Manager) validateLeadMemberAddLocked(
	freshRoom protocol.WorkroomSummary,
	freshLeadMem protocol.WorkroomMember,
	auditAction, targetID string,
	reqAccess map[string]string,
	rt protocol.CoworkerRuntimeSpec,
	cliPerm, roleTag, reportsTo, mandate string,
) (wsAccess map[string]string, outRole, outReportsTo, outMandate string, err error) {
	fail := func(auditReason string, ferr error) (map[string]string, string, string, string, error) {
		if auditReason != "" {
			m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=%s", freshRoom.ID, freshLeadMem.CoworkerID, targetID, auditReason))
		}
		return nil, "", "", "", ferr
	}
	freshCeiling, _ := m.effectiveLeadPermissionCeiling(freshRoom, freshLeadMem)
	wsAccess, err = validateAndCapWorkspaceAccess(freshRoom, freshLeadMem, reqAccess, nil)
	if err != nil {
		return fail("workspace_access_ceiling", err)
	}
	if err = m.validateStaffingRuntimeAndPerm(rt.CLI, rt.Model, rt.Effort, rt.AgentMode, cliPerm, areAccessMapMountsRO(freshRoom, wsAccess), freshCeiling); err != nil {
		return fail("policy_or_ceiling", err)
	}
	if _, exists := findRoomMemberByID(freshRoom, targetID); exists {
		return fail("", fmt.Errorf("%w: member %q is already in workroom %q", ErrConflict, targetID, freshRoom.ID))
	}
	if len(freshRoom.Members) >= MaxMembersPerWorkroom {
		return fail("", fmt.Errorf("%w: workroom %q reached maximum member limit (%d)", ErrInvalidInput, freshRoom.ID, MaxMembersPerWorkroom))
	}
	outRole, outReportsTo, outMandate, err = validateAddMemberOrgTree(freshRoom, targetID, roleTag, reportsTo, mandate)
	if err != nil {
		return fail("", err)
	}
	return wsAccess, outRole, outReportsTo, outMandate, nil
}

func (m *Manager) lockAndValidateLeadMemberAdd(
	roomID, leadID, auditAction, targetID string,
	reqAccess map[string]string,
	rt protocol.CoworkerRuntimeSpec,
	cliPerm, roleTag, reportsTo, mandate string,
) (freshRoom protocol.WorkroomSummary, freshLeadMem protocol.WorkroomMember, wsAccess map[string]string, outRole, outReportsTo, outMandate string, err error) {
	freshRoom, freshLeadMem, err = m.lockAndVerifyLeadStaffingRoom(roomID, leadID, auditAction)
	if err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, nil, "", "", "", err
	}
	wsAccess, outRole, outReportsTo, outMandate, err = m.validateLeadMemberAddLocked(
		freshRoom, freshLeadMem, auditAction, targetID, reqAccess, rt, cliPerm, roleTag, reportsTo, mandate,
	)
	if err != nil {
		m.groupSyncMu.Unlock()
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, nil, "", "", "", err
	}
	return freshRoom, freshLeadMem, wsAccess, outRole, outReportsTo, outMandate, nil
}

func (m *Manager) dispatchInitialMemberTask(ctx context.Context, roomID, leadID string, member *protocol.WorkroomMember, room *protocol.WorkroomSummary, rawTask string) int64 {
	task := strings.TrimSpace(rawTask)
	if task == "" {
		return 0
	}
	sendRes, err := m.SendFromCoworker(ctx, roomID, leadID, []string{member.CoworkerID}, MessageKindHandoff, task, 0)
	if err != nil {
		return 0
	}
	if latestRoom, lerr := m.store.GetWorkroom(roomID); lerr == nil {
		*room = latestRoom
	}
	if latestMem, lerr := m.store.GetWorkroomMember(roomID, member.CoworkerID); lerr == nil {
		*member = latestMem
	}
	return sendRes.MessageID
}

func (m *Manager) leadMemberSpawn(ctx context.Context, room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	if strings.TrimSpace(in.CloneFrom) != "" && strings.TrimSpace(in.Template) != "" {
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot specify both clone_from and template", ErrInvalidInput)
	}
	roleTag, reportsTo, mandate, err := parseLeadMemberOrgInput(in)
	if err != nil {
		if strings.EqualFold(strings.TrimSpace(in.RoleTag), RoleTagLead) {
			m.recordStaffingAudit("coworker_member_spawn", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=role_lead_forbidden", room.ID, leadMem.CoworkerID, id))
		}
		return CoworkerMemberActionResult{}, err
	}

	leadCeiling, leadDetail := m.effectiveLeadPermissionCeiling(room, leadMem)
	wsAccess, err := validateAndCapWorkspaceAccess(room, leadMem, in.WorkspaceAccess, nil)
	if err != nil {
		m.recordStaffingAudit("coworker_member_spawn", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=workspace_access_ceiling", room.ID, leadMem.CoworkerID, id))
		return CoworkerMemberActionResult{}, err
	}
	if err := m.validateStaffingTextSecrets(room.ID, leadMem.CoworkerID, "room_mandate", mandate); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	if err := m.validateStaffingTextSecrets(room.ID, leadMem.CoworkerID, "description", in.Description); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	if err := m.validateStaffingTextSecrets(room.ID, leadMem.CoworkerID, "soul_md", in.SoulMD); err != nil {
		return CoworkerMemberActionResult{}, err
	}

	// Build blueprint spec from optional template or clone_from base.
	// Note: MEMORY.md and private skills are NEVER copied during clone.
	createReq := protocol.CreateCoworkerRequest{
		ID: id,
	}
	var basePerm string
	if cloneID := strings.TrimSpace(in.CloneFrom); cloneID != "" {
		src, isRoomSrc, cerr := m.resolveTalentBlueprint(room, "", in.ScopeRoot, cloneID)
		if cerr != nil {
			return CoworkerMemberActionResult{}, cerr
		}
		if !isRoomSrc {
			if src.Summary.TrustStatus != TrustStatusTrusted {
				return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot clone untrusted coworker %q (%s)", ErrUntrusted, cloneID, src.Summary.TrustStatus)
			}
			if strings.TrimSpace(src.Summary.ScopeRoot) != "" {
				wsKeys := buildRoomWorkspaceScopeKeys(room.Workspaces)
				if _, ok := wsKeys[canonicalScopeKey(src.Summary.ScopeRoot)]; !ok {
					return CoworkerMemberActionResult{}, fmt.Errorf("%w: cannot clone repo-local coworker %q outside this workroom's workspaces", ErrForbidden, cloneID)
				}
			}
		}
		createReq.Name = src.Summary.Name
		createReq.Title = src.Summary.Title
		createReq.Avatar = src.Summary.Avatar
		createReq.Color = src.Summary.Color
		createReq.Description = src.Summary.Description
		createReq.Runtime = src.Summary.Runtime
		createReq.Skills = append([]string(nil), src.Summary.Skills...)
		createReq.SoulMD = src.SoulMD
		basePerm = src.Summary.Permissions.CLIPermission
	} else if tplID := strings.TrimSpace(in.Template); tplID != "" {
		tpl, ok := lookupStarterTemplate(tplID)
		if !ok {
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: template %q", ErrNotFound, tplID)
		}
		createReq.Name = tpl.Name
		createReq.Title = tpl.Title
		createReq.Avatar = tpl.Avatar
		createReq.Color = tpl.Color
		createReq.Description = tpl.Description
		createReq.Runtime = tpl.Runtime
		createReq.Skills = append([]string(nil), tpl.Skills...)
		createReq.SoulMD = tpl.SoulMD
		basePerm = tpl.Permissions.CLIPermission
	}

	if v := strings.TrimSpace(in.Name); v != "" {
		createReq.Name = v
	}
	if createReq.Name == "" {
		createReq.Name = id
	}
	if v := strings.TrimSpace(in.Title); v != "" {
		createReq.Title = v
	}
	if v := strings.TrimSpace(in.Description); v != "" {
		createReq.Description = v
	}
	if in.SoulMD != "" {
		createReq.SoulMD = in.SoulMD
	}
	if len(in.Skills) > 0 {
		createReq.Skills = append([]string(nil), in.Skills...)
	}
	if in.Runtime != nil {
		if cli := strings.TrimSpace(in.Runtime.CLI); cli != "" {
			createReq.Runtime.CLI = cli
		}
		if model := strings.TrimSpace(in.Runtime.Model); model != "" {
			createReq.Runtime.Model = model
		}
		if effort := strings.TrimSpace(in.Runtime.Effort); effort != "" {
			createReq.Runtime.Effort = effort
		}
		if mode := strings.TrimSpace(in.Runtime.AgentMode); mode != "" {
			createReq.Runtime.AgentMode = mode
		}
	}
	if strings.TrimSpace(createReq.Runtime.CLI) == "" {
		if leadCLI := strings.TrimSpace(leadDetail.Summary.Runtime.CLI); leadCLI != "" {
			createReq.Runtime.CLI = leadCLI
		} else {
			createReq.Runtime.CLI = "codex"
		}
	}

	// Determine effective CLI permission: explicit value must not exceed Lead ceiling or CLI policy;
	// omitted value inherits min(basePerm, leadCeiling) or leadCeiling.
	allMountsRO := areAccessMapMountsRO(room, wsAccess)
	if rawPerm := strings.TrimSpace(in.CLIPermission); rawPerm != "" {
		normPerm, perr := NormalizeCLIPermission(rawPerm)
		if perr != nil {
			return CoworkerMemberActionResult{}, perr
		}
		createReq.Permissions.CLIPermission = normPerm
	} else {
		effPerm := leadCeiling
		if basePerm != "" {
			effPerm = minCLIPermission(basePerm, leadCeiling)
		}
		if effPerm == PermissionFullAccess && m.guard != nil && !m.guard.AllowFullAccess(createReq.Runtime.CLI) {
			effPerm = PermissionWorkspaceWrite
		}
		createReq.Permissions.CLIPermission = effPerm
	}
	if err := m.validateStaffingRuntimeAndPerm(
		createReq.Runtime.CLI,
		createReq.Runtime.Model,
		createReq.Runtime.Effort,
		createReq.Runtime.AgentMode,
		createReq.Permissions.CLIPermission,
		allMountsRO,
		leadCeiling,
	); err != nil {
		m.recordStaffingAudit("coworker_member_spawn", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=policy_or_ceiling", room.ID, leadMem.CoworkerID, id))
		return CoworkerMemberActionResult{}, err
	}

	createdBy := "lead:" + leadMem.CoworkerID

	// Serialize room membership, fresh gate verification, ceiling re-check, org-tree validation,
	// spawn rate-limit reservation, and blueprint creation under m.groupSyncMu to eliminate TOCTOU
	// races (including DeleteWorkroomRPC resurrection of m.members/m.roomSpawnTimes) and guarantee atomic rollback.
	freshRoom, _, wsAccess, roleTag, reportsTo, mandate, err := m.lockAndValidateLeadMemberAdd(
		room.ID, leadMem.CoworkerID, "coworker_member_spawn", id,
		in.WorkspaceAccess, createReq.Runtime, createReq.Permissions.CLIPermission,
		roleTag, reportsTo, mandate,
	)
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}

	// Reserve spawn rate-limit quota under m.groupSyncMu -> m.mu (refunded on any failure below).
	refundQuota, err := m.reserveSpawnQuota(freshRoom.ID, leadMem.CoworkerID)
	if err != nil {
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit("coworker_member_spawn", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=rate_limited", freshRoom.ID, leadMem.CoworkerID, id))
		return CoworkerMemberActionResult{}, err
	}

	var (
		detail            protocol.CoworkerDetail
		rollbackBlueprint func()
	)
	if in.Global {
		if capErr := m.checkLeadGlobalCapacityLocked(); capErr != nil {
			m.groupSyncMu.Unlock()
			refundQuota()
			m.recordStaffingAudit("coworker_member_spawn", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=global_cap", freshRoom.ID, leadMem.CoworkerID, id))
			return CoworkerMemberActionResult{}, capErr
		}
		detail, err = m.roster.CreateWithMeta(createReq, coworkerBlueprintMeta{
			CreatedBy:    createdBy,
			OriginRoomID: freshRoom.ID,
			Ephemeral:    false,
		})
		if err != nil {
			m.groupSyncMu.Unlock()
			refundQuota()
			return CoworkerMemberActionResult{}, err
		}
		rollbackBlueprint = func() { _ = m.roster.Delete("", id) }
	} else {
		detail, err = m.roster.CreateRoomCoworker(freshRoom.ID, createReq, createdBy)
		if err != nil {
			m.groupSyncMu.Unlock()
			refundQuota()
			return CoworkerMemberActionResult{}, err
		}
		rollbackBlueprint = func() { _ = m.roster.DeleteRoomCoworker(freshRoom.ID, id) }
	}

	member := protocol.WorkroomMember{
		RoomID:          freshRoom.ID,
		CoworkerID:      detail.Summary.ID,
		ScopeRoot:       detail.Summary.ScopeRoot,
		Ephemeral:       !in.Global,
		CreatedBy:       createdBy,
		DisplayName:     detail.Summary.Name,
		Title:           detail.Summary.Title,
		Avatar:          detail.Summary.Avatar,
		Color:           detail.Summary.Color,
		RoleTag:         roleTag,
		ReportsTo:       reportsTo,
		RoomMandate:     mandate,
		WorkspaceAccess: wsAccess,
		Status:          MemberStatusIdle,
	}
	added, addErr := m.store.AddWorkroomMember(member)
	if addErr != nil {
		rollbackBlueprint()
		m.groupSyncMu.Unlock()
		refundQuota()
		return CoworkerMemberActionResult{}, addErr
	}
	if tok, terr := m.store.GetWorkroomToken(freshRoom.ID); terr == nil && strings.TrimSpace(tok) != "" {
		_, _, _ = m.writeMemberAuthFiles(freshRoom.ID, added.CoworkerID, tok)
	}

	meta := protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberSpawned,
		ActorID:         leadMem.CoworkerID,
		AddedMembers:    []string{added.CoworkerID},
	}
	m.recordRosterChangeAndNotify(freshRoom.ID, RosterEventKindMemberSpawned, meta, false)

	updatedRoom, rerr := m.store.GetWorkroom(freshRoom.ID)
	m.groupSyncMu.Unlock()
	if rerr != nil {
		updatedRoom = freshRoom
	}

	m.recordStaffingAudit("coworker_member_spawn", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s global=%v cli=%s perm=%s", freshRoom.ID, leadMem.CoworkerID, id, in.Global, detail.Summary.Runtime.CLI, detail.Summary.Permissions.CLIPermission))
	if in.Global {
		m.emitRosterUpdated("")
	}
	m.emitWorkroomUpdated(updatedRoom)

	msgID := m.dispatchInitialMemberTask(ctx, freshRoom.ID, leadMem.CoworkerID, &added, &updatedRoom, in.Task)

	summaryCopy := detail.Summary
	return CoworkerMemberActionResult{
		OK:        true,
		Action:    "spawn",
		Member:    &added,
		Coworker:  &summaryCopy,
		MessageID: msgID,
		Workroom:  &updatedRoom,
	}, nil
}

func (m *Manager) leadMemberInvite(ctx context.Context, room protocol.WorkroomSummary, leadMem protocol.WorkroomMember, in CoworkerMemberActionInput) (CoworkerMemberActionResult, error) {
	id := strings.TrimSpace(in.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return CoworkerMemberActionResult{}, err
	}
	roleTag, reportsTo, mandate, err := parseLeadMemberOrgInput(in)
	if err != nil {
		if strings.EqualFold(strings.TrimSpace(in.RoleTag), RoleTagLead) {
			m.recordStaffingAudit("coworker_member_invite", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=role_lead_forbidden", room.ID, leadMem.CoworkerID, id))
		}
		return CoworkerMemberActionResult{}, err
	}

	if err := m.validateStaffingTextSecrets(room.ID, leadMem.CoworkerID, "room_mandate", mandate); err != nil {
		return CoworkerMemberActionResult{}, err
	}

	// Resolve existing blueprint INSIDE m.groupSyncMu so concurrent talent delete cannot
	// race between disk lookup and AddWorkroomMember (preventing dangling DB members).
	freshRoom, freshLeadMem, err := m.lockAndVerifyLeadStaffingRoom(room.ID, leadMem.CoworkerID, "coworker_member_invite")
	if err != nil {
		return CoworkerMemberActionResult{}, err
	}
	var (
		detail       protocol.CoworkerDetail
		isRoomScoped bool
	)
	if strings.TrimSpace(in.ScopeRoot) != "" {
		detail, err = m.roster.Get(in.ScopeRoot, id)
	} else {
		detail, isRoomScoped, err = m.resolveTalentBlueprint(freshRoom, "", "", id)
	}
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, err
	}
	if !isRoomScoped && detail.Summary.TrustStatus != TrustStatusTrusted {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, fmt.Errorf("%w: coworker %q is %s and must be trusted before joining", ErrUntrusted, id, detail.Summary.TrustStatus)
	}
	if !isRoomScoped && strings.TrimSpace(detail.Summary.ScopeRoot) != "" {
		wsKeys := buildRoomWorkspaceScopeKeys(freshRoom.Workspaces)
		if _, ok := wsKeys[canonicalScopeKey(detail.Summary.ScopeRoot)]; !ok {
			m.groupSyncMu.Unlock()
			return CoworkerMemberActionResult{}, fmt.Errorf("%w: project-local coworker %q scope does not match any mounted workspace", ErrForbidden, id)
		}
	}

	wsAccess, roleTag, reportsTo, mandate, err := m.validateLeadMemberAddLocked(
		freshRoom, freshLeadMem, "coworker_member_invite", id,
		in.WorkspaceAccess, detail.Summary.Runtime, detail.Summary.Permissions.CLIPermission,
		roleTag, reportsTo, mandate,
	)
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, err
	}

	member := protocol.WorkroomMember{
		RoomID:          freshRoom.ID,
		CoworkerID:      detail.Summary.ID,
		ScopeRoot:       detail.Summary.ScopeRoot,
		Ephemeral:       isRoomScoped,
		CreatedBy:       detail.Summary.CreatedBy,
		DisplayName:     detail.Summary.Name,
		Title:           detail.Summary.Title,
		Avatar:          detail.Summary.Avatar,
		Color:           detail.Summary.Color,
		RoleTag:         roleTag,
		ReportsTo:       reportsTo,
		RoomMandate:     mandate,
		WorkspaceAccess: wsAccess,
		Status:          MemberStatusIdle,
	}
	added, addErr := m.store.AddWorkroomMember(member)
	if addErr != nil {
		m.groupSyncMu.Unlock()
		return CoworkerMemberActionResult{}, addErr
	}
	if tok, terr := m.store.GetWorkroomToken(freshRoom.ID); terr == nil && strings.TrimSpace(tok) != "" {
		_, _, _ = m.writeMemberAuthFiles(freshRoom.ID, added.CoworkerID, tok)
	}

	meta := protocol.WorkroomMessageMeta{
		RosterEventKind: RosterEventKindMemberJoined,
		ActorID:         leadMem.CoworkerID,
		AddedMembers:    []string{added.CoworkerID},
	}
	m.recordRosterChangeAndNotify(freshRoom.ID, RosterEventKindMemberJoined, meta, false)

	updatedRoom, rerr := m.store.GetWorkroom(freshRoom.ID)
	m.groupSyncMu.Unlock()
	if rerr != nil {
		updatedRoom = freshRoom
	}

	m.recordStaffingAudit("coworker_member_invite", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s", freshRoom.ID, leadMem.CoworkerID, id))
	m.emitWorkroomUpdated(updatedRoom)

	msgID := m.dispatchInitialMemberTask(ctx, freshRoom.ID, leadMem.CoworkerID, &added, &updatedRoom, in.Task)

	return CoworkerMemberActionResult{
		OK:        true,
		Action:    "invite",
		Member:    &added,
		MessageID: msgID,
		Workroom:  &updatedRoom,
	}, nil
}
