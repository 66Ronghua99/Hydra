package rpcwiring

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *Dispatcher) registerCoworkerMemoryScheduleHandlers(tc *client.TunnelClient) {
	registerCoworkerRead(d, tc, protocol.ActionGetWorkroomMemory, false, func(ctx context.Context, cw CoworkerService, req protocol.GetWorkroomMemoryRequest) (*protocol.GetWorkroomMemoryResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id is required"}
		}
		return coworkerReadResult(cw.GetWorkroomMemory(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionListMemoryCandidates, true, func(ctx context.Context, cw CoworkerService, req protocol.ListMemoryCandidatesRequest) (*protocol.ListMemoryCandidatesResponse, *protocol.RPCError) {
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.ListMemoryCandidates(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionListMemoryRevisions, false, func(ctx context.Context, cw CoworkerService, req protocol.ListMemoryRevisionsRequest) (*protocol.ListMemoryRevisionsResponse, *protocol.RPCError) {
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if rpcErr := d.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr
		}
		return coworkerReadResult(cw.ListMemoryRevisions(ctx, req))
	})

	registerCoworkerRead(d, tc, protocol.ActionListWorkroomSchedules, false, func(ctx context.Context, cw CoworkerService, req protocol.ListWorkroomSchedulesRequest) (*protocol.ListWorkroomSchedulesResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id is required"}
		}
		return coworkerReadResult(cw.ListWorkroomSchedules(ctx, req))
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateWorkroomMemory, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateWorkroomMemoryRequest) (*protocol.UpdateWorkroomMemoryResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.UpdateWorkroomMemory(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s bytes=%d", req.RoomID, resp.Bytes))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionPromoteMemoryCandidate, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.PromoteMemoryCandidateRequest) (*protocol.PromoteMemoryCandidateResponse, *protocol.RPCError) {
		if req.CandidateID <= 0 {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_candidate_id", "candidate_id is required")
		}
		resp, err := cw.PromoteMemoryCandidate(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("candidate_id=%d", req.CandidateID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("candidate_id=%d coworker=%s", req.CandidateID, resp.Candidate.CoworkerID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionDismissMemoryCandidate, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DismissMemoryCandidateRequest) (*protocol.DismissMemoryCandidateResponse, *protocol.RPCError) {
		if req.CandidateID <= 0 {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_candidate_id", "candidate_id is required")
		}
		resp, err := cw.DismissMemoryCandidate(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("candidate_id=%d", req.CandidateID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("candidate_id=%d", req.CandidateID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionRollbackMemoryRevision, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.RollbackMemoryRevisionRequest) (*protocol.RollbackMemoryRevisionResponse, *protocol.RPCError) {
		if req.RevisionID <= 0 {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_revision_id", "revision_id is required")
		}
		resp, err := cw.RollbackMemoryRevision(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, fmt.Sprintf("revision_id=%d", req.RevisionID), err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("revision_id=%d target=%s", req.RevisionID, resp.TargetType))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionCreateWorkroomSchedule, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.CreateWorkroomScheduleRequest) (*protocol.CreateWorkroomScheduleResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.CreateWorkroomSchedule(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, resp.Schedule.ID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionUpdateWorkroomSchedule, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.UpdateWorkroomScheduleRequest) (*protocol.UpdateWorkroomScheduleResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.ScheduleID = strings.TrimSpace(req.ScheduleID)
		if req.RoomID == "" || req.ScheduleID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and schedule_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID)
		resp, err := cw.UpdateWorkroomSchedule(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, resp.Schedule.ID))
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionDeleteWorkroomSchedule, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.DeleteWorkroomScheduleRequest) (*protocol.DeleteWorkroomScheduleResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.ScheduleID = strings.TrimSpace(req.ScheduleID)
		if req.RoomID == "" || req.ScheduleID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and schedule_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID)
		resp, err := cw.DeleteWorkroomSchedule(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", auditPrefix)
		return resp, nil
	})

	registerCoworkerWrite(d, tc, protocol.ActionTriggerWorkroomSchedule, 0, func(ctx context.Context, cw CoworkerService, env protocol.SignedWriteEnvelope, req protocol.TriggerWorkroomScheduleRequest) (*protocol.TriggerWorkroomScheduleResponse, *protocol.RPCError) {
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.ScheduleID = strings.TrimSpace(req.ScheduleID)
		if req.RoomID == "" || req.ScheduleID == "" {
			return nil, d.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and schedule_id are required")
		}
		auditPrefix := fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID)
		resp, err := cw.TriggerWorkroomSchedule(ctx, req)
		if err != nil {
			return nil, d.coworkerWriteError(env.Action, auditPrefix, err)
		}
		d.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s msg_id=%d", req.RoomID, req.ScheduleID, resp.Message.ID))
		return resp, nil
	})
}
