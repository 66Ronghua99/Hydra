package client

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (tc *TunnelClient) dispatchCoworkerGroupsRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionListCoworkerGroups:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListCoworkerGroupsRequest](action, rawPayload, true)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.ListCoworkerGroups(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionGetCoworkerGroup:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.GetCoworkerGroupRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.GroupID) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "group_id is required"}, true
		}
		resp, err := cw.GetCoworkerGroup(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionPreviewWorkroomGroupSync:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.PreviewWorkroomGroupSyncRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.RoomID) == "" || strings.TrimSpace(req.GroupID) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id and group_id are required"}, true
		}
		resp, err := cw.PreviewWorkroomGroupSync(ctx, req)
		return coworkerReadResult(resp, err)

	default:
		return nil, nil, false
	}
}

func (tc *TunnelClient) dispatchCoworkerGroupsWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionCreateCoworkerGroup:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.CreateCoworkerGroupRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		for _, m := range req.Members {
			if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, m.ScopeRoot, "invalid_member_scope"); rpcErr != nil {
				return nil, rpcErr, true
			}
		}
		resp, err := cw.CreateCoworkerGroup(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "name_len="+fmt.Sprintf("%d", len(req.Name)), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("group=%s members=%d", resp.Group.ID, len(resp.Group.Members)))
		return resp, nil, true

	case protocol.ActionUpdateCoworkerGroup:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateCoworkerGroupRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.GroupID) == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_group_id", "group_id is required")
		}
		if req.Members != nil {
			for _, m := range *req.Members {
				if rpcErr := tc.validateOptionalScopeRootAudit(env.Action, m.ScopeRoot, "invalid_member_scope"); rpcErr != nil {
					return nil, rpcErr, true
				}
			}
		}
		resp, err := cw.UpdateCoworkerGroup(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "group="+strings.TrimSpace(req.GroupID), err)
		}
		tc.guard.RecordAudit(
			env.Action,
			"ok",
			fmt.Sprintf("group=%s rev=%d synced=%d pending=%d", resp.Group.ID, resp.Group.Revision, len(resp.SyncedRoomIDs), len(resp.PendingRoomIDs)),
		)
		return resp, nil, true

	case protocol.ActionDeleteCoworkerGroup:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.DeleteCoworkerGroupRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.GroupID) == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_group_id", "group_id is required")
		}
		resp, err := cw.DeleteCoworkerGroup(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "group="+strings.TrimSpace(req.GroupID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", "group="+strings.TrimSpace(req.GroupID))
		return resp, nil, true

	case protocol.ActionImportGroupToWorkroom:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.ImportGroupToWorkroomRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.RoomID) == "" || strings.TrimSpace(req.GroupID) == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_room_or_group", "room_id and group_id are required")
		}
		resp, err := cw.ImportGroupToWorkroom(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room=%s group=%s", strings.TrimSpace(req.RoomID), strings.TrimSpace(req.GroupID)), err)
		}
		tc.guard.RecordAudit(
			env.Action,
			"ok",
			fmt.Sprintf("room=%s group=%s added=%d skipped_untrusted=%d", resp.Workroom.ID, resp.Report.GroupID, len(resp.Report.Added), len(resp.Report.SkippedUntrusted)),
		)
		return resp, nil, true

	case protocol.ActionSyncWorkroomGroup:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.SyncWorkroomGroupRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.RoomID) == "" || strings.TrimSpace(req.GroupID) == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_room_or_group", "room_id and group_id are required")
		}
		resp, err := cw.SyncWorkroomGroup(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room=%s group=%s", strings.TrimSpace(req.RoomID), strings.TrimSpace(req.GroupID)), err)
		}
		tc.guard.RecordAudit(
			env.Action,
			"ok",
			fmt.Sprintf("room=%s group=%s added=%d removed=%d pending_running=%d", resp.Workroom.ID, resp.Report.GroupID, len(resp.Report.Added), len(resp.Report.Removed), len(resp.Report.PendingRemovalsRunning)),
		)
		return resp, nil, true

	case protocol.ActionUpdateWorkroomGroupLink:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateWorkroomGroupLinkRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.RoomID) == "" || strings.TrimSpace(req.GroupID) == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_room_or_group", "room_id and group_id are required")
		}
		resp, err := cw.UpdateWorkroomGroupLink(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room=%s group=%s", strings.TrimSpace(req.RoomID), strings.TrimSpace(req.GroupID)), err)
		}
		tc.guard.RecordAudit(
			env.Action,
			"ok",
			fmt.Sprintf("room=%s group=%s unbind=%t", resp.Workroom.ID, strings.TrimSpace(req.GroupID), req.Unbind),
		)
		return resp, nil, true

	case protocol.ActionUpdateWorkroomOrg:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateWorkroomOrgRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if strings.TrimSpace(req.RoomID) == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.UpdateWorkroomOrg(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room=%s", strings.TrimSpace(req.RoomID)), err)
		}
		tc.guard.RecordAudit(
			env.Action,
			"ok",
			fmt.Sprintf("room=%s members=%d notify_lead=%t", resp.Workroom.ID, len(req.Members), req.NotifyLeadDoubleCheck),
		)
		return resp, nil, true

	default:
		return nil, nil, false
	}
}
