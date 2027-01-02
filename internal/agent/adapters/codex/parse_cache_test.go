package codex

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

func TestParseCodexLineStateTransitionsAndErrorClearing(t *testing.T) {
	rec := &adapters.SessionRecord{AgentType: "codex", Status: "idle", UpdatedAt: 1700000000}
	state := newCodexParseState()

	lines := []string{
		`{"type":"session_meta","timestamp":"2026-03-01T10:00:00Z","payload":{"id":"sess-unit","cwd":"/tmp/proj"}}`,
		`{"type":"event_msg","timestamp":"2026-03-01T10:00:01Z","payload":{"type":"turn_started","turn_id":"turn-1"}}`,
		`{"type":"response_item","timestamp":"2026-03-01T10:00:02Z","payload":{"type":"function_call","name":"request_user_input","call_id":"call-1","arguments":"{\"questions\":[{\"id\":\"q2\",\"header\":\"Second\"},{\"id\":\"q1\",\"header\":\"First\"}]}"}}`,
		`{"type":"event_msg","timestamp":"2026-03-01T10:00:03Z","payload":{"type":"stream_error","error":"rate limited","will_retry":false}}`,
	}
	for _, l := range lines {
		parseCodexLine([]byte(l), rec, state)
	}
	if rec.SessionID != "sess-unit" || rec.ProjectPath != "/tmp/proj" {
		t.Fatalf("unexpected session meta: %+v", rec)
	}
	if !state.hasUnrecoveredErr || state.hasOpenTask || state.lastErr == "" || state.currentTurnID != "turn-1" {
		t.Fatalf("unexpected error state: %+v", state)
	}
	if _, ok := state.requestUserInputCalls["call-1"]; !ok {
		t.Fatalf("expected call-1 to be tracked in requestUserInputCalls")
	}

	// Answering request_user_input clears the unrecovered error, preserves question order/labels, and uses currentTurnID.
	parseCodexLine(
		[]byte(`{"type":"response_item","timestamp":"2026-03-01T10:00:04Z","payload":{"type":"function_call_output","call_id":"call-1","output":"{\"answers\":{\"q1\":\"Alpha\",\"q2\":[\"Beta\",\"Gamma\"]}}"}}`),
		rec,
		state,
	)
	if state.hasUnrecoveredErr || state.lastErr != "" || state.lastErrAt != 0 {
		t.Fatalf("expected unrecovered error cleared after user input reply, got %+v", state)
	}
	if len(rec.Messages) != 1 {
		t.Fatalf("expected 1 message, got %d", len(rec.Messages))
	}
	msg := rec.Messages[0]
	wantMD := "Second: Beta, Gamma\nFirst: Alpha"
	if msg.Role != "user" || msg.Markdown != wantMD || msg.TurnID != "turn-1" || msg.Seq != 1 {
		t.Fatalf("unexpected reply message: %+v, want markdown %q", msg, wantMD)
	}
	if _, stillTracked := state.requestUserInputCalls["call-1"]; stillTracked {
		t.Fatalf("expected call-1 to be deleted after output handling")
	}

	// Duplicate function_call_output for the same call_id must be ignored.
	parseCodexLine(
		[]byte(`{"type":"response_item","timestamp":"2026-03-01T10:00:05Z","payload":{"type":"function_call_output","call_id":"call-1","output":"{\"answers\":{\"q1\":\"Dup\"}}"}}`),
		rec,
		state,
	)
	if len(rec.Messages) != 1 {
		t.Fatalf("expected duplicate output ignored, got %d messages", len(rec.Messages))
	}
}

func TestCodexIncrementalTailRequestUserInputErrorClearingAndConsolidation(t *testing.T) {
	base := t.TempDir()
	sessionDir := filepath.Join(base, "2026", "03", "01")
	if err := os.MkdirAll(sessionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(sessionDir, "rollout-tail-state.jsonl")

	// Initial file has a request_user_input function_call and an unrecovered error, with no output yet.
	initial := strings.Join([]string{
		`{"type":"session_meta","timestamp":"2026-03-01T10:00:00Z","payload":{"id":"sess-tail","cwd":"/tmp/proj"}}`,
		`{"type":"event_msg","timestamp":"2026-03-01T10:00:01Z","payload":{"type":"turn_started","turn_id":"turn-tail"}}`,
		`{"type":"response_item","timestamp":"2026-03-01T10:00:02Z","payload":{"type":"function_call","name":"request_user_input","call_id":"call-split","arguments":"{\"questions\":[{\"id\":\"choice\",\"header\":\"DB\"}]}"}}`,
		`{"type":"event_msg","timestamp":"2026-03-01T10:00:03Z","payload":{"type":"error","error":"temporary failure","willRetry":false}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filePath, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(base, "codex")
	a.nowFunc = func() time.Time { return time.Date(2026, 3, 1, 10, 1, 0, 0, time.UTC) }

	rec1, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 1: %v", err)
	}
	if rec1.Status != "error" || rec1.LastError == "" || len(rec1.Messages) != 0 {
		t.Fatalf("unexpected initial record: status=%q err=%q msgs=%d", rec1.Status, rec1.LastError, len(rec1.Messages))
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

	// Tail append delivers the matching function_call_output across the cache boundary.
	appendLines(
		`{"type":"response_item","timestamp":"2026-03-01T10:00:05Z","payload":{"type":"function_call_output","call_id":"call-split","output":"{\"answers\":{\"choice\":\"PostgreSQL\"}}"}}`,
	)
	rec2, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 2: %v", err)
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 1 {
		t.Fatalf("expected 1 full + 1 tail parse, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}
	if rec2.Status != "idle" || rec2.LastError != "" {
		t.Fatalf("expected error cleared on tail reply, got status=%q err=%q", rec2.Status, rec2.LastError)
	}
	if len(rec2.Messages) != 1 || rec2.Messages[0].Markdown != "PostgreSQL" || rec2.Messages[0].TurnID != "turn-tail" {
		t.Fatalf("unexpected tail reply messages: %+v", rec2.Messages)
	}

	// Append > adapters.DefaultMaxTailMsgsBeforeConsolidate messages to trigger consolidation into baseMsgs.
	bulk := make([]string, 0, adapters.DefaultMaxTailMsgsBeforeConsolidate+4)
	for i := 0; i < adapters.DefaultMaxTailMsgsBeforeConsolidate+4; i++ {
		bulk = append(bulk, fmt.Sprintf(
			`{"type":"response_item","timestamp":"2026-03-01T10:00:10Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"bulk-%d"}]}}`,
			i,
		))
	}
	appendLines(bulk...)

	rec3, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 3: %v", err)
	}
	wantLen := 1 + adapters.DefaultMaxTailMsgsBeforeConsolidate + 4
	if len(rec3.Messages) != wantLen {
		t.Fatalf("expected %d messages after consolidation, got %d", wantLen, len(rec3.Messages))
	}
	if a.fullParseCount.Load() != 1 || a.tailParseCount.Load() != 2 {
		t.Fatalf("expected 1 full + 2 tail parses, got full=%d tail=%d", a.fullParseCount.Load(), a.tailParseCount.Load())
	}

	// Concurrent readers during another tail append must remain race-free.
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				if _, err := a.ParseSessionFile(filePath); err != nil {
					t.Errorf("concurrent ParseSessionFile: %v", err)
				}
				if _, err := a.ParseSessionMetadata(filePath); err != nil {
					t.Errorf("concurrent ParseSessionMetadata: %v", err)
				}
			}
		}()
	}
	appendLines(`{"type":"response_item","timestamp":"2026-03-01T10:00:20Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final"}]}}`)
	wg.Wait()

	rec4, err := a.ParseSessionFile(filePath)
	if err != nil {
		t.Fatalf("ParseSessionFile 4: %v", err)
	}
	if len(rec4.Messages) != wantLen+1 || rec4.Messages[len(rec4.Messages)-1].Markdown != "final" {
		t.Fatalf("unexpected final record: count=%d last=%+v", len(rec4.Messages), rec4.Messages[len(rec4.Messages)-1])
	}
}

func TestExtractCodexUserInputAnswerEdgeCases(t *testing.T) {
	meta := parseCodexQuestionMeta(json.RawMessage(`{"questions":[{"id":"b","header":"Second"},{"id":"a","header":"First"}]}`))
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "cancelled object returns empty",
			raw:  `{"cancelled":true,"answers":{"a":"yes"}}`,
			want: "",
		},
		{
			name: "error status returns empty",
			raw:  `{"status":"failed","answers":{"a":"yes"}}`,
			want: "",
		},
		{
			name: "ordered multi-key answers with extra sorted key",
			raw:  `{"answers":{"z":"Z","a":{"answer":"A"},"b":["B1","B2"]}}`,
			want: "Second: B1, B2\nFirst: A\nz: Z",
		},
		{
			name: "array of text items wrapping JSON answers",
			raw:  `[{"type":"text","text":"{\"answers\":{\"a\":\"Option A\"}}"}]`,
			want: "Option A",
		},
		{
			name: "plain text cancel prefix returns empty",
			raw:  `"User cancelled request_user_input"`,
			want: "",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := extractCodexUserInputAnswer(json.RawMessage(tc.raw), meta)
			if got != tc.want {
				t.Fatalf("extractCodexUserInputAnswer(%s) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}
