package taskhub

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (s *Store) UpsertBotTrust(ctx context.Context, rec BotTrustRecord) error {
	if rec.TrustedAt == 0 {
		rec.TrustedAt = time.Now().Unix()
	}
	if rec.TrustedBy == "" {
		rec.TrustedBy = "owner"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO bot_trust (scope_root, bot_id, trusted_hash, enabled, trusted_by, trusted_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(scope_root, bot_id) DO UPDATE SET
			trusted_hash = excluded.trusted_hash,
			enabled = excluded.enabled,
			trusted_by = excluded.trusted_by,
			trusted_at = excluded.trusted_at`,
		rec.ScopeRoot, rec.BotID, rec.TrustedHash, boolToInt(rec.Enabled), rec.TrustedBy, rec.TrustedAt,
	)
	return err
}

func (s *Store) SetBotEnabled(ctx context.Context, scopeRoot, botID string, enabled bool) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE bot_trust SET enabled = ? WHERE scope_root = ? AND bot_id = ?`,
		boolToInt(enabled), scopeRoot, botID,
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

func (s *Store) GetBotTrust(ctx context.Context, scopeRoot, botID string) (*BotTrustRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT scope_root, bot_id, trusted_hash, enabled, trusted_by, trusted_at
		FROM bot_trust WHERE scope_root = ? AND bot_id = ?`, scopeRoot, botID)
	var (
		rec        BotTrustRecord
		enabledInt int
	)
	err := row.Scan(&rec.ScopeRoot, &rec.BotID, &rec.TrustedHash, &enabledInt, &rec.TrustedBy, &rec.TrustedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	rec.Enabled = enabledInt != 0
	return &rec, nil
}

// DeleteBotTrust removes a bot_trust row (used for atomic rollback when a multi-step
// draft Apply fails after partially writing trust records).
func (s *Store) DeleteBotTrust(ctx context.Context, scopeRoot, botID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM bot_trust WHERE scope_root = ? AND bot_id = ?`, scopeRoot, botID)
	return err
}

// DeleteTask removes a task row (cascading events/asks/runs). Used strictly for rolling back
// freshly created unstarted draft Apply tasks when a later step fails.
func (s *Store) DeleteTask(ctx context.Context, taskID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM tasks WHERE id = ?`, taskID)
	return err
}

// DeleteTaskGroup removes a task_groups row. Used strictly for rolling back a freshly created
// draft TaskGroup when subtask creation, trust, or activation fails.
func (s *Store) DeleteTaskGroup(ctx context.Context, groupID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM task_groups WHERE id = ?`, groupID)
	return err
}

func (s *Store) ListReadyProjectRoots(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT project_root
		FROM tasks
		WHERE archived = 0 AND status = ?
		ORDER BY project_root ASC`, TaskStatusReady)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]string, 0, 4)
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) ListKnownProjectRoots(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT project_root FROM (
			SELECT project_root FROM tasks WHERE project_root != ''
			UNION
			SELECT scope_root AS project_root FROM bot_trust WHERE scope_root != ''
			UNION
			SELECT project_root FROM task_groups WHERE project_root != ''
		) ORDER BY project_root ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]string, 0)
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) GetCronCursor(ctx context.Context, scopeRoot, botID, triggerID string) (*CronCursor, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT scope_root, bot_id, trigger_id, last_fired_at, last_task_id
		FROM cron_cursors WHERE scope_root = ? AND bot_id = ? AND trigger_id = ?`,
		scopeRoot, botID, triggerID)
	var c CronCursor
	err := row.Scan(&c.ScopeRoot, &c.BotID, &c.TriggerID, &c.LastFiredAt, &c.LastTaskID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (s *Store) UpsertCronCursor(ctx context.Context, c CronCursor) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cron_cursors (scope_root, bot_id, trigger_id, last_fired_at, last_task_id)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(scope_root, bot_id, trigger_id) DO UPDATE SET
			last_fired_at = excluded.last_fired_at,
			last_task_id = excluded.last_task_id`,
		c.ScopeRoot, c.BotID, c.TriggerID, c.LastFiredAt, c.LastTaskID,
	)
	return err
}

func (s *Store) RecoverInterruptedRuns(ctx context.Context) ([]TaskRun, error) {
	return s.RecoverInterruptedRunsExcept(ctx, nil)
}

func (s *Store) RecoverInterruptedRunsExcept(ctx context.Context, keepRunIDs map[string]bool) ([]TaskRun, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `
		SELECT `+taskRunSelectCols+`
		FROM task_runs WHERE status = ?`, RunStatusRunning)
	if err != nil {
		return nil, err
	}
	stale := make([]TaskRun, 0)
	keptTasks := make(map[string]bool)
	for rows.Next() {
		r, err := scanTaskRun(rows)
		if err != nil {
			_ = rows.Close()
			return nil, err
		}
		if keepRunIDs[r.ID] {
			keptTasks[r.TaskID] = true
			continue
		}
		stale = append(stale, r)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	now := time.Now().Unix()
	for i := range stale {
		stale[i].Status = RunStatusInterrupted
		stale[i].ErrorMsg = "agent-server restarted mid-run"
		stale[i].FinishedAt = now
		if _, err := tx.ExecContext(ctx, `UPDATE task_runs SET status = ?, error_msg = ?, finished_at = ? WHERE id = ?`,
			stale[i].Status, stale[i].ErrorMsg, now, stale[i].ID); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM task_run_locks WHERE run_id = ?`, stale[i].ID); err != nil {
			return nil, err
		}
		if !keptTasks[stale[i].TaskID] {
			if _, err := tx.ExecContext(ctx, `UPDATE tasks SET status = ?, active_run_id = '', updated_at = ? WHERE id = ? AND status IN (?, ?)`,
				TaskStatusFailed, now, stale[i].TaskID, TaskStatusRunning, TaskStatusGateChecking); err != nil {
				return nil, err
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return stale, nil
}

func (s *Store) ListWorktreeRecords(ctx context.Context, projectRoot string) ([]protocol.WorktreeInfo, error) {
	query := `
		SELECT r.task_id, t.title, t.status, r.bot_id, t.project_root, r.worktree_path, r.branch_name, r.started_at
		FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE r.worktree_path != ''`
	args := make([]any, 0, 1)
	if projectRoot != "" {
		query += ` AND t.project_root = ?`
		args = append(args, projectRoot)
	}
	// Prefer non-inherited owner runs first so child inherit_worktree runs do not mask owner metadata.
	query += ` ORDER BY r.worktree_inherited ASC, r.started_at DESC`

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := make(map[string]bool)
	out := make([]protocol.WorktreeInfo, 0)
	for rows.Next() {
		var w protocol.WorktreeInfo
		if err := rows.Scan(&w.TaskID, &w.TaskTitle, &w.TaskStatus, &w.BotID, &w.ProjectRoot, &w.WorktreePath, &w.BranchName, &w.CreatedAt); err != nil {
			return nil, err
		}
		if seen[w.WorktreePath] {
			continue
		}
		seen[w.WorktreePath] = true
		_, statErr := os.Stat(w.WorktreePath)
		w.ExistsOnDisk = statErr == nil
		out = append(out, w)
	}
	return out, rows.Err()
}

func (s *Store) GetMetrics(ctx context.Context, machineID, projectRoot string, windowHours int) (*protocol.TaskMetricsResponse, error) {
	since := int64(0)
	if windowHours > 0 {
		since = time.Now().Add(-time.Duration(windowHours) * time.Hour).Unix()
	}
	resp := &protocol.TaskMetricsResponse{
		MachineID:   machineID,
		ProjectRoot: projectRoot,
		ByBot:       make(map[string]int),
		ByStatus:    make(map[string]int),
	}

	where := []string{"1=1"}
	args := make([]any, 0, 2)
	if projectRoot != "" {
		where = append(where, "project_root = ?")
		args = append(args, projectRoot)
	}
	if since > 0 {
		where = append(where, "created_at >= ?")
		args = append(args, since)
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT status, assigned_bot_id, archived, COUNT(*)
		FROM tasks
		WHERE `+strings.Join(where, " AND ")+`
		GROUP BY status, assigned_bot_id, archived`, args...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var status, botID string
		var archived, cnt int
		if err := rows.Scan(&status, &botID, &archived, &cnt); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if archived != 0 {
			resp.ArchivedCount += cnt
			continue
		}
		resp.TotalTasks += cnt
		resp.ByStatus[status] += cnt
		if botID != "" {
			resp.ByBot[botID] += cnt
		}
		switch status {
		case TaskStatusCompleted:
			resp.CompletedTasks += cnt
		case TaskStatusFailed:
			resp.FailedTasks += cnt
		case TaskStatusCancelled:
			resp.CancelledTasks += cnt
		case TaskStatusRunning, TaskStatusGateChecking:
			resp.RunningTasks += cnt
		case TaskStatusReady, TaskStatusPendingApproval, TaskStatusStaged:
			resp.QueuedTasks += cnt
		case TaskStatusNeedsYou:
			resp.NeedsYouTasks += cnt
		}
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	denom := resp.CompletedTasks + resp.FailedTasks
	if denom > 0 {
		resp.SuccessRatePct = float64(resp.CompletedTasks) * 100.0 / float64(denom)
	}

	// Average run duration over finished runs.
	runWhere := []string{"r.finished_at > r.started_at"}
	runArgs := make([]any, 0, 2)
	if projectRoot != "" {
		runWhere = append(runWhere, "t.project_root = ?")
		runArgs = append(runArgs, projectRoot)
	}
	if since > 0 {
		runWhere = append(runWhere, "r.started_at >= ?")
		runArgs = append(runArgs, since)
	}
	var avgDur sql.NullFloat64
	if err := s.db.QueryRowContext(ctx, `
		SELECT AVG(r.finished_at - r.started_at) FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE `+strings.Join(runWhere, " AND "), runArgs...).Scan(&avgDur); err == nil && avgDur.Valid {
		resp.AvgDurationSec = avgDur.Float64
	}

	// Gate block rate from task_events (aggregated in SQL).
	evWhere := []string{"e.kind = 'gate'"}
	evArgs := make([]any, 0, 2)
	if projectRoot != "" {
		evWhere = append(evWhere, "t.project_root = ?")
		evArgs = append(evArgs, projectRoot)
	}
	if since > 0 {
		evWhere = append(evWhere, "e.created_at >= ?")
		evArgs = append(evArgs, since)
	}
	var gatePassed, gateFailed int
	if err := s.db.QueryRowContext(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN LOWER(e.summary) LIKE '%passed%' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN LOWER(e.summary) NOT LIKE '%passed%' AND LOWER(e.summary) LIKE '%failed%' THEN 1 ELSE 0 END), 0)
		FROM task_events e
		JOIN tasks t ON t.id = e.task_id
		WHERE `+strings.Join(evWhere, " AND "), evArgs...).Scan(&gatePassed, &gateFailed); err == nil {
		resp.GateRuns = gatePassed + gateFailed
		resp.GateFailures = gateFailed
	}
	if resp.GateRuns > 0 {
		resp.GateBlockPct = float64(resp.GateFailures) * 100.0 / float64(resp.GateRuns)
	}

	return resp, nil
}
