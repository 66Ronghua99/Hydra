package omp

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

func TestOMPPartialTrailingNewlineFallsBackToFullParse(t *testing.T) {
	base := t.TempDir()
	sessionDir := filepath.Join(base, "--tmp-proj--")
	if err := os.MkdirAll(sessionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(sessionDir, "partial-nl.jsonl")

	// Write a valid session header + user message plus a partial trailing JSON line without '\n'.
	initial := strings.Join([]string{
		`{"type":"session","id":"sess-partial","cwd":"/tmp/proj","timestamp":"2026-03-01T10:00:00Z"}`,
		`{"type":"message","timestamp":"2026-03-01T10:00:01Z","message":{"role":"user","content":"first"}}`,
	}, "\n") + "\n" + `{"type":"message","timestamp":"2026-03-01T10:00:02Z","message":{"role":"assistant","content":"sec`
	if err := os.WriteFile(filePath, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(base, "omp")
	a.nowFunc = func() time.Time { return time.Date(2026, 3, 1, 10, 1, 0, 0, time.UTC) }

	rec1, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 1: %v", err)
	}
	if len(rec1.Messages) != 1 || rec1.Messages[0].Markdown != "first" {
		t.Fatalf("expected 1 message before partial line completes, got %+v", rec1.Messages)
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 0 {
		t.Fatalf("expected 1 full + 0 tail parse, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Finish the truncated line with a trailing newline; because endedCleanNL was false,
	// nextTailOffset must have been 0 so this parse falls back to a full parse and recovers "second".
	f, err := os.OpenFile(filePath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`ond","stopReason":"stop"}}` + "\n"); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	rec2, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 2: %v", err)
	}
	if len(rec2.Messages) != 2 || rec2.Messages[1].Markdown != "second" {
		t.Fatalf("expected recovered second message, got %+v", rec2.Messages)
	}
	if a.fullParseCount.Load() != 2 || a.tailParseCount.Load() != 0 {
		t.Fatalf("expected fallback to full parse after partial trailing newline, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Now that the file ended with a clean newline, subsequent appends must use incremental tail parsing.
	f, err = os.OpenFile(filePath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"type":"message","timestamp":"2026-03-01T10:00:03Z","message":{"role":"assistant","content":"third","stopReason":"stop"}}` + "\n"); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	rec3, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 3: %v", err)
	}
	if len(rec3.Messages) != 3 || rec3.Messages[2].Markdown != "third" {
		t.Fatalf("expected 3 messages after clean tail append, got %+v", rec3.Messages)
	}
	if a.fullParseCount.Load() != 2 || a.tailParseCount.Load() != 1 {
		t.Fatalf("expected 2 full + 1 tail parse, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}
}

func TestOMPIncrementalTailConsolidationAndConcurrentReads(t *testing.T) {
	base := t.TempDir()
	sessionDir := filepath.Join(base, "--tmp-proj--")
	if err := os.MkdirAll(sessionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(sessionDir, "tail-race.jsonl")

	initial := strings.Join([]string{
		`{"type":"session","id":"sess-race","cwd":"/tmp/proj","timestamp":"2026-03-01T10:00:00Z"}`,
		`{"type":"message","timestamp":"2026-03-01T10:00:01Z","message":{"role":"user","content":"start"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filePath, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(base, "omp")
	a.nowFunc = func() time.Time { return time.Date(2026, 3, 1, 10, 1, 0, 0, time.UTC) }

	rec1, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 1: %v", err)
	}
	if len(rec1.Messages) != 1 || rec1.Messages[0].Markdown != "start" {
		t.Fatalf("unexpected initial messages: %+v", rec1.Messages)
	}

	appendLines := func(lines ...string) {
		t.Helper()
		f, err := os.OpenFile(filePath, os.O_APPEND|os.O_WRONLY, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(strings.Join(lines, "\n") + "\n"); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}

	// Append > adapters.DefaultMaxTailMsgsBeforeConsolidate messages to trigger consolidation into baseMsgs.
	bulk := make([]string, 0, adapters.DefaultMaxTailMsgsBeforeConsolidate+4)
	for i := 0; i < adapters.DefaultMaxTailMsgsBeforeConsolidate+4; i++ {
		bulk = append(bulk, fmt.Sprintf(
			`{"type":"message","timestamp":"2026-03-01T10:00:10Z","message":{"role":"assistant","content":"bulk-%d","stopReason":"stop"}}`,
			i,
		))
	}
	appendLines(bulk...)

	rec2, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 2: %v", err)
	}
	wantLen := 1 + adapters.DefaultMaxTailMsgsBeforeConsolidate + 4
	if len(rec2.Messages) != wantLen {
		t.Fatalf("expected %d messages after consolidation, got %d", wantLen, len(rec2.Messages))
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 1 {
		t.Fatalf("expected 1 full + 1 tail parse, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Concurrent full-parse and metadata-only cache reads during another tail append must remain race-free.
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				if _, err := a.ParseSessionFile(filePath); err != nil {
					t.Errorf("concurrent ParseSessionFile: %v", err)
				}
				meta, err := a.ParseSessionMetadata(filePath)
				if err != nil {
					t.Errorf("concurrent ParseSessionMetadata: %v", err)
				} else if meta.Messages != nil {
					t.Errorf("expected nil Messages from ParseSessionMetadata, got len=%d", len(meta.Messages))
				}
			}
		}()
	}
	appendLines(`{"type":"message","timestamp":"2026-03-01T10:00:20Z","message":{"role":"assistant","content":"final","stopReason":"stop"}}`)
	wg.Wait()

	rec3, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 3: %v", err)
	}
	if len(rec3.Messages) != wantLen+1 || rec3.Messages[len(rec3.Messages)-1].Markdown != "final" {
		t.Fatalf("unexpected final record: count=%d last=%+v", len(rec3.Messages), rec3.Messages[len(rec3.Messages)-1])
	}
}
