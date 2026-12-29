package kimi

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func seedKimiBenchFixture(b *testing.B, numSessions, activeLines int) (*Adapter, string, string) {
	b.Helper()
	base := b.TempDir()
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "demo")
	if err := os.MkdirAll(projPath, 0o755); err != nil {
		b.Fatal(err)
	}

	var idxBuf strings.Builder
	var activeFile string
	for i := 0; i < numSessions; i++ {
		sessID := fmt.Sprintf("kimi-%04d", i)
		relDir := filepath.Join("sessions", sessID)
		wireDir := filepath.Join(base, relDir, "agents", "main")
		if err := os.MkdirAll(wireDir, 0o755); err != nil {
			b.Fatal(err)
		}
		fmt.Fprintf(&idxBuf, `{"sessionId":%q,"workDir":%q,"sessionDir":%q}`+"\n", sessID, projPath, relDir)
		wirePath := filepath.Join(wireDir, "wire.jsonl")
		lines := 20
		if i == 0 && activeLines > 0 {
			activeFile = wirePath
			lines = activeLines
		}
		var sb strings.Builder
		for j := 0; j < lines; j++ {
			if j%2 == 0 {
				fmt.Fprintf(&sb, `{"type":"context.append_message","time":1700000001,"message":{"role":"user","content":"Prompt %d"}}`+"\n", j)
			} else {
				fmt.Fprintf(&sb, `{"type":"context.append_message","time":1700000002,"message":{"role":"assistant","content":[{"type":"text","text":"Reply %d"}]}}`+"\n", j)
			}
		}
		if err := os.WriteFile(wirePath, []byte(sb.String()), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(base, "session_index.jsonl"), []byte(idxBuf.String()), 0o644); err != nil {
		b.Fatal(err)
	}
	return New(base, "kimi"), allowedRoot, activeFile
}

func BenchmarkKimiDiscover100Cached(b *testing.B) {
	a, allowedRoot, _ := seedKimiBenchFixture(b, 100, 0)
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

func BenchmarkKimiDiscover100With1Active2000Lines(b *testing.B) {
	a, allowedRoot, activeFile := seedKimiBenchFixture(b, 100, 2000)
	ctx := context.Background()
	if recs, err := a.Discover(ctx, []string{allowedRoot}); err != nil || len(recs) != 100 {
		b.Fatalf("warmup: len=%d err=%v", len(recs), err)
	}
	f, err := os.OpenFile(activeFile, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()
	line := `{"type":"context.append_message","time":1700000100,"message":{"role":"assistant","content":[{"type":"text","text":"Incremental kimi reply"}]}}` + "\n"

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

func TestKimiIncrementalTailIndexCacheAndInodeFallback(t *testing.T) {
	base := t.TempDir()
	allowedRoot := filepath.Join(base, "allowed")
	proj := filepath.Join(allowedRoot, "p")
	wireDir := filepath.Join(base, "sessions", "k1", "agents", "main")
	for _, d := range []string{proj, wireDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	idxPath := filepath.Join(base, "session_index.jsonl")
	if err := os.WriteFile(idxPath, []byte(fmt.Sprintf(`{"sessionId":"k1","workDir":%q,"sessionDir":"sessions/k1"}`+"\n", proj)), 0o644); err != nil {
		t.Fatal(err)
	}
	wirePath := filepath.Join(wireDir, "wire.jsonl")
	initWire := strings.Join([]string{
		`{"type":"context.append_message","time":1700000001,"message":{"role":"user","content":"Hi"}}`,
		`{"type":"context.append_message","time":1700000002,"message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(wirePath, []byte(initWire), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(base, "kimi")
	ctx := context.Background()
	// Two Discover calls with unchanged session_index.jsonl must parse index only once.
	if recs, err := a.Discover(ctx, []string{allowedRoot}); err != nil || len(recs) != 1 {
		t.Fatalf("Discover 1: err=%v recs=%+v", err, recs)
	}
	if recs, err := a.Discover(ctx, []string{allowedRoot}); err != nil || len(recs) != 1 {
		t.Fatalf("Discover 2: err=%v recs=%+v", err, recs)
	}
	if a.indexParseCount.Load() != 1 {
		t.Fatalf("expected session_index.jsonl parsed once, got %d", a.indexParseCount.Load())
	}

	// Append wire.jsonl -> incremental tail.
	f, _ := os.OpenFile(wirePath, os.O_APPEND|os.O_WRONLY, 0o644)
	_, _ = f.WriteString(`{"type":"context.append_message","time":1700000003,"message":{"role":"assistant","content":[{"type":"text","text":"Tail"}]}}` + "\n")
	_ = f.Close()
	rec, err := a.ParseSessionFile(wirePath)
	if err != nil || len(rec.Messages) != 3 || rec.Messages[2].Markdown != "Tail" || a.tailParseCount.Load() != 1 || a.fullParseCount.Load() != 1 {
		t.Fatalf("expected incremental tail: err=%v rec=%+v full=%d tail=%d", err, rec, a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Truncation + inode swap both fall back to full parse.
	short := `{"type":"context.append_message","time":1700000001,"message":{"role":"user","content":"Reset"}}` + "\n"
	if err := os.WriteFile(wirePath, []byte(short), 0o644); err != nil {
		t.Fatal(err)
	}
	if recT, err := a.ParseSessionFile(wirePath); err != nil || len(recT.Messages) != 1 || a.fullParseCount.Load() != 2 {
		t.Fatalf("expected full parse on truncation: err=%v rec=%+v full=%d", err, recT, a.fullParseCount.Load())
	}

	tmp := wirePath + ".new"
	if err := os.WriteFile(tmp, []byte(short+`{"type":"context.append_message","time":1700000005,"message":{"role":"assistant","content":[{"type":"text","text":"Swapped"}]}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, wirePath); err != nil {
		t.Fatal(err)
	}
	if recI, err := a.ParseSessionFile(wirePath); err != nil || len(recI.Messages) != 2 || a.fullParseCount.Load() != 3 {
		t.Fatalf("expected full parse on inode swap: err=%v rec=%+v full=%d", err, recI, a.fullParseCount.Load())
	}
}
