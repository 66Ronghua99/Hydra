package client

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (tc *TunnelClient) dispatchCoworkerSkillsSetupRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionListCoworkerSkills:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListCoworkerSkillsRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id is required"}, true
		}
		if rpcErr := tc.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.ListCoworkerSkills(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionGetCoworkerSkill:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.GetCoworkerSkillRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.SkillName = strings.TrimSpace(req.SkillName)
		req.RelPath = strings.TrimSpace(req.RelPath)
		if req.ID == "" || req.SkillName == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id and skill_name are required"}, true
		}
		if rpcErr := tc.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.GetCoworkerSkill(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionGetCoworkerSetupSession:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.GetCoworkerSetupSessionRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id is required"}, true
		}
		if rpcErr := tc.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.GetCoworkerSetupSession(ctx, req)
		return coworkerReadResult(resp, err)

	default:
		return nil, nil, false
	}
}

func (tc *TunnelClient) dispatchCoworkerSkillsSetupWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionDeleteCoworkerSkill:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.DeleteCoworkerSkillRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.SkillName = strings.TrimSpace(req.SkillName)
		if req.ID == "" || req.SkillName == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and skill_name are required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, fmt.Sprintf("id=%s skill=%s", req.ID, req.SkillName)); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.DeleteCoworkerSkill(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("id=%s skill=%s", req.ID, req.SkillName), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s skill=%s", req.ID, req.SkillName))
		return resp, nil, true

	case protocol.ActionStartCoworkerSetupSession:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.StartCoworkerSetupSessionRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.Prompt = strings.TrimSpace(req.Prompt)
		if req.ID == "" || req.Prompt == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and prompt are required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.StartCoworkerSetupSession(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s setup_id=%s", req.ID, resp.Session.SetupID))
		return resp, nil, true

	case protocol.ActionSendCoworkerSetupPrompt:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.SendCoworkerSetupPromptRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.Prompt = strings.TrimSpace(req.Prompt)
		if req.ID == "" || req.Prompt == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and prompt are required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.SendCoworkerSetupPrompt(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s setup_id=%s", req.ID, resp.Session.SetupID))
		return resp, nil, true

	case protocol.ActionRespondCoworkerSetupInteraction:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.RespondCoworkerSetupInteractionRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.InteractionID = strings.TrimSpace(req.InteractionID)
		if req.ID == "" || req.InteractionID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and interaction_id are required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.RespondCoworkerSetupInteraction(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("id=%s interaction=%s", req.ID, req.InteractionID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s interaction=%s", req.ID, req.InteractionID))
		return resp, nil, true

	case protocol.ActionAbortCoworkerSetupTurn:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.AbortCoworkerSetupTurnRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.AbortCoworkerSetupTurn(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s setup_id=%s", req.ID, resp.Session.SetupID))
		return resp, nil, true

	case protocol.ActionCloseCoworkerSetupSession:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.CloseCoworkerSetupSessionRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.CloseCoworkerSetupSession(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", req.ID, req.ScopeRoot))
		return resp, nil, true

	default:
		return nil, nil, false
	}
}
