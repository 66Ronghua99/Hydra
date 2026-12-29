package kimi

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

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

func isKimiAskUserQuestionTool(name string) bool {
	trimmed := strings.TrimSpace(name)
	return strings.EqualFold(trimmed, "AskUserQuestion") || strings.EqualFold(trimmed, "ask_user_question")
}

func recordKimiToolCallIfAsk(raw json.RawMessage, state *kimiParseState) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return
	}
	var tc struct {
		ID              string `json:"id"`
		ToolCallID      string `json:"toolCallId"`
		ToolCallIDSnake string `json:"tool_call_id"`
		Name            string `json:"name"`
		ToolName        string `json:"toolName"`
		ToolNameSnake   string `json:"tool_name"`
		Function        *struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if json.Unmarshal(raw, &tc) != nil {
		return
	}
	fnName := ""
	if tc.Function != nil {
		fnName = tc.Function.Name
	}
	name := firstNonEmptyString(tc.Name, tc.ToolName, tc.ToolNameSnake, fnName)
	id := firstNonEmptyString(tc.ToolCallID, tc.ToolCallIDSnake, tc.ID)
	if isKimiAskUserQuestionTool(name) && id != "" {
		state.recordAskToolCall(id)
	}
}

var kimiAskErrorOrCancelPrefixes = []string{
	"user cancelled",
	"user canceled",
	"user aborted",
	"user declined",
	"user dismissed",
	"user rejected",
	"question cancelled",
	"question canceled",
	"cancelled by user",
	"canceled by user",
	"error:",
	"tool error:",
}

func extractKimiAskAnswer(raws ...json.RawMessage) string {
	for _, raw := range raws {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			continue
		}
		if answer, handled := parseKimiAskRaw(trimmed); handled {
			return answer
		}
	}
	return ""
}

func parseKimiAskRaw(trimmed []byte) (string, bool) {
	// 1. JSON string: may contain structured JSON or plain text.
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		s = strings.TrimSpace(s)
		if s == "" {
			return "", false
		}
		if strings.HasPrefix(s, "{") || strings.HasPrefix(s, "[") {
			if inner, ok := parseKimiAskJSONContainer([]byte(s)); ok {
				return inner, true
			}
		}
		return cleanKimiAskText(s), true
	}
	// 2. JSON object / array directly.
	if ans, ok := parseKimiAskJSONContainer(trimmed); ok {
		return ans, true
	}
	return "", false
}

func parseKimiAskJSONContainer(trimmed []byte) (string, bool) {
	// Content block array: [{"type":"text","text":"..."}]
	if len(trimmed) > 0 && trimmed[0] == '[' {
		text := extractKimiText(trimmed)
		if text == "" {
			return "", false
		}
		if strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
			if inner, ok := parseKimiAskJSONContainer([]byte(text)); ok {
				return inner, true
			}
		}
		return cleanKimiAskText(text), true
	}
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return "", false
	}
	var obj struct {
		IsError      bool            `json:"isError"`
		IsErrorSnake bool            `json:"is_error"`
		Cancelled    bool            `json:"cancelled"`
		Canceled     bool            `json:"canceled"`
		Aborted      bool            `json:"aborted"`
		Status       string          `json:"status"`
		Error        json.RawMessage `json:"error"`
		Answers      json.RawMessage `json:"answers"`
		Output       json.RawMessage `json:"output"`
		Content      json.RawMessage `json:"content"`
		Message      json.RawMessage `json:"message"`
	}
	if json.Unmarshal(trimmed, &obj) != nil {
		return "", false
	}
	if obj.IsError || obj.IsErrorSnake || obj.Cancelled || obj.Canceled || obj.Aborted || hasNonEmptyJSONError(obj.Error) {
		return "", true
	}
	switch strings.ToLower(strings.TrimSpace(obj.Status)) {
	case "error", "failed", "cancelled", "canceled", "aborted", "rejected":
		return "", true
	}
	if len(bytes.TrimSpace(obj.Answers)) > 0 && !bytes.Equal(bytes.TrimSpace(obj.Answers), []byte("null")) {
		return formatKimiAnswersJSON(obj.Answers), true
	}
	for _, field := range []json.RawMessage{obj.Output, obj.Content, obj.Message} {
		ft := bytes.TrimSpace(field)
		if len(ft) == 0 || bytes.Equal(ft, []byte("null")) {
			continue
		}
		if ans, ok := parseKimiAskRaw(ft); ok {
			return ans, true
		}
	}
	return "", false
}

func formatKimiAnswersJSON(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	// Map of question/id -> string, []string, or {"answers": []string}
	var objMap map[string]json.RawMessage
	if json.Unmarshal(trimmed, &objMap) == nil {
		if len(objMap) == 0 {
			return ""
		}
		keys := make([]string, 0, len(objMap))
		for k := range objMap {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		type kv struct{ k, v string }
		var entries []kv
		for _, k := range keys {
			v := extractAnswerEntryValue(objMap[k])
			if v != "" {
				entries = append(entries, kv{k: strings.TrimSpace(k), v: v})
			}
		}
		if len(entries) == 0 {
			return ""
		}
		if len(entries) == 1 {
			return entries[0].v
		}
		lines := make([]string, 0, len(entries))
		for _, e := range entries {
			if e.k != "" {
				lines = append(lines, e.k+": "+e.v)
			} else {
				lines = append(lines, e.v)
			}
		}
		return strings.Join(lines, "\n")
	}
	// Array of objects: [{"question":"...","answer":"..."}] or []string
	var strList []string
	if json.Unmarshal(trimmed, &strList) == nil {
		var clean []string
		for _, s := range strList {
			if t := strings.TrimSpace(s); t != "" {
				clean = append(clean, t)
			}
		}
		return strings.Join(clean, ", ")
	}
	var items []struct {
		Header   string   `json:"header"`
		Question string   `json:"question"`
		Answer   string   `json:"answer"`
		Answers  []string `json:"answers"`
	}
	if json.Unmarshal(trimmed, &items) == nil && len(items) > 0 {
		var lines []string
		for _, it := range items {
			val := strings.TrimSpace(it.Answer)
			if val == "" && len(it.Answers) > 0 {
				var vals []string
				for _, a := range it.Answers {
					if t := strings.TrimSpace(a); t != "" {
						vals = append(vals, t)
					}
				}
				val = strings.Join(vals, ", ")
			}
			if val == "" {
				continue
			}
			if len(items) == 1 {
				return val
			}
			label := firstNonEmptyString(it.Header, it.Question)
			if label != "" {
				lines = append(lines, label+": "+val)
			} else {
				lines = append(lines, val)
			}
		}
		return strings.Join(lines, "\n")
	}
	return ""
}

func extractAnswerEntryValue(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s)
	}
	var list []string
	if json.Unmarshal(trimmed, &list) == nil {
		var clean []string
		for _, item := range list {
			if t := strings.TrimSpace(item); t != "" {
				clean = append(clean, t)
			}
		}
		return strings.Join(clean, ", ")
	}
	var nested struct {
		Answers []string `json:"answers"`
		Answer  string   `json:"answer"`
	}
	if json.Unmarshal(trimmed, &nested) == nil {
		if len(nested.Answers) > 0 {
			var clean []string
			for _, item := range nested.Answers {
				if t := strings.TrimSpace(item); t != "" {
					clean = append(clean, t)
				}
			}
			return strings.Join(clean, ", ")
		}
		return strings.TrimSpace(nested.Answer)
	}
	return ""
}

func cleanKimiAskText(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{
		"user has answered your questions:",
		"user selected:",
		"user provided custom input:",
		"user answered:",
		"user answers:",
	} {
		if strings.HasPrefix(lower, prefix) {
			rest := strings.TrimSpace(trimmed[len(prefix):])
			const trailingNote = ". You can now continue with the user's answers in mind."
			if strings.HasSuffix(rest, trailingNote) {
				rest = strings.TrimSpace(strings.TrimSuffix(rest, trailingNote))
			}
			return rest
		}
	}
	if lower == "cancelled" || lower == "canceled" || lower == "aborted" {
		return ""
	}
	for _, prefix := range kimiAskErrorOrCancelPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return ""
		}
	}
	return trimmed
}
