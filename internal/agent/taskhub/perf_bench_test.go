package taskhub

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
)

func seedTaskHubBenchStore(tb testing.TB, numTasks int) (*Store, string) {
	tb.Helper()
	base := tb.TempDir()
	st, err := OpenStore(filepath.Join(base, "tasks.db"))
	if err != nil {
		tb.Fatalf("OpenStore: %v", err)
	}
	tb.Cleanup(func() { _ = st.Close() })

	proj := filepath.Join(base, "proj-a")
	tx, err := st.db.Begin()
	if err != nil {
		tb.Fatal(err)
	}
	taskStmt, err := tx.Prepare(`INSERT INTO tasks (
		id, root_id, parent_id, hop_count, extra_hops, type, title, project_root, group_id, task_group_id,
		target_bot_id, assigned_bot_id, assigned_cli, status, fields_json, body_md,
		permission_grant_json, runtime_override_json, depends_on_json, depends_mode,
		next_attempt_mode, resume_note, superseded, result_summary, deliverables_json,
		active_run_id, active_session_id, branch_name, created_by, archived, created_at, updated_at
	) VALUES (?, ?, '', 0, 0, 'implement', ?, ?, '', '', '', 'coder', 'codex', ?, '{}', '', '', '', '[]', 'task', '', '', 0, '', '{}', '', '', '', 'owner', 0, ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	runStmt, err := tx.Prepare(`INSERT INTO task_runs (
		id, task_id, bot_id, attempt, agent_type, session_id, worktree_path, worktree_inherited,
		branch_name, status, error_msg, checkpoint_json, started_at, finished_at
	) VALUES (?, ?, 'coder', 1, 'codex', 's-1', ?, 0, 'feat/b', 'completed', '', '', ?, ?)`)
	if err != nil {
		tb.Fatal(err)
	}
	evStmt, err := tx.Prepare(`INSERT INTO task_events (task_id, run_id, seq, kind, summary, detail_json, created_at) VALUES (?, ?, 1, ?, ?, '', ?)`)
	if err != nil {
		tb.Fatal(err)
	}

	now := time.Now().Unix()
	for i := 0; i < numTasks; i++ {
		tid := fmt.Sprintf("tsk-%06d", i)
		rid := fmt.Sprintf("run-%06d", i)
		status := TaskStatusCompleted
		if i%20 == 0 {
			status = TaskStatusFailed
		}
		ts := now - int64(numTasks-i)
		if _, err := taskStmt.Exec(tid, tid, fmt.Sprintf("Task %d", i), proj, status, ts, ts); err != nil {
			tb.Fatal(err)
		}
		wtPath := ""
		if i < 20 {
			wtPath = filepath.Join(base, "wt", tid)
		}
		if _, err := runStmt.Exec(rid, tid, wtPath, ts, ts+30); err != nil {
			tb.Fatal(err)
		}
		kind := "status"
		summary := "completed"
		if i%10 == 0 {
			kind = "gate"
			summary = "gate passed"
		}
		if _, err := evStmt.Exec(tid, rid, kind, summary, ts+25); err != nil {
			tb.Fatal(err)
		}
	}
	_ = taskStmt.Close()
	_ = runStmt.Close()
	_ = evStmt.Close()
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
	return st, proj
}

func BenchmarkTaskHubListTasks5000(b *testing.B) {
	st, proj := seedTaskHubBenchStore(b, 5000)
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tasks, err := st.ListTasks(ctx, TaskFilter{ProjectRoot: proj, Limit: 50})
		if err != nil || len(tasks) != 50 {
			b.Fatalf("ListTasks: len=%d err=%v", len(tasks), err)
		}
	}
}

func BenchmarkTaskHubGetMetrics5000(b *testing.B) {
	st, proj := seedTaskHubBenchStore(b, 5000)
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m, err := st.GetMetrics(ctx, "m-bench", proj, 24)
		if err != nil || m.TotalTasks == 0 {
			b.Fatalf("GetMetrics: %+v err=%v", m, err)
		}
	}
}

func BenchmarkTaskHubIdleScheduleOnce(b *testing.B) {
	st, proj := seedTaskHubBenchStore(b, 2000)
	globalDir := filepath.Join(b.TempDir(), "global")
	if err := os.MkdirAll(filepath.Join(globalDir, "bots", "coder"), 0o755); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(globalDir, "bots", "coder", "bot.yaml"), []byte("id: coder\nname: Coder\naccepts: [implement]\nruntime:\n  cli: codex\n"), 0o644); err != nil {
		b.Fatal(err)
	}
	cfg := &config.Config{
		MachineID:    "m-bench",
		AllowedRoots: []string{filepath.Dir(proj)},
		EnabledCLIs:  []string{"codex"},
	}
	mgr := NewManager(cfg, nil, st, &fakeRuntime{}, ManagerOptions{GlobalDir: globalDir})
	ctx := context.Background()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		mgr.scheduleOnce(ctx)
	}
}

func TestTaskHubQueryPlansAndRegistryMtimeCache(t *testing.T) {
	st, proj := seedTaskHubBenchStore(t, 200)

	assertPlan := func(query, wantIdx string) {
		t.Helper()
		rows, err := st.db.Query("EXPLAIN QUERY PLAN " + query)
		if err != nil {
			t.Fatalf("EXPLAIN %q: %v", query, err)
		}
		defer rows.Close()
		var parts []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			parts = append(parts, detail)
		}
		plan := strings.Join(parts, " | ")
		if !strings.Contains(plan, wantIdx) {
			t.Fatalf("query %q expected index %q, got: %s", query, wantIdx, plan)
		}
		if strings.Contains(plan, "USE TEMP B-TREE") {
			t.Fatalf("query %q should not USE TEMP B-TREE, got: %s", query, plan)
		}
	}

	assertPlan(
		fmt.Sprintf(`SELECT id FROM tasks WHERE archived = 0 AND project_root = '%s' ORDER BY created_at DESC, id DESC LIMIT 50`, proj),
		`idx_tasks_archived_proj_created`,
	)
	assertPlan(
		fmt.Sprintf(`SELECT id FROM tasks WHERE archived = 0 AND status = 'ready' AND project_root = '%s' AND type IN ('implement') ORDER BY created_at ASC, id ASC LIMIT 50`, proj),
		`idx_tasks_claim`,
	)
	assertPlan(
		`SELECT DISTINCT project_root FROM tasks WHERE archived = 0 AND status = 'ready'`,
		`idx_tasks_claim`,
	)
	assertPlan(
		`SELECT e.summary FROM task_events e WHERE e.kind = 'gate' AND e.created_at >= 1000`,
		`idx_task_events_kind_created`,
	)
	assertPlan(
		`SELECT task_id FROM task_runs WHERE worktree_path != '' ORDER BY worktree_inherited ASC, started_at DESC`,
		`idx_task_runs_worktree`,
	)
	assertPlan(
		`SELECT id FROM task_groups WHERE status = 'active' AND project_root = ''`,
		`idx_task_groups_status`,
	)

	// Verify YAML registry mtime cache hits on unchanged files and invalidates immediately on edit.
	globalDir := filepath.Join(t.TempDir(), "global")
	botDir := filepath.Join(globalDir, "bots", "coder")
	if err := os.MkdirAll(botDir, 0o755); err != nil {
		t.Fatal(err)
	}
	botYAML := filepath.Join(botDir, "bot.yaml")
	if err := os.WriteFile(botYAML, []byte("id: coder\nname: Coder V1\naccepts: [implement]\nruntime:\n  cli: codex\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(&config.Config{EnabledCLIs: []string{"codex"}}, nil, st, &fakeRuntime{}, ManagerOptions{GlobalDir: globalDir})

	reg1, err := mgr.loadRegistryForScope("")
	if err != nil || reg1.Bots["coder"].Name != "Coder V1" {
		t.Fatalf("initial loadRegistryForScope: %+v err=%v", reg1, err)
	}
	reg2, err := mgr.loadRegistryForScope("")
	if err != nil || reg2 != reg1 {
		t.Fatalf("expected cached *ScopeRegistry pointer hit on unchanged files")
	}

	// Edit bot.yaml with different size + explicit mtime bump -> cache must miss and reload V2.
	if err := os.WriteFile(botYAML, []byte("id: coder\nname: Coder V2 Updated\naccepts: [implement]\nruntime:\n  cli: codex\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(botYAML, future, future)

	reg3, err := mgr.loadRegistryForScope("")
	if err != nil || reg3.Bots["coder"].Name != "Coder V2 Updated" {
		t.Fatalf("expected registry mtime cache to invalidate on bot.yaml edit, got %q err=%v", reg3.Bots["coder"].Name, err)
	}
}
