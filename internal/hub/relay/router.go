package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/notify"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const (
	agentPreAuthReadLimit        = 32 << 10
	agentReadLimit               = 16 << 20
	clientReadLimit              = 64 << 10
	maxRPCBodyBytes              = 12 << 20
	maxEnrollBodyBytes           = 8192
	maxMachineMetaLen            = 128
	wsHandshakeTimeout           = 20 * time.Second
	wsPingInterval               = 25 * time.Second
	wsPingTimeout                = 20 * time.Second
	wsMaxMissedPings             = 3
	agentWriteTimeout            = 45 * time.Second
	minCapabilityRPCTimeout      = 5 * time.Second
	rpcTimeout                   = 30 * time.Second
	fileTreeRPCTimeout           = 50 * time.Second
	fileReadRPCTimeout           = 65 * time.Second
	rawFileRPCTimeout            = 95 * time.Second
	refreshAccountRPCTimeout     = 65 * time.Second
	aiDraftCoworkerRPCTimeout    = 125 * time.Second
	selfUpdateRPCTimeout         = 6*time.Minute + 15*time.Second
	streamSessionTimeout         = 12 * time.Second
	maxStreamSessionsConcurrency = 16
	notifyTimeout                = 15 * time.Second
	clientSendBuffer             = 64
	clientWriteTimeout           = 5 * time.Second
	clientCompressionThreshold   = 8 << 10
	agentHighPriWriteBuffer      = 128
	agentBulkWriteBuffer         = 64
	maxDeclaredCapabilities      = 512
	maxDeclaredTimeouts          = 128
)

var (
	errMachineDisconnected = errors.New("machine disconnected")
	// ErrMachineOffline indicates the target machine is not currently connected to the Hub.
	ErrMachineOffline = errors.New("machine is offline")
)

// MachineRuntimeMeta holds ephemeral in-memory runtime metadata reported by
// an online agent-server during WebSocket handshake (never persisted to Hub DB).
type MachineRuntimeMeta struct {
	MachineID string
	Name      string
	Online    bool
	Mode      string
	Version   string
	Channel   string
	Commit    string
	OS        string
	Arch      string
}

// PeerMachineEntry describes a desktop-local P2P machine entry merged into
// GET /api/machines without coupling relay to peerclient.
type PeerMachineEntry struct {
	MachineID     string
	Name          string
	OS            string
	Arch          string
	Version       string
	Mode          string
	LastSeenAt    int64
	IsLocal       bool
	Addresses     []string
	ActiveAddress string
	PeerPort      int
}

// PeerDirectory supplies desktop-local P2P machine entries (local + paired peers)
// for GET /api/machines while keeping Remote Web Hub 100% untouched.
type PeerDirectory interface {
	ListPeerMachines() []PeerMachineEntry
}

type desktopMachineInfo struct {
	protocol.MachineInfo
	IsLocal       bool     `json:"is_local"`
	Addresses     []string `json:"addresses,omitempty"`
	ActiveAddress string   `json:"active_address,omitempty"`
	PeerPort      int      `json:"peer_port,omitempty"`
}

// RelayStore defines the minimal Hub store operations required by relay.Router.
type RelayStore interface {
	GetOwner() (*store.OwnerAuth, error)
	IsDeviceActive(id string) (bool, error)
	CreatePairingToken(tokenHash string, expiresAt int64) error
	ConsumePairingToken(tokenHash string, now int64) (bool, error)
	RegisterMachine(m store.MachineRecord) error
	GetMachine(id string) (*store.MachineRecord, error)
	ListMachines() ([]store.MachineRecord, error)
	TouchMachine(id string, ts int64) error
	UpdateMachineName(id, name string) error
	RevokeMachine(id string) error
	AppendAudit(actor, event, detail, ip string) error
}

type Router struct {
	store          RelayStore
	auth           *auth.Service
	notifier       *notify.Dispatcher
	publicBaseURL  string
	tailscaleServe bool

	mu                 sync.RWMutex
	machines           map[string]*machineConn
	clients            map[string]*clientConn
	clientsSnap        atomic.Pointer[[]*clientConn]
	mediaTickets       *mediaTicketStore
	mediaStreamMu      sync.Mutex
	activeMediaStreams map[string]activeMediaStreamEntry
	onMachineConnected func(MachineRuntimeMeta)
	peerDir            PeerDirectory

	// Optional test timing/concurrency overrides (zero means package defaults).
	wsPingIntervalOverride            time.Duration
	wsPingTimeoutOverride             time.Duration
	wsMaxMissedPingsOverride          int
	agentWriteTimeoutOverride         time.Duration
	rawFileTimeoutOverride            time.Duration
	mediaStreamIdleTimeoutOverride    time.Duration
	mediaStreamMaxDurationOverride    time.Duration
	streamSessionsConcurrencyOverride int
}

func (rt *Router) effectiveWSPingInterval() time.Duration {
	if rt.wsPingIntervalOverride > 0 {
		return rt.wsPingIntervalOverride
	}
	return wsPingInterval
}

func (rt *Router) effectiveWSPingTimeout() time.Duration {
	if rt.wsPingTimeoutOverride > 0 {
		return rt.wsPingTimeoutOverride
	}
	return wsPingTimeout
}

func (rt *Router) effectiveWSMaxMissedPings() int {
	if rt.wsMaxMissedPingsOverride > 0 {
		return rt.wsMaxMissedPingsOverride
	}
	return wsMaxMissedPings
}

func (rt *Router) effectiveAgentWriteTimeout() time.Duration {
	if rt.agentWriteTimeoutOverride > 0 {
		return rt.agentWriteTimeoutOverride
	}
	return agentWriteTimeout
}

func (rt *Router) effectiveRawFileTimeout() time.Duration {
	if rt.rawFileTimeoutOverride > 0 {
		return rt.rawFileTimeoutOverride
	}
	return rawFileRPCTimeout
}

func (rt *Router) effectiveMediaStreamIdleTimeout() time.Duration {
	if rt.mediaStreamIdleTimeoutOverride > 0 {
		return rt.mediaStreamIdleTimeoutOverride
	}
	return mediaStreamIdleTimeout
}

func (rt *Router) effectiveMediaStreamMaxDuration() time.Duration {
	if rt.mediaStreamMaxDurationOverride > 0 {
		return rt.mediaStreamMaxDurationOverride
	}
	return mediaStreamMaxDuration
}

func (rt *Router) effectiveStreamSessionsConcurrency() int {
	if rt.streamSessionsConcurrencyOverride > 0 {
		return rt.streamSessionsConcurrencyOverride
	}
	return maxStreamSessionsConcurrency
}

func NewRouter(st RelayStore, authSvc *auth.Service, disp *notify.Dispatcher, publicBaseURL string) *Router {
	rt := &Router{
		store:         st,
		auth:          authSvc,
		notifier:      disp,
		publicBaseURL: strings.TrimRight(publicBaseURL, "/"),
		machines:      make(map[string]*machineConn),
		clients:       make(map[string]*clientConn),
		mediaTickets:  newMediaTicketStore(),
	}
	if authSvc != nil {
		authSvc.SetOnDeviceRevoked(rt.DisconnectDevice)
	}
	return rt
}

// SetTailscaleServe configures strict --public-url WebSocket Origin validation
// when Hub runs behind local tailscale serve.
func (rt *Router) SetTailscaleServe(enabled bool) {
	rt.mu.Lock()
	rt.tailscaleServe = enabled
	rt.mu.Unlock()
}

func (rt *Router) isTailscaleServe() bool {
	rt.mu.RLock()
	enabled := rt.tailscaleServe
	rt.mu.RUnlock()
	return enabled
}

func (rt *Router) clientIP(r *http.Request) string {
	if rt != nil && rt.auth != nil {
		return rt.auth.ClientIP(r)
	}
	return auth.ClientIP(r)
}

// refreshClientsSnapLocked publishes an immutable snapshot of active clientConns
// for lock-free, zero-allocation broadcast fan-out. Caller must hold rt.mu.
func (rt *Router) refreshClientsSnapLocked() {
	snap := make([]*clientConn, 0, len(rt.clients))
	for _, cc := range rt.clients {
		snap = append(snap, cc)
	}
	rt.clientsSnap.Store(&snap)
}

// DisconnectDevice immediately closes and unregisters all active /ws/client
// connections for deviceID (or all active clients when deviceID is empty).
func (rt *Router) DisconnectDevice(deviceID string) {
	if rt.mediaTickets != nil {
		rt.mediaTickets.RevokeDevice(deviceID)
	}
	rt.cancelDeviceMediaStreams(deviceID)
	rt.mu.Lock()
	var toClose []*clientConn
	for id, cc := range rt.clients {
		if deviceID == "" || cc.deviceID == deviceID {
			toClose = append(toClose, cc)
			delete(rt.clients, id)
		}
	}
	if len(toClose) > 0 {
		rt.refreshClientsSnapLocked()
	}
	rt.mu.Unlock()
	for _, cc := range toClose {
		cc.close()
	}
}

func (rt *Router) RegisterRoutes(mux *http.ServeMux) {
	mux.Handle("POST /api/machines/pairing-token", rt.auth.RequireAuth(http.HandlerFunc(rt.handleCreatePairingToken)))
	mux.HandleFunc("POST /api/machines/enroll", rt.handleEnroll)
	mux.Handle("GET /api/machines", rt.auth.RequireAuth(http.HandlerFunc(rt.handleListMachines)))
	mux.Handle("DELETE /api/machines/{id}", rt.auth.RequireAuth(http.HandlerFunc(rt.handleRevokeMachine)))
	mux.Handle("GET /api/machines/sessions/stream", rt.auth.RequireAuth(http.HandlerFunc(rt.handleStreamSessions)))
	mux.Handle("GET /api/machines/{id}/files/raw", rt.auth.RequireAuth(http.HandlerFunc(rt.handleRawFile)))
	mux.Handle("POST /api/machines/{id}/files/media-ticket", rt.auth.RequireAuth(http.HandlerFunc(rt.handleCreateMediaTicket)))
	mux.HandleFunc("GET /api/machines/{id}/files/stream", rt.handleMediaStream)
	mux.HandleFunc("HEAD /api/machines/{id}/files/stream", rt.handleMediaStream)
	mux.Handle("POST /api/machines/{id}/rpc", rt.auth.RequireAuth(http.HandlerFunc(rt.handleMachineRPC)))
	mux.HandleFunc("GET /ws/agent", rt.handleAgentWS)
	mux.Handle("GET /ws/client", rt.auth.RequireAuth(http.HandlerFunc(rt.handleClientWS)))
}

func (rt *Router) handleCreatePairingToken(w http.ResponseWriter, r *http.Request) {
	owner, err := rt.store.GetOwner()
	if err != nil {
		writeRelayError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if owner == nil {
		writeRelayError(w, http.StatusServiceUnavailable, "hub not initialized")
		return
	}
	pub, err := crypto.DecodePublicKey(owner.OwnerPubKey)
	if err != nil {
		writeRelayError(w, http.StatusInternalServerError, "invalid owner pubkey")
		return
	}
	token, err := crypto.RandomToken("actrl_pair_", 24)
	if err != nil {
		writeRelayError(w, http.StatusInternalServerError, "internal error")
		return
	}
	expiresAt := time.Now().Add(10 * time.Minute).Unix()
	if err := rt.store.CreatePairingToken(crypto.HashToken(token), expiresAt); err != nil {
		writeRelayError(w, http.StatusInternalServerError, "internal error")
		return
	}
	fp := crypto.PublicKeyFingerprint(pub)
	cmd := fmt.Sprintf("agent-server enroll --hub %s --token %s --owner-pubkey %s", rt.publicBaseURL, token, fp)
	writeRelayJSON(w, http.StatusOK, map[string]any{
		"token":             token,
		"expires_at":        expiresAt,
		"owner_fingerprint": fp,
		"enroll_command":    cmd,
	})
}

type enrollRequest struct {
	Token         string `json:"token"`
	Name          string `json:"name"`
	OS            string `json:"os"`
	MachinePubKey string `json:"machine_pubkey"`
}

func (rt *Router) handleEnroll(w http.ResponseWriter, r *http.Request) {
	ip := rt.clientIP(r)
	if !rt.auth.LimitPublicIP(ip) {
		writeRelayError(w, http.StatusTooManyRequests, "rate limited")
		return
	}
	var req enrollRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxEnrollBodyBytes)).Decode(&req); err != nil {
		rt.auth.RecordPublicFailure(ip)
		writeRelayError(w, http.StatusBadRequest, "invalid body")
		return
	}
	name := truncateString(strings.TrimSpace(req.Name), maxMachineMetaLen)
	osName := truncateString(strings.TrimSpace(req.OS), maxMachineMetaLen)
	if _, err := crypto.DecodePublicKey(req.MachinePubKey); err != nil || name == "" || req.Token == "" {
		rt.auth.RecordPublicFailure(ip)
		writeRelayError(w, http.StatusBadRequest, "invalid enroll payload")
		return
	}
	ok, err := rt.store.ConsumePairingToken(crypto.HashToken(req.Token), time.Now().Unix())
	if err != nil {
		writeRelayError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if !ok {
		rt.auth.RecordPublicFailure(ip)
		writeRelayError(w, http.StatusUnauthorized, "invalid or expired pairing token")
		return
	}
	owner, err := rt.store.GetOwner()
	if err != nil {
		writeRelayError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if owner == nil {
		writeRelayError(w, http.StatusServiceUnavailable, "hub not initialized")
		return
	}
	machineID := "m_" + uuid.NewString()[:12]
	if err := rt.store.RegisterMachine(store.MachineRecord{
		ID:         machineID,
		Name:       name,
		OS:         osName,
		PubKey:     req.MachinePubKey,
		LastSeenAt: time.Now().Unix(),
	}); err != nil {
		writeRelayError(w, http.StatusInternalServerError, "failed to register machine")
		return
	}
	_ = rt.store.AppendAudit("machine:"+machineID, "machine_enrolled", "name="+name, ip)
	writeRelayJSON(w, http.StatusOK, map[string]any{
		"machine_id":   machineID,
		"owner_pubkey": owner.OwnerPubKey,
	})
}

// SetPeerDirectory configures an optional desktop-local peer directory used by
// GET /api/machines to expose local and paired P2P machines.
func (rt *Router) SetPeerDirectory(dir PeerDirectory) {
	rt.mu.Lock()
	rt.peerDir = dir
	rt.mu.Unlock()
}

// ListPeerMachines returns a snapshot of paired P2P peer entries when a
// desktop-local / mobile-local PeerDirectory is configured, or nil in
// Remote Web / Cloud Hub mode.
func (rt *Router) ListPeerMachines() []PeerMachineEntry {
	rt.mu.RLock()
	peerDir := rt.peerDir
	rt.mu.RUnlock()
	if peerDir == nil {
		return nil
	}
	return peerDir.ListPeerMachines()
}

func (rt *Router) isDesktopLocalPeerMode() bool {
	rt.mu.RLock()
	enabled := rt.peerDir != nil
	rt.mu.RUnlock()
	return enabled
}

func (rt *Router) isDeviceActive(deviceID string) bool {
	if rt.isDesktopLocalPeerMode() && deviceID == auth.DesktopDeviceID {
		return true
	}
	if rt.store == nil {
		return false
	}
	active, err := rt.store.IsDeviceActive(deviceID)
	return err == nil && active
}

// SetOnMachineConnected registers an optional callback invoked after an agent
// completes Ed25519 handshake and is registered online. Invoked outside rt.mu.
func (rt *Router) SetOnMachineConnected(fn func(MachineRuntimeMeta)) {
	rt.mu.Lock()
	rt.onMachineConnected = fn
	rt.mu.Unlock()
}

// ListMachineRuntimeMeta returns a thread-safe snapshot of in-memory runtime
// metadata for all currently connected machines, keyed by machine_id.
func (rt *Router) ListMachineRuntimeMeta() map[string]MachineRuntimeMeta {
	rt.mu.RLock()
	defer rt.mu.RUnlock()
	out := make(map[string]MachineRuntimeMeta, len(rt.machines))
	for id, mc := range rt.machines {
		out[id] = MachineRuntimeMeta{
			MachineID: mc.id,
			Name:      mc.name,
			Online:    true,
			Mode:      mc.mode,
			Version:   mc.version,
			Channel:   mc.channel,
			Commit:    mc.commit,
			OS:        mc.osName,
			Arch:      mc.arch,
		}
	}
	return out
}

// CallMachineRPC dispatches a single RPC request to a currently connected machine
// over its outbound agent WebSocket tunnel and waits for the response frame.
func (rt *Router) CallMachineRPC(ctx context.Context, machineID, action string, payload json.RawMessage) (protocol.WireFrame, error) {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return protocol.WireFrame{}, ErrMachineOffline
	}
	if strings.TrimSpace(action) == "" {
		return protocol.WireFrame{}, fmt.Errorf("rpc action must not be empty")
	}
	rt.mu.RLock()
	mc, ok := rt.machines[id]
	rt.mu.RUnlock()
	if !ok || mc == nil {
		return protocol.WireFrame{}, ErrMachineOffline
	}
	return mc.callRPC(ctx, action, payload)
}

func (rt *Router) handleListMachines(w http.ResponseWriter, r *http.Request) {
	rt.mu.RLock()
	peerDir := rt.peerDir
	rt.mu.RUnlock()

	if peerDir != nil {
		entries := peerDir.ListPeerMachines()
		rt.mu.RLock()
		out := make([]desktopMachineInfo, 0, len(entries))
		for _, e := range entries {
			mc, online := rt.machines[e.MachineID]
			info := desktopMachineInfo{
				MachineInfo: protocol.MachineInfo{
					ID:         e.MachineID,
					Name:       e.Name,
					OS:         e.OS,
					Arch:       e.Arch,
					Mode:       e.Mode,
					Version:    e.Version,
					Online:     online,
					LastSeenAt: e.LastSeenAt,
				},
				IsLocal:       e.IsLocal,
				Addresses:     e.Addresses,
				ActiveAddress: e.ActiveAddress,
				PeerPort:      e.PeerPort,
			}
			if online && mc != nil {
				if mc.name != "" {
					info.Name = mc.name
				}
				if mc.osName != "" {
					info.OS = mc.osName
				}
				if mc.arch != "" {
					info.Arch = mc.arch
				}
				if mc.mode != "" {
					info.Mode = mc.mode
				}
				if mc.version != "" {
					info.Version = mc.version
				}
				info.Channel = mc.channel
				info.Commit = mc.commit
			}
			out = append(out, info)
		}
		rt.mu.RUnlock()
		writeRelayJSON(w, http.StatusOK, map[string]any{"machines": out})
		return
	}

	recs, err := rt.store.ListMachines()
	if err != nil {
		writeRelayError(w, http.StatusInternalServerError, "failed to list machines")
		return
	}
	rt.mu.RLock()
	out := make([]protocol.MachineInfo, 0, len(recs))
	for _, m := range recs {
		mc, online := rt.machines[m.ID]
		info := protocol.MachineInfo{
			ID:         m.ID,
			Name:       m.Name,
			OS:         m.OS,
			Online:     online,
			LastSeenAt: m.LastSeenAt,
		}
		if online && mc != nil {
			if mc.osName != "" {
				info.OS = mc.osName
			}
			info.Arch = mc.arch
			info.Mode = mc.mode
			info.Version = mc.version
			info.Channel = mc.channel
			info.Commit = mc.commit
		}
		out = append(out, info)
	}
	rt.mu.RUnlock()
	writeRelayJSON(w, http.StatusOK, map[string]any{"machines": out})
}

func (rt *Router) handleRevokeMachine(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeRelayError(w, http.StatusBadRequest, "missing machine id")
		return
	}
	if err := rt.store.RevokeMachine(id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeRelayError(w, http.StatusNotFound, "machine not found")
			return
		}
		writeRelayError(w, http.StatusInternalServerError, "failed to revoke machine")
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
		prev.setDisconnectReason("revoked")
		prev.markClosed()
		go func(c *websocket.Conn) {
			_ = c.Close(websocket.StatusPolicyViolation, "machine revoked")
		}(prev.conn)
		rt.broadcastMachineStatus(id, false)
	}

	_ = rt.store.AppendAudit("owner", "machine_revoked", "machine_id="+id, rt.clientIP(r))
	writeRelayJSON(w, http.StatusOK, map[string]any{"revoked": id})
}
