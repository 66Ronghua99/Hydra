package runtime

import (
	"sort"
	"strings"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func classifyElicitProperty(prop acpElicitProperty) (acpElicitFieldKind, []protocol.InteractionOption) {
	switch strings.ToLower(strings.TrimSpace(prop.Type)) {
	case "array":
		if prop.Items != nil {
			if opts := extractElicitOptions(prop.Items.OneOf, prop.Items.AnyOf, prop.Items.Enum, prop.Items.EnumNames); len(opts) > 0 {
				return acpElicitFieldMultiSelect, opts
			}
		}
		return acpElicitFieldStringArray, []protocol.InteractionOption{}
	case "boolean":
		return acpElicitFieldBoolean, []protocol.InteractionOption{
			{ID: "true", Label: "Yes"},
			{ID: "false", Label: "No"},
		}
	case "integer":
		return acpElicitFieldInteger, []protocol.InteractionOption{}
	case "number":
		return acpElicitFieldNumber, []protocol.InteractionOption{}
	default:
		if opts := extractElicitOptions(prop.OneOf, prop.AnyOf, prop.Enum, prop.EnumNames); len(opts) > 0 {
			return acpElicitFieldSingleSelect, opts
		}
		return acpElicitFieldFreeText, []protocol.InteractionOption{}
	}
}

func extractElicitOptions(oneOf, anyOf []acpElicitEnumOption, enum, enumNames []string) []protocol.InteractionOption {
	titled := oneOf
	if len(titled) == 0 {
		titled = anyOf
	}
	if len(titled) > 0 {
		opts := make([]protocol.InteractionOption, 0, len(titled))
		seen := make(map[string]struct{}, len(titled))
		for _, o := range titled {
			if o.Const == "" {
				continue
			}
			if _, dup := seen[o.Const]; dup {
				continue
			}
			seen[o.Const] = struct{}{}
			label := strings.TrimSpace(o.Title)
			if label == "" {
				label = o.Const
			}
			opts = append(opts, protocol.InteractionOption{
				ID:          o.Const,
				Label:       label,
				Description: strings.TrimSpace(o.Description),
			})
		}
		return opts
	}
	if len(enum) > 0 {
		opts := make([]protocol.InteractionOption, 0, len(enum))
		seen := make(map[string]struct{}, len(enum))
		for i, val := range enum {
			if val == "" {
				continue
			}
			if _, dup := seen[val]; dup {
				continue
			}
			seen[val] = struct{}{}
			label := val
			if i < len(enumNames) {
				if name := strings.TrimSpace(enumNames[i]); name != "" {
					label = name
				}
			}
			opts = append(opts, protocol.InteractionOption{
				ID:    val,
				Label: label,
			})
		}
		return opts
	}
	return []protocol.InteractionOption{}
}

func orderedElicitationKeys(schema *acpElicitationSchema) []string {
	if schema == nil || len(schema.Properties) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(schema.Properties))
	ordered := make([]string, 0, len(schema.Properties))
	for _, k := range schema.PropertyOrdering {
		if _, exists := schema.Properties[k]; !exists {
			continue
		}
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}
		ordered = append(ordered, k)
	}
	var remaining []string
	for k := range schema.Properties {
		if _, already := seen[k]; !already {
			remaining = append(remaining, k)
		}
	}
	sort.Slice(remaining, func(i, j int) bool {
		return compareNaturalKeys(remaining[i], remaining[j]) < 0
	})
	return append(ordered, remaining...)
}

func compareNaturalKeys(a, b string) int {
	ia, ib := 0, 0
	for ia < len(a) && ib < len(b) {
		da := a[ia] >= '0' && a[ia] <= '9'
		db := b[ib] >= '0' && b[ib] <= '9'
		if da && db {
			ea := ia
			for ea < len(a) && a[ea] >= '0' && a[ea] <= '9' {
				ea++
			}
			eb := ib
			for eb < len(b) && b[eb] >= '0' && b[eb] <= '9' {
				eb++
			}
			na := strings.TrimLeft(a[ia:ea], "0")
			nb := strings.TrimLeft(b[ib:eb], "0")
			if len(na) != len(nb) {
				if len(na) < len(nb) {
					return -1
				}
				return 1
			}
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
			ia, ib = ea, eb
			continue
		}
		if a[ia] != b[ib] {
			if a[ia] < b[ib] {
				return -1
			}
			return 1
		}
		ia++
		ib++
	}
	if len(a)-ia != len(b)-ib {
		if len(a)-ia < len(b)-ib {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

func splitKeyTokens(key string) []string {
	var tokens []string
	var cur []rune
	flush := func() {
		if len(cur) > 0 {
			tokens = append(tokens, strings.ToLower(string(cur)))
			cur = cur[:0]
		}
	}
	runes := []rune(key)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if len(cur) > 0 {
			prev := cur[len(cur)-1]
			prevDigit := unicode.IsDigit(prev)
			curDigit := unicode.IsDigit(r)
			if prevDigit != curDigit {
				flush()
			} else if unicode.IsLower(prev) && unicode.IsUpper(r) {
				flush()
			} else if unicode.IsUpper(prev) && unicode.IsUpper(r) && i+1 < len(runes) && unicode.IsLower(runes[i+1]) {
				flush()
			}
		}
		cur = append(cur, r)
	}
	flush()
	return tokens
}

func isSelectKeyMarker(tok string) bool {
	switch tok {
	case "select", "selected", "selection", "choice", "choices", "option", "options", "answer", "answers":
		return true
	default:
		return false
	}
}

func extractSelectKeyBases(tokens []string) (fullBase, strippedBase string, hasMarker bool) {
	fullBase = strings.Join(tokens, "_")
	if len(tokens) == 0 {
		return "", "", false
	}
	end := len(tokens)
	for end > 0 && isSelectKeyMarker(tokens[end-1]) {
		end--
	}
	if end < len(tokens) {
		return fullBase, strings.Join(tokens[:end], "_"), true
	}
	start := 0
	for start < len(tokens) && isSelectKeyMarker(tokens[start]) {
		start++
	}
	if start > 0 {
		return fullBase, strings.Join(tokens[start:], "_"), true
	}
	return fullBase, "", false
}

func extractWriteInKeyBase(tokens []string) (base string, isStrict bool, isWeak bool) {
	n := len(tokens)
	if n == 0 {
		return "", false, false
	}
	if n >= 3 && tokens[n-3] == "write" && tokens[n-2] == "in" && (tokens[n-1] == "text" || tokens[n-1] == "answer" || tokens[n-1] == "input") {
		return strings.Join(tokens[:n-3], "_"), true, false
	}
	if n >= 2 {
		t1, t2 := tokens[n-2], tokens[n-1]
		if (t1 == "write" && t2 == "in") ||
			(t1 == "free" && (t2 == "text" || t2 == "form")) ||
			((t1 == "other" || t1 == "custom") && (t2 == "text" || t2 == "answer" || t2 == "input" || t2 == "option" || t2 == "value" || t2 == "response")) {
			return strings.Join(tokens[:n-2], "_"), true, false
		}
	}
	switch tokens[n-1] {
	case "writein", "other", "custom", "freetext", "freeform":
		return strings.Join(tokens[:n-1], "_"), true, false
	}
	if n >= 2 {
		t1, t2 := tokens[0], tokens[1]
		if (t1 == "write" && t2 == "in") ||
			(t1 == "free" && (t2 == "text" || t2 == "form")) ||
			((t1 == "other" || t1 == "custom") && (t2 == "text" || t2 == "answer" || t2 == "input")) {
			return strings.Join(tokens[2:], "_"), true, false
		}
	}
	switch tokens[0] {
	case "writein", "other", "custom", "freetext", "freeform":
		return strings.Join(tokens[1:], "_"), true, false
	}
	if tokens[n-1] == "text" || tokens[n-1] == "input" {
		return strings.Join(tokens[:n-1], "_"), false, true
	}
	return "", false, false
}

func findOtherSentinelOption(opts []protocol.InteractionOption) string {
	for _, o := range opts {
		switch strings.ToLower(strings.TrimSpace(o.ID)) {
		case "__other__", "other", "__custom__", "custom", "__write_in__", "write_in", "writein":
			return o.ID
		}
	}
	return ""
}

func buildElicitQuestionHeaderPrompt(key, title, desc, fallbackMsg string, singleQuestion bool) (string, string) {
	title = strings.TrimSpace(title)
	desc = strings.TrimSpace(desc)
	if title != "" && desc != "" && title != desc {
		if len([]rune(title)) <= 48 && !strings.HasSuffix(title, "?") && !strings.HasSuffix(title, "？") {
			return title, desc
		}
		return "", title + " — " + desc
	}
	if title != "" {
		return "", title
	}
	if desc != "" {
		return "", desc
	}
	if singleQuestion {
		if msg := strings.TrimSpace(fallbackMsg); msg != "" {
			return "", msg
		}
	}
	return "", key
}

func deriveElicitationTitleAndSummary(message string, questions []protocol.InteractionQuestion) (string, string) {
	summary := strings.TrimSpace(message)
	title := ""
	if summary != "" {
		for _, line := range strings.Split(summary, "\n") {
			if l := strings.TrimSpace(line); l != "" {
				title = truncateRunes(l, 140)
				break
			}
		}
	}
	if title == "" {
		if len(questions) > 0 && strings.TrimSpace(questions[0].Header) != "" {
			title = truncateRunes(questions[0].Header, 140)
		} else {
			title = "Agent question"
		}
	}
	if summary == "" && len(questions) > 0 {
		summary = strings.TrimSpace(questions[0].Prompt)
	}
	return title, summary
}

func filterValidSelectValues(vals []string, valid map[string]struct{}) []string {
	if len(vals) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(vals))
	out := make([]string, 0, len(vals))
	for _, v := range vals {
		chosen := v
		if len(valid) > 0 {
			if _, ok := valid[chosen]; !ok {
				trimmed := strings.TrimSpace(v)
				if _, okTrim := valid[trimmed]; okTrim {
					chosen = trimmed
				} else {
					continue
				}
			}
		} else {
			chosen = strings.TrimSpace(v)
			if chosen == "" {
				continue
			}
		}
		if _, dup := seen[chosen]; dup {
			continue
		}
		seen[chosen] = struct{}{}
		out = append(out, chosen)
	}
	return out
}
