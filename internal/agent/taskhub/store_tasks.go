package taskhub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

func (s *Store) CreateTask(ctx context.Context, t Task) (*Task, error) {
	now := time.Now().Unix()
	if strings.TrimSpace(t.ID) == "" {
		t.ID = "tsk-" + uuid.NewString()[:8]
	}
	if strings.TrimSpace(t.RootID) == "" {
		t.RootID = t.ID
	}
	if strings.TrimSpace(t.Status) == "" {
		t.Status = TaskStatusReady
	}
	if strings.TrimSpace(t.CreatedBy) == "" {
		t.CreatedBy = "owner"
	}
	if t.CreatedAt == 0 {
		t.CreatedAt = now
	}
	t.UpdatedAt = now

	fieldsJSON, err := marshalJSONString(t.Fields, "{}")
	if err != nil {
		return nil, err
	}
	grantJSON, err := marshalJSONString(t.PermissionGrant, "")
	if err != nil {
		return nil, err
	}
	overrideJSON, err := marshalJSONString(t.RuntimeOverride, "")
	if err != nil {
		return nil, err
	}
	depsJSON, err := marshalJSONString(t.DependsOn, "[]")
	if err != nil {
		return nil, err
	}
	delivJSON, err := marshalJSONString(t.Deliverables, "{}")
	if err != nil {
		return nil, err
	}

	if strings.TrimSpace(t.DependsMode) == "" {
		t.DependsMode = DependsModeTask
	}
	if t.ExtraHops < 0 {
		t.ExtraHops = 0
	}
	const insertTaskSQL = `
		INSERT INTO tasks (
			id, root_id, parent_id, hop_count, extra_hops, type, title, project_root, group_id, task_group_id,
			target_bot_id, assigned_bot_id, assigned_cli, status,
			fields_json, body_md, permission_grant_json, runtime_override_json,
			depends_on_json, depends_mode, next_attempt_mode, resume_note, superseded, result_summary, deliverables_json,
			active_run_id, active_session_id, branch_name, created_by, archived, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	insertArgs := []any{
		t.ID, t.RootID, t.ParentID, t.HopCount, t.ExtraHops, t.Type, t.Title, t.ProjectRoot, t.GroupID, t.TaskGroupID,
		t.TargetBotID, t.AssignedBotID, t.AssignedCLI, t.Status,
		fieldsJSON, t.BodyMD, grantJSON, overrideJSON,
		depsJSON, t.DependsMode, t.NextAttemptMode, t.ResumeNote, boolToInt(t.Superseded), t.ResultSummary, delivJSON,
		t.ActiveRunID, t.ActiveSessionID, t.BranchName, t.CreatedBy, boolToInt(t.Archived), t.CreatedAt, t.UpdatedAt,
	}

	if strings.TrimSpace(t.TaskGroupID) != "" {
		tx, txErr := s.db.BeginTx(ctx, nil)
		if txErr != nil {
			return nil, txErr
		}
		defer func() { _ = tx.Rollback() }()

		var tgStatus, tgProjRoot string
		qErr := tx.QueryRowContext(ctx, `SELECT status, project_root FROM task_groups WHERE id = ?`, t.TaskGroupID).Scan(&tgStatus, &tgProjRoot)
		if errors.Is(qErr, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		if qErr != nil {
			return nil, qErr
		}
		if tgStatus == TaskGroupStatusArchived {
			return nil, fmt.Errorf("task group %q is archived: %w", t.TaskGroupID, ErrConflict)
		}
		if tgProjRoot != t.ProjectRoot {
			return nil, fmt.Errorf("task project_root %q does not match task group %q project_root %q: %w", t.ProjectRoot, t.TaskGroupID, tgProjRoot, ErrConflict)
		}
		if t.ParentID == "" && t.Status == TaskStatusStaged && tgStatus != TaskGroupStatusDraft {
			return nil, fmt.Errorf("root staged task requires task group %q in draft status (got %q): %w", t.TaskGroupID, tgStatus, ErrConflict)
		}
		if _, err = tx.ExecContext(ctx, insertTaskSQL, insertArgs...); err != nil {
			return nil, fmt.Errorf("insert task: %w", err)
		}
		if err = tx.Commit(); err != nil {
			return nil, err
		}
		out := t
		return &out, nil
	}

	_, err = s.db.ExecContext(ctx, insertTaskSQL, insertArgs...)
	if err != nil {
		return nil, fmt.Errorf("insert task: %w", err)
	}
	out := t
	return &out, nil
}

func scanTask(scanner interface{ Scan(dest ...any) error }) (Task, error) {
	var (
		t             Task
		fieldsJSON    string
		grantJSON     string
		overrideJSON  string
		depsJSON      string
		delivJSON     string
		supersededInt int
		archivedInt   int
	)
	err := scanner.Scan(
		&t.ID, &t.RootID, &t.ParentID, &t.HopCount, &t.ExtraHops, &t.Type, &t.Title, &t.ProjectRoot, &t.GroupID, &t.TaskGroupID,
		&t.TargetBotID, &t.AssignedBotID, &t.AssignedCLI, &t.Status,
		&fieldsJSON, &t.BodyMD, &grantJSON, &overrideJSON,
		&depsJSON, &t.DependsMode, &t.NextAttemptMode, &t.ResumeNote, &supersededInt, &t.ResultSummary, &delivJSON,
		&t.ActiveRunID, &t.ActiveSessionID, &t.BranchName, &t.CreatedBy, &archivedInt, &t.CreatedAt, &t.UpdatedAt,
	)
	if err != nil {
		return Task{}, err
	}
	t.Superseded = supersededInt != 0
	t.Archived = archivedInt != 0
	if strings.TrimSpace(t.DependsMode) == "" {
		t.DependsMode = DependsModeTask
	}
	if fieldsJSON != "" && fieldsJSON != "{}" {
		_ = json.Unmarshal([]byte(fieldsJSON), &t.Fields)
	}
	if grantJSON != "" {
		var g protocol.TaskPermissionGrant
		if json.Unmarshal([]byte(grantJSON), &g) == nil {
			t.PermissionGrant = &g
		}
	}
	if overrideJSON != "" {
		var o protocol.TaskRuntimeOverride
		if json.Unmarshal([]byte(overrideJSON), &o) == nil {
			t.RuntimeOverride = &o
		}
	}
	if depsJSON != "" && depsJSON != "[]" {
		_ = json.Unmarshal([]byte(depsJSON), &t.DependsOn)
	}
	if delivJSON != "" && delivJSON != "{}" {
		_ = json.Unmarshal([]byte(delivJSON), &t.Deliverables)
	}
	return t, nil
}

const taskSelectCols = `
	id, root_id, parent_id, hop_count, extra_hops, type, title, project_root, group_id, task_group_id,
	target_bot_id, assigned_bot_id, assigned_cli, status,
	fields_json, body_md, permission_grant_json, runtime_override_json,
	depends_on_json, depends_mode, next_attempt_mode, resume_note, superseded, result_summary, deliverables_json,
	active_run_id, active_session_id, branch_name, created_by, archived, created_at, updated_at
`

func (s *Store) GetTask(ctx context.Context, taskID string) (*Task, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE id = ?`, taskID)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func (s *Store) ListTasks(ctx context.Context, f TaskFilter) ([]Task, error) {
	var where []string
	var args []any

	if !f.IncludeArchived {
		where = append(where, "archived = 0")
	}
	switch f.Scope {
	case "global":
		where = append(where, "project_root = ''")
	case "project":
		if f.ProjectRoot != "" {
			where = append(where, "project_root = ?")
			args = append(args, f.ProjectRoot)
		} else {
			where = append(where, "project_root != ''")
		}
	default:
		if f.ProjectRoot != "" {
			where = append(where, "project_root = ?")
			args = append(args, f.ProjectRoot)
		}
	}
	if f.GroupID != "" {
		where = append(where, "group_id = ?")
		args = append(args, f.GroupID)
	}
	if f.TaskGroupID != "" {
		where = append(where, "task_group_id = ?")
		args = append(args, f.TaskGroupID)
	}
	if f.BotID != "" {
		where = append(where, "(assigned_bot_id = ? OR target_bot_id = ?)")
		args = append(args, f.BotID, f.BotID)
	}
	if f.Status != "" {
		where = append(where, "status = ?")
		args = append(args, f.Status)
	}
	if f.RootID != "" {
		where = append(where, "root_id = ?")
		args = append(args, f.RootID)
	}

	query := `SELECT ` + taskSelectCols + ` FROM tasks`
	if len(where) > 0 {
		query += ` WHERE ` + strings.Join(where, " AND ")
	}
	query += ` ORDER BY created_at DESC, id DESC`
	limit := f.Limit
	if limit <= 0 {
		limit = 200
	}
	query += fmt.Sprintf(" LIMIT %d", limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) ListChildren(ctx context.Context, parentID string) ([]Task, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE parent_id = ? ORDER BY created_at ASC`, parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) ListTasksByRoot(ctx context.Context, rootID string) ([]Task, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE root_id = ? ORDER BY created_at ASC`, rootID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ListTasksByGroup returns all tasks belonging to groupID without an artificial row limit.
func (s *Store) ListTasksByGroup(ctx context.Context, groupID string, includeArchived bool) ([]Task, error) {
	query := `SELECT ` + taskSelectCols + ` FROM tasks WHERE task_group_id = ?`
	if !includeArchived {
		query += ` AND archived = 0`
	}
	query += ` ORDER BY created_at DESC, id DESC`
	rows, err := s.db.QueryContext(ctx, query, groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ListRootStagedGroupTasks returns all root staged tasks (parent_id = ” AND status = 'staged')
// belonging to groupID without an artificial row limit.
func (s *Store) ListRootStagedGroupTasks(ctx context.Context, groupID string) ([]Task, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+taskSelectCols+` FROM tasks
		WHERE task_group_id = ? AND parent_id = '' AND status = ?
		ORDER BY created_at ASC, id ASC`,
		groupID, TaskStatusStaged,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// CancelTaskIfNonTerminal atomically cancels taskID only if its current status is not already
// terminal (completed, failed, cancelled). It returns the pre-cancellation task snapshot
// (carrying the exact ActiveRunID/ActiveSessionID at the atomic instant), whether a transition
// occurred, and ErrNotFound if the task does not exist.
func (s *Store) CancelTaskIfNonTerminal(ctx context.Context, taskID string) (*Task, bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE id = ?`, taskID)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, ErrNotFound
	}
	if err != nil {
		return nil, false, err
	}
	if IsTerminalTaskStatus(t.Status) {
		return &t, false, nil
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE tasks SET status = ?, active_run_id = '', updated_at = ?
		WHERE id = ? AND status NOT IN (?, ?, ?)`,
		TaskStatusCancelled, time.Now().Unix(), taskID, TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled,
	); err != nil {
		return nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	return &t, true, nil
}

func (s *Store) UpdateTaskStatus(ctx context.Context, taskID, status string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?`, status, time.Now().Unix(), taskID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// IncrementTaskExtraHops atomically adds delta to tasks.extra_hops and returns the updated value.
func (s *Store) IncrementTaskExtraHops(ctx context.Context, taskID string, delta int) (int, error) {
	if delta <= 0 {
		t, err := s.GetTask(ctx, taskID)
		if err != nil {
			return 0, err
		}
		return t.ExtraHops, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	res, err := tx.ExecContext(ctx,
		`UPDATE tasks SET extra_hops = extra_hops + ?, updated_at = ? WHERE id = ?`,
		delta, time.Now().Unix(), taskID,
	)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return 0, ErrNotFound
	}
	var updated int
	if err := tx.QueryRowContext(ctx, `SELECT extra_hops FROM tasks WHERE id = ?`, taskID).Scan(&updated); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return updated, nil
}

func (s *Store) UpdateTaskResult(ctx context.Context, taskID, status, summary string, deliverables map[string]string) error {
	delivJSON, err := marshalJSONString(deliverables, "{}")
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tasks SET status = ?, result_summary = ?, deliverables_json = ?, updated_at = ? WHERE id = ?`,
		status, summary, delivJSON, time.Now().Unix(), taskID,
	)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) UpdateTaskRunBinding(ctx context.Context, taskID, runID, sessionID, branchName, cli string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE tasks SET active_run_id = ?, active_session_id = ?, branch_name = ?, assigned_cli = ?, updated_at = ? WHERE id = ?`,
		runID, sessionID, branchName, cli, time.Now().Unix(), taskID,
	)
	return err
}
