package coworker

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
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
// machine control mode (!readOnly), strictly active room status, and room.AllowLeadStaffing.
func (m *Manager) requireLeadStaffingWrite(roomID, coworkerID, auditAction string) (protocol.WorkroomSummary, protocol.WorkroomMember, error) {
	room, leadMem, err := m.requireRoomLead(roomID, coworkerID)
	if err != nil {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=not_lead", roomID, coworkerID))
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, err
	}
	if err := m.verifyLeadStaffingWriteState(room, coworkerID, auditAction); err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, err
	}
	return room, leadMem, nil
}

func (m *Manager) verifyLeadStaffingWriteState(room protocol.WorkroomSummary, coworkerID, auditAction string) error {
	if m.isReadOnly() {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=readonly_mode", room.ID, coworkerID))
		return fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if room.Status != WorkroomStatusActive {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=room_not_active status=%s", room.ID, coworkerID, room.Status))
		return fmt.Errorf("%w: workroom %q is %s; staffing writes require an active workroom", ErrConflict, room.ID, room.Status)
	}
	if !room.AllowLeadStaffing {
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=lead_staffing_disabled", room.ID, coworkerID))
		return fmt.Errorf("%w: autonomous lead staffing is disabled for workroom %q", ErrForbidden, room.ID)
	}
	return nil
}

// lockAndVerifyLeadStaffingRoom acquires m.groupSyncMu, reloads freshRoom from SQLite,
// and re-verifies all Lead RBAC + active/allow_lead_staffing/control-mode gates under the
// lock to eliminate TOCTOU windows. On success, caller holds m.groupSyncMu and MUST unlock it.
func (m *Manager) lockAndVerifyLeadStaffingRoom(roomID, leadID, auditAction string) (protocol.WorkroomSummary, protocol.WorkroomMember, error) {
	m.groupSyncMu.Lock()
	freshRoom, freshLeadMem, err := m.requireRoomLead(roomID, leadID)
	if err != nil {
		m.groupSyncMu.Unlock()
		m.recordStaffingAudit(auditAction, "rejected", fmt.Sprintf("room_id=%s actor=%s reason=not_lead", roomID, leadID))
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, err
	}
	if err := m.verifyLeadStaffingWriteState(freshRoom, leadID, auditAction); err != nil {
		m.groupSyncMu.Unlock()
		return protocol.WorkroomSummary{}, protocol.WorkroomMember{}, err
	}
	return freshRoom, freshLeadMem, nil
}

func (m *Manager) clearRoomSpawnTimes(roomID string) {
	m.mu.Lock()
	delete(m.roomSpawnTimes, roomID)
	m.mu.Unlock()
}

func isMemberAllMountsRO(room protocol.WorkroomSummary, member protocol.WorkroomMember) bool {
	if len(room.Workspaces) == 0 {
		return false
	}
	for _, ws := range room.Workspaces {
		if effectiveMemberMountAccess(ws, member) == WorkspaceAccessRW {
			return false
		}
	}
	return true
}

func areAccessMapMountsRO(room protocol.WorkroomSummary, access map[string]string) bool {
	if len(room.Workspaces) == 0 {
		return false
	}
	for _, ws := range room.Workspaces {
		if ws.Access == WorkspaceAccessRW && access[ws.ID] == WorkspaceAccessRW {
			return false
		}
	}
	return true
}

// effectiveLeadPermissionCeiling returns the Lead's real effective CLI permission ceiling
// after applying both workspace read-only downgrade and guard.AllowFullAccess(leadCLI).
// Fails closed to PermissionReadOnly on blueprint load failure.
func (m *Manager) effectiveLeadPermissionCeiling(room protocol.WorkroomSummary, leadMember protocol.WorkroomMember) (string, protocol.CoworkerDetail) {
	detail, err := m.loadMemberBlueprint(room.ID, leadMember)
	if err != nil {
		return PermissionReadOnly, protocol.CoworkerDetail{}
	}
	if isMemberAllMountsRO(room, leadMember) {
		return PermissionReadOnly, detail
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

// validateStaffingRuntimeAndPerm validates the full merged (cli, model, effort, agentMode, perm)
// tuple against guard allowlists, Lead permission ceiling, target CLI AllowFullAccess,
// and the read-only + privileged agent_mode mutual exclusion invariant.
func (m *Manager) validateStaffingRuntimeAndPerm(cli, model, effort, agentMode, perm string, allMountsRO bool, leadCeiling string) error {
	if err := m.validateRuntimeSpec(cli, model, effort, agentMode); err != nil {
		return err
	}
	norm, err := NormalizeCLIPermission(perm)
	if err != nil {
		return err
	}
	if permissionRank(norm) > permissionRank(leadCeiling) {
		return fmt.Errorf("%w: cli_permission %q exceeds Room Lead ceiling %q", ErrForbidden, norm, leadCeiling)
	}
	if norm == PermissionFullAccess && m.guard != nil && !m.guard.AllowFullAccess(cli) {
		return fmt.Errorf("%w: full-access permission mode is disabled by local policy for CLI %q", ErrForbidden, cli)
	}
	if (norm == PermissionReadOnly || allMountsRO) && clidesc.IsPrivilegedAgentMode(cli, agentMode) {
		return fmt.Errorf("%w: privileged agent_mode %q is not allowed with read-only permissions", ErrForbidden, agentMode)
	}
	return nil
}

// validateStaffingTextSecrets scans Lead-authored free-text fields (soul_md, description,
// room_mandate) against deterministic secret patterns and active room/member tokens.
func (m *Manager) validateStaffingTextSecrets(roomID, actorID, fieldName, content string) error {
	if strings.TrimSpace(content) == "" {
		return nil
	}
	roomToken, _ := m.store.GetWorkroomToken(roomID)
	derivedToken := ""
	if strings.TrimSpace(roomToken) != "" {
		derivedToken = DeriveMemberToken(roomToken, actorID)
	}
	if rule, blocked := ScanMemorySecrets(content, roomToken, derivedToken); blocked {
		return fmt.Errorf("%w: %s rejected by secret guard (rule: %s)", ErrInvalidInput, fieldName, rule)
	}
	return nil
}

// validateAndCapWorkspaceAccess validates requested workspace_access against room mounts
// and strictly materializes every room mount, enforcing <= min(ws.Access, leadEff).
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

func (m *Manager) maxLeadGlobalCoworkersLimit() int {
	if m.maxLeadGlobalCoworkers > 0 {
		return m.maxLeadGlobalCoworkers
	}
	return DefaultMaxLeadGlobalCoworkers
}

// checkLeadGlobalCapacityLocked enforces the machine-wide cap on Lead-created global
// coworkers (default 64). Caller MUST hold m.groupSyncMu.
func (m *Manager) checkLeadGlobalCapacityLocked() error {
	globalItems, err := m.roster.ListScope("")
	if err != nil {
		return err
	}
	leadGlobalCount := 0
	for _, c := range globalItems {
		if isLeadCreatedBy(c.CreatedBy) {
			leadGlobalCount++
		}
	}
	limit := m.maxLeadGlobalCoworkersLimit()
	if leadGlobalCount >= limit {
		return fmt.Errorf("%w: machine limit for Lead-created global coworkers reached (%d)", ErrRateLimited, limit)
	}
	return nil
}

// checkGlobalCoworkerUnreferencedLocked verifies that a non-ephemeral global coworker
// is not referenced by any non-archived workroom (other than excludeRoomID) AND not
// referenced by any Work Group. Caller MUST hold m.groupSyncMu.
func (m *Manager) checkGlobalCoworkerUnreferencedLocked(scopeRoot, id, excludeRoomID string) error {
	activeRooms, err := m.store.ListNonArchivedRoomsForMember(scopeRoot, id)
	if err != nil {
		return err
	}
	var blockingRooms []string
	for _, rid := range activeRooms {
		if excludeRoomID != "" && rid == excludeRoomID {
			continue
		}
		blockingRooms = append(blockingRooms, rid)
	}
	if len(blockingRooms) > 0 {
		return fmt.Errorf("%w: global coworker %q is referenced by non-archived workroom(s): %s", ErrConflict, id, strings.Join(blockingRooms, ", "))
	}
	groups, err := m.store.ListGroupsForCoworker(scopeRoot, id)
	if err != nil {
		return err
	}
	if len(groups) > 0 {
		return fmt.Errorf("%w: global coworker %q is referenced by Work Group(s): %s", ErrConflict, id, strings.Join(groups, ", "))
	}
	return nil
}

// resetMemberSessionOnPolicyChange tears down and archives a member's active or cold-starting
// CLI session when permissions/mounts change or runtime.cli changes so no long-lived or
// in-flight CreateSession process ever retains stale writableRoots or elevated capabilities.
// Returns true if an active or in-flight session/runtime was reset.
// Caller MUST NOT hold m.groupSyncMu.
func (m *Manager) resetMemberSessionOnPolicyChange(ctx context.Context, roomID string, member protocol.WorkroomMember, reason string) bool {
	hasSession := strings.TrimSpace(member.SessionID) != ""
	isActiveRuntime := m.isMemberInFlight(roomID, member.CoworkerID) ||
		member.Status == MemberStatusRunning ||
		member.Status == MemberStatusWaitingInput
	if !hasSession && !isActiveRuntime {
		return false
	}
	m.cancelAutoRotateForMember(roomID, member.CoworkerID)
	m.teardownMemberRuntime(ctx, roomID, member)
	_ = m.store.ArchiveActiveMemberSession(roomID, member.CoworkerID, reason)

	// Re-check DB in case an in-flight CreateSession committed a SessionID just before teardown.
	if postMem, err := m.store.GetWorkroomMember(roomID, member.CoworkerID); err == nil && strings.TrimSpace(postMem.SessionID) != "" {
		m.teardownMemberRuntime(ctx, roomID, postMem)
		_ = m.store.ArchiveActiveMemberSession(roomID, member.CoworkerID, reason)
	}
	return true
}

// reserveSpawnQuota checks and reserves a Lead spawn slot under m.mu.
// Hourly buckets are keyed by roomID (never refunded by remove --destroy); the returned
// refund function MUST be called only if spawn itself fails before committing.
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
		return nil, fmt.Errorf("%w: spawn quota exceeded for current Lead turn (max %d per turn)", ErrRateLimited, maxTurn)
	}

	roomTimes := m.roomSpawnTimes[roomID]
	pruned := roomTimes[:0]
	for _, ts := range roomTimes {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}
	if len(pruned) == 0 {
		delete(m.roomSpawnTimes, roomID)
	} else {
		m.roomSpawnTimes[roomID] = pruned
	}
	if len(pruned) >= maxHour {
		return nil, fmt.Errorf("%w: room hourly spawn quota exceeded (max %d per hour)", ErrRateLimited, maxHour)
	}

	st.spawnsInTurn++
	m.roomSpawnTimes[roomID] = append(pruned, now)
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
				times = append(times[:i], times[i+1:]...)
				break
			}
		}
		if len(times) == 0 {
			delete(m.roomSpawnTimes, roomID)
		} else {
			m.roomSpawnTimes[roomID] = times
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
		b.WriteString("- `<cw> talent list|show|update|delete [--scope global|room]` — browse global/room coworkers & templates, or maintain Lead-created blueprints.\n")
		b.WriteString("- `<cw> member spawn <id> [--template <tpl>|--clone-from <id>] [--global] [--cli <cli>] [--model <m>] [--effort <e>] [--permission <p>] [--role member|sub_lead|assistant] [--reports-to @<id>] [--mandate \"...\"] [--access <ws>=ro|rw] [--task \"...\"]` — create and add a specialist (ephemeral room-scoped by default) and optionally dispatch its first task asynchronously.\n")
		b.WriteString("- `<cw> member invite <id> [--role ...] [--reports-to @<id>] [--mandate \"...\"] [--access <ws>=ro|rw] [--task \"...\"]` — invite an existing trusted coworker into this workroom.\n")
		b.WriteString("- `<cw> member update <id> [--role ...] [--reports-to @<id>] [--mandate \"...\"] [--access <ws>=ro|rw]` — update a member's role, reporting line, mandate, or workspace access.\n")
		b.WriteString("- `<cw> member remove <id> [--destroy]` — remove a member from the room (`--destroy` deletes ephemeral or unused Lead-created blueprints; Owner-created global coworkers are protected).\n")
		b.WriteString("- `<cw> member abort <id>` — cancel a stuck or runaway member turn.\n")
		b.WriteString("- `<cw> member refresh <id> [--mode graceful|hard] [--note \"...\"]` — rotate a member's context window.\n")
	}
	return b.String()
}
