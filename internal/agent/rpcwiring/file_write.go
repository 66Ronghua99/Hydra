package rpcwiring

import (
	"context"
	"fmt"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func registerFileWrite[Req, Resp any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	timeout time.Duration,
	exec func(req Req) (Resp, *protocol.RPCError),
	denyDetail func(env protocol.SignedWriteEnvelope, req Req, rpcErr *protocol.RPCError) string,
	okDetail func(env protocol.SignedWriteEnvelope, req Req, resp Resp) string,
) {
	r.RegisterSignedWrite(action, timeout, func(_ context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		if d.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "file service not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](action, env.Payload, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := exec(req)
		if rpcErr != nil {
			d.recordFileWriteAudit(env, "denied", denyDetail(env, req, rpcErr))
			return nil, rpcErr
		}
		d.recordFileWriteAudit(env, "ok", okDetail(env, req, resp))
		return resp, nil
	})
}

func (d *Dispatcher) registerFileWriteHandlers(r client.WriteRegistrar) {
	registerFileWrite(d, r, protocol.ActionFileWrite, 0,
		func(req protocol.FileWriteRequest) (*protocol.FileWriteResponse, *protocol.RPCError) {
			return d.files.WriteFile(req)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileWriteRequest, rpcErr *protocol.RPCError) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q err=%s", env.ReqID, req.ProjectPath, req.Path, rpcErr.Code)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileWriteRequest, resp *protocol.FileWriteResponse) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q bytes=%d", env.ReqID, req.ProjectPath, resp.Path, resp.SizeBytes)
		},
	)
	registerFileWrite(d, r, protocol.ActionFileCreate, 0,
		func(req protocol.FileCreateRequest) (*protocol.FileCreateResponse, *protocol.RPCError) {
			return d.files.CreateFile(req)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileCreateRequest, rpcErr *protocol.RPCError) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q err=%s", env.ReqID, req.ProjectPath, req.Path, rpcErr.Code)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileCreateRequest, resp *protocol.FileCreateResponse) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q bytes=%d", env.ReqID, req.ProjectPath, resp.Path, resp.SizeBytes)
		},
	)
	registerFileWrite(d, r, protocol.ActionFileMkdir, 0,
		func(req protocol.FileMkdirRequest) (*protocol.FileMkdirResponse, *protocol.RPCError) {
			return d.files.Mkdir(req)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileMkdirRequest, rpcErr *protocol.RPCError) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q err=%s", env.ReqID, req.ProjectPath, req.Path, rpcErr.Code)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileMkdirRequest, resp *protocol.FileMkdirResponse) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q", env.ReqID, req.ProjectPath, resp.Path)
		},
	)
	registerFileWrite(d, r, protocol.ActionFileRename, 0,
		func(req protocol.FileRenameRequest) (*protocol.FileRenameResponse, *protocol.RPCError) {
			return d.files.Rename(req)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileRenameRequest, rpcErr *protocol.RPCError) string {
			return fmt.Sprintf("req_id=%s project=%q from=%q to=%q err=%s", env.ReqID, req.ProjectPath, req.FromPath, req.ToPath, rpcErr.Code)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileRenameRequest, resp *protocol.FileRenameResponse) string {
			return fmt.Sprintf("req_id=%s project=%q from=%q to=%q", env.ReqID, req.ProjectPath, resp.FromPath, resp.ToPath)
		},
	)
	registerFileWrite(d, r, protocol.ActionFileDelete, fileTreeTimeout,
		func(req protocol.FileDeleteRequest) (*protocol.FileDeleteResponse, *protocol.RPCError) {
			return d.files.Delete(req)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileDeleteRequest, rpcErr *protocol.RPCError) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q recursive=%t err=%s", env.ReqID, req.ProjectPath, req.Path, req.Recursive, rpcErr.Code)
		},
		func(env protocol.SignedWriteEnvelope, req protocol.FileDeleteRequest, resp *protocol.FileDeleteResponse) string {
			return fmt.Sprintf("req_id=%s project=%q path=%q deleted=%d", env.ReqID, req.ProjectPath, resp.Path, resp.DeletedCount)
		},
	)
}

// recordFileWriteAudit writes ONLY sanitized metadata (action, req_id, path summary, byte count).
// File contents are NEVER logged or persisted to the audit log.
func (d *Dispatcher) recordFileWriteAudit(env protocol.SignedWriteEnvelope, status, detail string) {
	if d.guard != nil {
		d.guard.RecordAudit(env.Action, status, detail)
	}
}
