package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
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

	downloadRaw := strings.TrimSpace(q.Get("download"))
	download := downloadRaw == "1" || strings.EqualFold(downloadRaw, "true")

	rt.streamRawFile(ctx, w, mc, protocol.FileReadRawRequest{
		ProjectPath: projectPath,
		Path:        filePath,
		IfNoneMatch: ifNoneMatch,
		Chunked:     true,
		Download:    download,
	})
}

// streamRawFile proxies HYB1 binary file chunks directly from agent-server to
// http.ResponseWriter without buffering the full <=10 MiB payload in Hub RAM.
// Pre-header / chunk-0 violations return strict 502/503/504 HTTP errors;
// post-chunk-0 mid-stream faults abort before completing Content-Length so the
// HTTP client observes io.ErrUnexpectedEOF (matching media_stream.go).
func (rt *Router) streamRawFile(ctx context.Context, w http.ResponseWriter, mc *machineConn, req protocol.FileReadRawRequest) {
	if err := ctx.Err(); err != nil {
		writeRawFileError(w, http.StatusGatewayTimeout, protocol.ErrInternal, "machine request timed out")
		return
	}
	if mc.isClosed() {
		writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine disconnected")
		return
	}

	payload, err := marshalNoEscape(req)
	if err != nil {
		writeRawFileError(w, http.StatusInternalServerError, protocol.ErrInternal, "failed to encode file request")
		return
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
		if mc.isClosed() {
			writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine disconnected")
			return
		}
		writeRawFileError(w, http.StatusGatewayTimeout, protocol.ErrInternal, "machine request timed out")
		return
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
	if first.textFrame != nil {
		rt.writeRawFileTextReply(w, first.textFrame, req.Download)
		return
	}

	isAllowedMIME := func(mime string) bool {
		if req.Download {
			return protocol.IsAllowedRawDownloadMIME(mime)
		}
		return protocol.IsAllowedRawBinaryMIME(mime)
	}

	hdr := first.header
	if hdr.TotalChunks == 0 {
		// Legacy single-frame HYB1 response (old Agent or <= 128 KiB payload).
		if !isAllowedMIME(hdr.MIMEType) ||
			len(first.body) > protocol.MaxRawFilePayloadBytes ||
			int64(len(first.body)) != hdr.Size ||
			hasRawControlChars(hdr.ETag) ||
			hasRawControlChars(hdr.Path) {
			writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid binary media response from agent")
			return
		}
		writeRawFileOKHeaders(w.Header(), hdr, req.Download)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(first.body)
		return
	}

	// Strict chunk-0 metadata validation before committing HTTP 200 headers.
	if hdr.ChunkIndex != 0 ||
		hdr.TotalChunks < 1 || hdr.TotalChunks > protocol.MaxRawFileChunks ||
		hdr.Size <= 0 || hdr.Size > protocol.MaxRawFilePayloadBytes ||
		!isAllowedMIME(hdr.MIMEType) ||
		hasRawControlChars(hdr.ETag) || hasRawControlChars(hdr.Path) ||
		len(first.body) == 0 || int64(len(first.body)) > hdr.Size ||
		(hdr.TotalChunks == 1 && int64(len(first.body)) != hdr.Size) {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid binary media response from agent")
		return
	}

	writeRawFileOKHeaders(w.Header(), hdr, req.Download)
	w.WriteHeader(http.StatusOK)

	flusher, _ := w.(http.Flusher)
	if _, err := w.Write(first.body); err != nil {
		return
	}
	if flusher != nil {
		flusher.Flush()
	}

	written := int64(len(first.body))
	for expectedIdx := 1; expectedIdx < hdr.TotalChunks; expectedIdx++ {
		chunk, err := nextReply()
		if err != nil || chunk.textFrame != nil {
			return
		}
		chdr := chunk.header
		nextWritten := written + int64(len(chunk.body))
		if chdr.ChunkIndex != expectedIdx ||
			chdr.TotalChunks != hdr.TotalChunks ||
			chdr.Size != hdr.Size ||
			chdr.MIMEType != hdr.MIMEType ||
			chdr.ETag != hdr.ETag ||
			chdr.Path != hdr.Path ||
			len(chunk.body) == 0 ||
			nextWritten > hdr.Size ||
			(expectedIdx == hdr.TotalChunks-1 && nextWritten != hdr.Size) {
			return
		}
		if _, err := w.Write(chunk.body); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
		written = nextWritten
	}
}

func writeRawFileOKHeaders(h http.Header, hdr protocol.RawFileFrameHeader, download bool) {
	setRawFileDefenseHeaders(h)
	if download && hdr.Path != "" {
		if base := sanitizeAttachmentFilename(path.Base(strings.ReplaceAll(hdr.Path, "\\", "/"))); base != "" {
			asciiName := asciiAttachmentFallback(base)
			h.Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, asciiName, url.PathEscape(base)))
		}
	}
	h.Set("Content-Type", hdr.MIMEType)
	h.Set("Content-Length", strconv.FormatInt(hdr.Size, 10))
	if hdr.ETag != "" {
		h.Set("ETag", hdr.ETag)
	}
	if hdr.Path != "" {
		h.Set("X-Hydra-File-Path", url.PathEscape(hdr.Path))
	}
	h.Set("X-Hydra-File-Size", strconv.FormatInt(hdr.Size, 10))
}

func asciiAttachmentFallback(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 0x20 && r <= 0x7e {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" || strings.Trim(out, "_.") == "" {
		return "download"
	}
	return out
}

func sanitizeAttachmentFilename(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r < 0x20 || r == 0x7f || r == '"' || r == '\\' || r == '/' || r == ';' {
			continue
		}
		b.WriteRune(r)
		if b.Len() >= 180 {
			break
		}
	}
	s := strings.TrimSpace(b.String())
	if s == "" || s == "." || s == ".." {
		return ""
	}
	return s
}

func (rt *Router) writeRawFileTextReply(w http.ResponseWriter, frame *protocol.WireFrame, download bool) {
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
			writeRawFileError(w, http.StatusRequestEntityTooLarge, protocol.ErrPayloadTooLarge, "raw file exceeds 64 MiB limit")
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
	if err := json.Unmarshal(frame.Payload, &nm); err != nil {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid 304 response from agent")
		return
	}
	var mimeOK bool
	if download {
		mimeOK = protocol.IsAllowedRawDownloadMIME(nm.MIMEType)
	} else {
		mimeOK = protocol.IsAllowedRawBinaryMIME(nm.MIMEType)
	}
	if !nm.NotModified ||
		!mimeOK ||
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
