package agy

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

func TestScanAndProjectTranscriptEntriesStages(t *testing.T) {
	input := strings.Join([]string{
		`{"step_index":1,"type":"USER_INPUT","content":"<USER_REQUEST>Build feature</USER_REQUEST>","cwd":"/tmp/proj","created_at":"2026-12-14T10:00:00Z"}`,
		`{"step_index":2,"type":"PLANNER_RESPONSE","content":"Working on it <truncated 128 bytes>","tool_calls":[{"name":"read_file","args":{"path":"a.go"}}],"created_at":"2026-12-14T10:00:05Z"}`,
		`{"step_index":3,"type":"GENERIC","content":"secret tool output","status":"DONE"}`,
		`{"step_index":4,"type":"ERROR_MESSAGE","content":"temporary failure","created_at":"2026-12-14T10:00:10Z"}`,
	}, "\n") + "\n"

	rec := &adapters.SessionRecord{
		AgentType: "agy",
		Status:    "idle",
		UpdatedAt: 100,
	}

	entries, needHydration, _, _, _, _, err := scanTranscriptEntriesFrom(strings.NewReader(input), rec, 0, nil)
	if err != nil {
		t.Fatalf("scanTranscriptEntriesFrom failed: %v", err)
	}
	if rec.ProjectPath != "/tmp/proj" {
		t.Fatalf("expected ProjectPath=/tmp/proj, got %q", rec.ProjectPath)
	}
	if !needHydration {
		t.Fatalf("expected needHydration=true for truncated PLANNER_RESPONSE")
	}
	if len(entries) != 3 {
		t.Fatalf("expected 3 scanned entries (non-ask_question GENERIC skipped), got %d", len(entries))
	}
	if !entries[1].needsFullText || !entries[1].hasStepIndex || entries[1].stepIndex != 2 {
		t.Fatalf("unexpected planner entry metadata: %+v", entries[1])
	}

	// Simulate hydration replacing truncated content before projection.
	entries[1].content = "Working on it completely"
	var st agyProjectState
	projectTranscriptEntriesInto(rec, entries, &st)

	if len(rec.Messages) != 2 {
		t.Fatalf("expected 2 projected content messages, got %d", len(rec.Messages))
	}
	if rec.Messages[0].Role != "user" || rec.Messages[0].Markdown != "Build feature" || rec.LatestUserSeq != 1 {
		t.Fatalf("unexpected user message projection: %+v (LatestUserSeq=%d)", rec.Messages[0], rec.LatestUserSeq)
	}
	if rec.Messages[1].Role != "assistant" || rec.Messages[1].Markdown != "Working on it completely" || rec.LatestAssistantSeq != 2 {
		t.Fatalf("unexpected assistant message projection: %+v (LatestAssistantSeq=%d)", rec.Messages[1], rec.LatestAssistantSeq)
	}
	if rec.Status != "error" || rec.LastError != "temporary failure" || rec.LastErrorAt == 0 {
		t.Fatalf("expected terminal error state preserved without advancing seq, got status=%q err=%q at=%d", rec.Status, rec.LastError, rec.LastErrorAt)
	}
}

func TestAgyIncrementalHydrationHandlesPartialNonTargetTrailingLine(t *testing.T) {
	base := t.TempDir()
	brainDir := filepath.Join(base, "brain")
	logsDir := filepath.Join(brainDir, "conv-partial", ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	projPath := filepath.Join(base, "proj")
	if err := os.MkdirAll(projPath, 0o755); err != nil {
		t.Fatal(err)
	}

	compactPath := filepath.Join(logsDir, "transcript.jsonl")
	fullPath := filepath.Join(logsDir, "transcript_full.jsonl")

	// Phase 1:
	// - compact has Line 1 (truncated target #1), Line 2 (non-target), Line 3 (truncated target #2).
	// - full has Line 1 (complete + \n) and a PARTIAL Line 2 WITHOUT trailing \n.
	// Skipping partial Line 2 must NOT advance curOffset/lineNum with lineAligned=true.
	compactPhase1 := strings.Join([]string{
		fmt.Sprintf(`{"step_index":1,"type":"PLANNER_RESPONSE","cwd":%q,"content":"First <truncated 100 bytes>","truncated_fields":["content"],"created_at":"2026-12-20T10:00:01Z"}`, projPath),
		fmt.Sprintf(`{"step_index":2,"type":"USER_INPUT","cwd":%q,"content":"Middle non-target user turn","created_at":"2026-12-20T10:00:02Z"}`, projPath),
		fmt.Sprintf(`{"step_index":3,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Second <truncated 100 bytes>","truncated_fields":["content"],"created_at":"2026-12-20T10:00:03Z"}`, projPath),
	}, "\n") + "\n"
	fullLine1 := fmt.Sprintf(`{"step_index":1,"type":"PLANNER_RESPONSE","cwd":%q,"content":"First COMPLETE_FULL_BODY_ONE","created_at":"2026-12-20T10:00:01Z"}`+"\n", projPath)
	fullLine2Prefix := fmt.Sprintf(`{"step_index":2,"type":"USER_INPUT","cwd":%q,"content":"Middle non-target `, projPath) // intentionally no newline!

	if err := os.WriteFile(compactPath, []byte(compactPhase1), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, []byte(fullLine1+fullLine2Prefix), 0o644); err != nil {
		t.Fatal(err)
	}

	a := New(brainDir, "agy").WithOrcaSessionsRoot("off")
	rec1, err := a.ParseSessionFile(compactPath)
	if err != nil {
		t.Fatalf("ParseSessionFile phase 1 failed: %v", err)
	}
	if len(rec1.Messages) != 3 {
		t.Fatalf("phase 1 expected 3 messages, got %d: %+v", len(rec1.Messages), rec1.Messages)
	}
	if rec1.Messages[0].Markdown != "First COMPLETE_FULL_BODY_ONE" {
		t.Fatalf("phase 1 expected Line 1 hydrated, got %q", rec1.Messages[0].Markdown)
	}

	// Phase 2: Complete Line 2 with \n and append complete Line 3 (target #2) to fullPath,
	// plus append a new Line 4 truncated target #3 to both files to exercise incremental hydration.
	fullLine2Rest := `user turn","created_at":"2026-12-20T10:00:02Z"}` + "\n"
	fullLine3 := fmt.Sprintf(`{"step_index":3,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Second COMPLETE_FULL_BODY_TWO","created_at":"2026-12-20T10:00:03Z"}`+"\n", projPath)
	compactLine4 := fmt.Sprintf(`{"step_index":4,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Third <truncated 100 bytes>","truncated_fields":["content"],"created_at":"2026-12-20T10:00:04Z"}`+"\n", projPath)
	fullLine4 := fmt.Sprintf(`{"step_index":4,"type":"PLANNER_RESPONSE","cwd":%q,"content":"Third COMPLETE_FULL_BODY_THREE","created_at":"2026-12-20T10:00:04Z"}`+"\n", projPath)

	fFull, err := os.OpenFile(fullPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fFull.WriteString(fullLine2Rest + fullLine3 + fullLine4); err != nil {
		_ = fFull.Close()
		t.Fatal(err)
	}
	_ = fFull.Close()

	fCompact, err := os.OpenFile(compactPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fCompact.WriteString(compactLine4); err != nil {
		_ = fCompact.Close()
		t.Fatal(err)
	}
	_ = fCompact.Close()

	rec2, err := a.ParseSessionFile(compactPath)
	if err != nil {
		t.Fatalf("ParseSessionFile phase 2 failed: %v", err)
	}
	if len(rec2.Messages) != 4 {
		t.Fatalf("phase 2 expected 4 messages, got %d: %+v", len(rec2.Messages), rec2.Messages)
	}
	if rec2.Messages[0].Markdown != "First COMPLETE_FULL_BODY_ONE" {
		t.Fatalf("phase 2 msg[0] = %q", rec2.Messages[0].Markdown)
	}
	if rec2.Messages[2].Markdown != "Second COMPLETE_FULL_BODY_TWO" {
		t.Fatalf("phase 2 expected Line 3 hydrated cleanly without offset drift, got %q", rec2.Messages[2].Markdown)
	}
	if rec2.Messages[3].Markdown != "Third COMPLETE_FULL_BODY_THREE" {
		t.Fatalf("phase 2 expected Line 4 hydrated cleanly without offset drift, got %q", rec2.Messages[3].Markdown)
	}
}
