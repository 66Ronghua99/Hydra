package rpcwiring

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CoworkerService abstracts Coworker blueprint & Workroom RPC operations
// (implemented by *coworker.Manager).
type CoworkerService interface {
	// Read RPCs (14)
	ListCoworkers(ctx context.Context, req protocol.ListCoworkersRequest) (*protocol.ListCoworkersResponse, error)
	GetCoworker(ctx context.Context, req protocol.GetCoworkerRequest) (*protocol.GetCoworkerResponse, error)
	ListCoworkerSkills(ctx context.Context, req protocol.ListCoworkerSkillsRequest) (*protocol.ListCoworkerSkillsResponse, error)
	GetCoworkerSkill(ctx context.Context, req protocol.GetCoworkerSkillRequest) (*protocol.GetCoworkerSkillResponse, error)
	GetCoworkerSetupSession(ctx context.Context, req protocol.GetCoworkerSetupSessionRequest) (*protocol.GetCoworkerSetupSessionResponse, error)
	ListWorkrooms(ctx context.Context, req protocol.ListWorkroomsRequest) (*protocol.ListWorkroomsResponse, error)
	GetWorkroom(ctx context.Context, req protocol.GetWorkroomRequest) (*protocol.GetWorkroomResponse, error)
	GetWorkroomMemory(ctx context.Context, req protocol.GetWorkroomMemoryRequest) (*protocol.GetWorkroomMemoryResponse, error)
	ListMemoryCandidates(ctx context.Context, req protocol.ListMemoryCandidatesRequest) (*protocol.ListMemoryCandidatesResponse, error)
	ListMemoryRevisions(ctx context.Context, req protocol.ListMemoryRevisionsRequest) (*protocol.ListMemoryRevisionsResponse, error)
	ListWorkroomSchedules(ctx context.Context, req protocol.ListWorkroomSchedulesRequest) (*protocol.ListWorkroomSchedulesResponse, error)
	ListCoworkerGroups(ctx context.Context, req protocol.ListCoworkerGroupsRequest) (*protocol.ListCoworkerGroupsResponse, error)
	GetCoworkerGroup(ctx context.Context, req protocol.GetCoworkerGroupRequest) (*protocol.GetCoworkerGroupResponse, error)
	PreviewWorkroomGroupSync(ctx context.Context, req protocol.PreviewWorkroomGroupSyncRequest) (*protocol.PreviewWorkroomGroupSyncResponse, error)

	// Signed Write RPCs (46)
	CreateCoworker(ctx context.Context, req protocol.CreateCoworkerRequest) (*protocol.CreateCoworkerResponse, error)
	UpdateCoworker(ctx context.Context, req protocol.UpdateCoworkerRequest) (*protocol.UpdateCoworkerResponse, error)
	DeleteCoworker(ctx context.Context, req protocol.DeleteCoworkerRequest) (*protocol.DeleteCoworkerResponse, error)
	DeleteCoworkerSkill(ctx context.Context, req protocol.DeleteCoworkerSkillRequest) (*protocol.DeleteCoworkerSkillResponse, error)
	StartCoworkerSetupSession(ctx context.Context, req protocol.StartCoworkerSetupSessionRequest) (*protocol.StartCoworkerSetupSessionResponse, error)
	SendCoworkerSetupPrompt(ctx context.Context, req protocol.SendCoworkerSetupPromptRequest) (*protocol.SendCoworkerSetupPromptResponse, error)
	RespondCoworkerSetupInteraction(ctx context.Context, req protocol.RespondCoworkerSetupInteractionRequest) (*protocol.RespondCoworkerSetupInteractionResponse, error)
	AbortCoworkerSetupTurn(ctx context.Context, req protocol.AbortCoworkerSetupTurnRequest) (*protocol.AbortCoworkerSetupTurnResponse, error)
	CloseCoworkerSetupSession(ctx context.Context, req protocol.CloseCoworkerSetupSessionRequest) (*protocol.CloseCoworkerSetupSessionResponse, error)
	TrustCoworker(ctx context.Context, req protocol.TrustCoworkerRequest) (*protocol.TrustCoworkerResponse, error)
	AIDraftCoworkerRPC(ctx context.Context, req protocol.AIDraftCoworkerRequest) (*protocol.AIDraftCoworkerResponse, error)
	CancelCoworkerDraftRPC(ctx context.Context, req protocol.CancelCoworkerDraftRequest) (*protocol.CancelCoworkerDraftResponse, error)
	DismissCoworkerDraftRPC(ctx context.Context, req protocol.DismissCoworkerDraftRequest) (*protocol.DismissCoworkerDraftResponse, error)
	CreateWorkroom(ctx context.Context, req protocol.CreateWorkroomRequest) (*protocol.CreateWorkroomResponse, error)
	UpdateWorkroom(ctx context.Context, req protocol.UpdateWorkroomRequest) (*protocol.UpdateWorkroomResponse, error)
	PostWorkroomMessage(ctx context.Context, req protocol.PostWorkroomMessageRequest) (*protocol.PostWorkroomMessageResponse, error)
	EditWorkroomMessage(ctx context.Context, req protocol.EditWorkroomMessageRequest) (*protocol.EditWorkroomMessageResponse, error)
	WithdrawWorkroomMessage(ctx context.Context, req protocol.WithdrawWorkroomMessageRequest) (*protocol.WithdrawWorkroomMessageResponse, error)
	PauseWorkroom(ctx context.Context, req protocol.PauseWorkroomRequest) (*protocol.PauseWorkroomResponse, error)
	ResumeWorkroom(ctx context.Context, req protocol.ResumeWorkroomRequest) (*protocol.ResumeWorkroomResponse, error)
	AcknowledgeWorkroom(ctx context.Context, req protocol.AcknowledgeWorkroomRequest) (*protocol.AcknowledgeWorkroomResponse, error)
	ArchiveWorkroom(ctx context.Context, req protocol.ArchiveWorkroomRequest) (*protocol.ArchiveWorkroomResponse, error)
	UnarchiveWorkroom(ctx context.Context, req protocol.UnarchiveWorkroomRequest) (*protocol.UnarchiveWorkroomResponse, error)
	DeleteWorkroomRPC(ctx context.Context, req protocol.DeleteWorkroomRequest) (*protocol.DeleteWorkroomResponse, error)
	InviteWorkroomMember(ctx context.Context, req protocol.InviteWorkroomMemberRequest) (*protocol.InviteWorkroomMemberResponse, error)
	RemoveWorkroomMember(ctx context.Context, req protocol.RemoveWorkroomMemberRequest) (*protocol.RemoveWorkroomMemberResponse, error)
	UpdateWorkroomMemberAccess(ctx context.Context, req protocol.UpdateWorkroomMemberAccessRequest) (*protocol.UpdateWorkroomMemberAccessResponse, error)
	SetWorkroomLead(ctx context.Context, req protocol.SetWorkroomLeadRequest) (*protocol.SetWorkroomLeadResponse, error)
	RefreshWorkroomMember(ctx context.Context, req protocol.RefreshWorkroomMemberRequest) (*protocol.RefreshWorkroomMemberResponse, error)
	RefreshWorkroomAll(ctx context.Context, req protocol.RefreshWorkroomAllRequest) (*protocol.RefreshWorkroomAllResponse, error)
	AbortWorkroomMember(ctx context.Context, req protocol.AbortWorkroomMemberRequest) (*protocol.AbortWorkroomMemberResponse, error)
	UpdateWorkroomMemory(ctx context.Context, req protocol.UpdateWorkroomMemoryRequest) (*protocol.UpdateWorkroomMemoryResponse, error)
	PromoteMemoryCandidate(ctx context.Context, req protocol.PromoteMemoryCandidateRequest) (*protocol.PromoteMemoryCandidateResponse, error)
	DismissMemoryCandidate(ctx context.Context, req protocol.DismissMemoryCandidateRequest) (*protocol.DismissMemoryCandidateResponse, error)
	RollbackMemoryRevision(ctx context.Context, req protocol.RollbackMemoryRevisionRequest) (*protocol.RollbackMemoryRevisionResponse, error)
	CreateWorkroomSchedule(ctx context.Context, req protocol.CreateWorkroomScheduleRequest) (*protocol.CreateWorkroomScheduleResponse, error)
	UpdateWorkroomSchedule(ctx context.Context, req protocol.UpdateWorkroomScheduleRequest) (*protocol.UpdateWorkroomScheduleResponse, error)
	DeleteWorkroomSchedule(ctx context.Context, req protocol.DeleteWorkroomScheduleRequest) (*protocol.DeleteWorkroomScheduleResponse, error)
	TriggerWorkroomSchedule(ctx context.Context, req protocol.TriggerWorkroomScheduleRequest) (*protocol.TriggerWorkroomScheduleResponse, error)
	CreateCoworkerGroup(ctx context.Context, req protocol.CreateCoworkerGroupRequest) (*protocol.CreateCoworkerGroupResponse, error)
	UpdateCoworkerGroup(ctx context.Context, req protocol.UpdateCoworkerGroupRequest) (*protocol.UpdateCoworkerGroupResponse, error)
	DeleteCoworkerGroup(ctx context.Context, req protocol.DeleteCoworkerGroupRequest) (*protocol.DeleteCoworkerGroupResponse, error)
	ImportGroupToWorkroom(ctx context.Context, req protocol.ImportGroupToWorkroomRequest) (*protocol.ImportGroupToWorkroomResponse, error)
	SyncWorkroomGroup(ctx context.Context, req protocol.SyncWorkroomGroupRequest) (*protocol.SyncWorkroomGroupResponse, error)
	UpdateWorkroomGroupLink(ctx context.Context, req protocol.UpdateWorkroomGroupLinkRequest) (*protocol.UpdateWorkroomGroupLinkResponse, error)
	UpdateWorkroomOrg(ctx context.Context, req protocol.UpdateWorkroomOrgRequest) (*protocol.UpdateWorkroomOrgResponse, error)
}

// Compile-time check that *coworker.Manager implements CoworkerService.
var _ CoworkerService = (*coworker.Manager)(nil)

var roomTokenRedactRe = regexp.MustCompile(`(?i)(room_token|x-hydra-room-token|HYDRA_ROOM_TOKEN)["']?\s*[:=]\s*["']?[^\s,;'"\}]+`)

// redactCoworkerSecrets scrubs any accidental room_token material from error messages
// before returning them over the Hub relay.
func redactCoworkerSecrets(msg string) string {
	if msg == "" {
		return ""
	}
	return roomTokenRedactRe.ReplaceAllString(msg, "$1=[REDACTED]")
}

func mapCoworkerError(err error) *protocol.RPCError {
	if err == nil {
		return nil
	}
	var rpcErr *protocol.RPCError
	if errors.As(err, &rpcErr) {
		return &protocol.RPCError{
			Code:    rpcErr.Code,
			Message: redactCoworkerSecrets(rpcErr.Message),
		}
	}
	safeMsg := redactCoworkerSecrets(err.Error())
	switch {
	case errors.Is(err, coworker.ErrNotFound):
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: safeMsg}
	case errors.Is(err, coworker.ErrInvalidInput):
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: safeMsg}
	case errors.Is(err, coworker.ErrReadOnly):
		return &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: safeMsg}
	case errors.Is(err, coworker.ErrUntrusted), errors.Is(err, coworker.ErrForbidden):
		return &protocol.RPCError{Code: protocol.ErrUnauthorized, Message: safeMsg}
	case errors.Is(err, coworker.ErrAlreadyDelivered):
		return &protocol.RPCError{Code: protocol.ErrConflict, Message: safeMsg}
	case errors.Is(err, coworker.ErrConflict):
		return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: safeMsg}
	default:
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: safeMsg}
	}
}

func (d *Dispatcher) validateCoworkerScopeAndCLI(cli, scopeRoot string) *protocol.RPCError {
	if d.guard == nil {
		return nil
	}
	cli = strings.TrimSpace(cli)
	scopeRoot = strings.TrimSpace(scopeRoot)
	if cli == "" && scopeRoot == "" {
		return nil
	}
	return d.guard.ValidateCLIAndPath(cli, scopeRoot)
}

func (d *Dispatcher) validateOptionalScopeRoot(scopeRoot string) *protocol.RPCError {
	if strings.TrimSpace(scopeRoot) == "" {
		return nil
	}
	return d.validateCoworkerScopeAndCLI("", scopeRoot)
}

func (d *Dispatcher) validateOptionalScopeRootAudit(action, scopeRoot, auditDetail string) *protocol.RPCError {
	if rpcErr := d.validateOptionalScopeRoot(scopeRoot); rpcErr != nil {
		d.guard.RecordAudit(action, "rejected", auditDetail)
		return rpcErr
	}
	return nil
}

func (d *Dispatcher) requireCoworkerReadService() (CoworkerService, *protocol.RPCError) {
	cw := d.coworkerService()
	if cw == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "coworker manager not configured"}
	}
	return cw, nil
}

func (d *Dispatcher) requireCoworkerWriteService(action string) (CoworkerService, *protocol.RPCError) {
	cw := d.coworkerService()
	if cw == nil {
		d.guard.RecordAudit(action, "rejected", "coworker_not_configured")
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "coworker manager not configured"}
	}
	return cw, nil
}

func coworkerReadResult[Resp any](resp Resp, err error) (Resp, *protocol.RPCError) {
	if err != nil {
		var zero Resp
		return zero, mapCoworkerError(err)
	}
	return resp, nil
}

func (d *Dispatcher) coworkerWriteError(action, auditPrefix string, err error) *protocol.RPCError {
	rpcErr := mapCoworkerError(err)
	detail := "err=" + string(rpcErr.Code)
	if auditPrefix != "" {
		detail = auditPrefix + " " + detail
	}
	d.guard.RecordAudit(action, "failed", detail)
	return rpcErr
}

func registerCoworkerRead[Req, Resp any](
	d *Dispatcher,
	r client.ReadRegistrar,
	action string,
	optional bool,
	fn func(ctx context.Context, cw CoworkerService, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterRead(action, 0, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		cw, rpcErr := d.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr
		}
		req, rpcErr := client.DecodePayload[Req](action, raw, optional)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, cw, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

func registerCoworkerWrite[Req, Resp any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterSignedWrite(action, timeout, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr
		}
		req, rpcErr := client.DecodePayload[Req](env.Action, env.Payload, false)
		if rpcErr != nil {
			d.guard.RecordAudit(env.Action, "failed", "invalid_payload")
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, cw, env, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

func (d *Dispatcher) registerCoworkerHandlers(tc *client.TunnelClient) {
	d.registerCoworkerRosterHandlers(tc)
	d.registerCoworkerSkillsSetupHandlers(tc)
	d.registerCoworkerWorkroomHandlers(tc)
	d.registerCoworkerMemoryScheduleHandlers(tc)
	d.registerCoworkerGroupHandlers(tc)
}
