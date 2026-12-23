package codex

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type codexParseState struct {
	seq                   int64
	seenSessionMeta       bool
	hasOpenTask           bool
	hasUnrecoveredErr     bool
	lastErr               string
	lastErrAt             int64
	currentTurnID         string
	requestUserInputCalls map[string]codexQuestionMeta
}

func newCodexParseState() *codexParseState {
	return &codexParseState{
		requestUserInputCalls: make(map[string]codexQuestionMeta),
	}
}

func newCodexParseStateFromCache(prev *cachedSession) *codexParseState {
	return &codexParseState{
		seq:                   prev.seq,
		seenSessionMeta:       prev.seenSessionMeta,
		hasOpenTask:           prev.hasOpenTask,
		hasUnrecoveredErr:     prev.hasUnrecoveredErr,
		lastErr:               prev.lastErr,
		lastErrAt:             prev.lastErrAt,
		currentTurnID:         prev.currentTurnID,
		requestUserInputCalls: cloneCodexQuestionMap(prev.requestUserInputCalls),
	}
}

type codexContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func parseCodexLine(line []byte, rec *adapters.SessionRecord, state *codexParseState) {
	var env struct {
		Type      string          `json:"type"`
		Timestamp string          `json:"timestamp"`
		Payload   json.RawMessage `json:"payload"`
	}
	if json.Unmarshal(line, &env) != nil {
		return
	}
	ts := parseISOOrNow(env.Timestamp, rec.UpdatedAt)
	switch env.Type {
	case "session_meta":
		handleCodexSessionMeta(env.Payload, rec, state)
	case "turn_context":
		handleCodexTurnContext(env.Payload, state)
	case "event_msg":
		handleCodexEventMsg(env.Payload, state, ts)
	case "response_item":
		handleCodexResponseItem(env.Payload, rec, state, ts)
	}
}

func handleCodexSessionMeta(payload json.RawMessage, rec *adapters.SessionRecord, state *codexParseState) {
	var meta struct {
		ID             string          `json:"id"`
		SessionID      string          `json:"session_id"`
		ParentThreadID string          `json:"parent_thread_id"`
		CWD            string          `json:"cwd"`
		Originator     string          `json:"originator"`
		Source         json.RawMessage `json:"source"`
	}
	if json.Unmarshal(payload, &meta) != nil {
		return
	}
	// Codex forked/subagent rollouts prepend the child's own session_meta
	// first, followed by inherited ancestor session_meta headers. Only the
	// first session_meta defines this rollout file's identity and origin;
	// subsequent headers may only backfill missing SessionID/ProjectPath.
	// Prefer payload.id (the rollout's own unique thread ID) over
	// payload.session_id, which newer subagent/review rollouts populate
	// with the parent thread ID.
	metaSessionID := strings.TrimSpace(meta.ID)
	if metaSessionID == "" {
		metaSessionID = strings.TrimSpace(meta.SessionID)
	}
	metaCWD := strings.TrimSpace(meta.CWD)
	hasMetaFields := metaSessionID != "" ||
		metaCWD != "" ||
		strings.TrimSpace(meta.Originator) != "" ||
		strings.TrimSpace(meta.ParentThreadID) != "" ||
		(len(bytes.TrimSpace(meta.Source)) > 0 && !bytes.Equal(bytes.TrimSpace(meta.Source), []byte("null")))
	if !state.seenSessionMeta {
		if hasMetaFields {
			state.seenSessionMeta = true
			if metaSessionID != "" {
				rec.SessionID = metaSessionID
			}
			if metaCWD != "" {
				rec.ProjectPath = metaCWD
			}
			if isAutomatedCodexMeta(meta.Originator, meta.Source, meta.ParentThreadID) {
				rec.IsAutomated = true
			}
		}
		return
	}
	if rec.SessionID == "" && metaSessionID != "" {
		rec.SessionID = metaSessionID
	}
	if rec.ProjectPath == "" && metaCWD != "" {
		rec.ProjectPath = metaCWD
	}
}

func handleCodexTurnContext(payload json.RawMessage, state *codexParseState) {
	var tc struct {
		TurnID string `json:"turn_id"`
		ID     string `json:"id"`
	}
	if json.Unmarshal(payload, &tc) != nil {
		return
	}
	if tid := strings.TrimSpace(tc.TurnID); tid != "" {
		state.currentTurnID = tid
	} else if tid := strings.TrimSpace(tc.ID); tid != "" {
		state.currentTurnID = tid
	}
}

func handleCodexEventMsg(payload json.RawMessage, state *codexParseState, ts int64) {
	var ev struct {
		Type           string          `json:"type"`
		TurnID         string          `json:"turn_id"`
		ID             string          `json:"id"`
		Status         string          `json:"status"`
		Message        string          `json:"message"`
		Reason         string          `json:"reason"`
		Error          json.RawMessage `json:"error"`
		WillRetry      *bool           `json:"willRetry"`
		WillRetrySnake *bool           `json:"will_retry"`
	}
	if json.Unmarshal(payload, &ev) != nil {
		return
	}
	willRetry := (ev.WillRetry != nil && *ev.WillRetry) || (ev.WillRetrySnake != nil && *ev.WillRetrySnake)
	switch ev.Type {
	case "task_started", "turn_started":
		state.hasOpenTask = true
		state.hasUnrecoveredErr = false
		state.lastErr = ""
		state.lastErrAt = 0
		if tid := strings.TrimSpace(ev.TurnID); tid != "" {
			state.currentTurnID = tid
		} else if tid := strings.TrimSpace(ev.ID); tid != "" {
			state.currentTurnID = tid
		}
	case "task_complete", "turn_complete":
		state.hasOpenTask = false
		state.currentTurnID = ""
		if strings.EqualFold(strings.TrimSpace(ev.Status), "failed") ||
			strings.EqualFold(strings.TrimSpace(ev.Status), "error") ||
			(len(bytes.TrimSpace(ev.Error)) > 0 && !bytes.Equal(bytes.TrimSpace(ev.Error), []byte("null"))) {
			state.hasUnrecoveredErr = true
			state.lastErr = protocol.ExtractSanitizedError(ev.Error, ev.Message, ev.Reason, "Agent turn failed")
			state.lastErrAt = ts
		}
	case "turn_aborted":
		state.hasOpenTask = false
		state.currentTurnID = ""
		if len(bytes.TrimSpace(ev.Error)) > 0 && !bytes.Equal(bytes.TrimSpace(ev.Error), []byte("null")) {
			state.hasUnrecoveredErr = true
			state.lastErr = protocol.ExtractSanitizedError(ev.Error, ev.Message, "Agent turn failed")
			state.lastErrAt = ts
		}
	case "error", "stream_error", "turn_failed", "task_failed":
		if !willRetry {
			state.hasOpenTask = false
			if ev.Type == "turn_failed" || ev.Type == "task_failed" {
				state.currentTurnID = ""
			}
			state.hasUnrecoveredErr = true
			state.lastErr = protocol.ExtractSanitizedError(ev.Error, ev.Message, ev.Reason, "Agent turn failed")
			state.lastErrAt = ts
		}
	}
}

func handleCodexResponseItem(payload json.RawMessage, rec *adapters.SessionRecord, state *codexParseState, ts int64) {
	var item struct {
		Type      string              `json:"type"`
		Role      string              `json:"role"`
		Name      string              `json:"name"`
		CallID    string              `json:"call_id"`
		Arguments json.RawMessage     `json:"arguments"`
		Output    json.RawMessage     `json:"output"`
		Content   []codexContentBlock `json:"content"`
	}
	if json.Unmarshal(payload, &item) != nil {
		return
	}
	switch item.Type {
	case "function_call":
		if strings.EqualFold(strings.TrimSpace(item.Name), "request_user_input") {
			if cid := strings.TrimSpace(item.CallID); cid != "" {
				if state.requestUserInputCalls == nil {
					state.requestUserInputCalls = make(map[string]codexQuestionMeta)
				}
				state.requestUserInputCalls[cid] = parseCodexQuestionMeta(item.Arguments)
			}
		}
	case "function_call_output":
		if cid := strings.TrimSpace(item.CallID); cid != "" {
			if qMeta, ok := state.requestUserInputCalls[cid]; ok {
				delete(state.requestUserInputCalls, cid)
				if answer := extractCodexUserInputAnswer(item.Output, qMeta); answer != "" {
					state.hasUnrecoveredErr = false
					state.lastErr = ""
					state.lastErrAt = 0
					state.seq++
					rec.Messages = append(rec.Messages, protocol.ContentMessage{
						Seq:       state.seq,
						Role:      "user",
						Markdown:  answer,
						Timestamp: ts,
						Origin:    "local",
						TurnID:    state.currentTurnID,
					})
					rec.UserMessageCount++
					rec.LatestUserSeq = state.seq
				}
			}
		}
	case "message":
		handleCodexMessageItem(item.Role, item.Content, rec, state, ts)
	}
}

func handleCodexMessageItem(
	role string,
	content []codexContentBlock,
	rec *adapters.SessionRecord,
	state *codexParseState,
	ts int64,
) {
	if role != "user" && role != "assistant" {
		return
	}
	var parts []string
	imageCount := 0
	for _, blk := range content {
		if role == "user" {
			switch blk.Type {
			case "input_text":
				t := strings.TrimSpace(blk.Text)
				if t != "" && !isInjectedCodexUserBlock(t) {
					parts = append(parts, t)
				}
			case "input_image", "image":
				imageCount++
			}
		} else if role == "assistant" && blk.Type == "output_text" {
			if t := strings.TrimSpace(blk.Text); t != "" {
				parts = append(parts, t)
			}
		}
	}
	joined := strings.TrimSpace(strings.Join(parts, "\n\n"))
	if role == "user" {
		joined = adapters.AppendImageMarker(joined, imageCount)
	}
	if joined == "" {
		return
	}
	state.hasUnrecoveredErr = false
	state.lastErr = ""
	state.lastErrAt = 0
	state.seq++
	rec.Messages = append(rec.Messages, protocol.ContentMessage{
		Seq:       state.seq,
		Role:      role,
		Markdown:  joined,
		Timestamp: ts,
		Origin:    "local",
		TurnID:    state.currentTurnID,
	})
	if role == "user" {
		rec.UserMessageCount++
		rec.LatestUserSeq = state.seq
		if rec.Title == "" {
			rec.Title = adapters.TruncatePreview(joined, 60)
		}
	} else {
		rec.LatestAssistantSeq = state.seq
		rec.LatestAssistantMarkdown = joined
	}
}

func isAutomatedCodexMeta(originator string, rawSource json.RawMessage, parentThreadID string) bool {
	if strings.TrimSpace(parentThreadID) != "" {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(originator), "codex_exec") {
		return true
	}
	trimmed := bytes.TrimSpace(rawSource)
	if len(trimmed) == 0 {
		return false
	}
	if trimmed[0] == '{' {
		// Any structured source object (e.g. {"subagent": "review"} or {"subagent": {"thread_spawn": ...}})
		return true
	}
	var src string
	if json.Unmarshal(trimmed, &src) == nil {
		if strings.EqualFold(strings.TrimSpace(src), "exec") {
			return true
		}
	}
	return false
}

var injectedCodexUserXMLTags = []string{
	"skill",
	"skills_instructions",
	"environment_context",
	"user_action",
	"instructions",
	"user_instructions",
	"developer_instructions",
	"permissions instructions",
	"collaboration_mode",
	"turn_aborted",
	"subagent_notification",
	"system-reminder",
	"multi_agent_role",
	"multi_agent_mode",
	"tools",
	"ide_context",
	"active_file",
	"apps_instructions",
	"mcp_instructions",
}

func isInjectedCodexUserBlock(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "# agents.md instructions") {
		return true
	}
	if !strings.HasPrefix(lower, "<") {
		return false
	}
	rest := lower[1:]
	for _, tag := range injectedCodexUserXMLTags {
		if !strings.HasPrefix(rest, tag) {
			continue
		}
		after := rest[len(tag):]
		if len(after) == 0 {
			continue
		}
		switch after[0] {
		case '>', ' ', '\t', '\n', '\r', '/':
			return true
		}
	}
	return false
}

func parseISOOrNow(raw string, fallback int64) int64 {
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t.Unix()
	}
	if fallback > 0 {
		return fallback
	}
	return time.Now().Unix()
}
