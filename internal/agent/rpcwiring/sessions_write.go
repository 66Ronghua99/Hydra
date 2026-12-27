package rpcwiring

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) dispatchSessionWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionTmuxSendKeys:
		var p struct {
			PaneID string `json:"pane_id"`
			Key    string `json:"key"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid tmux_send_keys"}, true
		}
		p.PaneID = strings.TrimSpace(p.PaneID)
		p.Key = strings.TrimSpace(p.Key)
		if p.PaneID == "" || p.Key == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "pane_id and key are required"}, true
		}
		if err := tmux.ValidatePaneID(p.PaneID); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}, true
		}
		if rpcErr := d.verifyTmuxPaneAllowed(ctx, p.PaneID); rpcErr != nil {
			return nil, rpcErr, true
		}
		if err := d.tmux.SendQuickKey(ctx, p.PaneID, p.Key); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}, true
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionSetSessionConfig:
		var p struct {
			Agent          string  `json:"agent"`
			SessionID      string  `json:"session_id"`
			ProjectPath    string  `json:"project_path"`
			PermissionMode *string `json:"permission_mode,omitempty"`
			Model          *string `json:"model,omitempty"`
			Effort         *string `json:"effort,omitempty"`
			AgentMode      *string `json:"agent_mode,omitempty"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid set_session_config"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, p.ProjectPath); rpcErr != nil {
			return nil, rpcErr, true
		}
		if rpcErr := d.validateSessionConfigPatch(p.Agent, p.PermissionMode, p.Model, p.Effort, p.AgentMode); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.SetSessionConfig(ctx, p.Agent, p.SessionID, p.ProjectPath, runtime.ConfigPatch{
			PermissionMode: p.PermissionMode,
			Model:          p.Model,
			Effort:         p.Effort,
			AgentMode:      p.AgentMode,
		})
		return res, rpcErr, true

	case protocol.ActionRespondInteraction:
		var p struct {
			Agent         string              `json:"agent"`
			SessionID     string              `json:"session_id"`
			InteractionID string              `json:"interaction_id"`
			Decision      string              `json:"decision,omitempty"`
			Answers       map[string][]string `json:"answers,omitempty"`
			CustomTexts   map[string]string   `json:"custom_texts,omitempty"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid respond_interaction"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.InteractionID = strings.TrimSpace(p.InteractionID)
		if p.Agent == "" || p.SessionID == "" || p.InteractionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and interaction_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		if rpcErr := sp.RespondInteraction(ctx, p.Agent, p.SessionID, runtime.InteractionResponse{
			InteractionID: p.InteractionID,
			Decision:      p.Decision,
			Answers:       p.Answers,
			CustomTexts:   p.CustomTexts,
		}); rpcErr != nil {
			return nil, rpcErr, true
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionTakeoverNative:
		var p struct {
			Agent       string `json:"agent"`
			SessionID   string `json:"session_id"`
			ProjectPath string `json:"project_path"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid takeover_native"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, p.ProjectPath); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.TakeoverNative(ctx, p.Agent, p.SessionID, p.ProjectPath)
		return res, rpcErr, true

	case protocol.ActionRewindSession:
		var p protocol.RewindSessionPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid rewind_session"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.RestoreCheckpointID = strings.TrimSpace(p.RestoreCheckpointID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.RewindSession(ctx, p)
		return res, rpcErr, true

	case protocol.ActionForkSession:
		var p protocol.ForkSessionPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid fork_session"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.ForkSession(ctx, p)
		return res, rpcErr, true

	case protocol.ActionRenameSession:
		var p protocol.RenameSessionPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid rename_session"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		cleanedTitle, err := normalizeSessionCustomTitle(p.Title)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}, true
		}
		if d.state == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}, true
		}
		if err := d.state.SetCustomTitle(p.Agent, p.SessionID, cleanedTitle); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		emitted := false
		sp := d.sessionProvider()
		if notifier, ok := sp.(stateChangeNotifier); ok {
			emitted = notifier.NotifySessionStateChanged(ctx, p.Agent, p.SessionID)
		}
		var summaryPtr *protocol.SessionSummary
		effectiveTitle := cleanedTitle
		if getter, ok := sp.(sessionSummaryGetter); ok {
			if sum, found := getter.GetSessionSummary(p.Agent, p.SessionID); found {
				summaryPtr = &sum
				effectiveTitle = sum.Title
			}
		}
		if !emitted {
			_ = d.EmitEvent(ctx, "session.updated", map[string]any{
				"agent_type": p.Agent,
				"session_id": p.SessionID,
				"title":      effectiveTitle,
			})
		}
		return &protocol.RenameSessionResponse{
			OK:          true,
			Title:       effectiveTitle,
			CustomTitle: cleanedTitle,
			Summary:     summaryPtr,
		}, nil, true

	case protocol.ActionSendPrompt:
		var p struct {
			Agent          string                      `json:"agent"`
			SessionID      string                      `json:"session_id"`
			ProjectPath    string                      `json:"project_path"`
			Text           string                      `json:"text"`
			Attachments    []protocol.PromptAttachment `json:"attachments,omitempty"`
			PermissionMode *string                     `json:"permission_mode,omitempty"`
			Model          *string                     `json:"model,omitempty"`
			Effort         *string                     `json:"effort,omitempty"`
			AgentMode      *string                     `json:"agent_mode,omitempty"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid send_prompt"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.Agent == "" || p.SessionID == "" || (strings.TrimSpace(p.Text) == "" && len(p.Attachments) == 0) {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and text or attachments are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, p.ProjectPath); rpcErr != nil {
			return nil, rpcErr, true
		}
		if rpcErr := d.validateSessionConfigPatch(p.Agent, p.PermissionMode, p.Model, p.Effort, p.AgentMode); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		resp, rpcErr := sp.SendPrompt(ctx, p.Agent, p.SessionID, p.Text, p.Attachments, runtime.ConfigPatch{
			PermissionMode: p.PermissionMode,
			Model:          p.Model,
			Effort:         p.Effort,
			AgentMode:      p.AgentMode,
		})
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		targetID := p.SessionID
		if resp != nil && strings.TrimSpace(resp.ReboundSessionID) != "" {
			targetID = strings.TrimSpace(resp.ReboundSessionID)
		}
		if d.state != nil {
			_ = d.state.MarkRemoteOrigin(p.Agent, targetID, true)
		}
		if resp == nil {
			resp = &protocol.SendPromptResponse{OK: true}
		}
		return resp, nil, true

	case protocol.ActionCreateSession:
		var p struct {
			Agent          string                      `json:"agent"`
			ProjectPath    string                      `json:"project_path"`
			Text           string                      `json:"text"`
			Attachments    []protocol.PromptAttachment `json:"attachments,omitempty"`
			PermissionMode *string                     `json:"permission_mode,omitempty"`
			Model          *string                     `json:"model,omitempty"`
			Effort         *string                     `json:"effort,omitempty"`
			AgentMode      *string                     `json:"agent_mode,omitempty"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid create_session"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.Agent == "" || p.ProjectPath == "" || (strings.TrimSpace(p.Text) == "" && len(p.Attachments) == 0) {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, project_path, and text or attachments are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, p.ProjectPath); rpcErr != nil {
			return nil, rpcErr, true
		}
		if rpcErr := d.validateSessionConfigPatch(p.Agent, p.PermissionMode, p.Model, p.Effort, p.AgentMode); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		sess, rpcErr := sp.CreateSession(ctx, p.Agent, p.ProjectPath, p.Text, p.Attachments, runtime.ConfigPatch{
			PermissionMode: p.PermissionMode,
			Model:          p.Model,
			Effort:         p.Effort,
			AgentMode:      p.AgentMode,
		})
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if d.state != nil && sess != nil && sess.SessionID != "" {
			_ = d.state.MarkRemoteOrigin(p.Agent, sess.SessionID, true)
		}
		return sess, nil, true

	case protocol.ActionAbortSession:
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid abort_session"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		if rpcErr := sp.AbortSession(ctx, p.Agent, p.SessionID); rpcErr != nil {
			return nil, rpcErr, true
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionCancelQueuedPrompt:
		var p protocol.QueuedPromptActionRequest
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid cancel_queued_prompt"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.QueueID = strings.TrimSpace(p.QueueID)
		if p.Agent == "" || p.SessionID == "" || p.QueueID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and queue_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.CancelQueuedPrompt(ctx, p.Agent, p.SessionID, p.QueueID)
		return res, rpcErr, true

	case protocol.ActionInsertQueuedPrompt:
		var p protocol.QueuedPromptActionRequest
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid insert_queued_prompt"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		p.QueueID = strings.TrimSpace(p.QueueID)
		if p.Agent == "" || p.SessionID == "" || p.QueueID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and queue_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.InsertQueuedPrompt(ctx, p.Agent, p.SessionID, p.QueueID)
		return res, rpcErr, true

	default:
		return nil, nil, false
	}
}

