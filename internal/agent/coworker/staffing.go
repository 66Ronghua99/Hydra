package coworker

import (
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func isLeadCreatedBy(createdBy string) bool {
	trimmed := strings.TrimSpace(createdBy)
	return strings.HasPrefix(trimmed, "lead:") && len(trimmed) > len("lead:")
}

func (m *Manager) recordStaffingAudit(action, status, detail string) {
	if m.guard != nil {
		m.guard.RecordAudit(action, status, detail)
	}
}

// requireRoomLead verifies that coworkerID is strictly the top Room Lead of roomID.
func (m *Manager) requireRoomLead(roomID, coworkerID string) (protocol.WorkroomSummary, protocol.WorkroomMember, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, err
	}
	if room.LeadCoworkerID == "" || room.LeadCoworkerID != coworkerID {
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, fmt.Errorf("%w: only the top Room Lead may perform staffing operations", ErrForbidden)
	}
	for _, mem := range room.Members {
		if mem.CoworkerID == coworkerID {
			return room, mem, nil
		}
	}
	return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, fmt.Errorf("%w: lead %q is not a member of workroom %q", ErrForbidden, coworkerID, roomID)
}

// requireLeadStaffingWrite enforces Lead-only RBAC plus all three write gates:
// machine control mode (!readOnly), non-archived room, and room.AllowLeadStaffing.
func (m *Manager) requireLeadStaffingWrite(roomID, coworkerID, auditAction string) (protocol.WorkroomSummary, protocol.WorkroomMember, error) {
	room, leadMem, err := m.requireRoomLead(roomID, coworkerID)
	if err != nil {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=not_lead", roomID, coworkerID))
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, err
	}
	if m.isReadOnly() {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=readonly_mode", roomID, coworkerID))
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if room.Status == WorkroomStatusArchived {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=room_archived", roomID, coworkerID))
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}
	if !room.AllowLeadStaffing {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=lead_staffing_disabled", roomID, coworkerID))
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, fmt.Errorf("%w: autonomous lead staffing is disabled for workroom %q", ErrForbidden, roomID)
	}
	return room, leadMem, nil
}

// effectiveLeadPermissionCeiling returns the Lead's effective CLI permission ceiling
// and blueprint detail. Fails closed to PermissionReadOnly on blueprint load failure.
func (m *Manager) effectiveLeadPermissionCeiling(roomID string, leadMember protocol.WorkroomMember) (string, protocol.CoworkerDetail) {
	detail, err := m.loadMemberBlueprint(roomID, leadMember)
	if err != nil {
		return PermissionReadOnly, protocol.CoworkerDetail{}
	}
	perm, err := NormalizeCLIPermission(detail.Summary.Permissions.CLIPermission)
	if err != nil {
		return PermissionReadOnly, detail
	}
	if perm == PermissionFullAccess && m.guard != nil && !m.guard.AllowFullAccess(detail.Summary.Runtime.CLI) {
		perm = PermissionDefault
	}
	return perm, detail
}

// validateCLIPermissionAgainstCeiling enforces that requested permission never exceeds
// leadCeiling and never bypasses local allow_full_access policy for targetCLI.
func (m *Manager) validateCLIPermissionAgainstCeiling(perm, targetCLI, leadCeiling string) error {
	norm, err := NormalizeCLIPermission(perm)
	if err != nil {
		return err
	}
	if permissionRank(norm) > permissionRank(leadCeiling) {
		return fmt.Errorf("%w: cli_permission %q exceeds Room Lead ceiling %q", ErrForbidden, norm, leadCeiling)
	}
	if norm == PermissionFullAccess && m.guard != nil && !m.guard.AllowFullAccess(targetCLI) {
		return fmt.Errorf("%w: full-access permission mode is disabled by local policy for CLI %q", ErrForbidden, targetCLI)
	}
	return nil
}

// validateAndCapWorkspaceAccess validates requested workspace_access against room mounts
// and strictly enforces that no mount exceeds min(ws.Access, effectiveMemberMountAccess(ws, leadMember)).
// When existing != nil (member update), omitted mounts preserve existing access (capped at leadCeiling).
// When existing == nil (spawn/invite), omitted mounts inherit leadCeiling explicitly so a ro-restricted
// Lead can never escalate a spawned/invited member to rw by omitting workspace_access.
func validateAndCapWorkspaceAccess(
	room protocol.WorkroomSummary,
	leadMember protocol.WorkroomMember,
	requested map[string]string,
	existing *protocol.WorkroomMember,
) (map[string]string, error) {
	wsByID := make(map[string]protocol.WorkroomWorkspaceMount, len(room.Workspaces))
	for _, ws := range room.Workspaces {
		wsByID[ws.ID] = ws
	}
	normReq := make(map[string]string, len(requested))
	for rawID, rawAcc := range requested {
		id := strings.TrimSpace(rawID)
		acc := strings.ToLower(strings.TrimSpace(rawAcc))
		if err := ValidateMountID(id); err != nil {
			return nil, err
		}
		if err := ValidateWorkspaceAccess(acc); err != nil {
			return nil, err
		}
		ws, ok := wsByID[id]
		if !ok {
			return nil, fmt.Errorf("%w: unknown workspace mount %q", ErrInvalidInput, id)
		}
		leadEff := effectiveMemberMountAccess(ws, leadMember)
		if acc == WorkspaceAccessRW && leadEff != WorkspaceAccessRW {
			return nil, fmt.Errorf("%w: workspace %q access %q exceeds Room Lead ceiling %q", ErrForbidden, id, acc, leadEff)
		}
		normReq[id] = acc
	}
	if len(room.Workspaces) == 0 {
		return map[string]string{}, nil
	}
	out := make(map[string]string, len(room.Workspaces))
	for _, ws := range room.Workspaces {
		leadEff := effectiveMemberMountAccess(ws, leadMember)
		if reqAcc, ok := normReq[ws.ID]; ok {
			out[ws.ID] = reqAcc
			continue
		}
		if existing != nil {
			cur := effectiveMemberMountAccess(ws, *existing)
			if cur == WorkspaceAccessRW && leadEff != WorkspaceAccessRW {
				cur = WorkspaceAccessRO
			}
			out[ws.ID] = cur
			continue
		}
		out[ws.ID] = leadEff
	}
	return out, nil
}

func (m *Manager) maxSpawnsPerTurnLimit() int {
	if m.maxSpawnsPerTurn > 0 {
		return m.maxSpawnsPerTurn
	}
	return DefaultMaxSpawnsPerTurn
}

func (m *Manager) maxSpawnsPerHourLimit() int {
	if m.maxSpawnsPerHour > 0 {
		return m.maxSpawnsPerHour
	}
	return DefaultMaxSpawnsPerHour
}

// reserveSpawnQuota checks and reserves a Lead spawn slot under m.mu.
// The returned refund function MUST be called if the spawn fails before committing.
func (m *Manager) reserveSpawnQuota(roomID, leadID string) (func(), error) {
	mk := memberKey{roomID: roomID, coworkerID: leadID}
	now := m.nowTime()
	cutoff := now.Add(-time.Hour)
	maxTurn := m.maxSpawnsPerTurnLimit()
	maxHour := m.maxSpawnsPerHourLimit()

	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.ensureMemberStateLocked(mk)

	if st.spawnsTurnGen != st.turnGen {
		st.spawnsTurnGen = st.turnGen
		st.spawnsInTurn = 0
	}
	if st.spawnsInTurn >= maxTurn {
		return nil, fmt.Errorf("%w: spawn quota exceeded for current Lead turn (max %d per turn)", ErrConflict, maxTurn)
	}

	roomTimes := m.roomSpawnTimes[roomID]
	pruned := roomTimes[:0]
	for _, ts := range roomTimes {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}
	m.roomSpawnTimes[roomID] = pruned
	if len(pruned) >= maxHour {
		return nil, fmt.Errorf("%w: room hourly spawn quota exceeded (max %d per hour)", ErrConflict, maxHour)
	}

	st.spawnsInTurn++
	m.roomSpawnTimes[roomID] = append(m.roomSpawnTimes[roomID], now)
	recordedTurnGen := st.turnGen
	refunded := false

	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if refunded {
			return
		}
		refunded = true
		if cur, ok := m.members[mk]; ok && cur.spawnsTurnGen == recordedTurnGen && cur.spawnsInTurn > 0 {
			cur.spawnsInTurn--
		}
		times := m.roomSpawnTimes[roomID]
		for i := len(times) - 1; i >= 0; i-- {
			if times[i].Equal(now) {
				m.roomSpawnTimes[roomID] = append(times[:i], times[i+1:]...)
				break
			}
		}
	}, nil
}

// buildLeadStaffingPreambleSection renders Lead-only runtime control, autonomous staffing CLI
// instructions (when allowLeadStaffing is true), and the Lead Main-Thread Idle Rule.
func buildLeadStaffingPreambleSection(allowLeadStaffing bool) string {
	var b strings.Builder
	b.WriteString("\n### Lead Main-Thread Idle Rule & Runtime Control (★ Lead Only)\n")
	b.WriteString("- **Lead Main-Thread Idle Iron Law**: Keep your main thread light and responsive for planning, review, and Owner alignment. Offload heavy coding, long investigations, and parallel tracks to teammates or on-demand spawned specialists. After dispatching tasks or spawning teammates, **end your turn immediately** — NEVER block, poll, or wait for subordinates to finish.\n")
	b.WriteString("- `<cw> status [--json]` — inspect live member statuses, running durations, unread counts, active turns, and context health.\n")
	if allowLeadStaffing {
		b.WriteString("- `<cw> runtime list [--json]` — inspect machine-allowed CLIs, models, efforts, permission ceiling, and concurrency limits.\n")
		b.WriteString("- `<cw> talent list|show|update|delete` — browse global/room coworkers & templates, or maintain Lead-created blueprints.\n")
		b.WriteString("- `<cw> member spawn <id> [--template <tpl>|--clone <id>] [--global] [--cli <cli>] [--model <m>] [--effort <e>] [--perm <p>] [--role member|sub_lead|assistant] [--reports-to @<id>] [--mandate \"...\"] [--access <ws>=ro|rw] [--task \"...\"]` — create and add a specialist (ephemeral room-scoped by default) and optionally dispatch its first task asynchronously.\n")
		b.WriteString("- `<cw> member invite <id> [--role ...] [--reports-to @<id>] [--mandate \"...\"] [--access <ws>=ro|rw] [--task \"...\"]` — invite an existing trusted coworker into this workroom.\n")
		b.WriteString("- `<cw> member update <id> [--role ...] [--reports-to @<id>] [--mandate \"...\"] [--access <ws>=ro|rw]` — update a member's role, reporting line, mandate, or workspace access.\n")
		b.WriteString("- `<cw> member remove <id> [--destroy]` — remove a member from the room (`--destroy` deletes ephemeral or unused Lead-created blueprints; Owner-created global coworkers are protected).\n")
		b.WriteString("- `<cw> member abort <id>` — cancel a stuck or runaway member turn.\n")
		b.WriteString("- `<cw> member refresh <id> [--mode graceful|hard] [--note \"...\"]` — rotate a member's context window.\n")
	}
	return b.String()
}
