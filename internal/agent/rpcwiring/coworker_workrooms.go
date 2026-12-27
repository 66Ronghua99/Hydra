package rpcwiring

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) dispatchCoworkerWorkroomRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionListWorkrooms:
		cw, rpcErr := d.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListWorkroomsRequest](action, rawPayload, true)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.ListWorkrooms(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionGetWorkroom:
		cw, rpcErr := d.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.GetWorkroomRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id is required"}, true
		}
		resp, err := cw.GetWorkroom(ctx, req)
		return coworkerReadResult(resp, err)

	default:
		return nil, nil, false
	}
}

func (d *Dispatcher) dispatchCoworkerWorkroomWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionCreateWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.CreateWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.Title = strings.TrimSpace(req.Title)
		if req.Title == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_title", "title is required")
		}
		for _, ws := range req.Workspaces {
			if rpcErr := d.validateCoworkerScopeAndCLI("", ws.Path); rpcErr != nil {
				d.guard.RecordAudit(env.Action, "rejected", "workspace_outside_allowed_roots")
				return nil, rpcErr, true
			}
		}
		for _, m := range req.Members {
			if rpcErr := d.validateOptionalScopeRootAudit(env.Action, m.ScopeRoot, "member_scope_outside_allowed_roots"); rpcErr != nil {
				return nil, rpcErr, true
			}
		}
		resp, err := cw.CreateWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "", err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+resp.Workroom.ID)
		return resp, nil, true

	case protocol.ActionUpdateWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		if req.Workspaces != nil {
			for _, ws := range *req.Workspaces {
				if rpcErr := d.validateCoworkerScopeAndCLI("", ws.Path); rpcErr != nil {
					d.guard.RecordAudit(env.Action, "rejected", "room_id="+req.RoomID+" workspace_outside_allowed_roots")
					return nil, rpcErr, true
				}
			}
		}
		resp, err := cw.UpdateWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil, true

	case protocol.ActionPostWorkroomMessage:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.PostWorkroomMessageRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" || (strings.TrimSpace(req.BodyMD) == "" && len(req.Attachments) == 0) {
			return d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and body_md or attachments are required")
		}
		resp, err := cw.PostWorkroomMessage(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s msg_id=%d", req.RoomID, resp.Message.ID))
		return resp, nil, true

	case protocol.ActionPauseWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.PauseWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.PauseWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil, true

	case protocol.ActionResumeWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.ResumeWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.ResumeWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil, true

	case protocol.ActionAcknowledgeWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.AcknowledgeWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.AcknowledgeWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil, true

	case protocol.ActionArchiveWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.ArchiveWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.ArchiveWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s remove_worktrees=%v", req.RoomID, req.RemoveWorktrees))
		return resp, nil, true

	case protocol.ActionUnarchiveWorkroom:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UnarchiveWorkroomRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.UnarchiveWorkroom(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "room_id="+req.RoomID)
		return resp, nil, true

	case protocol.ActionInviteWorkroomMember:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.InviteWorkroomMemberRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.CoworkerID = strings.TrimSpace(req.CoworkerID)
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if req.RoomID == "" || req.CoworkerID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		if rpcErr := d.validateOptionalScopeRootAudit(env.Action, req.ScopeRoot, fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID)); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.InviteWorkroomMember(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID))
		return resp, nil, true

	case protocol.ActionRemoveWorkroomMember:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.RemoveWorkroomMemberRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.CoworkerID = strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		resp, err := cw.RemoveWorkroomMember(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID))
		return resp, nil, true

	case protocol.ActionSetWorkroomLead:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.SetWorkroomLeadRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.LeadCoworkerID = strings.TrimSpace(req.LeadCoworkerID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.SetWorkroomLead(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s lead=%s", req.RoomID, req.LeadCoworkerID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s lead=%s", req.RoomID, req.LeadCoworkerID))
		return resp, nil, true

	case protocol.ActionRefreshWorkroomMember:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.RefreshWorkroomMemberRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.CoworkerID = strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		resp, err := cw.RefreshWorkroomMember(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID))
		return resp, nil, true

	case protocol.ActionRefreshWorkroomAll:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.RefreshWorkroomAllRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.RefreshWorkroomAll(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s mode=%s", req.RoomID, resp.Mode))
		return resp, nil, true

	case protocol.ActionAbortWorkroomMember:
		cw, rpcErr := d.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.AbortWorkroomMemberRequest](d, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.CoworkerID = strings.TrimSpace(req.CoworkerID)
		if req.RoomID == "" || req.CoworkerID == "" {
			return d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and coworker_id are required")
		}
		resp, err := cw.AbortWorkroomMember(ctx, req)
		if err != nil {
			return d.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s coworker=%s", req.RoomID, req.CoworkerID))
		return resp, nil, true

	default:
		return nil, nil, false
	}
}
