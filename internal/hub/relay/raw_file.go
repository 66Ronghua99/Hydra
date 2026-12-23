package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	rawFileCSP            = "default-src 'none'; sandbox; frame-ancestors 'none'"
	rawFilePendingBufSize = 128
)

var errRawFileInvalid = errors.New("invalid binary media response from agent")

type rawFileReply struct {
	header    protocol.RawFileFrameHeader
	body      []byte
	textFrame *protocol.WireFrame
}

type rawFileWaiter struct {
	ch       chan rawFileReply
	overflow chan struct{}
	overOnce sync.Once
}

func newRawFileWaiter() *rawFileWaiter {
	return &rawFileWaiter{
		ch:       make(chan rawFileReply, rawFilePendingBufSize),
		overflow: make(chan struct{}),
	}
}

func (w *rawFileWaiter) deliver(reply rawFileReply) {
	select {
	case w.ch <- reply:
	default:
		w.overOnce.Do(func() { close(w.overflow) })
	}
}

func (mc *machineConn) deliverRawBinary(hdr protocol.RawFileFrameHeader, body []byte) {
	mc.pendMu.Lock()
	var waiter *rawFileWaiter
	if mc.pendingRaw != nil {
		waiter = mc.pendingRaw[hdr.ID]
	}
	mc.pendMu.Unlock()
	if waiter == nil {
		return
	}
	waiter.deliver(rawFileReply{header: hdr, body: body})
}

func (mc *machineConn) callRawFile(ctx context.Context, req protocol.FileReadRawRequest) (rawFileReply, error) {
	if err := ctx.Err(); err != nil {
		return rawFileReply{}, err
	}
	select {
	case <-mc.closed:
		return rawFileReply{}, errMachineDisconnected
	default:
	}

	req.Chunked = true
	payload, err := marshalNoEscape(req)
	if err != nil {
		return rawFileReply{}, err
	}

	reqID := uuid.NewString()
	waiter := newRawFileWaiter()
	mc.pendMu.Lock()
	if mc.pendingRaw == nil {
		mc.pendingRaw = make(map[string]*rawFileWaiter)
	}
	mc.pendingRaw[reqID] = waiter
	mc.pendMu.Unlock()
	defer func() {
		mc.pendMu.Lock()
		delete(mc.pendingRaw, reqID)
		mc.pendMu.Unlock()
	}()

	if err := mc.sendFrame(protocol.WireFrame{
		Type:      protocol.FrameTypeRPCRequest,
		ID:        reqID,
		Action:    protocol.ActionFileReadRaw,
		MachineID: mc.id,
		Payload:   payload,
	}); err != nil {
		select {
		case <-mc.closed:
			return rawFileReply{}, errMachineDisconnected
		default:
			return rawFileReply{}, err
		}
	}

	nextReply := func() (rawFileReply, error) {
		select {
		case <-waiter.overflow:
			return rawFileReply{}, fmt.Errorf("%w: chunk queue overflow", errRawFileInvalid)
		default:
		}
		select {
		case <-waiter.overflow:
			return rawFileReply{}, fmt.Errorf("%w: chunk queue overflow", errRawFileInvalid)
		case reply := <-waiter.ch:
			return reply, nil
		case <-mc.closed:
			return rawFileReply{}, errMachineDisconnected
		case <-ctx.Done():
			return rawFileReply{}, ctx.Err()
		}
	}

	first, err := nextReply()
	if err != nil {
		return rawFileReply{}, err
	}
	if first.textFrame != nil {
		return first, nil
	}
	if first.header.TotalChunks == 0 {
		// Legacy single-frame HYB1 response (old Agent or <= 128 KiB payload).
		return first, nil
	}

	// Chunked HYB1 reassembly (strict fail-closed -> 502 on any violation).
	hdr := first.header
	if hdr.ChunkIndex != 0 ||
		hdr.TotalChunks < 1 || hdr.TotalChunks > protocol.MaxRawFileChunks ||
		hdr.Size <= 0 || hdr.Size > protocol.MaxRawFilePayloadBytes ||
		!protocol.IsAllowedRawBinaryMIME(hdr.MIMEType) ||
		hasRawControlChars(hdr.ETag) || hasRawControlChars(hdr.Path) ||
		len(first.body) == 0 || int64(len(first.body)) > hdr.Size {
		return rawFileReply{}, fmt.Errorf("%w: invalid initial chunk metadata", errRawFileInvalid)
	}

	initCap := int(hdr.Size)
	if hdr.TotalChunks > 1 && len(first.body) < protocol.RawFileChunkSize/2 && initCap > len(first.body)*2 {
		initCap = len(first.body) * 2
	}
	assembled := make([]byte, 0, initCap)
	assembled = append(assembled, first.body...)

	for expectedIdx := 1; expectedIdx < hdr.TotalChunks; expectedIdx++ {
		chunk, err := nextReply()
		if err != nil {
			return rawFileReply{}, err
		}
		if chunk.textFrame != nil {
			return rawFileReply{}, fmt.Errorf("%w: unexpected text frame mid-stream", errRawFileInvalid)
		}
		chdr := chunk.header
		if chdr.ChunkIndex != expectedIdx ||
			chdr.TotalChunks != hdr.TotalChunks ||
			chdr.Size != hdr.Size ||
			chdr.MIMEType != hdr.MIMEType ||
			chdr.ETag != hdr.ETag ||
			chdr.Path != hdr.Path ||
			len(chunk.body) == 0 ||
			int64(len(assembled))+int64(len(chunk.body)) > hdr.Size {
			return rawFileReply{}, fmt.Errorf("%w: chunk %d integrity mismatch", errRawFileInvalid, expectedIdx)
		}
		assembled = append(assembled, chunk.body...)
	}

	select {
	case <-waiter.overflow:
		return rawFileReply{}, fmt.Errorf("%w: chunk queue overflow", errRawFileInvalid)
	default:
	}
	if int64(len(assembled)) != hdr.Size {
		return rawFileReply{}, fmt.Errorf("%w: assembled size %d does not match declared size %d", errRawFileInvalid, len(assembled), hdr.Size)
	}

	return rawFileReply{
		header: hdr,
		body:   assembled,
	}, nil
}

func (rt *Router) handleRawFile(w http.ResponseWriter, r *http.Request) {
	if errMsg, ok := security.ValidateRawFileFetch(rt.publicBaseURL, rt.isTailscaleServe(), r); !ok {
		writeRawFileError(w, http.StatusForbidden, protocol.ErrUnauthorized, errMsg)
		return
	}

	machineID := strings.TrimSpace(r.PathValue("id"))
	if machineID == "" || hasRawControlChars(machineID) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid machine id")
		return
	}

	q := r.URL.Query()
	projectPath := q.Get("project_path")
	filePath := q.Get("path")
	if strings.TrimSpace(projectPath) == "" || strings.TrimSpace(filePath) == "" ||
		hasRawControlChars(projectPath) || hasRawControlChars(filePath) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid file query parameters")
		return
	}

	ifNoneMatch, inmSingleOK := security.SingleHeaderValue(r.Header, "If-None-Match")
	if !inmSingleOK {
		writeRawFileError(w, http.StatusForbidden, protocol.ErrUnauthorized, "duplicate If-None-Match header")
		return
	}
	if len(ifNoneMatch) > protocol.MaxIfNoneMatchBytes || hasRawControlChars(ifNoneMatch) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid If-None-Match header")
		return
	}

	rt.mu.RLock()
	mc, online := rt.machines[machineID]
	rt.mu.RUnlock()
	if !online || mc == nil {
		writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine is offline")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), rt.effectiveRawFileTimeout())
	defer cancel()

	reply, err := mc.callRawFile(ctx, protocol.FileReadRawRequest{
		ProjectPath: projectPath,
		Path:        filePath,
		IfNoneMatch: ifNoneMatch,
	})
	if err != nil {
		if errors.Is(err, errMachineDisconnected) {
			writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine disconnected")
			return
		}
		if errors.Is(err, errRawFileInvalid) {
			writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid binary media response from agent")
			return
		}
		writeRawFileError(w, http.StatusGatewayTimeout, protocol.ErrInternal, "machine request timed out")
		return
	}

	if reply.textFrame != nil {
		rt.writeRawFileTextReply(w, reply.textFrame)
		return
	}

	// Secondary Hub MIME allowlist & metadata validation (fail-closed 502).
	if !protocol.IsAllowedRawBinaryMIME(reply.header.MIMEType) ||
		len(reply.body) > protocol.MaxRawFilePayloadBytes ||
		int64(len(reply.body)) != reply.header.Size ||
		hasRawControlChars(reply.header.ETag) ||
		hasRawControlChars(reply.header.Path) {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid binary media response from agent")
		return
	}

	setRawFileDefenseHeaders(w.Header())
	w.Header().Set("Content-Type", reply.header.MIMEType)
	w.Header().Set("Content-Length", strconv.Itoa(len(reply.body)))
	if reply.header.ETag != "" {
		w.Header().Set("ETag", reply.header.ETag)
	}
	if reply.header.Path != "" {
		w.Header().Set("X-Hydra-File-Path", url.PathEscape(reply.header.Path))
	}
	w.Header().Set("X-Hydra-File-Size", strconv.FormatInt(reply.header.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(reply.body)
}

func (rt *Router) writeRawFileTextReply(w http.ResponseWriter, frame *protocol.WireFrame) {
	if frame.Error != nil {
		msg := strings.TrimSpace(frame.Error.Message)
		switch frame.Error.Code {
		case protocol.ErrBadRequest:
			if strings.HasPrefix(msg, "unknown action:") {
				writeRawFileError(w, http.StatusNotImplemented, protocol.ErrNotSupported, "agent does not support raw binary file transfer")
				return
			}
			writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid file request")
			return
		case protocol.ErrUnsupportedMedia:
			writeRawFileError(w, http.StatusUnsupportedMediaType, protocol.ErrUnsupportedMedia, "file is not an allowlisted binary media")
			return
		case protocol.ErrPayloadTooLarge:
			writeRawFileError(w, http.StatusRequestEntityTooLarge, protocol.ErrPayloadTooLarge, "binary preview exceeds 10 MiB limit")
			return
		case protocol.ErrPathForbidden:
			writeRawFileError(w, http.StatusForbidden, protocol.ErrPathForbidden, "file access forbidden")
			return
		case protocol.ErrUnauthorized:
			writeRawFileError(w, http.StatusUnauthorized, protocol.ErrUnauthorized, "unauthorized")
			return
		case protocol.ErrNotFound:
			writeRawFileError(w, http.StatusNotFound, protocol.ErrNotFound, "file not found")
			return
		default:
			writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "failed to read raw file")
			return
		}
	}

	var nm protocol.FileReadRawNotModified
	if err := json.Unmarshal(frame.Payload, &nm); err != nil ||
		!nm.NotModified ||
		!protocol.IsAllowedRawBinaryMIME(nm.MIMEType) ||
		strings.TrimSpace(nm.ETag) == "" ||
		hasRawControlChars(nm.ETag) {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid 304 response from agent")
		return
	}

	setRawFileDefenseHeaders(w.Header())
	w.Header().Set("ETag", nm.ETag)
	w.WriteHeader(http.StatusNotModified)
}

func setRawFileDefenseHeaders(h http.Header) {
	h.Set("Cache-Control", "no-store")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", rawFileCSP)
	h.Set("Content-Disposition", "attachment")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
}

func writeRawFileError(w http.ResponseWriter, status int, code protocol.ErrorCode, msg string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Referrer-Policy", "no-referrer")
	writeRelayJSON(w, status, map[string]string{
		"code":  string(code),
		"error": msg,
	})
}

func hasRawControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}
