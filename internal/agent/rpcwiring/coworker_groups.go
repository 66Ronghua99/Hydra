package rpcwiring

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) registerCoworkerGroupHandlers(tc *client.TunnelClient) {
	registerCoworkerRead(d, tc, protocol.ActionListCoworkerGroups, true, func(ctx context.Context, cw CoworkerService, req protocol.ListCoworkerGroupsRequest) (*protocol.ListCoworkerGroupsResponse, *protocol.RPCError) {
		return coworkerReadResult(cw.ListCoworkerGroups(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionGetCoworkerGroup, false, func(ctx context.Context, cw CoworkerService, req protocol.GetCoworkerGroupRequest) (*protocol.GetCoworkerGroupResponse, *protocol.RPCError) {
		if strings.TrimSpace(req.GroupID) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "group_id is required"}
		}
		return coworkerReadResult(cw.GetCoworkerGroup(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionPreviewWorkroomGroupSync, false, func(ctx context.Context, cw CoworkerService, req protocol.PreviewWorkroomGroupSyncRequest) (*protocol.PreviewWorkroomGroupSyncResponse, *protocol.RPCError) {
		if strings.TrimSpace(req.RoomID) == "" || strings.TrimSpace(req.GroupID) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id and group_id are required"}
		}
		return coworkerReadResult(cw.PreviewWorkroomGroupSync(ctx, req))
	})

	registerCoworkerWrite(d, tc, protocol.ActionCreateCoworkerGroup, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.CreateCoworkerGroupRequest) (*protocol.CreateCoworkerGroupResponse, *protocol.RPCError) {
		for _, m := range req.Members {
			if rpcErr := d.validateOptionalScopeRootAudit(env.Action, m.ScopeRoot, "invalid_member_scope"); rpcErr != nil {
				return nil, rpcErr
			}
		}
		resp, err := cw.CreateCoworkerGroup(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("name_len=%d", len(req.Name)), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("group=%s members=%d", resp.Group.ID, len(resp.Group.Members)))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateCoworkerGroup, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateCoworkerGroupRequest) (*protocol.UpdateCoworkerGroupResponse, *protocol.RPCError) {
		if strings.TrimSpace(req.GroupID) == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_group_id", "group_id is required")
		}
		if req.Members != nil {
			for _, m := range *req.Members {
				if rpcErr := d.validateOptionalScopeRootAudit(env.Action, m.ScopeRoot, "invalid_member_scope"); rpcErr != nil {
					return nil, rpcErr
				}
			}
		}
		resp, err := cw.UpdateCoworkerGroup(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "group="+strings.TrimSpace(req.GroupID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf(
			"group=%s rev=%d synced=%d pending=%d",
			resp.Group.ID, resp.Group.Revision, len(resp.SyncedRoomIDs), len(resp.PendingRoomIDs),
		))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionDeleteCoworkerGroup, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DeleteCoworkerGroupRequest) (*protocol.DeleteCoworkerGroupResponse, *protocol.RPCError) {
		groupID := strings.TrimSpace(req.GroupID)
		if groupID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_group_id", "group_id is required")
		}
		resp, err := cw.DeleteCoworkerGroup(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "group="+groupID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", "group="+groupID)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionImportGroupToWorkroom, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.ImportGroupToWorkroomRequest) (*protocol.ImportGroupToWorkroomResponse, *protocol.RPCError) {
		roomID, groupID := strings.TrimSpace(req.RoomID), strings.TrimSpace(req.GroupID)
		if roomID == "" || groupID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_room_or_group", "room_id and group_id are required")
		}
		resp, err := cw.ImportGroupToWorkroom(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("room=%s group=%s", roomID, groupID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf(
			"room=%s group=%s added=%d skipped_untrusted=%d",
			resp.Workroom.ID, resp.Report.GroupID, len(resp.Report.Added), len(resp.Report.SkippedUntrusted),
		))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionSyncWorkroomGroup, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.SyncWorkroomGroupRequest) (*protocol.SyncWorkroomGroupResponse, *protocol.RPCError) {
		roomID, groupID := strings.TrimSpace(req.RoomID), strings.TrimSpace(req.GroupID)
		if roomID == "" || groupID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_room_or_group", "room_id and group_id are required")
		}
		resp, err := cw.SyncWorkroomGroup(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("room=%s group=%s", roomID, groupID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf(
			"room=%s group=%s added=%d removed=%d pending_running=%d",
			resp.Workroom.ID, resp.Report.GroupID, len(resp.Report.Added), len(resp.Report.Removed), len(resp.Report.PendingRemovalsRunning),
		))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateWorkroomGroupLink, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateWorkroomGroupLinkRequest) (*protocol.UpdateWorkroomGroupLinkResponse, *protocol.RPCError) {
		roomID, groupID := strings.TrimSpace(req.RoomID), strings.TrimSpace(req.GroupID)
		if roomID == "" || groupID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_room_or_group", "room_id and group_id are required")
		}
		resp, err := cw.UpdateWorkroomGroupLink(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("room=%s group=%s", roomID, groupID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room=%s group=%s unbind=%t", resp.Workroom.ID, groupID, req.Unbind))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateWorkroomOrg, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateWorkroomOrgRequest) (*protocol.UpdateWorkroomOrgResponse, *protocol.RPCError) {
		roomID := strings.TrimSpace(req.RoomID)
		if roomID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.UpdateWorkroomOrg(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room="+roomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf(
			"room=%s members=%d notify_lead=%t",
			resp.Workroom.ID, len(req.Members), req.NotifyLeadDoubleCheck,
		))
		return resp, nil
	})
}
