package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	mediaStreamWaiterBufSize            = 24
	mediaStreamIdleTimeout              = 60 * time.Second
	mediaStreamMaxDuration              = 10 * time.Minute
	mediaTicketBodyLimit                = 16 << 10
	maxConcurrentMediaStreamsPerMachine = 6
)

type activeMediaStreamEntry struct {
	deviceID   string
	cancel     context.CancelFunc
	abortWrite func()
}

func (rt *Router) registerActiveMediaStream(streamID, deviceID string, cancel context.CancelFunc, abortWrite func()) {
	rt.mediaStreamMu.Lock()
	if rt.activeMediaStreams == nil {
		rt.activeMediaStreams = make(map[string]activeMediaStreamEntry)
	}
	rt.activeMediaStreams[streamID] = activeMediaStreamEntry{
		deviceID:   deviceID,
		cancel:     cancel,
		abortWrite: abortWrite,
	}
	rt.mediaStreamMu.Unlock()
}

func (rt *Router) unregisterActiveMediaStream(streamID string) {
	rt.mediaStreamMu.Lock()
	delete(rt.activeMediaStreams, streamID)
	rt.mediaStreamMu.Unlock()
}

func (rt *Router) cancelDeviceMediaStreams(deviceID string) {
	rt.mediaStreamMu.Lock()
	var toCancel []activeMediaStreamEntry
	for id, entry := range rt.activeMediaStreams {
		if deviceID == "" || entry.deviceID == deviceID {
			toCancel = append(toCancel, entry)
			delete(rt.activeMediaStreams, id)
		}
	}
	rt.mediaStreamMu.Unlock()
	for _, entry := range toCancel {
		if entry.cancel != nil {
			entry.cancel()
		}
		if entry.abortWrite != nil {
			entry.abortWrite()
		}
	}
}

func (mc *machineConn) tryAcquireStreamSlot() bool {
	mc.pendMu.Lock()
	if mc.streamSem == nil {
		mc.streamSem = make(chan struct{}, maxConcurrentMediaStreamsPerMachine)
	}
	sem := mc.streamSem
	mc.pendMu.Unlock()
	select {
	case sem <- struct{}{}:
		return true
	default:
		return false
	}
}

func (mc *machineConn) releaseStreamSlot() {
	mc.pendMu.Lock()
	sem := mc.streamSem
	mc.pendMu.Unlock()
	if sem == nil {
		return
	}
	select {
	case <-sem:
	default:
	}
}

var errMediaStreamInvalid = errors.New("invalid streaming media response from agent")

type mediaStreamReply struct {
	header    protocol.MediaStreamFrameHeader
	body      []byte
	textFrame *protocol.WireFrame
}

type mediaStreamWaiter struct {
	ch       chan mediaStreamReply
	overflow chan struct{}
	overOnce sync.Once
}

func newMediaStreamWaiter() *mediaStreamWaiter {
	return &mediaStreamWaiter{
		ch:       make(chan mediaStreamReply, mediaStreamWaiterBufSize),
		overflow: make(chan struct{}),
	}
}

func (w *mediaStreamWaiter) deliver(reply mediaStreamReply) {
	select {
	case w.ch <- reply:
	default:
		w.overOnce.Do(func() { close(w.overflow) })
	}
}

func (mc *machineConn) deliverMediaStreamChunk(hdr protocol.MediaStreamFrameHeader, body []byte) {
	mc.pendMu.Lock()
	var waiter *mediaStreamWaiter
	if mc.pendingStream != nil {
		waiter = mc.pendingStream[hdr.ID]
	}
	mc.pendMu.Unlock()
	if waiter == nil {
		return
	}
	waiter.deliver(mediaStreamReply{header: hdr, body: body})
}

func (mc *machineConn) sendMediaStreamControl(action string, payloadObj any) {
	if mc == nil || mc.isClosed() {
		return
	}
	payload, err := marshalNoEscape(payloadObj)
	if err != nil {
		return
	}
	_ = mc.sendFrame(protocol.WireFrame{
		Type:      protocol.FrameTypeRPCRequest,
		ID:        uuid.NewString(),
		Action:    action,
		MachineID: mc.id,
		Payload:   payload,
	})
}

type createMediaTicketRequest struct {
	ProjectPath string `json:"project_path"`
	Path        string `json:"path"`
}

func (rt *Router) handleCreateMediaTicket(w http.ResponseWriter, r *http.Request) {
	deviceID := auth.DeviceIDFromContext(r.Context())
	if deviceID == "" {
		var ok bool
		deviceID, ok = rt.auth.ValidateRequest(r)
		if !ok {
			writeRawFileError(w, http.StatusUnauthorized, protocol.ErrUnauthorized, "unauthorized")
			return
		}
	}

	machineID := strings.TrimSpace(r.PathValue("id"))
	if machineID == "" || hasRawControlChars(machineID) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid machine id")
		return
	}

	var req createMediaTicketRequest
	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, mediaTicketBodyLimit+1))
	if err != nil {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "failed to read request body")
		return
	}
	if len(bodyBytes) > mediaTicketBodyLimit {
		writeRawFileError(w, http.StatusRequestEntityTooLarge, protocol.ErrPayloadTooLarge, "request body too large")
		return
	}
	if err := json.Unmarshal(bodyBytes, &req); err != nil {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid json body")
		return
	}
	req.ProjectPath = strings.TrimSpace(req.ProjectPath)
	req.Path = strings.TrimSpace(req.Path)
	if req.ProjectPath == "" || req.Path == "" ||
		hasRawControlChars(req.ProjectPath) || hasRawControlChars(req.Path) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "project_path and path are required")
		return
	}

	rt.mu.RLock()
	mc, online := rt.machines[machineID]
	rt.mu.RUnlock()
	if !online || mc == nil {
		writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine is offline")
		return
	}

	ticket, err := rt.mediaTickets.Issue(deviceID, machineID, req.ProjectPath, req.Path)
	if err != nil {
		writeRawFileError(w, http.StatusInternalServerError, protocol.ErrInternal, "failed to issue media ticket")
		return
	}

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	writeRelayJSON(w, http.StatusOK, map[string]any{
		"ticket":     ticket.Token,
		"expires_at": ticket.ExpiresAt.Unix(),
	})
}

func (rt *Router) handleMediaStream(w http.ResponseWriter, r *http.Request) {
	isDownload := r.URL.Query().Get("download") == "1"
	if errMsg, ok := security.ValidateMediaStreamFetch(rt.publicBaseURL, rt.isTailscaleServe(), r, isDownload); !ok {
		writeRawFileError(w, http.StatusForbidden, protocol.ErrUnauthorized, errMsg)
		return
	}

	machineID := strings.TrimSpace(r.PathValue("id"))
	if machineID == "" || hasRawControlChars(machineID) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid machine id")
		return
	}

	ticketToken := strings.TrimSpace(r.URL.Query().Get("ticket"))
	if ticketToken == "" || hasRawControlChars(ticketToken) {
		writeRawFileError(w, http.StatusUnauthorized, protocol.ErrUnauthorized, "missing media ticket")
		return
	}
	ticket, ok := rt.mediaTickets.Lookup(ticketToken)
	if !ok {
		writeRawFileError(w, http.StatusUnauthorized, protocol.ErrUnauthorized, "invalid or expired media ticket")
		return
	}
	if ticket.MachineID != machineID {
		writeRawFileError(w, http.StatusForbidden, protocol.ErrUnauthorized, "media ticket does not match machine")
		return
	}
	if active, err := rt.store.IsDeviceActive(ticket.DeviceID); err != nil || !active {
		rt.mediaTickets.RevokeDevice(ticket.DeviceID)
		writeRawFileError(w, http.StatusUnauthorized, protocol.ErrUnauthorized, "session revoked")
		return
	}

	rawRange, rangeSingleOK := security.SingleHeaderValue(r.Header, "Range")
	if !rangeSingleOK {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "duplicate Range header")
		return
	}
	if hasRawControlChars(rawRange) {
		writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid Range header")
		return
	}
	parsedRange, rangeOK := parseSingleByteRange(rawRange)
	if !rangeOK {
		setMediaStreamDefenseHeaders(w.Header(), false, "", "")
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}

	rt.mu.RLock()
	mc, online := rt.machines[machineID]
	rt.mu.RUnlock()
	if !online || mc == nil {
		writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine is offline")
		return
	}

	if !mc.tryAcquireStreamSlot() {
		writeRawFileError(w, http.StatusTooManyRequests, protocol.ErrInternal, "too many concurrent media streams for this machine")
		return
	}
	defer mc.releaseStreamSlot()

	streamReq := protocol.FileStreamRangeRequest{
		ProjectPath: ticket.ProjectPath,
		Path:        ticket.Path,
		RangeStart:  parsedRange.start,
		RangeEnd:    parsedRange.end,
		HasRange:    parsedRange.hasRange,
		HasRangeEnd: parsedRange.hasEnd,
		HeadOnly:    r.Method == http.MethodHead,
		Download:    isDownload,
		InitCredits: protocol.MediaStreamInitialCredits,
	}
	payload, err := marshalNoEscape(streamReq)
	if err != nil {
		writeRawFileError(w, http.StatusInternalServerError, protocol.ErrInternal, "failed to encode stream request")
		return
	}

	reqID := uuid.NewString()
	rc := http.NewResponseController(w)
	streamCtx, streamCancel := context.WithTimeout(r.Context(), rt.effectiveMediaStreamMaxDuration())
	defer streamCancel()

	// Register active stream by DeviceID BEFORE re-verifying device liveliness so
	// DisconnectDevice can never miss an in-flight stream due to a race.
	rt.registerActiveMediaStream(reqID, ticket.DeviceID, streamCancel, func() {
		_ = rc.SetWriteDeadline(time.Unix(1, 0))
	})
	defer rt.unregisterActiveMediaStream(reqID)

	if active, err := rt.store.IsDeviceActive(ticket.DeviceID); err != nil || !active {
		rt.mediaTickets.RevokeDevice(ticket.DeviceID)
		writeRawFileError(w, http.StatusUnauthorized, protocol.ErrUnauthorized, "session revoked")
		return
	}

	waiter := newMediaStreamWaiter()
	mc.pendMu.Lock()
	if mc.pendingStream == nil {
		mc.pendingStream = make(map[string]*mediaStreamWaiter)
	}
	mc.pendingStream[reqID] = waiter
	mc.pendMu.Unlock()

	completed := false
	defer func() {
		mc.pendMu.Lock()
		delete(mc.pendingStream, reqID)
		mc.pendMu.Unlock()
		if !completed {
			mc.sendMediaStreamControl(protocol.ActionFileStreamCancel, protocol.FileStreamCancelRequest{
				StreamID: reqID,
			})
		} else {
			// Clear per-chunk write deadline so pooled keep-alive HTTP connections stay healthy.
			_ = rc.SetWriteDeadline(time.Time{})
		}
	}()

	if err := mc.sendFrame(protocol.WireFrame{
		Type:      protocol.FrameTypeRPCRequest,
		ID:        reqID,
		Action:    protocol.ActionFileStreamRange,
		MachineID: mc.id,
		Payload:   payload,
	}); err != nil {
		completed = true
		writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine disconnected")
		return
	}

	idleTimeout := rt.effectiveMediaStreamIdleTimeout()
	nextReply := func() (mediaStreamReply, error) {
		select {
		case <-waiter.overflow:
			return mediaStreamReply{}, fmt.Errorf("%w: chunk queue overflow", errMediaStreamInvalid)
		default:
		}
		timer := time.NewTimer(idleTimeout)
		defer timer.Stop()
		select {
		case <-waiter.overflow:
			return mediaStreamReply{}, fmt.Errorf("%w: chunk queue overflow", errMediaStreamInvalid)
		case reply := <-waiter.ch:
			return reply, nil
		case <-mc.closed:
			return mediaStreamReply{}, errMachineDisconnected
		case <-streamCtx.Done():
			return mediaStreamReply{}, streamCtx.Err()
		case <-timer.C:
			return mediaStreamReply{}, context.DeadlineExceeded
		}
	}

	first, err := nextReply()
	if err != nil {
		if errors.Is(err, errMachineDisconnected) {
			completed = true
			writeRawFileError(w, http.StatusServiceUnavailable, protocol.ErrMachineOffline, "machine disconnected")
			return
		}
		if errors.Is(err, errMediaStreamInvalid) {
			writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid streaming media response from agent")
			return
		}
		if r.Context().Err() != nil {
			return
		}
		writeRawFileError(w, http.StatusGatewayTimeout, protocol.ErrInternal, "machine stream timed out")
		return
	}

	if first.textFrame != nil {
		completed = true
		rt.writeMediaStreamTextReply(w, r.Method == http.MethodHead, isDownload, first.textFrame)
		return
	}

	if r.Method == http.MethodHead {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "unexpected binary stream for HEAD request")
		return
	}

	hdr := first.header
	if hdr.ChunkIndex != 0 ||
		(hdr.StatusCode != http.StatusOK && hdr.StatusCode != http.StatusPartialContent) ||
		!protocol.IsAllowedStreamVideoMIME(hdr.MIMEType) ||
		hdr.TotalSize <= 0 || hdr.TotalSize > protocol.MaxVideoFileReadBytes ||
		hdr.RangeStart < 0 || hdr.RangeEnd < hdr.RangeStart || hdr.RangeEnd >= hdr.TotalSize ||
		hasRawControlChars(hdr.ETag) || hasRawControlChars(hdr.Path) ||
		len(first.body) == 0 {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid streaming media response from agent")
		return
	}

	expectedLen := hdr.RangeEnd - hdr.RangeStart + 1
	if int64(len(first.body)) > expectedLen {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid streaming media response from agent")
		return
	}

	setMediaStreamDefenseHeaders(w.Header(), isDownload, hdr.Path, hdr.MIMEType)
	w.Header().Set("Content-Type", hdr.MIMEType)
	w.Header().Set("Content-Length", strconv.FormatInt(expectedLen, 10))
	if hdr.StatusCode == http.StatusPartialContent {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", hdr.RangeStart, hdr.RangeEnd, hdr.TotalSize))
	}
	if hdr.ETag != "" {
		w.Header().Set("ETag", hdr.ETag)
	}
	if hdr.Path != "" {
		w.Header().Set("X-Hydra-File-Path", url.PathEscape(hdr.Path))
	}
	w.Header().Set("X-Hydra-File-Size", strconv.FormatInt(hdr.TotalSize, 10))
	w.WriteHeader(hdr.StatusCode)

	flusher, _ := w.(http.Flusher)
	writeChunk := func(p []byte) error {
		if streamCtx.Err() != nil {
			return streamCtx.Err()
		}
		deadline := time.Now().Add(idleTimeout)
		if ctxDeadline, hasDeadline := streamCtx.Deadline(); hasDeadline && ctxDeadline.Before(deadline) {
			deadline = ctxDeadline
		}
		_ = rc.SetWriteDeadline(deadline)
		if _, err := w.Write(p); err != nil {
			return err
		}
		if flusher != nil {
			flusher.Flush()
		}
		return nil
	}

	if err := writeChunk(first.body); err != nil {
		return
	}

	bytesWritten := int64(len(first.body))
	if hdr.Final {
		completed = true
		return
	}

	expectedIdx := 1
	unacked := 1
	for bytesWritten < expectedLen {
		if unacked >= protocol.MediaStreamAckBatch {
			grant := unacked
			unacked = 0
			mc.sendMediaStreamControl(protocol.ActionFileStreamAck, protocol.FileStreamAckRequest{
				StreamID: reqID,
				Grant:    grant,
			})
		}

		chunk, err := nextReply()
		if err != nil {
			if errors.Is(err, errMachineDisconnected) {
				completed = true
			}
			return
		}
		if chunk.textFrame != nil {
			return
		}
		chdr := chunk.header
		if chdr.ChunkIndex != expectedIdx ||
			chdr.StatusCode != hdr.StatusCode ||
			chdr.MIMEType != hdr.MIMEType ||
			chdr.TotalSize != hdr.TotalSize ||
			chdr.RangeStart != hdr.RangeStart ||
			chdr.RangeEnd != hdr.RangeEnd ||
			chdr.ETag != hdr.ETag ||
			chdr.Path != hdr.Path ||
			len(chunk.body) == 0 ||
			bytesWritten+int64(len(chunk.body)) > expectedLen {
			return
		}
		if err := writeChunk(chunk.body); err != nil {
			return
		}
		bytesWritten += int64(len(chunk.body))
		expectedIdx++
		unacked++
		if chdr.Final {
			completed = true
			return
		}
	}
}

func (rt *Router) writeMediaStreamTextReply(w http.ResponseWriter, isHead, isDownload bool, frame *protocol.WireFrame) {
	if frame.Error != nil {
		msg := strings.TrimSpace(frame.Error.Message)
		switch frame.Error.Code {
		case protocol.ErrBadRequest:
			if strings.HasPrefix(msg, "unknown action:") {
				writeRawFileError(w, http.StatusNotImplemented, protocol.ErrNotSupported, "agent does not support streaming video transfer")
				return
			}
			writeRawFileError(w, http.StatusBadRequest, protocol.ErrBadRequest, "invalid file request")
			return
		case protocol.ErrUnsupportedMedia:
			writeRawFileError(w, http.StatusUnsupportedMediaType, protocol.ErrUnsupportedMedia, "file is not an allowlisted video format")
			return
		case protocol.ErrPayloadTooLarge:
			writeRawFileError(w, http.StatusRequestEntityTooLarge, protocol.ErrPayloadTooLarge, "video exceeds 512 MiB streaming limit")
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
			writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "failed to stream video file")
			return
		}
	}

	var head protocol.FileStreamHeadResponse
	if err := json.Unmarshal(frame.Payload, &head); err != nil ||
		!protocol.IsAllowedStreamVideoMIME(head.MIMEType) ||
		head.TotalSize <= 0 || head.TotalSize > protocol.MaxVideoFileReadBytes ||
		hasRawControlChars(head.ETag) || hasRawControlChars(head.Path) {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid stream metadata from agent")
		return
	}

	setMediaStreamDefenseHeaders(w.Header(), isDownload, head.Path, head.MIMEType)
	w.Header().Set("Content-Type", head.MIMEType)
	if head.ETag != "" {
		w.Header().Set("ETag", head.ETag)
	}
	if head.Path != "" {
		w.Header().Set("X-Hydra-File-Path", url.PathEscape(head.Path))
	}
	w.Header().Set("X-Hydra-File-Size", strconv.FormatInt(head.TotalSize, 10))

	if head.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", head.TotalSize))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}

	if !isHead {
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "unexpected metadata-only response for GET")
		return
	}

	switch head.StatusCode {
	case http.StatusOK:
		w.Header().Set("Content-Length", strconv.FormatInt(head.TotalSize, 10))
		w.WriteHeader(http.StatusOK)
	case http.StatusPartialContent:
		if head.RangeStart < 0 || head.RangeEnd < head.RangeStart || head.RangeEnd >= head.TotalSize {
			writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid HEAD range metadata from agent")
			return
		}
		w.Header().Set("Content-Length", strconv.FormatInt(head.RangeEnd-head.RangeStart+1, 10))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", head.RangeStart, head.RangeEnd, head.TotalSize))
		w.WriteHeader(http.StatusPartialContent)
	default:
		writeRawFileError(w, http.StatusBadGateway, protocol.ErrInternal, "invalid HEAD status from agent")
	}
}

func setMediaStreamDefenseHeaders(h http.Header, isDownload bool, relPath, mimeType string) {
	h.Set("Cache-Control", "no-store")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", rawFileCSP)
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Accept-Ranges", "bytes")
	if isDownload {
		h.Set("Content-Disposition", buildAttachmentContentDisposition(relPath, mimeType))
	}
}

func buildAttachmentContentDisposition(relPath, mimeType string) string {
	base := path.Base(strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/"))
	if base == "" || base == "." || base == "/" {
		switch mimeType {
		case "video/webm":
			base = "video.webm"
		case "video/quicktime":
			base = "video.mov"
		default:
			base = "video.mp4"
		}
	}
	var utf8Clean strings.Builder
	var asciiClean strings.Builder
	for _, r := range base {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) ||
			r == '"' || r == '\\' || r == '/' || r == ';' ||
			(r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) ||
			r == 0x200E || r == 0x200F || r == 0x061C {
			continue
		}
		utf8Clean.WriteRune(r)
		if r >= 0x20 && r <= 0x7e {
			asciiClean.WriteRune(r)
		} else {
			asciiClean.WriteByte('_')
		}
	}
	cleanUTF8 := strings.TrimSpace(utf8Clean.String())
	if cleanUTF8 == "" || cleanUTF8 == "." || cleanUTF8 == ".." {
		cleanUTF8 = "video.mp4"
	}
	cleanASCII := strings.TrimSpace(asciiClean.String())
	if cleanASCII == "" || cleanASCII == "." || cleanASCII == ".." {
		cleanASCII = "video.mp4"
	}
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, cleanASCII, encodeRFC5987(cleanUTF8))
}

// encodeRFC5987 percent-encodes a UTF-8 string strictly per RFC 5987 attr-char
// (notably escaping `'`, `*`, `%`, and all non-ASCII bytes).
func encodeRFC5987(s string) string {
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAttrChar := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '!' || c == '#' || c == '$' || c == '&' || c == '+' ||
			c == '-' || c == '.' || c == '^' || c == '_' || c == '`' || c == '|' || c == '~'
		if isAttrChar {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0f])
		}
	}
	return b.String()
}

type parsedByteRange struct {
	hasRange bool
	start    int64
	end      int64
	hasEnd   bool
}

// parseSingleByteRange parses a single RFC 9110 `Range: bytes=...` header.
// Multi-range requests, unknown units, and malformed numbers return ok=false.
func parseSingleByteRange(raw string) (parsedByteRange, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return parsedByteRange{}, true
	}
	if len(trimmed) < 6 || !strings.EqualFold(trimmed[:6], "bytes=") {
		return parsedByteRange{}, false
	}
	spec := strings.TrimSpace(trimmed[6:])
	if spec == "" || strings.Contains(spec, ",") {
		return parsedByteRange{}, false
	}
	startStr, endStr, hasDash := strings.Cut(spec, "-")
	if !hasDash {
		return parsedByteRange{}, false
	}
	startStr = strings.TrimSpace(startStr)
	endStr = strings.TrimSpace(endStr)

	// Suffix byte range: `bytes=-N`
	if startStr == "" {
		if endStr == "" {
			return parsedByteRange{}, false
		}
		suffixLen, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil || suffixLen <= 0 {
			return parsedByteRange{}, false
		}
		return parsedByteRange{
			hasRange: true,
			start:    -1,
			end:      suffixLen,
			hasEnd:   true,
		}, true
	}

	start, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || start < 0 {
		return parsedByteRange{}, false
	}
	if endStr == "" {
		return parsedByteRange{
			hasRange: true,
			start:    start,
			hasEnd:   false,
		}, true
	}
	end, err := strconv.ParseInt(endStr, 10, 64)
	if err != nil || end < 0 {
		return parsedByteRange{}, false
	}
	return parsedByteRange{
		hasRange: true,
		start:    start,
		end:      end,
		hasEnd:   true,
	}, true
}
