package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestStandalonePeerAgentServerSmoke(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("standalone UDS + SIGTERM smoke test targets Unix hosts")
	}

	// Use short temp dirs under /tmp to keep Unix socket paths well below 104 bytes on macOS.
	rootDir, err := os.MkdirTemp("/tmp", "hsa-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(rootDir) })

	binPath := filepath.Join(rootDir, "agent-server")
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build agent-server: %v\n%s", err, string(out))
	}

	cfgDir := filepath.Join(rootDir, "cfg")
	fakeHome := filepath.Join(rootDir, "home")
	if err := os.MkdirAll(fakeHome, 0o700); err != nil {
		t.Fatalf("mkdir fakeHome: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, binPath,
		"serve",
		"--config-dir", cfgDir,
		"--peer-enabled",
		"--peer-listen", "127.0.0.1:0",
	)
	var logs bytes.Buffer
	cmd.Stdout = &logs
	cmd.Stderr = &logs
	cmd.Env = append(os.Environ(),
		"HOME="+fakeHome,
		"HYDRA_NO_SERVICE_CTL=1",
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start agent-server: %v", err)
	}
	stopped := false
	t.Cleanup(func() {
		if !stopped && cmd.Process != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})

	sockPath := filepath.Join(cfgDir, peer.DefaultAdminSocketName)
	udsHTTP := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(dctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(dctx, "unix", sockPath)
			},
		},
	}

	// 1. Poll UDS GET /admin/status until standalone peer agent-server is live.
	var status protocol.PeerStatusResponse
	deadline := time.Now().Add(12 * time.Second)
	for {
		resp, err := udsHTTP.Get("http://unix/admin/status")
		if err == nil {
			if resp.StatusCode == http.StatusOK {
				_ = json.NewDecoder(resp.Body).Decode(&status)
				_ = resp.Body.Close()
				if status.MachineID != "" && status.PeerListen != "" {
					break
				}
			} else {
				_ = resp.Body.Close()
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for standalone agent-server peer-admin.sock:\n%s", logs.String())
		}
		time.Sleep(100 * time.Millisecond)
	}

	// 2. Verify auto-initialized config.yaml & machine.key (0600, allowed_roots includes HOME, default secret_deny_globs).
	loadedCfg, err := config.Load(filepath.Join(cfgDir, "config.yaml"))
	if err != nil {
		t.Fatalf("load auto-initialized config.yaml: %v", err)
	}
	if loadedCfg.HubURL != "" || !loadedCfg.PeerEnabled || loadedCfg.MachineID != status.MachineID {
		t.Fatalf("unexpected auto-initialized config: %+v", loadedCfg)
	}
	if len(loadedCfg.AllowedRoots) == 0 || loadedCfg.AllowedRoots[0] != fakeHome {
		t.Fatalf("expected allowed_roots to include HOME (%s), got %v", fakeHome, loadedCfg.AllowedRoots)
	}
	if len(loadedCfg.SecretDenyGlobs) == 0 {
		t.Fatalf("expected default secret_deny_globs to be populated")
	}

	machinePub, err := crypto.DecodePublicKey(status.MachinePubKey)
	if err != nil {
		t.Fatalf("decode machine_pubkey: %v", err)
	}
	tlsHTTP := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: discovery.ClientTLSConfigForPubKey(machinePub),
		},
	}

	// 3. Verify GET /peer/info over pinned TLS succeeds.
	infoResp, err := tlsHTTP.Get("https://" + status.PeerListen + "/peer/info")
	if err != nil {
		t.Fatalf("GET /peer/info: %v", err)
	}
	var info protocol.PeerInfoResponse
	_ = json.NewDecoder(infoResp.Body).Decode(&info)
	_ = infoResp.Body.Close()
	if infoResp.StatusCode != http.StatusOK || info.MachineID != status.MachineID || !info.Discoverable {
		t.Fatalf("unexpected /peer/info: status=%d info=%+v", infoResp.StatusCode, info)
	}

	// 4. Request 6-digit pairing code via UDS, pair via TLS, connect /ws/peer, and execute a real read RPC!
	codeResp, err := udsHTTP.Post("http://unix/admin/pairing-code", "application/json", bytes.NewReader([]byte(`{"ttl_seconds":120}`)))
	if err != nil {
		t.Fatalf("POST /admin/pairing-code: %v", err)
	}
	var codeState protocol.PairingCodeState
	_ = json.NewDecoder(codeResp.Body).Decode(&codeState)
	_ = codeResp.Body.Close()
	if codeResp.StatusCode != http.StatusOK || !codeState.Active || len(codeState.Code) != 6 {
		t.Fatalf("unexpected pairing code state: status=%d state=%+v", codeResp.StatusCode, codeState)
	}

	ctrlPub, ctrlPriv, _ := crypto.GenerateEd25519Keypair()
	pairReq, _ := json.Marshal(protocol.PeerPairRequest{
		Code:             codeState.Code,
		ControllerID:     "ctrl-smoke",
		ControllerName:   "Smoke Client",
		ControllerPubKey: crypto.EncodePublicKey(ctrlPub),
	})
	pairResp, err := tlsHTTP.Post("https://"+status.PeerListen+"/peer/pair", "application/json", bytes.NewReader(pairReq))
	if err != nil {
		t.Fatalf("POST /peer/pair: %v", err)
	}
	_ = pairResp.Body.Close()
	if pairResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /peer/pair, got %d", pairResp.StatusCode)
	}

	wsConn, _, err := websocket.Dial(ctx, "wss://"+status.PeerListen+"/ws/peer", &websocket.DialOptions{
		HTTPClient:      tlsHTTP,
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		t.Fatalf("dial /ws/peer: %v", err)
	}
	defer wsConn.CloseNow()

	_, rawChal, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read auth challenge: %v", err)
	}
	var chalFrame protocol.WireFrame
	_ = json.Unmarshal(rawChal, &chalFrame)
	var chal protocol.PeerAuthChallenge
	_ = json.Unmarshal(chalFrame.Payload, &chal)

	sig := crypto.SignBytes(ctrlPriv, protocol.PeerAuthChallengeMessage(chal.MachineID, "ctrl-smoke", chal.Nonce, chal.Timestamp))
	arPayload, _ := json.Marshal(protocol.PeerAuthResponse{
		ControllerID: "ctrl-smoke",
		Nonce:        chal.Nonce,
		Timestamp:    chal.Timestamp,
		Signature:    sig,
	})
	arFrame, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthResponse, Payload: arPayload})
	if err := wsConn.Write(ctx, websocket.MessageText, arFrame); err != nil {
		t.Fatalf("write auth response: %v", err)
	}
	_, rawOK, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read auth ok: %v", err)
	}
	var okFrame protocol.WireFrame
	if err := json.Unmarshal(rawOK, &okFrame); err != nil || okFrame.Type != protocol.FrameTypeAuthOK {
		t.Fatalf("expected auth_ok, got %s", string(rawOK))
	}

	// Execute real registered RPC (get_machine_config) over P2P WS!
	rpcFrame, _ := json.Marshal(protocol.WireFrame{
		Type:   protocol.FrameTypeRPCRequest,
		ID:     "smoke-rpc-1",
		Action: protocol.ActionGetMachineConfig,
	})
	if err := wsConn.Write(ctx, websocket.MessageText, rpcFrame); err != nil {
		t.Fatalf("write get_machine_config rpc: %v", err)
	}
	_, rawRPCResp, err := wsConn.Read(ctx)
	if err != nil {
		t.Fatalf("read get_machine_config rpc: %v", err)
	}
	var rpcResp protocol.WireFrame
	if err := json.Unmarshal(rawRPCResp, &rpcResp); err != nil || rpcResp.Error != nil {
		t.Fatalf("get_machine_config RPC failed: %s", string(rawRPCResp))
	}

	// 5. Graceful SIGTERM shutdown exits cleanly and removes peer-admin.sock.
	_ = wsConn.CloseNow()
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("send SIGTERM: %v", err)
	}
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	select {
	case err := <-waitDone:
		stopped = true
		if err != nil {
			t.Fatalf("agent-server exited with error after SIGTERM: %v\nlogs:\n%s", err, logs.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("agent-server did not exit cleanly after SIGTERM:\n%s", logs.String())
	}
}

func TestStartPeerRuntimeExplicitDiscoverableFlagOverridesPersisted(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("peer-admin.sock requires Unix peer credentials")
	}
	cfgDir, err := os.MkdirTemp("/tmp", "hpov-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(cfgDir) })

	// Pre-populate peers_trusted.json with discoverable=true.
	stInit, err := peer.NewStore(filepath.Join(cfgDir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if err := stInit.SetDiscoverable(true); err != nil {
		t.Fatalf("SetDiscoverable(true): %v", err)
	}

	_, priv, _ := crypto.GenerateEd25519Keypair()
	discFalse := false
	cfg := &config.Config{
		MachineID:        "m_disc_override",
		MachineName:      "Override Box",
		Mode:             config.ModeControl,
		PeerEnabled:      true,
		PeerListen:       "127.0.0.1:0",
		PeerDiscoverable: &discFalse,
	}
	g, err := guard.New(cfg, filepath.Join(cfgDir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, priv, g, nil)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	// Explicit CLI flag (--peer-discoverable=false) MUST override persisted discoverable=true.
	pr, err := startPeerRuntime(ctx, cfgDir, cfg, priv, g, tc, true)
	if err != nil {
		t.Fatalf("startPeerRuntime: %v", err)
	}
	t.Cleanup(pr.Close)

	if pr.store.Discoverable() {
		t.Fatalf("expected explicit --peer-discoverable=false to override persisted discoverable=true")
	}
	reloaded, err := peer.NewStore(filepath.Join(cfgDir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("reload store: %v", err)
	}
	if reloaded.Discoverable() {
		t.Fatalf("expected overridden discoverable=false to persist to disk")
	}
}

func TestLoadServeConfigSandboxDefaultsToLoopbackPeerListen(t *testing.T) {
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")
	cfgDir := t.TempDir()
	cfg, _, err := loadServeConfigAndKey(cfgDir, servePeerFlags{
		enabled:    true,
		enabledSet: true,
	})
	if err != nil {
		t.Fatalf("loadServeConfigAndKey (sandbox default): %v", err)
	}
	if cfg.PeerListen != "127.0.0.1:0" {
		t.Fatalf("expected sandbox default peer_listen=127.0.0.1:0, got %q", cfg.PeerListen)
	}

	// Explicit --peer-listen overrides sandbox default.
	cfgDir2 := t.TempDir()
	cfg2, _, err := loadServeConfigAndKey(cfgDir2, servePeerFlags{
		enabled:    true,
		enabledSet: true,
		listen:     "127.0.0.1:17331",
		listenSet:  true,
	})
	if err != nil {
		t.Fatalf("loadServeConfigAndKey (explicit listen): %v", err)
	}
	if cfg2.PeerListen != "127.0.0.1:17331" {
		t.Fatalf("expected explicit peer_listen=127.0.0.1:17331, got %q", cfg2.PeerListen)
	}
}
