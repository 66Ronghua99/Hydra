package taskhub

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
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
	db, cleanupOnErr, err := orch.OpenSQLiteDB(dbPath, orch.OpenSQLiteOpts{CreateExclusive0600: true})
	if err != nil {
		return nil, err
	}
	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	if s == nil {
		return nil
	}
	return orch.CloseSQLiteDB(s.db)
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
	return orch.EnsureColumnExists(s.db, table, column, def)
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
