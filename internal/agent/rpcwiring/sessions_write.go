package rpcwiring

import (
	"context"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) registerSessionWriteHandlers(r client.WriteRegistrar) {
	client.RegisterTypedWrite(r, protocol.ActionTmuxSendKeys, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		PaneID string `json:"pane_id"`
		Key    string `json:"key"`
	}) (map[string]any, *protocol.RPCError) {
		paneID := strings.TrimSpace(p.PaneID)
		key := strings.TrimSpace(p.Key)
		if paneID == "" || key == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "pane_id and key are required"}
		}
		if err := tmux.ValidatePaneID(paneID); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		if rpcErr := d.verifyTmuxPaneAllowed(ctx, paneID); rpcErr != nil {
			return nil, rpcErr
		}
		if err := d.tmux.SendQuickKey(ctx, paneID, key); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		return map[string]any{"ok": true}, nil
	})

	client.RegisterTypedWrite(r, protocol.ActionSetSessionConfig, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Agent          string  `json:"agent"`
		SessionID      string  `json:"session_id"`
		ProjectPath    string  `json:"project_path"`
		PermissionMode *string `json:"permission_mode,omitempty"`
		Model          *string `json:"model,omitempty"`
		Effort         *string `json:"effort,omitempty"`
		AgentMode      *string `json:"agent_mode,omitempty"`
	}) (*protocol.SessionConfigState, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		projectPath := strings.TrimSpace(p.ProjectPath)
		if rpcErr := d.guard.ValidateCLIAndPath(agent, projectPath); rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.validateSessionConfigPatch(agent, p.PermissionMode, p.Model, p.Effort, p.AgentMode); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.SetSessionConfig(ctx, agent, sid, projectPath, runtime.ConfigPatch{
			PermissionMode: p.PermissionMode,
			Model:          p.Model,
			Effort:         p.Effort,
			AgentMode:      p.AgentMode,
		})
	})

	client.RegisterTypedWrite(r, protocol.ActionRespondInteraction, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Agent         string              `json:"agent"`
		SessionID     string              `json:"session_id"`
		InteractionID string              `json:"interaction_id"`
		Decision      string              `json:"decision,omitempty"`
		Answers       map[string][]string `json:"answers,omitempty"`
		CustomTexts   map[string]string   `json:"custom_texts,omitempty"`
	}) (map[string]any, *protocol.RPCError) {
		agent := strings.TrimSpace(p.Agent)
		sid := strings.TrimSpace(p.SessionID)
		iid := strings.TrimSpace(p.InteractionID)
		if agent == "" || sid == "" || iid == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and interaction_id are required"}
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, ""); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := sp.RespondInteraction(ctx, agent, sid, runtime.InteractionResponse{
			InteractionID: iid,
			Decision:      p.Decision,
			Answers:       p.Answers,
			CustomTexts:   p.CustomTexts,
		}); rpcErr != nil {
			return nil, rpcErr
		}
		return map[string]any{"ok": true}, nil
	})

	client.RegisterTypedWrite(r, protocol.ActionTakeoverNative, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Agent       string `json:"agent"`
		SessionID   string `json:"session_id"`
		ProjectPath string `json:"project_path"`
	}) (*protocol.SessionSummary, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		projectPath := strings.TrimSpace(p.ProjectPath)
		if rpcErr := d.guard.ValidateCLIAndPath(agent, projectPath); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.TakeoverNative(ctx, agent, sid, projectPath)
	})

	client.RegisterTypedWrite(r, protocol.ActionRewindSession, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p protocol.RewindSessionPayload) (*protocol.RewindSessionResponse, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		p.Agent, p.SessionID, p.RestoreCheckpointID = agent, sid, strings.TrimSpace(p.RestoreCheckpointID)
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.RewindSession(ctx, p)
	})

	client.RegisterTypedWrite(r, protocol.ActionForkSession, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p protocol.ForkSessionPayload) (*protocol.ForkSessionResponse, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		p.Agent, p.SessionID = agent, sid
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.ForkSession(ctx, p)
	})

	client.RegisterTypedWrite(r, protocol.ActionRenameSession, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p protocol.RenameSessionPayload) (*protocol.RenameSessionResponse, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, ""); rpcErr != nil {
			return nil, rpcErr
		}
		cleanedTitle, err := normalizeSessionCustomTitle(p.Title)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		if rpcErr := d.requireStateStore(); rpcErr != nil {
			return nil, rpcErr
		}
		if err := d.state.SetCustomTitle(agent, sid, cleanedTitle); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		emitted := false
		sp := d.sessionProvider()
		if notifier, ok := sp.(stateChangeNotifier); ok {
			emitted = notifier.NotifySessionStateChanged(ctx, agent, sid)
		}
		var summaryPtr *protocol.SessionSummary
		effectiveTitle := cleanedTitle
		if getter, ok := sp.(sessionSummaryGetter); ok {
			if sum, found := getter.GetSessionSummary(agent, sid); found {
				summaryPtr = &sum
				effectiveTitle = sum.Title
			}
		}
		if !emitted {
			_ = d.EmitEvent(ctx, "session.updated", map[string]any{
				"agent_type": agent,
				"session_id": sid,
				"title":      effectiveTitle,
			})
		}
		return &protocol.RenameSessionResponse{
			OK:          true,
			Title:       effectiveTitle,
			CustomTitle: cleanedTitle,
			Summary:     summaryPtr,
		}, nil
	})

	client.RegisterTypedWrite(r, protocol.ActionSendPrompt, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Agent          string                      `json:"agent"`
		SessionID      string                      `json:"session_id"`
		ProjectPath    string                      `json:"project_path"`
		Text           string                      `json:"text"`
		Attachments    []protocol.PromptAttachment `json:"attachments,omitempty"`
		PermissionMode *string                     `json:"permission_mode,omitempty"`
		Model          *string                     `json:"model,omitempty"`
		Effort         *string                     `json:"effort,omitempty"`
		AgentMode      *string                     `json:"agent_mode,omitempty"`
	}) (*protocol.SendPromptResponse, *protocol.RPCError) {
		agent := strings.TrimSpace(p.Agent)
		sid := strings.TrimSpace(p.SessionID)
		projectPath := strings.TrimSpace(p.ProjectPath)
		if agent == "" || sid == "" || (strings.TrimSpace(p.Text) == "" && len(p.Attachments) == 0) {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and text or attachments are required"}
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, projectPath); rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.validateSessionConfigPatch(agent, p.PermissionMode, p.Model, p.Effort, p.AgentMode); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := sp.SendPrompt(ctx, agent, sid, p.Text, p.Attachments, runtime.ConfigPatch{
			PermissionMode: p.PermissionMode,
			Model:          p.Model,
			Effort:         p.Effort,
			AgentMode:      p.AgentMode,
		})
		if rpcErr != nil {
			return nil, rpcErr
		}
		targetID := sid
		if resp != nil && strings.TrimSpace(resp.ReboundSessionID) != "" {
			targetID = strings.TrimSpace(resp.ReboundSessionID)
		}
		if d.state != nil {
			_ = d.state.MarkRemoteOrigin(agent, targetID, true)
		}
		if resp == nil {
			resp = &protocol.SendPromptResponse{OK: true}
		}
		return resp, nil
	})

	client.RegisterTypedWrite(r, protocol.ActionCreateSession, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Agent          string                      `json:"agent"`
		ProjectPath    string                      `json:"project_path"`
		Text           string                      `json:"text"`
		Attachments    []protocol.PromptAttachment `json:"attachments,omitempty"`
		PermissionMode *string                     `json:"permission_mode,omitempty"`
		Model          *string                     `json:"model,omitempty"`
		Effort         *string                     `json:"effort,omitempty"`
		AgentMode      *string                     `json:"agent_mode,omitempty"`
	}) (*protocol.SessionSummary, *protocol.RPCError) {
		agent := strings.TrimSpace(p.Agent)
		projectPath := strings.TrimSpace(p.ProjectPath)
		if agent == "" || projectPath == "" || (strings.TrimSpace(p.Text) == "" && len(p.Attachments) == 0) {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, project_path, and text or attachments are required"}
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, projectPath); rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.validateSessionConfigPatch(agent, p.PermissionMode, p.Model, p.Effort, p.AgentMode); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		sess, rpcErr := sp.CreateSession(ctx, agent, projectPath, p.Text, p.Attachments, runtime.ConfigPatch{
			PermissionMode: p.PermissionMode,
			Model:          p.Model,
			Effort:         p.Effort,
			AgentMode:      p.AgentMode,
		})
		if rpcErr != nil {
			return nil, rpcErr
		}
		if d.state != nil && sess != nil && sess.SessionID != "" {
			_ = d.state.MarkRemoteOrigin(agent, sess.SessionID, true)
		}
		return sess, nil
	})

	client.RegisterTypedWrite(r, protocol.ActionAbortSession, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
	}) (map[string]any, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, ""); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := sp.AbortSession(ctx, agent, sid); rpcErr != nil {
			return nil, rpcErr
		}
		return map[string]any{"ok": true}, nil
	})

	registerQueuedPromptAction := func(action string, fn func(client.SessionProvider, context.Context, string, string, string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError)) {
		client.RegisterTypedWrite(r, action, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p protocol.QueuedPromptActionRequest) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) {
			agent := strings.TrimSpace(p.Agent)
			sid := strings.TrimSpace(p.SessionID)
			qid := strings.TrimSpace(p.QueueID)
			if agent == "" || sid == "" || qid == "" {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and queue_id are required"}
			}
			if rpcErr := d.guard.ValidateCLIAndPath(agent, ""); rpcErr != nil {
				return nil, rpcErr
			}
			sp, rpcErr := d.requireSessionProvider()
			if rpcErr != nil {
				return nil, rpcErr
			}
			return fn(sp, ctx, agent, sid, qid)
		})
	}
	registerQueuedPromptAction(protocol.ActionCancelQueuedPrompt, func(sp client.SessionProvider, ctx context.Context, a, s, q string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) {
		return sp.CancelQueuedPrompt(ctx, a, s, q)
	})
	registerQueuedPromptAction(protocol.ActionInsertQueuedPrompt, func(sp client.SessionProvider, ctx context.Context, a, s, q string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) {
		return sp.InsertQueuedPrompt(ctx, a, s, q)
	})
}
