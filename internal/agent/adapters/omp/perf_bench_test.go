package omp

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func seedOMPBenchFixture(b *testing.B, numSessions, activeLines int) (*Adapter, string, string) {
	b.Helper()
	base := b.TempDir()
	root := filepath.Join(base, "sessions")
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "demo")
	if err := os.MkdirAll(projPath, 0o755); err != nil {
		b.Fatal(err)
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		b.Fatal(err)
	}

	var activeFile string
	for i := 0; i < numSessions; i++ {
		fp := filepath.Join(root, fmt.Sprintf("omp-%04d.jsonl", i))
		var sb strings.Builder
		fmt.Fprintf(&sb, `{"type":"session","id":"omp-%04d","cwd":%q,"timestamp":"2026-12-20T10:00:00Z"}`+"\n", i, projPath)
		lines := 20
		if i == 0 && activeLines > 0 {
			activeFile = fp
			lines = activeLines
		}
		for j := 0; j < lines; j++ {
			if j%2 == 0 {
				fmt.Fprintf(&sb, `{"type":"message","timestamp":"2026-12-20T10:00:01Z","message":{"role":"user","content":"Prompt %d"}}`+"\n", j)
			} else {
				fmt.Fprintf(&sb, `{"type":"message","timestamp":"2026-12-20T10:00:02Z","message":{"role":"assistant","stopReason":"end_turn","content":[{"type":"text","text":"Reply %d"}]}}`+"\n", j)
			}
		}
		if err := os.WriteFile(fp, []byte(sb.String()), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	return New(root, "omp"), allowedRoot, activeFile
}

func BenchmarkOMPDiscover100Cached(b *testing.B) {
	a, allowedRoot, _ := seedOMPBenchFixture(b, 100, 0)
	ctx := context.Background()
	if recs, err := a.Discover(ctx, []string{allowedRoot}); err != nil || len(recs) != 100 {
		b.Fatalf("warmup: len=%d err=%v", len(recs), err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		recs, err := a.Discover(ctx, []string{allowedRoot})
		if err != nil || len(recs) != 100 {
			b.Fatalf("Discover: len=%d err=%v", len(recs), err)
		}
	}
}

func BenchmarkOMPDiscover100With1Active2000Lines(b *testing.B) {
	a, allowedRoot, activeFile := seedOMPBenchFixture(b, 100, 2000)
	ctx := context.Background()
	if recs, err := a.Discover(ctx, []string{allowedRoot}); err != nil || len(recs) != 100 {
		b.Fatalf("warmup: len=%d err=%v", len(recs), err)
	}
	f, err := os.OpenFile(activeFile, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()
	line := `{"type":"message","timestamp":"2026-12-20T10:05:00Z","message":{"role":"assistant","stopReason":"end_turn","content":[{"type":"text","text":"Incremental omp reply"}]}}` + "\n"

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := f.WriteString(line); err != nil {
			b.Fatal(err)
		}
		recs, err := a.Discover(ctx, []string{allowedRoot})
		if err != nil || len(recs) != 100 {
			b.Fatalf("Discover: len=%d err=%v", len(recs), err)
		}
	}
}

func TestOMPIncrementalTailTruncationInodeAndContentOnly(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "sessions")
	allowedRoot := filepath.Join(base, "allowed")
	proj := filepath.Join(allowedRoot, "p")
	for _, d := range []string{root, proj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	fp := filepath.Join(root, "s1.jsonl")
	initData := strings.Join([]string{
		fmt.Sprintf(`{"type":"session","id":"omp-1","cwd":%q,"timestamp":"2026-12-20T10:00:00Z"}`, proj),
		`{"type":"message","timestamp":"2026-12-20T10:00:01Z","message":{"role":"user","content":"Hello"}}`,
		`{"type":"message","timestamp":"2026-12-20T10:00:02Z","message":{"role":"assistant","stopReason":"end_turn","content":[{"type":"text","text":"World"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(fp, []byte(initData), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(root, "omp")
	recs, err := a.Discover(context.Background(), []string{allowedRoot})
	if err != nil || len(recs) != 1 || len(recs[0].Messages) != 0 || recs[0].LatestAssistantMarkdown != "World" {
		t.Fatalf("initial Discover: err=%v recs=%+v", err, recs)
	}

	// Append toolResult (non-content) -> tail parse, seq unchanged.
	f, _ := os.OpenFile(fp, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = f.WriteString(`{"type":"message","timestamp":"2026-12-20T10:00:03Z","message":{"role":"toolResult","toolName":"bash","content":"secret"}}` + "\n")
	_ = f.Close()
	rec1, err := a.ParseSessionFile(fp)
	if err != nil || rec1.LatestAssistantSeq != 2 || a.tailParseCount.Load() != 1 || a.fullParseCount.Load() != 1 {
		t.Fatalf("expected tail parse without seq advance: err=%v rec=%+v full=%d tail=%d", err, rec1, a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Truncation falls back to full parse.
	short := fmt.Sprintf(`{"type":"session","id":"omp-1","cwd":%q,"timestamp":"2026-12-20T10:00:00Z"}`, proj) + "\n" +
		`{"type":"message","timestamp":"2026-12-20T10:00:01Z","message":{"role":"user","content":"Truncated"}}` + "\n"
	if err := os.WriteFile(fp, []byte(short), 0o644); err != nil {
		t.Fatal(err)
	}
	rec2, err := a.ParseSessionFile(fp)
	if err != nil || len(rec2.Messages) != 1 || rec2.Messages[0].Markdown != "Truncated" || a.fullParseCount.Load() != 2 {
		t.Fatalf("expected full parse on truncation, err=%v rec=%+v full=%d", err, rec2, a.fullParseCount.Load())
	}

	// Inode swap falls back to full parse.
	tmp := fp + ".new"
	bigger := short + `{"type":"message","timestamp":"2026-12-20T10:00:04Z","message":{"role":"assistant","stopReason":"end_turn","content":[{"type":"text","text":"Swapped"}]}}` + "\n"
	if err := os.WriteFile(tmp, []byte(bigger), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, fp); err != nil {
		t.Fatal(err)
	}
	rec3, err := a.ParseSessionFile(fp)
	if err != nil || len(rec3.Messages) != 2 || rec3.Messages[1].Markdown != "Swapped" || a.fullParseCount.Load() != 3 {
		t.Fatalf("expected full parse on inode swap, err=%v rec=%+v full=%d", err, rec3, a.fullParseCount.Load())
	}
}
