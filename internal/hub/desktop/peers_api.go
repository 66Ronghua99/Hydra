package desktop

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxPeerAPIBodyBytes = 16 << 10 // 16 KiB
	maxPeerAddresses    = 16
)

// SetPeerServices wires the discovery engine, PeerClientManager, and local
// peer-admin UDS client into the desktop-local Handler safely across lifecycle transitions.
func (h *Handler) SetPeerServices(
	peerMgr *peerclient.Manager,
	disc *discovery.Engine,
	localAdmin *peerclient.LocalAdminClient,
) {
	h.peerMu.Lock()
	h.peerMgr = peerMgr
	h.discovery = disc
	h.localAdmin = localAdmin
	h.peerMu.Unlock()
}

func (h *Handler) getPeerServices() (*peerclient.Manager, *discovery.Engine, *peerclient.LocalAdminClient) {
	h.peerMu.RLock()
	peerMgr := h.peerMgr
	disc := h.discovery
	localAdmin := h.localAdmin
	h.peerMu.RUnlock()
	return peerMgr, disc, localAdmin
}

func (h *Handler) registerPeerRoutes(mux *http.ServeMux) {
	mux.Handle("GET /api/peers/discover", h.auth.RequireAuth(http.HandlerFunc(h.handlePeersDiscover)))
	mux.Handle("POST /api/peers/probe", h.auth.RequireAuth(http.HandlerFunc(h.handlePeersProbe)))
	mux.Handle("POST /api/peers/pair", h.auth.RequireAuth(http.HandlerFunc(h.handlePeersPair)))
	mux.Handle("GET /api/peers", h.auth.RequireAuth(http.HandlerFunc(h.handlePeersList)))
	mux.Handle("DELETE /api/peers/{id}", h.auth.RequireAuth(http.HandlerFunc(h.handlePeersDelete)))

	mux.Handle("GET /api/local/peer-status", h.auth.RequireAuth(http.HandlerFunc(h.handleLocalPeerStatus)))
	mux.Handle("PUT /api/local/discoverable", h.auth.RequireAuth(http.HandlerFunc(h.handleLocalDiscoverable)))
	mux.Handle("POST /api/local/pairing-code", h.auth.RequireAuth(http.HandlerFunc(h.handleLocalPairingCode)))
	mux.Handle("POST /api/local/pairing-code/cancel", h.auth.RequireAuth(http.HandlerFunc(h.handleLocalPairingCodeCancel)))
	mux.Handle("DELETE /api/local/controllers/{id}", h.auth.RequireAuth(http.HandlerFunc(h.handleLocalRevokeController)))
}

func (h *Handler) requireSameOrigin(w http.ResponseWriter, r *http.Request) bool {
	if errMsg, ok := security.ValidateDesktopSameOrigin(h.publicURL, r); !ok {
		writeDesktopCodeError(w, http.StatusForbidden, "ERR_FORBIDDEN", errMsg)
		return false
	}
	return true
}

func (h *Handler) handlePeersDiscover(w http.ResponseWriter, r *http.Request) {
	peerMgr, disc, _ := h.getPeerServices()
	if disc == nil {
		writeDesktopJSON(w, http.StatusOK, discovery.DiscoverResult{
			Peers:     []discovery.DiscoveredPeer{},
			ScannedAt: h.now().Unix(),
		})
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
	var selfID string
	var pairedIDs map[string]bool
	if peerMgr != nil {
		selfID = peerMgr.SelfMachineID()
		pairedIDs = peerMgr.PairedMachineIDs()
	}
	res := disc.Discover(r.Context(), discovery.DiscoverOptions{
		Refresh:       refresh,
		SelfMachineID: selfID,
		PairedIDs:     pairedIDs,
	})
	if res.Peers == nil {
		res.Peers = []discovery.DiscoveredPeer{}
	}
	writeDesktopJSON(w, http.StatusOK, res)
}

func (h *Handler) handlePeersProbe(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	var req struct {
		Address string `json:"address"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPeerAPIBodyBytes)).Decode(&req); err != nil {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_INVALID_ADDRESS", "invalid request body")
		return
	}
	peerMgr, disc, _ := h.getPeerServices()
	if disc == nil {
		writeDesktopCodeError(w, http.StatusBadGateway, "ERR_PEER_UNREACHABLE", "discovery engine not configured")
		return
	}
	var selfID string
	var pairedIDs map[string]bool
	if peerMgr != nil {
		selfID = peerMgr.SelfMachineID()
		pairedIDs = peerMgr.PairedMachineIDs()
	}
	peer, err := disc.ProbeAddress(r.Context(), req.Address, selfID, pairedIDs)
	if err != nil {
		code := discovery.ErrorCodeForProbeError(err)
		status := http.StatusBadGateway
		switch code {
		case "ERR_INVALID_ADDRESS":
			status = http.StatusBadRequest
		case "ERR_NOT_DISCOVERABLE":
			status = http.StatusNotFound
		}
		writeDesktopCodeError(w, status, code, err.Error())
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]any{"peer": peer})
}

func (h *Handler) handlePeersPair(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	var req struct {
		Address        string   `json:"address"`
		Addresses      []string `json:"addresses"`
		Code           string   `json:"code"`
		ExpectedPubKey string   `json:"expected_pubkey"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPeerAPIBodyBytes)).Decode(&req); err != nil {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_INVALID_ADDRESS", "invalid request body")
		return
	}
	if len(req.Addresses) > maxPeerAddresses {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_INVALID_ADDRESS", "too many peer addresses")
		return
	}
	peerMgr, _, _ := h.getPeerServices()
	if peerMgr == nil {
		writeDesktopCodeError(w, http.StatusBadGateway, "ERR_PEER_UNREACHABLE", "peer manager not configured")
		return
	}
	peer, err := peerMgr.PairPeerWithExpectedPubKey(r.Context(), req.Address, req.Addresses, req.Code, req.ExpectedPubKey)
	if err != nil {
		code := peerclient.ErrorCodeForPairError(err)
		status := http.StatusBadGateway
		switch code {
		case "ERR_INVALID_ADDRESS", "ERR_INVALID_CODE", "ERR_INVALID_PUBKEY":
			status = http.StatusBadRequest
		case "ERR_PUBKEY_MISMATCH":
			status = http.StatusForbidden
		case "ERR_CODE_EXPIRED":
			status = http.StatusGone
		case "ERR_PAIRING_LOCKED", "ERR_RATE_LIMITED":
			status = http.StatusTooManyRequests
		}
		writeDesktopCodeError(w, status, code, err.Error())
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]any{"peer": peer})
}

func (h *Handler) handlePeersList(w http.ResponseWriter, r *http.Request) {
	peerMgr, _, _ := h.getPeerServices()
	peers := []peerclient.KnownPeerRecord{}
	if peerMgr != nil {
		if list := peerMgr.ListPeers(); list != nil {
			peers = list
		}
	}
	writeDesktopJSON(w, http.StatusOK, map[string]any{"peers": peers})
}

func (h *Handler) handlePeersDelete(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	peerMgr, _, _ := h.getPeerServices()
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" || peerMgr == nil {
		writeDesktopCodeError(w, http.StatusNotFound, "ERR_NOT_FOUND", "peer not found")
		return
	}
	err := peerMgr.RemovePeer(id)
	if err != nil {
		switch {
		case errors.Is(err, peerclient.ErrCannotRemoveLocal):
			writeDesktopCodeError(w, http.StatusBadRequest, "ERR_CANNOT_REMOVE_LOCAL", err.Error())
		case errors.Is(err, peerclient.ErrPeerNotFound):
			writeDesktopCodeError(w, http.StatusNotFound, "ERR_NOT_FOUND", err.Error())
		default:
			writeDesktopCodeError(w, http.StatusInternalServerError, "ERR_INTERNAL", err.Error())
		}
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type localPeerStatusResponse struct {
	Available     bool                               `json:"available"`
	MachineID     string                             `json:"machine_id"`
	Name          string                             `json:"name"`
	MachinePubKey string                             `json:"machine_pubkey,omitempty"`
	PeerListen    string                             `json:"peer_listen"`
	Discoverable  bool                               `json:"discoverable"`
	Addresses     []string                           `json:"addresses"`
	Pairing       protocol.PairingCodeState          `json:"pairing"`
	Controllers   []protocol.TrustedControllerRecord `json:"controllers"`
}

func (h *Handler) handleLocalPeerStatus(w http.ResponseWriter, r *http.Request) {
	_, _, localAdmin := h.getPeerServices()
	unavailable := localPeerStatusResponse{
		Available:   false,
		Addresses:   []string{},
		Pairing:     protocol.PairingCodeState{Active: false, RemainingSeconds: 0},
		Controllers: []protocol.TrustedControllerRecord{},
	}
	if localAdmin == nil {
		writeDesktopJSON(w, http.StatusOK, unavailable)
		return
	}
	st, err := localAdmin.Status(r.Context())
	if err != nil {
		// Gracefully degrade with 200 + available=false when local UDS is temporarily unreachable.
		writeDesktopJSON(w, http.StatusOK, unavailable)
		return
	}
	pairing, _ := localAdmin.PairingCode(r.Context())
	controllers, err := localAdmin.ListControllers(r.Context())
	if err != nil || controllers == nil {
		controllers = []protocol.TrustedControllerRecord{}
	}
	addrs := peerclient.FormatLocalEndpoints(st)
	if addrs == nil {
		addrs = []string{}
	}
	writeDesktopJSON(w, http.StatusOK, localPeerStatusResponse{
		Available:     true,
		MachineID:     st.MachineID,
		Name:          st.MachineName,
		MachinePubKey: st.MachinePubKey,
		PeerListen:    st.PeerListen,
		Discoverable:  st.Discoverable,
		Addresses:     addrs,
		Pairing:       pairing,
		Controllers:   controllers,
	})
}

func (h *Handler) handleLocalDiscoverable(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	var req struct {
		Discoverable *bool `json:"discoverable"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPeerAPIBodyBytes)).Decode(&req); err != nil || req.Discoverable == nil {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_BAD_REQUEST", "discoverable boolean is required")
		return
	}
	_, _, localAdmin := h.getPeerServices()
	if localAdmin == nil {
		writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_LOCAL_UNAVAILABLE", "local agent peer admin unavailable")
		return
	}
	val, err := localAdmin.SetDiscoverable(r.Context(), *req.Discoverable)
	if err != nil {
		writeLocalAdminHTTPError(w, err)
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]bool{"discoverable": val})
}

func (h *Handler) handleLocalPairingCode(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	var req struct {
		TTLSeconds int `json:"ttl_seconds"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPeerAPIBodyBytes)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeDesktopCodeError(w, http.StatusBadRequest, "ERR_BAD_REQUEST", "invalid request body")
			return
		}
	}
	if req.TTLSeconds < 0 {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_BAD_REQUEST", "ttl_seconds must not be negative")
		return
	}
	_, _, localAdmin := h.getPeerServices()
	if localAdmin == nil {
		writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_LOCAL_UNAVAILABLE", "local agent peer admin unavailable")
		return
	}
	st, err := localAdmin.GeneratePairingCode(r.Context(), req.TTLSeconds)
	if err != nil {
		writeLocalAdminHTTPError(w, err)
		return
	}
	writeDesktopJSON(w, http.StatusOK, st)
}

func (h *Handler) handleLocalPairingCodeCancel(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	_, _, localAdmin := h.getPeerServices()
	if localAdmin == nil {
		writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_LOCAL_UNAVAILABLE", "local agent peer admin unavailable")
		return
	}
	if err := localAdmin.CancelPairingCode(r.Context()); err != nil {
		writeLocalAdminHTTPError(w, err)
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]any{
		"active":            false,
		"remaining_seconds": 0,
	})
}

func (h *Handler) handleLocalRevokeController(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_BAD_REQUEST", "controller id is required")
		return
	}
	if id == h.identity.ControllerID {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_CANNOT_REVOKE_LOCAL", "cannot revoke local desktop controller")
		return
	}
	_, _, localAdmin := h.getPeerServices()
	if localAdmin == nil {
		writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_LOCAL_UNAVAILABLE", "local agent peer admin unavailable")
		return
	}
	disconnected, err := localAdmin.RevokeController(r.Context(), id)
	if err != nil {
		writeLocalAdminHTTPError(w, err)
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"disconnected": disconnected,
	})
}

func writeLocalAdminHTTPError(w http.ResponseWriter, err error) {
	var laErr *peerclient.LocalAdminError
	if errors.As(err, &laErr) {
		code := laErr.Code
		if code == "" {
			code = "ERR_LOCAL_ADMIN"
		}
		writeDesktopCodeError(w, laErr.StatusCode, code, laErr.Message)
		return
	}
	writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_LOCAL_UNAVAILABLE", err.Error())
}

func writeDesktopCodeError(w http.ResponseWriter, status int, code, msg string) {
	writeDesktopJSON(w, status, map[string]string{
		"error": msg,
		"code":  code,
	})
}
