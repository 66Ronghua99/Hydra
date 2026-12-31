package desktop

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func startMockEd25519PeerForAPI(t *testing.T, machineID string, pub ed25519.PublicKey, priv ed25519.PrivateKey, hits *atomic.Int32) string {
	t.Helper()
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "hydra-peer"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		t.Fatalf("x509.CreateCertificate: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	tlsLn := tls.NewListener(ln, &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: priv}},
	})
	mux := http.NewServeMux()
	mux.HandleFunc("POST /peer/pair", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(protocol.PeerPairResponse{
			MachineID:     machineID,
			Name:          "Pinned API Peer",
			MachinePubKey: crypto.EncodePublicKey(pub),
			OS:            "darwin",
			Arch:          "arm64",
			Version:       "v0.1.1",
		})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(tlsLn) }()
	t.Cleanup(func() { _ = srv.Close() })
	return ln.Addr().String()
}

func TestHandlePeersPairExpectedPubKeyHTTPStatuses(t *testing.T) {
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
	h, err := NewHandler(ident, bootMgr, &stubDesktopAuth{authed: true}, pubURL)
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
		Router:      router,
		DialTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer peerMgr.Close()
	h.SetPeerServices(peerMgr, nil, nil)

	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	peerPub, peerPriv, _ := crypto.GenerateEd25519Keypair()
	wrongPub, _, _ := crypto.GenerateEd25519Keypair()
	var hits atomic.Int32
	peerAddr := startMockEd25519PeerForAPI(t, "m_api_pin", peerPub, peerPriv, &hits)

	postPair := func(payload map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/peers/pair", bytes.NewReader(raw))
		req.Header.Set("Origin", pubURL)
		req.Header.Set("Content-Type", "application/json")
		rr := httptest.NewRecorder()
		mux.ServeHTTP(rr, req)
		return rr
	}

	// 1. Malformed expected_pubkey -> 400 ERR_INVALID_PUBKEY (0 hits).
	rrBad := postPair(map[string]any{
		"address":         peerAddr,
		"code":            "123456",
		"expected_pubkey": "not-valid-base64",
	})
	if rrBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for malformed expected_pubkey, got %d (%s)", rrBad.Code, rrBad.Body.String())
	}
	var badResp struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rrBad.Body.Bytes(), &badResp)
	if badResp.Code != "ERR_INVALID_PUBKEY" {
		t.Fatalf("expected ERR_INVALID_PUBKEY, got %q", badResp.Code)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 hits on malformed pubkey, got %d", hits.Load())
	}

	// 2. Mismatched expected_pubkey -> 403 ERR_PUBKEY_MISMATCH, 0 hits, nothing persisted.
	rrMismatch := postPair(map[string]any{
		"address":         peerAddr,
		"code":            "123456",
		"expected_pubkey": crypto.EncodePublicKey(wrongPub),
	})
	if rrMismatch.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for mismatched expected_pubkey, got %d (%s)", rrMismatch.Code, rrMismatch.Body.String())
	}
	var mmResp struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rrMismatch.Body.Bytes(), &mmResp)
	if mmResp.Code != "ERR_PUBKEY_MISMATCH" {
		t.Fatalf("expected ERR_PUBKEY_MISMATCH, got %q", mmResp.Code)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 /peer/pair hits on mismatched pubkey, got %d", hits.Load())
	}
	if len(peerMgr.ListPeers()) != 0 {
		t.Fatalf("expected no peers persisted after mismatch, got %d", len(peerMgr.ListPeers()))
	}

	// 3. Matching expected_pubkey -> 200 OK & persisted cleanly.
	rrOK := postPair(map[string]any{
		"address":         peerAddr,
		"code":            "123456",
		"expected_pubkey": crypto.EncodePublicKey(peerPub),
	})
	if rrOK.Code != http.StatusOK {
		t.Fatalf("expected 200 for matching expected_pubkey, got %d (%s)", rrOK.Code, rrOK.Body.String())
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 /peer/pair hit, got %d", hits.Load())
	}
	if len(peerMgr.ListPeers()) != 1 {
		t.Fatalf("expected 1 persisted peer, got %d", len(peerMgr.ListPeers()))
	}
}
