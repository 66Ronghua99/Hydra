package client

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (tc *TunnelClient) dispatchCoworkerRosterRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionListCoworkers:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListCoworkersRequest](action, rawPayload, true)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if rpcErr := tc.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.ListCoworkers(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionGetCoworker:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.GetCoworkerRequest](action, rawPayload, false)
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
		resp, err := cw.GetCoworker(ctx, req)
		return coworkerReadResult(resp, err)

	default:
		return nil, nil, false
	}
}

func (tc *TunnelClient) dispatchCoworkerRosterWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionCreateCoworker:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.CreateCoworkerRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.Runtime.CLI = strings.TrimSpace(req.Runtime.CLI)
		if req.ID == "" || req.Runtime.CLI == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and runtime.cli are required")
		}
		if rpcErr := tc.validateCoworkerScopeAndCLI(req.Runtime.CLI, req.ScopeRoot); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s cli=%s", req.ID, req.Runtime.CLI))
			return nil, rpcErr, true
		}
		if rpcErr := tc.guard.ValidateModel(req.Runtime.CLI, req.Runtime.Model); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s model=%s", req.ID, req.Runtime.Model))
			return nil, rpcErr, true
		}
		if rpcErr := tc.guard.ValidateEffort(req.Runtime.Effort); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s invalid_effort", req.ID))
			return nil, rpcErr, true
		}
		if rpcErr := tc.guard.ValidateAgentMode(req.Runtime.CLI, req.Runtime.AgentMode); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s agent_mode=%s", req.ID, req.Runtime.AgentMode))
			return nil, rpcErr, true
		}
		resp, err := cw.CreateCoworker(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", resp.Coworker.Summary.ID, resp.Coworker.Summary.ScopeRoot))
		return resp, nil, true

	case protocol.ActionUpdateCoworker:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateCoworkerRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, fmt.Sprintf("id=%s scope_forbidden", req.ID)); rpcErr != nil {
			return nil, rpcErr, true
		}
		if req.Runtime != nil {
			if rpcErr := tc.guard.ValidateEffort(req.Runtime.Effort); rpcErr != nil {
				tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s invalid_effort", req.ID))
				return nil, rpcErr, true
			}
			req.Runtime.CLI = strings.TrimSpace(req.Runtime.CLI)
			cli := req.Runtime.CLI
			if cli == "" {
				existing, err := cw.GetCoworker(ctx, protocol.GetCoworkerRequest{
					ID:        req.ID,
					ScopeRoot: req.ScopeRoot,
				})
				if err != nil {
					return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
				}
				cli = strings.TrimSpace(existing.Coworker.Summary.Runtime.CLI)
				if cli == "" {
					return tc.coworkerWriteBadRequest(env.Action, fmt.Sprintf("id=%s missing_cli", req.ID), "runtime.cli is required")
				}
			}
			if rpcErr := tc.validateCoworkerScopeAndCLI(cli, ""); rpcErr != nil {
				tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s cli=%s", req.ID, cli))
				return nil, rpcErr, true
			}
			if rpcErr := tc.guard.ValidateModel(cli, req.Runtime.Model); rpcErr != nil {
				tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s model=%s", req.ID, req.Runtime.Model))
				return nil, rpcErr, true
			}
			if rpcErr := tc.guard.ValidateAgentMode(cli, req.Runtime.AgentMode); rpcErr != nil {
				tc.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s agent_mode=%s", req.ID, req.Runtime.AgentMode))
				return nil, rpcErr, true
			}
		}
		resp, err := cw.UpdateCoworker(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", resp.Coworker.Summary.ID, resp.Coworker.Summary.ScopeRoot))
		return resp, nil, true

	case protocol.ActionDeleteCoworker:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.DeleteCoworkerRequest](tc, env)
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
		resp, err := cw.DeleteCoworker(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", req.ID, req.ScopeRoot))
		return resp, nil, true

	case protocol.ActionTrustCoworker:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.TrustCoworkerRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.ConfigHash = strings.TrimSpace(req.ConfigHash)
		if req.ID == "" || req.ScopeRoot == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and scope_root are required")
		}
		if rpcErr := tc.validateCoworkerScopeAndCLI("", req.ScopeRoot); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", "id="+req.ID)
			return nil, rpcErr, true
		}
		resp, err := cw.TrustCoworker(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s trusted=%v", req.ID, req.Trusted))
		return resp, nil, true

	case protocol.ActionAIDraftCoworker:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.AIDraftCoworkerRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.Prompt = strings.TrimSpace(req.Prompt)
		req.CLI = strings.TrimSpace(req.CLI)
		req.Model = strings.TrimSpace(req.Model)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.Prompt == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_prompt", "prompt is required")
		}
		effectiveCLI := req.CLI
		if effectiveCLI == "" {
			effectiveCLI = "codex"
		}
		if rpcErr := tc.validateCoworkerScopeAndCLI(effectiveCLI, req.ScopeRoot); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", "cli="+effectiveCLI)
			return nil, rpcErr, true
		}
		if rpcErr := tc.guard.ValidateModel(effectiveCLI, req.Model); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", "model="+req.Model)
			return nil, rpcErr, true
		}
		if rpcErr := tc.guard.ValidateEffort(req.Effort); rpcErr != nil {
			tc.guard.RecordAudit(env.Action, "rejected", "invalid_effort")
			return nil, rpcErr, true
		}
		resp, err := cw.AIDraftCoworkerRPC(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "cli="+effectiveCLI, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s job=%s", effectiveCLI, resp.Job.JobID))
		return resp, nil, true

	case protocol.ActionCancelCoworkerDraft:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.CancelCoworkerDraftRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.JobID = strings.TrimSpace(req.JobID)
		if req.JobID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_job_id", "job_id is required")
		}
		resp, err := cw.CancelCoworkerDraftRPC(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "job="+req.JobID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", "job="+req.JobID)
		return resp, nil, true

	case protocol.ActionDismissCoworkerDraft:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.DismissCoworkerDraftRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.JobID = strings.TrimSpace(req.JobID)
		if req.JobID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_job_id", "job_id is required")
		}
		resp, err := cw.DismissCoworkerDraftRPC(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "job="+req.JobID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", "job="+req.JobID)
		return resp, nil, true

	default:
		return nil, nil, false
	}
}
