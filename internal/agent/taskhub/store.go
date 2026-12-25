package taskhub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

var (
	ErrNotFound  = errors.New("not found")
	ErrConflict  = errors.New("conflict")
	ErrGroupBusy = errors.New("task group has non-terminal tasks")
)

type Store struct {
	db *sql.DB
}

func OpenStore(dbPath string) (*Store, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, fmt.Errorf("db path must not be empty")
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		return nil, fmt.Errorf("mkdir db dir: %w", err)
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open tasks sqlite: %w", err)
	}
	// SQLite WAL works best with a single writer connection pool in Go to avoid SQLITE_BUSY under -race.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		`PRAGMA journal_mode=WAL;`,
		`PRAGMA busy_timeout=5000;`,
		`PRAGMA foreign_keys=ON;`,
		`PRAGMA synchronous=NORMAL;`,
		`PRAGMA cache_size=-16000;`,
		`PRAGMA temp_store=MEMORY;`,
		`PRAGMA journal_size_limit=33554432;`,
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("exec %s: %w", p, err)
		}
	}

	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	_, _ = s.db.Exec(`PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);`)
	return s.db.Close()
}

func (s *Store) migrate() error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS tasks (
			id TEXT PRIMARY KEY,
			root_id TEXT NOT NULL,
			parent_id TEXT NOT NULL DEFAULT '',
			hop_count INTEGER NOT NULL DEFAULT 0,
			extra_hops INTEGER NOT NULL DEFAULT 0,
			type TEXT NOT NULL,
			title TEXT NOT NULL,
			project_root TEXT NOT NULL DEFAULT '',
			group_id TEXT NOT NULL DEFAULT '',
			task_group_id TEXT NOT NULL DEFAULT '',
			target_bot_id TEXT NOT NULL DEFAULT '',
			assigned_bot_id TEXT NOT NULL DEFAULT '',
			assigned_cli TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL,
			fields_json TEXT NOT NULL DEFAULT '{}',
			body_md TEXT NOT NULL DEFAULT '',
			permission_grant_json TEXT NOT NULL DEFAULT '',
			runtime_override_json TEXT NOT NULL DEFAULT '',
			depends_on_json TEXT NOT NULL DEFAULT '[]',
			depends_mode TEXT NOT NULL DEFAULT 'task',
			next_attempt_mode TEXT NOT NULL DEFAULT '',
			resume_note TEXT NOT NULL DEFAULT '',
			superseded INTEGER NOT NULL DEFAULT 0,
			result_summary TEXT NOT NULL DEFAULT '',
			deliverables_json TEXT NOT NULL DEFAULT '{}',
			active_run_id TEXT NOT NULL DEFAULT '',
			active_session_id TEXT NOT NULL DEFAULT '',
			branch_name TEXT NOT NULL DEFAULT '',
			created_by TEXT NOT NULL DEFAULT 'owner',
			archived INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_status_proj ON tasks(status, project_root, archived);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_root ON tasks(root_id);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);`,

		`CREATE TABLE IF NOT EXISTS task_runs (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL,
			bot_id TEXT NOT NULL,
			attempt INTEGER NOT NULL,
			agent_type TEXT NOT NULL DEFAULT '',
			session_id TEXT NOT NULL DEFAULT '',
			worktree_path TEXT NOT NULL DEFAULT '',
			worktree_inherited INTEGER NOT NULL DEFAULT 0,
			branch_name TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL,
			error_msg TEXT NOT NULL DEFAULT '',
			checkpoint_json TEXT NOT NULL DEFAULT '',
			started_at INTEGER NOT NULL,
			finished_at INTEGER NOT NULL DEFAULT 0,
			FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
		);`,
		`CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, attempt);`,
		`CREATE INDEX IF NOT EXISTS idx_task_runs_bot_status ON task_runs(bot_id, status);`,

		`CREATE TABLE IF NOT EXISTS task_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			task_id TEXT NOT NULL,
			run_id TEXT NOT NULL DEFAULT '',
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL,
			summary TEXT NOT NULL,
			detail_json TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
		);`,
		`CREATE INDEX IF NOT EXISTS idx_task_events_task_seq ON task_events(task_id, seq);`,

		`CREATE TABLE IF NOT EXISTS task_asks (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL,
			run_id TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL,
			prompt TEXT NOT NULL,
			options_json TEXT NOT NULL DEFAULT '[]',
			context_json TEXT NOT NULL DEFAULT '{}',
			status TEXT NOT NULL,
			resolution_json TEXT NOT NULL DEFAULT '',
			resolved_by TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			resolved_at INTEGER NOT NULL DEFAULT 0,
			FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
		);`,
		`CREATE INDEX IF NOT EXISTS idx_task_asks_status ON task_asks(status, created_at);`,
		`CREATE INDEX IF NOT EXISTS idx_task_asks_task ON task_asks(task_id);`,

		`CREATE TABLE IF NOT EXISTS bot_trust (
			scope_root TEXT NOT NULL,
			bot_id TEXT NOT NULL,
			trusted_hash TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			trusted_by TEXT NOT NULL DEFAULT 'owner',
			trusted_at INTEGER NOT NULL,
			PRIMARY KEY(scope_root, bot_id)
		);`,

		`CREATE TABLE IF NOT EXISTS cron_cursors (
			scope_root TEXT NOT NULL,
			bot_id TEXT NOT NULL,
			trigger_id TEXT NOT NULL,
			last_fired_at INTEGER NOT NULL,
			last_task_id TEXT NOT NULL DEFAULT '',
			PRIMARY KEY(scope_root, bot_id, trigger_id)
		);`,

		`CREATE TABLE IF NOT EXISTS task_groups (
			id TEXT PRIMARY KEY,
			project_root TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'active',
			context_json TEXT NOT NULL DEFAULT '{}',
			bot_limits_json TEXT NOT NULL DEFAULT '{}',
			created_by TEXT NOT NULL DEFAULT 'owner',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);`,
		`CREATE INDEX IF NOT EXISTS idx_task_groups_proj_status ON task_groups(project_root, status);`,

		`CREATE TABLE IF NOT EXISTS task_run_locks (
			run_id TEXT NOT NULL,
			scope_root TEXT NOT NULL DEFAULT '',
			lock_key TEXT NOT NULL,
			PRIMARY KEY(run_id, lock_key),
			FOREIGN KEY(run_id) REFERENCES task_runs(id) ON DELETE CASCADE
		);`,
		`CREATE INDEX IF NOT EXISTS idx_task_run_locks_scope_key ON task_run_locks(scope_root, lock_key);`,

		`CREATE TABLE IF NOT EXISTS taskhub_draft_sessions (
			agent_type TEXT NOT NULL,
			session_id TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY(agent_type, session_id)
		);`,
	}
	for _, stmt := range stmts {
		if _, err := s.db.Exec(stmt); err != nil {
			return fmt.Errorf("migrate tasks.db: %w", err)
		}
	}
	// Idempotent column migrations for existing tasks.db installations.
	migrations := []struct {
		table  string
		column string
		def    string
	}{
		{"tasks", "depends_mode", "TEXT NOT NULL DEFAULT 'task'"},
		{"tasks", "next_attempt_mode", "TEXT NOT NULL DEFAULT ''"},
		{"tasks", "resume_note", "TEXT NOT NULL DEFAULT ''"},
		{"tasks", "superseded", "INTEGER NOT NULL DEFAULT 0"},
		{"tasks", "task_group_id", "TEXT NOT NULL DEFAULT ''"},
		{"tasks", "extra_hops", "INTEGER NOT NULL DEFAULT 0"},
		{"task_runs", "worktree_inherited", "INTEGER NOT NULL DEFAULT 0"},
		{"task_runs", "checkpoint_json", "TEXT NOT NULL DEFAULT ''"},
	}
	for _, mig := range migrations {
		if err := s.ensureColumn(mig.table, mig.column, mig.def); err != nil {
			return err
		}
	}
	postIndexStmts := []string{
		`CREATE INDEX IF NOT EXISTS idx_tasks_task_group ON tasks(task_group_id);`,
		`CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_archived_proj_created ON tasks(archived, project_root, created_at DESC, id DESC);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_archived_created ON tasks(archived, created_at DESC, id DESC);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_claim ON tasks(archived, status, project_root, type, created_at ASC, id ASC);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_group_archived_created ON tasks(task_group_id, archived, created_at DESC, id DESC);`,
		`CREATE INDEX IF NOT EXISTS idx_tasks_proj_created ON tasks(project_root, created_at, archived, status, assigned_bot_id);`,
		`CREATE INDEX IF NOT EXISTS idx_task_events_kind_created ON task_events(kind, created_at, task_id, summary);`,
		`CREATE INDEX IF NOT EXISTS idx_task_runs_worktree ON task_runs(worktree_inherited ASC, started_at DESC) WHERE worktree_path != '';`,
		`CREATE INDEX IF NOT EXISTS idx_task_runs_started ON task_runs(started_at, finished_at, task_id) WHERE finished_at > started_at;`,
		`CREATE INDEX IF NOT EXISTS idx_task_groups_status ON task_groups(status, project_root);`,
	}
	for _, stmt := range postIndexStmts {
		if _, err := s.db.Exec(stmt); err != nil {
			return fmt.Errorf("migrate tasks.db index: %w", err)
		}
	}
	if err := s.migratePermissionGrants(); err != nil {
		return err
	}
	return nil
}

// migratePermissionGrants idempotently rewrites persisted legacy permission_grant_json rows:
// - converts "cli_permission": "readonly-auto" -> "workspace-write"
// - strips legacy "network" keys
func (s *Store) migratePermissionGrants() error {
	rows, err := s.db.Query(`SELECT id, permission_grant_json FROM tasks WHERE permission_grant_json != ''`)
	if err != nil {
		return fmt.Errorf("query tasks permission_grant_json: %w", err)
	}
	type grantUpdate struct {
		id      string
		newJSON string
	}
	var updates []grantUpdate
	for rows.Next() {
		var id, raw string
		if err := rows.Scan(&id, &raw); err != nil {
			_ = rows.Close()
			return fmt.Errorf("scan tasks permission_grant_json: %w", err)
		}
		var obj map[string]any
		if err := json.Unmarshal([]byte(raw), &obj); err != nil || obj == nil {
			continue
		}
		changed := false
		if v, ok := obj["cli_permission"].(string); ok && strings.TrimSpace(v) == "readonly-auto" {
			obj["cli_permission"] = CLIPermWorkspaceWrite
			changed = true
		}
		if _, hasNet := obj["network"]; hasNet {
			delete(obj, "network")
			changed = true
		}
		if !changed {
			continue
		}
		b, err := json.Marshal(obj)
		if err != nil {
			_ = rows.Close()
			return fmt.Errorf("marshal migrated permission_grant_json for %s: %w", id, err)
		}
		updates = append(updates, grantUpdate{id: id, newJSON: string(b)})
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if len(updates) == 0 {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin permission_grant migration tx: %w", err)
	}
	for _, u := range updates {
		if _, err := tx.Exec(`UPDATE tasks SET permission_grant_json = ? WHERE id = ?`, u.newJSON, u.id); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("update migrated permission_grant_json for %s: %w", u.id, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit permission_grant migration tx: %w", err)
	}
	log.Printf("taskhub: migrated %d legacy permission_grant rows in tasks.db", len(updates))
	return nil
}

func (s *Store) ensureColumn(table, column, def string) error {
	rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return fmt.Errorf("pragma table_info(%s): %w", table, err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			cid       int
			name      string
			colType   string
			notNull   int
			dfltValue sql.NullString
			pk        int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dfltValue, &pk); err != nil {
			return fmt.Errorf("scan table_info(%s): %w", table, err)
		}
		if name == column {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if _, err := s.db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, column, def)); err != nil {
		return fmt.Errorf("alter table %s add column %s: %w", table, column, err)
	}
	return nil
}

func marshalJSONString(v any, emptyFallback string) (string, error) {
	if v == nil {
		return emptyFallback, nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	if string(b) == "null" {
		return emptyFallback, nil
	}
	return string(b), nil
}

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
