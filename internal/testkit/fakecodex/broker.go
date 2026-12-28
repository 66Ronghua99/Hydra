package fakecodex

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

func hasNonNullID(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func canonicalJSONID(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return "s:" + s
	}
	var n json.Number
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if dec.Decode(&n) == nil {
		return "n:" + n.String()
	}
	return string(trimmed)
}

func waitForFileForever(path string) {
	for {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// RunBrokerServer runs the deterministic fake `codex app-server --stdio` CLI
// used by broker reattach tests (supports delay-start-ok:, delay-start-err:,
// wait:, approve:, and duplicate JSON-RPC ID detection).
func RunBrokerServer(in io.Reader, out io.Writer) {
	if pidFile := strings.TrimSpace(os.Getenv("BROKER_CODEX_PID_FILE")); pidFile != "" {
		_ = os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0o600)
	}

	var writeMu sync.Mutex
	writeJSON := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = out.Write(append(b, '\n'))
		writeMu.Unlock()
	}

	var seenMu sync.Mutex
	seenReqIDs := make(map[string]bool)
	approvalCh := make(chan json.RawMessage, 4)

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	threadCounter := 0
	turnCounter := 0

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var env rpcEnvelope
		if json.Unmarshal([]byte(line), &env) != nil {
			continue
		}
		if env.Method == "" {
			select {
			case approvalCh <- append(json.RawMessage(nil), env.Result...):
			default:
			}
			continue
		}

		if hasNonNullID(env.ID) {
			key := canonicalJSONID(env.ID)
			seenMu.Lock()
			dup := seenReqIDs[key]
			seenReqIDs[key] = true
			seenMu.Unlock()
			if dup {
				writeJSON(map[string]any{
					"id": json.RawMessage(env.ID),
					"error": map[string]any{
						"code":    -32001,
						"message": "duplicate jsonrpc request id: " + key,
					},
				})
				continue
			}
		}

		switch env.Method {
		case "initialize":
			writeJSON(map[string]any{
				"id":     json.RawMessage(env.ID),
				"result": map[string]any{"userAgent": "codex-broker-helper/1.0"},
			})
		case "initialized":
		case "model/list":
			writeJSON(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"data": []map[string]any{
						{
							"id": "gpt-6.2-sol", "model": "gpt-6.2-sol", "displayName": "GPT-6.2-Sol",
							"isDefault": true, "defaultReasoningEffort": "medium",
							"supportedReasoningEfforts": []map[string]any{
								{"reasoningEffort": "medium"},
								{"reasoningEffort": "high"},
							},
						},
					},
				},
			})
		case "skills/list":
			writeJSON(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"data": []map[string]any{
						{
							"skills": []map[string]any{
								{
									"name":        "deploy-check",
									"path":        "/skills/deploy-check/SKILL.md",
									"enabled":     true,
									"description": "Verify deploy readiness",
								},
							},
						},
					},
				},
			})
		case "thread/start":
			threadCounter++
			prefix := "codex-broker-thread-"
			if strings.HasSuffix(os.Getenv("HYDRA_SOCK"), "run.sock") {
				prefix = "bot-codex-broker-thread-"
			}
			tid := fmt.Sprintf("%s%d", prefix, threadCounter)
			writeJSON(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"thread":          map[string]any{"id": tid},
					"model":           "gpt-6.2-sol",
					"reasoningEffort": "medium",
				},
			})
		case "thread/unsubscribe", "turn/interrupt":
			writeJSON(map[string]any{"id": json.RawMessage(env.ID), "result": map[string]any{}})
		case "turn/start":
			var p struct {
				ThreadID string `json:"threadId"`
				Input    []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"input"`
			}
			_ = json.Unmarshal(env.Params, &p)
			turnCounter++
			turnID := fmt.Sprintf("codex-turn-%d", turnCounter)
			text := ""
			if len(p.Input) > 0 {
				text = strings.TrimSpace(p.Input[0].Text)
			}
			if strings.HasPrefix(text, "delay-start-ok:") || strings.HasPrefix(text, "delay-start-err:") {
				isErr := strings.HasPrefix(text, "delay-start-err:")
				spec := strings.TrimPrefix(strings.TrimPrefix(text, "delay-start-ok:"), "delay-start-err:")
				parts := strings.SplitN(spec, "|", 2)
				releasePath := parts[0]
				startedPath := ""
				if len(parts) > 1 {
					startedPath = parts[1]
				}
				rpcIDCopy := append(json.RawMessage(nil), env.ID...)
				tid := p.ThreadID
				go func() {
					if startedPath != "" {
						_ = os.WriteFile(startedPath, []byte("started"), 0o600)
					}
					waitForFileForever(releasePath)
					if isErr {
						writeJSON(map[string]any{
							"id":    rpcIDCopy,
							"error": map[string]any{"code": -32000, "message": "rate limit exceeded"},
						})
						return
					}
					writeJSON(map[string]any{"id": rpcIDCopy, "result": map[string]any{"turn": map[string]any{"id": turnID}}})
					writeJSON(map[string]any{"method": "turn/started", "params": map[string]any{"threadId": tid, "turn": map[string]any{"id": turnID}}})
					writeJSON(map[string]any{"method": "item/agentMessage/delta", "params": map[string]any{"threadId": tid, "turnId": turnID, "delta": "delayed-turn-ok"}})
					writeJSON(map[string]any{"method": "turn/completed", "params": map[string]any{"threadId": tid, "turn": map[string]any{"id": turnID, "status": "completed"}}})
				}()
				continue
			}
			writeJSON(map[string]any{
				"id":     json.RawMessage(env.ID),
				"result": map[string]any{"turn": map[string]any{"id": turnID}},
			})
			go emitBrokerTurn(writeJSON, approvalCh, p.ThreadID, turnID, text)
		}
	}
}

func emitBrokerTurn(writeJSON func(any), approvalCh <-chan json.RawMessage, tid, turnID, text string) {
	writeJSON(map[string]any{
		"method": "turn/started",
		"params": map[string]any{"threadId": tid, "turn": map[string]any{"id": turnID}},
	})
	emitDelta := func(delta string) {
		writeJSON(map[string]any{
			"method": "item/agentMessage/delta",
			"params": map[string]any{"threadId": tid, "turnId": turnID, "delta": delta},
		})
	}
	complete := func() {
		writeJSON(map[string]any{
			"method": "turn/completed",
			"params": map[string]any{"threadId": tid, "turn": map[string]any{"id": turnID, "status": "completed"}},
		})
	}

	switch {
	case strings.HasPrefix(text, "wait:"):
		parts := strings.SplitN(strings.TrimPrefix(text, "wait:"), "|", 2)
		releasePath := parts[0]
		donePath := ""
		if len(parts) > 1 {
			donePath = parts[1]
		}
		emitDelta("codex-wait-part1-")
		waitForFileForever(releasePath)
		emitDelta("codex-wait-part2")
		complete()
		if donePath != "" {
			_ = os.WriteFile(donePath, []byte("done"), 0o600)
		}

	case strings.HasPrefix(text, "approve:"):
		decisionLog := strings.TrimPrefix(text, "approve:")
		emitDelta("codex-part1-")
		writeJSON(map[string]any{
			"id":     "codex-approval-1",
			"method": "item/commandExecution/requestApproval",
			"params": map[string]any{
				"threadId": tid,
				"command":  "go test ./...",
				"cwd":      "/tmp",
				"reason":   "Run test suite",
			},
		})
		respRaw := <-approvalCh
		if decisionLog != "" {
			_ = os.WriteFile(decisionLog, respRaw, 0o600)
		}
		var dec struct {
			Decision string `json:"decision"`
		}
		_ = json.Unmarshal(respRaw, &dec)
		if dec.Decision != "accept" {
			writeJSON(map[string]any{
				"method": "turn/completed",
				"params": map[string]any{
					"threadId": tid,
					"turn": map[string]any{
						"id":     turnID,
						"status": "failed",
						"error":  map[string]any{"message": "unexpected decision: " + string(respRaw)},
					},
				},
			})
			return
		}
		emitDelta("codex-part2")
		complete()

	default:
		emitDelta("codex-echo:" + text)
		complete()
	}
}
