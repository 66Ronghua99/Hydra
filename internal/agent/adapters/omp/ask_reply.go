package omp

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

var ompAskCancelPrefixes = []string{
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
	"no answer provided",
}

func extractOMPAskReply(rawContent, rawDetails json.RawMessage) string {
	var detailsObj struct {
		Cancelled       bool            `json:"cancelled"`
		Canceled        bool            `json:"canceled"`
		Aborted         bool            `json:"aborted"`
		IsError         bool            `json:"isError"`
		IsErrorSnake    bool            `json:"is_error"`
		Status          string          `json:"status"`
		Error           json.RawMessage `json:"error"`
		Answer          string          `json:"answer"`
		SelectedOption  string          `json:"selectedOption"`
		SelectedOptions []string        `json:"selectedOptions"`
		CustomInput     string          `json:"customInput"`
		Answers         json.RawMessage `json:"answers"`
		Results         []struct {
			Header          string   `json:"header"`
			Question        string   `json:"question"`
			Answer          string   `json:"answer"`
			SelectedOption  string   `json:"selectedOption"`
			SelectedOptions []string `json:"selectedOptions"`
			CustomInput     string   `json:"customInput"`
			Answers         []string `json:"answers"`
		} `json:"results"`
	}
	hasDetails := len(bytes.TrimSpace(rawDetails)) > 0 && json.Unmarshal(rawDetails, &detailsObj) == nil
	if hasDetails {
		if detailsObj.Cancelled || detailsObj.Canceled || detailsObj.Aborted ||
			detailsObj.IsError || detailsObj.IsErrorSnake || hasNonEmptyJSONError(detailsObj.Error) {
			return ""
		}
		switch strings.ToLower(strings.TrimSpace(detailsObj.Status)) {
		case "cancelled", "canceled", "aborted", "error", "failed", "rejected":
			return ""
		}
	}

	rawText, _ := inspectOMPContent(rawContent, false)
	if cleaned, ok := cleanOMPAskText(rawText); ok {
		return cleaned
	}
	if strings.TrimSpace(rawText) != "" {
		// Content explicitly indicated cancellation/error; do not fall back to details.
		return ""
	}
	if !hasDetails {
		return ""
	}

	if len(detailsObj.Results) > 0 {
		var lines []string
		for _, r := range detailsObj.Results {
			val := formatOMPAskValues(r.SelectedOptions, r.SelectedOption, r.Answers, r.Answer, r.CustomInput)
			if val == "" {
				continue
			}
			if len(detailsObj.Results) == 1 {
				return val
			}
			label := strings.TrimSpace(r.Header)
			if label == "" {
				label = strings.TrimSpace(r.Question)
			}
			if label != "" {
				lines = append(lines, label+": "+val)
			} else {
				lines = append(lines, val)
			}
		}
		return strings.TrimSpace(strings.Join(lines, "\n"))
	}

	if val := formatOMPAskValues(detailsObj.SelectedOptions, detailsObj.SelectedOption, nil, detailsObj.Answer, detailsObj.CustomInput); val != "" {
		return val
	}
	return formatOMPAskAnswersRaw(detailsObj.Answers)
}

func cleanOMPAskText(raw string) (string, bool) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return "", false
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{
		"user selected:",
		"user provided custom input:",
		"user answered:",
		"user answers:",
	} {
		if strings.HasPrefix(lower, prefix) {
			rest := strings.TrimSpace(trimmed[len(prefix):])
			if rest == "" {
				return "", false
			}
			return rest, true
		}
	}
	if lower == "cancelled" || lower == "canceled" || lower == "aborted" {
		return "", false
	}
	for _, prefix := range ompAskCancelPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return "", false
		}
	}
	return trimmed, true
}

func formatOMPAskValues(selectedOpts []string, selectedOpt string, answers []string, answer, customInput string) string {
	var parts []string
	seen := make(map[string]struct{})
	add := func(s string) {
		t := strings.TrimSpace(s)
		if t == "" {
			return
		}
		if _, dup := seen[t]; dup {
			return
		}
		seen[t] = struct{}{}
		parts = append(parts, t)
	}
	for _, s := range selectedOpts {
		add(s)
	}
	add(selectedOpt)
	for _, s := range answers {
		add(s)
	}
	add(answer)
	add(customInput)
	return strings.Join(parts, ", ")
}

func formatOMPAskAnswersRaw(raw json.RawMessage) string {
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
		return formatOMPAskValues(nil, "", list, "", "")
	}
	var strMap map[string]string
	if json.Unmarshal(trimmed, &strMap) == nil && len(strMap) > 0 {
		keys := make([]string, 0, len(strMap))
		for k := range strMap {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		var lines []string
		for _, k := range keys {
			v := strings.TrimSpace(strMap[k])
			if v == "" {
				continue
			}
			if len(keys) == 1 {
				return v
			}
			lines = append(lines, strings.TrimSpace(k)+": "+v)
		}
		return strings.Join(lines, "\n")
	}
	return ""
}
