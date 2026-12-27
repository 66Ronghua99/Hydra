package qwencode

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

func TestQwenCodeAdapterGoldenContentOnlyCorruptLinesAndAllowedRoots(t *testing.T) {
	tmp := t.TempDir()
	allowedRoot := filepath.Join(tmp, "workspaces")
	projAllowed := filepath.Join(allowedRoot, "svc-a")
	projOutside := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(projAllowed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(projOutside, 0o755); err != nil {
		t.Fatal(err)
	}

	qwenProjects := filepath.Join(tmp, "qwen-projects")
	chatDirA := filepath.Join(qwenProjects, "svc-a-hash", "chats")
	chatDirOutside := filepath.Join(qwenProjects, "outside-hash", "chats")
	if err := os.MkdirAll(chatDirA, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(chatDirOutside, 0o755); err != nil {
		t.Fatal(err)
	}

	// Also place a non-chat JSONL outside chats/ to verify it is ignored.
	if err := os.WriteFile(filepath.Join(qwenProjects, "svc-a-hash", "ignored.jsonl"), []byte(`{"sessionId":"ign","cwd":`+mustJSON(projAllowed)+`,"type":"user","message":{"role":"user","parts":[{"text":"ignore me"}]}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Golden JSONL transcript:
	// - system record (stripped)
	// - user prompt
	// - model turn with ONLY thought + functionCall + functionResponse + reasoning (must NOT advance seq)
	// - corrupt / truncated JSON line (must be skipped safely)
	// - model turn with thought stripped + visible text retained
	chatFileA := filepath.Join(chatDirA, "sess-qwen-1.jsonl")
	lines := []string{
		`{"sessionId":"sess-qwen-1","cwd":` + mustJSON(projAllowed) + `,"type":"system","timestamp":"2026-12-27T04:00:00Z","message":{"role":"system","parts":[{"text":"system rules"}]}}`,
		`{"sessionId":"sess-qwen-1","cwd":` + mustJSON(projAllowed) + `,"type":"user","timestamp":"2026-12-27T04:00:01Z","message":{"role":"user","parts":[{"text":"Add healthcheck endpoint"}]}}`,
		`{"sessionId":"sess-qwen-1","cwd":` + mustJSON(projAllowed) + `,"type":"assistant","timestamp":"2026-12-27T04:00:02Z","message":{"role":"model","parts":[{"text":"internal thought","thought":true},{"type":"reasoning","text":"chain of thought"},{"functionCall":{"name":"read_file","args":{"path":"main.go"}}},{"functionResponse":{"name":"read_file","response":{"ok":true}}}]}}`,
		`{"sessionId":"sess-qwen-1","cwd":` + mustJSON(projAllowed) + `,"type":"assistant", TRUNCATED_CORRUPT_LINE`,
		`{"sessionId":"sess-qwen-1","cwd":` + mustJSON(projAllowed) + `,"type":"assistant","timestamp":"2026-12-27T04:00:05Z","message":{"role":"model","parts":[{"text":"secret thinking","thought":true},{"type":"tool_use","text":"ignored"},{"text":"Added /healthz handler and tests."}]}}`,
	}
	if err := os.WriteFile(chatFileA, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Outside allowed root session must be excluded.
	chatFileOutside := filepath.Join(chatDirOutside, "sess-outside.jsonl")
	outsideLine := `{"sessionId":"sess-outside","cwd":` + mustJSON(projOutside) + `,"type":"user","timestamp":"2026-12-27T04:00:01Z","message":{"role":"user","parts":[{"text":"Secret"}]}}` + "\n"
	if err := os.WriteFile(chatFileOutside, []byte(outsideLine), 0o600); err != nil {
		t.Fatal(err)
	}

	// Escaping symlink inside chats/ must be rejected.
	if runtime.GOOS != "windows" {
		outsideSecret := filepath.Join(tmp, "escape.jsonl")
		escapeContent := `{"sessionId":"sess-escape","cwd":` + mustJSON(projAllowed) + `,"type":"user","message":{"role":"user","parts":[{"text":"Escaped"}]}}` + "\n"
		if err := os.WriteFile(outsideSecret, []byte(escapeContent), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideSecret, filepath.Join(chatDirA, "escape.jsonl")); err != nil {
			t.Fatal(err)
		}
	}

	adp := New(qwenProjects, "")
	if adp.Name() != "qwen-code" || adp.BinaryName() != "qwen" {
		t.Fatalf("unexpected adapter name/binary: %s / %s", adp.Name(), adp.BinaryName())
	}

	recs, err := adp.Discover(context.Background(), []string{allowedRoot})
	if err != nil {
		t.Fatalf("Discover error: %v", err)
	}
	if len(recs) != 1 || recs[0].SessionID != "sess-qwen-1" {
		t.Fatalf("expected only sess-qwen-1, got %+v", recs)
	}
	if recs[0].LatestAssistantSeq != 2 || recs[0].LatestAssistantMarkdown != "Added /healthz handler and tests." {
		t.Fatalf("unexpected assistant seq/markdown: seq=%d md=%q", recs[0].LatestAssistantSeq, recs[0].LatestAssistantMarkdown)
	}

	// ParseSessionFile returns full content-only messages and hits cache on repeat.
	fullRec, err := adp.ParseSessionFile(chatFileA)
	if err != nil {
		t.Fatalf("ParseSessionFile error: %v", err)
	}
	if len(fullRec.Messages) != 2 {
		t.Fatalf("expected 2 visible messages, got %d: %+v", len(fullRec.Messages), fullRec.Messages)
	}
	if fullRec.Messages[0].Role != "user" || fullRec.Messages[0].Markdown != "Add healthcheck endpoint" || fullRec.Messages[0].Seq != 1 {
		t.Fatalf("unexpected message[0]: %+v", fullRec.Messages[0])
	}
	if fullRec.Messages[1].Role != "assistant" || fullRec.Messages[1].Markdown != "Added /healthz handler and tests." || fullRec.Messages[1].Seq != 2 {
		t.Fatalf("unexpected message[1]: %+v", fullRec.Messages[1])
	}
	if adp.parseCount.Load() != 2 { // once for chatFileA, once for chatFileOutside
		t.Fatalf("expected parseCount=2, got %d", adp.parseCount.Load())
	}
	// Repeat ParseSessionMetadata must hit cache.
	if _, err := adp.ParseSessionMetadata(chatFileA); err != nil {
		t.Fatalf("ParseSessionMetadata error: %v", err)
	}
	if adp.parseCount.Load() != 2 {
		t.Fatalf("expected cache hit on ParseSessionMetadata, parseCount=%d", adp.parseCount.Load())
	}

	// Appending only a thought/tool line must NOT advance LatestAssistantSeq.
	f, err := os.OpenFile(chatFileA, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(`{"sessionId":"sess-qwen-1","cwd":` + mustJSON(projAllowed) + `,"type":"assistant","timestamp":"2026-12-27T04:00:08Z","message":{"role":"model","parts":[{"thought":true,"text":"still thinking"},{"type":"tool_result","text":"ok"}]}}` + "\n")
	_ = f.Close()
	if err != nil {
		t.Fatal(err)
	}
	updated, err := adp.ParseSessionFile(chatFileA)
	if err != nil {
		t.Fatalf("ParseSessionFile after thought-only append: %v", err)
	}
	if updated.LatestAssistantSeq != 2 {
		t.Fatalf("LatestAssistantSeq must not advance on thought/tool-only line, got %d", updated.LatestAssistantSeq)
	}

	// Direct ParseSessionFile on escaping symlink must fail closed.
	if runtime.GOOS != "windows" {
		if _, err := adp.ParseSessionFile(filepath.Join(chatDirA, "escape.jsonl")); err == nil {
			t.Fatalf("expected ParseSessionFile to reject escaping symlink")
		}
	}

	// Missing projectsRoot returns (nil, nil) gracefully.
	missingAdp := New(filepath.Join(tmp, "missing-qwen"), "")
	if missingRecs, err := missingAdp.Discover(context.Background(), []string{allowedRoot}); err != nil || len(missingRecs) != 0 {
		t.Fatalf("Discover on missing root = (%v, %v), want (nil, nil)", missingRecs, err)
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestQwenCodeRunCommandOptionInjectionAndRelativeDirRejection(t *testing.T) {
	tmp := t.TempDir()
	proj := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(tmp, "qwen")
	if runtime.GOOS == "windows" {
		fakeBin += ".exe"
	}
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	adp := New(filepath.Join(tmp, "projects"), fakeBin)

	// Dash-prefixed prompts use -p=<prompt> and --resume=<id> to eliminate option injection.
	for _, prompt := range []string{"--yolo", "--attach=http://evil", "-"} {
		cmdNew, err := adp.RunNewSession(context.Background(), proj, prompt, adapters.PromptOptions{})
		if err != nil {
			t.Fatalf("RunNewSession(%q) error: %v", prompt, err)
		}
		wantNew := []string{fakeBin, "-p=" + prompt}
		if !reflect.DeepEqual(cmdNew.Args, wantNew) {
			t.Fatalf("RunNewSession(%q).Args = %v, want %v", prompt, cmdNew.Args, wantNew)
		}
		if cmdNew.Dir != proj {
			t.Fatalf("RunNewSession Dir = %q, want %q", cmdNew.Dir, proj)
		}

		cmdFollow, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   "qwen-sess-1",
			ProjectPath: proj,
		}, prompt, adapters.PromptOptions{})
		if err != nil {
			t.Fatalf("RunFollowUp(%q) error: %v", prompt, err)
		}
		wantFollow := []string{fakeBin, "--resume=qwen-sess-1", "-p=" + prompt}
		if !reflect.DeepEqual(cmdFollow.Args, wantFollow) {
			t.Fatalf("RunFollowUp(%q).Args = %v, want %v", prompt, cmdFollow.Args, wantFollow)
		}
	}

	// Empty, ".", and relative project paths are rejected.
	for _, badPath := range []string{"", "   ", ".", "..", "relative/path"} {
		if _, err := adp.RunNewSession(context.Background(), badPath, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("RunNewSession(%q) expected error, got nil", badPath)
		}
		if _, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   "qwen-sess-1",
			ProjectPath: badPath,
		}, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("RunFollowUp(path=%q) expected error, got nil", badPath)
		}
	}

	// Invalid session IDs (dash prefix, whitespace, control chars, traversal) are rejected.
	for _, badID := range []string{"", "--yolo", "-r", "sess 1", "sess\t1", "sess\n1", "../etc", "."} {
		if _, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   badID,
			ProjectPath: proj,
		}, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("RunFollowUp(sessionID=%q) expected error, got nil", badID)
		}
	}
}
