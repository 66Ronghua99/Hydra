package fakecodex

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/66Ronghua99/Hydra/internal/testkit"
)

type rpcEnvelope struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
}

// RunUnitServer runs the deterministic fake `codex app-server --stdio` server
// used by internal/agent/runtime/codex_test.go.
func RunUnitServer(in io.Reader, out io.Writer) {
	testkit.LogProxyEnv(os.Getenv("CODEX_ENV_LOG"))

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(out)

	var mu sync.Mutex
	write := func(v any) {
		mu.Lock()
		_ = enc.Encode(v)
		mu.Unlock()
	}

	serverRespCh := make(chan json.RawMessage, 4)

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
			case serverRespCh <- env.Result:
			default:
			}
			continue
		}
		switch env.Method {
		case "initialize":
			// Omit jsonrpc just like real codex app-server.
			write(map[string]any{"id": json.RawMessage(env.ID), "result": map[string]any{"userAgent": "codex-helper/1.0"}})
		case "initialized":
			// notification
		case "model/list":
			write(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"data": []map[string]any{
						{
							"id": "gpt-6.2-sol", "model": "gpt-6.2-sol", "displayName": "GPT-6.2-Sol",
							"isDefault": true, "defaultReasoningEffort": "medium",
							"supportedReasoningEfforts": []map[string]any{
								{"reasoningEffort": "low"},
								{"reasoningEffort": "medium"},
								{"reasoningEffort": "high"},
							},
						},
						{
							"id": "gpt-6.2-astra", "model": "gpt-6.2-astra", "displayName": "GPT-6.2-Astra",
							"isDefault": false, "defaultReasoningEffort": "high",
							"supportedReasoningEfforts": []map[string]any{
								{"reasoningEffort": "medium"},
								{"reasoningEffort": "high"},
								{"reasoningEffort": "xhigh"},
							},
						},
					},
				},
			})
		case "skills/list":
			var p struct {
				CWDs []string `json:"cwds"`
			}
			_ = json.Unmarshal(env.Params, &p)
			cwd := "/tmp"
			if len(p.CWDs) > 0 && p.CWDs[0] != "" {
				cwd = filepath.ToSlash(p.CWDs[0])
			}
			skills := []map[string]any{
				{
					"name":        "brainstorming",
					"description": "Design before coding",
					"path":        cwd + "/skills/brainstorming/SKILL.md",
					"enabled":     true,
				},
				{
					"name":        "disabled-skill",
					"description": "Should be ignored",
					"path":        cwd + "/skills/disabled/SKILL.md",
					"enabled":     false,
				},
			}
			if cwd == "/proj-b" {
				skills = append(skills, map[string]any{
					"name":        "proj-b-only",
					"description": "Project B helper",
					"path":        "/proj-b/skills/proj-b-only/SKILL.md",
					"enabled":     true,
					"interface":   map[string]any{"shortDescription": "Short B desc"},
				})
			}
			write(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"data": []map[string]any{{"cwd": cwd, "skills": skills}},
				},
			})
		case "thread/turns/list":
			write(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"turns": []map[string]any{
						{"id": "turn-0"},
						{"id": "turn-1"},
						{"id": "turn-2"},
					},
				},
			})
		case "thread/revert":
			var p struct {
				ThreadID     string `json:"threadId"`
				BeforeTurnID string `json:"beforeTurnId"`
			}
			_ = json.Unmarshal(env.Params, &p)
			if p.ThreadID == "" || p.BeforeTurnID == "" {
				write(map[string]any{"id": json.RawMessage(env.ID), "error": map[string]any{"code": -32602, "message": "missing params"}})
				continue
			}
			write(map[string]any{"id": json.RawMessage(env.ID), "result": map[string]any{"revertedBefore": p.BeforeTurnID}})
		case "thread/fork":
			var p struct {
				ThreadID   string `json:"threadId"`
				LastTurnID string `json:"lastTurnId"`
			}
			_ = json.Unmarshal(env.Params, &p)
			newID := p.ThreadID + "-fork"
			if p.LastTurnID != "" {
				newID = p.ThreadID + "-fork-" + p.LastTurnID
			}
			write(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"thread":          map[string]any{"id": newID},
					"model":           "gpt-5.4",
					"reasoningEffort": "high",
				},
			})
		case "thread/compact/start":
			var p struct {
				ThreadID string `json:"threadId"`
			}
			_ = json.Unmarshal(env.Params, &p)
			write(map[string]any{"id": json.RawMessage(env.ID), "result": map[string]any{}})
			go func() {
				write(map[string]any{
					"method": "item/started",
					"params": map[string]any{"threadId": p.ThreadID, "item": map[string]any{"type": "contextCompaction"}},
				})
				write(map[string]any{
					"method": "item/agentMessage/delta",
					"params": map[string]any{"threadId": p.ThreadID, "turnId": "compact-turn", "delta": "compacted:" + p.ThreadID},
				})
				write(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{"threadId": p.ThreadID, "turn": map[string]any{"id": "compact-turn", "status": "completed"}},
				})
			}()
		case "review/start":
			var p struct {
				ThreadID string         `json:"threadId"`
				Delivery string         `json:"delivery"`
				Target   map[string]any `json:"target"`
			}
			_ = json.Unmarshal(env.Params, &p)
			write(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"reviewThreadId": p.ThreadID,
					"turn":           map[string]any{"id": "review-turn"},
				},
			})
			targetJSON, _ := json.Marshal(p.Target)
			go func() {
				write(map[string]any{
					"method": "item/started",
					"params": map[string]any{"threadId": p.ThreadID, "item": map[string]any{"type": "enteredReviewMode"}},
				})
				write(map[string]any{
					"method": "item/agentMessage/delta",
					"params": map[string]any{"threadId": p.ThreadID, "turnId": "review-turn", "delta": "review:" + p.Delivery + ":" + string(targetJSON)},
				})
				write(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{"threadId": p.ThreadID, "turn": map[string]any{"id": "review-turn", "status": "completed"}},
				})
			}()
		case "thread/start", "thread/resume":
			tid := "codex-thread-1"
			var p struct {
				ThreadID string `json:"threadId"`
				Model    string `json:"model"`
			}
			_ = json.Unmarshal(env.Params, &p)
			if p.ThreadID != "" {
				tid = p.ThreadID
			}
			model := p.Model
			if model == "" {
				model = "gpt-6.2-sol"
			}
			write(map[string]any{
				"id": json.RawMessage(env.ID),
				"result": map[string]any{
					"thread":          map[string]any{"id": tid},
					"model":           model,
					"reasoningEffort": "medium",
				},
			})
		case "thread/settings/update":
			write(map[string]any{
				"id":    json.RawMessage(env.ID),
				"error": map[string]any{"code": -32601, "message": "method not found"},
			})
		case "turn/start":
			var p struct {
				ThreadID       string `json:"threadId"`
				ApprovalPolicy string `json:"approvalPolicy"`
				Model          string `json:"model"`
				Effort         string `json:"effort"`
				Input          []struct {
					Type string `json:"type"`
					Text string `json:"text"`
					Name string `json:"name"`
					Path string `json:"path"`
				} `json:"input"`
			}
			_ = json.Unmarshal(env.Params, &p)
			write(map[string]any{
				"id":     json.RawMessage(env.ID),
				"result": map[string]any{"turn": map[string]any{"id": "turn-1"}},
			})
			text := ""
			var skillEcho []string
			for _, item := range p.Input {
				if item.Type == "text" && text == "" {
					text = item.Text
				}
				if item.Type == "skill" {
					skillEcho = append(skillEcho, item.Name+"="+item.Path)
				}
			}
			go emitUnitTurn(write, serverRespCh, p.ThreadID, p.ApprovalPolicy, p.Model, p.Effort, text, skillEcho)
		case "turn/interrupt", "thread/unsubscribe":
			write(map[string]any{"id": json.RawMessage(env.ID), "result": map[string]any{}})
		}
	}
}

func emitUnitTurn(write func(any), serverRespCh <-chan json.RawMessage, threadID, approvalPolicy, model, effort, text string, skillEcho []string) {
	if len(skillEcho) > 0 {
		write(map[string]any{
			"method": "item/agentMessage/delta",
			"params": map[string]any{"threadId": threadID, "turnId": "turn-1", "delta": "text=" + text + " skills=" + strings.Join(skillEcho, ",")},
		})
		write(map[string]any{
			"method": "turn/completed",
			"params": map[string]any{"threadId": threadID, "turn": map[string]any{"id": "turn-1", "status": "completed"}},
		})
		return
	}
	switch {
	case strings.Contains(text, "ask_cmd"):
		write(map[string]any{
			"id":     101,
			"method": "item/commandExecution/requestApproval",
			"params": map[string]any{
				"threadId": threadID,
				"turnId":   "turn-1",
				"itemId":   "item-1",
				"command":  "rm -rf build",
				"cwd":      "/tmp",
			},
		})
		ans := <-serverRespCh
		write(map[string]any{
			"method": "item/agentMessage/delta",
			"params": map[string]any{"threadId": threadID, "turnId": "turn-1", "delta": "cmd=" + string(ans)},
		})
	case strings.Contains(text, "ask_question"):
		write(map[string]any{
			"id":     102,
			"method": "item/tool/requestUserInput",
			"params": map[string]any{
				"threadId":   threadID,
				"turnId":     "turn-1",
				"itemId":     "item-2",
				"isBlocking": true,
				"questions": []map[string]any{
					{
						"id":       "q_env",
						"header":   "Target Environment",
						"question": "Which environment?",
						"isOther":  true,
						"options": []map[string]any{
							{"label": "Staging", "description": "Safe test env"},
							{"label": "Prod", "description": "Production"},
						},
					},
				},
			},
		})
		ans := <-serverRespCh
		write(map[string]any{
			"method": "item/agentMessage/delta",
			"params": map[string]any{"threadId": threadID, "turnId": "turn-1", "delta": "q=" + string(ans)},
		})
	default:
		write(map[string]any{
			"method": "item/agentMessage/delta",
			"params": map[string]any{
				"threadId": threadID,
				"turnId":   "turn-1",
				"delta":    "policy=" + approvalPolicy + " model=" + model + " effort=" + effort,
			},
		})
	}
	write(map[string]any{
		"method": "turn/completed",
		"params": map[string]any{
			"threadId": threadID,
			"turn":     map[string]any{"id": "turn-1", "status": "completed"},
		},
	})
}

// RunTaskHubInteractionServer runs the fake Codex app-server used by
// internal/agent/taskhub/runtime_interaction_test.go.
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
			sendMsg(map[string]any{"id": id, "result": map[string]any{"userAgent": "fake-codex"}})
		case "initialized":
		case "model/list":
			sendMsg(map[string]any{"id": id, "result": map[string]any{"data": []any{}}})
		case "skills/list":
			sendMsg(map[string]any{"id": id, "result": map[string]any{"data": []any{}}})
		case "thread/start":
			sendMsg(map[string]any{"id": id, "result": map[string]any{
				"thread": map[string]any{"id": "codex-real-thread-1"},
			}})
		case "turn/start":
			sendMsg(map[string]any{"id": id, "result": map[string]any{
				"turn": map[string]any{"id": "codex-turn-1", "status": "inProgress"},
			}})
			go func() {
				r1 := callClient("item/tool/requestUserInput", map[string]any{
					"threadId": "codex-real-thread-1",
					"turnId":   "codex-turn-1",
					"itemId":   "item-q-1",
					"questions": []map[string]any{
						{
							"id":       "env",
							"header":   "Target",
							"question": "Which env?",
							"options": []map[string]any{
								{"label": "staging", "description": "Staging"},
								{"label": "prod", "description": "Prod"},
							},
						},
					},
				})
				testkit.AppendJSONLine(resultLog, map[string]any{"step": "codex_submit", "result": r1})
				sendMsg(map[string]any{
					"method": "turn/completed",
					"params": map[string]any{
						"threadId": "codex-real-thread-1",
						"turn":     map[string]any{"id": "codex-turn-1", "status": "completed"},
					},
				})
			}()
		default:
			if id != nil {
				sendMsg(map[string]any{"id": id, "result": map[string]any{}})
			}
		}
	}
}
