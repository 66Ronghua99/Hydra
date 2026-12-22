package store

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func BenchmarkStateStoreSync200NoChange(b *testing.B) {
	st, err := Open(filepath.Join(b.TempDir(), "state.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()

	const n = 200
	ids := make([]string, n)
	md := "Latest assistant markdown reply with details and summary."
	for i := 0; i < n; i++ {
		ids[i] = fmt.Sprintf("sess-%04d", i)
		if _, _, err := st.SyncSessionBaselineOrUpdate("codex", ids[i], 10, md, 9, true, 1); err != nil {
			b.Fatal(err)
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for j := 0; j < n; j++ {
			if _, hasNew, err := st.SyncSessionBaselineOrUpdate("codex", ids[j], 10, md, 9, false, 1); err != nil || hasNew {
				b.Fatalf("unexpected sync result: hasNew=%v err=%v", hasNew, err)
			}
			if got, err := st.Get("codex", ids[j]); err != nil || got == nil {
				b.Fatalf("unexpected Get result: got=%v err=%v", got, err)
			}
		}
	}
}

func TestStateStoreWriteThroughCacheConsistencyAndQueryPlans(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "state.db")
	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	// Verify tiered PRAGMAs on state.db.
	var syncMode int
	if err := st.db.QueryRow(`PRAGMA synchronous`).Scan(&syncMode); err != nil {
		t.Fatalf("PRAGMA synchronous: %v", err)
	}
	if syncMode != 1 { // NORMAL = 1
		t.Fatalf("expected state.db synchronous=NORMAL (1), got %d", syncMode)
	}

	// Verify write-through cache parity across every mutator.
	if _, hasNew, err := st.SyncSessionBaselineOrUpdate("agy", "s1", 2, "Hello", 1, false, 2); err != nil || !hasNew {
		t.Fatalf("SyncSessionBaselineOrUpdate: hasNew=%v err=%v", hasNew, err)
	}
	if err := st.MarkRead("agy", "s1", 2); err != nil {
		t.Fatalf("MarkRead: %v", err)
	}
	if err := st.SetWatched("agy", "s1", true); err != nil {
		t.Fatalf("SetWatched: %v", err)
	}
	if err := st.SetPinned("agy", "s1", true); err != nil {
		t.Fatalf("SetPinned: %v", err)
	}
	if err := st.SetCustomTitle("agy", "s1", "My Custom Title"); err != nil {
		t.Fatalf("SetCustomTitle: %v", err)
	}
	if err := st.DismissError("agy", "s1", 12345); err != nil {
		t.Fatalf("DismissError: %v", err)
	}
	if err := st.MarkRemoteOrigin("agy", "s1", true); err != nil {
		t.Fatalf("MarkRemoteOrigin: %v", err)
	}
	perm, model := "workspace-write", "gpt-5"
	if err := st.SetSessionConfig("agy", "s1", &perm, &model, nil, nil); err != nil {
		t.Fatalf("SetSessionConfig: %v", err)
	}

	got, err := st.Get("agy", "s1")
	if err != nil || got == nil {
		t.Fatalf("Get(s1): got=%v err=%v", got, err)
	}
	if !got.Watched || !got.Pinned || got.LastReadSeq != 2 || got.CustomTitle != "My Custom Title" ||
		got.DismissedErrorAt != 12345 || !got.EverRemote || got.PermissionMode != perm || got.Model != model {
		t.Fatalf("write-through cache mismatch: %+v", got)
	}

	// Re-verify persisted DB state matches cache identically.
	rawDB, err := getSessionState(st.db, "agy", "s1")
	if err != nil || rawDB == nil || *rawDB != *got {
		t.Fatalf("cache vs DB drift: cache=%+v db=%+v err=%v", got, rawDB, err)
	}

	// DeleteSessionState must evict cache cleanly.
	if err := st.DeleteSessionState("agy", "s1"); err != nil {
		t.Fatalf("DeleteSessionState: %v", err)
	}
	if gone, err := st.Get("agy", "s1"); err != nil || gone != nil {
		t.Fatalf("expected deleted session to be absent from cache, got %+v err=%v", gone, err)
	}

	// Verify EXPLAIN QUERY PLAN uses partial index for ListSeededSessions and created index for checkpoints.
	assertPlanUsesIndex := func(query string, wantIdx string) {
		t.Helper()
		rows, err := st.db.Query("EXPLAIN QUERY PLAN " + query)
		if err != nil {
			t.Fatalf("EXPLAIN %q: %v", query, err)
		}
		defer rows.Close()
		var details []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			details = append(details, detail)
		}
		joined := strings.Join(details, " | ")
		if !strings.Contains(joined, wantIdx) {
			t.Fatalf("query %q expected index %q, got plan: %s", query, wantIdx, joined)
		}
		if strings.Contains(joined, "USE TEMP B-TREE") {
			t.Fatalf("query %q should not USE TEMP B-TREE, got plan: %s", query, joined)
		}
	}

	assertPlanUsesIndex(
		`SELECT agent_type, session_id FROM session_state WHERE hidden = 0 AND pending_context_seed = 1`,
		`idx_session_state_seeded`,
	)
	assertPlanUsesIndex(
		`SELECT id FROM session_checkpoints WHERE agent_type = 'agy' AND session_id = 's1' AND kind = 'pre_turn' ORDER BY created_at DESC`,
		`idx_session_checkpoints_created`,
	)
}
