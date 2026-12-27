package taskhub

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

func (s *Store) UpdateRunDetails(ctx context.Context, runID, agentType, sessionID, worktreePath, branchName string, worktreeInherited bool) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE task_runs SET agent_type = ?, session_id = ?, worktree_path = ?, worktree_inherited = ?, branch_name = ? WHERE id = ?`,
		agentType, sessionID, worktreePath, boolToInt(worktreeInherited), branchName, runID,
	)
	return err
}

func (s *Store) UpdateRunCheckpoint(ctx context.Context, runID string, checkpointJSON string) error {
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_runs SET checkpoint_json = ? WHERE id = ?`,
		checkpointJSON, runID,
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

func (s *Store) FinishRun(ctx context.Context, runID, status, errMsg string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE task_runs SET status = ?, error_msg = ?, finished_at = ?
		WHERE id = ? AND status = ?`,
		status, errMsg, time.Now().Unix(), runID, RunStatusRunning,
	)
	return err
}

const taskRunSelectCols = `id, task_id, bot_id, attempt, agent_type, session_id, worktree_path, worktree_inherited, branch_name, status, error_msg, checkpoint_json, started_at, finished_at`

func scanTaskRun(scanner interface{ Scan(dest ...any) error }) (TaskRun, error) {
	var (
		r      TaskRun
		inhInt int
	)
	err := scanner.Scan(
		&r.ID, &r.TaskID, &r.BotID, &r.Attempt, &r.AgentType, &r.SessionID,
		&r.WorktreePath, &inhInt, &r.BranchName, &r.Status, &r.ErrorMsg,
		&r.CheckpointJSON, &r.StartedAt, &r.FinishedAt,
	)
	if err != nil {
		return TaskRun{}, err
	}
	r.WorktreeInherited = inhInt != 0
	return r, nil
}

func (s *Store) GetRun(ctx context.Context, runID string) (*TaskRun, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT `+taskRunSelectCols+`
		FROM task_runs WHERE id = ?`, runID)
	r, err := scanTaskRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

func (s *Store) ListRuns(ctx context.Context, taskID string) ([]TaskRun, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+taskRunSelectCols+`
		FROM task_runs WHERE task_id = ? ORDER BY attempt ASC`, taskID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]TaskRun, 0)
	for rows.Next() {
		r, err := scanTaskRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) ListRunningRuns(ctx context.Context) ([]TaskRun, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+taskRunSelectCols+`
		FROM task_runs WHERE status = ? ORDER BY started_at ASC, id ASC`, RunStatusRunning)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]TaskRun, 0)
	for rows.Next() {
		r, err := scanTaskRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) CountActiveRunsForBot(ctx context.Context, botID, scopeRoot string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE r.bot_id = ? AND r.status = ? AND (? = '' OR t.project_root = ?)`,
		botID, RunStatusRunning, scopeRoot, scopeRoot,
	).Scan(&count)
	return count, err
}

func (s *Store) CountActiveRunsForBotInGroup(ctx context.Context, botID, taskGroupID string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE r.bot_id = ? AND r.status = ? AND t.task_group_id = ?`,
		botID, RunStatusRunning, taskGroupID,
	).Scan(&count)
	return count, err
}

func (s *Store) CountBotTasksSince(ctx context.Context, botID, scopeRoot string, sinceUnix int64) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE r.bot_id = ? AND r.started_at >= ? AND (? = '' OR t.project_root = ?)`,
		botID, sinceUnix, scopeRoot, scopeRoot,
	).Scan(&count)
	return count, err
}

func (s *Store) CountQueuedForType(ctx context.Context, projectRoot, taskType string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM tasks
		WHERE archived = 0 AND project_root = ? AND type = ? AND status IN (?, ?)`,
		projectRoot, taskType, TaskStatusReady, TaskStatusPendingApproval,
	).Scan(&count)
	return count, err
}

func (s *Store) CountQueuedAndStagedForType(ctx context.Context, projectRoot, taskType string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM tasks
		WHERE archived = 0 AND project_root = ? AND type = ? AND status IN (?, ?, ?)`,
		projectRoot, taskType, TaskStatusReady, TaskStatusPendingApproval, TaskStatusStaged,
	).Scan(&count)
	return count, err
}

func (s *Store) CountStagedChildrenByParent(ctx context.Context, parentID string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM tasks
		WHERE archived = 0 AND parent_id = ? AND status = ?`,
		parentID, TaskStatusStaged,
	).Scan(&count)
	return count, err
}

func (s *Store) HasActiveTaskByCreator(ctx context.Context, projectRoot, createdBy string) (bool, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM tasks
		WHERE archived = 0 AND project_root = ? AND created_by = ? AND status IN (?, ?, ?, ?, ?)`,
		projectRoot, createdBy, TaskStatusPendingApproval, TaskStatusReady, TaskStatusRunning, TaskStatusGateChecking, TaskStatusNeedsYou,
	).Scan(&count)
	return count > 0, err
}

// HasWorktreeActiveRefs reports whether any non-terminal task directly uses worktreePath
// OR is a non-terminal child task of the worktree's owner (protecting queued/staged/needs_you
// inherit_worktree children before their TaskRun row exists).
func (s *Store) HasWorktreeActiveRefs(ctx context.Context, worktreePath string) (bool, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT (
			SELECT COUNT(*) FROM task_runs r
			JOIN tasks t ON t.id = r.task_id
			WHERE r.worktree_path = ? AND t.status NOT IN (?, ?, ?)
		) + (
			SELECT COUNT(*) FROM tasks child
			WHERE child.status NOT IN (?, ?, ?)
			  AND child.parent_id IN (
				SELECT DISTINCT r.task_id FROM task_runs r
				WHERE r.worktree_path = ?
			  )
		)`,
		worktreePath, TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled,
		TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled,
		worktreePath,
	).Scan(&count)
	return count > 0, err
}

// HasActiveRunUsingWorktree reports whether ANY other currently-running task run
// (owned or inherited) is actively executing or gate-checking inside worktreePath.
func (s *Store) HasActiveRunUsingWorktree(ctx context.Context, worktreePath, ignoreRunID string) (bool, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE r.worktree_path = ?
		  AND r.status = ?
		  AND (? = '' OR r.id != ?)
		  AND t.status IN (?, ?)`,
		worktreePath, RunStatusRunning, ignoreRunID, ignoreRunID, TaskStatusRunning, TaskStatusGateChecking,
	).Scan(&count)
	return count > 0, err
}

// ListReadyChainDependentsByRoot finds ready tasks with depends_mode='chain' whose depends_on
// references any task belonging to rootID.
func (s *Store) ListReadyChainDependentsByRoot(ctx context.Context, rootID string) ([]Task, error) {
	if strings.TrimSpace(rootID) == "" {
		return nil, nil
	}
	chainRows, err := s.db.QueryContext(ctx, `SELECT id FROM tasks WHERE root_id = ?`, rootID)
	if err != nil {
		return nil, err
	}
	inRoot := make(map[string]bool)
	for chainRows.Next() {
		var id string
		if chainRows.Scan(&id) == nil {
			inRoot[id] = true
		}
	}
	_ = chainRows.Close()
	if len(inRoot) == 0 {
		return nil, nil
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT `+taskSelectCols+` FROM tasks
		WHERE archived = 0 AND status = ? AND depends_mode = ? AND depends_on_json != '[]'`,
		TaskStatusReady, DependsModeChain,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Task
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		for _, depID := range t.DependsOn {
			if inRoot[depID] {
				out = append(out, t)
				break
			}
		}
	}
	return out, rows.Err()
}

func (s *Store) LatestWorktreeActivityUnix(ctx context.Context, worktreePath string) (int64, error) {
	var latest sql.NullInt64
	err := s.db.QueryRowContext(ctx, `
		SELECT MAX(CASE WHEN finished_at > started_at THEN finished_at ELSE started_at END)
		FROM task_runs WHERE worktree_path = ?`, worktreePath,
	).Scan(&latest)
	if err != nil || !latest.Valid {
		return 0, err
	}
	return latest.Int64, nil
}

func (s *Store) HasRunWithSession(ctx context.Context, agentType, sessionID string) (bool, error) {
	if strings.TrimSpace(agentType) == "" || strings.TrimSpace(sessionID) == "" {
		return false, nil
	}
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_runs
		WHERE agent_type = ? AND session_id = ?`,
		agentType, sessionID,
	).Scan(&count)
	return count > 0, err
}

func (s *Store) RecordDraftSession(ctx context.Context, agentType, sessionID string) error {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT OR REPLACE INTO taskhub_draft_sessions (agent_type, session_id, created_at)
		VALUES (?, ?, ?)`,
		agentType, sessionID, time.Now().Unix(),
	)
	return err
}

func (s *Store) HasDraftSession(ctx context.Context, agentType, sessionID string) (bool, error) {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return false, nil
	}
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM taskhub_draft_sessions
		WHERE agent_type = ? AND session_id = ?`,
		agentType, sessionID,
	).Scan(&count)
	return count > 0, err
}

// GetRunSessionMeta returns the working directory (worktree_path or project_root) and owning
// project_root for the most recent Bot run matching (agentType, sessionID).
func (s *Store) GetRunSessionMeta(ctx context.Context, agentType, sessionID string) (workDir, projectRoot string, ok bool, err error) {
	if strings.TrimSpace(agentType) == "" || strings.TrimSpace(sessionID) == "" {
		return "", "", false, nil
	}
	var wtPath, projRoot string
	err = s.db.QueryRowContext(ctx, `
		SELECT r.worktree_path, t.project_root
		FROM task_runs r
		JOIN tasks t ON t.id = r.task_id
		WHERE r.agent_type = ? AND r.session_id = ?
		ORDER BY r.started_at DESC, r.id DESC
		LIMIT 1`,
		agentType, sessionID,
	).Scan(&wtPath, &projRoot)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	wd := strings.TrimSpace(wtPath)
	pr := strings.TrimSpace(projRoot)
	if wd == "" {
		wd = pr
	}
	return wd, pr, true, nil
}

func (s *Store) QueueTaskForRetry(ctx context.Context, taskID, expectedStatus, nextAttemptMode string) (bool, error) {
	now := time.Now().Unix()
	var (
		res sql.Result
		err error
	)
	if expectedStatus != "" {
		res, err = s.db.ExecContext(ctx, `
			UPDATE tasks SET status = ?, next_attempt_mode = ?, resume_note = '', result_summary = '', deliverables_json = '{}', active_run_id = '', updated_at = ?
			WHERE id = ? AND status = ?`,
			TaskStatusReady, nextAttemptMode, now, taskID, expectedStatus,
		)
	} else {
		res, err = s.db.ExecContext(ctx, `
			UPDATE tasks SET status = ?, next_attempt_mode = ?, resume_note = '', active_run_id = '', updated_at = ?
			WHERE id = ?`,
			TaskStatusReady, nextAttemptMode, now, taskID,
		)
	}
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) UpdateTaskStatusIfNotCancelled(ctx context.Context, taskID, status, nextAttemptMode string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE tasks SET status = ?, next_attempt_mode = ?, resume_note = '', active_run_id = '', updated_at = ?
		WHERE id = ? AND status NOT IN (?, ?)`,
		status, nextAttemptMode, time.Now().Unix(), taskID, TaskStatusCancelled, TaskStatusCompleted,
	)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) UpdateTaskResultIfStatus(ctx context.Context, taskID, expectedStatus, nextStatus, summary string, deliverables map[string]string) (bool, error) {
	delivJSON, err := marshalJSONString(deliverables, "{}")
	if err != nil {
		return false, err
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tasks SET status = ?, result_summary = ?, deliverables_json = ?, updated_at = ?
		WHERE id = ? AND status = ?`,
		nextStatus, summary, delivJSON, time.Now().Unix(), taskID, expectedStatus,
	)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// FailOrphanedNeedsYouTask transitions a stranded needs_you task (whose active run is
// already dead and whose open runtime_interaction asks have expired) to failed and clears
// its active_run_id so it is never stuck in needs_you with zero open asks.
func (s *Store) FailOrphanedNeedsYouTask(ctx context.Context, taskID, summary string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE tasks SET status = ?, active_run_id = '', result_summary = ?, updated_at = ?
		WHERE id = ? AND status = ?`,
		TaskStatusFailed, summary, time.Now().Unix(), taskID, TaskStatusNeedsYou,
	)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) UpdateTaskHumanDelivery(ctx context.Context, taskID, assignedBotID, summary string, deliverables map[string]string) error {
	delivJSON, err := marshalJSONString(deliverables, "{}")
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
		UPDATE tasks SET assigned_bot_id = ?, result_summary = ?, deliverables_json = ?, updated_at = ?
		WHERE id = ?`,
		assignedBotID, summary, delivJSON, time.Now().Unix(), taskID,
	)
	return err
}

// ActiveLockCounts returns the number of currently running runs holding each resource lock key
// within scopeRoot.
func (s *Store) ActiveLockCounts(ctx context.Context, scopeRoot string) (map[string]int, error) {
	return activeLockCountsQuery(ctx, s.db, scopeRoot)
}

func activeLockCountsQuery(
	ctx context.Context,
	q interface {
		QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	},
	scopeRoot string,
) (map[string]int, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT l.lock_key, COUNT(*)
		FROM task_run_locks l
		JOIN task_runs r ON r.id = l.run_id
		WHERE r.status = ? AND l.scope_root = ?
		GROUP BY l.lock_key`,
		RunStatusRunning, scopeRoot,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := make(map[string]int)
	for rows.Next() {
		var key string
		var cnt int
		if err := rows.Scan(&key, &cnt); err != nil {
			return nil, err
		}
		counts[key] = cnt
	}
	return counts, rows.Err()
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := 0
	for i := range s {
		if i > maxBytes {
			break
		}
		cut = i
	}
	return s[:cut]
}
