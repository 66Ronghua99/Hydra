package rpcwiring

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) registerCoworkerRosterHandlers(tc *client.TunnelClient) {
	registerCoworkerRead(d, tc, protocol.ActionListCoworkers, true, func(ctx context.Context, cw CoworkerService, req protocol.ListCoworkersRequest) (*protocol.ListCoworkersResponse, *protocol.RPCError) {
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.ListCoworkers(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionGetCoworker, false, func(ctx context.Context, cw CoworkerService, req protocol.GetCoworkerRequest) (*protocol.GetCoworkerResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "id is required"}
		}
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.GetCoworker(ctx, req))
	})

	registerCoworkerWrite(d, tc, protocol.ActionCreateCoworker, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.CreateCoworkerRequest) (*protocol.CreateCoworkerResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.Runtime.CLI = strings.TrimSpace(req.Runtime.CLI)
		if req.ID == "" || req.Runtime.CLI == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and runtime.cli are required")
		}
		if rpcErr := d.validateCoworkerScopeAndCLI(req.Runtime.CLI, req.ScopeRoot); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s cli=%s", req.ID, req.Runtime.CLI))
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateModel(req.Runtime.CLI, req.Runtime.Model); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s model=%s", req.ID, req.Runtime.Model))
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateEffort(req.Runtime.Effort); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s invalid_effort", req.ID))
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateAgentMode(req.Runtime.CLI, req.Runtime.AgentMode); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s agent_mode=%s", req.ID, req.Runtime.AgentMode))
			return nil, rpcErr
		}
		resp, err := cw.CreateCoworker(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", resp.Coworker.Summary.ID, resp.Coworker.Summary.ScopeRoot))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateCoworker, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateCoworkerRequest) (*protocol.UpdateCoworkerResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, fmt.Sprintf("id=%s scope_forbidden", req.ID)); rpcErr != nil {
			return nil, rpcErr
		}
		if req.Runtime != nil {
			if rpcErr := d.guard.ValidateEffort(req.Runtime.Effort); rpcErr != nil {
				d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s invalid_effort", req.ID))
				return nil, rpcErr
			}
			req.Runtime.CLI = strings.TrimSpace(req.Runtime.CLI)
			cli := req.Runtime.CLI
			if cli == "" {
				existing, err := cw.GetCoworker(ctx, protocol.GetCoworkerRequest{ID: req.ID, ScopeRoot: req.ScopeRoot})
				if err != nil {
					return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
				}
				cli = strings.TrimSpace(existing.Coworker.Summary.Runtime.CLI)
				if cli == "" {
					return nil, d.coworkerWriteBadRequest(env.Action, fmt.Sprintf("id=%s missing_cli", req.ID), "runtime.cli is required")
				}
			}
			if rpcErr := d.validateCoworkerScopeAndCLI(cli, ""); rpcErr != nil {
				d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s cli=%s", req.ID, cli))
				return nil, rpcErr
			}
			if rpcErr := d.guard.ValidateModel(cli, req.Runtime.Model); rpcErr != nil {
				d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s model=%s", req.ID, req.Runtime.Model))
				return nil, rpcErr
			}
			if rpcErr := d.guard.ValidateAgentMode(cli, req.Runtime.AgentMode); rpcErr != nil {
				d.guard.RecordAudit(env.Action, "rejected", fmt.Sprintf("id=%s agent_mode=%s", req.ID, req.Runtime.AgentMode))
				return nil, rpcErr
			}
		}
		resp, err := cw.UpdateCoworker(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", resp.Coworker.Summary.ID, resp.Coworker.Summary.ScopeRoot))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionDeleteCoworker, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DeleteCoworkerRequest) (*protocol.DeleteCoworkerResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.ID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_id", "id is required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, "id="+req.ID); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.DeleteCoworker(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s scope=%s", req.ID, req.ScopeRoot))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionTrustCoworker, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.TrustCoworkerRequest) (*protocol.TrustCoworkerResponse, *protocol.RPCError) {
		req.ID = strings.TrimSpace(req.ID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		req.ConfigHash = strings.TrimSpace(req.ConfigHash)
		if req.ID == "" || req.ScopeRoot == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "id and scope_root are required")
		}
		if rpcErr := d.validateCoworkerScopeAndCLI("", req.ScopeRoot); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", "id="+req.ID)
			return nil, rpcErr
		}
		resp, err := cw.TrustCoworker(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "id="+req.ID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("id=%s trusted=%v", req.ID, req.Trusted))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionAIDraftCoworker, aiDraftTimeout, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.AIDraftCoworkerRequest) (*protocol.AIDraftCoworkerResponse, *protocol.RPCError) {
		req.Prompt = strings.TrimSpace(req.Prompt)
		req.CLI = strings.TrimSpace(req.CLI)
		req.Model = strings.TrimSpace(req.Model)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.Prompt == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_prompt", "prompt is required")
		}
		effectiveCLI := req.CLI
		if effectiveCLI == "" {
			effectiveCLI = "codex"
		}
		if rpcErr := d.validateCoworkerScopeAndCLI(effectiveCLI, req.ScopeRoot); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", "cli="+effectiveCLI)
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateModel(effectiveCLI, req.Model); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", "model="+req.Model)
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateEffort(req.Effort); rpcErr != nil {
			d.guard.RecordAudit(env.Action, "rejected", "invalid_effort")
			return nil, rpcErr
		}
		resp, err := cw.AIDraftCoworkerRPC(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "cli="+effectiveCLI, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s job=%s", effectiveCLI, resp.Job.JobID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionCancelCoworkerDraft, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.CancelCoworkerDraftRequest) (*protocol.CancelCoworkerDraftResponse, *protocol.RPCError) {
		req.JobID = strings.TrimSpace(req.JobID)
		if req.JobID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_job_id", "job_id is required")
		}
		resp, err := cw.CancelCoworkerDraftRPC(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "job="+req.JobID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "job="+req.JobID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionDismissCoworkerDraft, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DismissCoworkerDraftRequest) (*protocol.DismissCoworkerDraftResponse, *protocol.RPCError) {
		req.JobID = strings.TrimSpace(req.JobID)
		if req.JobID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_job_id", "job_id is required")
		}
		resp, err := cw.DismissCoworkerDraftRPC(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "job="+req.JobID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "job="+req.JobID)
		return resp, nil
	})
}
