package client

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (tc *TunnelClient) dispatchCoworkerMemoryScheduleRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionGetWorkroomMemory:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.GetWorkroomMemoryRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id is required"}, true
		}
		resp, err := cw.GetWorkroomMemory(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionListMemoryCandidates:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListMemoryCandidatesRequest](action, rawPayload, true)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if rpcErr := tc.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.ListMemoryCandidates(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionListMemoryRevisions:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListMemoryRevisionsRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.ScopeRoot = strings.TrimSpace(req.ScopeRoot)
		if rpcErr := tc.validateOptionalScopeRoot(req.ScopeRoot); rpcErr != nil {
			return nil, rpcErr, true
		}
		resp, err := cw.ListMemoryRevisions(ctx, req)
		return coworkerReadResult(resp, err)

	case protocol.ActionListWorkroomSchedules:
		cw, rpcErr := tc.requireCoworkerReadService()
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerReadPayload[protocol.ListWorkroomSchedulesRequest](action, rawPayload, false)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "room_id is required"}, true
		}
		resp, err := cw.ListWorkroomSchedules(ctx, req)
		return coworkerReadResult(resp, err)

	default:
		return nil, nil, false
	}
}

func (tc *TunnelClient) dispatchCoworkerMemoryScheduleWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionUpdateWorkroomMemory:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateWorkroomMemoryRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.UpdateWorkroomMemory(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s bytes=%d", req.RoomID, resp.Bytes))
		return resp, nil, true

	case protocol.ActionPromoteMemoryCandidate:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.PromoteMemoryCandidateRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if req.CandidateID <= 0 {
			return tc.coworkerWriteBadRequest(env.Action, "missing_candidate_id", "candidate_id is required")
		}
		resp, err := cw.PromoteMemoryCandidate(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("candidate_id=%d", req.CandidateID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("candidate_id=%d coworker=%s", req.CandidateID, resp.Candidate.CoworkerID))
		return resp, nil, true

	case protocol.ActionDismissMemoryCandidate:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.DismissMemoryCandidateRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if req.CandidateID <= 0 {
			return tc.coworkerWriteBadRequest(env.Action, "missing_candidate_id", "candidate_id is required")
		}
		resp, err := cw.DismissMemoryCandidate(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("candidate_id=%d", req.CandidateID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("candidate_id=%d", req.CandidateID))
		return resp, nil, true

	case protocol.ActionRollbackMemoryRevision:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.RollbackMemoryRevisionRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if req.RevisionID <= 0 {
			return tc.coworkerWriteBadRequest(env.Action, "missing_revision_id", "revision_id is required")
		}
		resp, err := cw.RollbackMemoryRevision(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("revision_id=%d", req.RevisionID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("revision_id=%d target=%s", req.RevisionID, resp.TargetType))
		return resp, nil, true

	case protocol.ActionCreateWorkroomSchedule:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.CreateWorkroomScheduleRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		if req.RoomID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_room_id", "room_id is required")
		}
		resp, err := cw.CreateWorkroomSchedule(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, "room_id="+req.RoomID, err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, resp.Schedule.ID))
		return resp, nil, true

	case protocol.ActionUpdateWorkroomSchedule:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.UpdateWorkroomScheduleRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.ScheduleID = strings.TrimSpace(req.ScheduleID)
		if req.RoomID == "" || req.ScheduleID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and schedule_id are required")
		}
		resp, err := cw.UpdateWorkroomSchedule(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, resp.Schedule.ID))
		return resp, nil, true

	case protocol.ActionDeleteWorkroomSchedule:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.DeleteWorkroomScheduleRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.ScheduleID = strings.TrimSpace(req.ScheduleID)
		if req.RoomID == "" || req.ScheduleID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and schedule_id are required")
		}
		resp, err := cw.DeleteWorkroomSchedule(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID))
		return resp, nil, true

	case protocol.ActionTriggerWorkroomSchedule:
		cw, rpcErr := tc.requireCoworkerWriteService(env.Action)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req, rpcErr := unmarshalCoworkerWritePayload[protocol.TriggerWorkroomScheduleRequest](tc, env)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		req.RoomID = strings.TrimSpace(req.RoomID)
		req.ScheduleID = strings.TrimSpace(req.ScheduleID)
		if req.RoomID == "" || req.ScheduleID == "" {
			return tc.coworkerWriteBadRequest(env.Action, "missing_required_fields", "room_id and schedule_id are required")
		}
		resp, err := cw.TriggerWorkroomSchedule(ctx, req)
		if err != nil {
			return tc.coworkerWriteError(env.Action, fmt.Sprintf("room_id=%s schedule_id=%s", req.RoomID, req.ScheduleID), err)
		}
		tc.guard.RecordAudit(env.Action, "ok", fmt.Sprintf("room_id=%s schedule_id=%s msg_id=%d", req.RoomID, req.ScheduleID, resp.Message.ID))
		return resp, nil, true

	default:
		return nil, nil, false
	}
}
