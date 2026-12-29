//go:build unix

package rpcwiring

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/hubdial"
	agentstore "github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	hubstore "github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestTailscaleUDSFullEnrollTunnelSignedRPCAndZeroZombies(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "htuds-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })

	// 1. Create private 0700 Tailscale socket directory + Unix socket.
	tsDir := filepath.Join(base, "ts")
	if err := os.Mkdir(tsDir, 0o700); err != nil {
		t.Fatalf("Mkdir tsDir: %v", err)
	}
	tsSock := filepath.Join(tsDir, "tailscaled.sock")
	tsLn, err := net.Listen("unix", tsSock)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer tsLn.Close()

	// 2. Spin up a real TLS 1.3 Hub (store + auth + relay) with MagicDNS SAN.
	const magicHost = "hydra-hub.tail1234.ts.net"
	hubDB, err := hubstore.Open(filepath.Join(base, "hub.db"))
	if err != nil {
		t.Fatalf("hubstore.Open: %v", err)
	}
	defer hubDB.Close()

	pwHash, _ := crypto.HashPassword("owner-pass-123")
	totpSecret, _ := crypto.GenerateTOTPSecret()
	vaultSalt := []byte("0123456789abcdef")
	ownerPub, ownerPriv, err := crypto.DeriveOwnerKeyFromPassphrase("vault-pass-123", vaultSalt)
	if err != nil {
		t.Fatalf("DeriveOwnerKeyFromPassphrase: %v", err)
	}
	if err := hubDB.InitOwner(hubstore.OwnerAuth{
		PasswordHash:   pwHash,
		TOTPSecret:     totpSecret,
		VaultSalt:      vaultSalt,
		OwnerPubKey:    crypto.EncodePublicKey(ownerPub),
		RecoveryHashes: []string{},
		JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
	}); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}
	pairToken := "actrl_pair_uds_e2e_token"
	if err := hubDB.CreatePairingToken(crypto.HashToken(pairToken), time.Now().Add(10*time.Minute).Unix()); err != nil {
		t.Fatalf("CreatePairingToken: %v", err)
	}

	authSvc := auth.NewService(hubDB, true, nil)
	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: magicHost},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{magicHost},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	cert, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(cert)

	hubSrv := httptest.NewUnstartedServer(mux)
	hubSrv.TLS = &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key, Leaf: cert}},
		MinVersion:   tls.VersionTLS12,
	}
	hubSrv.StartTLS()
	defer hubSrv.Close()

	_, hubPort, _ := net.SplitHostPort(hubSrv.Listener.Addr().String())
	hubURL := fmt.Sprintf("https://%s:%s", magicHost, hubPort)
	rt := relay.NewRouter(hubDB, authSvc, nil, hubURL)
	rt.RegisterRoutes(mux)

	// 3. Write fake `tailscale nc` stub that bridges stdin/stdout to hubSrv and logs PID + argv.
	argvLog := filepath.Join(base, "nc-argv.log")
	pidLog := filepath.Join(base, "nc-pid.log")
	stubBin := filepath.Join(base, "fake-tailscale.py")
	tcpHost, tcpPort, _ := net.SplitHostPort(hubSrv.Listener.Addr().String())
	pyStub := `#!/usr/bin/env python3
import os, select, socket, sys

with open(` + strconv.Quote(argvLog) + `, "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")
with open(` + strconv.Quote(pidLog) + `, "a") as f:
    f.write(str(os.getpid()) + "\n")

sock = socket.create_connection((` + strconv.Quote(tcpHost) + `, ` + tcpPort + `))
sock.setblocking(False)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
os.set_blocking(stdin_fd, False)

try:
    while True:
        r, _, _ = select.select([stdin_fd, sock], [], [], 0.5)
        if stdin_fd in r:
            data = os.read(stdin_fd, 65536)
            if not data:
                break
            sock.sendall(data)
        if sock in r:
            data = sock.recv(65536)
            if not data:
                break
            view = memoryview(data)
            written = 0
            while written < len(view):
                n = os.write(stdout_fd, view[written:])
                written += n
finally:
    sock.close()
`
	if err := os.WriteFile(stubBin, []byte(pyStub), 0o700); err != nil {
		t.Fatalf("WriteFile stub: %v", err)
	}

	// 4. Enroll via config.Enroll using tailscale_uds transport (with test CA pool).
	agentDir := filepath.Join(base, "agent")
	wsRoot := filepath.Join(base, "workspace")
	if err := os.MkdirAll(wsRoot, 0o700); err != nil {
		t.Fatalf("MkdirAll workspace: %v", err)
	}
	transportCfg := hubdial.TransportConfig{
		Mode:            hubdial.ModeTailscaleUDS,
		TailscaleSocket: tsSock,
		TailscaleBin:    stubBin,
	}
	enrollClient, err := hubdial.NewHTTPClient(hubURL, transportCfg, hubdial.Options{
		DialTimeout:   5 * time.Second,
		ClientTimeout: 10 * time.Second,
		TLSConfig:     &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
	})
	if err != nil {
		t.Fatalf("NewHTTPClient enroll: %v", err)
	}

	cfg, err := config.Enroll(context.Background(), config.EnrollOptions{
		HubURL:                   hubURL,
		Token:                    pairToken,
		ExpectedOwnerFingerprint: crypto.PublicKeyFingerprint(ownerPub),
		MachineName:              "shared-linux-worker",
		AllowedRoots:             []string{wsRoot},
		ConfigDir:                agentDir,
		HubTransport:             transportCfg,
		HTTPClient:               enrollClient,
	})
	if err != nil {
		t.Fatalf("config.Enroll over tailscale_uds: %v", err)
	}
	enrollClient.CloseIdleConnections()

	// Verify config.yaml round-trips hub_transport cleanly.
	reloaded, err := config.Load(filepath.Join(agentDir, "config.yaml"))
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	if reloaded.HubTransport.Mode != hubdial.ModeTailscaleUDS || reloaded.HubTransport.TailscaleSocket != tsSock {
		t.Fatalf("persisted hub_transport mismatch: %+v", reloaded.HubTransport)
	}

	// 5. Run real TunnelClient over tailscale_uds WSS and verify bidirectional signed RPC + network_config isolation.
	_, mPriv, err := config.LoadMachineKey(filepath.Join(agentDir, "machine.key"))
	if err != nil {
		t.Fatalf("LoadMachineKey: %v", err)
	}
	g, err := guard.New(reloaded, filepath.Join(agentDir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	st, err := agentstore.Open(filepath.Join(agentDir, "state.db"))
	if err != nil {
		t.Fatalf("agentstore.Open: %v", err)
	}
	defer st.Close()

	netMgr := sysconfig.NewMachineNetworkManager(reloaded.HubURL, updater.NetworkConfig{Mode: updater.NetworkModeDirect}, "default", func(nextNet updater.NetworkConfig) error {
		cur, loadErr := config.Load(filepath.Join(agentDir, "config.yaml"))
		if loadErr != nil {
			return loadErr
		}
		cur.Network = nextNet
		return config.Save(filepath.Join(agentDir, "config.yaml"), cur)
	}, nil)

	tc := newTestTunnelClient(reloaded, mPriv, g, st, nil, files.NewService(g, reloaded.SecretDenyGlobs), nil)
	tc.SetNetworkConfigHandlers(netMgr.View, netMgr.Update)
	tc.SetHubTLSConfig( &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12})

	runCtx, runCancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- tc.Run(runCtx)
	}()

	// Wait until Hub registers the machine online over tailscale_uds WSS.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		meta := rt.ListMachineRuntimeMeta()
		if m, ok := meta[cfg.MachineID]; ok && m.Online {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if meta := rt.ListMachineRuntimeMeta(); !meta[cfg.MachineID].Online {
		runCancel()
		t.Fatalf("machine %s did not connect to Hub over tailscale_uds WSS", cfg.MachineID)
	}

	// Execute a signed write RPC (set_machine_mode -> readonly) over the tailscale_uds WSS tunnel.
	nonceSeq := 0
	signWrite := func(action string, payload any) json.RawMessage {
		nonceSeq++
		rawPayload, _ := json.Marshal(payload)
		env := protocol.SignedWriteEnvelope{
			ReqID:     fmt.Sprintf("req-%d-%s", nonceSeq, action),
			MachineID: cfg.MachineID,
			Action:    action,
			IssuedAt:  time.Now().Unix(),
			Nonce:     fmt.Sprintf("nonce-%d-%s", nonceSeq, action),
			Payload:   rawPayload,
		}
		canon, canonErr := protocol.CanonicalWriteBytes(env)
		if canonErr != nil {
			t.Fatalf("CanonicalWriteBytes: %v", canonErr)
		}
		env.OwnerSig = crypto.SignBytes(ownerPriv, canon)
		b, _ := json.Marshal(env)
		return b
	}

	resp, err := rt.CallMachineRPC(context.Background(), cfg.MachineID, protocol.ActionSetMachineMode, signWrite(protocol.ActionSetMachineMode, map[string]string{
		"mode": config.ModeReadOnly,
	}))
	if err != nil || resp.Error != nil {
		runCancel()
		t.Fatalf("signed set_machine_mode RPC over tailscale_uds failed: err=%v rpcErr=%+v", err, resp.Error)
	}
	if g.Mode() != config.ModeReadOnly {
		runCancel()
		t.Fatalf("expected machine mode readonly after signed RPC, got %q", g.Mode())
	}

	// Verify remote get_machine_network_config / set_machine_network_config NEVER exposes or alters hub_transport.
	getNetResp, err := rt.CallMachineRPC(context.Background(), cfg.MachineID, protocol.ActionGetMachineNetworkConfig, json.RawMessage(`{}`))
	if err != nil || getNetResp.Error != nil {
		runCancel()
		t.Fatalf("get_machine_network_config failed: err=%v rpcErr=%+v", err, getNetResp.Error)
	}
	if strings.Contains(string(getNetResp.Payload), "tailscale_uds") || strings.Contains(string(getNetResp.Payload), tsSock) {
		runCancel()
		t.Fatalf("get_machine_network_config leaked hub_transport: %s", string(getNetResp.Payload))
	}

	// Restore control mode and update updater network config; verify hub_transport in config.yaml is completely untouched.
	_, _ = rt.CallMachineRPC(context.Background(), cfg.MachineID, protocol.ActionSetMachineMode, signWrite(protocol.ActionSetMachineMode, map[string]string{
		"mode": config.ModeControl,
	}))
	setNetResp, err := rt.CallMachineRPC(context.Background(), cfg.MachineID, protocol.ActionSetMachineNetworkConfig, signWrite(protocol.ActionSetMachineNetworkConfig, protocol.SetMachineNetworkConfigPayload{
		Mode:      "mirror",
		MirrorURL: "https://mirror.example.com",
	}))
	if err != nil || setNetResp.Error != nil {
		runCancel()
		t.Fatalf("set_machine_network_config failed: err=%v rpcErr=%+v", err, setNetResp.Error)
	}
	afterNet, err := config.Load(filepath.Join(agentDir, "config.yaml"))
	if err != nil {
		runCancel()
		t.Fatalf("config.Load after network RPC: %v", err)
	}
	if afterNet.HubTransport.Mode != hubdial.ModeTailscaleUDS || afterNet.HubTransport.TailscaleSocket != tsSock {
		runCancel()
		t.Fatalf("remote network RPC mutated hub_transport: %+v", afterNet.HubTransport)
	}

	// 6. Shut down TunnelClient and verify ZERO leftover tailscale nc child processes.
	runCancel()
	<-doneCh
	if hc, _ := tc.HubHTTPClientForTest(); hc != nil {
		hc.CloseIdleConnections()
	}

	pidBytes, err := os.ReadFile(pidLog)
	if err != nil {
		t.Fatalf("ReadFile pidLog: %v", err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(pidBytes)), "\n") {
		pid, convErr := strconv.Atoi(strings.TrimSpace(line))
		if convErr != nil || pid <= 0 {
			continue
		}
		waitDead := time.Now().Add(2 * time.Second)
		for time.Now().Before(waitDead) {
			if err := syscall.Kill(pid, 0); err != nil {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if err := syscall.Kill(pid, 0); err == nil {
			t.Fatalf("leftover tailscale nc child pid %d still running after TunnelClient shutdown", pid)
		}
	}
}
