package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *CodexDriver) handleServerRequest(ctx context.Context, method string, params json.RawMessage) (any, error) {
	switch method {
	case "item/commandExecution/requestApproval":
		return d.handleCommandApproval(ctx, params)
	case "item/fileChange/requestApproval":
		return d.handleFileChangeApproval(ctx, params)
	case "item/permissions/requestApproval":
		return d.handlePermissionsApproval(ctx, params)
	case "item/tool/requestUserInput":
		return d.handleRequestUserInput(ctx, params)
	default:
		return nil, ErrRPCMethodNotFound
	}
}

func (d *CodexDriver) waitInteraction(ctx context.Context, threadID string, item protocol.PendingInteraction) (InteractionResponse, bool) {
	interactionID := DeterministicInteractionID("codex", threadID, serverRequestIDFromContext(ctx))
	item.InteractionID = interactionID
	item.AgentType = "codex"
	item.SessionID = threadID
	item.CreatedAt = time.Now().Unix()

	ch := make(chan InteractionResponse, 1)
	d.mu.Lock()
	if meta, ok := d.threads[threadID]; !ok || meta.pendingCancel || (!meta.turnActive && meta.activeTurnID == "") {
		d.mu.Unlock()
		return InteractionResponse{}, false
	}
	d.pending[interactionID] = &codexPendingReq{
		threadID: threadID,
		ch:       ch,
	}
	cb := d.cb
	d.mu.Unlock()

	answered := false
	defer func() {
		d.mu.Lock()
		delete(d.pending, interactionID)
		resolveCB := d.cb.OnInteractionResolved
		detached := d.detached
		d.mu.Unlock()
		if !answered && !detached && resolveCB != nil {
			resolveCB(SessionKey{AgentType: "codex", SessionID: threadID}, interactionID)
		}
	}()

	if cb.OnInteractionRequested != nil {
		cb.OnInteractionRequested(SessionKey{AgentType: "codex", SessionID: threadID}, item)
	}
	signalServerRequestReady(ctx)

	select {
	case resp, ok := <-ch:
		if ok {
			answered = true
		}
		return resp, ok
	case <-ctx.Done():
		return InteractionResponse{}, false
	}
}

func (d *CodexDriver) emitPermissionDecision(threadID, toolTitle, toolKind, verdict, optionID, reason string) {
	d.mu.Lock()
	cb := d.cb
	d.mu.Unlock()
	if cb.OnPermissionDecision != nil {
		cb.OnPermissionDecision(SessionKey{AgentType: "codex", SessionID: threadID}, PermissionDecision{
			ToolTitle: toolTitle,
			ToolKind:  toolKind,
			Verdict:   verdict,
			OptionID:  optionID,
			Reason:    reason,
		})
	}
}

func (d *CodexDriver) isAutoDenyThread(threadID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	meta := d.threads[threadID]
	return meta != nil && meta.toolApprovalMode == ToolApprovalDeny
}

func (d *CodexDriver) handleCommandApproval(ctx context.Context, params json.RawMessage) (any, error) {
	var p struct {
		ThreadID string          `json:"threadId"`
		Command  json.RawMessage `json:"command"`
		CWD      string          `json:"cwd"`
		Reason   string          `json:"reason"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	cmdSummary := formatCodexCommand(p.Command)
	if d.isAutoDenyThread(p.ThreadID) {
		d.emitPermissionDecision(p.ThreadID, firstNonEmpty(cmdSummary, "Approve command execution"), "command", "auto_denied", "decline", "headless_non_interactive")
		return map[string]any{"decision": "decline"}, nil
	}
	item := protocol.PendingInteraction{
		Kind:    "approval",
		Title:   "Approve command execution",
		Summary: cmdSummary,
		Detail:  strings.TrimSpace(firstNonEmpty(p.Reason, p.CWD)),
		Options: []protocol.InteractionOption{
			{ID: "accept", Label: "Allow once", Style: "primary", Scope: clidesc.ClassifyOptionScope("codex", "accept", "")},
			{ID: "acceptForSession", Label: "Allow for session", Style: "secondary", Scope: clidesc.ClassifyOptionScope("codex", "acceptForSession", "")},
			{ID: "decline", Label: "Decline", Style: "danger", Scope: clidesc.ClassifyOptionScope("codex", "decline", "")},
		},
	}
	d.emitPermissionDecision(p.ThreadID, firstNonEmpty(cmdSummary, item.Title), "command", "escalated", "", "user_approval_required")
	resp, ok := d.waitInteraction(ctx, p.ThreadID, item)
	if !ok {
		d.emitPermissionDecision(p.ThreadID, firstNonEmpty(cmdSummary, item.Title), "command", "cancelled", "", "interaction_cancelled")
		return map[string]any{"decision": "cancel"}, nil
	}
	decision := strings.TrimSpace(resp.Decision)
	if decision != "accept" && decision != "acceptForSession" && decision != "decline" && decision != "cancel" {
		decision = "decline"
	}
	return map[string]any{"decision": decision}, nil
}

func (d *CodexDriver) handleFileChangeApproval(ctx context.Context, params json.RawMessage) (any, error) {
	var p struct {
		ThreadID  string   `json:"threadId"`
		GrantRoot string   `json:"grantRoot"`
		Reason    string   `json:"reason"`
		Files     []string `json:"files"`
		FilePaths []string `json:"filePaths"`
		Paths     []string `json:"paths"`
		Changes   []struct {
			Path string `json:"path"`
		} `json:"changes"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	summary := strings.TrimSpace(firstNonEmpty(p.GrantRoot, p.Reason, "Apply proposed workspace file edits"))
	if d.isAutoDenyThread(p.ThreadID) {
		d.emitPermissionDecision(p.ThreadID, summary, "file_change", "auto_denied", "decline", "headless_non_interactive")
		return map[string]any{"decision": "decline"}, nil
	}
	seenPaths := make(map[string]struct{})
	var changedPaths []string
	addPath := func(path string) {
		trimmed := strings.TrimSpace(path)
		if trimmed == "" {
			return
		}
		if _, dup := seenPaths[trimmed]; dup {
			return
		}
		seenPaths[trimmed] = struct{}{}
		changedPaths = append(changedPaths, trimmed)
	}
	for _, f := range p.Files {
		addPath(f)
	}
	for _, f := range p.FilePaths {
		addPath(f)
	}
	for _, f := range p.Paths {
		addPath(f)
	}
	for _, ch := range p.Changes {
		addPath(ch.Path)
	}
	var detailParts []string
	if reason := strings.TrimSpace(p.Reason); reason != "" && reason != summary {
		detailParts = append(detailParts, reason)
	}
	if len(changedPaths) > 0 {
		detailParts = append(detailParts, strings.Join(changedPaths, "\n"))
	}
	item := protocol.PendingInteraction{
		Kind:    "approval",
		Title:   "Approve file changes",
		Summary: summary,
		Detail:  strings.Join(detailParts, "\n"),
		Options: []protocol.InteractionOption{
			{ID: "accept", Label: "Allow once", Style: "primary", Scope: clidesc.ClassifyOptionScope("codex", "accept", "")},
			{ID: "acceptForSession", Label: "Allow for session", Style: "secondary", Scope: clidesc.ClassifyOptionScope("codex", "acceptForSession", "")},
			{ID: "decline", Label: "Decline", Style: "danger", Scope: clidesc.ClassifyOptionScope("codex", "decline", "")},
		},
	}
	d.emitPermissionDecision(p.ThreadID, summary, "file_change", "escalated", "", "user_approval_required")
	resp, ok := d.waitInteraction(ctx, p.ThreadID, item)
	if !ok {
		d.emitPermissionDecision(p.ThreadID, summary, "file_change", "cancelled", "", "interaction_cancelled")
		return map[string]any{"decision": "cancel"}, nil
	}
	decision := strings.TrimSpace(resp.Decision)
	if decision != "accept" && decision != "acceptForSession" && decision != "decline" && decision != "cancel" {
		decision = "decline"
	}
	return map[string]any{"decision": decision}, nil
}

func (d *CodexDriver) handlePermissionsApproval(ctx context.Context, params json.RawMessage) (any, error) {
	var p struct {
		ThreadID    string          `json:"threadId"`
		Reason      string          `json:"reason"`
		Permissions json.RawMessage `json:"permissions"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	summary := strings.TrimSpace(p.Reason)
	if summary == "" {
		summary = strings.TrimSpace(string(p.Permissions))
	}
	if d.isAutoDenyThread(p.ThreadID) {
		d.emitPermissionDecision(p.ThreadID, firstNonEmpty(summary, "Approve additional permissions"), "permissions", "auto_denied", "decline", "headless_non_interactive")
		return map[string]any{"permissions": map[string]any{}, "scope": "turn"}, nil
	}
	item := protocol.PendingInteraction{
		Kind:    "approval",
		Title:   "Approve additional permissions",
		Summary: summary,
		Options: []protocol.InteractionOption{
			{ID: "turn", Label: "Allow for turn", Style: "primary", Scope: clidesc.ClassifyOptionScope("codex", "turn", "")},
			{ID: "session", Label: "Allow for session", Style: "secondary", Scope: clidesc.ClassifyOptionScope("codex", "session", "")},
			{ID: "decline", Label: "Decline", Style: "danger", Scope: clidesc.ClassifyOptionScope("codex", "decline", "")},
		},
	}
	d.emitPermissionDecision(p.ThreadID, firstNonEmpty(summary, item.Title), "permissions", "escalated", "", "user_approval_required")
	resp, ok := d.waitInteraction(ctx, p.ThreadID, item)
	decision := strings.TrimSpace(resp.Decision)
	if !ok || (decision != "turn" && decision != "session") {
		if !ok {
			d.emitPermissionDecision(p.ThreadID, firstNonEmpty(summary, item.Title), "permissions", "cancelled", "", "interaction_cancelled")
		} else {
			reason := "user_declined"
			if decision != "decline" && decision != "cancel" {
				reason = "invalid_decision_denied"
			}
			d.emitPermissionDecision(p.ThreadID, firstNonEmpty(summary, item.Title), "permissions", "cancelled", decision, reason)
		}
		return map[string]any{"permissions": map[string]any{}, "scope": "turn"}, nil
	}
	var granted map[string]any = map[string]any{}
	trimmedPerms := bytes.TrimSpace(p.Permissions)
	if len(trimmedPerms) > 0 && !bytes.Equal(trimmedPerms, []byte("null")) {
		var parsed map[string]any
		if json.Unmarshal(trimmedPerms, &parsed) == nil && parsed != nil {
			granted = parsed
		}
	}
	return map[string]any{"permissions": granted, "scope": decision}, nil
}

func (d *CodexDriver) handleRequestUserInput(ctx context.Context, params json.RawMessage) (any, error) {
	var p struct {
		ThreadID  string `json:"threadId"`
		Questions []struct {
			ID       string `json:"id"`
			Header   string `json:"header"`
			Question string `json:"question"`
			IsOther  bool   `json:"isOther"`
			Options  []struct {
				Label       string `json:"label"`
				Description string `json:"description"`
			} `json:"options"`
		} `json:"questions"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}

	questions := make([]protocol.InteractionQuestion, 0, len(p.Questions))
	for _, q := range p.Questions {
		opts := make([]protocol.InteractionOption, 0, len(q.Options))
		for _, o := range q.Options {
			opts = append(opts, protocol.InteractionOption{
				ID:          o.Label,
				Label:       o.Label,
				Description: o.Description,
			})
		}
		questions = append(questions, protocol.InteractionQuestion{
			ID:              q.ID,
			Header:          q.Header,
			Prompt:          q.Question,
			AllowCustomText: q.IsOther || len(opts) == 0,
			Options:         opts,
		})
	}
	title := "Agent question"
	if len(questions) > 0 && questions[0].Header != "" {
		title = questions[0].Header
	}
	if d.isAutoDenyThread(p.ThreadID) {
		d.emitPermissionDecision(p.ThreadID, title, "question", "cancelled", "", "headless_interactive_question")
		return map[string]any{"answers": map[string]any{}}, nil
	}
	item := protocol.PendingInteraction{
		Kind:      "question",
		Title:     title,
		Questions: questions,
	}
	resp, ok := d.waitInteraction(ctx, p.ThreadID, item)
	if !ok {
		return map[string]any{"answers": map[string]any{}}, nil
	}

	answers := make(map[string]map[string][]string, len(questions))
	for _, q := range questions {
		var vals []string
		if selected, exists := resp.Answers[q.ID]; exists {
			for _, s := range selected {
				if t := strings.TrimSpace(s); t != "" {
					vals = append(vals, t)
				}
			}
		}
		if custom := strings.TrimSpace(resp.CustomTexts[q.ID]); custom != "" {
			vals = append(vals, custom)
		}
		if vals == nil {
			vals = []string{}
		}
		answers[q.ID] = map[string][]string{"answers": vals}
	}
	return map[string]any{"answers": answers}, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
