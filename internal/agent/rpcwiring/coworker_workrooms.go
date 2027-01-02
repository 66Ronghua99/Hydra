package rpcwiring

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) registerCoworkerWorkroomHandlers(tc *client.TunnelClient) {
	registerCoworkerRead(d, tc, protocol.ActionListWorkrooms, true, func(ctx context.Context, cw CoworkerService, req protocol.ListWorkroomsRequest) (*protocol.ListWorkroomsResponse, *protocol.RPCError) {
		return coworkerReadResult(cw.ListWorkrooms(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionGetWorkroom, false, func(ctx context.Context, cw CoworkerService, req protocol.GetWorkroomRequest) (*protocol.GetWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id is required"}
		}
		return coworkerReadResult(cw.GetWorkroom(ctx, req))
	})

	registerCoworkerWrite(d, tc, protocol.ActionCreateWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.CreateWorkroomRequest) (*protocol.CreateWorkroomResponse, *protocol.RPCError) {
		req.Title = strings.TrimSpace(req.Title)
		if req.Title == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_title", "title is required")
		}
		for _, ws := range req.Workspaces {
			if rpcErr := d.validateCoworkerScopeAndCLI("", ws.Path); rpcErr != nil {
				d.guard.RecordAudit(env.Action, "rejected", "workspace_outside_allowed_roots")
				return nil, rpcErr
			}
		}
		for _, m := range req.Members {
			if rpcErr := d.validateOptionalScopeRootAudit(env.Action, m.ScopeRoot, "member_scope_outside_allowed_roots"); rpcErr != nil {
				return nil, rpcErr
			}
		}
		resp, err := cw.CreateWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "", err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+resp.Workroom.ID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateWorkroomRequest) (*protocol.UpdateWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		if req.Workspaces != nil {
			for _, ws := range *req.Workspaces {
				if rpcErr := d.validateCoworkerScopeAndCLI("", ws.Path); rpcErr != nil {
					d.guard.RecordAudit(env.Action, "rejected", "room_id="+req.RoomID+" workspace_outside_allowed_roots")
					return nil, rpcErr
				}
			}
		}
		resp, err := cw.UpdateWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionPostWorkroomMessage, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.PostWorkroomMessageRequest) (*protocol.PostWorkroomMessageResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" || (strings.TrimSpace(req.BodyMD) == "" && len(req.Attachments) == 0) {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and body_md or attachments are required")
		}
		resp, err := cw.PostWorkroomMessage(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s msg_id=%d", req.RoomID, resp.Message.ID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionEditWorkroomMessage, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.EditWorkroomMessageRequest) (*protocol.EditWorkroomMessageResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" || req.MessageID <= 0 {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and message_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s msg_id=%d", req.RoomID, req.MessageID)
		resp, err := cw.EditWorkroomMessage(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionWithdrawWorkroomMessage, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.WithdrawWorkroomMessageRequest) (*protocol.WithdrawWorkroomMessageResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" || req.MessageID <= 0 {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and message_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s msg_id=%d", req.RoomID, req.MessageID)
		resp, err := cw.WithdrawWorkroomMessage(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionPauseWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.PauseWorkroomRequest) (*protocol.PauseWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.PauseWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionResumeWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.ResumeWorkroomRequest) (*protocol.ResumeWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.ResumeWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionAcknowledgeWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.AcknowledgeWorkroomRequest) (*protocol.AcknowledgeWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.AcknowledgeWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionArchiveWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.ArchiveWorkroomRequest) (*protocol.ArchiveWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.ArchiveWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s remove_worktrees=%v", req.RoomID, req.RemoveWorktrees))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUnarchiveWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UnarchiveWorkroomRequest) (*protocol.UnarchiveWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.UnarchiveWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionDeleteWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DeleteWorkroomRequest) (*protocol.DeleteWorkroomResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.DeleteWorkroomRPC(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s remove_worktrees=%v", req.RoomID, req.RemoveWorktrees))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionInviteWorkroomMember, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.InviteWorkroomMemberRequest) (*protocol.InviteWorkroomMemberResponse, *protocol.RPCError) {
		req.RoomID, req.CoworkerID, req.ScopeRoot = strings.TrimSpace(req.RoomID), strings.TrimSpace(req.CoworkerID), strings.TrimSpace(req.ScopeRoot)
		if req.RoomID == "" || req.CoworkerID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID)
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, auditPrefix); rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := cw.InviteWorkroomMember(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionRemoveWorkroomMember, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.RemoveWorkroomMemberRequest) (*protocol.RemoveWorkroomMemberResponse, *protocol.RPCError) {
		req.RoomID, req.CoworkerID = strings.TrimSpace(req.RoomID), strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID)
		resp, err := cw.RemoveWorkroomMember(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateWorkroomMemberAccess, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateWorkroomMemberAccessRequest) (*protocol.UpdateWorkroomMemberAccessResponse, *protocol.RPCError) {
		req.RoomID, req.CoworkerID = strings.TrimSpace(req.RoomID), strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID)
		resp, err := cw.UpdateWorkroomMemberAccess(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("%s session_reset=%v", auditPrefix, resp.SessionReset))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionSetWorkroomLead, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.SetWorkroomLeadRequest) (*protocol.SetWorkroomLeadResponse, *protocol.RPCError) {
		req.RoomID, req.LeadCoworkerID = strings.TrimSpace(req.RoomID), strings.TrimSpace(req.LeadCoworkerID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s lead=%s", req.RoomID, req.LeadCoworkerID)
		resp, err := cw.SetWorkroomLead(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionRefreshWorkroomMember, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.RefreshWorkroomMemberRequest) (*protocol.RefreshWorkroomMemberResponse, *protocol.RPCError) {
		req.RoomID, req.CoworkerID = strings.TrimSpace(req.RoomID), strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID)
		resp, err := cw.RefreshWorkroomMember(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionRefreshWorkroomAll, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.RefreshWorkroomAllRequest) (*protocol.RefreshWorkroomAllResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.RefreshWorkroomAll(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s mode=%s", req.RoomID, resp.Mode))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionAbortWorkroomMember, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.AbortWorkroomMemberRequest) (*protocol.AbortWorkroomMemberResponse, *protocol.RPCError) {
		req.RoomID, req.CoworkerID = strings.TrimSpace(req.RoomID), strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return nil, d.auditedBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID)
		resp, err := cw.AbortWorkroomMember(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})
}
