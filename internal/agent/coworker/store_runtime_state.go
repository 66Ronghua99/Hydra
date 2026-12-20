package coworker

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// WorkroomRuntimeState stores internal orchestration flags for a Workroom.
type WorkroomRuntimeState struct {
	WatchdogNudged      bool
	SoftEscalatedAtTurn int
}

// MemberRuntimeState stores internal orchestration state for a Workroom member.
type MemberRuntimeState struct {
	BootstrapSent          bool
	PendingRefreshSummary  string
	PendingRefreshContinue string
}

// GetWorkroomRuntimeState reads durable watchdog and soft-escalation state for a Workroom.
func (s *Store) GetWorkroomRuntimeState(roomID string) (WorkroomRuntimeState, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return WorkroomRuntimeState{}, err
	}
	var (
		watchdog int
		softTurn int
	)
	err := s.db.QueryRow(
		`SELECT watchdog_nudged, soft_escalated_at_turn FROM workrooms WHERE id = ?`,
		roomID,
	).Scan(&watchdog, &softTurn)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkroomRuntimeState{}, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	if err != nil {
		return WorkroomRuntimeState{}, fmt.Errorf("get workroom runtime state: %w", err)
	}
	return WorkroomRuntimeState{
		WatchdogNudged:      watchdog != 0,
		SoftEscalatedAtTurn: softTurn,
	}, nil
}

// UpdateWorkroomRuntimeState updates durable watchdog and/or soft-escalation state for a Workroom.
func (s *Store) UpdateWorkroomRuntimeState(roomID string, watchdogNudged *bool, softEscalatedAtTurn *int) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	setClauses := make([]string, 0, 2)
	args := make([]any, 0, 3)
	if watchdogNudged != nil {
		v := 0
		if *watchdogNudged {
			v = 1
		}
		setClauses = append(setClauses, "watchdog_nudged = ?")
		args = append(args, v)
	}
	if softEscalatedAtTurn != nil {
		setClauses = append(setClauses, "soft_escalated_at_turn = ?")
		args = append(args, *softEscalatedAtTurn)
	}
	if len(setClauses) == 0 {
		return nil
	}
	args = append(args, roomID)
	res, err := s.db.Exec(
		`UPDATE workrooms SET `+strings.Join(setClauses, ", ")+` WHERE id = ?`,
		args...,
	)
	if err != nil {
		return fmt.Errorf("update workroom runtime state: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	return nil
}

// IncrementAutonomousTurns atomically increments autonomous_turns_since_owner and returns the new value.
func (s *Store) IncrementAutonomousTurns(roomID string) (int, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`UPDATE workrooms SET autonomous_turns_since_owner = autonomous_turns_since_owner + 1, updated_at = ? WHERE id = ?`,
		time.Now().Unix(), roomID,
	)
	if err != nil {
		return 0, fmt.Errorf("increment autonomous turns: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return 0, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}
	var turns int
	if err := tx.QueryRow(`SELECT autonomous_turns_since_owner FROM workrooms WHERE id = ?`, roomID).Scan(&turns); err != nil {
		return 0, fmt.Errorf("read autonomous turns: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return turns, nil
}

// TransitionRoomToHardFuse atomically transitions an active workroom to paused/hard_fuse.
// Returns transitioned=true only for the caller that performed the active -> paused transition,
// preventing duplicate notices and notifications under concurrent deliveries.
func (s *Store) TransitionRoomToHardFuse(roomID string) (protocol.WorkroomSummary, bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomSummary{}, false, err
	}
	res, err := s.db.Exec(
		`UPDATE workrooms
		 SET status = ?, pause_reason = ?, needs_owner_attention = 1, updated_at = ?
		 WHERE id = ? AND status = ?`,
		WorkroomStatusPaused, PauseReasonHardFuse, time.Now().Unix(), roomID, WorkroomStatusActive,
	)
	if err != nil {
		return protocol.WorkroomSummary{}, false, fmt.Errorf("transition workroom to hard fuse: %w", err)
	}
	n, _ := res.RowsAffected()
	room, err := s.GetWorkroom(roomID)
	if err != nil {
		return protocol.WorkroomSummary{}, false, err
	}
	return room, n > 0, nil
}

// TryMarkSoftEscalated atomically advances soft_escalated_at_turn to turn if turn is
// strictly greater than the recorded value, returning true only for the winning caller.
func (s *Store) TryMarkSoftEscalated(roomID string, turn int) (bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return false, err
	}
	res, err := s.db.Exec(
		`UPDATE workrooms
		 SET soft_escalated_at_turn = ?
		 WHERE id = ? AND soft_escalated_at_turn < ?`,
		turn, roomID, turn,
	)
	if err != nil {
		return false, fmt.Errorf("mark soft escalated: %w", err)
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// GetMemberRuntimeState reads durable bootstrap and deferred-refresh state for a member.
func (s *Store) GetMemberRuntimeState(roomID, coworkerID string) (MemberRuntimeState, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return MemberRuntimeState{}, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return MemberRuntimeState{}, err
	}
	var (
		boot int
		st   MemberRuntimeState
	)
	err := s.db.QueryRow(
		`SELECT bootstrap_sent, pending_refresh_summary, pending_refresh_continue
		 FROM workroom_members WHERE room_id = ? AND coworker_id = ?`,
		roomID, coworkerID,
	).Scan(&boot, &st.PendingRefreshSummary, &st.PendingRefreshContinue)
	if errors.Is(err, sql.ErrNoRows) {
		return MemberRuntimeState{}, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}
	if err != nil {
		return MemberRuntimeState{}, fmt.Errorf("get member runtime state: %w", err)
	}
	st.BootstrapSent = boot != 0
	return st, nil
}

// UpdateMemberRuntimeState updates durable bootstrap and/or deferred-refresh fields for a member.
func (s *Store) UpdateMemberRuntimeState(roomID, coworkerID string, bootstrapSent *bool, pendingSummary, pendingContinue *string) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return err
	}
	setClauses := make([]string, 0, 3)
	args := make([]any, 0, 5)
	if bootstrapSent != nil {
		v := 0
		if *bootstrapSent {
			v = 1
		}
		setClauses = append(setClauses, "bootstrap_sent = ?")
		args = append(args, v)
	}
	if pendingSummary != nil {
		setClauses = append(setClauses, "pending_refresh_summary = ?")
		args = append(args, *pendingSummary)
	}
	if pendingContinue != nil {
		setClauses = append(setClauses, "pending_refresh_continue = ?")
		args = append(args, *pendingContinue)
	}
	if len(setClauses) == 0 {
		return nil
	}
	args = append(args, roomID, coworkerID)
	res, err := s.db.Exec(
		`UPDATE workroom_members SET `+strings.Join(setClauses, ", ")+` WHERE room_id = ? AND coworker_id = ?`,
		args...,
	)
	if err != nil {
		return fmt.Errorf("update member runtime state: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}
	return nil
}
