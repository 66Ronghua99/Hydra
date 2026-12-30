package peer

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

type testPeerHarness struct {
	machineID   string
	machinePub  ed25519.PublicKey
	machinePriv ed25519.PrivateKey
	projectDir  string
	auditPath   string
	store       *Store
	pairing     *PairingManager
	guard       *guard.Guard
	tc          *client.TunnelClient
	server      *Server
	adminUDS    *AdminUDSServer
	httpClient  *http.Client
	udsClient   *http.Client
	baseURL     string
	wsURL       string
}

func newTestPeerHarness(t *testing.T, defaultDiscoverable bool) *testPeerHarness {
	t.Helper()
	var shortDir string
	if runtime.GOOS == "windows" {
		shortDir = t.TempDir()
	} else {
		// Use a short directory under /tmp to stay well below macOS 104-byte Unix socket limit.
		var err error
		shortDir, err = os.MkdirTemp("/tmp", "hpeer-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(shortDir) })
	}

	projectDir := filepath.Join(shortDir, "proj")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}

	mPub, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	const machineID = "m_peer_integ"
	cfg := &config.Config{
		MachineID:       machineID,
		MachineName:     "Integration Node",
		Mode:            config.ModeControl,
		AllowedRoots:    []string{projectDir},
		SecretDenyGlobs: config.DefaultSecretDenyGlobs(),
		PeerEnabled:     true,
		PeerListen:      "127.0.0.1:0",
	}

	auditPath := filepath.Join(shortDir, "audit.jsonl")
	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	fileSvc := files.NewService(g, cfg.SecretDenyGlobs)
	tc := client.NewTunnelClient(cfg, mPriv, g, fileSvc)

	// Register representative read & signed-write RPCs on shared TunnelClient.
	tc.RegisterRead("test_echo", 0, func(_ context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		return map[string]any{"echo": json.RawMessage(raw), "machine_id": machineID}, nil
	})
	tc.RegisterSignedWrite(protocol.ActionSetMachineMode, 0, func(_ context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		var p struct {
			Mode string `json:"mode"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		if err := g.SetMode(p.Mode); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		return map[string]string{"mode": g.Mode()}, nil
	})

	st, err := NewStore(filepath.Join(shortDir, "peers_trusted.json"), defaultDiscoverable)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := NewPairingManager(PairingManagerOptions{
		Cooldown:       2 * time.Second,
		IPRateWindow:   time.Minute,
		IPRateMaxCalls: 100,
	})
	srv, err := NewServer(ServerOptions{
		MachineID:     machineID,
		MachineNameFn: tc.MachineName,
		ModeFn:        g.Mode,
		ListenAddr:    "127.0.0.1:0",
		PrivKey:       mPriv,
		Store:         st,
		Pairing:       pm,
		Guard:         g,
		Transport:     tc,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	if err := srv.Start(ctx); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	sockPath := filepath.Join(shortDir, DefaultAdminSocketName)
	adminUDS, err := NewAdminUDSServer(AdminUDSOptions{
		SockPath:  sockPath,
		Server:    srv,
		Store:     st,
		Pairing:   pm,
		Guard:     g,
		Transport: tc,
		LocalAddressesFn: func(_ context.Context) LocalNetworkAddresses {
			return LocalNetworkAddresses{
				TailscaleIPs: []string{"100.64.0.42"},
				TailscaleDNS: "devbox.tailnet.ts.net",
				LANAddresses: []string{"192.168.1.42"},
			}
		},
	})
	if err != nil {
		t.Fatalf("NewAdminUDSServer: %v", err)
	}
	if runtime.GOOS != "windows" {
		if err := adminUDS.Start(ctx); err != nil {
			t.Fatalf("adminUDS.Start: %v", err)
		}
		t.Cleanup(func() { _ = adminUDS.Close() })
	}

	tlsClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: discovery.ClientTLSConfigForPubKey(mPub),
		},
	}
	udsClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			DialContext: func(dctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(dctx, "unix", sockPath)
			},
		},
	}

	addr := srv.Addr()
	return &testPeerHarness{
		machineID:   machineID,
		machinePub:  mPub,
		machinePriv: mPriv,
		projectDir:  projectDir,
		auditPath:   auditPath,
		store:       st,
		pairing:     pm,
		guard:       g,
		tc:          tc,
		server:      srv,
		adminUDS:    adminUDS,
		httpClient:  tlsClient,
		udsClient:   udsClient,
		baseURL:     "https://" + addr,
		wsURL:       "wss://" + addr + "/ws/peer",
	}
}

func (h *testPeerHarness) dialAndAuthPeerWS(
	t *testing.T,
	ctx context.Context,
	ctrlID string,
	ctrlPriv ed25519.PrivateKey,
) (*websocket.Conn, protocol.PeerAuthOK, error) {
	t.Helper()
	conn, _, err := websocket.Dial(ctx, h.wsURL, &websocket.DialOptions{
		HTTPClient:      h.httpClient,
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		return nil, protocol.PeerAuthOK{}, err
	}
	conn.SetReadLimit(16 << 20)

	_, rawChal, err := conn.Read(ctx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, err
	}
	var chalFrame protocol.WireFrame
	if err := json.Unmarshal(rawChal, &chalFrame); err != nil || chalFrame.Type != protocol.FrameTypeAuthChallenge {
		_ = conn.CloseNow()
		t.Fatalf("unexpected challenge frame: %s", string(rawChal))
	}
	var chal protocol.PeerAuthChallenge
	if err := json.Unmarshal(chalFrame.Payload, &chal); err != nil {
		_ = conn.CloseNow()
		t.Fatalf("unmarshal challenge: %v", err)
	}
	msg := protocol.PeerAuthChallengeMessage(chal.MachineID, ctrlID, chal.Nonce, chal.Timestamp)
	sig := crypto.SignBytes(ctrlPriv, msg)
	respPayload, _ := json.Marshal(protocol.PeerAuthResponse{
		ControllerID: ctrlID,
		Nonce:        chal.Nonce,
		Timestamp:    chal.Timestamp,
		Signature:    sig,
	})
	respFrame, _ := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeAuthResponse,
		Payload: respPayload,
	})
	if err := conn.Write(ctx, websocket.MessageText, respFrame); err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, err
	}

	_, rawOK, err := conn.Read(ctx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, err
	}
	var okFrame protocol.WireFrame
	if err := json.Unmarshal(rawOK, &okFrame); err != nil || okFrame.Type != protocol.FrameTypeAuthOK {
		_ = conn.CloseNow()
		t.Fatalf("unexpected auth_ok frame: %s", string(rawOK))
	}
	var okPayload protocol.PeerAuthOK
	if err := json.Unmarshal(okFrame.Payload, &okPayload); err != nil {
		_ = conn.CloseNow()
		t.Fatalf("unmarshal auth_ok: %v", err)
	}
	return conn, okPayload, nil
}

func TestPeerInfoDiscoverableToggleAndZeroLeak(t *testing.T) {
	h := newTestPeerHarness(t, true)

	// 1. Discoverable=true returns 200 with safe metadata only.
	resp, err := h.httpClient.Get(h.baseURL + "/peer/info")
	if err != nil {
		t.Fatalf("GET /peer/info: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /peer/info, got %d: %s", resp.StatusCode, string(raw))
	}
	var info protocol.PeerInfoResponse
	if err := json.Unmarshal(raw, &info); err != nil {
		t.Fatalf("decode PeerInfoResponse: %v", err)
	}
	if info.MachineID != h.machineID || !info.Discoverable || info.Pairable || info.MachinePubKey != crypto.EncodePublicKey(h.machinePub) {
		t.Fatalf("unexpected PeerInfoResponse: %+v", info)
	}
	// Ensure no project path or secrets leak in /peer/info.
	if strings.Contains(string(raw), h.projectDir) || strings.Contains(string(raw), "sessions") {
		t.Fatalf("/peer/info leaked private details: %s", string(raw))
	}

	// 2. Generating a pairing code flips pairable=true without leaking the code!
	st, err := h.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	resp2, err := h.httpClient.Get(h.baseURL + "/peer/info")
	if err != nil {
		t.Fatalf("GET /peer/info pairable: %v", err)
	}
	raw2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if strings.Contains(string(raw2), st.Code) {
		t.Fatalf("/peer/info MUST NEVER leak active pairing code!")
	}
	var info2 protocol.PeerInfoResponse
	_ = json.Unmarshal(raw2, &info2)
	if !info2.Pairable {
		t.Fatalf("expected pairable=true when code is active")
	}

	// 3. Discoverable=false returns 404 (fail-closed).
	if err := h.store.SetDiscoverable(false); err != nil {
		t.Fatalf("SetDiscoverable(false): %v", err)
	}
	resp3, err := h.httpClient.Get(h.baseURL + "/peer/info")
	if err != nil {
		t.Fatalf("GET /peer/info disabled: %v", err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when discoverable=false, got %d", resp3.StatusCode)
	}

	// 4. Local-only admin routes MUST NOT be exposed on the TLS Peer listener.
	respAdmin, err := h.httpClient.Post(h.baseURL+"/admin/authorize-local", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("POST /admin/authorize-local on TLS: %v", err)
	}
	_ = respAdmin.Body.Close()
	if respAdmin.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for /admin/authorize-local on TLS listener, got %d", respAdmin.StatusCode)
	}
}

func TestPeerPairErrorBranchesAndLockout(t *testing.T) {
	h := newTestPeerHarness(t, true)
	ctrlPub, _, _ := crypto.GenerateEd25519Keypair()
	ctrlPubB64 := crypto.EncodePublicKey(ctrlPub)

	postPair := func(body []byte) *http.Response {
		t.Helper()
		resp, err := h.httpClient.Post(h.baseURL+"/peer/pair", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("POST /peer/pair: %v", err)
		}
		return resp
	}

	// 1. Wrong method -> 405.
	rGet, err := h.httpClient.Get(h.baseURL + "/peer/pair")
	if err != nil {
		t.Fatalf("GET /peer/pair: %v", err)
	}
	_ = rGet.Body.Close()
	if rGet.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET /peer/pair, got %d", rGet.StatusCode)
	}

	// 2. Oversized body (> 8 KiB) -> 413.
	bigBody := bytes.Repeat([]byte("a"), maxPairBodyBytes+100)
	rBig := postPair(bigBody)
	_ = rBig.Body.Close()
	if rBig.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized body, got %d", rBig.StatusCode)
	}

	// 3. Invalid JSON -> 400.
	rBadJSON := postPair([]byte("{broken"))
	_ = rBadJSON.Body.Close()
	if rBadJSON.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid JSON, got %d", rBadJSON.StatusCode)
	}

	// 4. Invalid controller_id / pubkey -> 400.
	badIDPayload, _ := json.Marshal(protocol.PeerPairRequest{
		Code: "123456", ControllerID: "../bad", ControllerPubKey: ctrlPubB64,
	})
	rBadID := postPair(badIDPayload)
	_ = rBadID.Body.Close()
	if rBadID.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid controller_id, got %d", rBadID.StatusCode)
	}
	badKeyPayload, _ := json.Marshal(protocol.PeerPairRequest{
		Code: "123456", ControllerID: "ctrl-1", ControllerPubKey: "bad-key",
	})
	rBadKey := postPair(badKeyPayload)
	_ = rBadKey.Body.Close()
	if rBadKey.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid controller_pubkey, got %d", rBadKey.StatusCode)
	}

	// 5. Inactive pairing code -> 403.
	reqBody, _ := json.Marshal(protocol.PeerPairRequest{
		Code: "123456", ControllerID: "ctrl-1", ControllerName: "Laptop", ControllerPubKey: ctrlPubB64,
	})
	rInactive := postPair(reqBody)
	_ = rInactive.Body.Close()
	if rInactive.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when no code active, got %d", rInactive.StatusCode)
	}

	// 6. 5 consecutive wrong guesses -> 4x 403, 5th returns 429 locked.
	st, err := h.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	wrong := "000000"
	if st.Code == wrong {
		wrong = "999999"
	}
	wrongBody, _ := json.Marshal(protocol.PeerPairRequest{
		Code: wrong, ControllerID: "ctrl-1", ControllerName: "Laptop", ControllerPubKey: ctrlPubB64,
	})
	for i := 1; i <= 4; i++ {
		r := postPair(wrongBody)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("wrong guess #%d: expected 403, got %d", i, r.StatusCode)
		}
	}
	rLock := postPair(wrongBody)
	_ = rLock.Body.Close()
	if rLock.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("5th wrong guess: expected 429 locked, got %d", rLock.StatusCode)
	}
}

func makeValidTestPNG() []byte {
	// Minimal valid PNG header + IHDR magic bytes recognized by http.DetectContentType / magic-byte check.
	return []byte{
		0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
		0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
		0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
		0x42, 0x60, 0x82,
	}
}

func makeValidTestMP4(totalSize int) []byte {
	hdr := make([]byte, 24)
	binary.BigEndian.PutUint32(hdr[0:4], 24)
	copy(hdr[4:8], "ftyp")
	copy(hdr[8:12], "isom")
	binary.BigEndian.PutUint32(hdr[12:16], 512)
	copy(hdr[16:20], "isom")
	copy(hdr[20:24], "mp41")
	out := make([]byte, totalSize)
	copy(out, hdr)
	for i := len(hdr); i < totalSize; i++ {
		out[i] = byte((i*31 + 17) & 0xff)
	}
	return out
}

func TestPeerWSMutualAuthRPCMediaFanOutAndRevoke(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UDS admin revocation test requires Unix peer credentials")
	}
	h := newTestPeerHarness(t, true)

	// Prepare test media fixtures (PNG, PDF, MP4) inside allowed projectDir.
	pngBytes := makeValidTestPNG()
	pdfBytes := append([]byte("%PDF-1.4\n1 0 obj <<>> endobj\n"), bytes.Repeat([]byte("A"), 2048)...)
	mp4Bytes := makeValidTestMP4(protocol.MediaStreamChunkSize*2 + 1234)

	if err := os.WriteFile(filepath.Join(h.projectDir, "diagram.png"), pngBytes, 0o644); err != nil {
		t.Fatalf("write png: %v", err)
	}
	if err := os.WriteFile(filepath.Join(h.projectDir, "spec.pdf"), pdfBytes, 0o644); err != nil {
		t.Fatalf("write pdf: %v", err)
	}
	if err := os.WriteFile(filepath.Join(h.projectDir, "demo.mp4"), mp4Bytes, 0o644); err != nil {
		t.Fatalf("write mp4: %v", err)
	}

	ctrlAPub, ctrlAPriv, _ := crypto.GenerateEd25519Keypair()
	ctrlBPub, ctrlBPriv, _ := crypto.GenerateEd25519Keypair()
	_, roguePriv, _ := crypto.GenerateEd25519Keypair()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. Untrusted controller MUST be rejected on /ws/peer.
	if _, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-untrusted", roguePriv); err == nil {
		t.Fatalf("expected untrusted controller to be rejected on /ws/peer")
	}

	// 2. Pair Controller A using 6-digit code via POST /peer/pair.
	codeState, err := h.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	pairBodyA, _ := json.Marshal(protocol.PeerPairRequest{
		Code:             codeState.Code,
		ControllerID:     "ctrl-a",
		ControllerName:   "MacBook Pro",
		ControllerPubKey: crypto.EncodePublicKey(ctrlAPub),
	})
	respA, err := h.httpClient.Post(h.baseURL+"/peer/pair", "application/json", bytes.NewReader(pairBodyA))
	if err != nil {
		t.Fatalf("POST /peer/pair A: %v", err)
	}
	var pairRespA protocol.PeerPairResponse
	_ = json.NewDecoder(respA.Body).Decode(&pairRespA)
	_ = respA.Body.Close()
	if respA.StatusCode != http.StatusOK || pairRespA.MachineID != h.machineID {
		t.Fatalf("pair A failed: status=%d resp=%+v", respA.StatusCode, pairRespA)
	}

	// 3. Authorize Controller B via local-only UDS POST /admin/authorize-local (zero pairing code).
	authLocalBody, _ := json.Marshal(protocol.PeerAuthorizeLocalRequest{
		ControllerID:     "ctrl-b",
		ControllerName:   "Local Desktop",
		ControllerPubKey: crypto.EncodePublicKey(ctrlBPub),
	})
	respB, err := h.udsClient.Post("http://unix/admin/authorize-local", "application/json", bytes.NewReader(authLocalBody))
	if err != nil {
		t.Fatalf("POST /admin/authorize-local: %v", err)
	}
	_ = respB.Body.Close()
	if respB.StatusCode != http.StatusOK {
		t.Fatalf("authorize-local failed: status=%d", respB.StatusCode)
	}

	// 4. Trusted controller with wrong private key signature MUST be rejected.
	if _, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-a", roguePriv); err == nil {
		t.Fatalf("expected invalid signature for ctrl-a to be rejected")
	}

	// 5. Connect BOTH Controller A and Controller B simultaneously over /ws/peer!
	connA, okA, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-a", ctrlAPriv)
	if err != nil {
		t.Fatalf("dialAndAuthPeerWS A: %v", err)
	}
	defer connA.CloseNow()
	if okA.MachineID != h.machineID || okA.Capabilities == nil {
		t.Fatalf("unexpected PeerAuthOK A: %+v", okA)
	}

	connB, okB, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-b", ctrlBPriv)
	if err != nil {
		t.Fatalf("dialAndAuthPeerWS B: %v", err)
	}
	defer connB.CloseNow()
	if okB.MachineID != h.machineID {
		t.Fatalf("unexpected PeerAuthOK B: %+v", okB)
	}

	sendRPC := func(conn *websocket.Conn, id, action string, payload any) protocol.WireFrame {
		t.Helper()
		rawP, _ := json.Marshal(payload)
		frameBytes, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      id,
			Action:  action,
			Payload: rawP,
		})
		if err := conn.Write(ctx, websocket.MessageText, frameBytes); err != nil {
			t.Fatalf("write rpc %s: %v", action, err)
		}
		_, rawResp, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read rpc %s: %v", action, err)
		}
		var out protocol.WireFrame
		if err := json.Unmarshal(rawResp, &out); err != nil {
			t.Fatalf("unmarshal rpc resp: %v", err)
		}
		return out
	}

	// 6. Read RPC over /ws/peer.
	echoResp := sendRPC(connA, "rpc-1", "test_echo", map[string]string{"hello": "p2p"})
	if echoResp.Error != nil || !strings.Contains(string(echoResp.Payload), "p2p") {
		t.Fatalf("unexpected test_echo response: %+v", echoResp)
	}

	// 7. Signed Write RPC over /ws/peer signed by Controller A.
	modePayload, _ := json.Marshal(map[string]string{"mode": config.ModeReadOnly})
	writeEnv := protocol.SignedWriteEnvelope{
		ReqID:     "req-p2p-mode-1",
		MachineID: h.machineID,
		Action:    protocol.ActionSetMachineMode,
		IssuedAt:  time.Now().Unix(),
		Nonce:     "nonce-p2p-1",
		Payload:   modePayload,
	}
	canon, _ := protocol.CanonicalWriteBytes(writeEnv)
	writeEnv.OwnerSig = crypto.SignBytes(ctrlAPriv, canon)
	modeResp := sendRPC(connA, "rpc-2", protocol.ActionSetMachineMode, writeEnv)
	if modeResp.Error != nil {
		t.Fatalf("signed write over /ws/peer failed: %+v", modeResp.Error)
	}
	if h.guard.Mode() != config.ModeReadOnly {
		t.Fatalf("expected machine mode to change to readonly, got %s", h.guard.Mode())
	}

	// 8. HYB1 Raw Image (PNG) & PDF binary transfer over /ws/peer.
	for _, tc := range []struct {
		id       string
		file     string
		wantMIME string
		wantData []byte
	}{
		{"raw-png", "diagram.png", "image/png", pngBytes},
		{"raw-pdf", "spec.pdf", "application/pdf", pdfBytes},
	} {
		rawReq, _ := json.Marshal(protocol.FileReadRawRequest{
			ProjectPath: h.projectDir,
			Path:        tc.file,
		})
		frameBytes, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      tc.id,
			Action:  protocol.ActionFileReadRaw,
			Payload: rawReq,
		})
		if err := connA.Write(ctx, websocket.MessageText, frameBytes); err != nil {
			t.Fatalf("write %s: %v", tc.id, err)
		}
		msgType, rawBin, err := connA.Read(ctx)
		if err != nil {
			t.Fatalf("read %s: %v", tc.id, err)
		}
		if msgType != websocket.MessageBinary {
			t.Fatalf("%s: expected binary HYB1 frame, got text: %s", tc.id, string(rawBin))
		}
		hdr, data, err := protocol.DecodeRawFileFrame(rawBin)
		if err != nil {
			t.Fatalf("%s: DecodeRawFileFrame: %v", tc.id, err)
		}
		if hdr.ID != tc.id || hdr.MIMEType != tc.wantMIME || !bytes.Equal(data, tc.wantData) {
			t.Fatalf("%s: HYB1 mismatch hdr=%+v len=%d wantLen=%d", tc.id, hdr, len(data), len(tc.wantData))
		}
	}

	// 9. HYM1 Streaming Video Range transfer over /ws/peer.
	streamReq, _ := json.Marshal(protocol.FileStreamRangeRequest{
		ProjectPath: h.projectDir,
		Path:        "demo.mp4",
		HasRange:    true,
		RangeStart:  0,
		RangeEnd:    int64(len(mp4Bytes) - 1),
		InitCredits: 4,
	})
	streamFrame, _ := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeRPCRequest,
		ID:      "vid-1",
		Action:  protocol.ActionFileStreamRange,
		Payload: streamReq,
	})
	if err := connB.Write(ctx, websocket.MessageText, streamFrame); err != nil {
		t.Fatalf("write file_stream_range: %v", err)
	}
	var assembled bytes.Buffer
	for {
		msgType, rawBin, err := connB.Read(ctx)
		if err != nil {
			t.Fatalf("read HYM1 chunk: %v", err)
		}
		if msgType != websocket.MessageBinary {
			t.Fatalf("expected binary HYM1 frame, got text: %s", string(rawBin))
		}
		hdr, chunk, err := protocol.DecodeMediaStreamFrame(rawBin)
		if err != nil {
			t.Fatalf("DecodeMediaStreamFrame: %v", err)
		}
		assembled.Write(chunk)
		if hdr.Final {
			break
		}
	}
	if !bytes.Equal(assembled.Bytes(), mp4Bytes) {
		t.Fatalf("HYM1 assembled video mismatch: got %d bytes, want %d", assembled.Len(), len(mp4Bytes))
	}

	// 10. Dual-controller concurrent event fan-out via tc.EmitEvent.
	if err := h.tc.EmitEvent(ctx, "session.live_update", map[string]string{"delta": "hello-both"}); err != nil {
		t.Fatalf("EmitEvent: %v", err)
	}
	for name, c := range map[string]*websocket.Conn{"ctrl-a": connA, "ctrl-b": connB} {
		_, evBytes, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("%s read fan-out event: %v", name, err)
		}
		var evFrame protocol.WireFrame
		if err := json.Unmarshal(evBytes, &evFrame); err != nil || evFrame.Type != protocol.FrameTypeEvent || !strings.Contains(string(evFrame.Payload), "hello-both") {
			t.Fatalf("%s unexpected event frame: %s", name, string(evBytes))
		}
	}

	// 11. Revoke Controller A via UDS DELETE /admin/controllers/ctrl-a:
	//     - Controller A's active WS is IMMEDIATELY disconnected
	//     - Controller A cannot reconnect
	//     - Controller B stays connected and functional!
	delReq, _ := http.NewRequest(http.MethodDelete, "http://unix/admin/controllers/ctrl-a", nil)
	delResp, err := h.udsClient.Do(delReq)
	if err != nil {
		t.Fatalf("DELETE /admin/controllers/ctrl-a: %v", err)
	}
	var delOut struct {
		Revoked      bool `json:"revoked"`
		Disconnected int  `json:"disconnected"`
	}
	_ = json.NewDecoder(delResp.Body).Decode(&delOut)
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK || !delOut.Revoked || delOut.Disconnected != 1 {
		t.Fatalf("unexpected revoke response: status=%d out=%+v", delResp.StatusCode, delOut)
	}

	// Verify connA reads close error immediately.
	readCtx, readCancel := context.WithTimeout(ctx, 3*time.Second)
	_, _, readErr := connA.Read(readCtx)
	readCancel()
	if readErr == nil {
		t.Fatalf("expected revoked ctrl-a WS connection to be closed immediately")
	}

	// Verify ctrl-a cannot reconnect.
	if _, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-a", ctrlAPriv); err == nil {
		t.Fatalf("expected revoked ctrl-a reconnect to be rejected")
	}

	// Verify ctrl-b still handles RPC cleanly.
	echoB := sendRPC(connB, "rpc-b-after", "test_echo", map[string]string{"still": "alive"})
	if echoB.Error != nil || !strings.Contains(string(echoB.Payload), "alive") {
		t.Fatalf("expected ctrl-b to stay healthy after ctrl-a revoked, got %+v", echoB)
	}
}
