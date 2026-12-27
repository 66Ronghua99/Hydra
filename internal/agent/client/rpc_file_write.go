package client

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (tc *TunnelClient) dispatchFileWrite(_ context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionFileWrite:
		if tc.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "file service not configured"}, true
		}
		var req protocol.FileWriteRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_write payload"}, true
		}
		resp, rpcErr := tc.files.WriteFile(req)
		if rpcErr != nil {
			tc.recordFileWriteAudit(env, "denied", fmt.Sprintf("req_id=%s project=%q path=%q err=%s", env.ReqID, req.ProjectPath, req.Path, rpcErr.Code))
			return nil, rpcErr, true
		}
		tc.recordFileWriteAudit(env, "ok", fmt.Sprintf("req_id=%s project=%q path=%q bytes=%d", env.ReqID, req.ProjectPath, resp.Path, resp.SizeBytes))
		return resp, nil, true

	case protocol.ActionFileCreate:
		if tc.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "file service not configured"}, true
		}
		var req protocol.FileCreateRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_create payload"}, true
		}
		resp, rpcErr := tc.files.CreateFile(req)
		if rpcErr != nil {
			tc.recordFileWriteAudit(env, "denied", fmt.Sprintf("req_id=%s project=%q path=%q err=%s", env.ReqID, req.ProjectPath, req.Path, rpcErr.Code))
			return nil, rpcErr, true
		}
		tc.recordFileWriteAudit(env, "ok", fmt.Sprintf("req_id=%s project=%q path=%q bytes=%d", env.ReqID, req.ProjectPath, resp.Path, resp.SizeBytes))
		return resp, nil, true

	case protocol.ActionFileMkdir:
		if tc.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "file service not configured"}, true
		}
		var req protocol.FileMkdirRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_mkdir payload"}, true
		}
		resp, rpcErr := tc.files.Mkdir(req)
		if rpcErr != nil {
			tc.recordFileWriteAudit(env, "denied", fmt.Sprintf("req_id=%s project=%q path=%q err=%s", env.ReqID, req.ProjectPath, req.Path, rpcErr.Code))
			return nil, rpcErr, true
		}
		tc.recordFileWriteAudit(env, "ok", fmt.Sprintf("req_id=%s project=%q path=%q", env.ReqID, req.ProjectPath, resp.Path))
		return resp, nil, true

	case protocol.ActionFileRename:
		if tc.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "file service not configured"}, true
		}
		var req protocol.FileRenameRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_rename payload"}, true
		}
		resp, rpcErr := tc.files.Rename(req)
		if rpcErr != nil {
			tc.recordFileWriteAudit(env, "denied", fmt.Sprintf("req_id=%s project=%q from=%q to=%q err=%s", env.ReqID, req.ProjectPath, req.FromPath, req.ToPath, rpcErr.Code))
			return nil, rpcErr, true
		}
		tc.recordFileWriteAudit(env, "ok", fmt.Sprintf("req_id=%s project=%q from=%q to=%q", env.ReqID, req.ProjectPath, resp.FromPath, resp.ToPath))
		return resp, nil, true

	case protocol.ActionFileDelete:
		if tc.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "file service not configured"}, true
		}
		var req protocol.FileDeleteRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_delete payload"}, true
		}
		resp, rpcErr := tc.files.Delete(req)
		if rpcErr != nil {
			tc.recordFileWriteAudit(env, "denied", fmt.Sprintf("req_id=%s project=%q path=%q recursive=%t err=%s", env.ReqID, req.ProjectPath, req.Path, req.Recursive, rpcErr.Code))
			return nil, rpcErr, true
		}
		tc.recordFileWriteAudit(env, "ok", fmt.Sprintf("req_id=%s project=%q path=%q deleted=%d", env.ReqID, req.ProjectPath, resp.Path, resp.DeletedCount))
		return resp, nil, true

	default:
		return nil, nil, false
	}
}

// recordFileWriteAudit writes ONLY sanitized metadata (action, req_id, path summary, byte count).
// File contents are NEVER logged or persisted to the audit log.
func (tc *TunnelClient) recordFileWriteAudit(env protocol.SignedWriteEnvelope, status, detail string) {
	if tc.guard != nil {
		tc.guard.RecordAudit(env.Action, status, detail)
	}
}
