package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type acpToolCallLocation struct {
	Path string `json:"path"`
	Line int    `json:"line"`
}

func (d *ACPDriver) handlePermissionRequest(ctx context.Context, params json.RawMessage) (any, error) {

	var req struct {
		SessionID string `json:"sessionId"`
		ToolCall  struct {
			ToolCallID string                `json:"toolCallId"`
			Title      string                `json:"title"`
			Kind       string                `json:"kind"`
			RawInput   json.RawMessage       `json:"rawInput"`
			Content    json.RawMessage       `json:"content"`
			Locations  []acpToolCallLocation `json:"locations"`
		} `json:"toolCall"`
		Options []struct {
			OptionID string `json:"optionId"`
			Name     string `json:"name"`
			Kind     string `json:"kind"` // allow_once, allow_always, reject_once, reject_always
		} `json:"options"`
	}
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("invalid session/request_permission params: %w", err)
	}

	// Detect if this is an interactive user question (never auto-answered even in full-access).
	isQuestion := clidesc.IsInteractiveQuestion(d.opts.AgentType, req.ToolCall.Title, req.ToolCall.Kind, req.ToolCall.RawInput)
	sessionKey := SessionKey{AgentType: d.opts.AgentType, SessionID: req.SessionID}
	toolTitle := strings.TrimSpace(req.ToolCall.Title)
	toolKind := strings.TrimSpace(req.ToolCall.Kind)
	emitDecision := func(cb DriverCallbacks, verdict, optionID, reason string) {
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(sessionKey, PermissionDecision{
				ToolTitle: toolTitle,
				ToolKind:  toolKind,
				Verdict:   verdict,
				OptionID:  optionID,
				Reason:    reason,
			})
		}
	}

	d.mu.Lock()
	meta := d.sessions[req.SessionID]
	cb := d.cb
	if meta != nil && meta.cancelledTurnID != "" && meta.cancelledTurnID == meta.turnID {
		d.mu.Unlock()
		emitDecision(cb, "cancelled", "", "turn_cancelled")
		return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
	}
	isReadOnly := meta != nil && meta.permissionMode == protocol.PermissionModeReadOnly
	isWorkspaceWrite := meta != nil && meta.permissionMode == protocol.PermissionModeWorkspaceWrite
	isFullAccess := meta != nil && meta.permissionMode == protocol.PermissionModeFullAccess && meta.allowFull
	isPlanMode := meta != nil && strings.EqualFold(strings.TrimSpace(meta.config.CurrentAgentMode), "plan")
	autoDenyAll := meta != nil && meta.toolApprovalMode == ToolApprovalDeny
	autoApproveAll := !autoDenyAll && !isQuestion && !isReadOnly && !isPlanMode && meta != nil && (meta.autoApproveTools || meta.toolApprovalMode == ToolApprovalAll || isWorkspaceWrite || isFullAccess)
	d.mu.Unlock()

	if autoDenyAll {
		if isQuestion {
			emitDecision(cb, "cancelled", "", "headless_interactive_question")
			return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
		}
		if optID := pickAutoDenyOption(d.opts.AgentType, req.Options); optID != "" {
			emitDecision(cb, "auto_denied", optID, "headless_non_interactive")
			return map[string]any{
				"outcome": map[string]any{
					"outcome":  "selected",
					"optionId": optID,
				},
			}, nil
		}
		emitDecision(cb, "cancelled", "", "headless_no_reject_option")
		return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
	}

	if autoApproveAll {
		if optID := pickAutoApproveOption(d.opts.AgentType, req.Options); optID != "" {
			if cb.OnAutoApproved != nil {
				cb.OnAutoApproved(sessionKey, toolTitle, optID)
			}
			reason := "auto_approve_tools"
			switch {
			case isFullAccess:
				reason = "full_access"
			case isWorkspaceWrite:
				reason = "workspace_write"
			}
			emitDecision(cb, "auto_approved", optID, reason)
			return map[string]any{
				"outcome": map[string]any{
					"outcome":  "selected",
					"optionId": optID,
				},
			}, nil
		}
	}

	interactionID := DeterministicInteractionID(d.opts.AgentType, req.SessionID, serverRequestIDFromContext(ctx))
	ch := make(chan InteractionResponse, 1)

	d.mu.Lock()
	if cur := d.sessions[req.SessionID]; cur == nil || (cur.cancelledTurnID != "" && cur.cancelledTurnID == cur.turnID) || (!cur.activeTurn && cur.turnID != "") {
		d.mu.Unlock()
		emitDecision(cb, "cancelled", "", "session_inactive")
		return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
	}
	pendingReq := &acpPendingReq{
		sessionID: req.SessionID,
		kind:      acpPendingPermission,
		ch:        ch,
	}
	if prev := d.pending[interactionID]; prev != nil {
		prev.replaced = true
		close(prev.ch)
	}
	d.pending[interactionID] = pendingReq
	d.mu.Unlock()

	answered := false
	defer func() {
		d.mu.Lock()
		cur, stillPresent := d.pending[interactionID]
		replaced := pendingReq.replaced || (stillPresent && cur != pendingReq)
		if cur == pendingReq {
			delete(d.pending, interactionID)
		}
		resolveCB := d.cb.OnInteractionResolved
		detached := d.detached
		d.mu.Unlock()
		if !answered && !detached && !replaced && resolveCB != nil {
			resolveCB(sessionKey, interactionID)
		}
	}()

	title := toolTitle
	if title == "" {
		title = "Tool approval required"
	}
	summary := summarizeACPRawInput(req.ToolCall.RawInput)
	contentDetail := summarizeACPToolCallContent(req.ToolCall.Content, req.ToolCall.Locations)
	detail := ""
	if summary == "" && contentDetail != "" {
		summary = truncateACPDisplay(contentDetail, maxACPToolContentSummaryRunes)
		detail = contentDetail
	} else if summary != "" && contentDetail != "" && contentDetail != summary {
		detail = contentDetail
	}
	opts := make([]protocol.InteractionOption, 0, len(req.Options))
	for _, o := range req.Options {
		scope := clidesc.ClassifyOptionScope(d.opts.AgentType, o.OptionID, o.Kind)
		style := "secondary"
		switch scope {
		case clidesc.OptionScopeOnce, clidesc.OptionScopeSession:
			style = "primary"
		case clidesc.OptionScopeReject:
			style = "danger"
		}
		label := strings.TrimSpace(o.Name)
		if label == "" {
			label = o.OptionID
		}
		opts = append(opts, protocol.InteractionOption{
			ID:    o.OptionID,
			Label: label,
			Style: style,
			Scope: scope,
		})
	}

	pendingItem := protocol.PendingInteraction{
		InteractionID: interactionID,
		AgentType:     d.opts.AgentType,
		SessionID:     req.SessionID,
		Kind:          "approval",
		Title:         title,
		Summary:       summary,
		Detail:        detail,
		Options:       opts,
		CreatedAt:     time.Now().Unix(),
	}
	if isQuestion {
		// ACP session/request_permission returns a single optionId, so preserve real ACP
		// option IDs when rendering a single interactive question prompt.
		promptText := summarizeACPQuestionPrompt(req.ToolCall.RawInput, title)
		if len(opts) > 0 {
			pendingItem.Kind = "question"
			pendingItem.Questions = []protocol.InteractionQuestion{
				{
					ID:              "q1",
					Header:          title,
					Prompt:          promptText,
					AllowCustomText: false,
					Options:         opts,
				},
			}
		}
	}

	escalateReason := "user_approval_required"
	if isQuestion {
		escalateReason = "interactive_question"
	} else if autoApproveAll {
		escalateReason = "no_auto_approve_option"
	}
	emitDecision(cb, "escalated", "", escalateReason)

	if cb.OnInteractionRequested != nil {
		cb.OnInteractionRequested(sessionKey, pendingItem)
	}
	signalServerRequestReady(ctx)

	validOpts := make(map[string]bool, len(req.Options))
	for _, o := range req.Options {
		validOpts[o.OptionID] = true
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			emitDecision(cb, "cancelled", "", "interaction_cancelled")
			return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
		}
		answered = true
		chosen := strings.TrimSpace(resp.Decision)
		lowerChosen := strings.ToLower(chosen)
		if (lowerChosen == "cancel" || lowerChosen == "cancelled" || lowerChosen == "canceled") && !validOpts[chosen] {
			emitDecision(cb, "cancelled", "", "interaction_cancelled")
			return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
		}
		if chosen == "" {
			if vals, exists := resp.Answers["q1"]; exists && len(vals) > 0 {
				chosen = strings.TrimSpace(vals[0])
			} else if custom := strings.TrimSpace(resp.CustomTexts["q1"]); custom != "" {
				chosen = custom
			}
		}
		if chosen == "" || (len(validOpts) > 0 && !validOpts[chosen]) {
			emitDecision(cb, "cancelled", "", "invalid_option")
			return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
		}
		return map[string]any{
			"outcome": map[string]any{
				"outcome":  "selected",
				"optionId": chosen,
			},
		}, nil
	case <-ctx.Done():
		emitDecision(cb, "cancelled", "", "context_cancelled")
		return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil
	}
}

func pickAutoApproveOption(agentType string, opts []struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}) string {
	// Prefer single-use approval ("once") so switching back from full-access to default never leaves
	// persistent CLI-side auto-allow rules behind.
	for _, o := range opts {
		if clidesc.ClassifyOptionScope(agentType, o.OptionID, o.Kind) == clidesc.OptionScopeOnce {
			return o.OptionID
		}
	}
	for _, o := range opts {
		if clidesc.ClassifyOptionScope(agentType, o.OptionID, o.Kind) == clidesc.OptionScopeSession {
			return o.OptionID
		}
	}
	return ""
}

func pickAutoDenyOption(agentType string, opts []struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}) string {
	// Prefer single-use rejection (reject_once / decline / deny) over persistent reject_always
	// or generic cancel so headless denial never mutates CLI-side persistent allow/deny rules.
	fallback := ""
	for _, o := range opts {
		if clidesc.ClassifyOptionScope(agentType, o.OptionID, o.Kind) != clidesc.OptionScopeReject {
			continue
		}
		normKind := strings.ToLower(strings.TrimSpace(o.Kind))
		normID := strings.ToLower(strings.TrimSpace(o.OptionID))
		if normKind == "reject_once" || normID == "reject_once" || normID == "decline" || normID == "deny" || normID == "reject" {
			return o.OptionID
		}
		if fallback == "" {
			fallback = o.OptionID
		}
	}
	return fallback
}

func summarizeACPQuestionPrompt(rawInput json.RawMessage, fallbackTitle string) string {
	var parsed struct {
		Questions []struct {
			Question string `json:"question"`
			Prompt   string `json:"prompt"`
		} `json:"questions"`
		Question string `json:"question"`
	}
	if len(rawInput) > 0 && json.Unmarshal(rawInput, &parsed) == nil {
		var parts []string
		for _, q := range parsed.Questions {
			t := strings.TrimSpace(firstNonEmpty(q.Question, q.Prompt))
			if t != "" {
				parts = append(parts, t)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "\n")
		}
		if q := strings.TrimSpace(parsed.Question); q != "" {
			return q
		}
	}
	return fallbackTitle
}

func truncateACPDisplay(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\x00", ""))
	if maxRunes <= 0 || s == "" {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "..."
}

func summarizeACPRawInput(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("{}")) || bytes.Equal(trimmed, []byte("[]")) || bytes.Equal(trimmed, []byte(`""`)) {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal(trimmed, &obj) == nil {
		if len(obj) == 0 {
			return ""
		}
		for _, k := range []string{"command", "CommandLine", "cmd", "path", "Path", "file_path"} {
			if v, ok := obj[k]; ok {
				if s, okStr := v.(string); okStr && strings.TrimSpace(s) != "" {
					if cleaned := truncateACPDisplay(s, maxACPToolContentSummaryRunes); cleaned != "" {
						return cleaned
					}
				}
			}
		}
	}
	var rawStr string
	if json.Unmarshal(trimmed, &rawStr) == nil {
		return truncateACPDisplay(rawStr, maxACPToolContentSummaryRunes)
	}
	return truncateACPDisplay(string(trimmed), maxACPToolContentSummaryRunes)
}

func summarizeACPToolCallContent(content json.RawMessage, locations []acpToolCallLocation) string {
	var parts []string
	usedRunes := 0
	truncated := false
	appendPart := func(s string) {
		if truncated {
			return
		}
		clean := strings.TrimSpace(strings.ReplaceAll(s, "\x00", ""))
		if clean == "" {
			return
		}
		for _, existing := range parts {
			if existing == clean {
				return
			}
		}
		sepCost := 0
		if len(parts) > 0 {
			sepCost = 1
		}
		remaining := maxACPToolContentDetailRunes - usedRunes - sepCost
		if remaining <= 0 {
			truncated = true
			return
		}
		runes := []rune(clean)
		if len(runes) > remaining {
			parts = append(parts, string(runes[:remaining]))
			usedRunes = maxACPToolContentDetailRunes
			truncated = true
			return
		}
		parts = append(parts, clean)
		usedRunes += sepCost + len(runes)
	}

	type acpContentItem struct {
		Type       string          `json:"type"`
		Text       string          `json:"text"`
		Command    string          `json:"command"`
		Output     string          `json:"output"`
		Path       string          `json:"path"`
		OldText    string          `json:"oldText"`
		NewText    string          `json:"newText"`
		TerminalID string          `json:"terminalId"`
		Content    json.RawMessage `json:"content"`
	}

	var extractItem func(raw json.RawMessage, depth int)
	extractItem = func(raw json.RawMessage, depth int) {
		if depth > 8 {
			return
		}
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			return
		}
		if trimmed[0] == '"' {
			var s string
			if json.Unmarshal(trimmed, &s) == nil {
				appendPart(s)
			}
			return
		}
		if trimmed[0] == '[' {
			var items []json.RawMessage
			if json.Unmarshal(trimmed, &items) == nil {
				for _, item := range items {
					extractItem(item, depth+1)
				}
			}
			return
		}
		var item acpContentItem
		if json.Unmarshal(trimmed, &item) != nil {
			return
		}
		switch strings.ToLower(strings.TrimSpace(item.Type)) {
		case "content":
			if len(item.Content) > 0 {
				extractItem(item.Content, depth+1)
			} else if item.Text != "" {
				appendPart(item.Text)
			}
		case "text":
			appendPart(item.Text)
		case "diff":
			var lines []string
			if p := strings.TrimSpace(strings.ReplaceAll(item.Path, "\x00", "")); p != "" {
				lines = append(lines, "diff "+p)
			}
			if oldTxt := strings.TrimSpace(strings.ReplaceAll(item.OldText, "\x00", "")); oldTxt != "" {
				lines = append(lines, "- "+truncateACPDisplay(oldTxt, 300))
			}
			if newTxt := strings.TrimSpace(strings.ReplaceAll(item.NewText, "\x00", "")); newTxt != "" {
				lines = append(lines, "+ "+truncateACPDisplay(newTxt, 300))
			}
			if len(lines) > 0 {
				appendPart(strings.Join(lines, "\n"))
			}
		case "terminal":
			if item.Command != "" {
				appendPart(item.Command)
			} else if item.Text != "" {
				appendPart(item.Text)
			} else if item.Output != "" {
				appendPart(item.Output)
			} else if tid := strings.TrimSpace(item.TerminalID); tid != "" {
				appendPart("terminal:" + tid)
			}
		default:
			if item.Text != "" {
				appendPart(item.Text)
			} else if item.Command != "" {
				appendPart(item.Command)
			} else if len(item.Content) > 0 {
				extractItem(item.Content, depth+1)
			}
		}
	}

	extractItem(content, 0)

	if len(locations) > 0 {
		var locParts []string
		for _, loc := range locations {
			p := strings.TrimSpace(strings.ReplaceAll(loc.Path, "\x00", ""))
			if p == "" {
				continue
			}
			entry := p
			if loc.Line > 0 {
				entry = fmt.Sprintf("%s:%d", p, loc.Line)
			}
			locParts = append(locParts, entry)
		}
		if len(locParts) > 0 {
			if len(parts) == 0 {
				appendPart(strings.Join(locParts, ", "))
			} else {
				joinedSoFar := strings.Join(parts, "\n")
				var missingLocs []string
				for _, lp := range locParts {
					if !strings.Contains(joinedSoFar, lp) {
						missingLocs = append(missingLocs, lp)
					}
				}
				if len(missingLocs) > 0 {
					appendPart("Locations: " + strings.Join(missingLocs, ", "))
				}
			}
		}
	}

	if len(parts) == 0 {
		return ""
	}
	res := strings.Join(parts, "\n")
	if truncated {
		return res + "..."
	}
	return res
}

// --- ACP Elicitation (mode="form") ---
