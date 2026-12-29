package kimi

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type kimiParseState struct {
	lastTurnPrompt        string
	lastLoopStepUUID      string
	hasOpenTurn           bool
	hasUnrecoveredErr     bool
	lastErr               string
	lastErrAt             int64
	askToolCallIDs        map[string]struct{}
	emittedAskToolCallIDs map[string]struct{}
}

func (s *kimiParseState) recordAskToolCall(id string) {
	id = strings.TrimSpace(id)
	if id == "" {
		return
	}
	if s.askToolCallIDs == nil {
		s.askToolCallIDs = make(map[string]struct{})
	}
	s.askToolCallIDs[id] = struct{}{}
}

func (s *kimiParseState) isAskToolCall(id string) bool {
	id = strings.TrimSpace(id)
	if id == "" || s.askToolCallIDs == nil {
		return false
	}
	_, ok := s.askToolCallIDs[id]
	return ok
}

func (s *kimiParseState) hasEmittedAskToolCall(id string) bool {
	id = strings.TrimSpace(id)
	if id == "" || s.emittedAskToolCallIDs == nil {
		return false
	}
	_, ok := s.emittedAskToolCallIDs[id]
	return ok
}

func (s *kimiParseState) markAskToolCallEmitted(id string) {
	id = strings.TrimSpace(id)
	if id == "" {
		return
	}
	if s.emittedAskToolCallIDs == nil {
		s.emittedAskToolCallIDs = make(map[string]struct{})
	}
	s.emittedAskToolCallIDs[id] = struct{}{}
}

func parseKimiLine(line string, rec *adapters.SessionRecord, seq *int64, state *kimiParseState) {
	var row struct {
		Type    string          `json:"type"`
		Time    json.RawMessage `json:"time"`
		Input   json.RawMessage `json:"input"`
		Message json.RawMessage `json:"message"`
		Event   json.RawMessage `json:"event"`
		Error   json.RawMessage `json:"error"`
		Reason  string          `json:"reason"`
	}
	if json.Unmarshal([]byte(line), &row) != nil {
		return
	}
	ts := parseKimiTimestamp(row.Time, rec.UpdatedAt)

	switch row.Type {
	case "turn.prompt":
		text := extractKimiUserText(row.Input)
		if text == "" {
			return
		}
		state.lastLoopStepUUID = ""
		state.lastTurnPrompt = text
		state.hasOpenTurn = true
		state.hasUnrecoveredErr = false
		state.lastErr = ""
		state.lastErrAt = 0
		appendKimiMessage(rec, seq, "user", text, ts)

	case "turn.end", "turn.complete", "turn.aborted":
		state.hasOpenTurn = false

	case "turn.error":
		state.hasOpenTurn = false
		state.hasUnrecoveredErr = true
		state.lastErr = protocol.ExtractSanitizedError(row.Error, extractKimiErrorString(row.Message), row.Reason, "Agent turn failed")
		state.lastErrAt = ts

	case "context.append_message":
		handleKimiAppendMessage(row.Message, rec, seq, state, ts)

	case "context.append_loop_event":
		handleKimiLoopEvent(row.Event, rec, seq, state, ts)
	}
}

func handleKimiAppendMessage(raw json.RawMessage, rec *adapters.SessionRecord, seq *int64, state *kimiParseState, ts int64) {
	var msg struct {
		Role            string            `json:"role"`
		Origin          json.RawMessage   `json:"origin"`
		ToolCallID      string            `json:"toolCallId"`
		ToolCallIDSnake string            `json:"tool_call_id"`
		ToolName        string            `json:"toolName"`
		ToolNameSnake   string            `json:"tool_name"`
		Name            string            `json:"name"`
		IsError         bool              `json:"isError"`
		IsErrorSnake    bool              `json:"is_error"`
		Error           json.RawMessage   `json:"error"`
		Content         json.RawMessage   `json:"content"`
		ToolCalls       []json.RawMessage `json:"toolCalls"`
		ToolCallsSnake  []json.RawMessage `json:"tool_calls"`
	}
	if json.Unmarshal(raw, &msg) != nil {
		return
	}
	if msg.Role == "tool" {
		state.hasOpenTurn = true
		tcID := firstNonEmptyString(msg.ToolCallID, msg.ToolCallIDSnake)
		toolName := firstNonEmptyString(msg.ToolName, msg.ToolNameSnake, msg.Name)
		isAsk := (tcID != "" && state.isAskToolCall(tcID)) || isKimiAskUserQuestionTool(toolName)
		if isAsk && !state.hasEmittedAskToolCall(tcID) && !msg.IsError && !msg.IsErrorSnake && !hasNonEmptyJSONError(msg.Error) {
			if answer := extractKimiAskAnswer(msg.Content); answer != "" {
				state.lastTurnPrompt = ""
				state.lastLoopStepUUID = ""
				state.hasUnrecoveredErr = false
				state.lastErr = ""
				state.lastErrAt = 0
				appendKimiUserReply(rec, seq, answer, ts)
				state.markAskToolCallEmitted(tcID)
			}
		}
		return // strips all other tool, system, etc.
	}
	if msg.Role != "user" && msg.Role != "assistant" {
		return // strips system, etc.
	}
	if msg.Role == "user" {
		if isFilteredKimiOrigin(msg.Origin) {
			return
		}
		text := extractKimiUserText(msg.Content)
		if text == "" {
			return
		}
		state.hasOpenTurn = true
		state.hasUnrecoveredErr = false
		state.lastErr = ""
		state.lastErrAt = 0
		if state.lastTurnPrompt != "" && text == state.lastTurnPrompt {
			state.lastTurnPrompt = ""
			return // avoid duplicating prompt already emitted by turn.prompt
		}
		state.lastTurnPrompt = ""
		state.lastLoopStepUUID = ""
		appendKimiMessage(rec, seq, "user", text, ts)
		return
	}
	allToolCalls := msg.ToolCalls
	if len(msg.ToolCallsSnake) > 0 {
		allToolCalls = append(allToolCalls, msg.ToolCallsSnake...)
	}
	for _, rawTC := range allToolCalls {
		recordKimiToolCallIfAsk(rawTC, state)
	}
	text := extractKimiText(msg.Content)
	if len(allToolCalls) > 0 || text == "" {
		state.hasOpenTurn = true
	} else {
		state.hasOpenTurn = false
	}
	if text == "" {
		return
	}
	state.hasUnrecoveredErr = false
	state.lastErr = ""
	state.lastErrAt = 0
	state.lastLoopStepUUID = ""
	appendKimiMessage(rec, seq, "assistant", text, ts)
}

func handleKimiLoopEvent(raw json.RawMessage, rec *adapters.SessionRecord, seq *int64, state *kimiParseState, ts int64) {
	var ev struct {
		Type            string          `json:"type"`
		StepUUID        string          `json:"stepUuid"`
		ID              string          `json:"id"`
		ToolCallID      string          `json:"toolCallId"`
		ToolCallIDSnake string          `json:"tool_call_id"`
		Name            string          `json:"name"`
		ToolName        string          `json:"toolName"`
		ToolNameSnake   string          `json:"tool_name"`
		ToolCall        json.RawMessage `json:"toolCall"`
		ToolCallSnake   json.RawMessage `json:"tool_call"`
		IsError         bool            `json:"isError"`
		IsErrorSnake    bool            `json:"is_error"`
		Error           json.RawMessage `json:"error"`
		Message         string          `json:"message"`
		Reason          string          `json:"reason"`
		Result          json.RawMessage `json:"result"`
		ReturnValue     json.RawMessage `json:"returnValue"`
		ReturnValSnake  json.RawMessage `json:"return_value"`
		Output          json.RawMessage `json:"output"`
		Content         json.RawMessage `json:"content"`
		Part            struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"part"`
	}
	if json.Unmarshal(raw, &ev) != nil {
		return
	}
	switch ev.Type {
	case "turn.end", "turn.complete", "turn.aborted":
		state.hasOpenTurn = false
		return
	case "turn.error":
		state.hasOpenTurn = false
		state.hasUnrecoveredErr = true
		state.lastErr = protocol.ExtractSanitizedError(ev.Error, ev.Message, ev.Reason, "Agent turn failed")
		state.lastErrAt = ts
		return
	case "step.start":
		state.hasOpenTurn = true
		return
	case "tool.call":
		state.hasOpenTurn = true
		tcID := firstNonEmptyString(ev.ToolCallID, ev.ToolCallIDSnake, ev.ID)
		toolName := firstNonEmptyString(ev.Name, ev.ToolName, ev.ToolNameSnake)
		if isKimiAskUserQuestionTool(toolName) && tcID != "" {
			state.recordAskToolCall(tcID)
		}
		recordKimiToolCallIfAsk(ev.ToolCall, state)
		recordKimiToolCallIfAsk(ev.ToolCallSnake, state)
		return
	case "tool.result":
		state.hasOpenTurn = true
		tcID := firstNonEmptyString(ev.ToolCallID, ev.ToolCallIDSnake)
		toolName := firstNonEmptyString(ev.ToolName, ev.ToolNameSnake, ev.Name)
		isAsk := (tcID != "" && state.isAskToolCall(tcID)) || isKimiAskUserQuestionTool(toolName)
		if isAsk && !state.hasEmittedAskToolCall(tcID) && !ev.IsError && !ev.IsErrorSnake && !hasNonEmptyJSONError(ev.Error) {
			if answer := extractKimiAskAnswer(ev.ReturnValue, ev.ReturnValSnake, ev.Result, ev.Output, ev.Content); answer != "" {
				state.lastTurnPrompt = ""
				state.lastLoopStepUUID = ""
				state.hasUnrecoveredErr = false
				state.lastErr = ""
				state.lastErrAt = 0
				appendKimiUserReply(rec, seq, answer, ts)
				state.markAskToolCallEmitted(tcID)
			}
		}
		return
	case "content.part":
		if ev.Part.Type != "text" {
			return // strips think / thinking blocks
		}
		text := strings.TrimSpace(ev.Part.Text)
		if text == "" {
			return
		}
		state.lastTurnPrompt = ""
		state.hasUnrecoveredErr = false
		state.lastErr = ""
		state.lastErrAt = 0
		if ev.StepUUID != "" && ev.StepUUID == state.lastLoopStepUUID && len(rec.Messages) > 0 && rec.Messages[len(rec.Messages)-1].Role == "assistant" {
			last := &rec.Messages[len(rec.Messages)-1]
			last.Markdown = strings.TrimSpace(last.Markdown + "\n\n" + text)
			last.Timestamp = ts
			rec.LatestAssistantMarkdown = last.Markdown
			return
		}
		state.lastLoopStepUUID = ev.StepUUID
		appendKimiMessage(rec, seq, "assistant", text, ts)
	}
}

func extractKimiErrorString(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return ""
}

func appendKimiMessage(rec *adapters.SessionRecord, seq *int64, role, text string, ts int64) {
	*seq++
	rec.Messages = append(rec.Messages, protocol.ContentMessage{
		Seq:       *seq,
		Role:      role,
		Markdown:  text,
		Timestamp: ts,
		Origin:    "local",
	})
	if role == "user" {
		rec.UserMessageCount++
		rec.LatestUserSeq = *seq
		if rec.Title == "" {
			rec.Title = adapters.TruncatePreview(text, 60)
		}
	} else {
		rec.LatestAssistantSeq = *seq
		rec.LatestAssistantMarkdown = text
	}
}

func appendKimiUserReply(rec *adapters.SessionRecord, seq *int64, text string, ts int64) {
	*seq++
	rec.Messages = append(rec.Messages, protocol.ContentMessage{
		Seq:       *seq,
		Role:      "user",
		Markdown:  text,
		Timestamp: ts,
		Origin:    "local",
	})
	rec.UserMessageCount++
	rec.LatestUserSeq = *seq
}

func firstNonEmptyString(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

var injectedKimiUserPrefixes = []string{
	"<system-reminder>",
	"<kimi-skill-loaded",
	"<skill-loaded",
	"<bash-input>",
	"<bash-stdout>",
	"<bash-stderr>",
	"User activated the skill ",
	"Skill tool loaded instructions for this request.",
}

func isFilteredKimiOrigin(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var origin struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(trimmed, &origin) != nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(origin.Kind)) {
	case "skill_activation", "injection", "task":
		return true
	default:
		return false
	}
}

func isInjectedKimiUserBlock(text string) bool {
	trimmed := strings.TrimSpace(text)
	for _, prefix := range injectedKimiUserPrefixes {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

func extractKimiUserText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		s = strings.TrimSpace(s)
		if s == "" || isInjectedKimiUserBlock(s) {
			return ""
		}
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	imageCount := 0
	for _, b := range blocks {
		switch b.Type {
		case "text":
			t := strings.TrimSpace(b.Text)
			if t != "" && !isInjectedKimiUserBlock(t) {
				parts = append(parts, t)
			}
		case "image", "image_url", "input_image":
			imageCount++
		}
	}
	return adapters.AppendImageMarker(strings.Join(parts, "\n\n"), imageCount)
}

func parseKimiTimestamp(raw json.RawMessage, fallback int64) int64 {
	if len(raw) == 0 {
		return fallback
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil {
		ts := int64(n)
		for ts > 1_000_000_000_000 {
			ts /= 1000
		}
		if ts > 0 {
			return ts
		}
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(s)); err == nil {
			return t.Unix()
		}
	}
	return fallback
}

func extractKimiText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" {
			if t := strings.TrimSpace(b.Text); t != "" {
				parts = append(parts, t)
			}
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}
