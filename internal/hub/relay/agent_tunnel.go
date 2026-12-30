package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

type machineConn struct {
	id           string
	name         string
	osName       string
	arch         string
	mode         string
	version      string
	channel      string
	commit       string
	capabilities *compiledCapabilities
	conn         *websocket.Conn
	connCtx      context.Context
	writeTimeout time.Duration

	// 2-lane control-priority writer: highPri strictly preempts bulk.
	highPri    chan outboundAgentFrame
	bulk       chan outboundAgentFrame
	writerDone chan struct{}

	pendMu        sync.Mutex
	pending       map[string]chan protocol.WireFrame
	pendingRaw    map[string]*rawFileWaiter
	pendingStream map[string]*mediaStreamWaiter
	streamSem     chan struct{}
	closed        chan struct{}
	closeOnce     sync.Once

	lastRecvNano       atomic.Int64
	disconnectReasonMu sync.Mutex
	disconnectReason   string
}

func (mc *machineConn) setDisconnectReason(reason string) {
	if reason == "" {
		return
	}
	mc.disconnectReasonMu.Lock()
	if mc.disconnectReason == "" {
		mc.disconnectReason = reason
	}
	mc.disconnectReasonMu.Unlock()
}

func (mc *machineConn) getDisconnectReason() string {
	mc.disconnectReasonMu.Lock()
	reason := mc.disconnectReason
	mc.disconnectReasonMu.Unlock()
	return reason
}

func (mc *machineConn) markClosed() {
	mc.closeOnce.Do(func() {
		close(mc.closed)
	})
}

func (mc *machineConn) isClosed() bool {
	select {
	case <-mc.closed:
		return true
	default:
		return false
	}
}

func (rt *Router) handleAgentWS(w http.ResponseWriter, r *http.Request) {
	ip := rt.clientIP(r)
	if !rt.auth.LimitPublicIP(ip) {
		writeRelayError(w, http.StatusTooManyRequests, "rate limited")
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(agentPreAuthReadLimit)
	defer func() { _ = conn.CloseNow() }()

	// 1. Ed25519 Challenge-Response Authentication
	nonce, err := crypto.RandomToken("", 32)
	if err != nil {
		return
	}
	ts := time.Now().Unix()
	chalPayload, err := json.Marshal(protocol.AuthChallenge{Nonce: nonce, Timestamp: ts})
	if err != nil {
		return
	}
	chalBytes, err := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthChallenge, Payload: chalPayload})
	if err != nil {
		return
	}
	hsCtx, hsCancel := context.WithTimeout(r.Context(), wsHandshakeTimeout)
	defer hsCancel()
	if err := conn.Write(hsCtx, websocket.MessageText, chalBytes); err != nil {
		return
	}
	msgType, msg, err := conn.Read(hsCtx)
	if err != nil {
		rt.auth.RecordPublicFailure(ip)
		return
	}
	if msgType != websocket.MessageText {
		rt.auth.RecordPublicFailure(ip)
		_ = conn.Close(websocket.StatusPolicyViolation, "binary frames not permitted before auth")
		return
	}
	var respFrame protocol.WireFrame
	if err := json.Unmarshal(msg, &respFrame); err != nil || respFrame.Type != protocol.FrameTypeAuthResponse {
		rt.auth.RecordPublicFailure(ip)
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid auth response")
		return
	}
	var ar protocol.AuthResponse
	if err := json.Unmarshal(respFrame.Payload, &ar); err != nil || ar.MachineID == "" || ar.Nonce != nonce || ar.Timestamp != ts {
		rt.auth.RecordPublicFailure(ip)
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid auth challenge payload")
		return
	}
	rec, err := rt.store.GetMachine(ar.MachineID)
	if err != nil || rec == nil || rec.Revoked {
		rt.auth.RecordPublicFailure(ip)
		_ = conn.Close(websocket.StatusPolicyViolation, "unknown or revoked machine")
		return
	}
	pub, err := crypto.DecodePublicKey(rec.PubKey)
	if err != nil || !crypto.VerifyBytes(pub, crypto.ChallengeMessage(ar.MachineID, nonce, ts), ar.Signature) {
		rt.auth.RecordPublicFailure(ip)
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid signature")
		return
	}
	conn.SetReadLimit(agentReadLimit)
	okBytes, err := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthOK, MachineID: rec.ID})
	if err != nil {
		return
	}

	connCtx, connCancel := context.WithCancel(r.Context())
	defer connCancel()

	mode := strings.TrimSpace(ar.Mode)
	if mode != "control" && mode != "readonly" {
		mode = ""
	}
	mc := rt.newMachineConn(MachineRuntimeMeta{
		MachineID: rec.ID,
		Name:      rec.Name,
		OS:        ar.OS,
		Arch:      ar.Arch,
		Mode:      mode,
		Version:   ar.Version,
		Channel:   ar.Channel,
		Commit:    ar.Commit,
	}, ar.Capabilities, conn, connCtx)

	// Register mc and verify non-revoked status BEFORE sending FrameTypeAuthOK synchronously,
	// and start writeLoop ONLY AFTER auth_ok is written so auth_ok is strictly the first frame
	// on the wire even if a concurrent RPC queues into mc.highPri immediately after registration.
	var prev *machineConn
	rt.mu.Lock()
	if existing, exists := rt.machines[rec.ID]; exists {
		prev = existing
	}
	rt.machines[rec.ID] = mc
	rt.mu.Unlock()

	if err := rt.store.TouchMachine(rec.ID, time.Now().Unix()); err != nil {
		mc.markClosed()
		rt.mu.Lock()
		if cur, ok := rt.machines[rec.ID]; ok && cur == mc {
			delete(rt.machines, rec.ID)
		}
		rt.mu.Unlock()
		if prev != nil {
			prev.setDisconnectReason("revoked")
			prev.markClosed()
			go func(c *websocket.Conn) {
				_ = c.Close(websocket.StatusPolicyViolation, "machine revoked")
			}(prev.conn)
		}
		_ = conn.Close(websocket.StatusPolicyViolation, "machine revoked")
		return
	}

	if writeErr := conn.Write(hsCtx, websocket.MessageText, okBytes); writeErr != nil {
		mc.markClosed()
		rt.mu.Lock()
		if cur, ok := rt.machines[rec.ID]; ok && cur == mc {
			if prev != nil && !prev.isClosed() {
				rt.machines[rec.ID] = prev
			} else {
				delete(rt.machines, rec.ID)
			}
		}
		rt.mu.Unlock()
		return
	}

	rt.runMachineConn(connCtx, connCancel, mc, prev, true)
}

func (rt *Router) newMachineConn(
	meta MachineRuntimeMeta,
	caps *protocol.AgentCapabilities,
	conn *websocket.Conn,
	connCtx context.Context,
) *machineConn {
	mode := strings.TrimSpace(meta.Mode)
	if mode != "control" && mode != "readonly" {
		mode = ""
	}
	name := strings.TrimSpace(meta.Name)
	if name == "" {
		name = meta.MachineID
	}
	return &machineConn{
		id:           meta.MachineID,
		name:         truncateString(name, maxMachineMetaLen),
		osName:       truncateString(strings.TrimSpace(meta.OS), maxMachineMetaLen),
		arch:         truncateString(strings.TrimSpace(meta.Arch), maxMachineMetaLen),
		mode:         mode,
		version:      truncateString(strings.TrimSpace(meta.Version), maxMachineMetaLen),
		channel:      truncateString(strings.TrimSpace(meta.Channel), maxMachineMetaLen),
		commit:       truncateString(strings.TrimSpace(meta.Commit), maxMachineMetaLen),
		capabilities: compileAgentCapabilities(caps),
		conn:         conn,
		connCtx:      connCtx,
		writeTimeout: rt.effectiveAgentWriteTimeout(),
		highPri:      make(chan outboundAgentFrame, agentHighPriWriteBuffer),
		bulk:         make(chan outboundAgentFrame, agentBulkWriteBuffer),
		writerDone:   make(chan struct{}),
		pending:      make(map[string]chan protocol.WireFrame),
		pendingRaw:   make(map[string]*rawFileWaiter),
		closed:       make(chan struct{}),
	}
}

// AttachOutboundMachineConn mounts an already-authenticated outbound P2P /ws/peer
// connection onto the Router so all Dashboard RPC, HYB1 raw file, HYM1 streaming
// media, and live event paths work identically to inbound Hub agent tunnels.
// Blocks until the connection closes or ctx is cancelled.
func (rt *Router) AttachOutboundMachineConn(
	ctx context.Context,
	meta MachineRuntimeMeta,
	caps *protocol.AgentCapabilities,
	conn *websocket.Conn,
) error {
	meta.MachineID = strings.TrimSpace(meta.MachineID)
	if meta.MachineID == "" {
		return errors.New("outbound machine_id must not be empty")
	}
	if conn == nil {
		return errors.New("outbound websocket conn must not be nil")
	}
	if err := ctx.Err(); err != nil {
		_ = conn.CloseNow()
		return err
	}
	conn.SetReadLimit(agentReadLimit)

	connCtx, connCancel := context.WithCancel(ctx)
	defer connCancel()

	mc := rt.newMachineConn(meta, caps, conn, connCtx)
	var prev *machineConn
	rt.mu.Lock()
	if existing, exists := rt.machines[mc.id]; exists {
		prev = existing
	}
	rt.machines[mc.id] = mc
	rt.mu.Unlock()

	rt.runMachineConn(connCtx, connCancel, mc, prev, false)
	if reason := mc.getDisconnectReason(); reason != "" {
		return errors.New(reason)
	}
	return nil
}

// DisconnectMachine immediately closes and unregisters any active machineConn
// for machineID and broadcasts an offline machine.status event.
func (rt *Router) DisconnectMachine(machineID, reason string) {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return
	}
	var prev *machineConn
	rt.mu.Lock()
	if mc, ok := rt.machines[id]; ok {
		prev = mc
		delete(rt.machines, id)
	}
	rt.mu.Unlock()
	if prev != nil {
		if reason == "" {
			reason = "disconnected"
		}
		prev.setDisconnectReason(reason)
		prev.markClosed()
		_ = prev.conn.CloseNow()
		rt.broadcastMachineStatus(id, false)
	}
}

func (rt *Router) runMachineConn(
	connCtx context.Context,
	connCancel context.CancelFunc,
	mc *machineConn,
	prev *machineConn,
	persistStore bool,
) {
	conn := mc.conn
	machineID := mc.id

	go mc.writeLoop()
	if prev != nil {
		prev.setDisconnectReason("replaced")
		prev.markClosed()
		go func(c *websocket.Conn) {
			_ = c.Close(websocket.StatusNormalClosure, "replaced by new connection")
		}(prev.conn)
	}
	log.Printf("hub relay: agent connected machine_id=%s name=%q", mc.id, sanitizeLogText(mc.name, maxMachineMetaLen))
	rt.broadcastMachineStatus(machineID, true)
	rt.mu.RLock()
	onConn := rt.onMachineConnected
	rt.mu.RUnlock()
	if onConn != nil {
		onConn(MachineRuntimeMeta{
			MachineID: mc.id,
			Name:      mc.name,
			Online:    true,
			Mode:      mc.mode,
			Version:   mc.version,
			Channel:   mc.channel,
			Commit:    mc.commit,
			OS:        mc.osName,
			Arch:      mc.arch,
		})
	}

	var pingWG sync.WaitGroup
	pingStop := make(chan struct{})
	defer func() {
		close(pingStop)
		mc.markClosed()
		connCancel()
		_ = conn.CloseNow()
		pingWG.Wait()
		<-mc.writerDone
		removed := false
		rt.mu.Lock()
		if cur, ok := rt.machines[machineID]; ok && cur == mc {
			delete(rt.machines, machineID)
			removed = true
		}
		rt.mu.Unlock()
		reason := mc.getDisconnectReason()
		if reason == "" {
			reason = "closed"
		}
		log.Printf("hub relay: agent disconnected machine_id=%s name=%q reason=%s", mc.id, sanitizeLogText(mc.name, maxMachineMetaLen), reason)
		if removed {
			if persistStore && rt.store != nil {
				_ = rt.store.TouchMachine(machineID, time.Now().Unix())
			}
			rt.broadcastMachineStatus(machineID, false)
		}
	}()

	// 2. Activity-aware multi-miss tolerant heartbeat goroutine
	pingWG.Add(1)
	go func() {
		defer pingWG.Done()
		interval := rt.effectiveWSPingInterval()
		timeout := rt.effectiveWSPingTimeout()
		maxMissed := rt.effectiveWSMaxMissedPings()
		missedPings := 0
		var lastSeenRecv int64

		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if mc.isClosed() {
					return
				}
				recvBefore := mc.lastRecvNano.Load()
				if recvBefore > 0 {
					if recvBefore > lastSeenRecv {
						missedPings = 0
						lastSeenRecv = recvBefore
					}
					if time.Since(time.Unix(0, recvBefore)) < interval {
						missedPings = 0
						continue
					}
				}

				pctx, cancel := context.WithTimeout(connCtx, timeout)
				err := conn.Ping(pctx)
				cancel()
				if err == nil {
					missedPings = 0
					lastSeenRecv = mc.lastRecvNano.Load()
					continue
				}
				if mc.isClosed() || connCtx.Err() != nil {
					return
				}
				if isRecoverableAgentPingTimeout(err) {
					if after := mc.lastRecvNano.Load(); after > recvBefore {
						missedPings = 0
						lastSeenRecv = after
						continue
					}
					missedPings++
					if missedPings < maxMissed {
						log.Printf("hub relay: agent ping timeout (%d/%d) machine_id=%s name=%q; keeping connection alive",
							missedPings, maxMissed, mc.id, sanitizeLogText(mc.name, maxMachineMetaLen))
						continue
					}
					mc.setDisconnectReason(fmt.Sprintf("ping timeout after %d missed pings", missedPings))
					_ = conn.CloseNow()
					return
				}
				mc.setDisconnectReason("ping error: " + sanitizeLogText(err.Error(), 160))
				_ = conn.CloseNow()
				return
			case <-mc.closed:
				return
			case <-pingStop:
				return
			case <-connCtx.Done():
				return
			}
		}
	}()

	// 3. Relay read loop
	for {
		msgType, raw, err := conn.Read(connCtx)
		if err != nil {
			mc.setDisconnectReason(formatReadDisconnectReason(err))
			return
		}
		mc.lastRecvNano.Store(time.Now().UnixNano())
		if msgType == websocket.MessageBinary {
			if len(raw) >= 4 && string(raw[:4]) == protocol.MediaStreamFrameMagic {
				hdr, body, decErr := protocol.DecodeMediaStreamFrame(raw)
				if decErr != nil {
					continue
				}
				mc.deliverMediaStreamChunk(hdr, body)
				continue
			}
			hdr, body, decErr := protocol.DecodeRawFileFrame(raw)
			if decErr != nil {
				continue
			}
			mc.deliverRawBinary(hdr, body)
			continue
		}
		if hdr, ok := parseAgentEventFrameFast(raw); ok {
			// Authenticated machine_id enforcement [S3-2]: only reuse raw verbatim
			// when it contains a single exact machine_id matching machineID; otherwise
			// construct canonical immutable bytes with machineID.
			var outBytes []byte
			if hdr.machineIDCount == 1 && hdr.machineID == machineID {
				outBytes = raw
			} else {
				outBytes = buildEventWireBytes(hdr.action, machineID, hdr.payload)
			}
			rt.handleAgentEventBytes(machineID, hdr.action, hdr.payload, nil, outBytes)
			continue
		}
		var frame protocol.WireFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			continue
		}
		frame.MachineID = machineID
		switch frame.Type {
		case protocol.FrameTypeRPCResponse:
			mc.pendMu.Lock()
			ch, ok := mc.pending[frame.ID]
			var rawWaiter *rawFileWaiter
			var streamWaiter *mediaStreamWaiter
			if !ok {
				if mc.pendingRaw != nil {
					rawWaiter = mc.pendingRaw[frame.ID]
				}
				if rawWaiter == nil && mc.pendingStream != nil {
					streamWaiter = mc.pendingStream[frame.ID]
				}
			}
			mc.pendMu.Unlock()
			if ok {
				select {
				case ch <- frame:
				default:
				}
			} else if rawWaiter != nil {
				fCopy := frame
				rawWaiter.deliver(rawFileReply{textFrame: &fCopy})
			} else if streamWaiter != nil {
				fCopy := frame
				streamWaiter.deliver(mediaStreamReply{textFrame: &fCopy})
			}
		case protocol.FrameTypeEvent:
			rt.handleAgentEvent(frame)
		}
	}
}

// isRecoverableAgentPingTimeout reports whether a coder/websocket Ping error
// timed out without closing the underlying connection (waiting for peer pong or
// waiting to acquire the write lock while a large frame is flushing).
func isRecoverableAgentPingTimeout(err error) bool {
	if !errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "failed to wait for pong") ||
		strings.Contains(msg, "failed to acquire lock")
}

func formatReadDisconnectReason(err error) string {
	if err == nil {
		return "closed"
	}
	if code := websocket.CloseStatus(err); code != -1 {
		return fmt.Sprintf("peer closed (%s)", code.String())
	}
	switch {
	case errors.Is(err, io.EOF):
		return "read error: EOF"
	case errors.Is(err, context.Canceled):
		return "context canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "read timeout"
	case errors.Is(err, net.ErrClosed):
		return "connection closed"
	default:
		return "read error: " + sanitizeLogText(err.Error(), 160)
	}
}
