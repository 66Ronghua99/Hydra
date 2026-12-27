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
	stallWarnSec, stallHardSec, err := ResolveTurnStallConfig(in.TurnStallWarnSec, in.TurnStallHardSec, DefaultTurnStallHardSec)
	if err != nil {
		return protocol.WorkroomSummary{}, err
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
			id, title, goal, charter, roster_rev, status, pause_reason, lead_coworker_id,
			workspaces_json, max_autonomous_turns, soft_escalate_turns,
			turn_stall_warn_sec, turn_stall_hard_sec,
			autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
			completion_summary, room_token, created_at, updated_at, archived_at
		) VALUES (?, ?, ?, ?, 1, ?, '', ?, ?, ?, ?, ?, ?, 0, 0, ?, '', ?, ?, ?, 0)`,
		roomID, title, strings.TrimSpace(in.Goal), strings.TrimSpace(in.Charter), WorkroomStatusActive,
		leadID, string(wsJSON),
		maxTurns, softTurns, stallWarnSec, stallHardSec, autoRotateVal, roomToken, now, now,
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
		`SELECT id, title, goal, charter, roster_rev, status, pause_reason, lead_coworker_id,
		        workspaces_json, max_autonomous_turns, soft_escalate_turns,
		        turn_stall_warn_sec, turn_stall_hard_sec,
		        autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
		        completion_summary, feed_epoch_msg_id, feed_epoch_count,
		        message_count, earlier_message_count, last_msg_id,
		        created_at, updated_at, archived_at
		 FROM workrooms WHERE id = ?`,
		roomID,
	)
	summary, lastMsgID, err := scanWorkroomSummaryWithMeta(row)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("get workroom: %w", err)
	}
	rooms := []protocol.WorkroomSummary{summary}
	if err := s.hydrateWorkroomSummariesWithMaxID(rooms, []int64{lastMsgID}); err != nil {
		return protocol.WorkroomSummary{}, err
	}
	return rooms[0], nil
}

// GetWorkroomStallConfig performs a lightweight single-row read of a workroom's
// silent soft-warning and hard-timeout thresholds without hydrating members or sessions.
func (s *Store) GetWorkroomStallConfig(roomID string) (warnSec, hardSec int, err error) {
	if err := ValidateRoomID(roomID); err != nil {
		return 0, 0, err
	}
	err = s.db.QueryRow(
		`SELECT turn_stall_warn_sec, turn_stall_hard_sec FROM workrooms WHERE id = ?`,
		roomID,
	).Scan(&warnSec, &hardSec)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, 0, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return 0, 0, fmt.Errorf("get workroom stall config: %w", err)
	}
	return warnSec, hardSec, nil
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

	query := `SELECT id, title, goal, charter, roster_rev, status, pause_reason, lead_coworker_id,
		        workspaces_json, max_autonomous_turns, soft_escalate_turns,
		        turn_stall_warn_sec, turn_stall_hard_sec,
		        autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
		        completion_summary, feed_epoch_msg_id, feed_epoch_count,
		        message_count, earlier_message_count, last_msg_id,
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
	maxMsgIDs := make([]int64, 0)
	for rows.Next() {
		rm, lastMsgID, err := scanWorkroomSummaryWithMeta(rows)
		if err != nil {
			return nil, 0, fmt.Errorf("scan workroom: %w", err)
		}
		rooms = append(rooms, rm)
		maxMsgIDs = append(maxMsgIDs, lastMsgID)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, fmt.Errorf("iterate workrooms: %w", err)
	}
	rows.Close()

	if err := s.hydrateWorkroomSummariesWithMaxID(rooms, maxMsgIDs); err != nil {
		return nil, 0, err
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
	if patch.Charter != nil {
		ch := strings.TrimSpace(*patch.Charter)
		if len(ch) > MaxGroupCharterBytes {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: charter exceeds maximum length (%d > %d bytes)", ErrInvalidInput, len(ch), MaxGroupCharterBytes)
		}
		setClauses = append(setClauses, "charter = ?")
		args = append(args, ch)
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

	updatingStall := patch.TurnStallWarnSec != nil || patch.TurnStallHardSec != nil
	if len(setClauses) == 0 && !updatingStall {
		return s.GetWorkroom(roomID)
	}

	if updatingStall {
		tx, err := s.db.Begin()
		if err != nil {
			return protocol.WorkroomSummary{}, err
		}
		defer func() { _ = tx.Rollback() }()

		var curWarn, curHard int
		err = tx.QueryRow(
			`SELECT turn_stall_warn_sec, turn_stall_hard_sec FROM workrooms WHERE id = ?`,
			roomID,
		).Scan(&curWarn, &curHard)
		if errors.Is(err, sql.ErrNoRows) {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
		}
		if err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("read current stall config: %w", err)
		}
		effWarn := curWarn
		effHard := curHard
		if patch.TurnStallWarnSec != nil {
			effWarn = *patch.TurnStallWarnSec
		}
		if patch.TurnStallHardSec != nil {
			effHard = *patch.TurnStallHardSec
		}
		if err := ValidateTurnStallConfig(effWarn, effHard); err != nil {
			return protocol.WorkroomSummary{}, err
		}
		if patch.TurnStallWarnSec != nil {
			setClauses = append(setClauses, "turn_stall_warn_sec = ?")
			args = append(args, effWarn)
		}
		if patch.TurnStallHardSec != nil {
			setClauses = append(setClauses, "turn_stall_hard_sec = ?")
			args = append(args, effHard)
		}
		setClauses = append(setClauses, "updated_at = ?")
		args = append(args, time.Now().Unix(), roomID)

		res, err := tx.Exec(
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
		if err := tx.Commit(); err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("commit update workroom: %w", err)
		}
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
		 SET feed_epoch_msg_id = ?,
		     feed_epoch_count = feed_epoch_count + 1,
		     earlier_message_count = (
		         SELECT COUNT(*) FROM workroom_messages
		         WHERE room_id = ? AND id < ? AND kind != ?
		     ),
		     updated_at = ?
		 WHERE id = ?`,
		markerID, roomID, markerID, MessageKindContextRefresh, now, roomID,
	); err != nil {
		return 0, fmt.Errorf("advance workroom feed epoch: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return markerID, nil
}

// --- Workroom Hydration & Unread Count Helpers ---

const hydrateBatchSize = 200

// hydrateWorkroomSummariesWithMaxID batch-hydrates members, session histories,
// active ContextHealth telemetry, and unread counts across all rooms in O(1) queries
// per batch (message_count, earlier_message_count, and last_msg_id are already loaded
// directly from the trigger-maintained workrooms columns without scanning workroom_messages).
func (s *Store) hydrateWorkroomSummariesWithMaxID(rooms []protocol.WorkroomSummary, maxMsgIDs []int64) error {
	if len(rooms) == 0 {
		return nil
	}
	th := s.getContextHealthThresholds()
	for start := 0; start < len(rooms); start += hydrateBatchSize {
		end := start + hydrateBatchSize
		if end > len(rooms) {
			end = len(rooms)
		}
		if err := s.hydrateWorkroomBatch(rooms[start:end], maxMsgIDs[start:end], th); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) hydrateWorkroomBatch(rooms []protocol.WorkroomSummary, maxMsgIDByRoom []int64, th ContextHealthThresholds) error {
	n := len(rooms)
	if n == 0 {
		return nil
	}
	idxByID := make(map[string]int, n)
	placeholders := make([]string, n)
	idArgs := make([]any, n)
	for i := range rooms {
		idxByID[rooms[i].ID] = i
		placeholders[i] = "?"
		idArgs[i] = rooms[i].ID
		rooms[i].Members = make([]protocol.WorkroomMember, 0)
	}
	inClause := strings.Join(placeholders, ",")

	// 1. Batch all members for these rooms in exact (joined_at ASC, coworker_id ASC) order.
	type memRef struct {
		roomIdx int
		memIdx  int
	}
	memIndex := make(map[memberKey]memRef, n*4)
	memRows, err := s.db.Query(
		`SELECT room_id, coworker_id, scope_root, display_name, title, avatar, color,
		        role_tag, reports_to, room_mandate,
		        workspace_access_json, session_agent_type, session_id, status,
		        last_error, consecutive_failures, last_read_msg_id, seen_roster_rev, pending_refresh_summary,
		        joined_at, last_active_at
		 FROM workroom_members
		 WHERE room_id IN (`+inClause+`)
		 ORDER BY room_id ASC, joined_at ASC, coworker_id ASC`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch list workroom members: %w", err)
	}
	for memRows.Next() {
		m, scanErr := scanWorkroomMember(memRows)
		if scanErr != nil {
			_ = memRows.Close()
			return fmt.Errorf("scan workroom member: %w", scanErr)
		}
		rIdx, ok := idxByID[m.RoomID]
		if !ok {
			continue
		}
		m.Sessions = make([]protocol.WorkroomMemberSession, 0)
		mIdx := len(rooms[rIdx].Members)
		rooms[rIdx].Members = append(rooms[rIdx].Members, m)
		memIndex[memberKey{roomID: m.RoomID, coworkerID: m.CoworkerID}] = memRef{roomIdx: rIdx, memIdx: mIdx}
	}
	if err := memRows.Close(); err != nil {
		return err
	}
	if err := memRows.Err(); err != nil {
		return fmt.Errorf("iterate workroom members: %w", err)
	}

	// 3. Batch all member sessions AND active session ContextHealth telemetry in ONE query.
	// Rows are ordered by started_at ASC, rowid ASC (matching ListMemberSessions), so the
	// last open (ended_at == 0) row matching member.SessionID equals ORDER BY started_at DESC, rowid DESC LIMIT 1.
	activeTel := make(map[memberKey]MemberSessionTelemetry, len(memIndex))
	sessRows, err := s.db.Query(
		`SELECT id, room_id, coworker_id, session_agent_type, session_id, handoff_summary, started_at, ended_at,
		        turn_count, prompt_bytes, assistant_bytes, compaction_count,
		        last_input_tokens, context_window_tokens, last_compacted_at, heavy_reminded_at
		 FROM workroom_member_sessions
		 WHERE room_id IN (`+inClause+`)
		 ORDER BY room_id ASC, coworker_id ASC, started_at ASC, rowid ASC`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch list member sessions: %w", err)
	}
	for sessRows.Next() {
		var (
			roomID     string
			coworkerID string
			sess       protocol.WorkroomMemberSession
			tel        MemberSessionTelemetry
		)
		if scanErr := sessRows.Scan(
			&sess.ID, &roomID, &coworkerID, &sess.SessionAgentType, &sess.SessionID,
			&sess.HandoffSummary, &sess.StartedAt, &sess.EndedAt,
			&tel.TurnCount, &tel.PromptBytes, &tel.AssistantBytes, &tel.CompactionCount,
			&tel.LastInputTokens, &tel.ContextWindowTokens, &tel.LastCompactedAt, &tel.HeavyRemindedAt,
		); scanErr != nil {
			_ = sessRows.Close()
			return fmt.Errorf("scan member session: %w", scanErr)
		}
		mk := memberKey{roomID: roomID, coworkerID: coworkerID}
		ref, ok := memIndex[mk]
		if !ok {
			continue
		}
		member := &rooms[ref.roomIdx].Members[ref.memIdx]
		member.Sessions = append(member.Sessions, sess)
		if sess.EndedAt == 0 && member.SessionID != "" && sess.SessionID == member.SessionID {
			tel.SessionID = sess.SessionID
			activeTel[mk] = tel
		}
	}
	if err := sessRows.Close(); err != nil {
		return err
	}
	if err := sessRows.Err(); err != nil {
		return fmt.Errorf("iterate member sessions: %w", err)
	}
	for mk, tel := range activeTel {
		ref := memIndex[mk]
		rooms[ref.roomIdx].Members[ref.memIdx].ContextHealth = ComputeContextHealth(tel, th)
	}

	// 3b. Batch active (enabled=1) schedule counts for these rooms.
	schRows, err := s.db.Query(
		`SELECT room_id, COUNT(*)
		 FROM workroom_schedules
		 WHERE enabled = 1 AND room_id IN (`+inClause+`)
		 GROUP BY room_id`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch count active workroom schedules: %w", err)
	}
	for schRows.Next() {
		var (
			roomID string
			cnt    int
		)
		if scanErr := schRows.Scan(&roomID, &cnt); scanErr != nil {
			_ = schRows.Close()
			return fmt.Errorf("scan active workroom schedule count: %w", scanErr)
		}
		if rIdx, ok := idxByID[roomID]; ok {
			rooms[rIdx].ActiveScheduleCount = cnt
		}
	}
	if err := schRows.Close(); err != nil {
		return err
	}
	if err := schRows.Err(); err != nil {
		return fmt.Errorf("iterate active workroom schedule counts: %w", err)
	}

	// 3c. Batch-hydrate linked work groups and out-of-sync pending counts.
	if err := s.hydrateLinkedGroupsBatch(rooms, idxByID, inClause, idArgs); err != nil {
		return err
	}

	// 4. Populate member unread counts ONLY for rooms with messages newer than min(last_read_msg_id),
	// using zero-allocation recipient array parsing (eliminating per-row json.Unmarshal).
	var recipsBuf []string
	for i := range rooms {
		rm := &rooms[i]
		if len(rm.Members) == 0 || rm.MessageCount == 0 {
			continue
		}
		minRead := rm.Members[0].LastReadMsgID
		for _, m := range rm.Members[1:] {
			if m.LastReadMsgID < minRead {
				minRead = m.LastReadMsgID
			}
		}
		if minRead >= maxMsgIDByRoom[i] {
			continue
		}
		recipsBuf = s.populateMemberUnreadCountsFast(rm, minRead, recipsBuf)
	}
	return nil
}

// parseJSONStringArrayInto parses a JSON string array (e.g. `["@all"]`, `["dev","qa"]`)
// into dst[:0] without per-row heap allocations for plain strings, falling back to
// encoding/json only when escape sequences or unusual syntax are present.
func parseJSONStringArrayInto(raw []byte, dst []string) []string {
	dst = dst[:0]
	s := trimSpaceBytes(raw)
	if len(s) < 2 || s[0] != '[' || s[len(s)-1] != ']' {
		return dst
	}
	inner := trimSpaceBytes(s[1 : len(s)-1])
	if len(inner) == 0 {
		return dst
	}
	for _, b := range inner {
		if b == '\\' {
			if err := json.Unmarshal(s, &dst); err != nil {
				dst = dst[:0]
			}
			return dst
		}
	}
	i := 0
	for i < len(inner) {
		for i < len(inner) && (inner[i] == ' ' || inner[i] == '\t' || inner[i] == '\n' || inner[i] == '\r' || inner[i] == ',') {
			i++
		}
		if i >= len(inner) {
			break
		}
		if inner[i] != '"' {
			dst = dst[:0]
			if err := json.Unmarshal(s, &dst); err != nil {
				dst = dst[:0]
			}
			return dst
		}
		i++
		start := i
		for i < len(inner) && inner[i] != '"' {
			i++
		}
		if i >= len(inner) {
			dst = dst[:0]
			if err := json.Unmarshal(s, &dst); err != nil {
				dst = dst[:0]
			}
			return dst
		}
		dst = append(dst, string(inner[start:i]))
		i++
	}
	return dst
}

func trimSpaceBytes(b []byte) []byte {
	start := 0
	for start < len(b) && (b[start] == ' ' || b[start] == '\t' || b[start] == '\n' || b[start] == '\r') {
		start++
	}
	end := len(b)
	for end > start && (b[end-1] == ' ' || b[end-1] == '\t' || b[end-1] == '\n' || b[end-1] == '\r') {
		end--
	}
	return b[start:end]
}

// recipientsBytesMatchCoworker evaluates isMessageAddressedTo directly on raw SQLite
// byte slices with zero heap allocations for plain JSON recipient arrays.
func recipientsBytesMatchCoworker(leadCoworkerID, coworkerID string, senderType, senderID, recipsJSON, kind []byte, recipsBuf []string) (bool, []string) {
	if string(kind) == MessageKindContextRefresh {
		return false, recipsBuf
	}
	if string(senderType) == SenderTypeCoworker && string(senderID) == coworkerID {
		return false, recipsBuf
	}
	// Fast empty-array check (`[]` or empty).
	trimmed := trimSpaceBytes(recipsJSON)
	if len(trimmed) == 0 || (len(trimmed) == 2 && trimmed[0] == '[' && trimmed[1] == ']') {
		if string(senderType) == SenderTypeOwner {
			if leadCoworkerID != "" {
				return coworkerID == leadCoworkerID, recipsBuf
			}
			return true, recipsBuf
		}
		return false, recipsBuf
	}
	recipsBuf = parseJSONStringArrayInto(trimmed, recipsBuf)
	if len(recipsBuf) == 0 {
		if string(senderType) == SenderTypeOwner {
			if leadCoworkerID != "" {
				return coworkerID == leadCoworkerID, recipsBuf
			}
			return true, recipsBuf
		}
		return false, recipsBuf
	}
	for _, r := range recipsBuf {
		if r == "@all" || r == "all" {
			return true, recipsBuf
		}
		if strings.TrimPrefix(r, "@") == coworkerID {
			return true, recipsBuf
		}
	}
	return false, recipsBuf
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
	count := 0
	recipsBuf := make([]string, 0, 8)
	for rows.Next() {
		var senderType, senderID, recipsJSON, kind sql.RawBytes
		if err := rows.Scan(&senderType, &senderID, &recipsJSON, &kind); err != nil {
			continue
		}
		var matched bool
		matched, recipsBuf = recipientsBytesMatchCoworker(leadCoworkerID, coworkerID, senderType, senderID, recipsJSON, kind, recipsBuf)
		if matched {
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
	_ = s.populateMemberUnreadCountsFast(summary, minRead, nil)
}

func (s *Store) populateMemberUnreadCountsFast(summary *protocol.WorkroomSummary, minRead int64, recipsBuf []string) []string {
	rows, err := s.db.Query(
		`SELECT id, sender_type, sender_id, recipients_json, kind
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id ASC`,
		summary.ID, minRead,
	)
	if err != nil {
		return recipsBuf
	}
	defer rows.Close()

	leadID := summary.LeadCoworkerID
	for rows.Next() {
		var (
			id         int64
			senderType sql.RawBytes
			senderID   sql.RawBytes
			recipsJSON sql.RawBytes
			kind       sql.RawBytes
		)
		if err := rows.Scan(&id, &senderType, &senderID, &recipsJSON, &kind); err != nil {
			continue
		}
		if string(kind) == MessageKindContextRefresh {
			continue
		}
		trimmed := trimSpaceBytes(recipsJSON)
		isEmptyRecips := len(trimmed) == 0 || (len(trimmed) == 2 && trimmed[0] == '[' && trimmed[1] == ']')
		var isBroadcastAll bool
		if !isEmptyRecips {
			recipsBuf = parseJSONStringArrayInto(trimmed, recipsBuf)
			if len(recipsBuf) == 0 {
				isEmptyRecips = true
			} else {
				for _, r := range recipsBuf {
					if r == "@all" || r == "all" {
						isBroadcastAll = true
						break
					}
				}
			}
		}
		isCoworkerSender := string(senderType) == SenderTypeCoworker
		isOwnerSender := string(senderType) == SenderTypeOwner

		for i := range summary.Members {
			if id <= summary.Members[i].LastReadMsgID {
				continue
			}
			cid := summary.Members[i].CoworkerID
			if isCoworkerSender && string(senderID) == cid {
				continue
			}
			if isEmptyRecips {
				if isOwnerSender && (leadID == "" || cid == leadID) {
					summary.Members[i].UnreadCount++
				}
				continue
			}
			if isBroadcastAll {
				summary.Members[i].UnreadCount++
				continue
			}
			for _, r := range recipsBuf {
				if strings.TrimPrefix(r, "@") == cid {
					summary.Members[i].UnreadCount++
					break
				}
			}
		}
	}
	return recipsBuf
}

func scanWorkroomSummaryWithMeta(sc rowScanner) (protocol.WorkroomSummary, int64, error) {
	var (
		w          protocol.WorkroomSummary
		wsJSON     string
		needsOwner int
		autoRotate int
		lastMsgID  int64
	)
	if err := sc.Scan(
		&w.ID, &w.Title, &w.Goal, &w.Charter, &w.RosterRev, &w.Status, &w.PauseReason, &w.LeadCoworkerID,
		&wsJSON, &w.MaxAutonomousTurns, &w.SoftEscalateTurns,
		&w.TurnStallWarnSec, &w.TurnStallHardSec,
		&w.AutonomousTurnsSinceOwner, &needsOwner, &autoRotate,
		&w.CompletionSummary, &w.FeedEpochMsgID, &w.FeedEpochCount,
		&w.MessageCount, &w.EarlierMessageCount, &lastMsgID,
		&w.CreatedAt, &w.UpdatedAt, &w.ArchivedAt,
	); err != nil {
		return protocol.WorkroomSummary{}, 0, err
	}
	w.NeedsOwnerAttention = needsOwner != 0
	w.AutoRotateOnIdle = autoRotate != 0
	if wsJSON != "" && wsJSON != "[]" {
		if err := json.Unmarshal([]byte(wsJSON), &w.Workspaces); err != nil {
			return protocol.WorkroomSummary{}, 0, fmt.Errorf("unmarshal workspaces_json: %w", err)
		}
	}
	if w.Workspaces == nil {
		w.Workspaces = []protocol.WorkroomWorkspaceMount{}
	}
	w.Members = []protocol.WorkroomMember{}
	return w, lastMsgID, nil
}
