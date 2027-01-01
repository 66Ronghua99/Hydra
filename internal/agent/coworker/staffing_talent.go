package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CoworkerTalentInput carries a POST /v1/coworker/talent request.
// Room scope is strictly bound to the authenticated workroom (no client room_id field).
type CoworkerTalentInput struct {
	Action           string                        `json:"action"` // "list" | "show" | "update" | "delete"
	Scope            string                        `json:"scope,omitempty"`
	IncludeTemplates bool                          `json:"include_templates,omitempty"`
	ID               string                        `json:"id,omitempty"`
	ScopeRoot        string                        `json:"scope_root,omitempty"`
	Name             *string                       `json:"name,omitempty"`
	Title            *string                       `json:"title,omitempty"`
	Description      *string                       `json:"description,omitempty"`
	Runtime          *protocol.CoworkerRuntimeSpec `json:"runtime,omitempty"`
	CLIPermission    *string                       `json:"cli_permission,omitempty"`
	SoulMD           *string                       `json:"soul_md,omitempty"`
}

// TalentEntry summarizes an available coworker blueprint for Lead staffing decisions.
type TalentEntry struct {
	ID            string                       `json:"id"`
	ScopeRoot     string                       `json:"scope_root,omitempty"`
	Name          string                       `json:"name"`
	Title         string                       `json:"title,omitempty"`
	Description   string                       `json:"description,omitempty"`
	InRoom        bool                         `json:"in_room"`
	Ephemeral     bool                         `json:"ephemeral"`
	CreatedBy     string                       `json:"created_by,omitempty"`
	OriginRoomID  string                       `json:"origin_room_id,omitempty"`
	Runtime       protocol.CoworkerRuntimeSpec `json:"runtime"`
	CLIPermission string                       `json:"cli_permission"`
	SoulPreview   string                       `json:"soul_preview,omitempty"`
	TrustStatus   string                       `json:"trust_status,omitempty"`
}

// TalentDetail exposes blueprint summary and SOUL.md to the Room Lead without ever
// leaking private MEMORY.md contents across rooms/coworkers.
type TalentDetail struct {
	Summary protocol.CoworkerSummary `json:"summary"`
	SoulMD  string                   `json:"soul_md"`
}

// CoworkerTalentResult is returned by POST /v1/coworker/talent.
type CoworkerTalentResult struct {
	OK        bool                        `json:"ok"`
	Coworkers []TalentEntry               `json:"coworkers,omitempty"`
	Templates []protocol.CoworkerTemplate `json:"templates,omitempty"`
	Coworker  *TalentDetail               `json:"coworker,omitempty"`
	InRoom    *bool                       `json:"in_room,omitempty"`
}

// CoworkerTalentOp serves POST /v1/coworker/talent (strictly Lead-only).
func (m *Manager) CoworkerTalentOp(ctx context.Context, roomID, coworkerID string, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	action := strings.ToLower(strings.TrimSpace(in.Action))
	if action == "" {
		action = "list"
	}
	switch action {
	case "list":
		room, _, err := m.requireRoomLead(roomID, coworkerID)
		if err != nil {
			return CoworkerTalentResult{}, err
		}
		return m.talentList(room, in)
	case "show":
		room, _, err := m.requireRoomLead(roomID, coworkerID)
		if err != nil {
			return CoworkerTalentResult{}, err
		}
		return m.talentShow(room, in)
	case "update":
		room, leadMem, err := m.requireLeadStaffingWrite(roomID, coworkerID, "coworker_talent_update")
		if err != nil {
			return CoworkerTalentResult{}, err
		}
		return m.talentUpdate(ctx, room, leadMem, in)
	case "delete":
		room, leadMem, err := m.requireLeadStaffingWrite(roomID, coworkerID, "coworker_talent_delete")
		if err != nil {
			return CoworkerTalentResult{}, err
		}
		return m.talentDelete(room, leadMem, in)
	default:
		return CoworkerTalentResult{}, fmt.Errorf("%w: unsupported talent action %q (want list, show, update, or delete)", ErrInvalidInput, in.Action)
	}
}

func memberInRoomMatches(room protocol.WorkroomSummary, id, scopeRoot string, ephemeral bool) bool {
	for _, mem := range room.Members {
		if mem.CoworkerID == id && mem.Ephemeral == ephemeral && mem.ScopeRoot == scopeRoot {
			return true
		}
	}
	return false
}

func toTalentEntry(room protocol.WorkroomSummary, c protocol.CoworkerSummary, ephemeral bool) TalentEntry {
	return TalentEntry{
		ID:            c.ID,
		ScopeRoot:     c.ScopeRoot,
		Name:          c.Name,
		Title:         c.Title,
		Description:   c.Description,
		InRoom:        memberInRoomMatches(room, c.ID, c.ScopeRoot, ephemeral),
		Ephemeral:     ephemeral,
		CreatedBy:     c.CreatedBy,
		OriginRoomID:  c.OriginRoomID,
		Runtime:       c.Runtime,
		CLIPermission: c.Permissions.CLIPermission,
		SoulPreview:   c.SoulPreview,
		TrustStatus:   c.TrustStatus,
	}
}

func (m *Manager) talentList(room protocol.WorkroomSummary, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	scope := strings.ToLower(strings.TrimSpace(in.Scope))
	if scope == "" {
		scope = "all"
	}
	if scope != "all" && scope != "global" && scope != "room" {
		return CoworkerTalentResult{}, fmt.Errorf("%w: unsupported talent scope %q (want all, global, or room)", ErrInvalidInput, in.Scope)
	}

	entries := make([]TalentEntry, 0)
	if scope == "all" || scope == "global" {
		globalItems, err := m.roster.ListScope("")
		if err != nil {
			return CoworkerTalentResult{}, fmt.Errorf("list global coworkers failed")
		}
		for _, c := range globalItems {
			entries = append(entries, toTalentEntry(room, c, false))
		}
		// In scope=all, also expose trusted repo-local coworkers whose scope matches
		// a mounted workspace of this workroom (never untrusted or foreign repos).
		if scope == "all" {
			seenRoots := make(map[string]struct{}, len(room.Workspaces))
			for _, ws := range room.Workspaces {
				root := strings.TrimSpace(ws.Path)
				if root == "" {
					continue
				}
				key := canonicalScopeKey(root)
				if _, dup := seenRoots[key]; dup {
					continue
				}
				seenRoots[key] = struct{}{}
				repoItems, rerr := m.roster.ListScope(root)
				if rerr != nil {
					continue
				}
				for _, c := range repoItems {
					if c.TrustStatus != TrustStatusTrusted {
						continue
					}
					entries = append(entries, toTalentEntry(room, c, false))
				}
			}
		}
	}
	if scope == "all" || scope == "room" {
		roomItems, err := m.roster.ListRoomCoworkers(room.ID)
		if err != nil {
			return CoworkerTalentResult{}, fmt.Errorf("list room coworkers failed")
		}
		for _, c := range roomItems {
			entries = append(entries, toTalentEntry(room, c, true))
		}
	}

	res := CoworkerTalentResult{
		OK:        true,
		Coworkers: entries,
	}
	if in.IncludeTemplates {
		res.Templates = StarterTemplates()
	}
	return res, nil
}

// resolveTalentBlueprint resolves a coworker blueprint strictly honoring scope without
// silent cross-scope fallback: if scope is empty/"all" and the same ID exists in both
// room and global scope, it fails closed with ErrConflict requiring an explicit scope.
func (m *Manager) resolveTalentBlueprint(room protocol.WorkroomSummary, scope, scopeRoot, id string) (protocol.CoworkerDetail, bool, error) {
	if err := ValidateCoworkerID(id); err != nil {
		return protocol.CoworkerDetail{}, false, err
	}
	normScope := strings.ToLower(strings.TrimSpace(scope))
	if normScope != "" && normScope != "all" && normScope != "global" && normScope != "room" {
		return protocol.CoworkerDetail{}, false, fmt.Errorf("%w: unsupported talent scope %q", ErrInvalidInput, scope)
	}
	if normScope == "room" {
		detail, err := m.roster.GetRoomCoworker(room.ID, id)
		return detail, true, err
	}
	if normScope == "global" || strings.TrimSpace(scopeRoot) != "" {
		detail, err := m.roster.Get(scopeRoot, id)
		return detail, false, err
	}
	roomDetail, roomErr := m.roster.GetRoomCoworker(room.ID, id)
	globalDetail, globalErr := m.roster.Get("", id)
	if roomErr == nil && globalErr == nil {
		return protocol.CoworkerDetail{}, false, fmt.Errorf("%w: coworker %q exists in both room and global scope; specify explicit scope=room or scope=global", ErrConflict, id)
	}
	if roomErr == nil {
		return roomDetail, true, nil
	}
	if globalErr == nil {
		return globalDetail, false, nil
	}
	return protocol.CoworkerDetail{}, false, globalErr
}

func (m *Manager) talentShow(room protocol.WorkroomSummary, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	id := strings.TrimSpace(in.ID)
	detail, isRoomScoped, err := m.resolveTalentBlueprint(room, in.Scope, in.ScopeRoot, id)
	if err != nil {
		return CoworkerTalentResult{}, err
	}
	// If repo-local, ensure it is Owner-trusted and belongs to this room's mounted workspaces.
	if !isRoomScoped && strings.TrimSpace(detail.Summary.ScopeRoot) != "" {
		if detail.Summary.TrustStatus != TrustStatusTrusted {
			return CoworkerTalentResult{}, fmt.Errorf("%w: repo-local coworker %q is %s and must be trusted", ErrUntrusted, id, detail.Summary.TrustStatus)
		}
		wsKeys := buildRoomWorkspaceScopeKeys(room.Workspaces)
		if _, ok := wsKeys[canonicalScopeKey(detail.Summary.ScopeRoot)]; !ok {
			return CoworkerTalentResult{}, fmt.Errorf("%w: repo-local coworker %q is outside this workroom's workspaces", ErrForbidden, id)
		}
	}
	inRoom := memberInRoomMatches(room, detail.Summary.ID, detail.Summary.ScopeRoot, isRoomScoped)
	return CoworkerTalentResult{
		OK: true,
		Coworker: &TalentDetail{
			Summary: detail.Summary,
			SoulMD:  detail.SoulMD,
		},
		InRoom: &inRoom,
	}, nil
}

func (m *Manager) talentUpdate(ctx context.Context, room protocol.WorkroomSummary, leadMember protocol.WorkroomMember, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	id := strings.TrimSpace(in.ID)
	if in.SoulMD != nil {
		if err := m.validateStaffingTextSecrets(room.ID, leadMember.CoworkerID, "soul_md", *in.SoulMD); err != nil {
			return CoworkerTalentResult{}, err
		}
	}
	if in.Description != nil {
		if err := m.validateStaffingTextSecrets(room.ID, leadMember.CoworkerID, "description", *in.Description); err != nil {
			return CoworkerTalentResult{}, err
		}
	}

	freshRoom, freshLeadMem, err := m.lockAndVerifyLeadStaffingRoom(room.ID, leadMember.CoworkerID, "coworker_talent_update")
	if err != nil {
		return CoworkerTalentResult{}, err
	}
	existing, isRoomScoped, err := m.resolveTalentBlueprint(freshRoom, in.Scope, in.ScopeRoot, id)
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerTalentResult{}, err
	}

	// Guardrail #3.1 / #4: Repo-local coworkers and Owner-created or foreign-room global coworkers are strictly protected.
	if !isRoomScoped {
		if strings.TrimSpace(existing.Summary.ScopeRoot) != "" {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=repo_local_protected", freshRoom.ID, freshLeadMem.CoworkerID, id))
			return CoworkerTalentResult{}, fmt.Errorf("%w: cannot modify repo-local coworker %q", ErrForbidden, id)
		}
		if !isLeadCreatedBy(existing.Summary.CreatedBy) || strings.TrimSpace(existing.Summary.OriginRoomID) != freshRoom.ID {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=owner_or_foreign_room_protected", freshRoom.ID, freshLeadMem.CoworkerID, id))
			return CoworkerTalentResult{}, fmt.Errorf("%w: cannot modify global coworker %q not created by this workroom's Lead", ErrForbidden, id)
		}
		if refErr := m.checkGlobalCoworkerUnreferencedLocked(existing.Summary.ScopeRoot, id, freshRoom.ID); refErr != nil {
			m.groupSyncMu.Unlock()
			m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=referenced_elsewhere", freshRoom.ID, freshLeadMem.CoworkerID, id))
			return CoworkerTalentResult{}, refErr
		}
	}

	leadCeiling, _ := m.effectiveLeadPermissionCeiling(freshRoom, freshLeadMem)
	nextRuntime := existing.Summary.Runtime
	if in.Runtime != nil {
		cli := strings.TrimSpace(in.Runtime.CLI)
		cliSwitched := cli != "" && cli != existing.Summary.Runtime.CLI
		if cliSwitched {
			nextRuntime.CLI = cli
			nextRuntime.Model = strings.TrimSpace(in.Runtime.Model)
			nextRuntime.Effort = strings.TrimSpace(in.Runtime.Effort)
			nextRuntime.AgentMode = strings.TrimSpace(in.Runtime.AgentMode)
		} else {
			if model := strings.TrimSpace(in.Runtime.Model); model != "" {
				nextRuntime.Model = model
			}
			if effort := strings.TrimSpace(in.Runtime.Effort); effort != "" {
				nextRuntime.Effort = effort
			}
			if mode := strings.TrimSpace(in.Runtime.AgentMode); mode != "" {
				nextRuntime.AgentMode = mode
			}
		}
	}
	nextPerm := existing.Summary.Permissions.CLIPermission
	if in.CLIPermission != nil {
		normPerm, perr := NormalizeCLIPermission(*in.CLIPermission)
		if perr != nil {
			m.groupSyncMu.Unlock()
			return CoworkerTalentResult{}, perr
		}
		nextPerm = normPerm
	}

	// Check if member is currently in freshRoom with all-ro mounts for read-only + privileged mode mutual exclusion.
	var targetMem *protocol.WorkroomMember
	allMountsRO := false
	for i := range freshRoom.Members {
		mem := freshRoom.Members[i]
		if mem.CoworkerID == id && mem.Ephemeral == isRoomScoped && mem.ScopeRoot == existing.Summary.ScopeRoot {
			targetMem = &mem
			allMountsRO = isMemberAllMountsRO(freshRoom, mem)
			break
		}
	}
	if err := m.validateStaffingRuntimeAndPerm(nextRuntime.CLI, nextRuntime.Model, nextRuntime.Effort, nextRuntime.AgentMode, nextPerm, allMountsRO, leadCeiling); err != nil {
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=policy_or_ceiling", freshRoom.ID, freshLeadMem.CoworkerID, id))
		return CoworkerTalentResult{}, err
	}

	updateReq := protocol.UpdateCoworkerRequest{
		ID:          id,
		ScopeRoot:   existing.Summary.ScopeRoot,
		Name:        in.Name,
		Title:       in.Title,
		Description: in.Description,
		SoulMD:      in.SoulMD,
	}
	if in.Runtime != nil {
		rtCopy := nextRuntime
		updateReq.Runtime = &rtCopy
	}
	if in.CLIPermission != nil {
		permSpec := protocol.CoworkerPermissionsSpec{CLIPermission: nextPerm}
		updateReq.Permissions = &permSpec
	}

	var updated protocol.CoworkerDetail
	if isRoomScoped {
		updated, err = m.roster.UpdateRoomCoworker(freshRoom.ID, updateReq)
	} else {
		updated, err = m.roster.Update(updateReq)
	}
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerTalentResult{}, err
	}

	var updatedRoomSnapshot *protocol.WorkroomSummary
	if targetMem != nil && (in.Name != nil || in.Title != nil) {
		var patch MemberPatch
		if in.Name != nil {
			name := updated.Summary.Name
			patch.DisplayName = &name
		}
		if in.Title != nil {
			title := updated.Summary.Title
			patch.Title = &title
		}
		if _, uerr := m.store.UpdateWorkroomMember(freshRoom.ID, id, patch); uerr == nil {
			if fr, ferr := m.store.GetWorkroom(freshRoom.ID); ferr == nil {
				updatedRoomSnapshot = &fr
			}
		}
	}
	m.groupSyncMu.Unlock()

	// If runtime.cli switched or cli_permission tightened on a live member session,
	// teardown & archive the old session outside groupSyncMu so the next turn launches cleanly.
	cliChanged := nextRuntime.CLI != existing.Summary.Runtime.CLI
	permTightened := permissionRank(nextPerm) < permissionRank(existing.Summary.Permissions.CLIPermission)
	if targetMem != nil && (cliChanged || permTightened) {
		m.resetMemberSessionOnPolicyChange(ctx, freshRoom.ID, *targetMem, "Session reset after Lead updated runtime CLI or tightened permissions.")
		if fr, ferr := m.store.GetWorkroom(freshRoom.ID); ferr == nil {
			updatedRoomSnapshot = &fr
		}
	}

	if updatedRoomSnapshot != nil {
		m.emitWorkroomUpdated(*updatedRoomSnapshot)
	}
	if !isRoomScoped {
		m.emitRosterUpdated(existing.Summary.ScopeRoot)
	}
	m.recordStaffingAudit("coworker_talent_update", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s ephemeral=%v", freshRoom.ID, freshLeadMem.CoworkerID, id, isRoomScoped))

	return CoworkerTalentResult{
		OK: true,
		Coworker: &TalentDetail{
			Summary: updated.Summary,
			SoulMD:  updated.SoulMD,
		},
	}, nil
}

func (m *Manager) talentDelete(room protocol.WorkroomSummary, leadMember protocol.WorkroomMember, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	id := strings.TrimSpace(in.ID)
	freshRoom, freshLeadMem, err := m.lockAndVerifyLeadStaffingRoom(room.ID, leadMember.CoworkerID, "coworker_talent_delete")
	if err != nil {
		return CoworkerTalentResult{}, err
	}
	existing, isRoomScoped, err := m.resolveTalentBlueprint(freshRoom, in.Scope, in.ScopeRoot, id)
	if err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerTalentResult{}, err
	}

	if isRoomScoped {
		if memberInRoomMatches(freshRoom, id, "", true) {
			m.groupSyncMu.Unlock()
			return CoworkerTalentResult{}, fmt.Errorf("%w: ephemeral coworker %q is still a member of workroom %q (use member remove --destroy)", ErrConflict, id, freshRoom.ID)
		}
		if err := m.roster.DeleteRoomCoworker(freshRoom.ID, id); err != nil {
			m.groupSyncMu.Unlock()
			return CoworkerTalentResult{}, err
		}
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit("coworker_talent_delete", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s ephemeral=true", freshRoom.ID, freshLeadMem.CoworkerID, id))
		return CoworkerTalentResult{OK: true}, nil
	}

	// Guardrail #3.1 / #4: Forbid repo-local, Owner-created, or foreign-room global deletion.
	if strings.TrimSpace(existing.Summary.ScopeRoot) != "" {
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit("coworker_talent_delete", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=repo_local_protected", freshRoom.ID, freshLeadMem.CoworkerID, id))
		return CoworkerTalentResult{}, fmt.Errorf("%w: cannot delete repo-local coworker %q", ErrForbidden, id)
	}
	if !isLeadCreatedBy(existing.Summary.CreatedBy) || strings.TrimSpace(existing.Summary.OriginRoomID) != freshRoom.ID {
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit("coworker_talent_delete", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=owner_or_foreign_room_protected", freshRoom.ID, freshLeadMem.CoworkerID, id))
		return CoworkerTalentResult{}, fmt.Errorf("%w: cannot delete global coworker %q not created by this workroom's Lead", ErrForbidden, id)
	}
	if refErr := m.checkGlobalCoworkerUnreferencedLocked(existing.Summary.ScopeRoot, id, ""); refErr != nil {
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit("coworker_talent_delete", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=referenced_elsewhere", freshRoom.ID, freshLeadMem.CoworkerID, id))
		return CoworkerTalentResult{}, refErr
	}

	if err := m.roster.Delete(existing.Summary.ScopeRoot, id); err != nil {
		m.groupSyncMu.Unlock()
		return CoworkerTalentResult{}, err
	}
	m.groupSyncMu.Unlock()
	m.emitRosterUpdated(existing.Summary.ScopeRoot)
	m.recordStaffingAudit("coworker_talent_delete", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s ephemeral=false", freshRoom.ID, freshLeadMem.CoworkerID, id))
	return CoworkerTalentResult{OK: true}, nil
}
