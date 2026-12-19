package taskhub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

func scanTaskGroup(scanner interface{ Scan(dest ...any) error }) (TaskGroup, error) {
	var (
		g             TaskGroup
		contextJSON   string
		botLimitsJSON string
	)
	err := scanner.Scan(
		&g.ID, &g.ProjectRoot, &g.Title, &g.Description, &g.Status,
		&contextJSON, &botLimitsJSON, &g.CreatedBy, &g.CreatedAt, &g.UpdatedAt,
	)
	if err != nil {
		return TaskGroup{}, err
	}
	if contextJSON != "" && contextJSON != "{}" {
		_ = json.Unmarshal([]byte(contextJSON), &g.Context)
	}
	if botLimitsJSON != "" && botLimitsJSON != "{}" {
		_ = json.Unmarshal([]byte(botLimitsJSON), &g.BotLimits)
	}
	return g, nil
}

const taskGroupSelectCols = `
	id, project_root, title, description, status, context_json, bot_limits_json, created_by, created_at, updated_at
`

func validateBotLimits(limits map[string]int) error {
	for botID, lim := range limits {
		if strings.TrimSpace(botID) == "" {
			return fmt.Errorf("bot_limits key must not be empty")
		}
		if lim < 0 {
			return fmt.Errorf("bot_limits[%q] must be >= 0 (got %d)", botID, lim)
		}
	}
	return nil
}

func (s *Store) CreateTaskGroup(ctx context.Context, g TaskGroup) (*TaskGroup, error) {
	now := time.Now().Unix()
	if strings.TrimSpace(g.ID) == "" {
		g.ID = "tg-" + uuid.NewString()[:8]
	}
	if strings.TrimSpace(g.Title) == "" {
		return nil, fmt.Errorf("task group title must not be empty")
	}
	if strings.TrimSpace(g.Status) == "" {
		g.Status = TaskGroupStatusActive
	}
	if !IsValidTaskGroupStatus(g.Status) {
		return nil, fmt.Errorf("invalid task group status %q", g.Status)
	}
	if err := validateBotLimits(g.BotLimits); err != nil {
		return nil, err
	}
	if strings.TrimSpace(g.CreatedBy) == "" {
		g.CreatedBy = "owner"
	}
	if g.CreatedAt == 0 {
		g.CreatedAt = now
	}
	g.UpdatedAt = now

	ctxJSON, err := marshalJSONString(g.Context, "{}")
	if err != nil {
		return nil, err
	}
	limitsJSON, err := marshalJSONString(g.BotLimits, "{}")
	if err != nil {
		return nil, err
	}

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO task_groups (
			id, project_root, title, description, status, context_json, bot_limits_json, created_by, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		g.ID, g.ProjectRoot, g.Title, g.Description, g.Status, ctxJSON, limitsJSON, g.CreatedBy, g.CreatedAt, g.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("insert task group: %w", err)
	}
	out := g
	return &out, nil
}

func (s *Store) GetTaskGroup(ctx context.Context, groupID string) (*TaskGroup, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+taskGroupSelectCols+` FROM task_groups WHERE id = ?`, groupID)
	g, err := scanTaskGroup(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &g, nil
}

func (s *Store) ListTaskGroups(ctx context.Context, f TaskGroupFilter) ([]TaskGroup, error) {
	var where []string
	var args []any

	if !f.IncludeArchived && f.Status != TaskGroupStatusArchived {
		where = append(where, "status != ?")
		args = append(args, TaskGroupStatusArchived)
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
	if f.Status != "" {
		where = append(where, "status = ?")
		args = append(args, f.Status)
	}

	query := `SELECT ` + taskGroupSelectCols + ` FROM task_groups`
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

	out := make([]TaskGroup, 0)
	for rows.Next() {
		g, err := scanTaskGroup(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) UpdateTaskGroup(ctx context.Context, g TaskGroup) (*TaskGroup, error) {
	return s.TransitionTaskGroupStatus(ctx, g.ID, nil, TaskGroupUpdate{
		Title:       g.Title,
		Description: g.Description,
		Status:      g.Status,
		Context:     g.Context,
		BotLimits:   g.BotLimits,
	})
}

type TaskGroupUpdate struct {
	Title       string
	Description string
	Status      string
	Context     map[string]any
	BotLimits   map[string]int
}

func statusInList(status string, allowed []string) bool {
	for _, a := range allowed {
		if status == a {
			return true
		}
	}
	return false
}

// TransitionTaskGroupStatus atomically verifies the task group's current status is in allowedFrom
// (if non-empty) and applies the requested fields inside a single SQLite transaction.
func (s *Store) TransitionTaskGroupStatus(
	ctx context.Context,
	groupID string,
	allowedFrom []string,
	patch TaskGroupUpdate,
) (*TaskGroup, error) {
	if strings.TrimSpace(groupID) == "" {
		return nil, fmt.Errorf("task group id is required")
	}
	if patch.Status != "" && !IsValidTaskGroupStatus(patch.Status) {
		return nil, fmt.Errorf("invalid task group status %q", patch.Status)
	}
	if patch.BotLimits != nil {
		if err := validateBotLimits(patch.BotLimits); err != nil {
			return nil, err
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+taskGroupSelectCols+` FROM task_groups WHERE id = ?`, groupID)
	existing, err := scanTaskGroup(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if len(allowedFrom) > 0 && !statusInList(existing.Status, allowedFrom) {
		return nil, fmt.Errorf("task group %q is in status %q: %w", existing.ID, existing.Status, ErrConflict)
	}

	if strings.TrimSpace(patch.Title) != "" {
		existing.Title = patch.Title
	}
	if patch.Description != "" {
		existing.Description = patch.Description
	}
	if patch.Status != "" {
		existing.Status = patch.Status
	}
	if patch.Context != nil {
		existing.Context = patch.Context
	}
	if patch.BotLimits != nil {
		existing.BotLimits = patch.BotLimits
	}
	existing.UpdatedAt = time.Now().Unix()

	ctxJSON, err := marshalJSONString(existing.Context, "{}")
	if err != nil {
		return nil, err
	}
	limitsJSON, err := marshalJSONString(existing.BotLimits, "{}")
	if err != nil {
		return nil, err
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE task_groups
		SET title = ?, description = ?, status = ?, context_json = ?, bot_limits_json = ?, updated_at = ?
		WHERE id = ?`,
		existing.Title, existing.Description, existing.Status, ctxJSON, limitsJSON, existing.UpdatedAt, existing.ID,
	); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &existing, nil
}

// ActivateTaskGroupAndPromote atomically verifies the task group is in allowedFrom, verifies the
// exact set of root staged task IDs (when expectedTaskIDs != nil), transitions the group to active
// (optionally updating botLimits), and promotes those root staged tasks to ready in a single tx.
func (s *Store) ActivateTaskGroupAndPromote(
	ctx context.Context,
	groupID string,
	allowedFrom []string,
	botLimits map[string]int,
	expectedTaskIDs []string,
	requireNonEmpty bool,
) (*TaskGroup, []Task, error) {
	if strings.TrimSpace(groupID) == "" {
		return nil, nil, fmt.Errorf("task group id is required")
	}
	if botLimits != nil {
		if err := validateBotLimits(botLimits); err != nil {
			return nil, nil, err
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+taskGroupSelectCols+` FROM task_groups WHERE id = ?`, groupID)
	existing, err := scanTaskGroup(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, ErrNotFound
	}
	if err != nil {
		return nil, nil, err
	}
	if len(allowedFrom) > 0 && !statusInList(existing.Status, allowedFrom) {
		return nil, nil, fmt.Errorf("task group %q is in status %q: %w", existing.ID, existing.Status, ErrConflict)
	}

	rows, err := tx.QueryContext(ctx, `
		SELECT `+taskSelectCols+` FROM tasks
		WHERE task_group_id = ? AND parent_id = '' AND status = ?
		ORDER BY created_at ASC, id ASC`,
		groupID, TaskStatusStaged,
	)
	if err != nil {
		return nil, nil, err
	}
	staged := make([]Task, 0)
	for rows.Next() {
		t, sErr := scanTask(rows)
		if sErr != nil {
			_ = rows.Close()
			return nil, nil, sErr
		}
		staged = append(staged, t)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	if requireNonEmpty && len(staged) == 0 {
		return nil, nil, fmt.Errorf("task group %q has no staged tasks to promote: %w", existing.ID, ErrConflict)
	}
	if expectedTaskIDs != nil {
		expectedSet := make(map[string]bool, len(expectedTaskIDs))
		for _, id := range expectedTaskIDs {
			expectedSet[id] = true
		}
		if len(staged) != len(expectedSet) {
			return nil, nil, fmt.Errorf("task group %q staged task set changed concurrently (expected %d, found %d): %w", existing.ID, len(expectedSet), len(staged), ErrConflict)
		}
		for _, t := range staged {
			if !expectedSet[t.ID] {
				return nil, nil, fmt.Errorf("task group %q contains uninspected staged task %q: %w", existing.ID, t.ID, ErrConflict)
			}
		}
	}

	now := time.Now().Unix()
	existing.Status = TaskGroupStatusActive
	if botLimits != nil {
		existing.BotLimits = botLimits
	}
	existing.UpdatedAt = now
	limitsJSON, err := marshalJSONString(existing.BotLimits, "{}")
	if err != nil {
		return nil, nil, err
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE task_groups SET status = ?, bot_limits_json = ?, updated_at = ?
		WHERE id = ?`,
		existing.Status, limitsJSON, existing.UpdatedAt, existing.ID,
	); err != nil {
		return nil, nil, err
	}

	if len(staged) > 0 {
		res, err := tx.ExecContext(ctx, `
			UPDATE tasks SET status = ?, updated_at = ?
			WHERE task_group_id = ? AND parent_id = '' AND status = ?`,
			TaskStatusReady, now, groupID, TaskStatusStaged,
		)
		if err != nil {
			return nil, nil, err
		}
		if affected, _ := res.RowsAffected(); affected != int64(len(staged)) {
			return nil, nil, fmt.Errorf("task group %q promoted %d of %d expected tasks: %w", existing.ID, affected, len(staged), ErrConflict)
		}
		for i := range staged {
			staged[i].Status = TaskStatusReady
			staged[i].UpdatedAt = now
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	return &existing, staged, nil
}

// ArchiveTaskGroup atomically verifies the task group exists, matches allowedFrom (if non-empty),
// has zero non-terminal member tasks, transitions the group to archived, and cascade-archives
// all unarchived terminal member tasks in the same transaction.
func (s *Store) ArchiveTaskGroup(ctx context.Context, groupID string, allowedFrom []string) (*TaskGroup, error) {
	if strings.TrimSpace(groupID) == "" {
		return nil, fmt.Errorf("task group id is required")
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+taskGroupSelectCols+` FROM task_groups WHERE id = ?`, groupID)
	existing, err := scanTaskGroup(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if len(allowedFrom) > 0 && !statusInList(existing.Status, allowedFrom) {
		return nil, fmt.Errorf("task group %q is in status %q: %w", existing.ID, existing.Status, ErrConflict)
	}

	var nonTerminalCount int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM tasks
		WHERE task_group_id = ? AND status NOT IN (?, ?, ?)`,
		groupID, TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled,
	).Scan(&nonTerminalCount); err != nil {
		return nil, err
	}
	if nonTerminalCount > 0 {
		return nil, ErrGroupBusy
	}

	existing.Status = TaskGroupStatusArchived
	existing.UpdatedAt = time.Now().Unix()
	if _, err := tx.ExecContext(ctx, `
		UPDATE task_groups SET status = ?, updated_at = ?
		WHERE id = ?`,
		existing.Status, existing.UpdatedAt, existing.ID,
	); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE tasks SET archived = 1, updated_at = ?
		WHERE task_group_id = ? AND archived = 0 AND status IN (?, ?, ?)`,
		existing.UpdatedAt, existing.ID,
		TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled,
	); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &existing, nil
}

// PromoteDraftGroupTasks atomically promotes only root staged tasks belonging to groupID
// (WHERE task_group_id = ? AND parent_id = ” AND status = 'staged') to ready, strictly
// isolating them from bot-emitted staged child tasks (parent_id != ”).
func (s *Store) PromoteDraftGroupTasks(ctx context.Context, groupID string) ([]Task, error) {
	if strings.TrimSpace(groupID) == "" {
		return nil, fmt.Errorf("task group id is required")
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `
		SELECT `+taskSelectCols+` FROM tasks
		WHERE task_group_id = ? AND parent_id = '' AND status = ?
		ORDER BY created_at ASC, id ASC`,
		groupID, TaskStatusStaged,
	)
	if err != nil {
		return nil, err
	}
	staged := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			_ = rows.Close()
			return nil, err
		}
		staged = append(staged, t)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	now := time.Now().Unix()
	if len(staged) > 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE tasks SET status = ?, updated_at = ?
			WHERE task_group_id = ? AND parent_id = '' AND status = ?`,
			TaskStatusReady, now, groupID, TaskStatusStaged,
		); err != nil {
			return nil, err
		}
		for i := range staged {
			staged[i].Status = TaskStatusReady
			staged[i].UpdatedAt = now
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return staged, nil
}
