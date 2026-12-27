package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CoworkerService abstracts Coworker blueprint & Workroom RPC operations
// (implemented by *coworker.Manager).
type CoworkerService interface {
	// Read RPCs (11)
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

	// Signed Write RPCs (35)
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
	PauseWorkroom(ctx context.Context, req protocol.PauseWorkroomRequest) (*protocol.PauseWorkroomResponse, error)
	ResumeWorkroom(ctx context.Context, req protocol.ResumeWorkroomRequest) (*protocol.ResumeWorkroomResponse, error)
	AcknowledgeWorkroom(ctx context.Context, req protocol.AcknowledgeWorkroomRequest) (*protocol.AcknowledgeWorkroomResponse, error)
	ArchiveWorkroom(ctx context.Context, req protocol.ArchiveWorkroomRequest) (*protocol.ArchiveWorkroomResponse, error)
	UnarchiveWorkroom(ctx context.Context, req protocol.UnarchiveWorkroomRequest) (*protocol.UnarchiveWorkroomResponse, error)
	InviteWorkroomMember(ctx context.Context, req protocol.InviteWorkroomMemberRequest) (*protocol.InviteWorkroomMemberResponse, error)
	RemoveWorkroomMember(ctx context.Context, req protocol.RemoveWorkroomMemberRequest) (*protocol.RemoveWorkroomMemberResponse, error)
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
	case errors.Is(err, coworker.ErrUntrusted):
		return &protocol.RPCError{Code: protocol.ErrUnauthorized, Message: safeMsg}
	case errors.Is(err, coworker.ErrConflict):
		return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: safeMsg}
	default:
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: safeMsg}
	}
}

func (tc *TunnelClient) validateCoworkerScopeAndCLI(cli, scopeRoot string) *protocol.RPCError {
	if tc.guard == nil {
		return nil
	}
	cli = strings.TrimSpace(cli)
	scopeRoot = strings.TrimSpace(scopeRoot)
	if cli == "" && scopeRoot == "" {
		return nil
	}
	return tc.guard.ValidateCLIAndPath(cli, scopeRoot)
}

func (tc *TunnelClient) validateOptionalScopeRoot(scopeRoot string) *protocol.RPCError {
	if strings.TrimSpace(scopeRoot) == "" {
		return nil
	}
	return tc.validateCoworkerScopeAndCLI("", scopeRoot)
}

func (tc *TunnelClient) validateOptionalScopeRootAudit(action, scopeRoot, auditDetail string) *protocol.RPCError {
	if rpcErr := tc.validateOptionalScopeRoot(scopeRoot); rpcErr != nil {
		tc.guard.RecordAudit(action, "rejected", auditDetail)
		return rpcErr
	}
	return nil
}

func (tc *TunnelClient) requireCoworkerReadService() (CoworkerService, *protocol.RPCError) {
	cw := tc.coworkerService()
	if cw == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "coworker manager not configured"}
	}
	return cw, nil
}

func (tc *TunnelClient) requireCoworkerWriteService(action string) (CoworkerService, *protocol.RPCError) {
	cw := tc.coworkerService()
	if cw == nil {
		tc.guard.RecordAudit(action, "rejected", "coworker_not_configured")
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "coworker manager not configured"}
	}
	return cw, nil
}

func unmarshalCoworkerReadPayload[T any](action string, rawPayload json.RawMessage, optional bool) (T, *protocol.RPCError) {
	var req T
	if optional && (len(rawPayload) == 0 || string(bytes.TrimSpace(rawPayload)) == "null") {
		return req, nil
	}
	if err := json.Unmarshal(rawPayload, &req); err != nil {
		return req, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid " + action + " payload"}
	}
	return req, nil
}

func unmarshalCoworkerWritePayload[T any](tc *TunnelClient, env protocol.SignedWriteEnvelope) (T, *protocol.RPCError) {
	var req T
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		tc.guard.RecordAudit(env.Action, "failed", "invalid_payload")
		return req, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid " + env.Action + " payload"}
	}
	return req, nil
}

func coworkerReadResult(resp any, err error) (any, *protocol.RPCError, bool) {
	if err != nil {
		return nil, mapCoworkerError(err), true
	}
	return resp, nil, true
}

func (tc *TunnelClient) coworkerWriteBadRequest(action, auditDetail, msg string) (any, *protocol.RPCError, bool) {
	tc.guard.RecordAudit(action, "failed", auditDetail)
	return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: msg}, true
}

func (tc *TunnelClient) coworkerWriteError(action, auditPrefix string, err error) (any, *protocol.RPCError, bool) {
	rpcErr := mapCoworkerError(err)
	detail := "err=" + string(rpcErr.Code)
	if auditPrefix != "" {
		detail = auditPrefix + " " + detail
	}
	tc.guard.RecordAudit(action, "failed", detail)
	return nil, rpcErr, true
}

func (tc *TunnelClient) dispatchCoworkerRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	if res, rpcErr, handled := tc.dispatchCoworkerRosterRead(ctx, action, rawPayload); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerSkillsSetupRead(ctx, action, rawPayload); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerWorkroomRead(ctx, action, rawPayload); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerMemoryScheduleRead(ctx, action, rawPayload); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerGroupsRead(ctx, action, rawPayload); handled {
		return res, rpcErr, true
	}
	return nil, nil, false
}

func (tc *TunnelClient) dispatchCoworkerWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	if res, rpcErr, handled := tc.dispatchCoworkerRosterWrite(ctx, env); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerSkillsSetupWrite(ctx, env); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerWorkroomWrite(ctx, env); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerMemoryScheduleWrite(ctx, env); handled {
		return res, rpcErr, true
	}
	if res, rpcErr, handled := tc.dispatchCoworkerGroupsWrite(ctx, env); handled {
		return res, rpcErr, true
	}
	return nil, nil, false
}
