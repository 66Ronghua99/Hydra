package coworker

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Workroom Member & Session CRUD ---

// AddWorkroomMember adds a Coworker to an existing Workroom.
// When member.LastReadMsgID <= 0, it atomically initializes last_read_msg_id to
// the room's current latest message ID within the same SQLite transaction so
// newly invited or re-invited members never inherit historical unread backlogs.
func (s *Store) AddWorkroomMember(member protocol.WorkroomMember) (protocol.WorkroomMember, error) {
	if err := ValidateRoomID(member.RoomID); err != nil {
		return protocol.WorkroomMember{}, err
	}
	now := time.Now().Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return protocol.WorkroomMember{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var memberCount int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM workroom_members WHERE room_id = ?`, member.RoomID).Scan(&memberCount); err != nil {
		return protocol.WorkroomMember{}, fmt.Errorf("count workroom members: %w", err)
	}
	if memberCount >= MaxMembersPerWorkroom {
		return protocol.WorkroomMember{}, fmt.Errorf("%w: workroom %q has reached the maximum member limit (%d)", ErrInvalidInput, member.RoomID, MaxMembersPerWorkroom)
	}

	if member.LastReadMsgID <= 0 {
		var latestMsgID int64
		if err := tx.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM workroom_messages WHERE room_id = ?`, member.RoomID).Scan(&latestMsgID); err != nil {
			return protocol.WorkroomMember{}, fmt.Errorf("query latest workroom message id: %w", err)
		}
		member.LastReadMsgID = latestMsgID
	}

	if err := insertMemberTx(tx, member.RoomID, member, now); err != nil {
		return protocol.WorkroomMember{}, err
	}
	if _, err := tx.Exec(`UPDATE workrooms SET updated_at = ? WHERE id = ?`, now, member.RoomID); err != nil {
		return protocol.WorkroomMember{}, fmt.Errorf("touch workroom: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return protocol.WorkroomMember{}, err
	}
	return s.GetWorkroomMember(member.RoomID, member.CoworkerID)
}

func insertMemberTx(tx *sql.Tx, roomID string, m protocol.WorkroomMember, now int64) error {
	if err := ValidateCoworkerID(m.CoworkerID); err != nil {
		return err
	}
	displayName := strings.TrimSpace(m.DisplayName)
	if displayName == "" {
		displayName = m.CoworkerID
	}
	status := strings.TrimSpace(m.Status)
	if status == "" {
		status = MemberStatusIdle
	}
	if err := ValidateMemberStatus(status); err != nil {
		return err
	}
	accessMap := m.WorkspaceAccess
	if accessMap == nil {
		accessMap = map[string]string{}
	}
	for mountID, access := range accessMap {
		if err := ValidateMountID(mountID); err != nil {
			return err
		}
		if err := ValidateWorkspaceAccess(access); err != nil {
			return err
		}
	}
	accessJSON, err := json.Marshal(accessMap)
	if err != nil {
		return fmt.Errorf("marshal workspace_access: %w", err)
	}
	roleTag, err := NormalizeRoleTag(m.RoleTag)
	if err != nil {
		return err
	}
	reportsTo := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(m.ReportsTo), "@"))
	if reportsTo != "" {
		if err := ValidateCoworkerID(reportsTo); err != nil {
			return fmt.Errorf("%w: invalid reports_to %q", ErrInvalidInput, m.ReportsTo)
		}
		if reportsTo == m.CoworkerID {
			return fmt.Errorf("%w: member %q cannot report to self", ErrInvalidInput, m.CoworkerID)
		}
	}
	mandate, err := ValidateRoomMandate(m.RoomMandate)
	if err != nil {
		return err
	}
	joinedAt := m.JoinedAt
	if joinedAt == 0 {
		joinedAt = now
	}
	ephemeralVal := 0
	if m.Ephemeral {
		ephemeralVal = 1
	}
	_, err = tx.Exec(
		`INSERT INTO workroom_members (
			room_id, coworker_id, scope_root, ephemeral, created_by, display_name, title, avatar, color,
			role_tag, reports_to, room_mandate,
			workspace_access_json, session_agent_type, session_id, status,
			last_error, consecutive_failures, last_read_msg_id, seen_roster_rev, pending_refresh_summary,
			joined_at, last_active_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		roomID, m.CoworkerID, m.ScopeRoot, ephemeralVal, strings.TrimSpace(m.CreatedBy), displayName, m.Title, m.Avatar, m.Color,
		roleTag, reportsTo, mandate,
		string(accessJSON), m.SessionAgentType, m.SessionID, status,
		m.LastError, m.ConsecutiveFailures, m.LastReadMsgID, m.SeenRosterRev, m.PendingRefreshSummary,
		joinedAt, m.LastActiveAt,
	)
	if err != nil {
		if isUniqueConstraintError(err) {
			return fmt.Errorf("%w: member %q already in workroom %q", ErrConflict, m.CoworkerID, roomID)
		}
		if isForeignKeyError(err) {
			return fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
		}
		return fmt.Errorf("insert workroom member: %w", err)
	}
	return nil
}

// GetWorkroomMember fetches a single WorkroomMember along with its session history.
func (s *Store) GetWorkroomMember(roomID, coworkerID string) (protocol.WorkroomMember, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomMember{}, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return protocol.WorkroomMember{}, err
	}
	row := s.db.QueryRow(
		`SELECT room_id, coworker_id, scope_root, ephemeral, created_by, display_name, title, avatar, color,
		        role_tag, reports_to, room_mandate,
		        workspace_access_json, session_agent_type, session_id, status,
		        last_error, consecutive_failures, last_read_msg_id, seen_roster_rev, pending_refresh_summary,
		        joined_at, last_active_at
		 FROM workroom_members WHERE room_id = ? AND coworker_id = ?`,
		roomID, coworkerID,
	)
	m, err := scanWorkroomMember(row)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.WorkroomMember{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}
	if err != nil {
		return protocol.WorkroomMember{}, fmt.Errorf("get workroom member: %w", err)
	}
	sessions, err := s.ListMemberSessions(roomID, coworkerID)
	if err != nil {
		return protocol.WorkroomMember{}, err
	}
	m.Sessions = sessions
	s.populateMemberContextHealth(&m)
	return m, nil
}

// UpdateWorkroomMember applies non-nil patch fields to a WorkroomMember.
func (s *Store) UpdateWorkroomMember(roomID, coworkerID string, patch MemberPatch) (protocol.WorkroomMember, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomMember{}, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return protocol.WorkroomMember{}, err
	}

	setClauses := make([]string, 0, 12)
	args := make([]any, 0, 14)

	if patch.DisplayName != nil {
		setClauses = append(setClauses, "display_name = ?")
		args = append(args, strings.TrimSpace(*patch.DisplayName))
	}
	if patch.Title != nil {
		setClauses = append(setClauses, "title = ?")
		args = append(args, strings.TrimSpace(*patch.Title))
	}
	if patch.Avatar != nil {
		setClauses = append(setClauses, "avatar = ?")
		args = append(args, strings.TrimSpace(*patch.Avatar))
	}
	if patch.Color != nil {
		setClauses = append(setClauses, "color = ?")
		args = append(args, strings.TrimSpace(*patch.Color))
	}
	if patch.RoleTag != nil {
		rt, err := NormalizeRoleTag(*patch.RoleTag)
		if err != nil {
			return protocol.WorkroomMember{}, err
		}
		setClauses = append(setClauses, "role_tag = ?")
		args = append(args, rt)
	}
	if patch.ReportsTo != nil {
		rep := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(*patch.ReportsTo), "@"))
		if rep != "" {
			if err := ValidateCoworkerID(rep); err != nil {
				return protocol.WorkroomMember{}, err
			}
			if rep == coworkerID {
				return protocol.WorkroomMember{}, fmt.Errorf("%w: member %q cannot report to self", ErrInvalidInput, coworkerID)
			}
		}
		setClauses = append(setClauses, "reports_to = ?")
		args = append(args, rep)
	}
	if patch.RoomMandate != nil {
		mandate, err := ValidateRoomMandate(*patch.RoomMandate)
		if err != nil {
			return protocol.WorkroomMember{}, err
		}
		setClauses = append(setClauses, "room_mandate = ?")
		args = append(args, mandate)
	}
	if patch.WorkspaceAccess != nil {
		for mountID, access := range *patch.WorkspaceAccess {
			if err := ValidateMountID(mountID); err != nil {
				return protocol.WorkroomMember{}, err
			}
			if err := ValidateWorkspaceAccess(access); err != nil {
				return protocol.WorkroomMember{}, err
			}
		}
		b, err := json.Marshal(*patch.WorkspaceAccess)
		if err != nil {
			return protocol.WorkroomMember{}, fmt.Errorf("marshal workspace_access: %w", err)
		}
		setClauses = append(setClauses, "workspace_access_json = ?")
		args = append(args, string(b))
	}
	if patch.SessionAgentType != nil {
		setClauses = append(setClauses, "session_agent_type = ?")
		args = append(args, strings.TrimSpace(*patch.SessionAgentType))
	}
	if patch.SessionID != nil {
		setClauses = append(setClauses, "session_id = ?")
		args = append(args, strings.TrimSpace(*patch.SessionID))
	}
	if patch.Status != nil {
		if err := ValidateMemberStatus(*patch.Status); err != nil {
			return protocol.WorkroomMember{}, err
		}
		setClauses = append(setClauses, "status = ?")
		args = append(args, *patch.Status)
	}
	if patch.LastError != nil {
		setClauses = append(setClauses, "last_error = ?")
		args = append(args, *patch.LastError)
	}
	if patch.ConsecutiveFailures != nil {
		setClauses = append(setClauses, "consecutive_failures = ?")
		args = append(args, *patch.ConsecutiveFailures)
	}
	if patch.PendingRefreshSummary != nil {
		setClauses = append(setClauses, "pending_refresh_summary = ?")
		args = append(args, *patch.PendingRefreshSummary)
	}
	if patch.LastActiveAt != nil {
		setClauses = append(setClauses, "last_active_at = ?")
		args = append(args, *patch.LastActiveAt)
	}

	if len(setClauses) == 0 {
		return s.GetWorkroomMember(roomID, coworkerID)
	}

	args = append(args, roomID, coworkerID)
	res, err := s.db.Exec(
		`UPDATE workroom_members SET `+strings.Join(setClauses, ", ")+` WHERE room_id = ? AND coworker_id = ?`,
		args...,
	)
	if err != nil {
		return protocol.WorkroomMember{}, fmt.Errorf("update workroom member: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return protocol.WorkroomMember{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}
	return s.GetWorkroomMember(roomID, coworkerID)
}

// RemoveWorkroomMember removes a Coworker from a Workroom, atomically re-attaching
// any subordinates to the removed member's manager (or top Lead) in the same transaction.
func (s *Store) RemoveWorkroomMember(roomID, coworkerID string) error {
	_, err := s.RemoveWorkroomMemberWithReattach(roomID, coworkerID)
	return err
}

// RemoveWorkroomMemberWithReattach removes coworkerID from roomID and atomically re-attaches
// all subordinates in the same transaction, returning IDs of re-attached members.
func (s *Store) RemoveWorkroomMemberWithReattach(roomID, coworkerID string) ([]string, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var topLead string
	if err := tx.QueryRow(`SELECT lead_coworker_id FROM workrooms WHERE id = ?`, roomID).Scan(&topLead); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
		}
		return nil, fmt.Errorf("load workroom lead before member removal: %w", err)
	}

	rows, err := tx.Query(`SELECT coworker_id, role_tag, reports_to, room_mandate FROM workroom_members WHERE room_id = ?`, roomID)
	if err != nil {
		return nil, fmt.Errorf("load members for reattach: %w", err)
	}
	nodes := make([]OrgNode, 0)
	for rows.Next() {
		var n OrgNode
		if err := rows.Scan(&n.ID, &n.RoleTag, &n.ReportsTo, &n.Mandate); err != nil {
			_ = rows.Close()
			return nil, err
		}
		nodes = append(nodes, n)
	}
	_ = rows.Close()

	res, err := tx.Exec(`DELETE FROM workroom_members WHERE room_id = ? AND coworker_id = ?`, roomID, coworkerID)
	if err != nil {
		return nil, fmt.Errorf("delete workroom member: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}

	remaining, reattached := ReattachOnMemberRemoval(nodes, coworkerID, topLead)
	for _, rem := range remaining {
		if _, err := tx.Exec(
			`UPDATE workroom_members SET role_tag = ?, reports_to = ? WHERE room_id = ? AND coworker_id = ?`,
			rem.RoleTag, rem.ReportsTo, roomID, rem.ID,
		); err != nil {
			return nil, fmt.Errorf("reattach subordinate %q: %w", rem.ID, err)
		}
	}

	if _, err := tx.Exec(
		`UPDATE workrooms SET lead_coworker_id = CASE WHEN lead_coworker_id = ? THEN '' ELSE lead_coworker_id END, updated_at = ? WHERE id = ?`,
		coworkerID, now, roomID,
	); err != nil {
		return nil, fmt.Errorf("update workroom after member removal: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return reattached, nil
}

// ApplyWorkroomOrgTx atomically updates lead_coworker_id, charter, and member org fields
// in a single SQLite transaction. Callers must validate nodes via ValidateOrgTree first.
func (s *Store) ApplyWorkroomOrgTx(roomID, leadCoworkerID, charter string, nodes []OrgNode) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	now := time.Now().Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`UPDATE workrooms SET lead_coworker_id = ?, charter = ?, updated_at = ? WHERE id = ?`,
		strings.TrimSpace(leadCoworkerID), charter, now, roomID,
	)
	if err != nil {
		return fmt.Errorf("update workroom org header: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	for _, node := range nodes {
		if _, err := tx.Exec(
			`UPDATE workroom_members SET role_tag = ?, reports_to = ?, room_mandate = ? WHERE room_id = ? AND coworker_id = ?`,
			node.RoleTag, node.ReportsTo, node.Mandate, roomID, node.ID,
		); err != nil {
			return fmt.Errorf("update member org %q: %w", node.ID, err)
		}
	}
	return tx.Commit()
}

// RecordMemberSession atomically closes any previously open session for the member,
// inserts a new session record, and updates the member's active session_agent_type & session_id.
func (s *Store) RecordMemberSession(roomID, coworkerID, agentType, sessionID, handoffSummary string) (protocol.WorkroomMemberSession, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomMemberSession{}, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return protocol.WorkroomMemberSession{}, err
	}
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return protocol.WorkroomMemberSession{}, fmt.Errorf("%w: session_agent_type and session_id are required", ErrInvalidInput)
	}

	recID, err := randomHex(8)
	if err != nil {
		return protocol.WorkroomMemberSession{}, fmt.Errorf("generate session record id: %w", err)
	}
	recID = "ms-" + recID
	now := time.Now().Unix()

	tx, err := s.db.Begin()
	if err != nil {
		return protocol.WorkroomMemberSession{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`UPDATE workroom_members
		 SET session_agent_type = ?, session_id = ?, last_active_at = ?
		 WHERE room_id = ? AND coworker_id = ?`,
		agentType, sessionID, now, roomID, coworkerID,
	)
	if err != nil {
		return protocol.WorkroomMemberSession{}, fmt.Errorf("update member active session: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return protocol.WorkroomMemberSession{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}

	if _, err := tx.Exec(
		`UPDATE workroom_member_sessions
		 SET ended_at = ?
		 WHERE room_id = ? AND coworker_id = ? AND ended_at = 0`,
		now, roomID, coworkerID,
	); err != nil {
		return protocol.WorkroomMemberSession{}, fmt.Errorf("close previous member sessions: %w", err)
	}

	if _, err := tx.Exec(
		`INSERT INTO workroom_member_sessions (
			id, room_id, coworker_id, session_agent_type, session_id, handoff_summary, started_at, ended_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
		recID, roomID, coworkerID, agentType, sessionID, handoffSummary, now,
	); err != nil {
		return protocol.WorkroomMemberSession{}, fmt.Errorf("insert member session: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return protocol.WorkroomMemberSession{}, err
	}

	return protocol.WorkroomMemberSession{
		ID:               recID,
		SessionAgentType: agentType,
		SessionID:        sessionID,
		HandoffSummary:   handoffSummary,
		StartedAt:        now,
	}, nil
}

// ListMemberSessions returns all recorded sessions for a Workroom member ordered by started_at ASC.
func (s *Store) ListMemberSessions(roomID, coworkerID string) ([]protocol.WorkroomMemberSession, error) {
	rows, err := s.db.Query(
		`SELECT id, session_agent_type, session_id, handoff_summary, started_at, ended_at
		 FROM workroom_member_sessions
		 WHERE room_id = ? AND coworker_id = ?
		 ORDER BY started_at ASC, rowid ASC`,
		roomID, coworkerID,
	)
	if err != nil {
		return nil, fmt.Errorf("list member sessions: %w", err)
	}
	defer rows.Close()

	out := make([]protocol.WorkroomMemberSession, 0)
	for rows.Next() {
		var sess protocol.WorkroomMemberSession
		if err := rows.Scan(&sess.ID, &sess.SessionAgentType, &sess.SessionID, &sess.HandoffSummary, &sess.StartedAt, &sess.EndedAt); err != nil {
			return nil, fmt.Errorf("scan member session: %w", err)
		}
		out = append(out, sess)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate member sessions: %w", err)
	}
	return out, nil
}

// ArchiveActiveMemberSession closes any open workroom_member_sessions row, clears the
// member's active session_id, bootstrap_sent, and pending refresh fields, while strictly
// preserving last_read_msg_id.
func (s *Store) ArchiveActiveMemberSession(roomID, coworkerID, handoffSummary string) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return err
	}
	now := time.Now().Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if handoffSummary != "" {
		if _, err := tx.Exec(
			`UPDATE workroom_member_sessions
			 SET ended_at = ?, handoff_summary = CASE WHEN handoff_summary = '' THEN ? ELSE handoff_summary END
			 WHERE room_id = ? AND coworker_id = ? AND ended_at = 0`,
			now, handoffSummary, roomID, coworkerID,
		); err != nil {
			return fmt.Errorf("archive open member sessions: %w", err)
		}
	} else {
		if _, err := tx.Exec(
			`UPDATE workroom_member_sessions
			 SET ended_at = ?
			 WHERE room_id = ? AND coworker_id = ? AND ended_at = 0`,
			now, roomID, coworkerID,
		); err != nil {
			return fmt.Errorf("archive open member sessions: %w", err)
		}
	}

	// Keep pending_refresh_summary intact until the fresh session is created &
	// bootstrapped so delayed wakeups and retries never lose the handoff summary.
	res, err := tx.Exec(
		`UPDATE workroom_members
		 SET session_id = '', bootstrap_sent = 0, pending_refresh_continue = ''
		 WHERE room_id = ? AND coworker_id = ?`,
		roomID, coworkerID,
	)
	if err != nil {
		return fmt.Errorf("clear member active session: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}
	return tx.Commit()
}

// RecordDraftSession records a draft session ID created during AI Coworker authoring.
func (s *Store) RecordDraftSession(agentType, sessionID string) error {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return nil
	}
	_, err := s.db.Exec(
		`INSERT OR IGNORE INTO coworker_draft_sessions (agent_type, session_id, created_at) VALUES (?, ?, ?)`,
		agentType, sessionID, time.Now().Unix(),
	)
	if err != nil {
		return fmt.Errorf("record coworker draft session: %w", err)
	}
	return nil
}

// RecordSetupSession records an ephemeral 1v1 setup session ID so IsCoworkerSession
// continues filtering it from the main watcher even across daemon restarts.
func (s *Store) RecordSetupSession(agentType, sessionID string) error {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return nil
	}
	_, err := s.db.Exec(
		`INSERT OR IGNORE INTO coworker_setup_sessions (agent_type, session_id, created_at) VALUES (?, ?, ?)`,
		agentType, sessionID, time.Now().Unix(),
	)
	if err != nil {
		return fmt.Errorf("record coworker setup session: %w", err)
	}
	return nil
}

// ListAllKnownSessions returns every (agentType, sessionID) pair recorded across
// coworker_draft_sessions, coworker_setup_sessions, workroom_members, and workroom_member_sessions
// so Manager can serve IsCoworkerSession from an O(1) in-memory index without per-scan SQLite queries.
func (s *Store) ListAllKnownSessions() ([][2]string, error) {
	rows, err := s.db.Query(`
		SELECT agent_type, session_id FROM coworker_draft_sessions WHERE agent_type != '' AND session_id != ''
		UNION
		SELECT agent_type, session_id FROM coworker_setup_sessions WHERE agent_type != '' AND session_id != ''
		UNION
		SELECT session_agent_type, session_id FROM workroom_members WHERE session_agent_type != '' AND session_id != ''
		UNION
		SELECT session_agent_type, session_id FROM workroom_member_sessions WHERE session_agent_type != '' AND session_id != ''`)
	if err != nil {
		return nil, fmt.Errorf("list known coworker sessions: %w", err)
	}
	defer rows.Close()
	var out [][2]string
	for rows.Next() {
		var agentType, sessionID string
		if err := rows.Scan(&agentType, &sessionID); err != nil {
			return nil, fmt.Errorf("scan known coworker session: %w", err)
		}
		agentType = strings.TrimSpace(agentType)
		sessionID = strings.TrimSpace(sessionID)
		if agentType != "" && sessionID != "" {
			out = append(out, [2]string{agentType, sessionID})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate known coworker sessions: %w", err)
	}
	return out, nil
}

// LookupMemberSessionRoom returns the roomID owning an active or historical
// Workroom member session (agentType, sessionID).
func (s *Store) LookupMemberSessionRoom(agentType, sessionID string) (string, bool, error) {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return "", false, nil
	}
	var roomID string
	err := s.db.QueryRow(`
		SELECT room_id FROM workroom_members WHERE session_agent_type = ? AND session_id = ?
		UNION ALL
		SELECT room_id FROM workroom_member_sessions WHERE session_agent_type = ? AND session_id = ?
		LIMIT 1`,
		agentType, sessionID,
		agentType, sessionID,
	).Scan(&roomID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("lookup member session room: %w", err)
	}
	return roomID, true, nil
}

// IsKnownSession reports whether (agentType, sessionID) belongs to any Coworker
// Workroom member (active or historical) or AI Coworker draft session.
func (s *Store) IsKnownSession(agentType, sessionID string) (bool, error) {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return false, nil
	}
	var found int
	err := s.db.QueryRow(`
		SELECT 1 FROM coworker_draft_sessions WHERE agent_type = ? AND session_id = ?
		UNION ALL
		SELECT 1 FROM coworker_setup_sessions WHERE agent_type = ? AND session_id = ?
		UNION ALL
		SELECT 1 FROM workroom_members WHERE session_agent_type = ? AND session_id = ?
		UNION ALL
		SELECT 1 FROM workroom_member_sessions WHERE session_agent_type = ? AND session_id = ?
		LIMIT 1`,
		agentType, sessionID,
		agentType, sessionID,
		agentType, sessionID,
		agentType, sessionID,
	).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("lookup coworker session: %w", err)
	}
	return found == 1, nil
}

// ListNonArchivedRoomsForMember returns all non-archived workroom IDs that currently
// include the non-ephemeral coworker identified by (scopeRoot, coworkerID).
func (s *Store) ListNonArchivedRoomsForMember(scopeRoot, coworkerID string) ([]string, error) {
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(
		`SELECT m.room_id
		 FROM workroom_members m
		 JOIN workrooms w ON w.id = m.room_id
		 WHERE m.coworker_id = ? AND m.scope_root = ? AND m.ephemeral = 0 AND w.status != ?
		 ORDER BY m.room_id ASC`,
		coworkerID, strings.TrimSpace(scopeRoot), WorkroomStatusArchived,
	)
	if err != nil {
		return nil, fmt.Errorf("list non-archived rooms for member: %w", err)
	}
	defer rows.Close()
	var roomIDs []string
	for rows.Next() {
		var rid string
		if err := rows.Scan(&rid); err != nil {
			return nil, fmt.Errorf("scan room id: %w", err)
		}
		roomIDs = append(roomIDs, rid)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate rooms for member: %w", err)
	}
	return roomIDs, nil
}

// ListGroupsForCoworker returns all Work Group IDs referencing (scopeRoot, coworkerID).
func (s *Store) ListGroupsForCoworker(scopeRoot, coworkerID string) ([]string, error) {
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(
		`SELECT group_id
		 FROM coworker_group_members
		 WHERE coworker_id = ? AND scope_root = ?
		 ORDER BY group_id ASC`,
		coworkerID, strings.TrimSpace(scopeRoot),
	)
	if err != nil {
		return nil, fmt.Errorf("list groups for coworker: %w", err)
	}
	defer rows.Close()
	var groupIDs []string
	for rows.Next() {
		var gid string
		if err := rows.Scan(&gid); err != nil {
			return nil, fmt.Errorf("scan group id: %w", err)
		}
		groupIDs = append(groupIDs, gid)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate groups for coworker: %w", err)
	}
	return groupIDs, nil
}

func scanWorkroomMember(sc rowScanner) (protocol.WorkroomMember, error) {
	var (
		m            protocol.WorkroomMember
		ephemeralInt int
		accessJSON   string
	)
	if err := sc.Scan(
		&m.RoomID, &m.CoworkerID, &m.ScopeRoot, &ephemeralInt, &m.CreatedBy, &m.DisplayName, &m.Title, &m.Avatar, &m.Color,
		&m.RoleTag, &m.ReportsTo, &m.RoomMandate,
		&accessJSON, &m.SessionAgentType, &m.SessionID, &m.Status,
		&m.LastError, &m.ConsecutiveFailures, &m.LastReadMsgID, &m.SeenRosterRev, &m.PendingRefreshSummary,
		&m.JoinedAt, &m.LastActiveAt,
	); err != nil {
		return protocol.WorkroomMember{}, err
	}
	m.Ephemeral = ephemeralInt != 0
	if m.RoleTag == "" {
		m.RoleTag = RoleTagMember
	}
	if accessJSON != "" && accessJSON != "{}" {
		if err := json.Unmarshal([]byte(accessJSON), &m.WorkspaceAccess); err != nil {
			return protocol.WorkroomMember{}, fmt.Errorf("unmarshal workspace_access_json: %w", err)
		}
	}
	return m, nil
}
