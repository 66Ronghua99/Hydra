package client

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (tc *TunnelClient) handleFileReadRawRPC(rpcCtx, connCtx context.Context, ac *activeConn, req protocol.WireFrame) {
	sendError := func(rpcErr *protocol.RPCError) {
		if rpcCtx.Err() != nil || connCtx.Err() != nil {
			return
		}
		_ = tc.writeFrameTo(rpcCtx, ac, protocol.WireFrame{
			Type:      protocol.FrameTypeRPCResponse,
			ID:        req.ID,
			Action:    req.Action,
			MachineID: tc.cfg.MachineID,
			Error:     rpcErr,
		})
	}

	var p protocol.FileReadRawRequest
	if err := json.Unmarshal(req.Payload, &p); err != nil {
		sendError(&protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_read_raw"})
		return
	}
	p.ProjectPath = strings.TrimSpace(p.ProjectPath)
	if p.ProjectPath == "" || strings.TrimSpace(p.Path) == "" {
		sendError(&protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project_path and path are required"})
		return
	}
	if tc.files == nil {
		sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"})
		return
	}

	res, rpcErr := tc.files.ReadFileRaw(p.ProjectPath, p.Path, p.IfNoneMatch, p.Download)
	if rpcCtx.Err() != nil || connCtx.Err() != nil {
		return
	}
	if rpcErr != nil {
		sendError(rpcErr)
		return
	}
	if res.NotModified {
		raw, err := marshalNoEscape(protocol.FileReadRawNotModified{
			Path:        res.Path,
			MIMEType:    res.MIMEType,
			Size:        res.Size,
			ETag:        res.ETag,
			NotModified: true,
		})
		if err != nil {
			sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()})
			return
		}
		_ = tc.writeFrameTo(rpcCtx, ac, protocol.WireFrame{
			Type:      protocol.FrameTypeRPCResponse,
			ID:        req.ID,
			Action:    req.Action,
			MachineID: tc.cfg.MachineID,
			Payload:   raw,
		})
		return
	}

	if !p.Chunked || len(res.Data) <= protocol.RawFileChunkSize {
		frameBytes, err := protocol.EncodeRawFileFrame(protocol.RawFileFrameHeader{
			ID:       req.ID,
			Path:     res.Path,
			MIMEType: res.MIMEType,
			Size:     res.Size,
			ETag:     res.ETag,
			Download: p.Download,
		}, res.Data)
		if err != nil {
			sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()})
			return
		}
		_ = tc.writeBinaryTo(rpcCtx, ac, frameBytes)
		return
	}

	totalChunks := (len(res.Data) + protocol.RawFileChunkSize - 1) / protocol.RawFileChunkSize
	for i := 0; i < totalChunks; i++ {
		if rpcCtx.Err() != nil || connCtx.Err() != nil {
			return
		}
		start := i * protocol.RawFileChunkSize
		end := start + protocol.RawFileChunkSize
		if end > len(res.Data) {
			end = len(res.Data)
		}
		frameBytes, err := protocol.EncodeRawFileFrame(protocol.RawFileFrameHeader{
			ID:          req.ID,
			Path:        res.Path,
			MIMEType:    res.MIMEType,
			Size:        res.Size,
			ETag:        res.ETag,
			ChunkIndex:  i,
			TotalChunks: totalChunks,
			Download:    p.Download,
		}, res.Data[start:end])
		if err != nil {
			if i == 0 {
				sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()})
			}
			return
		}
		if err := tc.writeBinaryTo(rpcCtx, ac, frameBytes); err != nil {
			return
		}
	}
}
