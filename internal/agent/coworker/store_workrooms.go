package coworker

import (
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Workroom CRUD ---

// CreateWorkroom creates a new Workroom with a 32-byte crypto-random hex room_token
// (stored only in SQLite and never serialized into protocol.WorkroomSummary).
func (s *Store) CreateWorkroom(in CreateWorkroomInput) (protocol.WorkroomSummary, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom title is required", ErrInvalidInput)
	}

	roomID := strings.TrimSpace(in.ID)
	if roomID == "" {
		rnd, err := randomHex(8)
		if err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("generate room id: %w", err)
		}
		roomID = "rm-" + rnd
	} else if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomSummary{}, err
	}

	roomToken, err := randomHex(32)
	if err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("generate room token: %w", err)
	}

	maxTurns := in.MaxAutonomousTurns
	if maxTurns <= 0 {
		maxTurns = DefaultMaxAutonomousTurns
	}
	softTurns := in.SoftEscalateTurns
	if softTurns <= 0 {
		softTurns = DefaultSoftEscalateTurns
	}
	if softTurns > maxTurns {
		softTurns = maxTurns
	}

	leadID := strings.TrimSpace(in.LeadCoworkerID)
	if leadID != "" {
		if err := ValidateCoworkerID(leadID); err != nil {
			return protocol.WorkroomSummary{}, err
		}
	}

	workspaces := in.Workspaces
	if workspaces == nil {
		workspaces = []protocol.WorkroomWorkspaceMount{}
	}
	if err := validateWorkspaces(workspaces); err != nil {
		return protocol.WorkroomSummary{}, err
	}
	wsJSON, err := json.Marshal(workspaces)
	if err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("marshal workspaces: %w", err)
	}

	now := time.Now().Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return protocol.WorkroomSummary{}, err
	}
	defer func() { _ = tx.Rollback() }()

	autoRotateVal := 0
	if in.AutoRotateOnIdle {
		autoRotateVal = 1
	}

	_, err = tx.Exec(
		`INSERT INTO workrooms (
			id, title, goal, status, pause_reason, lead_coworker_id,
			workspaces_json, max_autonomous_turns, soft_escalate_turns,
			autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
			completion_summary, room_token, created_at, updated_at, archived_at
		) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 0, 0, ?, '', ?, ?, ?, 0)`,
		roomID, title, strings.TrimSpace(in.Goal), WorkroomStatusActive,
		leadID, string(wsJSON),
		maxTurns, softTurns, autoRotateVal, roomToken, now, now,
	)
	if err != nil {
		if isUniqueConstraintError(err) {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q already exists", ErrConflict, roomID)
		}
		return protocol.WorkroomSummary{}, fmt.Errorf("insert workroom: %w", err)
	}

	for _, m := range in.Members {
		if err := insertMemberTx(tx, roomID, m, now); err != nil {
			return protocol.WorkroomSummary{}, err
		}
	}

	if err := tx.Commit(); err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("commit create workroom: %w", err)
	}
	return s.GetWorkroom(roomID)
}

// GetWorkroom fetches a Workroom summary including members, member session history, and message count.
func (s *Store) GetWorkroom(roomID string) (protocol.WorkroomSummary, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomSummary{}, err
	}
	row := s.db.QueryRow(
		`SELECT id, title, goal, status, pause_reason, lead_coworker_id,
		        workspaces_json, max_autonomous_turns, soft_escalate_turns,
		        autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
		        completion_summary, feed_epoch_msg_id, feed_epoch_count,
		        created_at, updated_at, archived_at
		 FROM workrooms WHERE id = ?`,
		roomID,
	)
	summary, err := scanWorkroomSummary(row)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("get workroom: %w", err)
	}
	if err := s.hydrateWorkroomSummary(&summary); err != nil {
		return protocol.WorkroomSummary{}, err
	}
	return summary, nil
}

// GetWorkroomToken returns the local UDS authentication token for roomID.
// Callers MUST NOT serialize this token into any protocol DTO or client-facing response.
func (s *Store) GetWorkroomToken(roomID string) (string, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return "", err
	}
	var token string
	err := s.db.QueryRow(`SELECT room_token FROM workrooms WHERE id = ?`, roomID).Scan(&token)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return "", fmt.Errorf("get workroom token: %w", err)
	}
	return token, nil
}

// VerifyWorkroomToken checks whether candidate matches the stored room_token in constant time.
func (s *Store) VerifyWorkroomToken(roomID, candidate string) (bool, error) {
	if strings.TrimSpace(candidate) == "" {
		return false, nil
	}
	expected, err := s.GetWorkroomToken(roomID)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	if len(expected) != len(candidate) {
		return false, nil
	}
	return subtle.ConstantTimeCompare([]byte(expected), []byte(candidate)) == 1, nil
}

// ListWorkrooms returns all Workrooms matching statusFilter (optional) and includeArchived,
// along with the total count of non-archived Workrooms needing Owner attention.
func (s *Store) ListWorkrooms(statusFilter string, includeArchived bool) ([]protocol.WorkroomSummary, int, error) {
	statusFilter = strings.TrimSpace(statusFilter)
	if statusFilter != "" {
		if err := ValidateWorkroomStatus(statusFilter); err != nil {
			return nil, 0, err
		}
	}

	var needsBossCount int
	if err := s.db.QueryRow(
		`SELECT COUNT(*) FROM workrooms WHERE status != ? AND needs_owner_attention = 1`,
		WorkroomStatusArchived,
	).Scan(&needsBossCount); err != nil {
		return nil, 0, fmt.Errorf("count needs_owner_attention: %w", err)
	}

	query := `SELECT id, title, goal, status, pause_reason, lead_coworker_id,
		        workspaces_json, max_autonomous_turns, soft_escalate_turns,
		        autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
		        completion_summary, feed_epoch_msg_id, feed_epoch_count,
		        created_at, updated_at, archived_at
		 FROM workrooms`
	var args []any
	var conds []string
	if statusFilter != "" {
		conds = append(conds, "status = ?")
		args = append(args, statusFilter)
	} else if !includeArchived {
		conds = append(conds, "status != ?")
		args = append(args, WorkroomStatusArchived)
	}
	if len(conds) > 0 {
		query += " WHERE " + strings.Join(conds, " AND ")
	}
	query += " ORDER BY updated_at DESC, created_at DESC, id ASC"

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, 0, fmt.Errorf("list workrooms: %w", err)
	}
	defer rows.Close()

	rooms := make([]protocol.WorkroomSummary, 0)
	for rows.Next() {
		rm, err := scanWorkroomSummary(rows)
		if err != nil {
			return nil, 0, fmt.Errorf("scan workroom: %w", err)
		}
		rooms = append(rooms, rm)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, fmt.Errorf("iterate workrooms: %w", err)
	}
	rows.Close()

	for i := range rooms {
		if err := s.hydrateWorkroomSummary(&rooms[i]); err != nil {
			return nil, 0, err
		}
	}
	return rooms, needsBossCount, nil
}

// UpdateWorkroom applies non-nil patch fields to a Workroom and returns the updated summary.
func (s *Store) UpdateWorkroom(roomID string, patch WorkroomPatch) (protocol.WorkroomSummary, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomSummary{}, err
	}

	setClauses := make([]string, 0, 12)
	args := make([]any, 0, 13)

	if patch.Title != nil {
		t := strings.TrimSpace(*patch.Title)
		if t == "" {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: title must not be empty", ErrInvalidInput)
		}
		setClauses = append(setClauses, "title = ?")
		args = append(args, t)
	}
	if patch.Goal != nil {
		setClauses = append(setClauses, "goal = ?")
		args = append(args, strings.TrimSpace(*patch.Goal))
	}
	if patch.Status != nil {
		if err := ValidateWorkroomStatus(*patch.Status); err != nil {
			return protocol.WorkroomSummary{}, err
		}
		setClauses = append(setClauses, "status = ?")
		args = append(args, *patch.Status)
	}
	if patch.PauseReason != nil {
		if err := ValidatePauseReason(*patch.PauseReason); err != nil {
			return protocol.WorkroomSummary{}, err
		}
		setClauses = append(setClauses, "pause_reason = ?")
		args = append(args, *patch.PauseReason)
	}
	if patch.LeadCoworkerID != nil {
		lead := strings.TrimSpace(*patch.LeadCoworkerID)
		if lead != "" {
			if err := ValidateCoworkerID(lead); err != nil {
				return protocol.WorkroomSummary{}, err
			}
		}
		setClauses = append(setClauses, "lead_coworker_id = ?")
		args = append(args, lead)
	}
	if patch.Workspaces != nil {
		if err := validateWorkspaces(*patch.Workspaces); err != nil {
			return protocol.WorkroomSummary{}, err
		}
		b, err := json.Marshal(*patch.Workspaces)
		if err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("marshal workspaces: %w", err)
		}
		setClauses = append(setClauses, "workspaces_json = ?")
		args = append(args, string(b))
	}
	if patch.MaxAutonomousTurns != nil {
		if *patch.MaxAutonomousTurns < 0 {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: max_autonomous_turns must be >= 0", ErrInvalidInput)
		}
		setClauses = append(setClauses, "max_autonomous_turns = ?")
		args = append(args, *patch.MaxAutonomousTurns)
	}
	if patch.SoftEscalateTurns != nil {
		if *patch.SoftEscalateTurns < 0 {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: soft_escalate_turns must be >= 0", ErrInvalidInput)
		}
		setClauses = append(setClauses, "soft_escalate_turns = ?")
		args = append(args, *patch.SoftEscalateTurns)
	}
	if patch.AutonomousTurnsSinceOwner != nil {
		if *patch.AutonomousTurnsSinceOwner < 0 {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: autonomous_turns_since_owner must be >= 0", ErrInvalidInput)
		}
		setClauses = append(setClauses, "autonomous_turns_since_owner = ?")
		args = append(args, *patch.AutonomousTurnsSinceOwner)
	}
	if patch.NeedsOwnerAttention != nil {
		v := 0
		if *patch.NeedsOwnerAttention {
			v = 1
		}
		setClauses = append(setClauses, "needs_owner_attention = ?")
		args = append(args, v)
	}
	if patch.AutoRotateOnIdle != nil {
		v := 0
		if *patch.AutoRotateOnIdle {
			v = 1
		}
		setClauses = append(setClauses, "auto_rotate_on_idle = ?")
		args = append(args, v)
	}
	if patch.CompletionSummary != nil {
		setClauses = append(setClauses, "completion_summary = ?")
		args = append(args, *patch.CompletionSummary)
	}
	if patch.ArchivedAt != nil {
		setClauses = append(setClauses, "archived_at = ?")
		args = append(args, *patch.ArchivedAt)
	}

	if len(setClauses) == 0 {
		return s.GetWorkroom(roomID)
	}

	setClauses = append(setClauses, "updated_at = ?")
	args = append(args, time.Now().Unix(), roomID)

	res, err := s.db.Exec(
		`UPDATE workrooms SET `+strings.Join(setClauses, ", ")+` WHERE id = ?`,
		args...,
	)
	if err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("update workroom: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	return s.GetWorkroom(roomID)
}

// DeleteWorkroom deletes a Workroom and cascades to members, sessions, messages,
// room-scoped memory revisions, and room-scoped pending candidates.
func (s *Store) DeleteWorkroom(roomID string) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`DELETE FROM workrooms WHERE id = ?`, roomID)
	if err != nil {
		return fmt.Errorf("delete workroom: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if _, err := tx.Exec(`DELETE FROM coworker_memory_revisions WHERE target_type = ? AND room_id = ?`, MemoryTargetWorkroom, roomID); err != nil {
		return fmt.Errorf("delete workroom memory revisions: %w", err)
	}
	if _, err := tx.Exec(`DELETE FROM coworker_memory_candidates WHERE room_id = ?`, roomID); err != nil {
		return fmt.Errorf("delete workroom memory candidates: %w", err)
	}
	return tx.Commit()
}

// MaxRefreshNoteBytes bounds the optional note stored on room-level context_refresh epoch markers.
const MaxRefreshNoteBytes = 4096

// AdvanceFeedEpoch atomically records a room-level system context_refresh boundary marker
// and increments feed_epoch_msg_id / feed_epoch_count when at least one non-context_refresh
// message exists after the current epoch boundary. Returns (0, nil) when idempotently skipped.
func (s *Store) AdvanceFeedEpoch(roomID, note string, now int64) (int64, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return 0, err
	}
	trimmedNote := strings.TrimSpace(note)
	if len(trimmedNote) > MaxRefreshNoteBytes {
		return 0, fmt.Errorf("%w: refresh note exceeds maximum length (%d > %d bytes)", ErrInvalidInput, len(trimmedNote), MaxRefreshNoteBytes)
	}
	if now == 0 {
		now = time.Now().Unix()
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var (
		status     string
		curEpochID int64
	)
	err = tx.QueryRow(`SELECT status, feed_epoch_msg_id FROM workrooms WHERE id = ?`, roomID).Scan(&status, &curEpochID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return 0, fmt.Errorf("load workroom epoch state: %w", err)
	}
	if status == WorkroomStatusArchived {
		return 0, fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}

	var hasBusinessMsg int
	if err := tx.QueryRow(
		`SELECT EXISTS (
			SELECT 1 FROM workroom_messages
			WHERE room_id = ? AND id > ? AND kind != ?
		)`,
		roomID, curEpochID, MessageKindContextRefresh,
	).Scan(&hasBusinessMsg); err != nil {
		return 0, fmt.Errorf("check current epoch messages: %w", err)
	}
	if hasBusinessMsg == 0 {
		return 0, nil
	}

	res, err := tx.Exec(
		`INSERT INTO workroom_messages (
			room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, created_at
		) VALUES (?, ?, ?, '[]', ?, 0, ?, '[]', ?)`,
		roomID, SenderTypeSystem, SenderTypeSystem, MessageKindContextRefresh, trimmedNote, now,
	)
	if err != nil {
		return 0, fmt.Errorf("insert feed epoch marker: %w", err)
	}
	markerID, err := res.LastInsertId()
	if err != nil {
		return 0, fmt.Errorf("get feed epoch marker id: %w", err)
	}

	if _, err := tx.Exec(
		`UPDATE workrooms
		 SET feed_epoch_msg_id = ?, feed_epoch_count = feed_epoch_count + 1, updated_at = ?
		 WHERE id = ?`,
		markerID, now, roomID,
	); err != nil {
		return 0, fmt.Errorf("advance workroom feed epoch: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return markerID, nil
}

// --- Workroom Hydration & Unread Count Helpers ---

func (s *Store) hydrateWorkroomSummary(summary *protocol.WorkroomSummary) error {
	var (
		msgCount     int
		earlierCount int
	)
	if err := s.db.QueryRow(
		`SELECT COUNT(*),
		        COALESCE(SUM(CASE WHEN ? > 0 AND id < ? AND kind != ? THEN 1 ELSE 0 END), 0)
		 FROM workroom_messages
		 WHERE room_id = ?`,
		summary.FeedEpochMsgID, summary.FeedEpochMsgID, MessageKindContextRefresh, summary.ID,
	).Scan(&msgCount, &earlierCount); err != nil {
		return fmt.Errorf("count workroom messages: %w", err)
	}
	summary.MessageCount = msgCount
	summary.EarlierMessageCount = earlierCount

	rows, err := s.db.Query(
		`SELECT room_id, coworker_id, scope_root, display_name, title, avatar, color,
		        workspace_access_json, session_agent_type, session_id, status,
		        last_error, consecutive_failures, last_read_msg_id, pending_refresh_summary,
		        joined_at, last_active_at
		 FROM workroom_members
		 WHERE room_id = ?
		 ORDER BY joined_at ASC, coworker_id ASC`,
		summary.ID,
	)
	if err != nil {
		return fmt.Errorf("list workroom members: %w", err)
	}
	defer rows.Close()

	members := make([]protocol.WorkroomMember, 0)
	for rows.Next() {
		m, err := scanWorkroomMember(rows)
		if err != nil {
			return fmt.Errorf("scan workroom member: %w", err)
		}
		members = append(members, m)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate workroom members: %w", err)
	}
	rows.Close()

	for i := range members {
		sessions, err := s.ListMemberSessions(summary.ID, members[i].CoworkerID)
		if err != nil {
			return err
		}
		members[i].Sessions = sessions
		s.populateMemberContextHealth(&members[i])
	}
	summary.Members = members
	s.populateMemberUnreadCounts(summary)
	return nil
}

// CountUnreadForMember returns the count of unread messages addressed to coworkerID
// with id > lastReadMsgID in roomID.
func (s *Store) CountUnreadForMember(roomID, leadCoworkerID, coworkerID string, lastReadMsgID int64) int {
	rows, err := s.db.Query(
		`SELECT sender_type, sender_id, recipients_json, kind
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id ASC`,
		roomID, lastReadMsgID,
	)
	if err != nil {
		return 0
	}
	defer rows.Close()
	roomStub := protocol.WorkroomSummary{ID: roomID, LeadCoworkerID: leadCoworkerID}
	count := 0
	for rows.Next() {
		var senderType, senderID, recipsJSON, kind string
		if err := rows.Scan(&senderType, &senderID, &recipsJSON, &kind); err != nil {
			continue
		}
		var recips []string
		if recipsJSON != "" {
			_ = json.Unmarshal([]byte(recipsJSON), &recips)
		}
		msg := protocol.WorkroomMessage{
			SenderType: senderType,
			SenderID:   senderID,
			Recipients: recips,
			Kind:       kind,
		}
		if isMessageAddressedTo(roomStub, msg, coworkerID) {
			count++
		}
	}
	return count
}

func (s *Store) populateMemberUnreadCounts(summary *protocol.WorkroomSummary) {
	if summary == nil || len(summary.Members) == 0 || summary.MessageCount == 0 {
		return
	}
	minRead := summary.Members[0].LastReadMsgID
	for _, m := range summary.Members[1:] {
		if m.LastReadMsgID < minRead {
			minRead = m.LastReadMsgID
		}
	}
	rows, err := s.db.Query(
		`SELECT id, sender_type, sender_id, recipients_json, kind
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id ASC`,
		summary.ID, minRead,
	)
	if err != nil {
		return
	}
	defer rows.Close()

	for rows.Next() {
		var (
			id         int64
			senderType string
			senderID   string
			recipsJSON string
			kind       string
		)
		if err := rows.Scan(&id, &senderType, &senderID, &recipsJSON, &kind); err != nil {
			continue
		}
		var recips []string
		if recipsJSON != "" {
			_ = json.Unmarshal([]byte(recipsJSON), &recips)
		}
		msg := protocol.WorkroomMessage{
			ID:         id,
			SenderType: senderType,
			SenderID:   senderID,
			Recipients: recips,
			Kind:       kind,
		}
		for i := range summary.Members {
			if id > summary.Members[i].LastReadMsgID && isMessageAddressedTo(*summary, msg, summary.Members[i].CoworkerID) {
				summary.Members[i].UnreadCount++
			}
		}
	}
}

func scanWorkroomSummary(sc rowScanner) (protocol.WorkroomSummary, error) {
	var (
		w          protocol.WorkroomSummary
		wsJSON     string
		needsOwner int
		autoRotate int
	)
	if err := sc.Scan(
		&w.ID, &w.Title, &w.Goal, &w.Status, &w.PauseReason, &w.LeadCoworkerID,
		&wsJSON, &w.MaxAutonomousTurns, &w.SoftEscalateTurns,
		&w.AutonomousTurnsSinceOwner, &needsOwner, &autoRotate,
		&w.CompletionSummary, &w.FeedEpochMsgID, &w.FeedEpochCount,
		&w.CreatedAt, &w.UpdatedAt, &w.ArchivedAt,
	); err != nil {
		return protocol.WorkroomSummary{}, err
	}
	w.NeedsOwnerAttention = needsOwner != 0
	w.AutoRotateOnIdle = autoRotate != 0
	if wsJSON != "" {
		if err := json.Unmarshal([]byte(wsJSON), &w.Workspaces); err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("unmarshal workspaces_json: %w", err)
		}
	}
	if w.Workspaces == nil {
		w.Workspaces = []protocol.WorkroomWorkspaceMount{}
	}
	w.Members = []protocol.WorkroomMember{}
	return w, nil
}
