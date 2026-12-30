package client

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/hubdial"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/version"
	"github.com/coder/websocket"
)

const (
	maxConcurrentRPCs      = 32
	dialTimeout            = 25 * time.Second
	handshakeTimeout       = 20 * time.Second
	writeTimeout           = 45 * time.Second
	rpcTimeout             = 25 * time.Second
	fileTreeRPCTimeout     = 45 * time.Second
	fileReadRPCTimeout     = 60 * time.Second
	rawFileRPCTimeout      = 90 * time.Second
	refreshAccountTimeout  = 60 * time.Second
	aiDraftCoworkerTimeout = 120 * time.Second
	selfUpdateRPCTimeout   = 6 * time.Minute
	pingInterval           = 25 * time.Second
	pingTimeout            = 20 * time.Second
	maxMissedPings         = 3
	rpcDrainTimeout        = 100 * time.Millisecond
	agentReadLimit         = 16 << 20
	initialBackoff         = time.Second
	maxBackoff             = 10 * time.Second
)

// connRPCTracker tracks in-flight RPC goroutines for a single connection and
// supports a bounded, zero-goroutine drain wait on disconnect.
type connRPCTracker struct {
	mu       sync.Mutex
	inFlight int
	draining bool
	drained  chan struct{}
}

func (t *connRPCTracker) add() {
	t.mu.Lock()
	t.inFlight++
	t.mu.Unlock()
}

func (t *connRPCTracker) done() {
	t.mu.Lock()
	t.inFlight--
	if t.inFlight == 0 && t.draining && t.drained != nil {
		close(t.drained)
		t.drained = nil
	}
	t.mu.Unlock()
}

func (t *connRPCTracker) waitBounded(timeout time.Duration) {
	t.mu.Lock()
	if t.inFlight == 0 {
		t.mu.Unlock()
		return
	}
	t.draining = true
	ch := make(chan struct{})
	t.drained = ch
	t.mu.Unlock()

	if timeout <= 0 {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	}
}

// TunnelClient maintains the outbound authenticated WSS tunnel from agent-server
// to the Hub, hosts inbound P2P peer WebSocket sessions, streams binary media
// transfers, and dispatches incoming RPC requests through its modular
// RPCHandlerRegistry with local ControlGuard checks.
type TunnelClient struct {
	cfg      *config.Config
	privKey  ed25519.PrivateKey
	guard    *guard.Guard
	files    *files.Service
	registry *RPCHandlerRegistry

	nameMu      sync.RWMutex
	machineName string

	hubClientOnce sync.Once
	hubClient     *http.Client
	hubClientErr  error
	hubTLSConfig  *tls.Config

	mu        sync.Mutex
	active    *activeConn
	peerConns map[*peerSession]struct{}
	rpcSem    chan struct{}

	streamMu      sync.Mutex
	streamSem     chan struct{}
	activeStreams map[streamKey]*activeFileStream

	// Optional test timing overrides (zero means package defaults).
	rpcTimeoutOverride      time.Duration
	writeTimeoutOverride    time.Duration
	pingIntervalOverride    time.Duration
	pingTimeoutOverride     time.Duration
	maxMissedPingsOverride  int
	rpcDrainTimeoutOverride time.Duration
	initialBackoffOverride  time.Duration
}

// NewTunnelClient constructs a pure-transport TunnelClient with an empty
// RPCHandlerRegistry. Domain packages register handlers via RegisterRead /
// RegisterSignedWrite (typically via rpcwiring.RegisterAll).
func NewTunnelClient(
	cfg *config.Config,
	privKey ed25519.PrivateKey,
	g *guard.Guard,
	fs *files.Service,
) *TunnelClient {
	machineName := ""
	if cfg != nil {
		machineName = cfg.MachineName
	}
	return &TunnelClient{
		cfg:         cfg,
		privKey:     privKey,
		guard:       g,
		files:       fs,
		registry:    NewRPCHandlerRegistry(),
		machineName: machineName,
		rpcSem:      make(chan struct{}, maxConcurrentRPCs),
	}
}

// RegisterRead registers a read-only RPC handler on the TunnelClient's registry.
func (tc *TunnelClient) RegisterRead(action string, timeout time.Duration, fn ReadHandler) {
	tc.ensureRegistry().RegisterRead(action, timeout, fn)
}

// RegisterSignedWrite registers a ControlGuard-verified signed write RPC handler.
func (tc *TunnelClient) RegisterSignedWrite(action string, timeout time.Duration, fn WriteHandler) {
	tc.ensureRegistry().RegisterSignedWrite(action, timeout, fn)
}

// Capabilities derives the AuthResponse.Capabilities advertised at handshake.
func (tc *TunnelClient) Capabilities() *protocol.AgentCapabilities {
	return tc.ensureRegistry().Capabilities()
}

// Dispatch invokes the registered read or signed-write handler for action.
func (tc *TunnelClient) Dispatch(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError) {
	return tc.ensureRegistry().Dispatch(ctx, tc.guard, action, rawPayload)
}

// SetHubTLSConfig configures a custom TLS configuration for dialing the Hub (tests).
func (tc *TunnelClient) SetHubTLSConfig(cfg *tls.Config) {
	tc.hubTLSConfig = cfg
}

// HubHTTPClientForTest returns the Hub HTTP client constructed for dialing the Hub (tests).
func (tc *TunnelClient) HubHTTPClientForTest() (*http.Client, error) {
	return tc.hubHTTPClient()
}

func (tc *TunnelClient) ensureRegistry() *RPCHandlerRegistry {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	if tc.registry == nil {
		tc.registry = NewRPCHandlerRegistry()
	}
	return tc.registry
}

func (tc *TunnelClient) getRPCSem() chan struct{} {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	if tc.rpcSem == nil {
		tc.rpcSem = make(chan struct{}, maxConcurrentRPCs)
	}
	return tc.rpcSem
}

func (tc *TunnelClient) effectiveWriteTimeout() time.Duration {
	if tc.writeTimeoutOverride > 0 {
		return tc.writeTimeoutOverride
	}
	return writeTimeout
}

func (tc *TunnelClient) effectivePingInterval() time.Duration {
	if tc.pingIntervalOverride > 0 {
		return tc.pingIntervalOverride
	}
	return pingInterval
}

func (tc *TunnelClient) effectivePingTimeout() time.Duration {
	if tc.pingTimeoutOverride > 0 {
		return tc.pingTimeoutOverride
	}
	return pingTimeout
}

func (tc *TunnelClient) effectiveMaxMissedPings() int {
	if tc.maxMissedPingsOverride > 0 {
		return tc.maxMissedPingsOverride
	}
	return maxMissedPings
}

func (tc *TunnelClient) effectiveRPCDrainTimeout() time.Duration {
	if tc.rpcDrainTimeoutOverride > 0 {
		return tc.rpcDrainTimeoutOverride
	}
	return rpcDrainTimeout
}

func (tc *TunnelClient) effectiveInitialBackoff() time.Duration {
	if tc.initialBackoffOverride > 0 {
		return tc.initialBackoffOverride
	}
	return initialBackoff
}

// SetMachineName hot-updates the live machine display name cached on TunnelClient.
func (tc *TunnelClient) SetMachineName(name string) {
	tc.nameMu.Lock()
	tc.machineName = strings.TrimSpace(name)
	tc.nameMu.Unlock()
}

// MachineName returns the current machine display name safely.
func (tc *TunnelClient) MachineName() string {
	tc.nameMu.RLock()
	n := tc.machineName
	tc.nameMu.RUnlock()
	if n != "" {
		return n
	}
	if tc.cfg != nil {
		return tc.cfg.MachineName
	}
	return ""
}

func (tc *TunnelClient) hubHTTPClient() (*http.Client, error) {
	tc.hubClientOnce.Do(func() {
		hc, err := hubdial.NewHTTPClient(tc.cfg.HubURL, tc.cfg.HubTransport, hubdial.Options{
			DialTimeout: dialTimeout,
			TLSConfig:   tc.hubTLSConfig,
		})
		if err != nil {
			tc.hubClientErr = err
			return
		}
		tc.hubClient = hc
	})
	return tc.hubClient, tc.hubClientErr
}

func (tc *TunnelClient) wsURL() string {
	u := strings.TrimRight(strings.TrimSpace(tc.cfg.HubURL), "/")
	switch {
	case strings.HasPrefix(u, "https://"):
		return "wss://" + strings.TrimPrefix(u, "https://") + "/ws/agent"
	case strings.HasPrefix(u, "http://"):
		return "ws://" + strings.TrimPrefix(u, "http://") + "/ws/agent"
	case strings.HasPrefix(u, "wss://"), strings.HasPrefix(u, "ws://"):
		return u + "/ws/agent"
	default:
		return "wss://" + u + "/ws/agent"
	}
}

// Run maintains the outbound tunnel with bounded jittered exponential backoff until ctx is cancelled.
func (tc *TunnelClient) Run(ctx context.Context) error {
	initBackoff := tc.effectiveInitialBackoff()
	applyJitter := tc.initialBackoffOverride <= 0
	backoff := initBackoff
	for {
		connected, err := tc.connectAndServe(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if connected {
			backoff = initBackoff
		}
		sleep := jitteredBackoff(backoff, applyJitter)
		log.Printf("agent-server disconnected (%v); reconnecting in %s", err, formatReconnectDelay(sleep))
		timer := time.NewTimer(sleep)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func jitteredBackoff(base time.Duration, applyJitter bool) time.Duration {
	if !applyJitter || base <= 0 {
		return base
	}
	jittered := time.Duration(float64(base) * (0.8 + rand.Float64()*0.4))
	if jittered <= 0 {
		return time.Nanosecond
	}
	return jittered
}

func formatReconnectDelay(d time.Duration) time.Duration {
	if d >= 100*time.Millisecond {
		return d.Round(10 * time.Millisecond)
	}
	return d
}

func isRecoverablePingTimeout(err error) bool {
	if !errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "failed to wait for pong") ||
		strings.Contains(msg, "failed to acquire lock")
}

// EmitEvent fans out a real-time event frame using non-blocking bounded queues
// to the active Hub tunnel (if connected) and all connected P2P peer sessions.
// A slow or stalled connection never blocks delivery to other connections.
func (tc *TunnelClient) EmitEvent(ctx context.Context, action string, payload any) error {
	if strings.TrimSpace(action) == "" {
		return fmt.Errorf("event action is required")
	}
	raw, err := marshalNoEscape(payload)
	if err != nil {
		return err
	}
	notif := formatEventNotification(tc.cfg.MachineID, tc.MachineName(), action, raw)
	return tc.broadcastFrame(ctx, protocol.WireFrame{
		Type:         protocol.FrameTypeEvent,
		Action:       action,
		MachineID:    tc.cfg.MachineID,
		Payload:      raw,
		Notification: notif,
	})
}

func (tc *TunnelClient) connectAndServe(ctx context.Context) (bool, error) {
	hc, err := tc.hubHTTPClient()
	if err != nil {
		return false, err
	}
	dialCtx, dialCancel := context.WithTimeout(ctx, dialTimeout)
	conn, _, err := websocket.Dial(dialCtx, tc.wsURL(), &websocket.DialOptions{
		HTTPClient:      hc,
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	dialCancel()
	if err != nil {
		return false, err
	}
	conn.SetReadLimit(agentReadLimit)

	connCtx, connCancel := context.WithCancel(ctx)

	// Ed25519 challenge-response handshake
	hsCtx, hsCancel := context.WithTimeout(connCtx, handshakeTimeout)
	defer hsCancel()

	_, rawChal, err := conn.Read(hsCtx)
	if err != nil {
		connCancel()
		_ = conn.CloseNow()
		return false, fmt.Errorf("read challenge: %w", err)
	}
	var chalFrame protocol.WireFrame
	if err := json.Unmarshal(rawChal, &chalFrame); err != nil || chalFrame.Type != protocol.FrameTypeAuthChallenge {
		connCancel()
		_ = conn.CloseNow()
		return false, fmt.Errorf("unexpected handshake frame: %s", chalFrame.Type)
	}
	var chal protocol.AuthChallenge
	if err := json.Unmarshal(chalFrame.Payload, &chal); err != nil || chal.Nonce == "" || chal.Timestamp == 0 {
		connCancel()
		_ = conn.CloseNow()
		return false, fmt.Errorf("invalid auth challenge payload")
	}

	sig := crypto.SignBytes(tc.privKey, crypto.ChallengeMessage(tc.cfg.MachineID, chal.Nonce, chal.Timestamp))
	verInfo := version.Current()
	mode := ""
	if tc.guard != nil {
		mode = tc.guard.Mode()
	}
	arPayload, err := json.Marshal(protocol.AuthResponse{
		MachineID:    tc.cfg.MachineID,
		Nonce:        chal.Nonce,
		Timestamp:    chal.Timestamp,
		Signature:    sig,
		Version:      verInfo.Version,
		Channel:      verInfo.Channel,
		Commit:       verInfo.Commit,
		OS:           verInfo.OS,
		Arch:         verInfo.Arch,
		Mode:         mode,
		Capabilities: tc.Capabilities(),
	})
	if err != nil {
		connCancel()
		_ = conn.CloseNow()
		return false, err
	}
	arBytes, err := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeAuthResponse,
		Payload: arPayload,
	})
	if err != nil {
		connCancel()
		_ = conn.CloseNow()
		return false, err
	}
	if err := conn.Write(hsCtx, websocket.MessageText, arBytes); err != nil {
		connCancel()
		_ = conn.CloseNow()
		return false, err
	}

	_, rawOK, err := conn.Read(hsCtx)
	if err != nil {
		connCancel()
		_ = conn.CloseNow()
		return false, err
	}
	var okFrame protocol.WireFrame
	if err := json.Unmarshal(rawOK, &okFrame); err != nil || okFrame.Type != protocol.FrameTypeAuthOK || (okFrame.MachineID != "" && okFrame.MachineID != tc.cfg.MachineID) {
		connCancel()
		_ = conn.CloseNow()
		return false, fmt.Errorf("auth rejected")
	}

	ac := newActiveConn(conn, connCtx, tc.effectiveWriteTimeout())
	tc.mu.Lock()
	tc.active = ac
	tc.mu.Unlock()
	defer func() {
		tc.mu.Lock()
		if tc.active == ac {
			tc.active = nil
		}
		tc.mu.Unlock()
	}()

	return true, tc.serveConn(connCtx, connCancel, ac, conn)
}

func (tc *TunnelClient) serveConn(connCtx context.Context, connCancel context.CancelFunc, ac *activeConn, conn *websocket.Conn) error {
	var heartbeatWG sync.WaitGroup
	var rpcTracker connRPCTracker
	defer func() {
		connCancel()
		_ = conn.CloseNow()
		heartbeatWG.Wait()
		<-ac.writerDone
		rpcTracker.waitBounded(tc.effectiveRPCDrainTimeout())
	}()

	heartbeatWG.Add(1)
	go func() {
		defer heartbeatWG.Done()
		tc.runHeartbeatLoop(connCtx, ac, conn)
	}()

	sem := tc.getRPCSem()
	streamSem := tc.getStreamSem()
	for {
		_, msg, err := conn.Read(connCtx)
		if err != nil {
			if reason := ac.getCloseReason(); reason != "" {
				return errors.New(reason)
			}
			return err
		}
		ac.lastRecvNano.Store(time.Now().UnixNano())
		var frame protocol.WireFrame
		if err := json.Unmarshal(msg, &frame); err != nil {
			continue
		}
		if frame.Type != protocol.FrameTypeRPCRequest {
			continue
		}
		switch frame.Action {
		case protocol.ActionFileStreamAck:
			tc.handleFileStreamAck(ac, frame.Payload)
			continue
		case protocol.ActionFileStreamCancel:
			tc.handleFileStreamCancel(ac, frame.Payload)
			continue
		case protocol.ActionFileStreamRange:
			select {
			case streamSem <- struct{}{}:
				sCtx, sCancel := context.WithTimeout(connCtx, tc.rpcTimeoutForAction(protocol.ActionFileStreamRange))
				st := tc.registerActiveStream(ac, frame.ID, sCancel, protocol.MediaStreamInitialCredits)
				rpcTracker.add()
				go func(req protocol.WireFrame, streamCtx context.Context, streamCancel context.CancelFunc, activeStream *activeFileStream) {
					defer func() {
						streamCancel()
						tc.unregisterActiveStream(ac, req.ID)
						<-streamSem
						rpcTracker.done()
					}()
					tc.handleFileStreamRangeRPC(streamCtx, connCtx, ac, req, activeStream)
				}(frame, sCtx, sCancel, st)
			default:
				_ = tc.writeFrameTo(connCtx, ac, protocol.WireFrame{
					Type:      protocol.FrameTypeRPCResponse,
					ID:        frame.ID,
					Action:    frame.Action,
					MachineID: tc.cfg.MachineID,
					Error: &protocol.RPCError{
						Code:    protocol.ErrInternal,
						Message: "too many concurrent media streams",
					},
				})
			}
			continue
		}
		select {
		case sem <- struct{}{}:
			rpcTracker.add()
			go func(req protocol.WireFrame) {
				defer func() {
					<-sem
					rpcTracker.done()
				}()
				tc.handleRPC(connCtx, ac, req)
			}(frame)
		default:
			_ = tc.writeFrameTo(connCtx, ac, protocol.WireFrame{
				Type:      protocol.FrameTypeRPCResponse,
				ID:        frame.ID,
				Action:    frame.Action,
				MachineID: tc.cfg.MachineID,
				Error: &protocol.RPCError{
					Code:    protocol.ErrInternal,
					Message: "too many concurrent RPC requests",
				},
			})
		}
	}
}

func (tc *TunnelClient) runHeartbeatLoop(connCtx context.Context, ac *activeConn, conn *websocket.Conn) {
	interval := tc.effectivePingInterval()
	timeout := tc.effectivePingTimeout()
	maxMissed := tc.effectiveMaxMissedPings()
	missedPings := 0
	var lastSeenRecv int64

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-connCtx.Done():
			return
		case <-ticker.C:
			recvBefore := ac.lastRecvNano.Load()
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

			pctx, pcancel := context.WithTimeout(connCtx, timeout)
			err := conn.Ping(pctx)
			pcancel()
			if err == nil {
				missedPings = 0
				lastSeenRecv = ac.lastRecvNano.Load()
				continue
			}
			if connCtx.Err() != nil {
				return
			}
			if isRecoverablePingTimeout(err) {
				if after := ac.lastRecvNano.Load(); after > recvBefore {
					missedPings = 0
					lastSeenRecv = after
					continue
				}
				missedPings++
				if missedPings < maxMissed {
					log.Printf("agent-server heartbeat pong timeout (%d/%d); keeping tunnel alive", missedPings, maxMissed)
					continue
				}
				ac.setCloseReason(fmt.Sprintf("heartbeat timeout after %d missed pings", missedPings))
				_ = conn.CloseNow()
				return
			}
			ac.setCloseReason(fmt.Sprintf("heartbeat error: %v", err))
			_ = conn.CloseNow()
			return
		}
	}
}

func (tc *TunnelClient) setRPCTimeoutOverride(d time.Duration) {
	tc.mu.Lock()
	tc.rpcTimeoutOverride = d
	tc.mu.Unlock()
}

func (tc *TunnelClient) rpcTimeoutForAction(action string) time.Duration {
	if action == protocol.ActionSelfUpdate {
		return selfUpdateRPCTimeout
	}
	tc.mu.Lock()
	override := tc.rpcTimeoutOverride
	tc.mu.Unlock()
	if override > 0 {
		return override
	}
	switch action {
	case protocol.ActionFileStreamRange:
		return fileStreamRPCTimeout
	case protocol.ActionFileReadRaw:
		return rawFileRPCTimeout
	}
	if regTimeout := tc.ensureRegistry().TimeoutFor(action, 0); regTimeout > 0 {
		return regTimeout
	}
	switch action {
	case protocol.ActionFileRead:
		return fileReadRPCTimeout
	case protocol.ActionFileTree, protocol.ActionFileDelete:
		return fileTreeRPCTimeout
	case protocol.ActionRefreshCLIAccount:
		return refreshAccountTimeout
	case protocol.ActionAIDraftCoworker:
		return aiDraftCoworkerTimeout
	default:
		return rpcTimeout
	}
}

func (tc *TunnelClient) handleRPC(connCtx context.Context, ac *activeConn, req protocol.WireFrame) {
	timeout := tc.rpcTimeoutForAction(req.Action)
	rpcCtx, rpcCancel := context.WithTimeout(connCtx, timeout)
	defer rpcCancel()

	if req.Action == protocol.ActionFileReadRaw {
		tc.handleFileReadRawRPC(rpcCtx, connCtx, ac, req)
		return
	}
	if req.Action == protocol.ActionFileStreamRange {
		tc.handleFileStreamRangeRPC(rpcCtx, connCtx, ac, req, nil)
		return
	}

	payload, rpcErr := tc.Dispatch(rpcCtx, req.Action, req.Payload)
	if rpcCtx.Err() != nil || connCtx.Err() != nil {
		return
	}
	resp := protocol.WireFrame{
		Type:      protocol.FrameTypeRPCResponse,
		ID:        req.ID,
		Action:    req.Action,
		MachineID: tc.cfg.MachineID,
		Error:     rpcErr,
	}
	if rpcErr == nil && payload != nil {
		raw, err := marshalNoEscape(payload)
		if err != nil {
			resp.Error = &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		} else {
			resp.Payload = raw
		}
	}
	_ = tc.writeFrameTo(rpcCtx, ac, resp)
}

func marshalNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return b, nil
}
