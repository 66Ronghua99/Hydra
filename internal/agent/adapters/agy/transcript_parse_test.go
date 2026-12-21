package agy

import (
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

	entries, needHydration, err := scanTranscriptEntries(strings.NewReader(input), rec)
	if err != nil {
		t.Fatalf("scanTranscriptEntries failed: %v", err)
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
	projectTranscriptEntries(rec, entries)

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
