package peer

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/version"
	"github.com/coder/websocket"
)

const (
	DefaultListenAddr           = ":7331"
	maxPairBodyBytes            = 8 << 10 // 8 KiB
	defaultPairReadTimeout      = 10 * time.Second
	wsAuthTimeout               = 15 * time.Second
	defaultMaxConcurrentWSAuth  = 16
	defaultMaxConcurrentWSPeers = 64
	defaultWSAuthFailWindow     = time.Minute
	defaultWSAuthMaxFailures    = 10
)

// PeerTransport is the shared agent RPC/media/event transport implemented by
// *client.TunnelClient.
type PeerTransport interface {
	Capabilities() *protocol.AgentCapabilities
	ServePeerConn(ctx context.Context, controllerID string, conn *websocket.Conn, stillTrusted func() bool) error
	DisconnectController(controllerID string) int
	DisconnectAllPeers() int
}

// ServerOptions configures the TLS/WSS P2P Peer Server.
type ServerOptions struct {
	MachineID               string
	MachineNameFn           func() string
	ModeFn                  func() string
	ListenAddr              string
	PrivKey                 ed25519.PrivateKey
	Store                   *Store
	Pairing                 *PairingManager
	Guard                   *guard.Guard
	Transport               PeerTransport
	PairReadTimeout         time.Duration
	MaxConcurrentHandshakes int
	MaxConcurrentSessions   int
	WSAuthFailWindow        time.Duration
	WSAuthMaxFailures       int
}

// Server exposes the encrypted P2P Peer listener (/peer/info, /peer/pair, /ws/peer).
type Server struct {
	machineID       string
	machineNameFn   func() string
	modeFn          func() string
	listenAddr      string
	pubKey          ed25519.PublicKey
	tlsCfg          *tls.Config
	store           *Store
	pairing         *PairingManager
	guard           *guard.Guard
	transport       PeerTransport
	pairReadTimeout time.Duration
	wsHandshakeSem  chan struct{}
	wsSessionSem    chan struct{}
	wsAuthFailLimit *ipRateLimiter

	srvCtx    context.Context
	srvCancel context.CancelFunc
	wsWG      sync.WaitGroup

	// Optional test hook invoked strictly between authenticatePeerWS and ServePeerConn.
	beforeServePeerHook func()

	mu        sync.Mutex
	closing   bool
	ln        net.Listener
	httpSrv   *http.Server
	boundAddr string
	closedCh  chan struct{}
	closeOnce sync.Once
}

// NewServer constructs a Peer Server using the node's Ed25519 machine.key for TLS.
func NewServer(opts ServerOptions) (*Server, error) {
	machineID := strings.TrimSpace(opts.MachineID)
	if machineID == "" {
		return nil, errors.New("peer server requires machine_id")
	}
	if len(opts.PrivKey) != ed25519.PrivateKeySize {
		return nil, errors.New("peer server requires valid ed25519 machine private key")
	}
	if opts.Store == nil {
		return nil, errors.New("peer server requires peer store")
	}
	if opts.Pairing == nil {
		return nil, errors.New("peer server requires pairing manager")
	}
	if opts.Guard == nil {
		return nil, errors.New("peer server requires control guard")
	}
	if opts.Transport == nil {
		return nil, errors.New("peer server requires peer transport")
	}
	tlsCfg, err := BuildServerTLSConfig(machineID, opts.PrivKey)
	if err != nil {
		return nil, err
	}
	listenAddr := strings.TrimSpace(opts.ListenAddr)
	if listenAddr == "" {
		listenAddr = DefaultListenAddr
	}
	pairReadTimeout := opts.PairReadTimeout
	if pairReadTimeout <= 0 {
		pairReadTimeout = defaultPairReadTimeout
	}
	maxHandshakes := opts.MaxConcurrentHandshakes
	if maxHandshakes <= 0 {
		maxHandshakes = defaultMaxConcurrentWSAuth
	}
	maxSessions := opts.MaxConcurrentSessions
	if maxSessions <= 0 {
		maxSessions = defaultMaxConcurrentWSPeers
	}
	failWin := opts.WSAuthFailWindow
	if failWin <= 0 {
		failWin = defaultWSAuthFailWindow
	}
	maxFails := opts.WSAuthMaxFailures
	if maxFails <= 0 {
		maxFails = defaultWSAuthMaxFailures
	}

	pub := opts.PrivKey.Public().(ed25519.PublicKey)
	srvCtx, srvCancel := context.WithCancel(context.Background())
	return &Server{
		machineID:       machineID,
		machineNameFn:   opts.MachineNameFn,
		modeFn:          opts.ModeFn,
		listenAddr:      listenAddr,
		pubKey:          pub,
		tlsCfg:          tlsCfg,
		store:           opts.Store,
		pairing:         opts.Pairing,
		guard:           opts.Guard,
		transport:       opts.Transport,
		pairReadTimeout: pairReadTimeout,
		wsHandshakeSem:  make(chan struct{}, maxHandshakes),
		wsSessionSem:    make(chan struct{}, maxSessions),
		wsAuthFailLimit: newIPRateLimiter(nil, failWin, maxFails),
		srvCtx:          srvCtx,
		srvCancel:       srvCancel,
		closedCh:        make(chan struct{}),
	}, nil
}

// Handler returns the HTTP handler for /peer/info, /peer/pair, and /ws/peer.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/peer/info", s.handlePeerInfo)
	mux.HandleFunc("/peer/pair", s.handlePeerPair)
	mux.HandleFunc("/ws/peer", s.handlePeerWS)
	return mux
}

// Start binds the TLS listener on listenAddr and serves until ctx is cancelled or Close is called.
func (s *Server) Start(ctx context.Context) error {
	rawLn, err := net.Listen("tcp", s.listenAddr)
	if err != nil {
		return fmt.Errorf("listen peer tcp %s: %w", s.listenAddr, err)
	}
	tlsLn := tls.NewListener(rawLn, s.tlsCfg.Clone())
	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		ErrorLog:          newFilteredPeerErrorLogger(nil),
	}

	s.mu.Lock()
	s.ln = tlsLn
	s.httpSrv = srv
	s.boundAddr = rawLn.Addr().String()
	s.mu.Unlock()

	go func() {
		select {
		case <-ctx.Done():
			_ = s.Close()
		case <-s.closedCh:
		}
	}()
	go func() {
		_ = srv.Serve(tlsLn)
	}()
	return nil
}

// Close deterministically terminates all active /ws/peer sessions, stops the
// HTTP/TLS listener, and waits for in-flight WebSocket handlers to exit so no
// goroutines leak and no post-close RPCs can execute during daemon teardown.
// Concurrent Close calls all block until the single shutdown sequence finishes.
func (s *Server) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closing = true
		srv := s.httpSrv
		ln := s.ln
		s.httpSrv = nil
		s.ln = nil
		s.mu.Unlock()

		close(s.closedCh)
		s.srvCancel()
		s.transport.DisconnectAllPeers()

		if srv != nil {
			shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			if err := srv.Shutdown(shutCtx); err != nil {
				_ = srv.Close()
			}
			cancel()
		}
		if ln != nil {
			_ = ln.Close()
		}
		// Disconnect again in case a handshake raced into ServePeerConn right before Shutdown closed the listener.
		s.transport.DisconnectAllPeers()
		s.wsWG.Wait()
	})
	return nil
}

// Addr returns the actual bound TCP address after Start, or the configured listenAddr before Start.
func (s *Server) Addr() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.boundAddr != "" {
		return s.boundAddr
	}
	return s.listenAddr
}

// MachinePubKey returns a copy of this node's Ed25519 public key.
func (s *Server) MachinePubKey() ed25519.PublicKey {
	cp := make(ed25519.PublicKey, len(s.pubKey))
	copy(cp, s.pubKey)
	return cp
}

func (s *Server) machineName() string {
	if s.machineNameFn != nil {
		if n := strings.TrimSpace(s.machineNameFn()); n != "" {
			return n
		}
	}
	return s.machineID
}

func (s *Server) currentMode() string {
	if s.modeFn != nil {
		if m := strings.TrimSpace(s.modeFn()); m != "" {
			return m
		}
	}
	if s.guard != nil {
		return s.guard.Mode()
	}
	return ""
}

func (s *Server) buildPairResponse() protocol.PeerPairResponse {
	ver := version.Current()
	return protocol.PeerPairResponse{
		MachineID:     s.machineID,
		Name:          s.machineName(),
		MachinePubKey: crypto.EncodePublicKey(s.pubKey),
		OS:            ver.OS,
		Arch:          ver.Arch,
		Version:       ver.Version,
		Mode:          s.currentMode(),
	}
}

func (s *Server) handlePeerInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		orch.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "method not allowed",
		})
		return
	}
	if !s.store.Discoverable() {
		http.NotFound(w, r)
		return
	}
	ver := version.Current()
	orch.WriteJSON(w, http.StatusOK, protocol.PeerInfoResponse{
		MachineID:     s.machineID,
		Name:          s.machineName(),
		OS:            ver.OS,
		Arch:          ver.Arch,
		Version:       ver.Version,
		Channel:       ver.Channel,
		Commit:        ver.Commit,
		Mode:          s.currentMode(),
		Discoverable:  true,
		Pairable:      s.pairing.IsActive(),
		MachinePubKey: crypto.EncodePublicKey(s.pubKey),
	})
}

func (s *Server) handlePeerPair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		orch.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "method not allowed",
		})
		return
	}

	remoteIP := extractRemoteIP(r.RemoteAddr)
	if err := s.pairing.CheckIPRateLimit(remoteIP); err != nil {
		orch.WriteJSON(w, http.StatusTooManyRequests, map[string]string{
			"code":  "ERR_RATE_LIMITED",
			"error": err.Error(),
		})
		return
	}

	// Enforce strict per-request read deadline to mitigate Slow-Loris body stalls.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(s.pairReadTimeout))

	defer r.Body.Close()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPairBodyBytes+1))
	if err != nil {
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			orch.WriteJSON(w, http.StatusRequestTimeout, map[string]string{
				"code":  string(protocol.ErrBadRequest),
				"error": "request body read timeout",
			})
			return
		}
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "failed to read request body",
		})
		return
	}
	if len(body) > maxPairBodyBytes {
		orch.WriteJSON(w, http.StatusRequestEntityTooLarge, map[string]string{
			"code":  string(protocol.ErrPayloadTooLarge),
			"error": "pair request body exceeds 8 KiB limit",
		})
		return
	}

	var req protocol.PeerPairRequest
	if err := json.Unmarshal(body, &req); err != nil {
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "invalid JSON pair request",
		})
		return
	}
	if err := ValidateControllerID(req.ControllerID); err != nil {
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": err.Error(),
		})
		return
	}
	if _, err := crypto.DecodePublicKey(strings.TrimSpace(req.ControllerPubKey)); err != nil {
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "invalid controller_pubkey",
		})
		return
	}

	if err := s.pairing.ConsumeCode(req.Code); err != nil {
		status := http.StatusForbidden
		code := string(protocol.ErrUnauthorized)
		if errors.Is(err, ErrPairingLocked) || errors.Is(err, ErrPairingCooldown) || errors.Is(err, ErrRateLimited) {
			status = http.StatusTooManyRequests
			code = "ERR_PAIRING_LOCKED"
		}
		s.guard.RecordAudit("peer_pair", "rejected", "reason="+err.Error())
		orch.WriteJSON(w, status, map[string]string{
			"code":  code,
			"error": err.Error(),
		})
		return
	}

	rec, ctrlPub, keyChanged, err := s.store.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: req.ControllerID,
		Name:         req.ControllerName,
		PubKey:       req.ControllerPubKey,
		IsLocal:      false,
	})
	if err != nil {
		orch.WriteJSON(w, http.StatusInternalServerError, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": "failed to persist trusted controller",
		})
		return
	}
	if err := s.guard.AddTrustedController(rec.ControllerID, ctrlPub); err != nil {
		orch.WriteJSON(w, http.StatusInternalServerError, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": "failed to update control guard",
		})
		return
	}
	if keyChanged {
		s.transport.DisconnectController(rec.ControllerID)
	}
	s.guard.RecordAudit("peer_pair", "accepted", "controller="+rec.ControllerID)
	s.pairing.NotifyPaired(protocol.PeerPairingEvent{
		ControllerID:   rec.ControllerID,
		ControllerName: rec.Name,
		PairedAt:       rec.PairedAt,
	})
	orch.WriteJSON(w, http.StatusOK, s.buildPairResponse())
}

func (s *Server) handlePeerWS(w http.ResponseWriter, r *http.Request) {
	// Atomically check closing and register on wsWG under s.mu to prevent any
	// WaitGroup Add/Wait race with concurrent Server.Close().
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		orch.WriteJSON(w, http.StatusServiceUnavailable, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": "peer server is shutting down",
		})
		return
	}
	s.wsWG.Add(1)
	s.mu.Unlock()
	defer s.wsWG.Done()

	remoteIP := extractRemoteIP(r.RemoteAddr)
	if s.wsAuthFailLimit.IsLimited(remoteIP) {
		orch.WriteJSON(w, http.StatusTooManyRequests, map[string]string{
			"code":  "ERR_RATE_LIMITED",
			"error": "too many failed peer auth attempts from client IP",
		})
		return
	}

	select {
	case s.wsHandshakeSem <- struct{}{}:
	default:
		orch.WriteJSON(w, http.StatusServiceUnavailable, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": "too many concurrent peer handshakes",
		})
		return
	}
	handshakeHeld := true
	releaseHandshake := func() {
		if handshakeHeld {
			handshakeHeld = false
			<-s.wsHandshakeSem
		}
	}
	defer releaseHandshake()

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		return
	}
	defer func() {
		_ = conn.CloseNow()
	}()

	connCtx, connCancel := context.WithCancel(s.srvCtx)
	stopCancel := context.AfterFunc(r.Context(), connCancel)
	defer func() {
		stopCancel()
		connCancel()
	}()

	controllerID, ctrlPub, err := s.authenticatePeerWS(connCtx, remoteIP, conn)
	releaseHandshake()
	if err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, err.Error())
		return
	}

	select {
	case s.wsSessionSem <- struct{}{}:
		defer func() { <-s.wsSessionSem }()
	default:
		_ = conn.Close(websocket.StatusTryAgainLater, "too many active peer sessions")
		return
	}

	if s.beforeServePeerHook != nil {
		s.beforeServePeerHook()
	}

	// Re-verify store membership & exact authenticated pubkey AFTER registration in
	// TunnelClient.peerConns (closing the revoke/key-rotation TOCTOU window completely).
	stillTrusted := func() bool {
		if s.srvCtx.Err() != nil {
			return false
		}
		_, curPub, ok := s.store.GetController(controllerID)
		return ok && bytes.Equal(curPub, ctrlPub)
	}
	_ = s.transport.ServePeerConn(connCtx, controllerID, conn, stillTrusted)
}

func (s *Server) recordWSAuthFailure(remoteIP, detail string) {
	limited, justCrossed := s.wsAuthFailLimit.RecordFailure(remoteIP)
	if !limited {
		s.guard.RecordAudit("peer_ws_auth", "rejected", detail)
		return
	}
	if justCrossed {
		s.guard.RecordAudit("peer_ws_auth", "rate_limited", detail)
	}
}

func (s *Server) authenticatePeerWS(ctx context.Context, remoteIP string, conn *websocket.Conn) (string, ed25519.PublicKey, error) {
	hsCtx, cancel := context.WithTimeout(ctx, wsAuthTimeout)
	defer cancel()

	nonce, err := crypto.RandomToken("", 24)
	if err != nil {
		return "", nil, errors.New("challenge generation failed")
	}
	ts := time.Now().Unix()

	chalPayload, err := json.Marshal(protocol.PeerAuthChallenge{
		MachineID: s.machineID,
		Nonce:     nonce,
		Timestamp: ts,
	})
	if err != nil {
		return "", nil, errors.New("marshal challenge failed")
	}
	chalFrame, err := json.Marshal(protocol.WireFrame{
		Type:      protocol.FrameTypeAuthChallenge,
		MachineID: s.machineID,
		Payload:   chalPayload,
	})
	if err != nil {
		return "", nil, errors.New("marshal challenge frame failed")
	}
	if err := conn.Write(hsCtx, websocket.MessageText, chalFrame); err != nil {
		return "", nil, fmt.Errorf("write auth challenge: %w", err)
	}

	_, rawResp, err := conn.Read(hsCtx)
	if err != nil {
		return "", nil, fmt.Errorf("read auth response: %w", err)
	}
	var respFrame protocol.WireFrame
	if err := json.Unmarshal(rawResp, &respFrame); err != nil || respFrame.Type != protocol.FrameTypeAuthResponse {
		s.recordWSAuthFailure(remoteIP, "invalid_auth_frame")
		return "", nil, errors.New("invalid auth response frame")
	}
	var authResp protocol.PeerAuthResponse
	if err := json.Unmarshal(respFrame.Payload, &authResp); err != nil {
		s.recordWSAuthFailure(remoteIP, "invalid_auth_payload")
		return "", nil, errors.New("invalid auth response payload")
	}
	if authResp.Nonce != nonce || authResp.Timestamp != ts {
		s.recordWSAuthFailure(remoteIP, "challenge_mismatch")
		return "", nil, errors.New("auth challenge mismatch")
	}
	rec, ctrlPub, ok := s.store.GetController(authResp.ControllerID)
	if !ok {
		s.recordWSAuthFailure(remoteIP, "untrusted_controller")
		return "", nil, errors.New("untrusted controller")
	}
	msg := protocol.PeerAuthChallengeMessage(s.machineID, rec.ControllerID, nonce, ts)
	if !crypto.VerifyBytes(ctrlPub, msg, authResp.Signature) {
		s.recordWSAuthFailure(remoteIP, "invalid_signature controller="+rec.ControllerID)
		return "", nil, errors.New("invalid controller signature")
	}

	_ = s.store.TouchLastSeen(rec.ControllerID, time.Now().Unix())

	ver := version.Current()
	okPayload, err := json.Marshal(protocol.PeerAuthOK{
		MachineID:    s.machineID,
		Name:         s.machineName(),
		OS:           ver.OS,
		Arch:         ver.Arch,
		Version:      ver.Version,
		Channel:      ver.Channel,
		Commit:       ver.Commit,
		Mode:         s.currentMode(),
		Capabilities: s.transport.Capabilities(),
	})
	if err != nil {
		return "", nil, errors.New("marshal auth_ok failed")
	}
	okFrame, err := json.Marshal(protocol.WireFrame{
		Type:      protocol.FrameTypeAuthOK,
		MachineID: s.machineID,
		Payload:   okPayload,
	})
	if err != nil {
		return "", nil, errors.New("marshal auth_ok frame failed")
	}
	if err := conn.Write(hsCtx, websocket.MessageText, okFrame); err != nil {
		return "", nil, fmt.Errorf("write auth_ok: %w", err)
	}
	return rec.ControllerID, ctrlPub, nil
}

func extractRemoteIP(remoteAddr string) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(remoteAddr)
}

// peerErrorFilterWriter suppresses benign LAN/Tailnet port-scanner and non-Ed25519
// TLS handshake probe noise from http.Server.ErrorLog while preserving real errors.
type peerErrorFilterWriter struct {
	dst io.Writer
}

func newFilteredPeerErrorLogger(dst io.Writer) *log.Logger {
	if dst == nil {
		dst = log.Writer()
	}
	return log.New(&peerErrorFilterWriter{dst: dst}, "", log.LstdFlags)
}

func (w *peerErrorFilterWriter) Write(p []byte) (int, error) {
	if isBenignPeerTLSNoise(string(p)) {
		return len(p), nil
	}
	return w.dst.Write(p)
}

func isBenignPeerTLSNoise(msg string) bool {
	if !strings.Contains(msg, "http: TLS handshake error from ") {
		return false
	}
	for _, needle := range []string{
		"EOF",
		"connection reset by peer",
		"broken pipe",
		"i/o timeout",
		"tls: first record does not look like a TLS handshake",
		"tls: peer doesn't support any of the certificate's signature algorithms",
		"remote error: tls:",
	} {
		if strings.Contains(msg, needle) {
			return true
		}
	}
	return false
}
