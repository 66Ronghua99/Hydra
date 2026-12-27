package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters/agy"
	"github.com/66Ronghua99/Hydra/internal/testkit/fakeacp"
)

func startTestServer(t *testing.T, brainDir string) (io.WriteCloser, *bufio.Scanner, <-chan error) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	srv := fakeacp.NewServer(inR, outW, brainDir, func(int) {})
	done := make(chan error, 1)
	go func() {
		err := srv.Run()
		_ = outW.Close()
		done <- err
	}()
	sc := bufio.NewScanner(outR)
	sc.Buffer(make([]byte, 64*1024), 2*1024*1024)
	t.Cleanup(func() {
		_ = inW.Close()
		_ = outR.Close()
	})
	return inW, sc, done
}

func sendRPC(t *testing.T, w io.Writer, msg map[string]any) {
	t.Helper()
	b, err := json.Marshal(msg)
	if err != nil {
		t.Fatalf("marshal rpc: %v", err)
	}
	if _, err := w.Write(append(b, '\n')); err != nil {
		t.Fatalf("write rpc: %v", err)
	}
}

func readRPC(t *testing.T, sc *bufio.Scanner) fakeacp.RPCEnvelope {
	t.Helper()
	if !sc.Scan() {
		t.Fatalf("unexpected EOF reading rpc (err=%v)", sc.Err())
	}
	var env fakeacp.RPCEnvelope
	if err := json.Unmarshal(sc.Bytes(), &env); err != nil {
		t.Fatalf("unmarshal rpc %q: %v", sc.Text(), err)
	}
	return env
}

func TestFakeACPStreamingTranscriptAndContentOnlySync(t *testing.T) {
	brainDir := t.TempDir()
	workDir := t.TempDir()
	inW, sc, _ := startTestServer(t, brainDir)

	sendRPC(t, inW, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	initResp := readRPC(t, sc)
	if initResp.Error != nil {
		t.Fatalf("initialize error: %+v", initResp.Error)
	}

	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/new",
		"params":  map[string]any{"cwd": workDir},
	})
	newResp := readRPC(t, sc)
	var newResult struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(newResp.Result, &newResult); err != nil || newResult.SessionID == "" {
		t.Fatalf("invalid session/new result: %s (%v)", string(newResp.Result), err)
	}

	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": newResult.SessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "hello qa [delay:5] [write-file:notes/ok.txt:qa-file-body]"}},
		},
	})

	var sawThought, sawTool, sawChunk, sawResult bool
	var fullText strings.Builder
	for !sawResult {
		env := readRPC(t, sc)
		if env.Method == "session/update" {
			var p struct {
				Update struct {
					SessionUpdate string `json:"sessionUpdate"`
					Content       struct {
						Text string `json:"text"`
					} `json:"content"`
				} `json:"update"`
			}
			_ = json.Unmarshal(env.Params, &p)
			switch p.Update.SessionUpdate {
			case "agent_thought_chunk":
				sawThought = true
			case "tool_call":
				sawTool = true
			case "agent_message_chunk":
				sawChunk = true
				fullText.WriteString(p.Update.Content.Text)
			}
			continue
		}
		if string(env.ID) == "3" {
			if env.Error != nil {
				t.Fatalf("prompt returned unexpected error: %+v", env.Error)
			}
			sawResult = true
		}
	}

	if !sawThought || !sawTool || !sawChunk {
		t.Fatalf("expected thought=%v tool=%v chunk=%v", sawThought, sawTool, sawChunk)
	}
	if !strings.Contains(fullText.String(), "FAKE_ACP_REPLY:") || !strings.Contains(fullText.String(), "notes/ok.txt") {
		t.Fatalf("unexpected streamed reply: %q", fullText.String())
	}

	// Verify file write inside workspace.
	gotFile, err := os.ReadFile(filepath.Join(workDir, "notes", "ok.txt"))
	if err != nil || string(gotFile) != "qa-file-body" {
		t.Fatalf("expected written workspace file, got %q err=%v", string(gotFile), err)
	}

	// Verify agy adapter cleanly parses the generated transcript and strips thinking/tool noise.
	tp := filepath.Join(brainDir, newResult.SessionID, ".system_generated", "logs", "transcript.jsonl")
	rec, err := agy.New(brainDir, "agy").ParseSessionFile(tp)
	if err != nil {
		t.Fatalf("agy.ParseSessionFile: %v", err)
	}
	if rec.ProjectPath != workDir {
		t.Fatalf("expected ProjectPath=%q got %q", workDir, rec.ProjectPath)
	}
	if len(rec.Messages) != 2 {
		t.Fatalf("expected 2 parsed messages (user+assistant), got %d", len(rec.Messages))
	}
	if strings.Contains(rec.Messages[1].Markdown, "MUST_NOT_LEAK") {
		t.Fatalf("thinking/system content leaked into transcript markdown: %q", rec.Messages[1].Markdown)
	}
}

func TestFakeACPStreamErrorCancelAndPermission(t *testing.T) {
	inW, sc, _ := startTestServer(t, "")
	workDir := t.TempDir()

	sendRPC(t, inW, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "session/new", "params": map[string]any{"cwd": workDir}})
	var nr struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(readRPC(t, sc).Result, &nr)

	// 1. Stream error directive must return JSON-RPC error after partial chunk.
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": nr.SessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "[delay:5] [rpc-error:simulated boom]"}},
		},
	})
	var gotErr *fakeacp.RPCError
	for gotErr == nil {
		env := readRPC(t, sc)
		if string(env.ID) == "2" {
			gotErr = env.Error
		}
	}
	if gotErr == nil || !strings.Contains(gotErr.Message, "simulated boom") {
		t.Fatalf("expected simulated boom error, got %+v", gotErr)
	}

	// 2. Permission request roundtrip.
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": nr.SessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "[need-approval]"}},
		},
	})
	var permDone bool
	for !permDone {
		env := readRPC(t, sc)
		if env.Method == "session/request_permission" {
			var reqID string
			_ = json.Unmarshal(env.ID, &reqID)
			sendRPC(t, inW, map[string]any{
				"jsonrpc": "2.0",
				"id":      reqID,
				"result":  map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": "allow_once"}},
			})
			continue
		}
		if string(env.ID) == "3" {
			permDone = true
		}
	}

	// 3. Cancel in-flight delayed prompt.
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": nr.SessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "[delay:5000] slow turn"}},
		},
	})
	time.Sleep(30 * time.Millisecond)
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/cancel",
		"params":  map[string]any{"sessionId": nr.SessionID},
	})
	for {
		env := readRPC(t, sc)
		if string(env.ID) == "4" {
			if !strings.Contains(string(env.Result), "cancelled") {
				t.Fatalf("expected cancelled stopReason, got %s", string(env.Result))
			}
			break
		}
	}

	// 4. Path traversal must be rejected.
	if err := fakeacp.SafeWriteInsideDir(workDir, "../escape.txt", "bad"); err == nil {
		t.Fatalf("expected path traversal rejection")
	}
}

func TestFakeACPImmediateCancelHasNoRace(t *testing.T) {
	inW, sc, _ := startTestServer(t, "")
	workDir := t.TempDir()

	sendRPC(t, inW, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "session/new", "params": map[string]any{"cwd": workDir}})
	var nr struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(readRPC(t, sc).Result, &nr)

	// Send a quick turn followed immediately by a delayed turn + zero-sleep cancel,
	// repeated back-to-back to cover both delayed goroutine scheduling and stale-turn defer cleanup.
	for i := 0; i < 20; i++ {
		quickID := 100 + i*2
		slowID := quickID + 1

		sendRPC(t, inW, map[string]any{
			"jsonrpc": "2.0",
			"id":      quickID,
			"method":  "session/prompt",
			"params": map[string]any{
				"sessionId": nr.SessionID,
				"prompt":    []map[string]any{{"type": "text", "text": "[delay:0] quick turn"}},
			},
		})
		for {
			env := readRPC(t, sc)
			if string(env.ID) == strconv.Itoa(quickID) {
				break
			}
		}

		sendRPC(t, inW, map[string]any{
			"jsonrpc": "2.0",
			"id":      slowID,
			"method":  "session/prompt",
			"params": map[string]any{
				"sessionId": nr.SessionID,
				"prompt":    []map[string]any{{"type": "text", "text": "[delay:5000] slow turn"}},
			},
		})
		sendRPC(t, inW, map[string]any{
			"jsonrpc": "2.0",
			"method":  "session/cancel",
			"params":  map[string]any{"sessionId": nr.SessionID},
		})
		for {
			env := readRPC(t, sc)
			if string(env.ID) == strconv.Itoa(slowID) {
				if !strings.Contains(string(env.Result), "cancelled") {
					t.Fatalf("iteration %d: expected cancelled stopReason, got %s", i, string(env.Result))
				}
				break
			}
		}
	}
}

func TestFakeACPDraftAndHangIgnoreCancelDirectives(t *testing.T) {
	inW, sc, _ := startTestServer(t, "")
	workDir := t.TempDir()

	sendRPC(t, inW, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "session/new", "params": map[string]any{"cwd": workDir}})
	var nr struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(readRPC(t, sc).Result, &nr)

	// 1. [draft-ok:...] emits valid JSON coworker blueprint.
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": nr.SessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "You are drafting a Hydra AI Coworker blueprint\n[draft-ok:qa-auditor:QA Auditor] [delay:5]"}},
		},
	})
	var draftText strings.Builder
	for {
		env := readRPC(t, sc)
		if env.Method == "session/update" {
			var p struct {
				Update struct {
					SessionUpdate string `json:"sessionUpdate"`
					Content       struct {
						Text string `json:"text"`
					} `json:"content"`
				} `json:"update"`
			}
			_ = json.Unmarshal(env.Params, &p)
			if p.Update.SessionUpdate == "agent_message_chunk" {
				draftText.WriteString(p.Update.Content.Text)
			}
			continue
		}
		if string(env.ID) == "2" {
			break
		}
	}
	if !strings.Contains(draftText.String(), `"id":"qa-auditor"`) || !strings.Contains(draftText.String(), `"name":"QA Auditor"`) {
		t.Fatalf("expected valid draft JSON, got: %q", draftText.String())
	}

	// 2. [hang-ignore-cancel] ignores session/cancel and unblocks on session/close.
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": nr.SessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "[hang-ignore-cancel]"}},
		},
	})
	var sawHungChunk bool
	for !sawHungChunk {
		env := readRPC(t, sc)
		if env.Method == "session/update" && strings.Contains(string(env.Params), "HUNG_AFTER_OUTPUT") {
			sawHungChunk = true
		}
	}
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/cancel",
		"params":  map[string]any{"sessionId": nr.SessionID},
	})
	sendRPC(t, inW, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "session/close",
		"params":  map[string]any{"sessionId": nr.SessionID},
	})
	for {
		env := readRPC(t, sc)
		if string(env.ID) == "4" {
			break
		}
	}
}

func TestExtractCoworkerCLIPrefixSupportsCtxAndLegacyFormats(t *testing.T) {
	cases := []struct {
		name   string
		prompt string
		want   string
	}{
		{
			name: "slim --ctx bare path in bootstrap preamble",
			prompt: "## Hydra Coworker Communication Protocol (Mandatory)\n" +
				"- Base command (`<cw>`): `/usr/local/bin/hydra coworker --ctx /tmp/hydra/workrooms/_tokens/rm-1__dev.ctx`\n" +
				"```sh\n" +
				"  /usr/local/bin/hydra coworker --ctx /tmp/hydra/workrooms/_tokens/rm-1__dev.ctx send --to @all --body-file - <<'EOF'\n" +
				"hello\nEOF\n```",
			want: "/usr/local/bin/hydra coworker --ctx /tmp/hydra/workrooms/_tokens/rm-1__dev.ctx",
		},
		{
			name: "slim --ctx POSIX single-quoted path with spaces and escaped quote",
			prompt: "```sh\n" +
				"  '/Users/My Apps/hydra' coworker --ctx '/Users/My Dir/$HOME'\\''s/rm-1__dev.ctx' send --to @lead --body-file - <<'EOF'\n" +
				"hello\nEOF\n```",
			want: `'/Users/My Apps/hydra' coworker --ctx '/Users/My Dir/$HOME'\''s/rm-1__dev.ctx'`,
		},
		{
			name: "slim --ctx double-quoted path in wrap-up refresh prompt",
			prompt: "3. Submit Handoff:\n```sh\n" +
				`/usr/local/bin/hydra coworker --ctx "/tmp/my dir/rm-1__dev.ctx" refresh --summary-file - <<'EOF'` + "\n" +
				"- Current status:\nEOF\n```",
			want: `/usr/local/bin/hydra coworker --ctx "/tmp/my dir/rm-1__dev.ctx"`,
		},
		{
			name: "legacy --sock --room --coworker --token-file format",
			prompt: "```sh\n" +
				`  /usr/local/bin/hydra coworker --sock "/tmp/cw.sock" --room "rm-1" --coworker "dev" --token-file "/tmp/rm-1__dev.tok" send --to @owner --body-file - <<'EOF'` + "\n" +
				"hi\nEOF\n```",
			want: `/usr/local/bin/hydra coworker --sock "/tmp/cw.sock" --room "rm-1" --coworker "dev" --token-file "/tmp/rm-1__dev.tok"`,
		},
		{
			name:   "no coworker prefix present",
			prompt: "Regular prompt without coworker CLI command",
			want:   "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := fakeacp.ExtractCoworkerCLIPrefix(tc.prompt); got != tc.want {
				t.Fatalf("ExtractCoworkerCLIPrefix() =\n  %q\nwant:\n  %q", got, tc.want)
			}
		})
	}
}
