package omp

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type ompParseState struct {
	hasOpenTurn       bool
	hasUnrecoveredErr bool
	lastErr           string
	lastErrAt         int64
}

func parseOMPLine(line string, rec *adapters.SessionRecord, seq *int64, state *ompParseState) {
	var row struct {
		Type         string          `json:"type"`
		ID           string          `json:"id"`
		CWD          string          `json:"cwd"`
		Title        string          `json:"title"`
		Timestamp    json.RawMessage `json:"timestamp"`
		Message      json.RawMessage `json:"message"`
		Error        json.RawMessage `json:"error"`
		ErrorMessage string          `json:"errorMessage"`
	}
	if json.Unmarshal([]byte(line), &row) != nil {
		return
	}
	ts := parseTimestamp(row.Timestamp, rec.UpdatedAt)

	switch row.Type {
	case "session":
		if row.ID != "" {
			rec.SessionID = row.ID
		}
		if row.CWD != "" {
			rec.ProjectPath = row.CWD
		}
	case "title":
		if row.Title != "" {
			rec.Title = row.Title
		}
	case "error":
		state.hasOpenTurn = false
		state.hasUnrecoveredErr = true
		var msgStr string
		_ = json.Unmarshal(row.Message, &msgStr)
		state.lastErr = protocol.ExtractSanitizedError(row.Error, row.ErrorMessage, msgStr, "Agent turn failed")
		state.lastErrAt = ts
	case "message":
		var msg struct {
			Role          string          `json:"role"`
			ToolName      string          `json:"toolName"`
			ToolNameSnake string          `json:"tool_name"`
			IsError       bool            `json:"isError"`
			IsErrorSnake  bool            `json:"is_error"`
			StopReason    string          `json:"stopReason"`
			ErrorMessage  string          `json:"errorMessage"`
			Error         json.RawMessage `json:"error"`
			Content       json.RawMessage `json:"content"`
			Details       json.RawMessage `json:"details"`
		}
		if json.Unmarshal(row.Message, &msg) != nil {
			return
		}
		if msg.Role == "toolResult" || msg.Role == "bashExecution" {
			state.hasOpenTurn = true
			toolName := strings.TrimSpace(msg.ToolName)
			if toolName == "" {
				toolName = strings.TrimSpace(msg.ToolNameSnake)
			}
			isErr := msg.IsError || msg.IsErrorSnake || hasNonEmptyJSONError(msg.Error)
			if msg.Role == "toolResult" && strings.EqualFold(toolName, "ask") && !isErr {
				if answer := extractOMPAskReply(msg.Content, msg.Details); answer != "" {
					state.hasUnrecoveredErr = false
					state.lastErr = ""
					state.lastErrAt = 0
					*seq++
					rec.Messages = append(rec.Messages, protocol.ContentMessage{
						Seq:       *seq,
						Role:      "user",
						Markdown:  answer,
						Timestamp: ts,
						Origin:    "local",
					})
					rec.UserMessageCount++
					rec.LatestUserSeq = *seq
				}
			}
			return // strips all other toolResult, bashExecution, system, etc.
		}
		if msg.Role != "user" && msg.Role != "assistant" {
			return // strips system, etc.
		}
		text, hasToolCall := inspectOMPContent(msg.Content, msg.Role == "user")
		stopReason := ""
		if msg.Role == "assistant" {
			stopReason = strings.ToLower(strings.TrimSpace(msg.StopReason))
			switch stopReason {
			case "tooluse", "tool_use":
				state.hasOpenTurn = true
			case "error":
				state.hasOpenTurn = false
				state.hasUnrecoveredErr = true
				state.lastErr = protocol.ExtractSanitizedError(msg.Error, msg.ErrorMessage, "Agent turn failed")
				state.lastErrAt = ts
			case "stop", "end_turn", "aborted", "length":
				state.hasOpenTurn = false
			default:
				state.hasOpenTurn = hasToolCall || text == ""
			}
		} else if text != "" {
			state.hasOpenTurn = true
		}
		if text == "" {
			return
		}
		if msg.Role == "user" || stopReason != "error" {
			state.hasUnrecoveredErr = false
			state.lastErr = ""
			state.lastErrAt = 0
		}
		*seq++
		rec.Messages = append(rec.Messages, protocol.ContentMessage{
			Seq:       *seq,
			Role:      msg.Role,
			Markdown:  text,
			Timestamp: ts,
			Origin:    "local",
		})
		if msg.Role == "user" {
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
}

func parseTimestamp(raw json.RawMessage, fallback int64) int64 {
	if len(raw) == 0 {
		return fallback
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(s)); err == nil {
			return t.Unix()
		}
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
	return fallback
}

func isInjectedOMPUserBlock(text string) bool {
	trimmed := strings.TrimSpace(text)
	for _, prefix := range []string{"<system-reminder>", "<environment_context>"} {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

func inspectOMPContent(raw json.RawMessage, filterUserInjections bool) (string, bool) {
	var str string
	if json.Unmarshal(raw, &str) == nil {
		str = strings.TrimSpace(str)
		if filterUserInjections && isInjectedOMPUserBlock(str) {
			return "", false
		}
		return str, false
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return "", false
	}
	var parts []string
	hasToolCall := false
	imageCount := 0
	for _, b := range blocks {
		switch b.Type {
		case "text":
			t := strings.TrimSpace(b.Text)
			if t != "" && (!filterUserInjections || !isInjectedOMPUserBlock(t)) {
				parts = append(parts, t)
			}
		case "image", "input_image":
			if filterUserInjections {
				imageCount++
			}
		case "toolCall", "tool_use":
			hasToolCall = true
		}
	}
	joined := strings.TrimSpace(strings.Join(parts, "\n\n"))
	if filterUserInjections {
		joined = adapters.AppendImageMarker(joined, imageCount)
	}
	return joined, hasToolCall
}

func hasNonEmptyJSONError(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s) != ""
	}
	return true
}
