package fakeacp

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

// BrokerServerOptions configures RunBrokerServer for broker reattach tests.
type BrokerServerOptions struct {
	// ExtraEnvKeys, when set, are written into the output file produced by the
	// "env:<path>" prompt directive as `<lower>=<os.Getenv(key)>`.
	ExtraEnvKeys []string
}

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

// RunBrokerServer runs the deterministic fake ACP v1 stdio server used by
// broker reattach tests (supports overflow:, wait:, env:, perm:, elicit:,
// holdburst:, crash:, and duplicate JSON-RPC ID detection).
func RunBrokerServer(in io.Reader, out io.Writer, opts BrokerServerOptions) {
	if pidFile := strings.TrimSpace(os.Getenv("BROKER_ACP_PID_FILE")); pidFile != "" {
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
	permRespCh := make(chan json.RawMessage, 4)
	var initParamsMu sync.Mutex
	var lastInitParams json.RawMessage

	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	sessionCounter := 0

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
			case permRespCh <- append(json.RawMessage(nil), env.Result...):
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
					"jsonrpc": "2.0",
					"id":      json.RawMessage(env.ID),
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
			initParamsMu.Lock()
			lastInitParams = append(json.RawMessage(nil), env.Params...)
			initParamsMu.Unlock()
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
			prefix := "acp-broker-sess-"
			if strings.HasSuffix(os.Getenv("HYDRA_SOCK"), "run.sock") {
				prefix = "bot-acp-broker-sess-"
			}
			sid := fmt.Sprintf("%s%d", prefix, sessionCounter)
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
				Prompt    []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(env.Params, &p)
			text := ""
			if len(p.Prompt) > 0 {
				text = strings.TrimSpace(p.Prompt[0].Text)
			}
			reqID := append(json.RawMessage(nil), env.ID...)
			sid := p.SessionID
			go runBrokerPrompt(writeJSON, permRespCh, &initParamsMu, &lastInitParams, sid, text, reqID, opts.ExtraEnvKeys)
		}
	}
}

func runBrokerPrompt(
	writeJSON func(any),
	permRespCh <-chan json.RawMessage,
	initParamsMu *sync.Mutex,
	lastInitParams *json.RawMessage,
	sid, text string,
	reqID json.RawMessage,
	extraEnvKeys []string,
) {
	emitChunk := func(chunk string) {
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"method":  "session/update",
			"params": map[string]any{
				"sessionId": sid,
				"update": map[string]any{
					"sessionUpdate": "agent_message_chunk",
					"content":       map[string]any{"type": "text", "text": chunk},
				},
			},
		})
	}
	endTurn := func() {
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      reqID,
			"result":  map[string]any{"stopReason": "end_turn"},
		})
	}

	switch {
	case strings.HasPrefix(text, "overflow:"):
		parts := strings.Split(strings.TrimPrefix(text, "overflow:"), "|")
		releaseFlood := parts[0]
		floodDone := ""
		finishPath := ""
		if len(parts) > 1 {
			floodDone = parts[1]
		}
		if len(parts) > 2 {
			finishPath = parts[2]
		}
		emitChunk("part1-")
		waitForFileForever(releaseFlood)
		pad := strings.Repeat("x", 960)
		for i := 0; i < 1200; i++ {
			emitChunk(fmt.Sprintf("[%d:%s]", i, pad))
		}
		if floodDone != "" {
			_ = os.WriteFile(floodDone, []byte("flooded"), 0o600)
		}
		if finishPath != "" {
			waitForFileForever(finishPath)
		}
		endTurn()

	case strings.HasPrefix(text, "wait:"):
		parts := strings.SplitN(strings.TrimPrefix(text, "wait:"), "|", 2)
		releasePath := parts[0]
		donePath := ""
		if len(parts) > 1 {
			donePath = parts[1]
		}
		emitChunk("part1-")
		waitForFileForever(releasePath)
		emitChunk("part2")
		endTurn()
		if donePath != "" {
			_ = os.WriteFile(donePath, []byte("done"), 0o600)
		}

	case strings.HasPrefix(text, "env:"):
		outPath := strings.TrimPrefix(text, "env:")
		var b strings.Builder
		fmt.Fprintf(&b, "pid=%d\nhydra_sock=%s\n", os.Getpid(), os.Getenv("HYDRA_SOCK"))
		for _, key := range extraEnvKeys {
			fmt.Fprintf(&b, "%s=%s\n", strings.ToLower(key), os.Getenv(key))
		}
		_ = os.WriteFile(outPath, []byte(b.String()), 0o600)
		endTurn()

	case strings.HasPrefix(text, "perm:"):
		parts := strings.Split(strings.TrimPrefix(text, "perm:"), "|")
		waitBefore, decisionLog, permSentMarker := "", "", ""
		if len(parts) > 0 {
			waitBefore = parts[0]
		}
		if len(parts) > 1 {
			decisionLog = parts[1]
		}
		if len(parts) > 2 {
			permSentMarker = parts[2]
		}
		emitChunk("before-perm-")
		if waitBefore != "" {
			waitForFileForever(waitBefore)
		}
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      "acp-perm-1",
			"method":  "session/request_permission",
			"params": map[string]any{
				"sessionId": sid,
				"toolCall": map[string]any{
					"toolCallId": "tc-1",
					"title":      "Run shell command",
					"kind":       "execute",
					"rawInput":   map[string]any{"command": "echo hello"},
				},
				"options": []map[string]any{
					{"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
					{"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
				},
			},
		})
		if permSentMarker != "" {
			_ = os.WriteFile(permSentMarker, []byte("sent"), 0o600)
		}
		respRaw := <-permRespCh
		if decisionLog != "" {
			_ = os.WriteFile(decisionLog, respRaw, 0o600)
		}
		var outcome struct {
			Outcome struct {
				Outcome  string `json:"outcome"`
				OptionID string `json:"optionId"`
			} `json:"outcome"`
		}
		_ = json.Unmarshal(respRaw, &outcome)
		if outcome.Outcome.Outcome != "selected" || outcome.Outcome.OptionID != "allow-once" {
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      reqID,
				"error": map[string]any{
					"code":    -32002,
					"message": "unexpected permission outcome: " + string(respRaw),
				},
			})
			return
		}
		emitChunk("approved-done")
		endTurn()

	case strings.HasPrefix(text, "elicit:"):
		decisionLog := strings.TrimPrefix(text, "elicit:")
		initParamsMu.Lock()
		initRaw := append(json.RawMessage(nil), *lastInitParams...)
		initParamsMu.Unlock()
		var initParsed struct {
			ClientCapabilities struct {
				Elicitation struct {
					Form map[string]any `json:"form"`
				} `json:"elicitation"`
			} `json:"clientCapabilities"`
		}
		if err := json.Unmarshal(initRaw, &initParsed); err != nil || initParsed.ClientCapabilities.Elicitation.Form == nil {
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      reqID,
				"error": map[string]any{
					"code":    -32003,
					"message": "initialize missing clientCapabilities.elicitation.form: " + string(initRaw),
				},
			})
			return
		}
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      "acp-elicit-req-1",
			"method":  "elicitation/create",
			"params": map[string]any{
				"sessionId": sid,
				"mode":      "form",
				"message":   "Choose deployment target",
				"requestedSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"target": map[string]any{
							"type":  "string",
							"title": "Deployment target",
							"enum":  []string{"staging", "prod"},
						},
					},
					"required": []string{"target"},
				},
			},
		})
		respRaw := <-permRespCh
		if decisionLog != "" {
			_ = os.WriteFile(decisionLog, respRaw, 0o600)
		}
		var elicitResp struct {
			Action  string         `json:"action"`
			Content map[string]any `json:"content"`
		}
		_ = json.Unmarshal(respRaw, &elicitResp)
		if elicitResp.Action != "accept" || elicitResp.Content["target"] != "staging" {
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      reqID,
				"error": map[string]any{
					"code":    -32004,
					"message": "unexpected elicitation response: " + string(respRaw),
				},
			})
			return
		}
		endTurn()

	case strings.HasPrefix(text, "holdburst:"):
		parts := strings.Split(strings.TrimPrefix(text, "holdburst:"), "|")
		burstRelease, burstDone, finishRelease := parts[0], parts[1], parts[2]
		count, _ := strconv.Atoi(parts[3])
		if count <= 0 {
			count = 40
		}
		waitForFileForever(burstRelease)
		for i := 0; i < count; i++ {
			emitChunk(fmt.Sprintf("b%d-", i))
		}
		if burstDone != "" {
			_ = os.WriteFile(burstDone, []byte("burst-done"), 0o600)
		}
		waitForFileForever(finishRelease)
		endTurn()

	case strings.HasPrefix(text, "crash:"):
		triggerFile := strings.TrimPrefix(text, "crash:")
		emitChunk("crashing-soon")
		waitForFileForever(triggerFile)
		fmt.Fprintln(os.Stderr, "simulated fatal crash while disconnected")
		os.Exit(2)

	default:
		emitChunk("echo:" + text)
		endTurn()
	}
}

// RunBrokerFakeCLI runs the generic JSON-RPC stdio fake CLI used by
// internal/agent/runtime/broker/broker_test.go (supports initialize, echo,
// emit_stderr, delayed_burst, delayed_crash, burst_and_exit).
func RunBrokerFakeCLI(in io.Reader, out io.Writer, cliArgs []string, extraEnvKeys []string) {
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
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &req); err != nil || req.Method == "" {
			continue
		}
		switch req.Method {
		case "initialize":
			res := map[string]any{
				"pid":        os.Getpid(),
				"args":       cliArgs,
				"hydra_sock": os.Getenv("HYDRA_SOCK"),
				"http_proxy": os.Getenv("HTTP_PROXY"),
			}
			for _, key := range extraEnvKeys {
				res[strings.ToLower(key)] = os.Getenv(key)
			}
			writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
		case "echo":
			writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": json.RawMessage(req.Params)})
		case "emit_stderr":
			var p struct {
				Line string `json:"line"`
			}
			_ = json.Unmarshal(req.Params, &p)
			_, _ = fmt.Fprintln(os.Stderr, p.Line)
			writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]bool{"ok": true}})
		case "delayed_burst":
			var p struct {
				DelayMS   int    `json:"delay_ms"`
				Count     int    `json:"count"`
				PadBytes  int    `json:"pad_bytes"`
				ServerReq string `json:"server_req_id"`
			}
			_ = json.Unmarshal(req.Params, &p)
			idCopy := append(json.RawMessage(nil), req.ID...)
			go func() {
				if p.DelayMS > 0 {
					time.Sleep(time.Duration(p.DelayMS) * time.Millisecond)
				}
				pad := strings.Repeat("x", p.PadBytes)
				if p.ServerReq != "" {
					writeJSON(map[string]any{
						"jsonrpc": "2.0",
						"id":      p.ServerReq,
						"method":  "approval/request",
						"params":  map[string]string{"tool": "shell"},
					})
				}
				for i := 0; i < p.Count; i++ {
					writeJSON(map[string]any{"jsonrpc": "2.0", "method": "item/delta", "params": map[string]any{"i": i, "pad": pad}})
				}
				writeJSON(map[string]any{"jsonrpc": "2.0", "method": "turn/completed", "params": map[string]string{"turn_id": "t-1"}})
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": idCopy, "result": map[string]any{"burst_done": true, "count": p.Count}})
			}()
		case "delayed_crash":
			var p struct {
				DelayMS int `json:"delay_ms"`
			}
			_ = json.Unmarshal(req.Params, &p)
			writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]bool{"scheduled": true}})
			go func() {
				if p.DelayMS > 0 {
					time.Sleep(time.Duration(p.DelayMS) * time.Millisecond)
				}
				_, _ = fmt.Fprintln(os.Stderr, "simulated fatal crash")
				os.Exit(1)
			}()
		case "burst_and_exit":
			var p struct {
				Count int `json:"count"`
			}
			_ = json.Unmarshal(req.Params, &p)
			for i := 0; i < p.Count; i++ {
				writeJSON(map[string]any{"jsonrpc": "2.0", "method": "item/delta", "params": map[string]int{"i": i}})
			}
			writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"final_marker": true, "count": p.Count}})
			_, _ = fmt.Fprintln(os.Stderr, "final-stderr-before-exit")
			os.Exit(1)
		}
	}
}
