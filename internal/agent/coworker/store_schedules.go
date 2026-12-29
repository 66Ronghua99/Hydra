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

// ScheduleRecord pairs a protocol.WorkroomSchedule with its internal SQLite
// single-minute deduplication cursor (last_fired_minute).
type ScheduleRecord struct {
	Schedule        protocol.WorkroomSchedule
	LastFiredMinute int64
}

// SchedulePatch updates mutable fields on a stored Workroom schedule when non-nil.
type SchedulePatch struct {
	Name       *string
	CronExpr   *string
	Timezone   *string
	Recipients *[]string
	PromptMD   *string
	Enabled    *bool
	SkipIfBusy *bool
}

// CreateWorkroomSchedule inserts a new Workroom schedule while atomically enforcing
// the per-room schedule cap inside a transaction.
func (s *Store) CreateWorkroomSchedule(rec ScheduleRecord) (ScheduleRecord, error) {
	sch := rec.Schedule
	if err := ValidateRoomID(sch.RoomID); err != nil {
		return ScheduleRecord{}, err
	}
	id := strings.TrimSpace(sch.ID)
	if id == "" {
		rnd, err := randomHex(6)
		if err != nil {
			return ScheduleRecord{}, fmt.Errorf("generate schedule id: %w", err)
		}
		id = "sch-" + rnd
	} else if err := ValidateScheduleID(id); err != nil {
		return ScheduleRecord{}, err
	}
	recips := sch.Recipients
	if recips == nil {
		recips = []string{}
	}
	recipJSON, err := json.Marshal(recips)
	if err != nil {
		return ScheduleRecord{}, fmt.Errorf("marshal schedule recipients: %w", err)
	}

	now := sch.CreatedAt
	if now <= 0 {
		now = time.Now().Unix()
	}
	updatedAt := sch.UpdatedAt
	if updatedAt <= 0 {
		updatedAt = now
	}
	enabledInt := 0
	if sch.Enabled {
		enabledInt = 1
	}
	skipInt := 0
	if sch.SkipIfBusy {
		skipInt = 1
	}
	createdByType := strings.TrimSpace(sch.CreatedByType)
	if createdByType == "" {
		createdByType = SenderTypeOwner
	}
	createdByID := strings.TrimSpace(sch.CreatedByID)
	if createdByID == "" {
		createdByID = SenderTypeOwner
	}

	tx, err := s.db.Begin()
	if err != nil {
		return ScheduleRecord{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var existingCount int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM workroom_schedules WHERE room_id = ?`, sch.RoomID).Scan(&existingCount); err != nil {
		return ScheduleRecord{}, fmt.Errorf("count workroom schedules: %w", err)
	}
	if existingCount >= MaxSchedulesPerWorkroom {
		return ScheduleRecord{}, fmt.Errorf("%w: workroom %q already has the maximum of %d schedules", ErrInvalidInput, sch.RoomID, MaxSchedulesPerWorkroom)
	}

	_, err = tx.Exec(
		`INSERT INTO workroom_schedules (
			id, room_id, name, cron_expr, timezone, recipients_json, prompt_md,
			enabled, skip_if_busy, created_by_type, created_by_id,
			last_fired_minute, last_fired_at, last_status, last_error, run_count,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, sch.RoomID, sch.Name, sch.CronExpr, sch.Timezone, string(recipJSON), sch.PromptMD,
		enabledInt, skipInt, createdByType, createdByID,
		rec.LastFiredMinute, sch.LastFiredAt, sch.LastStatus, sch.LastError, sch.RunCount,
		now, updatedAt,
	)
	if err != nil {
		if isForeignKeyError(err) {
			return ScheduleRecord{}, fmt.Errorf("%w: workroom %q", ErrNotFound, sch.RoomID)
		}
		if isUniqueConstraintError(err) {
			return ScheduleRecord{}, fmt.Errorf("%w: schedule %q already exists", ErrConflict, id)
		}
		return ScheduleRecord{}, fmt.Errorf("insert workroom schedule: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return ScheduleRecord{}, fmt.Errorf("commit create workroom schedule: %w", err)
	}
	return s.GetWorkroomSchedule(sch.RoomID, id)
}

// GetWorkroomSchedule fetches a single schedule strictly scoped to roomID.
func (s *Store) GetWorkroomSchedule(roomID, scheduleID string) (ScheduleRecord, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return ScheduleRecord{}, err
	}
	if err := ValidateScheduleID(scheduleID); err != nil {
		return ScheduleRecord{}, err
	}
	row := s.db.QueryRow(
		`SELECT id, room_id, name, cron_expr, timezone, recipients_json, prompt_md,
		        enabled, skip_if_busy, created_by_type, created_by_id,
		        last_fired_minute, last_fired_at, last_status, last_error, run_count,
		        created_at, updated_at
		 FROM workroom_schedules
		 WHERE id = ? AND room_id = ?`,
		scheduleID, roomID,
	)
	rec, err := scanWorkroomSchedule(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ScheduleRecord{}, fmt.Errorf("%w: schedule %q in workroom %q", ErrNotFound, scheduleID, roomID)
	}
	if err != nil {
		return ScheduleRecord{}, fmt.Errorf("get workroom schedule: %w", err)
	}
	return rec, nil
}

// ListWorkroomSchedules returns all schedules for roomID ordered by creation time ascending.
func (s *Store) ListWorkroomSchedules(roomID string) ([]ScheduleRecord, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(
		`SELECT id, room_id, name, cron_expr, timezone, recipients_json, prompt_md,
		        enabled, skip_if_busy, created_by_type, created_by_id,
		        last_fired_minute, last_fired_at, last_status, last_error, run_count,
		        created_at, updated_at
		 FROM workroom_schedules
		 WHERE room_id = ?
		 ORDER BY created_at ASC, id ASC`,
		roomID,
	)
	if err != nil {
		return nil, fmt.Errorf("list workroom schedules: %w", err)
	}
	defer rows.Close()

	out := make([]ScheduleRecord, 0)
	for rows.Next() {
		rec, err := scanWorkroomSchedule(rows)
		if err != nil {
			return nil, fmt.Errorf("scan workroom schedule: %w", err)
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate workroom schedules: %w", err)
	}
	return out, nil
}

// ListEnabledWorkroomSchedules returns all enabled schedules across all rooms.
func (s *Store) ListEnabledWorkroomSchedules() ([]ScheduleRecord, error) {
	rows, err := s.db.Query(
		`SELECT id, room_id, name, cron_expr, timezone, recipients_json, prompt_md,
		        enabled, skip_if_busy, created_by_type, created_by_id,
		        last_fired_minute, last_fired_at, last_status, last_error, run_count,
		        created_at, updated_at
		 FROM workroom_schedules
		 WHERE enabled = 1
		 ORDER BY room_id ASC, created_at ASC, id ASC`,
	)
	if err != nil {
		return nil, fmt.Errorf("list enabled workroom schedules: %w", err)
	}
	defer rows.Close()

	out := make([]ScheduleRecord, 0)
	for rows.Next() {
		rec, err := scanWorkroomSchedule(rows)
		if err != nil {
			return nil, fmt.Errorf("scan enabled workroom schedule: %w", err)
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate enabled workroom schedules: %w", err)
	}
	return out, nil
}

// UpdateWorkroomSchedule applies non-nil patch fields to a schedule strictly scoped to roomID.
func (s *Store) UpdateWorkroomSchedule(roomID, scheduleID string, patch SchedulePatch, updatedAt int64) (ScheduleRecord, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return ScheduleRecord{}, err
	}
	if err := ValidateScheduleID(scheduleID); err != nil {
		return ScheduleRecord{}, err
	}
	if updatedAt <= 0 {
		updatedAt = time.Now().Unix()
	}

	clauses := make([]string, 0, 8)
	args := make([]any, 0, 10)
	if patch.Name != nil {
		clauses = append(clauses, "name = ?")
		args = append(args, *patch.Name)
	}
	if patch.CronExpr != nil {
		clauses = append(clauses, "cron_expr = ?")
		args = append(args, *patch.CronExpr)
	}
	if patch.Timezone != nil {
		clauses = append(clauses, "timezone = ?")
		args = append(args, *patch.Timezone)
	}
	if patch.Recipients != nil {
		recips := *patch.Recipients
		if recips == nil {
			recips = []string{}
		}
		b, err := json.Marshal(recips)
		if err != nil {
			return ScheduleRecord{}, fmt.Errorf("marshal schedule recipients: %w", err)
		}
		clauses = append(clauses, "recipients_json = ?")
		args = append(args, string(b))
	}
	if patch.PromptMD != nil {
		clauses = append(clauses, "prompt_md = ?")
		args = append(args, *patch.PromptMD)
	}
	if patch.Enabled != nil {
		v := 0
		if *patch.Enabled {
			v = 1
		}
		clauses = append(clauses, "enabled = ?")
		args = append(args, v)
	}
	if patch.SkipIfBusy != nil {
		v := 0
		if *patch.SkipIfBusy {
			v = 1
		}
		clauses = append(clauses, "skip_if_busy = ?")
		args = append(args, v)
	}
	if len(clauses) == 0 {
		return s.GetWorkroomSchedule(roomID, scheduleID)
	}

	clauses = append(clauses, "updated_at = ?")
	args = append(args, updatedAt, scheduleID, roomID)

	res, err := s.db.Exec(
		`UPDATE workroom_schedules SET `+strings.Join(clauses, ", ")+` WHERE id = ? AND room_id = ?`,
		args...,
	)
	if err != nil {
		return ScheduleRecord{}, fmt.Errorf("update workroom schedule: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ScheduleRecord{}, fmt.Errorf("%w: schedule %q in workroom %q", ErrNotFound, scheduleID, roomID)
	}
	return s.GetWorkroomSchedule(roomID, scheduleID)
}

// DeleteWorkroomSchedule deletes a schedule strictly scoped to roomID and returns the deleted record.
func (s *Store) DeleteWorkroomSchedule(roomID, scheduleID string) (ScheduleRecord, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return ScheduleRecord{}, err
	}
	if err := ValidateScheduleID(scheduleID); err != nil {
		return ScheduleRecord{}, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return ScheduleRecord{}, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRow(
		`SELECT id, room_id, name, cron_expr, timezone, recipients_json, prompt_md,
		        enabled, skip_if_busy, created_by_type, created_by_id,
		        last_fired_minute, last_fired_at, last_status, last_error, run_count,
		        created_at, updated_at
		 FROM workroom_schedules
		 WHERE id = ? AND room_id = ?`,
		scheduleID, roomID,
	)
	existing, err := scanWorkroomSchedule(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ScheduleRecord{}, fmt.Errorf("%w: schedule %q in workroom %q", ErrNotFound, scheduleID, roomID)
	}
	if err != nil {
		return ScheduleRecord{}, fmt.Errorf("load schedule for delete: %w", err)
	}

	res, err := tx.Exec(`DELETE FROM workroom_schedules WHERE id = ? AND room_id = ?`, scheduleID, roomID)
	if err != nil {
		return ScheduleRecord{}, fmt.Errorf("delete workroom schedule: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ScheduleRecord{}, fmt.Errorf("%w: schedule %q in workroom %q", ErrNotFound, scheduleID, roomID)
	}
	if err := tx.Commit(); err != nil {
		return ScheduleRecord{}, fmt.Errorf("commit delete workroom schedule: %w", err)
	}
	return existing, nil
}

// ClaimScheduleMinute atomically claims a UTC minute slot for an enabled schedule,
// preventing duplicate execution across concurrent ticks or daemon restarts.
func (s *Store) ClaimScheduleMinute(scheduleID string, nowMinute int64) (bool, error) {
	res, err := s.db.Exec(
		`UPDATE workroom_schedules
		 SET last_fired_minute = ?
		 WHERE id = ? AND enabled = 1 AND last_fired_minute < ?`,
		nowMinute, scheduleID, nowMinute,
	)
	if err != nil {
		return false, fmt.Errorf("claim schedule minute: %w", err)
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// RecordScheduleOutcome persists the execution status, optional error, and (when
// incrementRunCount is true) updates last_fired_at and increments run_count without
// touching last_fired_minute.
func (s *Store) RecordScheduleOutcome(scheduleID string, nowUnix int64, status, lastErr string, incrementRunCount bool) error {
	if nowUnix <= 0 {
		nowUnix = time.Now().Unix()
	}
	if incrementRunCount {
		_, err := s.db.Exec(
			`UPDATE workroom_schedules
			 SET last_fired_at = ?, last_status = ?, last_error = ?, run_count = run_count + 1, updated_at = ?
			 WHERE id = ?`,
			nowUnix, status, lastErr, nowUnix, scheduleID,
		)
		return err
	}
	_, err := s.db.Exec(
		`UPDATE workroom_schedules
		 SET last_status = ?, last_error = ?, updated_at = ?
		 WHERE id = ?`,
		status, lastErr, nowUnix, scheduleID,
	)
	return err
}

func scanWorkroomSchedule(sc rowScanner) (ScheduleRecord, error) {
	var (
		rec        ScheduleRecord
		recipJSON  string
		enabledInt int
		skipInt    int
	)
	if err := sc.Scan(
		&rec.Schedule.ID,
		&rec.Schedule.RoomID,
		&rec.Schedule.Name,
		&rec.Schedule.CronExpr,
		&rec.Schedule.Timezone,
		&recipJSON,
		&rec.Schedule.PromptMD,
		&enabledInt,
		&skipInt,
		&rec.Schedule.CreatedByType,
		&rec.Schedule.CreatedByID,
		&rec.LastFiredMinute,
		&rec.Schedule.LastFiredAt,
		&rec.Schedule.LastStatus,
		&rec.Schedule.LastError,
		&rec.Schedule.RunCount,
		&rec.Schedule.CreatedAt,
		&rec.Schedule.UpdatedAt,
	); err != nil {
		return ScheduleRecord{}, err
	}
	rec.Schedule.Enabled = enabledInt != 0
	rec.Schedule.SkipIfBusy = skipInt != 0
	if recipJSON != "" {
		if err := json.Unmarshal([]byte(recipJSON), &rec.Schedule.Recipients); err != nil {
			return ScheduleRecord{}, fmt.Errorf("unmarshal schedule recipients_json: %w", err)
		}
	}
	if rec.Schedule.Recipients == nil {
		rec.Schedule.Recipients = []string{}
	}
	return rec, nil
}
