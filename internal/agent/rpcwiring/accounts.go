package rpcwiring

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/accounts"
	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// AccountsService abstracts local CLI multi-account management (implemented by *accounts.Manager).
type AccountsService interface {
	List(ctx context.Context, cli string) (*protocol.ListCLIAccountsResponse, error)
	StartLogin(ctx context.Context, req protocol.StartCLILoginRequest) (*protocol.StartCLILoginResponse, error)
	SubmitLoginCode(ctx context.Context, req protocol.SubmitCLILoginCodeRequest) (*protocol.SubmitCLILoginCodeResponse, error)
	CancelLogin(ctx context.Context, req protocol.CancelCLILoginRequest) (*protocol.CancelCLILoginResponse, error)
	GetLoginStatus(ctx context.Context, req protocol.GetCLILoginStatusRequest) (*protocol.GetCLILoginStatusResponse, error)
	Switch(ctx context.Context, req protocol.SwitchCLIAccountRequest) (*protocol.SwitchCLIAccountResponse, error)
	Refresh(ctx context.Context, req protocol.RefreshCLIAccountRequest) (*protocol.RefreshCLIAccountResponse, error)
	Update(ctx context.Context, req protocol.UpdateCLIAccountRequest) (*protocol.UpdateCLIAccountResponse, error)
	Delete(ctx context.Context, req protocol.DeleteCLIAccountRequest) (*protocol.DeleteCLIAccountResponse, error)
}

func mapAccountError(err error, extraSecrets ...string) *protocol.RPCError {
	if err == nil {
		return nil
	}
	var rpcErr *protocol.RPCError
	if errors.As(err, &rpcErr) {
		return &protocol.RPCError{
			Code:    rpcErr.Code,
			Message: accounts.RedactSecrets(rpcErr.Message, extraSecrets...),
		}
	}
	safeMsg := accounts.RedactSecrets(err.Error(), extraSecrets...)
	switch {
	case errors.Is(err, accounts.ErrNotFound):
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: safeMsg}
	case errors.Is(err, accounts.ErrDisabled),
		errors.Is(err, accounts.ErrRemoteLoginDisabled),
		errors.Is(err, accounts.ErrUnsupportedCLI),
		errors.Is(err, accounts.ErrInvalidInput),
		errors.Is(err, accounts.ErrConflict),
		errors.Is(err, accounts.ErrActiveAccountDelete):
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: safeMsg}
	default:
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: safeMsg}
	}
}

func registerAccountRead[Req, Resp any](
	d *Dispatcher,
	r client.ReadRegistrar,
	action string,
	optional bool,
	fn func(ctx context.Context, am AccountsService, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterRead(action, 0, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		am := d.accountsManager()
		if am == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "cli account manager not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](action, raw, optional)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, am, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

func registerAccountWrite[Req, Resp any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterSignedWrite(action, timeout, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		am := d.accountsManager()
		if am == nil {
			d.guard.RecordAudit(env.Action, "rejected", "accounts_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "cli account manager not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](env.Action, env.Payload, false)
		if rpcErr != nil {
			d.guard.RecordAudit(env.Action, "failed", "invalid_payload")
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, am, env, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

func (d *Dispatcher) validateAccountCLI(action, cli string) *protocol.RPCError {
	if rpcErr := d.guard.ValidateCLIAndPath(cli, ""); rpcErr != nil {
		d.guard.RecordAudit(action, "rejected", "cli="+cli)
		return rpcErr
	}
	return nil
}

func (d *Dispatcher) auditAccountError(action, detailPrefix string, err error, extraSecrets ...string) *protocol.RPCError {
	rpcErr := mapAccountError(err, extraSecrets...)
	d.guard.RecordAudit(action, "failed", fmt.Sprintf("%s err=%s", detailPrefix, rpcErr.Code))
	return rpcErr
}

func (d *Dispatcher) registerAccountHandlers(tc *client.TunnelClient) {
	registerAccountRead(d, tc, protocol.ActionListCLIAccounts, true, func(ctx context.Context, am AccountsService, req protocol.ListCLIAccountsRequest) (*protocol.ListCLIAccountsResponse, *protocol.RPCError) {
		req.CLI = strings.TrimSpace(req.CLI)
		if req.CLI != "" && d.guard != nil {
			if rpcErr := d.guard.ValidateCLIAndPath(req.CLI, ""); rpcErr != nil {
				return nil, rpcErr
			}
		}
		resp, err := am.List(ctx, req.CLI)
		if err != nil {
			return nil, mapAccountError(err)
		}
		if d.guard != nil && resp != nil && req.CLI == "" {
			filtered := make([]protocol.CLIAccountCLIStatus, 0, len(resp.CLIs))
			for _, item := range resp.CLIs {
				if d.guard.ValidateCLIAndPath(item.CLI, "") == nil {
					filtered = append(filtered, item)
				}
			}
			resp.CLIs = filtered
		}
		return resp, nil
	})

	registerAccountRead(d, tc, protocol.ActionGetCLILoginStatus, false, func(ctx context.Context, am AccountsService, req protocol.GetCLILoginStatusRequest) (*protocol.GetCLILoginStatusResponse, *protocol.RPCError) {
		req.FlowID = strings.TrimSpace(req.FlowID)
		if req.FlowID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "flow_id is required"}
		}
		resp, err := am.GetLoginStatus(ctx, req)
		if err != nil {
			return nil, mapAccountError(err)
		}
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionStartCLILogin, 0, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.StartCLILoginRequest) (*protocol.StartCLILoginResponse, *protocol.RPCError) {
		req.CLI, req.Label, req.AccountID = strings.TrimSpace(req.CLI), strings.TrimSpace(req.Label), strings.TrimSpace(req.AccountID)
		if req.CLI == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_cli", "cli is required")
		}
		if rpcErr := d.validateAccountCLI(env.Action, req.CLI); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := am.StartLogin(ctx, req)
		if err != nil {
			return nil, d.auditAccountError(env.Action, "cli="+req.CLI, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s flow_id=%s", req.CLI, resp.Flow.FlowID))
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionSubmitCLILoginCode, 0, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.SubmitCLILoginCodeRequest) (*protocol.SubmitCLILoginCodeResponse, *protocol.RPCError) {
		req.FlowID = strings.TrimSpace(req.FlowID)
		if req.FlowID == "" || strings.TrimSpace(req.Code) == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "flow_id and code are required")
		}
		resp, err := am.SubmitLoginCode(ctx, req)
		if err != nil {
			// Strictly scrub req.Code from any error message and never log it in audit!
			return nil, d.auditAccountError(env.Action, "flow_id="+req.FlowID, err, req.Code)
		}
		d.guard.RecordAudit(env.Action, "ok", "flow_id="+req.FlowID)
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionCancelCLILogin, 0, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.CancelCLILoginRequest) (*protocol.CancelCLILoginResponse, *protocol.RPCError) {
		req.FlowID = strings.TrimSpace(req.FlowID)
		if req.FlowID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_flow_id", "flow_id is required")
		}
		resp, err := am.CancelLogin(ctx, req)
		if err != nil {
			return nil, d.auditAccountError(env.Action, "flow_id="+req.FlowID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "flow_id="+req.FlowID)
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionSwitchCLIAccount, 0, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.SwitchCLIAccountRequest) (*protocol.SwitchCLIAccountResponse, *protocol.RPCError) {
		req.CLI, req.AccountID = strings.TrimSpace(req.CLI), strings.TrimSpace(req.AccountID)
		if req.CLI == "" || req.AccountID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "cli and account_id are required")
		}
		if rpcErr := d.validateAccountCLI(env.Action, req.CLI); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := am.Switch(ctx, req)
		if err != nil {
			return nil, d.auditAccountError(env.Action, fmt.Sprintf("cli=%s account_id=%s", req.CLI, req.AccountID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s account_id=%s recycled=%v", req.CLI, req.AccountID, resp.RuntimeRecycled))
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionRefreshCLIAccount, refreshAccountTimeout, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.RefreshCLIAccountRequest) (*protocol.RefreshCLIAccountResponse, *protocol.RPCError) {
		req.CLI, req.AccountID = strings.TrimSpace(req.CLI), strings.TrimSpace(req.AccountID)
		if req.CLI == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_cli", "cli is required")
		}
		if rpcErr := d.validateAccountCLI(env.Action, req.CLI); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := am.Refresh(ctx, req)
		if err != nil {
			return nil, d.auditAccountError(env.Action, fmt.Sprintf("cli=%s account_id=%s", req.CLI, req.AccountID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s account_id=%s", req.CLI, req.AccountID))
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionUpdateCLIAccount, 0, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.UpdateCLIAccountRequest) (*protocol.UpdateCLIAccountResponse, *protocol.RPCError) {
		req.CLI, req.AccountID = strings.TrimSpace(req.CLI), strings.TrimSpace(req.AccountID)
		if req.CLI == "" || req.AccountID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "cli and account_id are required")
		}
		if rpcErr := d.validateAccountCLI(env.Action, req.CLI); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := am.Update(ctx, req)
		if err != nil {
			return nil, d.auditAccountError(env.Action, fmt.Sprintf("cli=%s account_id=%s", req.CLI, req.AccountID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s account_id=%s", req.CLI, req.AccountID))
		return resp, nil
	})

	registerAccountWrite(d, tc, protocol.ActionDeleteCLIAccount, 0, func(ctx context.Context, am AccountsService, env protocol.SignedWriteEnvelope, req protocol.DeleteCLIAccountRequest) (*protocol.DeleteCLIAccountResponse, *protocol.RPCError) {
		req.CLI, req.AccountID = strings.TrimSpace(req.CLI), strings.TrimSpace(req.AccountID)
		if req.CLI == "" || req.AccountID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "cli and account_id are required")
		}
		if rpcErr := d.validateAccountCLI(env.Action, req.CLI); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := am.Delete(ctx, req)
		if err != nil {
			return nil, d.auditAccountError(env.Action, fmt.Sprintf("cli=%s account_id=%s", req.CLI, req.AccountID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("cli=%s account_id=%s force=%v", req.CLI, req.AccountID, req.Force))
		return resp, nil
	})
}
