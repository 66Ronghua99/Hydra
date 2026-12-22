package codex

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func seedCodexBenchFixture(b *testing.B, numSessions, activeLines int) (*Adapter, string, string, string) {
	b.Helper()
	base := b.TempDir()
	root := filepath.Join(base, "sessions")
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "demo")
	if err := os.MkdirAll(projPath, 0o755); err != nil {
		b.Fatal(err)
	}

	var activeFile string
	for i := 0; i < numSessions; i++ {
		dir := filepath.Join(root, "2026", "12", "20")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			b.Fatal(err)
		}
		fp := filepath.Join(dir, fmt.Sprintf("rollout-%04d.jsonl", i))
		var sb strings.Builder
		fmt.Fprintf(&sb, `{"type":"session_meta","timestamp":"2026-12-20T10:00:00Z","payload":{"id":"th-%04d","cwd":%q}}`+"\n", i, projPath)
		lines := 20
		if i == 0 && activeLines > 0 {
			activeFile = fp
			lines = activeLines
		}
		for j := 0; j < lines; j++ {
			if j%2 == 0 {
				fmt.Fprintf(&sb, `{"type":"response_item","timestamp":"2026-12-20T10:00:01Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"User prompt %d"}]}}`+"\n", j)
			} else {
				fmt.Fprintf(&sb, `{"type":"response_item","timestamp":"2026-12-20T10:00:02Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Assistant reply %d"}]}}`+"\n", j)
			}
		}
		if err := os.WriteFile(fp, []byte(sb.String()), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	return New(root, "codex"), allowedRoot, projPath, activeFile
}

func BenchmarkCodexDiscover100Cached(b *testing.B) {
	a, allowedRoot, _, _ := seedCodexBenchFixture(b, 100, 0)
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

func BenchmarkCodexDiscover100With1Active2000Lines(b *testing.B) {
	a, allowedRoot, _, activeFile := seedCodexBenchFixture(b, 100, 2000)
	ctx := context.Background()
	if recs, err := a.Discover(ctx, []string{allowedRoot}); err != nil || len(recs) != 100 {
		b.Fatalf("warmup: len=%d err=%v", len(recs), err)
	}
	f, err := os.OpenFile(activeFile, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()
	line := `{"type":"response_item","timestamp":"2026-12-20T10:05:00Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Incremental codex reply"}]}}` + "\n"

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

func TestCodexIncrementalTailTruncationInodeAndAllowedRoots(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "sessions")
	allowedRoot := filepath.Join(base, "allowed")
	proj := filepath.Join(allowedRoot, "p")
	for _, d := range []string{root, proj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	fp := filepath.Join(root, "rollout-1.jsonl")
	initData := strings.Join([]string{
		fmt.Sprintf(`{"type":"session_meta","timestamp":"2026-12-20T10:00:00Z","payload":{"id":"th-1","cwd":%q}}`, proj),
		`{"type":"response_item","timestamp":"2026-12-20T10:00:01Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Hello"}]}}`,
		`{"type":"response_item","timestamp":"2026-12-20T10:00:02Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"World"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(fp, []byte(initData), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(root, "codex")
	ctx := context.Background()
	recs, err := a.Discover(ctx, []string{allowedRoot})
	if err != nil || len(recs) != 1 || len(recs[0].Messages) != 0 || recs[0].LatestAssistantMarkdown != "World" {
		t.Fatalf("initial Discover unexpected: err=%v recs=%+v", err, recs)
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 0 {
		t.Fatalf("unexpected counts: full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Append non-content reasoning/tool line + assistant line -> incremental tail, Content-Only Sync preserved.
	f, _ := os.OpenFile(fp, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = f.WriteString(`{"type":"response_item","timestamp":"2026-12-20T10:00:03Z","payload":{"type":"reasoning","content":[{"type":"text","text":"secret"}]}}` + "\n")
	_ = f.Close()
	rec1, err := a.ParseSessionFile(fp)
	if err != nil || rec1.LatestAssistantSeq != 2 || a.tailParseCount.Load() != 1 || a.fullParseCount.Load() != 1 {
		t.Fatalf("expected incremental tail with unchanged seq=2, err=%v rec=%+v full=%d tail=%d", err, rec1, a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	f, _ = os.OpenFile(fp, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = f.WriteString(`{"type":"response_item","timestamp":"2026-12-20T10:00:04Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Tail reply"}]}}` + "\n")
	_ = f.Close()
	rec2, err := a.ParseSessionFile(fp)
	if err != nil || len(rec2.Messages) != 3 || rec2.Messages[2].Markdown != "Tail reply" || a.tailParseCount.Load() != 2 || a.fullParseCount.Load() != 1 {
		t.Fatalf("expected incremental tail reply, err=%v rec=%+v full=%d tail=%d", err, rec2, a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Truncation falls back to full parse.
	short := fmt.Sprintf(`{"type":"session_meta","timestamp":"2026-12-20T10:00:00Z","payload":{"id":"th-1","cwd":%q}}`, proj) + "\n" +
		`{"type":"response_item","timestamp":"2026-12-20T10:00:01Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Reset"}]}}` + "\n"
	if err := os.WriteFile(fp, []byte(short), 0o644); err != nil {
		t.Fatal(err)
	}
	rec3, err := a.ParseSessionFile(fp)
	if err != nil || len(rec3.Messages) != 1 || rec3.Messages[0].Markdown != "Reset" || a.fullParseCount.Load() != 2 {
		t.Fatalf("expected full parse fallback on truncation, err=%v rec=%+v full=%d", err, rec3, a.fullParseCount.Load())
	}

	// Inode swap (larger size via rename) falls back to full parse.
	tmp := fp + ".new"
	bigger := short + `{"type":"response_item","timestamp":"2026-12-20T10:00:05Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Swapped"}]}}` + "\n"
	if err := os.WriteFile(tmp, []byte(bigger), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, fp); err != nil {
		t.Fatal(err)
	}
	rec4, err := a.ParseSessionFile(fp)
	if err != nil || len(rec4.Messages) != 2 || rec4.Messages[1].Markdown != "Swapped" || a.fullParseCount.Load() != 3 {
		t.Fatalf("expected full parse fallback on inode swap, err=%v rec=%+v full=%d", err, rec4, a.fullParseCount.Load())
	}

	// [W2-1] AllowedRoots live check never bypassed.
	other := filepath.Join(base, "other")
	_ = os.MkdirAll(other, 0o755)
	denied, err := a.Discover(ctx, []string{other})
	if err != nil || len(denied) != 0 {
		t.Fatalf("expected 0 sessions outside AllowedRoots, err=%v recs=%+v", err, denied)
	}
}
