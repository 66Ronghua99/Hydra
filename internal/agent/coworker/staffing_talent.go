package coworker

import (
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CoworkerTalentInput carries a POST /v1/coworker/talent request.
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

// CoworkerTalentResult is returned by POST /v1/coworker/talent.
type CoworkerTalentResult struct {
	OK        bool                        `json:"ok"`
	Coworkers []TalentEntry               `json:"coworkers,omitempty"`
	Templates []protocol.CoworkerTemplate `json:"templates,omitempty"`
	Coworker  *protocol.CoworkerDetail    `json:"coworker,omitempty"`
	InRoom    *bool                       `json:"in_room,omitempty"`
}

// CoworkerTalentOp serves POST /v1/coworker/talent (strictly Lead-only).
func (m *Manager) CoworkerTalentOp(roomID, coworkerID string, in CoworkerTalentInput) (CoworkerTalentResult, error) {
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
		return m.talentUpdate(room, leadMem, in)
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
			return CoworkerTalentResult{}, err
		}
		for _, c := range globalItems {
			entries = append(entries, TalentEntry{
				ID:            c.ID,
				ScopeRoot:     c.ScopeRoot,
				Name:          c.Name,
				Title:         c.Title,
				Description:   c.Description,
				InRoom:        memberInRoomMatches(room, c.ID, c.ScopeRoot, false),
				Ephemeral:     false,
				CreatedBy:     c.CreatedBy,
				OriginRoomID:  c.OriginRoomID,
				Runtime:       c.Runtime,
				CLIPermission: c.Permissions.CLIPermission,
				SoulPreview:   c.SoulPreview,
				TrustStatus:   c.TrustStatus,
			})
		}
	}
	if scope == "all" || scope == "room" {
		roomItems, err := m.roster.ListRoomCoworkers(room.ID)
		if err != nil {
			return CoworkerTalentResult{}, err
		}
		for _, c := range roomItems {
			entries = append(entries, TalentEntry{
				ID:            c.ID,
				Name:          c.Name,
				Title:         c.Title,
				Description:   c.Description,
				InRoom:        memberInRoomMatches(room, c.ID, "", true),
				Ephemeral:     true,
				CreatedBy:     c.CreatedBy,
				OriginRoomID:  c.OriginRoomID,
				Runtime:       c.Runtime,
				CLIPermission: c.Permissions.CLIPermission,
				SoulPreview:   c.SoulPreview,
				TrustStatus:   c.TrustStatus,
			})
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
	if detail, err := m.roster.GetRoomCoworker(room.ID, id); err == nil {
		return detail, true, nil
	}
	detail, err := m.roster.Get("", id)
	return detail, false, err
}

func (m *Manager) talentShow(room protocol.WorkroomSummary, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	id := strings.TrimSpace(in.ID)
	detail, isRoomScoped, err := m.resolveTalentBlueprint(room, in.Scope, in.ScopeRoot, id)
	if err != nil {
		return CoworkerTalentResult{}, err
	}
	inRoom := memberInRoomMatches(room, detail.Summary.ID, detail.Summary.ScopeRoot, isRoomScoped)
	return CoworkerTalentResult{
		OK:       true,
		Coworker: &detail,
		InRoom:   &inRoom,
	}, nil
}

func (m *Manager) talentUpdate(room protocol.WorkroomSummary, leadMember protocol.WorkroomMember, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	id := strings.TrimSpace(in.ID)
	existing, isRoomScoped, err := m.resolveTalentBlueprint(room, in.Scope, in.ScopeRoot, id)
	if err != nil {
		return CoworkerTalentResult{}, err
	}

	// Guardrail #4: Owner-created global/repo-local coworkers are strictly protected.
	if !isRoomScoped && !isLeadCreatedBy(existing.Summary.CreatedBy) {
		m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=owner_protected", room.ID, leadMember.CoworkerID, id))
		return CoworkerTalentResult{}, fmt.Errorf("%w: cannot modify Owner-created global coworker %q", ErrForbidden, id)
	}

	leadCeiling, _ := m.effectiveLeadPermissionCeiling(room.ID, leadMember)
	nextRuntime := existing.Summary.Runtime
	if in.Runtime != nil {
		if cli := strings.TrimSpace(in.Runtime.CLI); cli != "" {
			nextRuntime.CLI = cli
		}
		if model := strings.TrimSpace(in.Runtime.Model); model != "" || in.Runtime.CLI != "" {
			nextRuntime.Model = model
		}
		if effort := strings.TrimSpace(in.Runtime.Effort); effort != "" || in.Runtime.CLI != "" {
			nextRuntime.Effort = effort
		}
		if mode := strings.TrimSpace(in.Runtime.AgentMode); mode != "" || in.Runtime.CLI != "" {
			nextRuntime.AgentMode = mode
		}
	}
	if err := m.validateRuntimeSpec(nextRuntime.CLI, nextRuntime.Model, nextRuntime.Effort, nextRuntime.AgentMode); err != nil {
		m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=invalid_runtime", room.ID, leadMember.CoworkerID, id))
		return CoworkerTalentResult{}, err
	}

	nextPerm := existing.Summary.Permissions.CLIPermission
	if in.CLIPermission != nil {
		normPerm, perr := NormalizeCLIPermission(*in.CLIPermission)
		if perr != nil {
			return CoworkerTalentResult{}, perr
		}
		nextPerm = normPerm
	}
	if err := m.validateCLIPermissionAgainstCeiling(nextPerm, nextRuntime.CLI, leadCeiling); err != nil {
		m.recordStaffingAudit("coworker_talent_update", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=permission_ceiling", room.ID, leadMember.CoworkerID, id))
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
		updated, err = m.roster.UpdateRoomCoworker(room.ID, updateReq)
	} else {
		updated, err = m.roster.Update(updateReq)
	}
	if err != nil {
		return CoworkerTalentResult{}, err
	}

	if memberInRoomMatches(room, id, existing.Summary.ScopeRoot, isRoomScoped) && (in.Name != nil || in.Title != nil) {
		var patch MemberPatch
		if in.Name != nil {
			name := updated.Summary.Name
			patch.DisplayName = &name
		}
		if in.Title != nil {
			title := updated.Summary.Title
			patch.Title = &title
		}
		if _, uerr := m.store.UpdateWorkroomMember(room.ID, id, patch); uerr == nil {
			if freshRoom, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
				m.emitWorkroomUpdated(freshRoom)
			}
		}
	}
	if !isRoomScoped {
		m.emitRosterUpdated(existing.Summary.ScopeRoot)
	}
	m.recordStaffingAudit("coworker_talent_update", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s ephemeral=%v", room.ID, leadMember.CoworkerID, id, isRoomScoped))

	return CoworkerTalentResult{
		OK:       true,
		Coworker: &updated,
	}, nil
}

func (m *Manager) talentDelete(room protocol.WorkroomSummary, leadMember protocol.WorkroomMember, in CoworkerTalentInput) (CoworkerTalentResult, error) {
	id := strings.TrimSpace(in.ID)
	existing, isRoomScoped, err := m.resolveTalentBlueprint(room, in.Scope, in.ScopeRoot, id)
	if err != nil {
		return CoworkerTalentResult{}, err
	}

	if isRoomScoped {
		if memberInRoomMatches(room, id, "", true) {
			return CoworkerTalentResult{}, fmt.Errorf("%w: ephemeral coworker %q is still a member of workroom %q (use member remove --destroy)", ErrConflict, id, room.ID)
		}
		if err := m.roster.DeleteRoomCoworker(room.ID, id); err != nil {
			return CoworkerTalentResult{}, err
		}
		m.recordStaffingAudit("coworker_talent_delete", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s ephemeral=true", room.ID, leadMember.CoworkerID, id))
		return CoworkerTalentResult{OK: true}, nil
	}

	// Guardrail #4: Never delete Owner-created global coworkers.
	if !isLeadCreatedBy(existing.Summary.CreatedBy) {
		m.recordStaffingAudit("coworker_talent_delete", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=owner_protected", room.ID, leadMember.CoworkerID, id))
		return CoworkerTalentResult{}, fmt.Errorf("%w: cannot delete Owner-created global coworker %q", ErrForbidden, id)
	}
	// Guardrail #4: Never delete a global coworker still participating in any non-archived workroom.
	activeRooms, err := m.store.ListNonArchivedRoomsForMember(existing.Summary.ScopeRoot, id)
	if err != nil {
		return CoworkerTalentResult{}, err
	}
	if len(activeRooms) > 0 {
		m.recordStaffingAudit("coworker_talent_delete", "rejected", fmt.Sprintf("room_id=%s actor=%s target=%s reason=in_active_rooms", room.ID, leadMember.CoworkerID, id))
		return CoworkerTalentResult{}, fmt.Errorf("%w: global coworker %q is still a member of active/non-archived workroom(s): %s", ErrConflict, id, strings.Join(activeRooms, ", "))
	}

	if err := m.roster.Delete(existing.Summary.ScopeRoot, id); err != nil {
		return CoworkerTalentResult{}, err
	}
	m.emitRosterUpdated(existing.Summary.ScopeRoot)
	m.recordStaffingAudit("coworker_talent_delete", "ok", fmt.Sprintf("room_id=%s actor=%s target=%s ephemeral=false", room.ID, leadMember.CoworkerID, id))
	return CoworkerTalentResult{OK: true}, nil
}
