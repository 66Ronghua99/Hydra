package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

type stubDesktopAuth struct {
	authed bool
}

func (a *stubDesktopAuth) ValidateRequest(_ *http.Request) (string, bool) {
	if a.authed {
		return "desktop-dev", true
	}
	return "", false
}

func (a *stubDesktopAuth) RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.authed {
			writeDesktopError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *stubDesktopAuth) IssueDesktopSessionCookie(_ http.ResponseWriter) error { return nil }

func TestDesktopPeerRESTAPIContractsAuthAndSameOrigin(t *testing.T) {
	dataDir := t.TempDir()
	ident, err := LoadOrCreateIdentity(dataDir)
	if err != nil {
		t.Fatalf("LoadOrCreateIdentity: %v", err)
	}
	bootMgr, err := NewBootstrapManager(filepath.Join(dataDir, "launch.token"), DefaultBootstrapTTL, nil)
	if err != nil {
		t.Fatalf("NewBootstrapManager: %v", err)
	}

	const pubURL = "http://127.0.0.1:8080"
	authStub := &stubDesktopAuth{authed: true}
	h, err := NewHandler(ident, bootMgr, authStub, pubURL)
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}

	router := relay.NewRouter(nil, nil, nil, pubURL)
	peerMgr, err := peerclient.NewManager(peerclient.ManagerOptions{
		DataDir: dataDir,
		Identity: peerclient.ControllerIdentity{
			ID:           ident.ControllerID,
			Name:         ident.ControllerName,
			PublicKeyB64: ident.PublicKeyB64,
			PrivateKey:   ident.PrivateKey,
		},
		Router: router,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer peerMgr.Close()

	fakePub, _, _ := crypto.GenerateEd25519Keypair()
	discEngine := discovery.NewEngine(discovery.EngineOptions{
		TailscaleStatusFn: func(_ context.Context) (*tailscale.StatusInfo, error) {
			return &tailscale.StatusInfo{
				Running: true,
				Peers:   []tailscale.PeerInfo{{HostName: "box", TailscaleIPs: []string{"100.64.0.9"}, Online: true}},
			}, nil
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]discovery.MDNSEntry, bool, error) {
			return nil, true, nil
		},
		ProbeFn: func(_ context.Context, addr string, _ time.Duration) (protocol.PeerInfoResponse, string, error) {
			if addr == "100.64.0.9:7331" {
				return protocol.PeerInfoResponse{
					MachineID:     "m_ts_box",
					Name:          "TS Box",
					OS:            "linux",
					Discoverable:  true,
					Pairable:      true,
					MachinePubKey: crypto.EncodePublicKey(fakePub),
				}, addr, nil
			}
			if addr == "10.0.0.4:7331" {
				return protocol.PeerInfoResponse{}, addr, discovery.ErrNotDiscoverable
			}
			return protocol.PeerInfoResponse{}, addr, discovery.ErrPeerUnreachable
		},
	})

	// Point localAdmin at a nonexistent socket first to test graceful 200 {available:false}.
	missingAdmin := peerclient.NewLocalAdminClient(filepath.Join(dataDir, "missing.sock"))
	h.SetPeerServices(peerMgr, discEngine, missingAdmin)

	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	doReq := func(method, path string, body any, origin string) *httptest.ResponseRecorder {
		t.Helper()
		var rdr *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, pubURL+path, rdr)
		if origin != "" {
			req.Header.Set("Origin", origin)
			req.Header.Set("Sec-Fetch-Site", "same-origin")
		}
		rr := httptest.NewRecorder()
		mux.ServeHTTP(rr, req)
		return rr
	}

	// 1. Unauthenticated requests MUST return 401.
	authStub.authed = false
	for _, tc := range []struct{ m, p string }{
		{http.MethodGet, "/api/peers/discover"},
		{http.MethodGet, "/api/peers"},
		{http.MethodGet, "/api/local/peer-status"},
		{http.MethodPost, "/api/peers/probe"},
	} {
		if rr := doReq(tc.m, tc.p, nil, pubURL); rr.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s %s expected 401, got %d", tc.m, tc.p, rr.Code)
		}
	}
	authStub.authed = true

	// 2. Cross-origin mutating requests MUST return 403 (ValidateDesktopSameOrigin).
	for _, tc := range []struct{ m, p string }{
		{http.MethodPost, "/api/peers/probe"},
		{http.MethodPost, "/api/peers/pair"},
		{http.MethodDelete, "/api/peers/m_1"},
		{http.MethodPut, "/api/local/discoverable"},
		{http.MethodPost, "/api/local/pairing-code"},
		{http.MethodPost, "/api/local/pairing-code/cancel"},
		{http.MethodDelete, "/api/local/controllers/ctrl_1"},
	} {
		if rr := doReq(tc.m, tc.p, map[string]any{}, "https://evil.example"); rr.Code != http.StatusForbidden {
			t.Fatalf("cross-origin %s %s expected 403, got %d", tc.m, tc.p, rr.Code)
		}
	}

	// 3. GET /api/peers/discover returns exact frozen schema.
	rrDisc := doReq(http.MethodGet, "/api/peers/discover?refresh=1", nil, "")
	if rrDisc.Code != http.StatusOK {
		t.Fatalf("discover failed: %d %s", rrDisc.Code, rrDisc.Body.String())
	}
	var discRes discovery.DiscoverResult
	if err := json.Unmarshal(rrDisc.Body.Bytes(), &discRes); err != nil {
		t.Fatalf("decode discover: %v", err)
	}
	if !discRes.TailscaleAvailable || !discRes.LANAvailable || len(discRes.Peers) != 1 || discRes.Peers[0].MachineID != "m_ts_box" {
		t.Fatalf("unexpected discover result: %+v", discRes)
	}

	// 4. POST /api/peers/probe error codes + success.
	if rr := doReq(http.MethodPost, "/api/peers/probe", map[string]string{"address": "https://bad"}, pubURL); rr.Code != http.StatusBadRequest || !strings.Contains(rr.Body.String(), "ERR_INVALID_ADDRESS") {
		t.Fatalf("expected ERR_INVALID_ADDRESS, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(http.MethodPost, "/api/peers/probe", map[string]string{"address": "10.0.0.4:7331"}, pubURL); rr.Code != http.StatusNotFound || !strings.Contains(rr.Body.String(), "ERR_NOT_DISCOVERABLE") {
		t.Fatalf("expected ERR_NOT_DISCOVERABLE, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(http.MethodPost, "/api/peers/probe", map[string]string{"address": "100.64.0.9"}, pubURL); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "m_ts_box") {
		t.Fatalf("expected probe success, got %d %s", rr.Code, rr.Body.String())
	}

	// 5. POST /api/peers/pair invalid code & invalid address.
	if rr := doReq(http.MethodPost, "/api/peers/pair", map[string]string{"address": "100.64.0.9", "code": "abc"}, pubURL); rr.Code != http.StatusBadRequest || !strings.Contains(rr.Body.String(), "ERR_INVALID_CODE") {
		t.Fatalf("expected ERR_INVALID_CODE, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(http.MethodPost, "/api/peers/pair", map[string]string{"address": "https://bad", "code": "123456"}, pubURL); rr.Code != http.StatusBadRequest || !strings.Contains(rr.Body.String(), "ERR_INVALID_ADDRESS") {
		t.Fatalf("expected ERR_INVALID_ADDRESS, got %d %s", rr.Code, rr.Body.String())
	}

	// 6. GET /api/peers returns empty non-null array; DELETE unknown returns 404.
	if rr := doReq(http.MethodGet, "/api/peers", nil, ""); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"peers":[]`) {
		t.Fatalf("expected empty peers array, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := doReq(http.MethodDelete, "/api/peers/m_missing", nil, pubURL); rr.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown peer, got %d", rr.Code)
	}

	// 7. GET /api/local/peer-status when UDS unavailable returns 200 + available:false (NEVER 500!).
	rrUnavail := doReq(http.MethodGet, "/api/local/peer-status", nil, "")
	if rrUnavail.Code != http.StatusOK || !strings.Contains(rrUnavail.Body.String(), `"available":false`) {
		t.Fatalf("expected 200 available:false when UDS missing, got %d %s", rrUnavail.Code, rrUnavail.Body.String())
	}

	// 8. DELETE /api/local/controllers/{self} rejected with 400 + ERR_CANNOT_REVOKE_LOCAL.
	if rr := doReq(http.MethodDelete, "/api/local/controllers/"+ident.ControllerID, nil, pubURL); rr.Code != http.StatusBadRequest || !strings.Contains(rr.Body.String(), "ERR_CANNOT_REVOKE_LOCAL") {
		t.Fatalf("expected ERR_CANNOT_REVOKE_LOCAL, got %d %s", rr.Code, rr.Body.String())
	}

	// 9. Wire a live mock Unix admin socket and test /api/local/* round-trips.
	if runtime.GOOS != "windows" {
		shortDir, err := os.MkdirTemp("/tmp", "hdla-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(shortDir) })
		sockPath := filepath.Join(shortDir, "peer-admin.sock")
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			t.Fatalf("listen unix: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })

		discVal := true
		udsMux := http.NewServeMux()
		udsMux.HandleFunc("/admin/status", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(protocol.PeerStatusResponse{
				MachineID:     "m_local_1",
				MachineName:   "My Mac",
				MachinePubKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
				PeerListen:    ":7331",
				Discoverable:  discVal,
				TailscaleIPs:  []string{"100.64.0.1"},
				LANAddresses:  []string{"192.168.1.5"},
			})
		})
		udsMux.HandleFunc("/admin/pairing-code", func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				_ = json.NewEncoder(w).Encode(protocol.PairingCodeState{Code: "654321", RemainingSeconds: 300, Active: true})
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.PairingCodeState{Active: false, RemainingSeconds: 0})
		})
		udsMux.HandleFunc("/admin/pairing-code/cancel", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		})
		udsMux.HandleFunc("/admin/discoverable", func(w http.ResponseWriter, r *http.Request) {
			var p struct{ Discoverable bool `json:"discoverable"` }
			_ = json.NewDecoder(r.Body).Decode(&p)
			discVal = p.Discoverable
			_ = json.NewEncoder(w).Encode(map[string]bool{"discoverable": discVal})
		})
		udsMux.HandleFunc("/admin/controllers", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"controllers": []protocol.TrustedControllerRecord{}})
		})
		udsMux.HandleFunc("/admin/controllers/", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"revoked": true, "disconnected": 1})
		})
		udsSrv := &http.Server{Handler: udsMux}
		go func() { _ = udsSrv.Serve(ln) }()
		t.Cleanup(func() { _ = udsSrv.Close() })

		h.SetPeerServices(peerMgr, discEngine, peerclient.NewLocalAdminClient(sockPath))

		if rr := doReq(http.MethodGet, "/api/local/peer-status", nil, ""); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"available":true`) || !strings.Contains(rr.Body.String(), "100.64.0.1:7331") || !strings.Contains(rr.Body.String(), `"machine_pubkey":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="`) {
			t.Fatalf("unexpected local peer-status: %d %s", rr.Code, rr.Body.String())
		}
		if rr := doReq(http.MethodPut, "/api/local/discoverable", map[string]bool{"discoverable": false}, pubURL); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"discoverable":false`) {
			t.Fatalf("unexpected discoverable PUT: %d %s", rr.Code, rr.Body.String())
		}
		if rr := doReq(http.MethodPost, "/api/local/pairing-code", map[string]int{"ttl_seconds": 300}, pubURL); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"654321"`) {
			t.Fatalf("unexpected pairing-code POST: %d %s", rr.Code, rr.Body.String())
		}
		if rr := doReq(http.MethodPost, "/api/local/pairing-code/cancel", nil, pubURL); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"active":false`) {
			t.Fatalf("unexpected pairing-code cancel: %d %s", rr.Code, rr.Body.String())
		}
		if rr := doReq(http.MethodDelete, "/api/local/controllers/ctrl_other", nil, pubURL); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"disconnected":1`) {
			t.Fatalf("unexpected controller delete: %d %s", rr.Code, rr.Body.String())
		}
	}
}
