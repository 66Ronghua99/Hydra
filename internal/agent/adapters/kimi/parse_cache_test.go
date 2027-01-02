package kimi

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

func TestKimiIncrementalTailStepUUIDCoalescingAndConsolidation(t *testing.T) {
	base := t.TempDir()
	wireDir := filepath.Join(base, "sessions", "s1", "agents", "main")
	if err := os.MkdirAll(wireDir, 0o755); err != nil {
		t.Fatal(err)
	}
	wirePath := filepath.Join(wireDir, "wire.jsonl")

	// Initial file ends with an assistant content.part for step-1 (stored in baseMsgs).
	initial := strings.Join([]string{
		`{"type":"turn.prompt","time":1700000001,"input":"start"}`,
		`{"type":"context.append_loop_event","time":1700000002,"event":{"type":"content.part","stepUuid":"step-1","part":{"type":"text","text":"part one"}}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(wirePath, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(base, "kimi")
	rec1, err := a.ParseSessionFile(wirePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 1: %v", err)
	}
	if len(rec1.Messages) != 2 || rec1.Messages[1].Markdown != "part one" || rec1.LatestAssistantSeq != 2 {
		t.Fatalf("unexpected initial parse: %+v", rec1)
	}

	// Append a second content.part for the same stepUuid -> must coalesce across baseMsgs boundary via tail parse.
	appendLine := func(line string) {
		t.Helper()
		f, err := os.OpenFile(wirePath, os.O_APPEND|os.O_WRONLY, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(line + "\n"); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}

	appendLine(`{"type":"context.append_loop_event","time":1700000003,"event":{"type":"content.part","stepUuid":"step-1","part":{"type":"text","text":"part two"}}}`)
	rec2, err := a.ParseSessionFile(wirePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 2: %v", err)
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 1 {
		t.Fatalf("expected 1 full + 1 tail parse, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}
	if len(rec2.Messages) != 2 || rec2.Messages[1].Markdown != "part one\n\npart two" || rec2.LatestAssistantSeq != 2 {
		t.Fatalf("expected coalesced assistant msg without seq bump: %+v", rec2)
	}
	// Earlier returned record must remain untouched.
	if rec1.Messages[1].Markdown != "part one" {
		t.Fatalf("rec1 was mutated: %q", rec1.Messages[1].Markdown)
	}

	// Append a third part for step-1 (now coalescing across tailMsgs boundary) + a think block (stripped) + new step-2.
	appendLine(`{"type":"context.append_loop_event","time":1700000004,"event":{"type":"content.part","stepUuid":"step-1","part":{"type":"think","text":"internal reasoning"}}}`)
	appendLine(`{"type":"context.append_loop_event","time":1700000005,"event":{"type":"content.part","stepUuid":"step-1","part":{"type":"text","text":"part three"}}}`)
	appendLine(`{"type":"context.append_loop_event","time":1700000006,"event":{"type":"content.part","stepUuid":"step-2","part":{"type":"text","text":"next step"}}}`)
	rec3, err := a.ParseSessionFile(wirePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 3: %v", err)
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 2 {
		t.Fatalf("expected 1 full + 2 tail parses, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}
	if len(rec3.Messages) != 3 {
		t.Fatalf("expected 3 messages, got %d: %+v", len(rec3.Messages), rec3.Messages)
	}
	if rec3.Messages[1].Markdown != "part one\n\npart two\n\npart three" {
		t.Fatalf("unexpected step-1 coalesced markdown: %q", rec3.Messages[1].Markdown)
	}
	if rec3.Messages[2].Markdown != "next step" || rec3.Messages[2].Seq != 3 || rec3.LatestAssistantSeq != 3 {
		t.Fatalf("unexpected step-2 message: %+v", rec3.Messages[2])
	}

	// Append > adapters.DefaultMaxTailMsgsBeforeConsolidate messages to trigger tail consolidation into baseMsgs.
	var sb strings.Builder
	for i := 0; i < adapters.DefaultMaxTailMsgsBeforeConsolidate+5; i++ {
		fmt.Fprintf(&sb, `{"type":"context.append_message","time":%d,"message":{"role":"assistant","content":[{"type":"text","text":"bulk-%d"}]}}`+"\n", 1700000100+i, i)
	}
	f, err := os.OpenFile(wirePath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(sb.String()); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	rec4, err := a.ParseSessionFile(wirePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 4: %v", err)
	}
	wantLen := 3 + adapters.DefaultMaxTailMsgsBeforeConsolidate + 5
	if len(rec4.Messages) != wantLen {
		t.Fatalf("expected %d messages after consolidation, got %d", wantLen, len(rec4.Messages))
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 3 {
		t.Fatalf("expected 1 full + 3 tail parses, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Concurrent readers during another tail append must remain race-free.
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				if _, err := a.ParseSessionFile(wirePath); err != nil {
					t.Errorf("concurrent ParseSessionFile: %v", err)
				}
				if _, err := a.ParseSessionMetadata(wirePath); err != nil {
					t.Errorf("concurrent ParseSessionMetadata: %v", err)
				}
			}
		}()
	}
	appendLine(`{"type":"context.append_message","time":1700009999,"message":{"role":"assistant","content":"final"}}`)
	wg.Wait()

	rec5, err := a.ParseSessionFile(wirePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 5: %v", err)
	}
	if len(rec5.Messages) != wantLen+1 || rec5.Messages[len(rec5.Messages)-1].Markdown != "final" {
		t.Fatalf("unexpected final message count=%d last=%+v", len(rec5.Messages), rec5.Messages[len(rec5.Messages)-1])
	}
}

func TestExtractKimiAskAnswerEdgeCases(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "cancelled status returns empty",
			raw:  `{"status":"cancelled","answers":{"q":"yes"}}`,
			want: "",
		},
		{
			name: "error flag returns empty",
			raw:  `{"is_error":true,"output":"User selected: A"}`,
			want: "",
		},
		{
			name: "multi-key answers sorted deterministically",
			raw:  `{"answers":{"z_key":"Z","a_key":["A1","A2"]}}`,
			want: "a_key: A1, A2\nz_key: Z",
		},
		{
			name: "content block array wrapping JSON answers",
			raw:  `[{"type":"text","text":"{\"answers\":{\"Choice\":\"Option B\"}}"}]`,
			want: "Option B",
		},
		{
			name: "prefixed plain text strips wrapper and trailing note",
			raw:  `"User has answered your questions: Use PostgreSQL. You can now continue with the user's answers in mind."`,
			want: "Use PostgreSQL",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := extractKimiAskAnswer(json.RawMessage(tc.raw))
			if got != tc.want {
				t.Fatalf("extractKimiAskAnswer(%s) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}
