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
	allowLeadStaffing := true
	if in.AllowLeadStaffing != nil {
		allowLeadStaffing = *in.AllowLeadStaffing
	}
	maxConcurrentTurns := 0
	if in.MaxConcurrentTurns != nil {
		maxConcurrentTurns = *in.MaxConcurrentTurns
	}
	if err := ValidateMaxConcurrentTurns(maxConcurrentTurns); err != nil {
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
	allowStaffingVal := 0
	if allowLeadStaffing {
		allowStaffingVal = 1
	}

	_, err = tx.Exec(
		`INSERT INTO workrooms (
			id, title, goal, charter, roster_rev, status, pause_reason, lead_coworker_id,
			workspaces_json, max_autonomous_turns, soft_escalate_turns,
			turn_stall_warn_sec, turn_stall_hard_sec, allow_lead_staffing, max_concurrent_turns,
			autonomous_turns_since_owner, needs_owner_attention, auto_rotate_on_idle,
			completion_summary, room_token, created_at, updated_at, archived_at
		) VALUES (?, ?, ?, ?, 1, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '', ?, ?, ?, 0)`,
		roomID, title, strings.TrimSpace(in.Goal), strings.TrimSpace(in.Charter), WorkroomStatusActive,
		leadID, string(wsJSON),
		maxTurns, softTurns, stallWarnSec, stallHardSec, allowStaffingVal, maxConcurrentTurns, autoRotateVal, roomToken, now, now,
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
		        turn_stall_warn_sec, turn_stall_hard_sec, allow_lead_staffing, max_concurrent_turns,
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

// GetWorkroomMaxConcurrentTurns performs a lightweight single-row read of a workroom's
// max_concurrent_turns override (0 means inherit manager default).
func (s *Store) GetWorkroomMaxConcurrentTurns(roomID string) (int, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return 0, err
	}
	var maxTurns int
	err := s.db.QueryRow(
		`SELECT max_concurrent_turns FROM workrooms WHERE id = ?`,
		roomID,
	).Scan(&maxTurns)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return 0, fmt.Errorf("get workroom max_concurrent_turns: %w", err)
	}
	return maxTurns, nil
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
		        turn_stall_warn_sec, turn_stall_hard_sec, allow_lead_staffing, max_concurrent_turns,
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
	return s.UpdateWorkroomAtomic(roomID, patch, nil)
}

// UpdateWorkroomAtomic atomically updates mutable fields on a Workroom row together
// with optional per-member workspace_access overrides inside a single SQLite transaction.
// Merged turn bounds (preserving 0=unlimited while rejecting effMax > 0 && effSoft > effMax)
// and stall thresholds are validated against the current row inside the transaction.
func (s *Store) UpdateWorkroomAtomic(roomID string, patch WorkroomPatch, memberAccessUpdates map[string]map[string]string) (protocol.WorkroomSummary, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomSummary{}, err
	}

	setClauses := make([]string, 0, 14)
	args := make([]any, 0, 15)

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
	if patch.MaxAutonomousTurns != nil && *patch.MaxAutonomousTurns < 0 {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: max_autonomous_turns must be >= 0", ErrInvalidInput)
	}
	if patch.SoftEscalateTurns != nil && *patch.SoftEscalateTurns < 0 {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: soft_escalate_turns must be >= 0", ErrInvalidInput)
	}
	if patch.AllowLeadStaffing != nil {
		v := 0
		if *patch.AllowLeadStaffing {
			v = 1
		}
		setClauses = append(setClauses, "allow_lead_staffing = ?")
		args = append(args, v)
	}
	if patch.MaxConcurrentTurns != nil {
		if err := ValidateMaxConcurrentTurns(*patch.MaxConcurrentTurns); err != nil {
			return protocol.WorkroomSummary{}, err
		}
		setClauses = append(setClauses, "max_concurrent_turns = ?")
		args = append(args, *patch.MaxConcurrentTurns)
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
	updatingTurns := patch.MaxAutonomousTurns != nil || patch.SoftEscalateTurns != nil
	if len(setClauses) == 0 && !updatingStall && !updatingTurns && len(memberAccessUpdates) == 0 {
		return s.GetWorkroom(roomID)
	}

	encodedMemberAccess := make(map[string]string, len(memberAccessUpdates))
	for coworkerID, accessMap := range memberAccessUpdates {
		if err := ValidateCoworkerID(coworkerID); err != nil {
			return protocol.WorkroomSummary{}, err
		}
		for mountID, access := range accessMap {
			if err := ValidateMountID(mountID); err != nil {
				return protocol.WorkroomSummary{}, err
			}
			if err := ValidateWorkspaceAccess(access); err != nil {
				return protocol.WorkroomSummary{}, err
			}
		}
		b, err := json.Marshal(accessMap)
		if err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("marshal workspace_access for %q: %w", coworkerID, err)
		}
		encodedMemberAccess[coworkerID] = string(b)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return protocol.WorkroomSummary{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if updatingStall || updatingTurns {
		var curWarn, curHard, curMaxTurns, curSoftTurns int
		err = tx.QueryRow(
			`SELECT turn_stall_warn_sec, turn_stall_hard_sec, max_autonomous_turns, soft_escalate_turns FROM workrooms WHERE id = ?`,
			roomID,
		).Scan(&curWarn, &curHard, &curMaxTurns, &curSoftTurns)
		if errors.Is(err, sql.ErrNoRows) {
			return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
		}
		if err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("read current workroom limits: %w", err)
		}
		if updatingStall {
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
		}
		if updatingTurns {
			effMax := curMaxTurns
			effSoft := curSoftTurns
			if patch.MaxAutonomousTurns != nil {
				effMax = *patch.MaxAutonomousTurns
			}
			if patch.SoftEscalateTurns != nil {
				effSoft = *patch.SoftEscalateTurns
			}
			// 0 preserves unlimited / disabled sentinel; only reject soft > max when max > 0.
			if effMax > 0 && effSoft > effMax {
				return protocol.WorkroomSummary{}, fmt.Errorf("%w: soft_escalate_turns (%d) must be <= max_autonomous_turns (%d)", ErrInvalidInput, effSoft, effMax)
			}
			if patch.MaxAutonomousTurns != nil {
				setClauses = append(setClauses, "max_autonomous_turns = ?")
				args = append(args, effMax)
			}
			if patch.SoftEscalateTurns != nil {
				setClauses = append(setClauses, "soft_escalate_turns = ?")
				args = append(args, effSoft)
			}
		}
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

	for coworkerID, encoded := range encodedMemberAccess {
		if _, err := tx.Exec(
			`UPDATE workroom_members SET workspace_access_json = ? WHERE room_id = ? AND coworker_id = ?`,
			encoded, roomID, coworkerID,
		); err != nil {
			return protocol.WorkroomSummary{}, fmt.Errorf("update member workspace_access %q: %w", coworkerID, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return protocol.WorkroomSummary{}, fmt.Errorf("commit update workroom: %w", err)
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
