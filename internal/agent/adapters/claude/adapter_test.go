package claude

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

func TestClaudeAdapterGoldenContentOnlySidechainAndAllowedRoots(t *testing.T) {
	tmp := t.TempDir()
	allowedRoot := filepath.Join(tmp, "workspaces")
	projAllowed := filepath.Join(allowedRoot, "hydra")
	projOutside := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(projAllowed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(projOutside, 0o755); err != nil {
		t.Fatal(err)
	}

	projectsRoot := filepath.Join(tmp, "claude-projects")
	encodedAllowed := filepath.Join(projectsRoot, "-Users-dev-workspaces-hydra")
	encodedOutside := filepath.Join(projectsRoot, "-Users-dev-outside")
	if err := os.MkdirAll(encodedAllowed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(encodedOutside, 0o755); err != nil {
		t.Fatal(err)
	}

	mainFile := filepath.Join(encodedAllowed, "11111111-1111-1111-1111-111111111111.jsonl")
	lines := []string{
		`{"type":"summary","summary":"Old summary","sessionId":"11111111-1111-1111-1111-111111111111"}`,
		`{"type":"file-history-snapshot","sessionId":"11111111-1111-1111-1111-111111111111"}`,
		`{"type":"system","sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"message":{"role":"system","content":"system prompt"}}`,
		`{"type":"user","isMeta":true,"sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"message":{"role":"user","content":"hidden meta instruction"}}`,
		`{"type":"user","sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"timestamp":"2026-12-27T05:00:01Z","message":{"role":"user","content":"Implement provider switcher"}}`,
		`{"type":"assistant","sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"timestamp":"2026-12-27T05:00:02Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"deep reasoning"},{"type":"redacted_thinking","data":"abc"},{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"ls"}}]}}`,
		`{"type":"user","sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"timestamp":"2026-12-27T05:00:03Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu1","content":"file.go"}]}}`,
		`{"type":"assistant","sessionId":"11111111-1111-1111-1111-111111111111", CORRUPT_TRUNCATED`,
		`{"type":"assistant","sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"timestamp":"2026-12-27T05:00:05Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"more thought"},{"type":"text","text":"Implemented Claude Provider Switcher."}]}}`,
	}
	if err := os.WriteFile(mainFile, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Sidechain session -> IsAutomated=true.
	sideFile := filepath.Join(encodedAllowed, "22222222-2222-2222-2222-222222222222.jsonl")
	sideLines := []string{
		`{"type":"user","isSidechain":true,"sessionId":"22222222-2222-2222-2222-222222222222","cwd":` + mustJSON(projAllowed) + `,"timestamp":"2026-12-27T05:01:00Z","message":{"role":"user","content":"Subagent task"}}`,
		`{"type":"assistant","isSidechain":true,"sessionId":"22222222-2222-2222-2222-222222222222","cwd":` + mustJSON(projAllowed) + `,"timestamp":"2026-12-27T05:01:01Z","message":{"role":"assistant","content":[{"type":"text","text":"Subagent done."}]}}`,
	}
	if err := os.WriteFile(sideFile, []byte(strings.Join(sideLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Outside allowed root -> filtered out.
	outFile := filepath.Join(encodedOutside, "33333333-3333-3333-3333-333333333333.jsonl")
	if err := os.WriteFile(outFile, []byte(`{"type":"user","sessionId":"33333333-3333-3333-3333-333333333333","cwd":`+mustJSON(projOutside)+`,"message":{"role":"user","content":"Secret"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Escaping symlink -> rejected.
	if runtime.GOOS != "windows" {
		escapeTarget := filepath.Join(tmp, "escape.jsonl")
		if err := os.WriteFile(escapeTarget, []byte(`{"type":"user","sessionId":"escape-1","cwd":`+mustJSON(projAllowed)+`,"message":{"role":"user","content":"Escaped"}}`+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(escapeTarget, filepath.Join(encodedAllowed, "escape.jsonl")); err != nil {
			t.Fatal(err)
		}
	}

	adp := New(projectsRoot, "")
	if adp.Name() != "claude" || adp.BinaryName() != "claude" {
		t.Fatalf("unexpected name/binary: %s / %s", adp.Name(), adp.BinaryName())
	}

	recs, err := adp.Discover(context.Background(), []string{allowedRoot})
	if err != nil {
		t.Fatalf("Discover error: %v", err)
	}
	if len(recs) != 2 {
		t.Fatalf("expected 2 allowed sessions, got %d: %+v", len(recs), recs)
	}
	byID := make(map[string]adapters.SessionRecord, len(recs))
	for _, r := range recs {
		byID[r.SessionID] = r
	}
	mainMeta := byID["11111111-1111-1111-1111-111111111111"]
	sideMeta := byID["22222222-2222-2222-2222-222222222222"]
	if mainMeta.IsAutomated || !sideMeta.IsAutomated {
		t.Fatalf("unexpected IsAutomated flags: main=%v side=%v", mainMeta.IsAutomated, sideMeta.IsAutomated)
	}
	if mainMeta.LatestAssistantSeq != 2 || mainMeta.LatestAssistantMarkdown != "Implemented Claude Provider Switcher." {
		t.Fatalf("unexpected main assistant seq/markdown: seq=%d md=%q", mainMeta.LatestAssistantSeq, mainMeta.LatestAssistantMarkdown)
	}

	fullRec, err := adp.ParseSessionFile(mainFile)
	if err != nil {
		t.Fatalf("ParseSessionFile error: %v", err)
	}
	if len(fullRec.Messages) != 2 {
		t.Fatalf("expected 2 visible messages, got %d: %+v", len(fullRec.Messages), fullRec.Messages)
	}
	if fullRec.Messages[0].Role != "user" || fullRec.Messages[0].Markdown != "Implement provider switcher" || fullRec.Messages[0].Seq != 1 {
		t.Fatalf("unexpected message[0]: %+v", fullRec.Messages[0])
	}
	if fullRec.Messages[1].Role != "assistant" || fullRec.Messages[1].Markdown != "Implemented Claude Provider Switcher." || fullRec.Messages[1].Seq != 2 {
		t.Fatalf("unexpected message[1]: %+v", fullRec.Messages[1])
	}

	// Appending thinking/tool-only line must NOT advance LatestAssistantSeq.
	f, err := os.OpenFile(mainFile, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(`{"type":"assistant","sessionId":"11111111-1111-1111-1111-111111111111","cwd":` + mustJSON(projAllowed) + `,"message":{"role":"assistant","content":[{"type":"thinking","thinking":"silent"},{"type":"tool_use","id":"tu2","name":"Read"}]}}` + "\n")
	_ = f.Close()
	if err != nil {
		t.Fatal(err)
	}
	updated, err := adp.ParseSessionFile(mainFile)
	if err != nil {
		t.Fatalf("ParseSessionFile after thinking-only append: %v", err)
	}
	if updated.LatestAssistantSeq != 2 {
		t.Fatalf("LatestAssistantSeq must not advance on thinking/tool-only turn, got %d", updated.LatestAssistantSeq)
	}

	if runtime.GOOS != "windows" {
		if _, err := adp.ParseSessionFile(filepath.Join(encodedAllowed, "escape.jsonl")); err == nil {
			t.Fatalf("expected ParseSessionFile to reject escaping symlink")
		}
	}
}

func TestClaudeRunCommandOptionInjectionAndRelativeDirRejection(t *testing.T) {
	tmp := t.TempDir()
	proj := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(tmp, "claude")
	if runtime.GOOS == "windows" {
		fakeBin += ".exe"
	}
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	adp := New(filepath.Join(tmp, "projects"), fakeBin)

	for _, prompt := range []string{"--dangerously-skip-permissions", "--model=opus", "-"} {
		cmdNew, err := adp.RunNewSession(context.Background(), proj, prompt, adapters.PromptOptions{})
		if err != nil {
			t.Fatalf("RunNewSession(%q) error: %v", prompt, err)
		}
		if !reflect.DeepEqual(cmdNew.Args, []string{fakeBin, "-p=" + prompt}) {
			t.Fatalf("RunNewSession Args = %v", cmdNew.Args)
		}
		cmdFollow, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   "11111111-1111-1111-1111-111111111111",
			ProjectPath: proj,
		}, prompt, adapters.PromptOptions{})
		if err != nil {
			t.Fatalf("RunFollowUp(%q) error: %v", prompt, err)
		}
		if !reflect.DeepEqual(cmdFollow.Args, []string{fakeBin, "--resume=11111111-1111-1111-1111-111111111111", "-p=" + prompt}) {
			t.Fatalf("RunFollowUp Args = %v", cmdFollow.Args)
		}
	}

	for _, badPath := range []string{"", "   ", ".", "..", "relative/path"} {
		if _, err := adp.RunNewSession(context.Background(), badPath, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("expected error for bad path %q", badPath)
		}
	}
	for _, badID := range []string{"", "--resume=x", "-s", "id with space", "id\nid", "../etc", "."} {
		if _, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   badID,
			ProjectPath: proj,
		}, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("expected error for bad session id %q", badID)
		}
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
