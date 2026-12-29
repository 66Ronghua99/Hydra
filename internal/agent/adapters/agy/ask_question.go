package agy

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

type agyToolCall struct {
	Name string          `json:"name"`
	Args json.RawMessage `json:"args"`
}

type agyAskOption struct {
	Label       string
	Description string
}

type agyAskQuestion struct {
	Question      string
	Options       []agyAskOption
	IsMultiSelect bool
}

func isAskQuestionTool(name string) bool {
	return strings.EqualFold(strings.TrimSpace(name), "ask_question")
}

func hasAskQuestionToolCall(toolCalls []agyToolCall) bool {
	for _, tc := range toolCalls {
		if isAskQuestionTool(tc.Name) {
			return true
		}
	}
	return false
}

func hasTruncatedToolCallsField(truncatedFields []string) bool {
	for _, f := range truncatedFields {
		if f == "tool_calls" || strings.HasPrefix(f, "tool_calls.") || strings.HasPrefix(f, "tool_calls[") {
			return true
		}
	}
	return false
}

func extractAskQuestions(toolCalls []agyToolCall) ([]agyAskQuestion, bool) {
	var out []agyAskQuestion
	needsHydration := false
	for _, tc := range toolCalls {
		if !isAskQuestionTool(tc.Name) {
			continue
		}
		qs, needHyd := parseAskQuestionArgs(tc.Args)
		if needHyd {
			needsHydration = true
		}
		out = append(out, qs...)
	}
	return out, needsHydration
}

func parseAskQuestionArgs(raw json.RawMessage) ([]agyAskQuestion, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, false
	}
	needsHydration := hasAgyTruncationMarker(string(trimmed))

	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) != nil {
			return nil, true
		}
		if hasAgyTruncationMarker(s) {
			needsHydration = true
		}
		sTrimmed := strings.TrimSpace(s)
		if sTrimmed == "" {
			return nil, needsHydration
		}
		trimmed = []byte(sTrimmed)
		if trimmed[0] != '{' {
			return nil, true
		}
	}

	var args struct {
		Questions     json.RawMessage `json:"questions"`
		Question      string          `json:"question"`
		Prompt        string          `json:"prompt"`
		Options       json.RawMessage `json:"options"`
		IsMultiSelect json.RawMessage `json:"is_multi_select"`
		MultiSelect   json.RawMessage `json:"multi_select"`
	}
	if json.Unmarshal(trimmed, &args) != nil {
		return nil, true
	}

	qRaw := bytes.TrimSpace(args.Questions)
	if len(qRaw) > 0 && !bytes.Equal(qRaw, []byte("null")) {
		qs, qNeedsHyd := parseAskQuestionList(qRaw)
		if qNeedsHyd {
			needsHydration = true
		}
		return qs, needsHydration
	}

	qText := strings.TrimSpace(args.Question)
	if qText == "" {
		qText = strings.TrimSpace(args.Prompt)
	}
	if qText == "" {
		return nil, needsHydration
	}
	if hasAgyTruncationMarker(qText) {
		needsHydration = true
	}
	opts, optTrunc := parseAskQuestionOptions(args.Options)
	if optTrunc {
		needsHydration = true
	}
	return []agyAskQuestion{{
		Question:      qText,
		Options:       opts,
		IsMultiSelect: parseJSONBool(args.IsMultiSelect) || parseJSONBool(args.MultiSelect),
	}}, needsHydration
}

func parseAskQuestionList(raw json.RawMessage) ([]agyAskQuestion, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, false
	}
	needsHydration := hasAgyTruncationMarker(string(trimmed))

	// Compact transcript.jsonl stores args.questions as a JSON-encoded string.
	if trimmed[0] == '"' {
		var encoded string
		if json.Unmarshal(trimmed, &encoded) != nil {
			return nil, true
		}
		if hasAgyTruncationMarker(encoded) {
			needsHydration = true
		}
		trimmed = bytes.TrimSpace([]byte(encoded))
		if len(trimmed) == 0 {
			return nil, needsHydration
		}
	}

	var rawItems []json.RawMessage
	if json.Unmarshal(trimmed, &rawItems) != nil {
		return nil, true
	}
	var out []agyAskQuestion
	for _, rawItem := range rawItems {
		var item struct {
			Question      string          `json:"question"`
			Prompt        string          `json:"prompt"`
			Options       json.RawMessage `json:"options"`
			IsMultiSelect json.RawMessage `json:"is_multi_select"`
			MultiSelect   json.RawMessage `json:"multi_select"`
		}
		if json.Unmarshal(rawItem, &item) != nil {
			continue
		}
		qText := strings.TrimSpace(item.Question)
		if qText == "" {
			qText = strings.TrimSpace(item.Prompt)
		}
		if qText == "" {
			continue
		}
		if hasAgyTruncationMarker(qText) {
			needsHydration = true
		}
		opts, optTrunc := parseAskQuestionOptions(item.Options)
		if optTrunc {
			needsHydration = true
		}
		out = append(out, agyAskQuestion{
			Question:      qText,
			Options:       opts,
			IsMultiSelect: parseJSONBool(item.IsMultiSelect) || parseJSONBool(item.MultiSelect),
		})
	}
	return out, needsHydration
}

func parseAskQuestionOptions(raw json.RawMessage) ([]agyAskOption, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, false
	}
	truncated := hasAgyTruncationMarker(string(trimmed))
	if trimmed[0] == '"' {
		var encoded string
		if json.Unmarshal(trimmed, &encoded) != nil {
			return nil, true
		}
		if hasAgyTruncationMarker(encoded) {
			truncated = true
		}
		trimmed = bytes.TrimSpace([]byte(encoded))
		if len(trimmed) == 0 {
			return nil, truncated
		}
	}
	var rawOpts []json.RawMessage
	if json.Unmarshal(trimmed, &rawOpts) != nil {
		return nil, true
	}
	var out []agyAskOption
	for _, ro := range rawOpts {
		ro = bytes.TrimSpace(ro)
		if len(ro) == 0 || bytes.Equal(ro, []byte("null")) {
			continue
		}
		var s string
		if json.Unmarshal(ro, &s) == nil {
			s = strings.TrimSpace(s)
			if s == "" {
				continue
			}
			if hasAgyTruncationMarker(s) {
				truncated = true
			}
			out = append(out, agyAskOption{Label: s})
			continue
		}
		var obj struct {
			Label       string `json:"label"`
			Title       string `json:"title"`
			Description string `json:"description"`
		}
		if json.Unmarshal(ro, &obj) != nil {
			continue
		}
		label := strings.TrimSpace(obj.Label)
		if label == "" {
			label = strings.TrimSpace(obj.Title)
		}
		if label == "" {
			continue
		}
		desc := strings.TrimSpace(obj.Description)
		if hasAgyTruncationMarker(label) || hasAgyTruncationMarker(desc) {
			truncated = true
		}
		out = append(out, agyAskOption{
			Label:       label,
			Description: desc,
		})
	}
	return out, truncated
}

func parseJSONBool(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	var b bool
	if json.Unmarshal(trimmed, &b) == nil {
		return b
	}
	return false
}

func normalizeInlineMarkdownText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.Join(strings.Fields(s), " ")
}

func formatAgyAskQuestions(questions []agyAskQuestion) string {
	if len(questions) == 0 {
		return ""
	}
	valid := make([]agyAskQuestion, 0, len(questions))
	for _, q := range questions {
		prompt := strings.ReplaceAll(q.Question, "\r\n", "\n")
		prompt = strings.ReplaceAll(prompt, "\r", "\n")
		prompt = strings.TrimSpace(prompt)
		if prompt == "" {
			continue
		}
		q.Question = prompt
		valid = append(valid, q)
	}
	if len(valid) == 0 {
		return ""
	}
	multiQuestion := len(valid) > 1
	blocks := make([]string, 0, len(valid))
	for i, q := range valid {
		var sb strings.Builder
		isSingleLine := !strings.Contains(q.Question, "\n")
		hasBold := strings.Contains(q.Question, "**")
		if multiQuestion {
			if isSingleLine && !hasBold {
				fmt.Fprintf(&sb, "**%d. %s**", i+1, q.Question)
			} else {
				fmt.Fprintf(&sb, "**%d.** %s", i+1, q.Question)
			}
		} else {
			if isSingleLine && !hasBold {
				fmt.Fprintf(&sb, "**%s**", q.Question)
			} else {
				sb.WriteString(q.Question)
			}
		}
		if q.IsMultiSelect {
			if isSingleLine {
				sb.WriteString(" *(select all that apply)*")
			} else {
				sb.WriteString("\n*(select all that apply)*")
			}
		}
		for _, opt := range q.Options {
			label := normalizeInlineMarkdownText(opt.Label)
			if label == "" {
				continue
			}
			desc := normalizeInlineMarkdownText(opt.Description)
			sb.WriteString("\n- ")
			sb.WriteString(label)
			if desc != "" {
				sb.WriteString(" — ")
				sb.WriteString(desc)
			}
		}
		blocks = append(blocks, sb.String())
	}
	return strings.Join(blocks, "\n\n")
}

func fullAskQuestionsMatchCompact(compact, full []agyAskQuestion) bool {
	if len(full) == 0 {
		return false
	}
	if len(compact) == 0 {
		return true
	}
	cq := strings.TrimSpace(compact[0].Question)
	fq := strings.TrimSpace(full[0].Question)
	if cq == "" {
		return true
	}
	if hasAgyTruncationMarker(cq) {
		return fullContentMatchesCompact(cq, fq)
	}
	return cq == fq
}

var agyAskErrorOrCancelPrefixes = []string{
	"encountered error in step execution:",
	"error in step execution:",
	"error executing tool",
	"tool execution failed",
	"step execution failed",
	"user cancelled",
	"user canceled",
	"user declined",
	"user rejected",
	"question cancelled",
	"question canceled",
	"cancelled by user",
	"canceled by user",
}

func isAgyPreambleLine(line string) bool {
	lower := strings.ToLower(strings.TrimSpace(line))
	return strings.HasPrefix(lower, "created at:") ||
		strings.HasPrefix(lower, "completed at:") ||
		strings.HasPrefix(lower, "duration:")
}

func isAnswerLabelPrefix(line string, minNum int) (rest string, ok bool) {
	if len(line) < 3 || line[0] != 'A' {
		return "", false
	}
	i := 1
	num := 0
	for i < len(line) && line[i] >= '0' && line[i] <= '9' {
		num = num*10 + int(line[i]-'0')
		i++
	}
	if i == 1 || num < minNum || i >= len(line) || line[i] != ':' {
		return "", false
	}
	return line[i+1:], true
}

func hasSubsequentAnswerLabel(body string) bool {
	lines := strings.Split(body, "\n")
	for _, line := range lines[1:] {
		if _, ok := isAnswerLabelPrefix(line, 2); ok {
			return true
		}
	}
	return false
}

func cleanAgyAskQuestionReply(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	lines := strings.Split(normalized, "\n")
	idx := 0
	for idx < len(lines) {
		trimmedLine := strings.TrimSpace(lines[idx])
		if trimmedLine == "" || isAgyPreambleLine(trimmedLine) {
			idx++
			continue
		}
		break
	}
	body := strings.TrimSpace(strings.Join(lines[idx:], "\n"))
	if body == "" {
		return ""
	}
	lower := strings.ToLower(body)
	for _, prefix := range agyAskErrorOrCancelPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return ""
		}
	}
	if rest, ok := isAnswerLabelPrefix(body, 1); ok && strings.HasPrefix(body, "A1:") {
		if !hasSubsequentAnswerLabel(body) {
			return strings.TrimSpace(rest)
		}
		// Multi-question reply: ensure at least one answer line contains actual text.
		hasContent := false
		for _, line := range strings.Split(body, "\n") {
			if after, isLabel := isAnswerLabelPrefix(line, 1); isLabel {
				if strings.TrimSpace(after) != "" {
					hasContent = true
					break
				}
			} else if strings.TrimSpace(line) != "" {
				hasContent = true
				break
			}
		}
		if !hasContent {
			return ""
		}
		return body
	}
	return body
}
