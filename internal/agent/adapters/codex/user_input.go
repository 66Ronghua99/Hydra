package codex

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

type codexQuestionMeta struct {
	order  []string
	labels map[string]string
}

func cloneCodexQuestionMap(src map[string]codexQuestionMeta) map[string]codexQuestionMeta {
	if len(src) == 0 {
		return make(map[string]codexQuestionMeta)
	}
	out := make(map[string]codexQuestionMeta, len(src))
	for k, v := range src {
		cp := codexQuestionMeta{
			order: slices.Clone(v.order),
		}
		if len(v.labels) > 0 {
			cp.labels = make(map[string]string, len(v.labels))
			for lk, lv := range v.labels {
				cp.labels[lk] = lv
			}
		}
		out[k] = cp
	}
	return out
}

func parseCodexQuestionMeta(rawArgs json.RawMessage) codexQuestionMeta {
	trimmed := bytes.TrimSpace(rawArgs)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return codexQuestionMeta{}
	}
	var str string
	if json.Unmarshal(trimmed, &str) == nil {
		trimmed = bytes.TrimSpace([]byte(str))
	}
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return codexQuestionMeta{}
	}
	var args struct {
		Questions []struct {
			ID     string `json:"id"`
			Header string `json:"header"`
		} `json:"questions"`
	}
	if json.Unmarshal(trimmed, &args) != nil || len(args.Questions) == 0 {
		return codexQuestionMeta{}
	}
	meta := codexQuestionMeta{
		order:  make([]string, 0, len(args.Questions)),
		labels: make(map[string]string, len(args.Questions)),
	}
	for _, q := range args.Questions {
		id := strings.TrimSpace(q.ID)
		if id == "" {
			continue
		}
		meta.order = append(meta.order, id)
		if h := strings.TrimSpace(q.Header); h != "" {
			meta.labels[id] = h
		}
	}
	return meta
}

func hasNonEmptyCodexJSONError(raw json.RawMessage) bool {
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

var codexUserInputCancelPrefixes = []string{
	"user cancelled",
	"user canceled",
	"user aborted",
	"user declined",
	"user rejected",
	"request_user_input cancelled",
	"request_user_input canceled",
	"request_user_input failed",
	"error:",
	"failed:",
}

func extractCodexUserInputAnswer(rawOutput json.RawMessage, meta codexQuestionMeta) string {
	trimmed := bytes.TrimSpace(rawOutput)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	// 1. JSON string (standard Codex function_call_output format)
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		s = strings.TrimSpace(s)
		if s == "" {
			return ""
		}
		if strings.HasPrefix(s, "{") {
			if ans, ok := parseCodexUserInputObject([]byte(s), meta); ok {
				return ans
			}
		}
		return cleanCodexPlainUserInputAnswer(s)
	}
	// 2. Direct JSON object
	if trimmed[0] == '{' {
		if ans, ok := parseCodexUserInputObject(trimmed, meta); ok {
			return ans
		}
		return ""
	}
	// 3. Array of text items
	if trimmed[0] == '[' {
		var items []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(trimmed, &items) == nil {
			var parts []string
			for _, it := range items {
				if t := strings.TrimSpace(it.Text); t != "" {
					parts = append(parts, t)
				}
			}
			joined := strings.TrimSpace(strings.Join(parts, "\n"))
			if joined == "" {
				return ""
			}
			if strings.HasPrefix(joined, "{") {
				if ans, ok := parseCodexUserInputObject([]byte(joined), meta); ok {
					return ans
				}
			}
			return cleanCodexPlainUserInputAnswer(joined)
		}
	}
	return ""
}

func parseCodexUserInputObject(raw []byte, meta codexQuestionMeta) (string, bool) {
	var obj struct {
		Cancelled    bool            `json:"cancelled"`
		Canceled     bool            `json:"canceled"`
		Aborted      bool            `json:"aborted"`
		IsError      bool            `json:"isError"`
		IsErrorSnake bool            `json:"is_error"`
		Status       string          `json:"status"`
		Error        json.RawMessage `json:"error"`
		Answers      json.RawMessage `json:"answers"`
	}
	if json.Unmarshal(raw, &obj) != nil {
		return "", false
	}
	if obj.Cancelled || obj.Canceled || obj.Aborted || obj.IsError || obj.IsErrorSnake || hasNonEmptyCodexJSONError(obj.Error) {
		return "", true
	}
	switch strings.ToLower(strings.TrimSpace(obj.Status)) {
	case "cancelled", "canceled", "aborted", "error", "failed", "rejected":
		return "", true
	}
	ansRaw := bytes.TrimSpace(obj.Answers)
	if len(ansRaw) == 0 || bytes.Equal(ansRaw, []byte("null")) {
		return "", false
	}
	var ansMap map[string]json.RawMessage
	if json.Unmarshal(ansRaw, &ansMap) == nil {
		if len(ansMap) == 0 {
			return "", true
		}
		seen := make(map[string]struct{}, len(ansMap))
		orderedKeys := make([]string, 0, len(ansMap))
		for _, k := range meta.order {
			if _, exists := ansMap[k]; exists {
				orderedKeys = append(orderedKeys, k)
				seen[k] = struct{}{}
			}
		}
		var extraKeys []string
		for k := range ansMap {
			if _, ok := seen[k]; !ok {
				extraKeys = append(extraKeys, k)
			}
		}
		slices.Sort(extraKeys)
		orderedKeys = append(orderedKeys, extraKeys...)

		type pair struct{ label, val string }
		var pairs []pair
		for _, k := range orderedKeys {
			val := extractCodexAnswerValue(ansMap[k])
			if val == "" {
				continue
			}
			label := strings.TrimSpace(meta.labels[k])
			if label == "" {
				label = strings.TrimSpace(k)
			}
			pairs = append(pairs, pair{label: label, val: val})
		}
		if len(pairs) == 0 {
			return "", true
		}
		if len(pairs) == 1 {
			return pairs[0].val, true
		}
		lines := make([]string, 0, len(pairs))
		for _, p := range pairs {
			if p.label != "" {
				lines = append(lines, p.label+": "+p.val)
			} else {
				lines = append(lines, p.val)
			}
		}
		return strings.Join(lines, "\n"), true
	}
	return "", false
}

func extractCodexAnswerValue(raw json.RawMessage) string {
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

func cleanCodexPlainUserInputAnswer(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if lower == "cancelled" || lower == "canceled" || lower == "aborted" {
		return ""
	}
	for _, prefix := range codexUserInputCancelPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return ""
		}
	}
	return trimmed
}
