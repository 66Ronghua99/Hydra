package peer

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/udsauth"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

const (
	DefaultAdminSocketName               = "peer-admin.sock"
	maxAdminBodyBytes                    = 16 << 10 // 16 KiB
	defaultPairingWaitSec                = int(DefaultPairingTTL / time.Second)
	maxPairingWaitSec                    = int(MaxPairingTTL / time.Second)
	localAddrProbeTimeout                = 5 * time.Second
	defaultTailscaleFallbackSplitTimeout = 2 * time.Second
)

// LocalNetworkAddresses summarizes local Tailscale and LAN addresses reported
// by GET /admin/status so headless hosts can display direct peer endpoints.
type LocalNetworkAddresses struct {
	TailscaleIPs []string
	TailscaleDNS string
	LANAddresses []string
}

// LocalAddressDiscoveryOptions configures how DiscoverLocalAddressesWithOptions
// queries Tailscale and local LAN interfaces.
type LocalAddressDiscoveryOptions struct {
	TailscaleBin            string
	TailscaleSocket         string
	RootlessTailscaleSocket string
	SkipLAN                 bool
}

// AdminUDSOptions configures the local-only P2P management server.
// Exactly one of SockPath (Unix UDS) or TokenFilePath (loopback + bearer token)
// must be provided.
type AdminUDSOptions struct {
	SockPath                string
	TokenFilePath           string
	Server                  *Server
	Store                   *Store
	Pairing                 *PairingManager
	Guard                   *guard.Guard
	Transport               PeerTransport
	PeerVerifier            udsauth.PeerVerifier
	TailscaleBin            string
	TailscaleSocket         string
	RootlessTailscaleSocket string
	LocalAddressesFn        func(ctx context.Context) LocalNetworkAddresses
}

// AdminUDSServer serves local-only P2P management endpoints over either a 0600
// Unix domain socket verified by udsauth peer credentials or a loopback TCP
// listener authenticated by an atomic 0600 bearer-token file (Windows parity).
type AdminUDSServer struct {
	sockPath                string
	tokenFilePath           string
	peerSrv                 *Server
	store                   *Store
	pairing                 *PairingManager
	guard                   *guard.Guard
	transport               PeerTransport
	peerVerifier            udsauth.PeerVerifier
	tailscaleBin            string
	tailscaleSocket         string
	rootlessTailscaleSocket string
	localAddressesFn        func(ctx context.Context) LocalNetworkAddresses

	mu            sync.Mutex
	srv           *orch.UDSServer
	loopbackSrv   *http.Server
	loopbackLn    net.Listener
	loopbackAddr  string
	loopbackToken string
	closedCh      chan struct{}
	closeOnce     sync.Once
	closeErr      error
}

// NewAdminUDSServer constructs an AdminUDSServer bound to opts.SockPath (Unix UDS)
// or opts.TokenFilePath (loopback + bearer token).
func NewAdminUDSServer(opts AdminUDSOptions) (*AdminUDSServer, error) {
	sp := strings.TrimSpace(opts.SockPath)
	tf := strings.TrimSpace(opts.TokenFilePath)
	if (sp == "") == (tf == "") {
		return nil, errors.New("peer admin server requires exactly one of sock_path or token_file_path")
	}
	if opts.Server == nil || opts.Store == nil || opts.Pairing == nil || opts.Guard == nil || opts.Transport == nil {
		return nil, errors.New("peer admin uds server requires server, store, pairing, guard, and transport")
	}
	return &AdminUDSServer{
		sockPath:                sp,
		tokenFilePath:           tf,
		peerSrv:                 opts.Server,
		store:                   opts.Store,
		pairing:                 opts.Pairing,
		guard:                   opts.Guard,
		transport:               opts.Transport,
		peerVerifier:            opts.PeerVerifier,
		tailscaleBin:            strings.TrimSpace(opts.TailscaleBin),
		tailscaleSocket:         strings.TrimSpace(opts.TailscaleSocket),
		rootlessTailscaleSocket: strings.TrimSpace(opts.RootlessTailscaleSocket),
		localAddressesFn:        opts.LocalAddressesFn,
		closedCh:                make(chan struct{}),
	}, nil
}

// SockPath returns the configured UDS filesystem path.
func (a *AdminUDSServer) SockPath() string {
	return a.sockPath
}

// TokenFilePath returns the configured loopback bearer-token file path (empty in UDS mode).
func (a *AdminUDSServer) TokenFilePath() string {
	return a.tokenFilePath
}

// LoopbackAddr returns the bound 127.0.0.1:<port> address when running in loopback token mode.
func (a *AdminUDSServer) LoopbackAddr() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.loopbackAddr
}

// Handler returns the HTTP handler for the local admin socket.
func (a *AdminUDSServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/admin/pairing-code", a.handlePairingCode)
	mux.HandleFunc("/admin/pairing-code/cancel", a.handlePairingCodeCancel)
	mux.HandleFunc("/admin/pairing-wait", a.handlePairingWait)
	mux.HandleFunc("/admin/discoverable", a.handleDiscoverable)
	mux.HandleFunc("/admin/controllers", a.handleControllers)
	mux.HandleFunc("/admin/controllers/", a.handleControllerByID)
	mux.HandleFunc("/admin/authorize-local", a.handleAuthorizeLocal)
	mux.HandleFunc("/admin/status", a.handleStatus)
	return mux
}

// Start initializes the configured transport (0600 UDS socket or 127.0.0.1 loopback +
// 0600 token file) and begins serving local admin requests.
func (a *AdminUDSServer) Start(ctx context.Context) error {
	if a.tokenFilePath != "" {
		return a.startLoopback(ctx)
	}
	srv := orch.NewUDSServer(a.sockPath, a.Handler(), a.peerVerifier)
	if err := srv.Start(ctx); err != nil {
		return err
	}
	a.mu.Lock()
	a.srv = srv
	a.mu.Unlock()
	go func() {
		select {
		case <-ctx.Done():
			_ = a.Close()
		case <-a.closedCh:
		}
	}()
	return nil
}

// Close wakes all long-polling waiters, shuts down the admin server, and removes
// its socket or token file. Concurrent Close calls all block until shutdown finishes.
func (a *AdminUDSServer) Close() error {
	if a == nil {
		return nil
	}
	a.closeOnce.Do(func() {
		close(a.closedCh)
		a.mu.Lock()
		srv := a.srv
		a.srv = nil
		lbSrv := a.loopbackSrv
		lbLn := a.loopbackLn
		lbAddr := a.loopbackAddr
		lbToken := a.loopbackToken
		a.loopbackSrv = nil
		a.loopbackLn = nil
		a.loopbackAddr = ""
		a.loopbackToken = ""
		a.mu.Unlock()
		if srv != nil {
			a.closeErr = srv.Close()
		}
		if lbSrv != nil || lbLn != nil {
			if err := a.closeLoopback(lbSrv, lbLn, lbAddr, lbToken); err != nil && a.closeErr == nil {
				a.closeErr = err
			}
		}
	})
	return a.closeErr
}

func (a *AdminUDSServer) handlePairingCode(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		orch.WriteJSON(w, http.StatusOK, a.pairing.State())
	case http.MethodPost:
		var req struct {
			TTLSeconds int `json:"ttl_seconds"`
		}
		if err := orch.DecodeJSONBody(r, &req, maxAdminBodyBytes); err != nil {
			orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
				"code":  string(protocol.ErrBadRequest),
				"error": err.Error(),
			})
			return
		}
		ttl := DefaultPairingTTL
		if req.TTLSeconds > 0 {
			ttl = time.Duration(req.TTLSeconds) * time.Second
		}
		st, err := a.pairing.Generate(ttl)
		if err != nil {
			status := http.StatusInternalServerError
			code := string(protocol.ErrInternal)
			if errors.Is(err, ErrPairingCooldown) {
				status = http.StatusTooManyRequests
				code = "ERR_PAIRING_COOLDOWN"
			}
			orch.WriteJSON(w, status, map[string]string{
				"code":  code,
				"error": err.Error(),
			})
			return
		}
		orch.WriteJSON(w, http.StatusOK, st)
	default:
		writeMethodNotAllowed(w)
	}
}

func (a *AdminUDSServer) handlePairingCodeCancel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	a.pairing.Cancel()
	orch.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *AdminUDSServer) handlePairingWait(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	waitSec := defaultPairingWaitSec
	if rawTimeout := strings.TrimSpace(r.URL.Query().Get("timeout")); rawTimeout != "" {
		parsed, err := strconv.Atoi(rawTimeout)
		if err != nil || parsed <= 0 {
			orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
				"code":  string(protocol.ErrBadRequest),
				"error": "invalid timeout parameter",
			})
			return
		}
		if parsed > maxPairingWaitSec {
			parsed = maxPairingWaitSec
		}
		waitSec = parsed
	} else if st := a.pairing.State(); st.Active && st.RemainingSeconds > 0 {
		waitSec = st.RemainingSeconds
	}

	evCh, unsub := a.pairing.Subscribe()
	defer unsub()

	timer := time.NewTimer(time.Duration(waitSec) * time.Second)
	defer timer.Stop()

	select {
	case ev := <-evCh:
		orch.WriteJSON(w, http.StatusOK, ev)
	case <-a.closedCh:
		orch.WriteJSON(w, http.StatusServiceUnavailable, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": "peer admin server shutting down",
		})
	case <-timer.C:
		orch.WriteJSON(w, http.StatusRequestTimeout, map[string]string{
			"code":  "ERR_PAIRING_TIMEOUT",
			"error": "timed out waiting for controller to pair",
		})
	case <-r.Context().Done():
		return
	}
}

func (a *AdminUDSServer) handleDiscoverable(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		orch.WriteJSON(w, http.StatusOK, map[string]bool{"discoverable": a.store.Discoverable()})
	case http.MethodPut:
		var req struct {
			Discoverable *bool `json:"discoverable"`
		}
		if err := orch.DecodeJSONBody(r, &req, maxAdminBodyBytes); err != nil || req.Discoverable == nil {
			orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
				"code":  string(protocol.ErrBadRequest),
				"error": "discoverable boolean is required",
			})
			return
		}
		if err := a.store.SetDiscoverable(*req.Discoverable); err != nil {
			orch.WriteJSON(w, http.StatusInternalServerError, map[string]string{
				"code":  string(protocol.ErrInternal),
				"error": err.Error(),
			})
			return
		}
		orch.WriteJSON(w, http.StatusOK, map[string]bool{"discoverable": *req.Discoverable})
	default:
		writeMethodNotAllowed(w)
	}
}

func (a *AdminUDSServer) handleControllers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	orch.WriteJSON(w, http.StatusOK, map[string]any{
		"controllers": a.store.ListControllers(),
	})
}

func (a *AdminUDSServer) handleControllerByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeMethodNotAllowed(w)
		return
	}
	rawID := strings.TrimPrefix(r.URL.Path, "/admin/controllers/")
	id, err := url.PathUnescape(rawID)
	if err != nil || strings.Contains(id, "/") || ValidateControllerID(id) != nil {
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "invalid controller id",
		})
		return
	}

	removed, err := a.store.RemoveController(id)
	if err != nil {
		orch.WriteJSON(w, http.StatusInternalServerError, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": err.Error(),
		})
		return
	}
	// Always remove from ControlGuard and terminate active WS sessions defensively.
	a.guard.RemoveTrustedController(id)
	disconnected := a.transport.DisconnectController(id)
	if !removed {
		orch.WriteJSON(w, http.StatusNotFound, map[string]string{
			"code":  string(protocol.ErrNotFound),
			"error": fmt.Sprintf("controller %q not found", id),
		})
		return
	}
	a.guard.RecordAudit("peer_revoke", "ok", "controller="+id)
	orch.WriteJSON(w, http.StatusOK, map[string]any{
		"revoked":       true,
		"controller_id": id,
		"disconnected":  disconnected,
	})
}

func (a *AdminUDSServer) handleAuthorizeLocal(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req protocol.PeerAuthorizeLocalRequest
	if err := orch.DecodeJSONBody(r, &req, maxPairBodyBytes); err != nil {
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": err.Error(),
		})
		return
	}
	rec, ctrlPub, keyChanged, err := a.store.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: req.ControllerID,
		Name:         req.ControllerName,
		PubKey:       req.ControllerPubKey,
		IsLocal:      true,
	})
	if err != nil {
		orch.WriteJSON(w, http.StatusBadRequest, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": err.Error(),
		})
		return
	}
	if err := a.guard.AddTrustedController(rec.ControllerID, ctrlPub); err != nil {
		orch.WriteJSON(w, http.StatusInternalServerError, map[string]string{
			"code":  string(protocol.ErrInternal),
			"error": err.Error(),
		})
		return
	}
	if keyChanged {
		a.transport.DisconnectController(rec.ControllerID)
	}
	a.guard.RecordAudit("peer_authorize_local", "ok", "controller="+rec.ControllerID)
	orch.WriteJSON(w, http.StatusOK, a.peerSrv.buildPairResponse())
}

func (a *AdminUDSServer) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeMethodNotAllowed(w)
		return
	}
	listenAddr := a.peerSrv.Addr()
	loopbackListen := discovery.IsLoopbackListenAddr(listenAddr)

	probeCtx, cancel := context.WithTimeout(r.Context(), localAddrProbeTimeout)
	var addrs LocalNetworkAddresses
	if a.localAddressesFn != nil {
		addrs = a.localAddressesFn(probeCtx)
	} else {
		addrs = DiscoverLocalAddressesWithOptions(probeCtx, LocalAddressDiscoveryOptions{
			TailscaleBin:            a.tailscaleBin,
			TailscaleSocket:         a.tailscaleSocket,
			RootlessTailscaleSocket: a.rootlessTailscaleSocket,
			SkipLAN:                 loopbackListen,
		})
	}
	cancel()

	lanAddrs := filterLANAddressesForListener(listenAddr, addrs.TailscaleDNS, addrs.TailscaleIPs, addrs.LANAddresses)

	orch.WriteJSON(w, http.StatusOK, protocol.PeerStatusResponse{
		MachineID:       a.peerSrv.machineID,
		MachineName:     a.peerSrv.machineName(),
		MachinePubKey:   crypto.EncodePublicKey(a.peerSrv.MachinePubKey()),
		PeerListen:      listenAddr,
		Discoverable:    a.store.Discoverable(),
		Pairable:        a.pairing.IsActive(),
		TailscaleIPs:    addrs.TailscaleIPs,
		TailscaleDNS:    addrs.TailscaleDNS,
		LANAddresses:    lanAddrs,
		ControllerCount: a.store.Count(),
	})
}

func filterLANAddressesForListener(listenAddr, tailscaleDNS string, tailscaleIPs, lanAddresses []string) []string {
	if !discovery.IsLoopbackListenAddr(listenAddr) {
		return lanAddresses
	}
	// When peer_listen is explicitly bound to loopback (e.g. rootless
	// `tailscale serve --tcp=7331`), external LAN IPs cannot reach the listener.
	if strings.TrimSpace(tailscaleDNS) != "" || len(tailscaleIPs) > 0 {
		return nil
	}
	var kept []string
	for _, raw := range lanAddresses {
		trimmed := strings.TrimSpace(raw)
		if ip := net.ParseIP(trimmed); ip != nil && ip.IsLoopback() {
			kept = append(kept, trimmed)
		}
	}
	return kept
}

func writeMethodNotAllowed(w http.ResponseWriter) {
	orch.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{
		"code":  string(protocol.ErrBadRequest),
		"error": "method not allowed",
	})
}

// DiscoverLocalAddresses returns local Tailscale IPs/DNS (if available) and
// non-loopback LAN IPv4 addresses without failing if Tailscale is absent.
func DiscoverLocalAddresses(ctx context.Context) LocalNetworkAddresses {
	return DiscoverLocalAddressesWithOptions(ctx, LocalAddressDiscoveryOptions{})
}

func hasUsableTailscaleStatus(st *tailscale.StatusInfo) bool {
	if st == nil || st.Self == nil {
		return false
	}
	if strings.TrimSpace(st.Self.DNSName) != "" {
		return true
	}
	for _, ip := range st.Self.TailscaleIPs {
		if strings.TrimSpace(ip) != "" {
			return true
		}
	}
	return false
}

// DiscoverLocalAddressesWithOptions returns local Tailscale IPs/DNS (forwarding
// any configured rootless TailscaleSocket/TailscaleBin) and usable non-virtual
// LAN IPv4 addresses (unless opts.SkipLAN is true).
func DiscoverLocalAddressesWithOptions(ctx context.Context, opts LocalAddressDiscoveryOptions) LocalNetworkAddresses {
	var out LocalNetworkAddresses
	tsSet := make(map[string]struct{})

	tsClient := tailscale.Client{
		Bin:        strings.TrimSpace(opts.TailscaleBin),
		SocketPath: strings.TrimSpace(opts.TailscaleSocket),
	}
	fallback := strings.TrimSpace(opts.RootlessTailscaleSocket)
	hasValidFallback := tsClient.SocketPath == "" && fallback != "" && tailscale.ValidatePrivateSocketPath(fallback, true) == nil

	primaryCtx := ctx
	var primaryCancel context.CancelFunc
	if hasValidFallback {
		// Cap the default system socket probe so a hung system daemon still leaves
		// ample budget in ctx to query the validated rootless Tailscale socket.
		primaryCtx, primaryCancel = context.WithTimeout(ctx, defaultTailscaleFallbackSplitTimeout)
	}
	st, err := tsClient.Status(primaryCtx)
	if primaryCancel != nil {
		primaryCancel()
	}
	if (err != nil || !hasUsableTailscaleStatus(st)) && hasValidFallback {
		fbClient := tailscale.Client{
			Bin:        tsClient.Bin,
			SocketPath: fallback,
		}
		if fbSt, fbErr := fbClient.Status(ctx); fbErr == nil && hasUsableTailscaleStatus(fbSt) {
			st = fbSt
			err = nil
		}
	}
	if err == nil && hasUsableTailscaleStatus(st) {
		out.TailscaleDNS = strings.TrimSuffix(strings.TrimSpace(st.Self.DNSName), ".")
		for _, ip := range st.Self.TailscaleIPs {
			trimmed := strings.TrimSpace(ip)
			if trimmed == "" {
				continue
			}
			out.TailscaleIPs = append(out.TailscaleIPs, trimmed)
			tsSet[trimmed] = struct{}{}
		}
	}

	if !opts.SkipLAN {
		for _, ipStr := range discovery.CollectLANIPv4Strings() {
			if _, isTS := tsSet[ipStr]; isTS {
				continue
			}
			out.LANAddresses = append(out.LANAddresses, ipStr)
		}
		sort.Strings(out.LANAddresses)
	}
	return out
}
