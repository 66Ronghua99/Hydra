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
	"github.com/google/uuid"
)

func isClaudeReadOnlySafeTool(toolName string) bool {
	switch strings.ToLower(strings.TrimSpace(toolName)) {
	case "read", "glob", "grep", "ls", "webfetch", "websearch":
		return true
	default:
		return false
	}
}

func isClaudeQuestionTool(toolName string, input json.RawMessage) bool {
	if strings.EqualFold(strings.TrimSpace(toolName), "AskUserQuestion") {
		return true
	}
	return clidesc.IsInteractiveQuestion("claude", toolName, toolName, input)
}

func (d *ClaudeDriver) handleControlRequest(sess *claudeSession, proc *claudeProcess, key SessionKey, cb DriverCallbacks, reqID string, rawReq json.RawMessage) {
	var req struct {
		Subtype  string          `json:"subtype"`
		ToolName string          `json:"tool_name"`
		Input    json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(rawReq, &req); err != nil {
		return
	}
	if !strings.EqualFold(strings.TrimSpace(req.Subtype), "can_use_tool") {
		return
	}
	toolName := strings.TrimSpace(req.ToolName)
	if toolName == "" {
		toolName = "Tool"
	}
	isQuestion := isClaudeQuestionTool(toolName, req.Input)

	d.mu.Lock()
	approvalMode := sess.toolApprovalMode
	permMode := sess.permissionMode
	alreadyAllowed := !isQuestion && sess.sessionAllowedTools[toolName]
	d.mu.Unlock()

	// 1. Headless deny mode (e.g. autonomous AI drafts) -> immediate deny + 5-deny circuit breaker.
	if approvalMode == ToolApprovalDeny {
		_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Tool approval denied in non-interactive headless session")
		d.mu.Lock()
		sess.denyStreak++
		streak := sess.denyStreak
		if streak >= claudeMaxHeadlessDenyStreak {
			sess.circuitBrokenReason = fmt.Sprintf("headless tool approval deny circuit breaker triggered after %d consecutive denials", streak)
		}
		d.mu.Unlock()
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(key, PermissionDecision{
				ToolTitle: toolName,
				ToolKind:  "tool",
				Verdict:   "cancelled",
				Reason:    "headless_deny",
			})
		}
		if streak >= claudeMaxHeadlessDenyStreak {
			go d.abortProcessHard(sess, proc)
		}
		return
	}

	// 2. Read-only mode denies non-read-only tools fail-closed.
	if permMode == protocol.PermissionModeReadOnly && !isQuestion && !isClaudeReadOnlySafeTool(toolName) {
		_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Tool blocked by read-only permission mode")
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(key, PermissionDecision{
				ToolTitle: toolName,
				ToolKind:  "tool",
				Verdict:   "cancelled",
				Reason:    "read_only_mode",
			})
		}
		return
	}

	// 3. Auto-approve (only non-question tools) or previously session-allowed tool.
	if (approvalMode == ToolApprovalAll && !isQuestion) || alreadyAllowed {
		_ = writeClaudeControlResponse(proc, reqID, "allow", req.Input, "")
		if cb.OnAutoApproved != nil {
			cb.OnAutoApproved(key, toolName, "allow_session")
		}
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(key, PermissionDecision{
				ToolTitle: toolName,
				ToolKind:  "tool",
				Verdict:   "auto_approved",
				OptionID:  "allow_session",
			})
		}
		return
	}

	// 4. Escalate to interactive PendingInteraction (Owner Approval / AskUserQuestion).
	rawIDBytes, _ := json.Marshal(reqID)
	interactionID := DeterministicInteractionID("claude", sess.sessionID, rawIDBytes)
	item := buildClaudePendingInteraction(interactionID, sess.sessionID, toolName, isQuestion, req.Input)

	pend := &claudePendingInteraction{
		interactionID: interactionID,
		requestID:     reqID,
		toolName:      toolName,
		isQuestion:    isQuestion,
		rawInput:      append(json.RawMessage(nil), req.Input...),
		ch:            make(chan InteractionResponse, 1),
	}
	d.mu.Lock()
	if sess.pending == nil {
		d.mu.Unlock()
		if !d.isDetached() && !proc.isBrokerDetached() {
			_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Session closed")
		}
		return
	}
	if _, dup := sess.pending[interactionID]; dup {
		d.mu.Unlock()
		return
	}
	sess.pending[interactionID] = pend
	d.mu.Unlock()

	if cb.OnPermissionDecision != nil {
		cb.OnPermissionDecision(key, PermissionDecision{
			ToolTitle: toolName,
			ToolKind:  item.Kind,
			Verdict:   "escalated",
		})
	}
	if cb.OnInteractionRequested != nil {
		cb.OnInteractionRequested(key, item)
	}
	if cb.OnActivity != nil {
		cb.OnActivity(key, protocol.LiveActivity{Phase: "waiting_input", Label: "Waiting for approval", UpdatedAt: time.Now().Unix()})
	}

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		select {
		case resp, ok := <-pend.ch:
			if d.isDetached() || proc.isBrokerDetached() {
				return
			}
			if !ok {
				_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Session closed")
				return
			}
			d.applyInteractionResponse(sess, proc, pend, resp)
		case <-proc.doneCh():
		case <-d.baseCtx.Done():
		}
		d.mu.Lock()
		delete(sess.pending, interactionID)
		detached := d.detached || proc.isBrokerDetached()
		d.mu.Unlock()
		if !detached && cb.OnInteractionResolved != nil {
			cb.OnInteractionResolved(key, interactionID)
		}
	}()
}

func buildClaudePendingInteraction(interactionID, sessionID, toolName string, isQuestion bool, rawInput json.RawMessage) protocol.PendingInteraction {
	item := protocol.PendingInteraction{
		InteractionID: interactionID,
		AgentType:     "claude",
		SessionID:     sessionID,
		Kind:          "approval",
		Title:         toolName,
		CreatedAt:     time.Now().Unix(),
	}
	if isQuestion {
		item.Kind = "question"
		item.Title = "Question from Claude Code"
		var parsed struct {
			Questions []struct {
				Question    string `json:"question"`
				Header      string `json:"header"`
				MultiSelect bool   `json:"multiSelect"`
				Options     []struct {
					Label       string `json:"label"`
					Description string `json:"description"`
				} `json:"options"`
			} `json:"questions"`
		}
		if json.Unmarshal(rawInput, &parsed) == nil && len(parsed.Questions) > 0 {
			for i, q := range parsed.Questions {
				opts := make([]protocol.InteractionOption, 0, len(q.Options))
				for j, o := range q.Options {
					opts = append(opts, protocol.InteractionOption{
						ID:          fmt.Sprintf("opt-%d-%d", i, j),
						Label:       o.Label,
						Description: o.Description,
					})
				}
				item.Questions = append(item.Questions, protocol.InteractionQuestion{
					ID:              fmt.Sprintf("q-%d", i),
					Header:          q.Header,
					Prompt:          q.Question,
					MultiSelect:     q.MultiSelect,
					AllowCustomText: true,
					Options:         opts,
				})
			}
		}
		return item
	}

	item.Summary = summarizeClaudeToolInput(toolName, rawInput)
	item.Detail = strings.TrimSpace(string(rawInput))
	item.Options = []protocol.InteractionOption{
		{ID: "allow_once", Label: "Allow once", Style: "primary", Scope: clidesc.OptionScopeOnce},
		{ID: "allow_session", Label: "Allow for session", Style: "secondary", Scope: clidesc.OptionScopeSession},
		{ID: "reject", Label: "Reject", Style: "danger", Scope: clidesc.OptionScopeReject},
	}
	return item
}

func summarizeClaudeToolInput(toolName string, raw json.RawMessage) string {
	var m map[string]any
	if json.Unmarshal(raw, &m) == nil && m != nil {
		for _, field := range []string{"command", "file_path", "path", "pattern", "url", "description"} {
			if s, ok := m[field].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return toolName
}

func (d *ClaudeDriver) applyInteractionResponse(sess *claudeSession, proc *claudeProcess, pend *claudePendingInteraction, resp InteractionResponse) {
	if pend.isQuestion {
		if strings.EqualFold(strings.TrimSpace(resp.Decision), "reject") || strings.EqualFold(strings.TrimSpace(resp.Decision), "cancel") {
			_ = writeClaudeControlResponse(proc, pend.requestID, "deny", nil, "User cancelled question")
			return
		}
		merged := make(map[string]any)
		_ = json.Unmarshal(pend.rawInput, &merged)
		answers := make(map[string]string)
		for k, vals := range resp.Answers {
			if len(vals) > 0 {
				answers[k] = strings.Join(vals, ", ")
			}
		}
		for k, txt := range resp.CustomTexts {
			if strings.TrimSpace(txt) != "" {
				answers[k] = strings.TrimSpace(txt)
			}
		}
		merged["answers"] = answers
		updatedRaw, _ := json.Marshal(merged)
		_ = writeClaudeControlResponse(proc, pend.requestID, "allow", updatedRaw, "")
		return
	}

	switch strings.ToLower(strings.TrimSpace(resp.Decision)) {
	case "allow_once", "allow", "approve", "accept":
		_ = writeClaudeControlResponse(proc, pend.requestID, "allow", pend.rawInput, "")
	case "allow_session", "allow_always", "session":
		d.mu.Lock()
		sess.sessionAllowedTools[pend.toolName] = true
		d.mu.Unlock()
		if proc.isBrokerBacked() {
			d.syncLatestSessionMeta(sess.sessionID)
		}
		_ = writeClaudeControlResponse(proc, pend.requestID, "allow", pend.rawInput, "")
	default:
		_ = writeClaudeControlResponse(proc, pend.requestID, "deny", nil, "User rejected tool execution")
	}
}

func writeClaudeControlResponse(proc *claudeProcess, requestID, behavior string, updatedInput json.RawMessage, message string) error {
	inner := map[string]any{
		"behavior": behavior,
	}
	if behavior == "allow" {
		if len(bytes.TrimSpace(updatedInput)) > 0 {
			var parsed any
			if json.Unmarshal(updatedInput, &parsed) == nil {
				inner["updatedInput"] = parsed
			} else {
				inner["updatedInput"] = map[string]any{}
			}
		} else {
			inner["updatedInput"] = map[string]any{}
		}
	} else if strings.TrimSpace(message) != "" {
		inner["message"] = message
	}
	return proc.writeJSONLine(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "success",
			"request_id": requestID,
			"response":   inner,
		},
	})
}

func (d *ClaudeDriver) RespondInteraction(_ context.Context, sessionID string, resp InteractionResponse) error {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if !ok || sess == nil {
		d.mu.Unlock()
		return fmt.Errorf("claude: session %q not open", sessionID)
	}
	pend, exists := sess.pending[resp.InteractionID]
	if !exists || pend == nil {
		d.mu.Unlock()
		return fmt.Errorf("claude: interaction %q not found", resp.InteractionID)
	}
	// Remove from sess.pending BEFORE writing control_response to the child process
	// so any fast TurnFinished + RecycleIdle observes len(sess.pending) == 0.
	delete(sess.pending, resp.InteractionID)
	d.mu.Unlock()
	select {
	case pend.ch <- resp:
		return nil
	default:
		return fmt.Errorf("claude: interaction %q already resolved", resp.InteractionID)
	}
}

func (d *ClaudeDriver) CancelTurn(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if !ok || sess == nil {
		d.mu.Unlock()
		return nil
	}
	sess.cancelRequested = true
	proc := sess.proc
	// Unblock any pending interactions immediately as rejected.
	for id, pend := range sess.pending {
		select {
		case pend.ch <- InteractionResponse{InteractionID: id, Decision: "reject"}:
		default:
		}
	}
	d.mu.Unlock()

	if proc == nil {
		return nil
	}
	if proc.isBrokerBacked() {
		d.syncLatestSessionMeta(sessionID)
	}

	// Step 1: send official stream-json interrupt control_request.
	_ = proc.writeJSONLine(map[string]any{
		"type":       "control_request",
		"request_id": "int-" + uuid.NewString()[:8],
		"request": map[string]any{
			"subtype": "interrupt",
		},
	})

	// Wait up to CancelGrace for turn to settle gracefully before signaling process group.
	grace := d.opts.CancelGrace
	if grace <= 0 {
		grace = claudeDefaultCancelGrace
	}
	deadline := time.Now().Add(grace)
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
waitLoop:
	for time.Now().Before(deadline) {
		d.mu.Lock()
		active := sess.turnActive
		d.mu.Unlock()
		if !active {
			return nil
		}
		select {
		case <-proc.doneCh():
			return nil
		case <-ctx.Done():
			break waitLoop
		case <-ticker.C:
		}
	}

	// Step 2: graceful SIGINT -> SIGTERM (or broker KillProc) fallback so session stays resumable via --resume.
	d.terminateProcWithExit(ctx, proc, time.Second, context.Canceled)
	return nil
}
