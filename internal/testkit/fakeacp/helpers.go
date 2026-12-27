package fakeacp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/testkit"
)

// RunRuntimeUnitServer runs the configurable fake ACP stdio server used by
// internal/agent/runtime unit tests (flavor/config/approval/elicitation/env logging).
func RunRuntimeUnitServer(in io.Reader, out io.Writer) {
	if logFile := strings.TrimSpace(os.Getenv("ACP_ARGS_LOG")); logFile != "" {
		appDirFlag := ""
		for i := 0; i < len(os.Args)-1; i++ {
			if os.Args[i] == "--app-data-dir" {
				appDirFlag = os.Args[i+1]
			}
		}
		testkit.AppendLine(logFile, appDirFlag)
	}
	testkit.LogProxyEnv(os.Getenv("ACP_ENV_LOG"))

	flavor := os.Getenv("ACP_FLAVOR") // "agy" | "kimi" | "omp"
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(out)

	var mu sync.Mutex
	write := func(v any) {
		mu.Lock()
		_ = enc.Encode(v)
		mu.Unlock()
	}

	pendingPerm := make(chan json.RawMessage, 1)
	curModel := "gemini-4-neon"
	curEffort := "high"
	curMode := "default"

	makeConfigOptions := func() []map[string]any {
		if flavor == "omp" {
			return []map[string]any{
				{
					"id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": curMode,
					"options": []map[string]any{
						{"value": "default", "name": "Default"},
						{"value": "plan", "name": "Plan"},
					},
				},
				{
					"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": curModel,
					"options": []map[string]any{
						{"value": "deepseek/deepseek-v4-pro", "name": "DeepSeek V4 Pro"},
						{"value": "kimi-code/k3", "name": "K3"},
					},
				},
			}
		}
		modelOpts := []map[string]any{
			{"value": "gemini-4-neon", "name": "Gemini 4 Neon"},
			{"value": "claude-opus-5-5", "name": "Claude Opus 5.5"},
		}
		if os.Getenv("ACP_INCLUDE_ORCHESTRATOR") == "1" {
			modelOpts = append(modelOpts, map[string]any{
				"value": "gemini-pro-orchestrator-neon",
				"name":  "Orchestrator (Neon)",
			})
		}
		opts := []map[string]any{
			{
				"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": curModel,
				"options": modelOpts,
			},
		}
		if curModel != "gemini-pro-orchestrator-neon" {
			opts = append(opts, map[string]any{
				"id": "thought_level", "name": "Thinking Level", "category": "thought_level", "type": "select", "currentValue": curEffort,
				"options": []map[string]any{
					{"value": "low", "name": "Low"},
					{"value": "high", "name": "High"},
					{"value": "xhigh", "name": "Extra"},
				},
			})
		}
		opts = append(opts, map[string]any{
			"id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": curMode,
			"options": []map[string]any{
				{"value": "default", "name": "Default"},
				{"value": "auto", "name": "Auto"},
				{"value": "plan", "name": "Plan"},
			},
		})
		return opts
	}

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var env RPCEnvelope
		if json.Unmarshal([]byte(line), &env) != nil {
			continue
		}
		if env.Method == "" {
			select {
			case pendingPerm <- env.Result:
			default:
			}
			continue
		}
		switch env.Method {
		case "initialize":
			if initLogFile := strings.TrimSpace(os.Getenv("ACP_INIT_LOG")); initLogFile != "" {
				testkit.AppendLine(initLogFile, string(env.Params))
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession":         true,
						"sessionCapabilities": map[string]any{"fork": map[string]any{}},
					},
				},
			})
		case "session/fork":
			var p struct {
				SessionID string `json:"sessionId"`
				CWD       string `json:"cwd"`
			}
			_ = json.Unmarshal(env.Params, &p)
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result": map[string]any{
					"sessionId":     p.SessionID + "-forked",
					"configOptions": makeConfigOptions(),
				},
			})
		case "session/list":
			sessions := []map[string]any{{"sessionId": "existing-1", "cwd": "/tmp"}}
			if rawList := strings.TrimSpace(os.Getenv("ACP_LIST_SESSIONS")); rawList != "" {
				var custom []map[string]any
				if json.Unmarshal([]byte(rawList), &custom) == nil {
					sessions = custom
				}
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result":  map[string]any{"sessions": sessions},
			})
		case "session/new", "session/resume":
			sid := "acp-sess-1"
			var p struct {
				SessionID string `json:"sessionId"`
			}
			if json.Unmarshal(env.Params, &p) == nil && p.SessionID != "" {
				sid = p.SessionID
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result": map[string]any{
					"sessionId":     sid,
					"configOptions": makeConfigOptions(),
				},
			})
		case "session/set_config_option":
			var p struct {
				ConfigID string `json:"configId"`
				Value    string `json:"value"`
			}
			_ = json.Unmarshal(env.Params, &p)
			if cfgLogFile := strings.TrimSpace(os.Getenv("ACP_CONFIG_LOG")); cfgLogFile != "" {
				testkit.AppendLine(cfgLogFile, fmt.Sprintf("%s=%s", p.ConfigID, p.Value))
			}
			if p.ConfigID == "thought_level" && os.Getenv("ACP_REJECT_THOUGHT_LEVEL") == "1" {
				write(map[string]any{
					"jsonrpc": "2.0",
					"id":      json.RawMessage(env.ID),
					"error":   map[string]any{"code": -32602, "message": "unsupported thought_level"},
				})
				continue
			}
			switch p.ConfigID {
			case "model":
				curModel = p.Value
			case "thought_level":
				curEffort = p.Value
			case "mode":
				curMode = p.Value
			}
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result":  map[string]any{"configOptions": makeConfigOptions()},
			})
		case "session/prompt":
			var p struct {
				SessionID string `json:"sessionId"`
				Prompt    []struct {
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(env.Params, &p)
			reqID := append(json.RawMessage(nil), env.ID...)
			promptText := ""
			if len(p.Prompt) > 0 {
				promptText = p.Prompt[0].Text
			}
			go emitUnitPromptTurn(write, pendingPerm, p.SessionID, promptText, reqID)
		case "session/close":
			if closeLog := strings.TrimSpace(os.Getenv("ACP_CLOSE_LOG")); closeLog != "" {
				var p struct {
					SessionID string `json:"sessionId"`
				}
				_ = json.Unmarshal(env.Params, &p)
				testkit.AppendLine(closeLog, p.SessionID)
			}
			write(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(env.ID), "result": map[string]any{}})
		}
	}
}

func emitUnitPromptTurn(write func(any), pendingPerm <-chan json.RawMessage, sessionID, promptText string, reqID json.RawMessage) {
	write(map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/update",
		"params": map[string]any{
			"sessionId": sessionID,
			"update": map[string]any{
				"sessionUpdate": "agent_thought_chunk",
				"content":       map[string]any{"type": "text", "text": "secret reasoning"},
			},
		},
	})
	write(map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/update",
		"params": map[string]any{
			"sessionId": sessionID,
			"update": map[string]any{
				"sessionUpdate": "tool_call",
				"title":         "Run go test ./...",
				"kind":          "execute",
			},
		},
	})
	emitChunk := func(text string) {
		write(map[string]any{
			"jsonrpc": "2.0",
			"method":  "session/update",
			"params": map[string]any{
				"sessionId": sessionID,
				"update": map[string]any{
					"sessionUpdate": "agent_message_chunk",
					"content":       map[string]any{"type": "text", "text": text},
				},
			},
		})
	}
	switch {
	case strings.Contains(promptText, "need_approval"):
		write(map[string]any{
			"jsonrpc": "2.0",
			"id":      "perm-1",
			"method":  "session/request_permission",
			"params": map[string]any{
				"sessionId": sessionID,
				"toolCall": map[string]any{
					"toolCallId": "tc-1",
					"title":      "Run shell command",
					"kind":       "execute",
					"rawInput":   map[string]any{"command": "go test ./..."},
				},
				"options": []map[string]any{
					{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
					{"optionId": "allow_always", "name": "Allow always", "kind": "allow_always"},
					{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"},
				},
			},
		})
		emitChunk("perm=" + string(<-pendingPerm))
	case strings.Contains(promptText, "need_elicitation_url"):
		write(map[string]any{
			"jsonrpc": "2.0",
			"id":      "elicit-url-1",
			"method":  "elicitation/create",
			"params": map[string]any{
				"sessionId": sessionID,
				"mode":      "url",
				"message":   "Authenticate in browser",
				"url":       "https://example.com/auth",
			},
		})
		emitChunk("elicit=" + string(<-pendingPerm))
	case strings.Contains(promptText, "need_elicitation"):
		write(map[string]any{
			"jsonrpc": "2.0",
			"id":      "elicit-1",
			"method":  "elicitation/create",
			"params": map[string]any{
				"sessionId":  sessionID,
				"toolCallId": "tc-ask-1",
				"mode":       "form",
				"message":    "Please clarify your preferences",
				"requestedSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"q0_select": map[string]any{
							"type":        "string",
							"title":       "Database",
							"description": "Which database should we use?",
							"oneOf": []map[string]any{
								{"const": "sqlite", "title": "SQLite", "description": "Single-file embedded DB"},
								{"const": "postgres", "title": "PostgreSQL", "description": "Server RDBMS"},
							},
						},
						"q0_write_in": map[string]any{"type": "string", "title": "Other database"},
						"q1_select": map[string]any{
							"type":        "array",
							"title":       "Modules",
							"description": "Select modules to enable",
							"items": map[string]any{
								"type": "string",
								"oneOf": []map[string]any{
									{"const": "auth", "title": "Auth"},
									{"const": "metrics", "title": "Metrics"},
								},
							},
						},
						"q1_write_in": map[string]any{"type": "string", "title": "Other module"},
						"q2_notes":    map[string]any{"type": "string", "title": "Notes", "description": "Any extra instructions?"},
					},
					"propertyOrdering": []string{"q0_select", "q0_write_in", "q1_select", "q1_write_in", "q2_notes"},
				},
			},
		})
		emitChunk("elicit=" + string(<-pendingPerm))
	default:
		emitChunk("Final prose answer.")
	}
	write(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"result":  map[string]any{"stopReason": "end_turn"},
	})
}

// RunHotReloadServer runs the file-gated fake ACP server used by
// cmd/agent-server/hot_reload_integration_test.go.
func RunHotReloadServer(in io.Reader, out io.Writer) {
	pidFile := strings.TrimSpace(os.Getenv("HOT_RELOAD_ACP_PID_FILE"))
	turnStartedFile := strings.TrimSpace(os.Getenv("HOT_RELOAD_ACP_TURN_STARTED_FILE"))
	detachedEmitFile := strings.TrimSpace(os.Getenv("HOT_RELOAD_ACP_DETACHED_EMIT_FILE"))
	detachedEmittedFile := strings.TrimSpace(os.Getenv("HOT_RELOAD_ACP_DETACHED_EMITTED_FILE"))
	finishTurnFile := strings.TrimSpace(os.Getenv("HOT_RELOAD_ACP_FINISH_TURN_FILE"))

	if pidFile != "" {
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

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	sessionCounter := 0

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var env RPCEnvelope
		if json.Unmarshal([]byte(line), &env) != nil || env.Method == "" {
			continue
		}
		switch env.Method {
		case "initialize":
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession": true,
						"promptCapabilities": map[string]any{
							"image":           true,
							"embeddedContext": true,
						},
					},
				},
			})
		case "session/new":
			sessionCounter++
			sid := fmt.Sprintf("acp-hr-sess-%d", sessionCounter)
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result": map[string]any{
					"sessionId": sid,
					"configOptions": []map[string]any{
						{
							"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "gemini-4-neon",
							"options": []map[string]any{{"value": "gemini-4-neon", "name": "Gemini 4 Neon"}},
						},
					},
				},
			})
		case "session/resume", "session/load":
			var p struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(env.Params, &p)
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(env.ID),
				"result":  map[string]any{"sessionId": p.SessionID},
			})
		case "session/close":
			writeJSON(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(env.ID), "result": map[string]any{}})
		case "session/prompt":
			var p struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(env.Params, &p)
			reqID := append(json.RawMessage(nil), env.ID...)
			sid := p.SessionID
			go func() {
				emitChunk := func(text string) {
					writeJSON(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"sessionId": sid,
							"update": map[string]any{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]any{"type": "text", "text": text},
							},
						},
					})
				}
				emitChunk("initial-chunk-")
				if turnStartedFile != "" {
					_ = os.WriteFile(turnStartedFile, []byte("started"), 0o600)
				}
				if detachedEmitFile != "" && testkit.WaitForFile(detachedEmitFile, 30*time.Second) {
					emitChunk("detached-delta-1-")
					emitChunk("detached-delta-2")
					if detachedEmittedFile != "" {
						_ = os.WriteFile(detachedEmittedFile, []byte("emitted"), 0o600)
					}
				}
				if finishTurnFile != "" {
					testkit.WaitForFile(finishTurnFile, 30*time.Second)
				}
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})
			}()
		}
	}
}

// RunTaskHubInteractionServer runs the ACP subprocess server used by
// internal/agent/taskhub/runtime_interaction_test.go to exercise permission and
// elicitation round-trips through taskhub.ResolveAsk.
func RunTaskHubInteractionServer(in io.Reader, out io.Writer, resultLog string) {
	enc := json.NewEncoder(out)
	var writeMu sync.Mutex
	sendMsg := func(v any) {
		writeMu.Lock()
		_ = enc.Encode(v)
		writeMu.Unlock()
	}

	respCh := make(chan map[string]any, 16)
	var nextSrvID atomic.Int64
	callClient := func(method string, params any) map[string]any {
		id := nextSrvID.Add(1)
		sendMsg(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		return <-respCh
	}

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg map[string]any
		if json.Unmarshal([]byte(line), &msg) != nil {
			continue
		}
		method, _ := msg["method"].(string)
		if method == "" {
			if res, ok := msg["result"].(map[string]any); ok {
				respCh <- res
			} else {
				respCh <- map[string]any{"raw": msg}
			}
			continue
		}
		id := msg["id"]
		switch method {
		case "initialize":
			sendMsg(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{
				"protocolVersion": 1,
				"agentInfo":       map[string]any{"name": "fake-agy", "version": "1.0"},
			}})
		case "session/new":
			sendMsg(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{
				"sessionId": "acp-real-sess-1",
			}})
		case "session/prompt":
			reqID := id
			go func() {
				r1 := callClient("session/request_permission", map[string]any{
					"sessionId": "acp-real-sess-1",
					"toolCall":  map[string]any{"title": "Pick approach", "kind": "question"},
					"options": []map[string]any{
						{"optionId": "opt_yes", "name": "Proceed", "kind": "allow_once"},
						{"optionId": "opt_no", "name": "Abort", "kind": "reject_once"},
					},
				})
				testkit.AppendJSONLine(resultLog, map[string]any{"step": "perm_submit", "result": r1})

				r2 := callClient("session/request_permission", map[string]any{
					"sessionId": "acp-real-sess-1",
					"toolCall":  map[string]any{"title": "Cancelable permission", "kind": "question"},
					"options": []map[string]any{
						{"optionId": "opt_yes", "name": "Proceed", "kind": "allow_once"},
					},
				})
				testkit.AppendJSONLine(resultLog, map[string]any{"step": "perm_cancel", "result": r2})

				r3 := callClient("elicitation/create", map[string]any{
					"sessionId": "acp-real-sess-1",
					"mode":      "form",
					"message":   "Choose mode",
					"requestedSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"choice": map[string]any{
								"type":  "string",
								"title": "Mode",
								"oneOf": []map[string]any{
									{"const": "fast", "title": "Fast"},
									{"const": "safe", "title": "Safe"},
								},
							},
						},
					},
				})
				testkit.AppendJSONLine(resultLog, map[string]any{"step": "elicit_submit", "result": r3})

				r4 := callClient("elicitation/create", map[string]any{
					"sessionId": "acp-real-sess-1",
					"mode":      "form",
					"message":   "Optional notes",
					"requestedSchema": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"note": map[string]any{"type": "string", "title": "Note"},
						},
					},
				})
				testkit.AppendJSONLine(resultLog, map[string]any{"step": "elicit_cancel", "result": r4})

				sendMsg(map[string]any{"jsonrpc": "2.0", "id": reqID, "result": map[string]any{"stopReason": "end_turn"}})
			}()
		}
	}
}
