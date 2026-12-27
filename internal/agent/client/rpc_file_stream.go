package client

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const fileStreamRPCTimeout = 10 * time.Minute

type activeFileStream struct {
	cancel     context.CancelFunc
	credits    atomic.Int64
	creditWake chan struct{}
}

func (s *activeFileStream) addCredits(n int) {
	if n <= 0 {
		return
	}
	s.credits.Add(int64(n))
	select {
	case s.creditWake <- struct{}{}:
	default:
	}
}

func (s *activeFileStream) acquireCredit(ctx context.Context) bool {
	for {
		cur := s.credits.Load()
		if cur > 0 {
			if s.credits.CompareAndSwap(cur, cur-1) {
				return true
			}
			continue
		}
		select {
		case <-ctx.Done():
			return false
		case <-s.creditWake:
		}
	}
}

func (tc *TunnelClient) registerActiveStream(id string, cancel context.CancelFunc, initCredits int) *activeFileStream {
	if initCredits <= 0 {
		initCredits = protocol.MediaStreamInitialCredits
	}
	st := &activeFileStream{
		cancel:     cancel,
		creditWake: make(chan struct{}, 1),
	}
	st.credits.Store(int64(initCredits))
	tc.streamMu.Lock()
	if tc.activeStreams == nil {
		tc.activeStreams = make(map[string]*activeFileStream)
	}
	tc.activeStreams[id] = st
	tc.streamMu.Unlock()
	return st
}

func (tc *TunnelClient) unregisterActiveStream(id string) {
	tc.streamMu.Lock()
	delete(tc.activeStreams, id)
	tc.streamMu.Unlock()
}

func (tc *TunnelClient) handleFileStreamAck(payload json.RawMessage) {
	var p protocol.FileStreamAckRequest
	if err := json.Unmarshal(payload, &p); err != nil {
		return
	}
	streamID := strings.TrimSpace(p.StreamID)
	if streamID == "" || p.Grant <= 0 {
		return
	}
	tc.streamMu.Lock()
	st := tc.activeStreams[streamID]
	tc.streamMu.Unlock()
	if st != nil {
		st.addCredits(p.Grant)
	}
}

func (tc *TunnelClient) handleFileStreamCancel(payload json.RawMessage) {
	var p protocol.FileStreamCancelRequest
	if err := json.Unmarshal(payload, &p); err != nil {
		return
	}
	streamID := strings.TrimSpace(p.StreamID)
	if streamID == "" {
		return
	}
	tc.streamMu.Lock()
	st := tc.activeStreams[streamID]
	tc.streamMu.Unlock()
	if st != nil {
		st.cancel()
	}
}

func (tc *TunnelClient) handleFileStreamRangeRPC(rpcCtx, connCtx context.Context, ac *activeConn, req protocol.WireFrame) {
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

	var p protocol.FileStreamRangeRequest
	if err := json.Unmarshal(req.Payload, &p); err != nil {
		sendError(&protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_stream_range"})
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

	streamCtx, streamCancel := context.WithCancel(rpcCtx)
	defer streamCancel()

	initCredits := p.InitCredits
	if initCredits <= 0 || initCredits > 64 {
		initCredits = protocol.MediaStreamInitialCredits
	}
	activeStream := tc.registerActiveStream(req.ID, streamCancel, initCredits)
	defer tc.unregisterActiveStream(req.ID)

	opened, rpcErr := tc.files.OpenVideoRange(p.ProjectPath, p.Path, p)
	if streamCtx.Err() != nil || connCtx.Err() != nil {
		_ = opened.Close()
		return
	}
	if rpcErr != nil {
		sendError(rpcErr)
		return
	}
	defer func() { _ = opened.Close() }()

	// HEAD or 416 Range Not Satisfiable: reply with metadata only (no body chunks).
	if p.HeadOnly || opened.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		raw, err := marshalNoEscape(protocol.FileStreamHeadResponse{
			Path:       opened.Path,
			MIMEType:   opened.MIMEType,
			TotalSize:  opened.TotalSize,
			RangeStart: opened.RangeStart,
			RangeEnd:   opened.RangeEnd,
			ETag:       opened.ETag,
			StatusCode: opened.StatusCode,
		})
		if err != nil {
			sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()})
			return
		}
		_ = tc.writeFrameTo(streamCtx, ac, protocol.WireFrame{
			Type:      protocol.FrameTypeRPCResponse,
			ID:        req.ID,
			Action:    req.Action,
			MachineID: tc.cfg.MachineID,
			Payload:   raw,
		})
		return
	}

	remaining := opened.RangeEnd - opened.RangeStart + 1
	buf := make([]byte, protocol.MediaStreamChunkSize)
	chunkIdx := 0

	for remaining > 0 {
		if !activeStream.acquireCredit(streamCtx) {
			return
		}
		if streamCtx.Err() != nil || connCtx.Err() != nil {
			return
		}

		toRead := int64(len(buf))
		if toRead > remaining {
			toRead = remaining
		}
		n, rerr := io.ReadFull(opened.File, buf[:toRead])
		if rerr != nil && rerr != io.EOF && rerr != io.ErrUnexpectedEOF {
			if chunkIdx == 0 {
				sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: rerr.Error()})
			}
			return
		}
		if n <= 0 {
			return
		}
		remaining -= int64(n)
		isFinal := remaining == 0

		frameBytes, err := protocol.EncodeMediaStreamFrame(protocol.MediaStreamFrameHeader{
			ID:         req.ID,
			Path:       opened.Path,
			MIMEType:   opened.MIMEType,
			TotalSize:  opened.TotalSize,
			RangeStart: opened.RangeStart,
			RangeEnd:   opened.RangeEnd,
			ETag:       opened.ETag,
			StatusCode: opened.StatusCode,
			ChunkIndex: chunkIdx,
			Final:      isFinal,
		}, buf[:n])
		if err != nil {
			if chunkIdx == 0 {
				sendError(&protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()})
			}
			return
		}
		if err := tc.writeBinaryTo(streamCtx, ac, frameBytes); err != nil {
			return
		}
		chunkIdx++
		if isFinal {
			return
		}
	}
}
