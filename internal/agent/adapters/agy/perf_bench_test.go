package agy

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func seedAgyBenchFixture(b *testing.B, numSessions int, activeLines int) (*Adapter, string, string, string) {
	b.Helper()
	base := b.TempDir()
	brainRoot := filepath.Join(base, "brain")
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "demo-proj")
	if err := os.MkdirAll(projPath, 0o755); err != nil {
		b.Fatal(err)
	}

	var smallBuf strings.Builder
	for m := 0; m < 10; m++ {
		fmt.Fprintf(&smallBuf, `{"step_index":%d,"type":"USER_INPUT","cwd":%q,"content":"User message %d","created_at":"2026-12-20T10:00:00Z"}`+"\n", m*2, projPath, m)
		fmt.Fprintf(&smallBuf, `{"step_index":%d,"type":"PLANNER_RESPONSE","content":"Assistant reply %d with markdown details","created_at":"2026-12-20T10:00:01Z"}`+"\n", m*2+1, m)
	}
	smallBody := smallBuf.String()

	dbPath := filepath.Join(base, "conversation_summaries.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		b.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE conversation_summaries (
		conversation_id TEXT PRIMARY KEY,
		title TEXT,
		workspace_uris TEXT,
		status TEXT,
		parent_conversation_id TEXT,
		nesting_depth INTEGER,
		last_modified_time TEXT
	)`); err != nil {
		b.Fatal(err)
	}

	tx, err := db.Begin()
	if err != nil {
		b.Fatal(err)
	}
	stmt, err := tx.Prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, 'IDLE', '', 0, '2026-12-20T10:00:05Z')`)
	if err != nil {
		b.Fatal(err)
	}

	var activeCompactPath string
	for i := 0; i < numSessions; i++ {
		convID := fmt.Sprintf("conv-%04d", i)
		logsDir := filepath.Join(brainRoot, convID, ".system_generated", "logs")
		if err := os.MkdirAll(logsDir, 0o755); err != nil {
			b.Fatal(err)
		}
		tp := filepath.Join(logsDir, "transcript.jsonl")
		if i == 0 && activeLines > 0 {
			activeCompactPath = tp
			var compactBuf, fullBuf strings.Builder
			// Line 1: historical truncated content that requires transcript_full.jsonl hydration.
			fmt.Fprintf(&compactBuf, `{"step_index":0,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Prefix <truncated 4096 bytes>","truncated_fields":["content"],"created_at":"2026-12-20T10:00:00Z"}`+"\n", projPath)
			fmt.Fprintf(&fullBuf, `{"step_index":0,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Prefix %s","created_at":"2026-12-20T10:00:00Z"}`+"\n", projPath, strings.Repeat("full-body-", 120))
			for j := 1; j < activeLines; j++ {
				rowType := "USER_INPUT"
				if j%2 == 1 {
					rowType = "PLANNER_RESPONSE"
				}
				line := fmt.Sprintf(`{"step_index":%d,"type":%q,"cwd":%q,"content":"Turn message %d with payload","created_at":"2026-12-20T10:00:01Z"}`+"\n", j, rowType, projPath, j)
				compactBuf.WriteString(line)
				fullBuf.WriteString(line)
			}
			if err := os.WriteFile(tp, []byte(compactBuf.String()), 0o644); err != nil {
				b.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(logsDir, "transcript_full.jsonl"), []byte(fullBuf.String()), 0o644); err != nil {
				b.Fatal(err)
			}
		} else {
			if err := os.WriteFile(tp, []byte(smallBody), 0o644); err != nil {
				b.Fatal(err)
			}
		}
		if _, err := stmt.Exec(convID, fmt.Sprintf("Session %d", i), fmt.Sprintf(`[%q]`, buildSQLiteFileURI(projPath, ""))); err != nil {
			b.Fatal(err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	_ = db.Close()

	a := New(brainRoot, "agy").WithOrcaSessionsRoot("off")
	return a, allowedRoot, projPath, activeCompactPath
}

func BenchmarkAgyDiscover200Cached(b *testing.B) {
	a, allowedRoot, _, _ := seedAgyBenchFixture(b, 200, 0)
	ctx := context.Background()
	// Warm cache.
	recs, err := a.Discover(ctx, []string{allowedRoot})
	if err != nil || len(recs) != 200 {
		b.Fatalf("warmup Discover: len=%d err=%v", len(recs), err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		recs, err := a.Discover(ctx, []string{allowedRoot})
		if err != nil || len(recs) != 200 {
			b.Fatalf("Discover: len=%d err=%v", len(recs), err)
		}
	}
}

func BenchmarkAgyDiscover200With1Active2000LinesHydrated(b *testing.B) {
	a, allowedRoot, projPath, activePath := seedAgyBenchFixture(b, 200, 2000)
	ctx := context.Background()
	recs, err := a.Discover(ctx, []string{allowedRoot})
	if err != nil || len(recs) != 200 {
		b.Fatalf("warmup Discover: len=%d err=%v", len(recs), err)
	}

	f, err := os.OpenFile(activePath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()

	appendLine := fmt.Sprintf(`{"step_index":9999,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Incremental delta line","created_at":"2026-12-20T10:05:00Z"}`+"\n", projPath)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := f.WriteString(appendLine); err != nil {
			b.Fatal(err)
		}
		recs, err := a.Discover(ctx, []string{allowedRoot})
		if err != nil || len(recs) != 200 {
			b.Fatalf("Discover: len=%d err=%v", len(recs), err)
		}
	}
}

func TestAgyIncrementalTailTruncationInodeWALAndAllowedRoots(t *testing.T) {
	base := t.TempDir()
	brainRoot := filepath.Join(base, "brain")
	allowedRoot := filepath.Join(base, "allowed")
	projPath := filepath.Join(allowedRoot, "repo")
	logsDir := filepath.Join(brainRoot, "conv-tail", ".system_generated", "logs")
	for _, d := range []string{projPath, logsDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	compactPath := filepath.Join(logsDir, "transcript.jsonl")
	fullPath := filepath.Join(logsDir, "transcript_full.jsonl")

	initialCompact := strings.Join([]string{
		fmt.Sprintf(`{"step_index":0,"type":"USER_INPUT","cwd":%q,"content":"Initial prompt","created_at":"2026-12-20T10:00:00Z"}`, projPath),
		`{"step_index":1,"type":"PLANNER_RESPONSE","content":"Start <truncated 100 bytes>","truncated_fields":["content"],"created_at":"2026-12-20T10:00:01Z"}`,
	}, "\n") + "\n"
	initialFull := strings.Join([]string{
		fmt.Sprintf(`{"step_index":0,"type":"USER_INPUT","cwd":%q,"content":"Initial prompt","created_at":"2026-12-20T10:00:00Z"}`, projPath),
		`{"step_index":1,"type":"PLANNER_RESPONSE","content":"Start full hydrated response","created_at":"2026-12-20T10:00:01Z"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(compactPath, []byte(initialCompact), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, []byte(initialFull), 0o644); err != nil {
		t.Fatal(err)
	}

	// Seed conversation_summaries.db in WAL mode so we can verify -wal invalidation.
	dbPath := filepath.Join(base, "conversation_summaries.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL;
		CREATE TABLE conversation_summaries (
			conversation_id TEXT PRIMARY KEY,
			title TEXT,
			workspace_uris TEXT,
			status TEXT,
			parent_conversation_id TEXT,
			nesting_depth INTEGER,
			last_modified_time TEXT
		);
		INSERT INTO conversation_summaries VALUES ('conv-tail', 'Title v1', ?, 'IDLE', '', 0, '2026-12-20T10:00:05Z');`,
		fmt.Sprintf(`[%q]`, buildSQLiteFileURI(projPath, ""))); err != nil {
		t.Fatal(err)
	}

	a := New(brainRoot, "agy").WithOrcaSessionsRoot("off")
	ctx := context.Background()

	// 1. First Discover does full parse + 1 full hydration scan + 1 summary DB query.
	recs, err := a.Discover(ctx, []string{allowedRoot})
	if err != nil || len(recs) != 1 || recs[0].Title != "Title v1" || recs[0].LatestAssistantMarkdown != "Start full hydrated response" {
		t.Fatalf("initial Discover unexpected: err=%v recs=%+v", err, recs)
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 0 || a.fullHydrateScans.Load() != 1 {
		t.Fatalf("unexpected initial counters: full=%d tail=%d hydrate=%d", a.fullParseCount.Load(), a.tailParseCount.Load(), a.fullHydrateScans.Load())
	}

	// 2. Append a non-content GENERIC tool output + new PLANNER_RESPONSE -> incremental tail, 0 re-hydration!
	f, err := os.OpenFile(compactPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"step_index":2,"type":"GENERIC","content":"secret tool output","status":"DONE"}` + "\n")
	_ = f.Close()

	recNonContent, err := a.ParseSessionFile(compactPath)
	if err != nil {
		t.Fatal(err)
	}
	if recNonContent.LatestAssistantSeq != 2 {
		t.Fatalf("Content-Only Sync violated on incremental tail: expected seq=2, got %d", recNonContent.LatestAssistantSeq)
	}
	if a.tailParseCount.Load() != 1 || a.fullParseCount.Load() != 1 || a.fullHydrateScans.Load() != 1 {
		t.Fatalf("expected incremental tail with 0 re-hydration: full=%d tail=%d hydrate=%d", a.fullParseCount.Load(), a.tailParseCount.Load(), a.fullHydrateScans.Load())
	}

	// Append a real assistant reply AND append to transcript_full.jsonl (non-truncated): still 0 full hydration scans!
	f, _ = os.OpenFile(compactPath, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = f.WriteString(`{"step_index":3,"type":"PLANNER_RESPONSE","content":"Second answer","created_at":"2026-12-20T10:01:00Z"}` + "\n")
	_ = f.Close()
	ff, _ := os.OpenFile(fullPath, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = ff.WriteString(`{"step_index":3,"type":"PLANNER_RESPONSE","content":"Second answer","created_at":"2026-12-20T10:01:00Z"}` + "\n")
	_ = ff.Close()

	recAppended, err := a.ParseSessionFile(compactPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(recAppended.Messages) != 3 || recAppended.Messages[1].Markdown != "Start full hydrated response" || recAppended.Messages[2].Markdown != "Second answer" {
		t.Fatalf("incremental tail lost prior hydrated message or new reply: %+v", recAppended.Messages)
	}
	if a.tailParseCount.Load() != 2 || a.fullParseCount.Load() != 1 || a.fullHydrateScans.Load() != 1 {
		t.Fatalf("expected second incremental tail with 0 re-hydration: full=%d tail=%d hydrate=%d", a.fullParseCount.Load(), a.tailParseCount.Load(), a.fullHydrateScans.Load())
	}

	// 3. Truncate transcript.jsonl -> must fall back to full parse.
	shortCompact := fmt.Sprintf(`{"step_index":0,"type":"USER_INPUT","cwd":%q,"content":"Truncated reset","created_at":"2026-12-20T10:02:00Z"}`+"\n", projPath)
	if err := os.WriteFile(compactPath, []byte(shortCompact), 0o644); err != nil {
		t.Fatal(err)
	}
	recTrunc, err := a.ParseSessionFile(compactPath)
	if err != nil || len(recTrunc.Messages) != 1 || recTrunc.Messages[0].Markdown != "Truncated reset" {
		t.Fatalf("truncation fallback failed: err=%v rec=%+v", err, recTrunc)
	}
	if a.fullParseCount.Load() != 2 {
		t.Fatalf("expected fullParseCount=2 after truncation, got %d", a.fullParseCount.Load())
	}

	// 4. Atomic rename with NEW inode (even larger size) -> must fall back to full parse!
	tmpNew := compactPath + ".new"
	replacedCompact := shortCompact + `{"step_index":1,"type":"PLANNER_RESPONSE","content":"Fresh inode reply","created_at":"2026-12-20T10:03:00Z"}` + "\n"
	if err := os.WriteFile(tmpNew, []byte(replacedCompact), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpNew, compactPath); err != nil {
		t.Fatal(err)
	}
	recNewInode, err := a.ParseSessionFile(compactPath)
	if err != nil || len(recNewInode.Messages) != 2 || recNewInode.Messages[1].Markdown != "Fresh inode reply" {
		t.Fatalf("inode-swap fallback failed: err=%v rec=%+v", err, recNewInode)
	}
	if a.fullParseCount.Load() != 3 {
		t.Fatalf("expected fullParseCount=3 after inode swap, got %d", a.fullParseCount.Load())
	}

	// 5. WAL update on conversation_summaries.db without touching main .db file invalidates summary cache immediately.
	queriesBefore := a.summaryQueryCount.Load()
	if _, err := db.Exec(`UPDATE conversation_summaries SET title = 'Title v2 via WAL', status = 'RUNNING' WHERE conversation_id = 'conv-tail'`); err != nil {
		t.Fatal(err)
	}
	// Ensure mtime advances even on coarse filesystems.
	walPath := dbPath + "-wal"
	if info, serr := os.Stat(walPath); serr == nil {
		future := info.ModTime().Add(2 * time.Second)
		_ = os.Chtimes(walPath, future, future)
	}
	recsWAL, err := a.Discover(ctx, []string{allowedRoot})
	if err != nil || len(recsWAL) != 1 || recsWAL[0].Title != "Title v2 via WAL" {
		t.Fatalf("expected -wal update to invalidate summary cache immediately, err=%v recs=%+v", err, recsWAL)
	}
	if a.summaryQueryCount.Load() <= queriesBefore {
		t.Fatalf("expected summaryQueryCount to increment after -wal update")
	}

	// 6. [W2-1] AllowedRoots change must NEVER be bypassed by cache!
	otherRoot := filepath.Join(base, "other-root")
	_ = os.MkdirAll(otherRoot, 0o755)
	recsDenied, err := a.Discover(ctx, []string{otherRoot})
	if err != nil || len(recsDenied) != 0 {
		t.Fatalf("expected 0 sessions when AllowedRoots excludes projPath, err=%v recs=%+v", err, recsDenied)
	}
}
