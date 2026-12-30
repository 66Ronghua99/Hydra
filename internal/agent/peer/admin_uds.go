package peer

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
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
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

const (
	DefaultAdminSocketName = "peer-admin.sock"
	maxAdminBodyBytes      = 16 << 10 // 16 KiB
	defaultPairingWaitSec  = int(DefaultPairingTTL / time.Second)
	maxPairingWaitSec      = int(MaxPairingTTL / time.Second)
	localAddrProbeTimeout  = 1500 * time.Millisecond
)

// LocalNetworkAddresses summarizes local Tailscale and LAN addresses reported
// by GET /admin/status so headless hosts can display direct peer endpoints.
type LocalNetworkAddresses struct {
	TailscaleIPs []string
	TailscaleDNS string
	LANAddresses []string
}

// AdminUDSOptions configures the local-only UDS management server.
type AdminUDSOptions struct {
	SockPath         string
	Server           *Server
	Store            *Store
	Pairing          *PairingManager
	Guard            *guard.Guard
	Transport        PeerTransport
	PeerVerifier     udsauth.PeerVerifier
	LocalAddressesFn func(ctx context.Context) LocalNetworkAddresses
}

// AdminUDSServer serves local-only P2P management endpoints over a 0600 Unix
// domain socket verified by udsauth peer credentials.
type AdminUDSServer struct {
	sockPath         string
	peerSrv          *Server
	store            *Store
	pairing          *PairingManager
	guard            *guard.Guard
	transport        PeerTransport
	peerVerifier     udsauth.PeerVerifier
	localAddressesFn func(ctx context.Context) LocalNetworkAddresses

	mu        sync.Mutex
	srv       *orch.UDSServer
	closedCh  chan struct{}
	closeOnce sync.Once
	closeErr  error
}

// NewAdminUDSServer constructs an AdminUDSServer bound to opts.SockPath.
func NewAdminUDSServer(opts AdminUDSOptions) (*AdminUDSServer, error) {
	sp := strings.TrimSpace(opts.SockPath)
	if sp == "" {
		return nil, errors.New("peer admin uds socket path must not be empty")
	}
	if opts.Server == nil || opts.Store == nil || opts.Pairing == nil || opts.Guard == nil || opts.Transport == nil {
		return nil, errors.New("peer admin uds server requires server, store, pairing, guard, and transport")
	}
	addrFn := opts.LocalAddressesFn
	if addrFn == nil {
		addrFn = DiscoverLocalAddresses
	}
	return &AdminUDSServer{
		sockPath:         sp,
		peerSrv:          opts.Server,
		store:            opts.Store,
		pairing:          opts.Pairing,
		guard:            opts.Guard,
		transport:        opts.Transport,
		peerVerifier:     opts.PeerVerifier,
		localAddressesFn: addrFn,
		closedCh:         make(chan struct{}),
	}, nil
}

// SockPath returns the configured UDS filesystem path.
func (a *AdminUDSServer) SockPath() string {
	return a.sockPath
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

// Start creates the 0700 directory and 0600 UDS socket and begins serving.
func (a *AdminUDSServer) Start(ctx context.Context) error {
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

// Close wakes all long-polling waiters, shuts down the UDS server, and removes its socket file.
// Concurrent Close calls all block until the single shutdown sequence finishes.
func (a *AdminUDSServer) Close() error {
	if a == nil {
		return nil
	}
	a.closeOnce.Do(func() {
		close(a.closedCh)
		a.mu.Lock()
		srv := a.srv
		a.srv = nil
		a.mu.Unlock()
		if srv != nil {
			a.closeErr = srv.Close()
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
	probeCtx, cancel := context.WithTimeout(r.Context(), localAddrProbeTimeout)
	addrs := a.localAddressesFn(probeCtx)
	cancel()

	orch.WriteJSON(w, http.StatusOK, protocol.PeerStatusResponse{
		MachineID:       a.peerSrv.machineID,
		MachineName:     a.peerSrv.machineName(),
		MachinePubKey:   crypto.EncodePublicKey(a.peerSrv.MachinePubKey()),
		PeerListen:      a.peerSrv.Addr(),
		Discoverable:    a.store.Discoverable(),
		Pairable:        a.pairing.IsActive(),
		TailscaleIPs:    addrs.TailscaleIPs,
		TailscaleDNS:    addrs.TailscaleDNS,
		LANAddresses:    addrs.LANAddresses,
		ControllerCount: a.store.Count(),
	})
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
	var out LocalNetworkAddresses
	tsSet := make(map[string]struct{})

	tsClient := tailscale.Client{}
	if st, err := tsClient.Status(ctx); err == nil && st != nil && st.Self != nil {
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

	cgnatPrefix := netip.MustParsePrefix("100.64.0.0/10")
	if ifAddrs, err := net.InterfaceAddrs(); err == nil {
		seen := make(map[string]struct{})
		for _, addr := range ifAddrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok || ipNet.IP == nil {
				continue
			}
			parsed, ok := netip.AddrFromSlice(ipNet.IP)
			if !ok {
				continue
			}
			parsed = parsed.Unmap()
			if !parsed.Is4() || parsed.IsLoopback() || parsed.IsLinkLocalUnicast() || parsed.IsMulticast() || parsed.IsUnspecified() {
				continue
			}
			ipStr := parsed.String()
			if _, isTS := tsSet[ipStr]; isTS || cgnatPrefix.Contains(parsed) {
				continue
			}
			if _, dup := seen[ipStr]; dup {
				continue
			}
			seen[ipStr] = struct{}{}
			out.LANAddresses = append(out.LANAddresses, ipStr)
		}
		sort.Strings(out.LANAddresses)
	}
	return out
}
