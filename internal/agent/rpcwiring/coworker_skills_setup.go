package rpcwiring

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) registerCoworkerSkillsSetupHandlers(tc *client.TunnelClient) {
	registerCoworkerRead(d, tc, protocol.ActionListCoworkerSkills, false, func(ctx context.Context, cw CoworkerService, req protocol.ListCoworkerSkillsRequest) (*protocol.ListCoworkerSkillsResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id is required"}
		}
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.ListCoworkerSkills(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionGetCoworkerSkill, false, func(ctx context.Context, cw CoworkerService, req protocol.GetCoworkerSkillRequest) (*protocol.GetCoworkerSkillResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.SkillName = strings.TrimSpace(req.SkillName)
		req.RelPath = strings.TrimSpace(req.RelPath)
		if req.ID == "" || req.SkillName == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id and skill_name are required"}
		}
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.GetCoworkerSkill(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionGetCoworkerSetupSession, false, func(ctx context.Context, cw CoworkerService, req protocol.GetCoworkerSetupSessionRequest) (*protocol.GetCoworkerSetupSessionResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id is required"}
		}
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.GetCoworkerSetupSession(ctx, req))
	})

	registerCoworkerWrite(d, tc, protocol.ActionDeleteCoworkerSkill, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DeleteCoworkerSkillRequest) (*protocol.DeleteCoworkerSkillResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.SkillName = strings.TrimSpace(req.SkillName)
		if req.ID == "" || req.SkillName == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and skill_name are required")
		}
		auditPrefix := fmt.Sprintf("id=%s skill=%s", req.ID, req.SkillName)
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, auditPrefix); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.DeleteCoworkerSkill(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionStartCoworkerSetupSession, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.StartCoworkerSetupSessionRequest) (*protocol.StartCoworkerSetupSessionResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.Prompt = strings.TrimSpace(req.Prompt)
		if req.ID == "" || req.Prompt == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and prompt are required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.StartCoworkerSetupSession(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s setup_id=%s", req.ID, resp.Session.SetupID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionSendCoworkerSetupPrompt, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.SendCoworkerSetupPromptRequest) (*protocol.SendCoworkerSetupPromptResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.Prompt = strings.TrimSpace(req.Prompt)
		if req.ID == "" || req.Prompt == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and prompt are required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.SendCoworkerSetupPrompt(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s setup_id=%s", req.ID, resp.Session.SetupID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionRespondCoworkerSetupInteraction, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.RespondCoworkerSetupInteractionRequest) (*protocol.RespondCoworkerSetupInteractionResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.InteractionID = strings.TrimSpace(req.InteractionID)
		if req.ID == "" || req.InteractionID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and interaction_id are required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr
		}
		auditPrefix := fmt.Sprintf("id=%s interaction=%s", req.ID, req.InteractionID)
		resp, err := cw.RespondCoworkerSetupInteraction(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionAbortCoworkerSetupTurn, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.AbortCoworkerSetupTurnRequest) (*protocol.AbortCoworkerSetupTurnResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.AbortCoworkerSetupTurn(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s setup_id=%s", req.ID, resp.Session.SetupID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionCloseCoworkerSetupSession, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.CloseCoworkerSetupSessionRequest) (*protocol.CloseCoworkerSetupSessionResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.CloseCoworkerSetupSession(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", req.ID, req.ScopeRoot))
		return resp, nil
	})
}
