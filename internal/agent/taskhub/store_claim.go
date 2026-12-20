package taskhub

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

const claimPageSize = 50

// ClaimNextReady atomically finds the oldest ready task eligible for (scopeRoot, bot, accepts),
// verifies bot trust and enabled state (when bot.ConfigHash is populated), checks Task Group
// status and per-group bot_limits, checks all depends_on tasks are completed, verifies bot
// maxConcurrency and cross-bot resource locks, paginates without head-of-line starvation,
// marks the task running, inserts TaskRun + task_run_locks rows, and commits.
func (s *Store) ClaimNextReady(
	ctx context.Context,
	scopeRoot string,
	isGlobalBot bool,
	bot BotSpec,
	groupID string,
	accepts []string,
) (*Task, *TaskRun, error) {
	if len(accepts) == 0 || !bot.DefaultEnabled() {
		return nil, nil, nil
	}
	if bot.ConfigHash != "" {
		if (isGlobalBot && bot.ScopeRoot != "") || (!isGlobalBot && bot.ScopeRoot != scopeRoot) {
			return nil, nil, nil
		}
	}
	maxConcurrency := bot.Budget.EffectiveConcurrency()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	// Re-verify bot trust and enabled state atomically inside the claim transaction when
	// ConfigHash is populated (always true for registry-loaded bots). This closes the
	// TOCTOU race between Manager.trustStateForBot and ClaimNextReady (e.g. concurrent
	// SetBotEnabled(false) or trust revocation).
	if bot.ConfigHash != "" {
		var (
			trustedHash string
			enabledInt  int
		)
		err = tx.QueryRowContext(ctx, `
			SELECT trusted_hash, enabled FROM bot_trust
			WHERE scope_root = ? AND bot_id = ?`,
			bot.ScopeRoot, bot.ID,
		).Scan(&trustedHash, &enabledInt)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil, nil
		}
		if err != nil {
			return nil, nil, err
		}
		if trustedHash != bot.ConfigHash || enabledInt == 0 {
			return nil, nil, nil
		}
	}

	// Check current active runs for this bot (within scope if project bot, or globally if global bot).
	var activeCount int
	if isGlobalBot {
		err = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM task_runs WHERE bot_id = ? AND status = ?`, bot.ID, RunStatusRunning).Scan(&activeCount)
	} else {
		err = tx.QueryRowContext(ctx, `
			SELECT COUNT(*) FROM task_runs r
			JOIN tasks t ON t.id = r.task_id
			WHERE r.bot_id = ? AND r.status = ? AND t.project_root = ?`,
			bot.ID, RunStatusRunning, scopeRoot,
		).Scan(&activeCount)
	}
	if err != nil {
		return nil, nil, err
	}
	if activeCount >= maxConcurrency {
		return nil, nil, nil
	}

	activeLocks, err := activeLockCountsQuery(ctx, tx, scopeRoot)
	if err != nil {
		return nil, nil, err
	}

	placeholders := make([]string, len(accepts))
	baseArgs := make([]any, 0, len(accepts)+4)
	baseArgs = append(baseArgs, TaskStatusReady)
	for i, a := range accepts {
		placeholders[i] = "?"
		baseArgs = append(baseArgs, a)
	}
	baseArgs = append(baseArgs, bot.ID)

	baseWhere := `archived = 0 AND status = ? AND type IN (` + strings.Join(placeholders, ",") + `) AND (target_bot_id = '' OR target_bot_id = ?)`
	if !isGlobalBot {
		baseWhere += ` AND project_root = ?`
		baseArgs = append(baseArgs, scopeRoot)
	} else if scopeRoot == "" {
		// Global bots may claim global tasks or project tasks where no project bot claimed them.
		// Manager passes scopeRoot="" for global tasks specifically, or a projectRoot fallback.
		baseWhere += ` AND project_root = ''`
	} else {
		baseWhere += ` AND project_root = ?`
		baseArgs = append(baseArgs, scopeRoot)
	}

	groupCache := make(map[string]*TaskGroup)
	groupLoaded := make(map[string]bool)
	groupBotRunning := make(map[string]int)
	groupBotRunningLoaded := make(map[string]bool)

	var (
		chosen       *Task
		chosenLocks  []ResolvedLock
		firstLockErr *TaskLockResolutionError
		hasCursor    bool
		lastCreated  int64
		lastID       string
	)

	for {
		query := `SELECT ` + taskSelectCols + ` FROM tasks WHERE ` + baseWhere
		args := make([]any, 0, len(baseArgs)+3)
		args = append(args, baseArgs...)
		if hasCursor {
			query += ` AND (created_at > ? OR (created_at = ? AND id > ?))`
			args = append(args, lastCreated, lastCreated, lastID)
		}
		query += fmt.Sprintf(` ORDER BY created_at ASC, id ASC LIMIT %d`, claimPageSize)

		rows, err := tx.QueryContext(ctx, query, args...)
		if err != nil {
			return nil, nil, err
		}
		candidates := make([]Task, 0, claimPageSize)
		for rows.Next() {
			t, err := scanTask(rows)
			if err != nil {
				_ = rows.Close()
				return nil, nil, err
			}
			candidates = append(candidates, t)
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, nil, err
		}
		if len(candidates) == 0 {
			break
		}

		for i := range candidates {
			c := candidates[i]

			var groupCtx map[string]any
			if c.TaskGroupID != "" {
				if !groupLoaded[c.TaskGroupID] {
					row := tx.QueryRowContext(ctx, `SELECT `+taskGroupSelectCols+` FROM task_groups WHERE id = ?`, c.TaskGroupID)
					tg, gErr := scanTaskGroup(row)
					if errors.Is(gErr, sql.ErrNoRows) {
						groupCache[c.TaskGroupID] = nil
					} else if gErr != nil {
						return nil, nil, gErr
					} else {
						groupCache[c.TaskGroupID] = &tg
					}
					groupLoaded[c.TaskGroupID] = true
				}
				tg := groupCache[c.TaskGroupID]
				if tg == nil || tg.Status != TaskGroupStatusActive {
					continue
				}
				if limit, hasLimit := tg.BotLimits[bot.ID]; hasLimit {
					effLimit := limit
					if effLimit < 0 {
						effLimit = 0
					}
					if effLimit > maxConcurrency {
						effLimit = maxConcurrency
					}
					if !groupBotRunningLoaded[c.TaskGroupID] {
						var cnt int
						if err := tx.QueryRowContext(ctx, `
							SELECT COUNT(*) FROM task_runs r
							JOIN tasks t ON t.id = r.task_id
							WHERE r.bot_id = ? AND r.status = ? AND t.task_group_id = ?`,
							bot.ID, RunStatusRunning, c.TaskGroupID,
						).Scan(&cnt); err != nil {
							return nil, nil, err
						}
						groupBotRunning[c.TaskGroupID] = cnt
						groupBotRunningLoaded[c.TaskGroupID] = true
					}
					if groupBotRunning[c.TaskGroupID] >= effLimit {
						continue
					}
				}
				groupCtx = tg.Context
			}

			ready, err := depsAllCompletedTx(ctx, tx, c.DependsOn, c.DependsMode)
			if err != nil {
				return nil, nil, err
			}
			if !ready {
				continue
			}

			locks, lockErr := ResolveTaskLocks(bot, c, groupCtx)
			if lockErr != nil {
				if firstLockErr == nil {
					firstLockErr = &TaskLockResolutionError{
						TaskID:      c.ID,
						TaskType:    c.Type,
						TargetBotID: c.TargetBotID,
						BotID:       bot.ID,
						Err:         lockErr,
					}
				}
				continue
			}
			blockedByLock := false
			for _, lk := range locks {
				if activeLocks[lk.Key] >= lk.Limit {
					blockedByLock = true
					break
				}
			}
			if blockedByLock {
				continue
			}

			chosen = &c
			chosenLocks = locks
			break
		}

		if chosen != nil || len(candidates) < claimPageSize {
			break
		}
		last := candidates[len(candidates)-1]
		hasCursor = true
		lastCreated = last.CreatedAt
		lastID = last.ID
	}

	if chosen == nil {
		if firstLockErr != nil {
			return nil, nil, firstLockErr
		}
		return nil, nil, nil
	}

	var prevAttempts int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM task_runs WHERE task_id = ?`, chosen.ID).Scan(&prevAttempts); err != nil {
		return nil, nil, err
	}

	now := time.Now().Unix()
	run := TaskRun{
		ID:        "run-" + uuid.NewString()[:8],
		TaskID:    chosen.ID,
		BotID:     bot.ID,
		Attempt:   prevAttempts + 1,
		Status:    RunStatusRunning,
		StartedAt: now,
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO task_runs (id, task_id, bot_id, attempt, status, started_at)
		VALUES (?, ?, ?, ?, ?, ?)`,
		run.ID, run.TaskID, run.BotID, run.Attempt, run.Status, run.StartedAt,
	)
	if err != nil {
		return nil, nil, err
	}

	for _, lk := range chosenLocks {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO task_run_locks (run_id, scope_root, lock_key)
			VALUES (?, ?, ?)`,
			run.ID, scopeRoot, lk.Key,
		); err != nil {
			return nil, nil, err
		}
	}

	chosen.Status = TaskStatusRunning
	chosen.AssignedBotID = bot.ID
	chosen.ActiveRunID = run.ID
	if groupID != "" {
		chosen.GroupID = groupID
	}
	chosen.UpdatedAt = now

	_, err = tx.ExecContext(ctx, `
		UPDATE tasks SET status = ?, assigned_bot_id = ?, active_run_id = ?, group_id = ?, next_attempt_mode = '', resume_note = '', updated_at = ?
		WHERE id = ?`,
		chosen.Status, chosen.AssignedBotID, chosen.ActiveRunID, chosen.GroupID, chosen.UpdatedAt, chosen.ID,
	)
	if err != nil {
		return nil, nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	return chosen, &run, nil
}

// QueueTaskForResume atomically verifies the task is not running, gate_checking, or already
// queued as ready, then transitions it to ready with next_attempt_mode='resume', bot affinity,
// and an optional operator resume note while clearing staged children and open asks.
func (s *Store) QueueTaskForResume(ctx context.Context, taskID, botID, note string) (*Task, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE id = ?`, taskID)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if t.Status == TaskStatusRunning || t.Status == TaskStatusGateChecking || t.Status == TaskStatusReady {
		return nil, ErrConflict
	}

	now := time.Now().Unix()
	t.Status = TaskStatusReady
	t.NextAttemptMode = RetryStrategyResume
	t.ResumeNote = strings.TrimSpace(note)
	if botID != "" {
		t.TargetBotID = botID
		t.AssignedBotID = botID
	}
	t.ActiveRunID = ""
	t.ResultSummary = ""
	t.Deliverables = nil
	t.Archived = false
	t.UpdatedAt = now

	_, err = tx.ExecContext(ctx, `
		UPDATE tasks
		SET status = ?, next_attempt_mode = ?, resume_note = ?, target_bot_id = ?, assigned_bot_id = ?,
		    active_run_id = '', result_summary = '', deliverables_json = '{}', archived = 0, updated_at = ?
		WHERE id = ?`,
		t.Status, t.NextAttemptMode, t.ResumeNote, t.TargetBotID, t.AssignedBotID, t.UpdatedAt, t.ID,
	)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE tasks SET status = ?, superseded = 1, updated_at = ?
		WHERE parent_id = ? AND status = ?`,
		TaskStatusCancelled, now, t.ID, TaskStatusStaged,
	); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE task_asks SET status = ?, resolved_at = ?
		WHERE task_id = ? AND status = ?`,
		AskStatusExpired, now, t.ID, AskStatusOpen,
	); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &t, nil
}

type sqlQueryer interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// AreDependenciesCompleted reports whether all dependencies for a task are satisfied
// under the given dependsMode ("task" or "chain").
func (s *Store) AreDependenciesCompleted(ctx context.Context, deps []string, dependsMode string) (bool, error) {
	return depsAllCompletedQuery(ctx, s.db, deps, dependsMode)
}

func depsAllCompletedTx(ctx context.Context, tx *sql.Tx, deps []string, dependsMode string) (bool, error) {
	return depsAllCompletedQuery(ctx, tx, deps, dependsMode)
}

func depsAllCompletedQuery(ctx context.Context, q sqlQueryer, deps []string, dependsMode string) (bool, error) {
	if len(deps) == 0 {
		return true, nil
	}
	chainMode := strings.EqualFold(strings.TrimSpace(dependsMode), DependsModeChain)
	for _, depID := range deps {
		if !chainMode {
			var status string
			err := q.QueryRowContext(ctx, `SELECT status FROM tasks WHERE id = ?`, depID).Scan(&status)
			if errors.Is(err, sql.ErrNoRows) {
				return false, nil
			}
			if err != nil {
				return false, err
			}
			if status != TaskStatusCompleted {
				return false, nil
			}
			continue
		}

		// Chain-aware mode: hold dependent task until the entire causal subtree rooted at depID
		// reaches successful terminal completion with zero open asks. Superseded staged children
		// cancelled during a prior retry attempt are ignored (unless they somehow have an open ask),
		// while any open ask or active, failed, or non-superseded cancelled descendant blocks unlocking.
		rows, err := q.QueryContext(ctx, `
			WITH RECURSIVE subtree(id, status, superseded) AS (
				SELECT id, status, superseded FROM tasks WHERE id = ?
				UNION ALL
				SELECT t.id, t.status, t.superseded
				FROM tasks t
				JOIN subtree s ON t.parent_id = s.id
			)
			SELECT s.id, s.status, s.superseded,
				EXISTS (
					SELECT 1 FROM task_asks a
					WHERE a.task_id = s.id AND a.status = ?
				) AS has_open_ask
			FROM subtree s`, depID, AskStatusOpen)
		if err != nil {
			return false, err
		}
		rootFound := false
		chainOK := true
		for rows.Next() {
			var (
				id            string
				status        string
				supersededInt int
				hasOpenAskInt int
			)
			if scanErr := rows.Scan(&id, &status, &supersededInt, &hasOpenAskInt); scanErr != nil {
				_ = rows.Close()
				return false, scanErr
			}
			if hasOpenAskInt != 0 {
				chainOK = false
				break
			}
			if id == depID {
				rootFound = true
				if status != TaskStatusCompleted {
					chainOK = false
					break
				}
				continue
			}
			if status == TaskStatusCompleted {
				continue
			}
			if status == TaskStatusCancelled && supersededInt != 0 {
				continue
			}
			chainOK = false
			break
		}
		rowErr := rows.Err()
		_ = rows.Close()
		if rowErr != nil {
			return false, rowErr
		}
		if !rootFound || !chainOK {
			return false, nil
		}
	}
	return true, nil
}

func (s *Store) ListStagedChildren(ctx context.Context, parentTaskID string) ([]Task, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE parent_id = ? AND status = ? ORDER BY created_at ASC`, parentTaskID, TaskStatusStaged)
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

func (s *Store) PromoteStagedChildren(ctx context.Context, parentTaskID string, statusByChildID map[string]string) ([]Task, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `SELECT `+taskSelectCols+` FROM tasks WHERE parent_id = ? AND status = ? ORDER BY created_at ASC`, parentTaskID, TaskStatusStaged)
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
	promoted := make([]Task, 0, len(staged))
	for _, t := range staged {
		nextStatus := TaskStatusReady
		if st, ok := statusByChildID[t.ID]; ok && st != "" {
			nextStatus = st
		}
		if _, err := tx.ExecContext(ctx, `UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?`, nextStatus, now, t.ID); err != nil {
			return nil, err
		}
		t.Status = nextStatus
		t.UpdatedAt = now
		promoted = append(promoted, t)
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return promoted, nil
}

func (s *Store) CancelStagedChildren(ctx context.Context, parentTaskID string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE tasks SET status = ?, superseded = 1, updated_at = ? WHERE parent_id = ? AND status = ?`,
		TaskStatusCancelled, time.Now().Unix(), parentTaskID, TaskStatusStaged,
	)
	return err
}
