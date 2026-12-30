package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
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
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

type e2eAgentNode struct {
	dir        string
	projectDir string
	machineID  string
	privKey    []byte
	store      *peer.Store
	pairing    *peer.PairingManager
	guard      *guard.Guard
	tc         *client.TunnelClient
	server     *peer.Server
	adminUDS   *peer.AdminUDSServer
	sockPath   string
}

func startE2EAgentNode(t *testing.T, machineID, name string) *e2eAgentNode {
	t.Helper()
	var dir string
	if runtime.GOOS == "windows" {
		dir = t.TempDir()
	} else {
		var err error
		dir, err = os.MkdirTemp("/tmp", "he2e-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
	}

	projDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}

	_, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:       machineID,
		MachineName:     name,
		Mode:            config.ModeControl,
		AllowedRoots:    []string{projDir},
		SecretDenyGlobs: config.DefaultSecretDenyGlobs(),
		PeerEnabled:     true,
		PeerListen:      "127.0.0.1:0",
	}
	g, err := guard.New(cfg, filepath.Join(dir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	fileSvc := files.NewService(g, cfg.SecretDenyGlobs)
	tc := client.NewTunnelClient(cfg, priv, g, fileSvc)
	tc.RegisterRead(protocol.ActionListSessions, 0, func(_ context.Context, _ json.RawMessage) (any, *protocol.RPCError) {
		return map[string]any{
			"sessions": []protocol.SessionSummary{{
				MachineID:   machineID,
				AgentType:   "codex",
				ProjectName: "demo",
				ProjectPath: projDir,
				SessionID:   "sess-" + machineID,
				Title:       "Session on " + name,
				Status:      "idle",
			}},
		}, nil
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

	st, err := peer.NewStore(filepath.Join(dir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("peer.NewStore: %v", err)
	}
	pm := peer.NewPairingManager()
	srv, err := peer.NewServer(peer.ServerOptions{
		MachineID:     machineID,
		MachineNameFn: tc.MachineName,
		ModeFn:        g.Mode,
		ListenAddr:    "127.0.0.1:0",
		PrivKey:       priv,
		Store:         st,
		Pairing:       pm,
		Guard:         g,
		Transport:     tc,
	})
	if err != nil {
		t.Fatalf("peer.NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	adminOpts := peer.AdminUDSOptions{
		Server:    srv,
		Store:     st,
		Pairing:   pm,
		Guard:     g,
		Transport: tc,
		LocalAddressesFn: func(_ context.Context) peer.LocalNetworkAddresses {
			return peer.LocalNetworkAddresses{LANAddresses: []string{"127.0.0.1"}}
		},
	}
	var sockPath string
	if runtime.GOOS == "windows" {
		sockPath = filepath.Join(dir, peer.DefaultAdminTokenFileName)
		adminOpts.TokenFilePath = sockPath
	} else {
		sockPath = filepath.Join(dir, peer.DefaultAdminSocketName)
		adminOpts.SockPath = sockPath
	}
	adminUDS, err := peer.NewAdminUDSServer(adminOpts)
	if err != nil {
		t.Fatalf("NewAdminUDSServer: %v", err)
	}
	if err := adminUDS.Start(ctx); err != nil {
		t.Fatalf("adminUDS.Start: %v", err)
	}
	t.Cleanup(func() { _ = adminUDS.Close() })

	return &e2eAgentNode{
		dir:        dir,
		projectDir: projDir,
		machineID:  machineID,
		privKey:    priv,
		store:      st,
		pairing:    pm,
		guard:      g,
		tc:         tc,
		server:     srv,
		adminUDS:   adminUDS,
		sockPath:   sockPath,
	}
}

func makeE2ETestPNG() []byte {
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

func makeE2ETestMP4(totalSize int) []byte {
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
		out[i] = byte((i*13 + 7) & 0xff)
	}
	return out
}

func TestDesktopLocalMultiNodeP2PFullStackE2E(t *testing.T) {
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")

	// 1. Start Node A (local machine) and Node B (remote machine) with real media fixtures.
	nodeA := startE2EAgentNode(t, "m_node_a", "Local MacBook")
	nodeB := startE2EAgentNode(t, "m_node_b", "Remote Linux")

	pngData := makeE2ETestPNG()
	mp4Data := makeE2ETestMP4(protocol.MediaStreamChunkSize + 2048)
	if err := os.WriteFile(filepath.Join(nodeB.projectDir, "pic.png"), pngData, 0o644); err != nil {
		t.Fatalf("write png: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nodeB.projectDir, "clip.mp4"), mp4Data, 0o644); err != nil {
		t.Fatalf("write mp4: %v", err)
	}

	// 2. Start real Desktop Local Gateway bound to loopback ephemeral port.
	desktopDir := t.TempDir()
	tokenFile := filepath.Join(desktopDir, "launch.token")

	// Bind ephemeral listener first so PublicURL matches exact server Origin.
	tsSrv := httptest.NewUnstartedServer(nil)
	tsSrv.Start()
	defer tsSrv.Close()
	gatewayURL := tsSrv.URL

	opts, err := parseServeOptions([]string{
		"--desktop-local",
		"--addr", strings.TrimPrefix(gatewayURL, "http://"),
		"--public-url", gatewayURL,
		"--desktop-data-dir", desktopDir,
		"--desktop-token-file", tokenFile,
		"--desktop-local-peer-uds", nodeA.sockPath,
	})
	if err != nil {
		t.Fatalf("parseServeOptions: %v", err)
	}
	st, err := store.Open(opts.DBPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	rt, err := buildServeRuntime(opts, st, func(k string) string {
		if k == "HYDRA_NO_SERVICE_CTL" {
			return "1"
		}
		return ""
	})
	if err != nil {
		t.Fatalf("buildServeRuntime: %v", err)
	}
	tsSrv.Config.Handler = rt.handler

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	rt.Start(ctx)
	defer rt.Close()

	// 3. Authenticate Desktop browser client using one-time launch.token -> session cookie.
	rawTok, err := os.ReadFile(tokenFile)
	if err != nil {
		t.Fatalf("read launch.token: %v", err)
	}
	jar, _ := cookiejar.New(nil)
	httpCli := &http.Client{Jar: jar, Timeout: 10 * time.Second}

	doDesktopJSON := func(method, path string, body any) (*http.Response, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequestWithContext(ctx, method, gatewayURL+path, rdr)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if method != http.MethodGet && method != http.MethodHead {
			req.Header.Set("Origin", gatewayURL)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		resp, err := httpCli.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, raw
	}

	bootResp, bootBody := doDesktopJSON(http.MethodPost, "/api/desktop/bootstrap", map[string]string{
		"token": strings.TrimSpace(string(rawTok)),
	})
	if bootResp.StatusCode != http.StatusOK {
		t.Fatalf("desktop bootstrap failed: %d %s", bootResp.StatusCode, string(bootBody))
	}

	// 4. Verify Node A automatically comes online in GET /api/machines with is_local=true (ZERO pairing code!).
	waitForMachine := func(machineID string, wantOnline bool, wantLocal *bool) {
		t.Helper()
		deadline := time.Now().Add(6 * time.Second)
		for {
			resp, raw := doDesktopJSON(http.MethodGet, "/api/machines", nil)
			if resp.StatusCode == http.StatusOK {
				var out struct {
					Machines []struct {
						ID      string `json:"machine_id"`
						Online  bool   `json:"online"`
						IsLocal bool   `json:"is_local"`
					} `json:"machines"`
				}
				if json.Unmarshal(raw, &out) == nil {
					for _, m := range out.Machines {
						if m.ID == machineID && m.Online == wantOnline {
							if wantLocal == nil || m.IsLocal == *wantLocal {
								return
							}
						}
					}
				}
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for machine %s online=%v", machineID, wantOnline)
			}
			time.Sleep(40 * time.Millisecond)
		}
	}

	trueVal := true
	falseVal := false
	waitForMachine(nodeA.machineID, true, &trueVal)

	// 5. Probe Node B via POST /api/peers/probe and pair via 6-digit code POST /api/peers/pair!
	probeResp, probeRaw := doDesktopJSON(http.MethodPost, "/api/peers/probe", map[string]string{
		"address": nodeB.server.Addr(),
	})
	if probeResp.StatusCode != http.StatusOK || !strings.Contains(string(probeRaw), nodeB.machineID) {
		t.Fatalf("POST /api/peers/probe failed: %d %s", probeResp.StatusCode, string(probeRaw))
	}
	codeB, err := nodeB.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("nodeB Generate code: %v", err)
	}
	pairResp, pairRaw := doDesktopJSON(http.MethodPost, "/api/peers/pair", map[string]any{
		"address": nodeB.server.Addr(),
		"code":    codeB.Code,
	})
	if pairResp.StatusCode != http.StatusOK || !strings.Contains(string(pairRaw), nodeB.machineID) {
		t.Fatalf("POST /api/peers/pair failed: %d %s", pairResp.StatusCode, string(pairRaw))
	}
	waitForMachine(nodeB.machineID, true, &falseVal)

	// 6. Full Dashboard feature matrix on Remote Node B:
	// 6a. Read RPC via POST /api/machines/{B}/rpc
	rpcReadResp, rpcReadRaw := doDesktopJSON(http.MethodPost, "/api/machines/"+nodeB.machineID+"/rpc", map[string]any{
		"action":  protocol.ActionListSessions,
		"payload": map[string]any{},
	})
	if rpcReadResp.StatusCode != http.StatusOK || !strings.Contains(string(rpcReadRaw), "sess-"+nodeB.machineID) {
		t.Fatalf("read RPC to Node B failed: %d %s", rpcReadResp.StatusCode, string(rpcReadRaw))
	}

	// 6b. Silent Desktop Sign + Signed Write RPC (set_machine_mode -> readonly) verified by Node B's ControlGuard!
	signResp, signRaw := doDesktopJSON(http.MethodPost, "/api/desktop/sign", map[string]any{
		"machine_id": nodeB.machineID,
		"action":     protocol.ActionSetMachineMode,
		"payload":    map[string]string{"mode": config.ModeReadOnly},
	})
	if signResp.StatusCode != http.StatusOK {
		t.Fatalf("desktop sign failed: %d %s", signResp.StatusCode, string(signRaw))
	}
	var signOut struct {
		Envelope protocol.SignedWriteEnvelope `json:"envelope"`
	}
	_ = json.Unmarshal(signRaw, &signOut)
	rpcWriteResp, rpcWriteRaw := doDesktopJSON(http.MethodPost, "/api/machines/"+nodeB.machineID+"/rpc", map[string]any{
		"action":  protocol.ActionSetMachineMode,
		"payload": signOut.Envelope,
	})
	if rpcWriteResp.StatusCode != http.StatusOK || nodeB.guard.Mode() != config.ModeReadOnly {
		t.Fatalf("signed write RPC to Node B failed: status=%d body=%s mode=%s", rpcWriteResp.StatusCode, string(rpcWriteRaw), nodeB.guard.Mode())
	}

	// 6c. HYB1 Raw File (PNG) via GET /api/machines/{B}/files/raw
	rawFileURL := "/api/machines/" + nodeB.machineID + "/files/raw?project_path=" + url.QueryEscape(nodeB.projectDir) + "&path=pic.png"
	rawResp, rawImgBytes := doDesktopJSON(http.MethodGet, rawFileURL, nil)
	if rawResp.StatusCode != http.StatusOK || !bytes.Equal(rawImgBytes, pngData) {
		t.Fatalf("HYB1 raw PNG failed: status=%d len=%d want=%d body=%s", rawResp.StatusCode, len(rawImgBytes), len(pngData), string(rawImgBytes))
	}

	// 6d. HYM1 Video Streaming (206 Partial Content) via media-ticket + /files/stream
	tktResp, tktRaw := doDesktopJSON(http.MethodPost, "/api/machines/"+nodeB.machineID+"/files/media-ticket", map[string]string{
		"project_path": nodeB.projectDir,
		"path":         "clip.mp4",
	})
	if tktResp.StatusCode != http.StatusOK {
		t.Fatalf("media-ticket failed: %d %s", tktResp.StatusCode, string(tktRaw))
	}
	var tktOut struct {
		Ticket string `json:"ticket"`
	}
	_ = json.Unmarshal(tktRaw, &tktOut)
	streamReq, _ := http.NewRequestWithContext(ctx, http.MethodGet,
		gatewayURL+"/api/machines/"+nodeB.machineID+"/files/stream?ticket="+url.QueryEscape(tktOut.Ticket), nil)
	streamReq.Header.Set("Range", "bytes=0-4095")
	streamResp, err := httpCli.Do(streamReq)
	if err != nil {
		t.Fatalf("HYM1 /files/stream: %v", err)
	}
	streamBytes, _ := io.ReadAll(streamResp.Body)
	_ = streamResp.Body.Close()
	if streamResp.StatusCode != http.StatusPartialContent || !bytes.Equal(streamBytes, mp4Data[:4096]) {
		t.Fatalf("HYM1 206 Range mismatch: status=%d len=%d", streamResp.StatusCode, len(streamBytes))
	}

	// 6e. Live Event via /ws/client from Node B!
	wsURL := "ws" + strings.TrimPrefix(gatewayURL, "http") + "/ws/client"
	parsedGW, _ := url.Parse(gatewayURL)
	var cookieHeaderParts []string
	for _, ck := range jar.Cookies(parsedGW) {
		cookieHeaderParts = append(cookieHeaderParts, ck.Name+"="+ck.Value)
	}
	wsConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Cookie": []string{strings.Join(cookieHeaderParts, "; ")},
			"Origin": []string{gatewayURL},
		},
	})
	if err != nil {
		t.Fatalf("dial /ws/client: %v", err)
	}
	defer wsConn.CloseNow()

	if err := nodeB.tc.EmitEvent(ctx, "session.live_update", map[string]string{"delta": "p2p-live-ok"}); err != nil {
		t.Fatalf("nodeB EmitEvent: %v", err)
	}
	gotLive := false
	evDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(evDeadline) {
		rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
		_, rawEv, err := wsConn.Read(rctx)
		rcancel()
		if err != nil {
			break
		}
		if strings.Contains(string(rawEv), "p2p-live-ok") && strings.Contains(string(rawEv), nodeB.machineID) {
			gotLive = true
			break
		}
	}
	if !gotLive {
		t.Fatalf("did not receive Node B live event over /ws/client")
	}

	// 6f. GET /api/machines/sessions/stream returns both Node A and Node B sessions!
	ssResp, ssRaw := doDesktopJSON(http.MethodGet, "/api/machines/sessions/stream", nil)
	if ssResp.StatusCode != http.StatusOK || !strings.Contains(string(ssRaw), "sess-"+nodeA.machineID) || !strings.Contains(string(ssRaw), "sess-"+nodeB.machineID) {
		t.Fatalf("sessions/stream missing Node A or Node B: status=%d body=%s", ssResp.StatusCode, string(ssRaw))
	}

	// 7. Restart Node B on the same address -> automatic reconnect!
	nodeBAddr := nodeB.server.Addr()
	_ = nodeB.server.Close()
	waitForMachine(nodeB.machineID, false, nil)

	restartedB, err := peer.NewServer(peer.ServerOptions{
		MachineID:     nodeB.machineID,
		MachineNameFn: nodeB.tc.MachineName,
		ModeFn:        nodeB.guard.Mode,
		ListenAddr:    nodeBAddr,
		PrivKey:       nodeB.privKey,
		Store:         nodeB.store,
		Pairing:       nodeB.pairing,
		Guard:         nodeB.guard,
		Transport:     nodeB.tc,
	})
	if err != nil {
		t.Fatalf("restartedB NewServer: %v", err)
	}
	if err := restartedB.Start(ctx); err != nil {
		t.Fatalf("restartedB Start: %v", err)
	}
	defer restartedB.Close()
	waitForMachine(nodeB.machineID, true, &falseVal)

	// 8. Revoke Desktop Gateway controller on Node B -> immediate disconnect!
	_, _ = nodeB.store.RemoveController(rt.desktopIdentity.ControllerID)
	nodeB.guard.RemoveTrustedController(rt.desktopIdentity.ControllerID)
	nodeB.tc.DisconnectController(rt.desktopIdentity.ControllerID)
	waitForMachine(nodeB.machineID, false, nil)

	// 9. DELETE /api/peers/{B} cleanly unbinds Node B; DELETE /api/peers/{A} rejected!
	delLocalResp, delLocalRaw := doDesktopJSON(http.MethodDelete, "/api/peers/"+nodeA.machineID, nil)
	if delLocalResp.StatusCode != http.StatusBadRequest || !strings.Contains(string(delLocalRaw), "ERR_CANNOT_REMOVE_LOCAL") {
		t.Fatalf("expected ERR_CANNOT_REMOVE_LOCAL for Node A, got %d %s", delLocalResp.StatusCode, string(delLocalRaw))
	}
	delBResp, delBRaw := doDesktopJSON(http.MethodDelete, "/api/peers/"+nodeB.machineID, nil)
	if delBResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /api/peers/{B} failed: %d %s", delBResp.StatusCode, string(delBRaw))
	}
	_, peersAfter := doDesktopJSON(http.MethodGet, "/api/peers", nil)
	if strings.Contains(string(peersAfter), nodeB.machineID) {
		t.Fatalf("expected Node B removed from /api/peers, got %s", string(peersAfter))
	}

	// 10. Local peer status & self-revoke guard on /api/local/*
	stResp, stRaw := doDesktopJSON(http.MethodGet, "/api/local/peer-status", nil)
	if stResp.StatusCode != http.StatusOK || !strings.Contains(string(stRaw), `"available":true`) || !strings.Contains(string(stRaw), nodeA.machineID) {
		t.Fatalf("unexpected /api/local/peer-status: %d %s", stResp.StatusCode, string(stRaw))
	}
	selfRevokeResp, selfRevokeRaw := doDesktopJSON(http.MethodDelete, "/api/local/controllers/"+rt.desktopIdentity.ControllerID, nil)
	if selfRevokeResp.StatusCode != http.StatusBadRequest || !strings.Contains(string(selfRevokeRaw), "ERR_CANNOT_REVOKE_LOCAL") {
		t.Fatalf("expected ERR_CANNOT_REVOKE_LOCAL, got %d %s", selfRevokeResp.StatusCode, string(selfRevokeRaw))
	}
}

func TestRemoteWebHubRejectsDesktopPeerAndLocalRoutesWith404(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "remote-hub.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	opts, err := parseServeOptions([]string{
		"--addr", "127.0.0.1:8080",
		"--public-url", "https://hub.example.com",
		"--secure-cookies=true",
	})
	if err != nil {
		t.Fatalf("parseServeOptions: %v", err)
	}
	handler, desktopID, err := buildServeHandler(opts, st, func(string) string { return "" })
	if err != nil {
		t.Fatalf("buildServeHandler: %v", err)
	}
	if desktopID != nil {
		t.Fatalf("expected nil desktopIdentity in Remote Web mode")
	}

	routes := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/peers/discover"},
		{http.MethodPost, "/api/peers/probe"},
		{http.MethodPost, "/api/peers/pair"},
		{http.MethodGet, "/api/peers"},
		{http.MethodDelete, "/api/peers/m_123"},
		{http.MethodGet, "/api/local/peer-status"},
		{http.MethodPut, "/api/local/discoverable"},
		{http.MethodPost, "/api/local/pairing-code"},
		{http.MethodPost, "/api/local/pairing-code/cancel"},
		{http.MethodDelete, "/api/local/controllers/ctrl_123"},
	}
	for _, r := range routes {
		req := httptest.NewRequest(r.method, "https://hub.example.com"+r.path, nil)
		req.Host = "hub.example.com"
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, req)
		if rr.Code != http.StatusNotFound {
			t.Fatalf("Remote Web %s %s expected 404, got %d (body=%s)", r.method, r.path, rr.Code, rr.Body.String())
		}
	}
}
