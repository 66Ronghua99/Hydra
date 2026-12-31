package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestHydraPairAndPeerCLIAgainstRealUDS(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("peer-admin.sock UDS CLI test requires Unix domain socket peer credentials")
	}
	t.Setenv("HYDRA_DIAL_RETRY_MS", "500")

	// Short path under /tmp for macOS 104-byte Unix socket path limit.
	cfgDir, err := os.MkdirTemp("/tmp", "hcli-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(cfgDir) })

	mPub, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:   "m_cli_peer",
		MachineName: "Linux Build Box",
		Mode:        config.ModeControl,
		PeerEnabled: true,
		PeerListen:  "127.0.0.1:0",
	}
	g, err := guard.New(cfg, filepath.Join(cfgDir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, mPriv, g, nil)
	st, err := peer.NewStore(filepath.Join(cfgDir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := peer.NewPairingManager()
	srv, err := peer.NewServer(peer.ServerOptions{
		MachineID:     cfg.MachineID,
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

	adminUDS, err := peer.NewAdminUDSServer(peer.AdminUDSOptions{
		SockPath:  filepath.Join(cfgDir, peer.DefaultAdminSocketName),
		Server:    srv,
		Store:     st,
		Pairing:   pm,
		Guard:     g,
		Transport: tc,
		LocalAddressesFn: func(_ context.Context) peer.LocalNetworkAddresses {
			return peer.LocalNetworkAddresses{
				TailscaleIPs: []string{"100.88.1.9"},
				TailscaleDNS: "linux-box.ts.net",
				LANAddresses: []string{"192.168.50.9"},
			}
		},
	})
	if err != nil {
		t.Fatalf("NewAdminUDSServer: %v", err)
	}
	if err := adminUDS.Start(ctx); err != nil {
		t.Fatalf("adminUDS.Start: %v", err)
	}
	t.Cleanup(func() { _ = adminUDS.Close() })

	// 1. `hydra pair --config-dir <dir> --ttl 3m` prints 6-digit code + addresses.
	var stdout, stderr bytes.Buffer
	if err := runPairCmd([]string{"--config-dir", cfgDir, "--ttl", "3m"}, false, &stdout, &stderr); err != nil {
		t.Fatalf("runPairCmd: %v", err)
	}
	outStr := stdout.String()
	codeRe := regexp.MustCompile(`Pairing Code:\s+([0-9]{6})`)
	if !codeRe.MatchString(outStr) {
		t.Fatalf("expected 6-digit Pairing Code in output, got:\n%s", outStr)
	}
	if !strings.Contains(outStr, "100.88.1.9:") || !strings.Contains(outStr, "linux-box.ts.net:") {
		t.Fatalf("expected Tailscale addresses in hydra pair output, got:\n%s", outStr)
	}
	if strings.Contains(outStr, "192.168.50.9:") {
		t.Fatalf("expected loopback peer_listen to omit unreachable LAN address 192.168.50.9, got:\n%s", outStr)
	}
	if strings.Index(outStr, "100.88.1.9:") > strings.Index(outStr, "linux-box.ts.net:") {
		t.Fatalf("expected Tailscale IPv4 before MagicDNS in hydra pair output, got:\n%s", outStr)
	}

	// 1b. `hydra pair --qr` renders terminal QR block art; `hydra pair --json` emits valid `pairing_uri`.
	stdout.Reset()
	if err := runPairCmd([]string{"--config-dir", cfgDir, "--ttl", "3m", "--qr"}, false, &stdout, &stderr); err != nil {
		t.Fatalf("runPairCmd --qr: %v", err)
	}
	qrOut := stdout.String()
	if !strings.Contains(qrOut, "Scan with Hydra Mobile") || !strings.Contains(qrOut, "█") {
		t.Fatalf("expected terminal QR code output for --qr, got:\n%s", qrOut)
	}

	stdout.Reset()
	if err := runPairCmd([]string{"--config-dir", cfgDir, "--ttl", "3m", "--json"}, false, &stdout, &stderr); err != nil {
		t.Fatalf("runPairCmd --json: %v", err)
	}
	var jsonOut struct {
		Pairing    protocol.PairingCodeState `json:"pairing"`
		Status     protocol.PeerStatusResponse `json:"status"`
		PairingURI string                    `json:"pairing_uri"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &jsonOut); err != nil {
		t.Fatalf("decode hydra pair --json: %v\nraw: %s", err, stdout.String())
	}
	parsedURI, err := protocol.ParsePeerPairingURI(jsonOut.PairingURI)
	if err != nil {
		t.Fatalf("ParsePeerPairingURI(%q): %v", jsonOut.PairingURI, err)
	}
	if parsedURI.Code != jsonOut.Pairing.Code || parsedURI.MachineID != cfg.MachineID || parsedURI.MachinePubKey != crypto.EncodePublicKey(mPub) {
		t.Fatalf("parsed pairing_uri mismatch: %+v", parsedURI)
	}

	// 2. `hydra pair --config-dir <dir> --wait` blocks until remote POST /peer/pair completes, then prints device name.
	ctrlPub, _, _ := crypto.GenerateEd25519Keypair()
	tlsHTTP := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: discovery.ClientTLSConfigForPubKey(mPub),
		},
	}

	waitDone := make(chan error, 1)
	var waitOut, waitErr bytes.Buffer
	go func() {
		waitDone <- runPairCmd([]string{"--config-dir", cfgDir, "--ttl", "1m", "--wait"}, false, &waitOut, &waitErr)
	}()

	// Wait for pairing code to become active, then pair over TLS!
	var activeCode string
	deadline := time.Now().Add(3 * time.Second)
	for {
		cur := pm.State()
		if cur.Active && cur.Code != "" && cur.RemainingSeconds <= 60 {
			activeCode = cur.Code
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for hydra pair --wait to generate code")
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Brief pause so /admin/pairing-wait subscription is registered before pairing completes.
	time.Sleep(50 * time.Millisecond)
	pairReq, _ := json.Marshal(protocol.PeerPairRequest{
		Code:             activeCode,
		ControllerID:     "ctrl-desk",
		ControllerName:   "Studio Mac",
		ControllerPubKey: crypto.EncodePublicKey(ctrlPub),
	})
	resp, err := tlsHTTP.Post("https://"+srv.Addr()+"/peer/pair", "application/json", bytes.NewReader(pairReq))
	if err != nil {
		t.Fatalf("POST /peer/pair: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /peer/pair, got %d", resp.StatusCode)
	}

	select {
	case err := <-waitDone:
		if err != nil {
			t.Fatalf("hydra pair --wait failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("hydra pair --wait did not exit after pairing completed")
	}
	if !strings.Contains(waitOut.String(), "Paired with Studio Mac (ctrl-desk)") {
		t.Fatalf("expected paired device echo in output, got:\n%s", waitOut.String())
	}

	// 3. `hydra peer status` shows machine info + ctrl-desk.
	stdout.Reset()
	if err := runPeerCmd([]string{"status", "--config-dir", cfgDir}, false, &stdout, &stderr); err != nil {
		t.Fatalf("hydra peer status: %v", err)
	}
	if !strings.Contains(stdout.String(), "Linux Build Box") || !strings.Contains(stdout.String(), "ctrl-desk") || !strings.Contains(stdout.String(), "Studio Mac") {
		t.Fatalf("unexpected hydra peer status output:\n%s", stdout.String())
	}

	// 4. `hydra peer discoverable off` flips /peer/info to 404; `on` restores 200.
	stdout.Reset()
	if err := runPeerCmd([]string{"discoverable", "off", "--config-dir", cfgDir}, false, &stdout, &stderr); err != nil {
		t.Fatalf("hydra peer discoverable off: %v", err)
	}
	infoResp, err := tlsHTTP.Get("https://" + srv.Addr() + "/peer/info")
	if err != nil {
		t.Fatalf("GET /peer/info after off: %v", err)
	}
	_ = infoResp.Body.Close()
	if infoResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when discoverable=off, got %d", infoResp.StatusCode)
	}
	stdout.Reset()
	if err := runPeerCmd([]string{"discoverable", "on", "--config-dir", cfgDir}, false, &stdout, &stderr); err != nil {
		t.Fatalf("hydra peer discoverable on: %v", err)
	}
	infoResp2, err := tlsHTTP.Get("https://" + srv.Addr() + "/peer/info")
	if err != nil {
		t.Fatalf("GET /peer/info after on: %v", err)
	}
	_ = infoResp2.Body.Close()
	if infoResp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when discoverable=on, got %d", infoResp2.StatusCode)
	}

	// 5. `hydra peer revoke ctrl-desk` removes controller from store.
	stdout.Reset()
	if err := runPeerCmd([]string{"revoke", "ctrl-desk", "--config-dir", cfgDir}, false, &stdout, &stderr); err != nil {
		t.Fatalf("hydra peer revoke: %v", err)
	}
	if !strings.Contains(stdout.String(), "Revoked controller ctrl-desk") {
		t.Fatalf("unexpected revoke output:\n%s", stdout.String())
	}
	if _, _, ok := st.GetController("ctrl-desk"); ok {
		t.Fatalf("expected ctrl-desk to be removed from peer store")
	}

	// 6. Verify --ttl > 10m (e.g. 20m) aligns with server maxPairingWaitSec and CLI timeout without premature error.
	waitLongDone := make(chan error, 1)
	var longOut, longErr bytes.Buffer
	go func() {
		waitLongDone <- runPairCmd([]string{"--config-dir", cfgDir, "--ttl", "20m", "--wait"}, false, &longOut, &longErr)
	}()
	var longCode string
	longDeadline := time.Now().Add(3 * time.Second)
	for {
		cur := pm.State()
		if cur.Active && cur.RemainingSeconds > 600 {
			longCode = cur.Code
			break
		}
		if time.Now().After(longDeadline) {
			t.Fatalf("timed out waiting for 20m pairing code")
		}
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	longPairReq, _ := json.Marshal(protocol.PeerPairRequest{
		Code:             longCode,
		ControllerID:     "ctrl-long-ttl",
		ControllerName:   "Long TTL Mac",
		ControllerPubKey: crypto.EncodePublicKey(ctrlPub),
	})
	respLong, err := tlsHTTP.Post("https://"+srv.Addr()+"/peer/pair", "application/json", bytes.NewReader(longPairReq))
	if err != nil {
		t.Fatalf("POST /peer/pair (20m): %v", err)
	}
	_ = respLong.Body.Close()
	select {
	case err := <-waitLongDone:
		if err != nil {
			t.Fatalf("hydra pair --ttl 20m --wait failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("hydra pair --ttl 20m --wait did not exit")
	}
	if !strings.Contains(longOut.String(), "Paired with Long TTL Mac (ctrl-long-ttl)") {
		t.Fatalf("unexpected 20m wait output:\n%s", longOut.String())
	}
}

func TestBuildCLIPairingURITailscalePriorityAndLoopbackGuard(t *testing.T) {
	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	state := protocol.PairingCodeState{Active: true, Code: "482917", RemainingSeconds: 300}

	// 1. Non-loopback listener: Tailscale IPv4 first, MagicDNS second, Tailscale IPv6 third, LAN fourth.
	uriNonLB := buildCLIPairingURI(state, protocol.PeerStatusResponse{
		MachineID:     "m_lan_ts",
		MachineName:   "pro6000",
		MachinePubKey: crypto.EncodePublicKey(pub),
		PeerListen:    "0.0.0.0:7331",
		TailscaleDNS:  "user-sys-521ge-tnrt.tail7733c9.ts.net",
		TailscaleIPs:  []string{"fd7a:115c:a1e0::1", "100.117.73.118"},
		LANAddresses:  []string{"192.168.1.50"},
	})
	parsedNonLB, err := protocol.ParsePeerPairingURI(uriNonLB)
	if err != nil {
		t.Fatalf("ParsePeerPairingURI(non-loopback): %v", err)
	}
	wantNonLB := []string{
		"100.117.73.118:7331",
		"user-sys-521ge-tnrt.tail7733c9.ts.net:7331",
		"[fd7a:115c:a1e0::1]:7331",
		"192.168.1.50:7331",
	}
	if len(parsedNonLB.Addresses) != len(wantNonLB) {
		t.Fatalf("non-loopback QR addresses = %v, want %v", parsedNonLB.Addresses, wantNonLB)
	}
	for i := range wantNonLB {
		if parsedNonLB.Addresses[i] != wantNonLB[i] {
			t.Fatalf("non-loopback QR addresses[%d] = %q, want %q", i, parsedNonLB.Addresses[i], wantNonLB[i])
		}
	}

	// 2. Loopback listener (rootless tailscale serve --tcp=7331): ONLY Tailscale endpoints, zero LAN leakage.
	for _, listen := range []string{"127.0.0.1:7331", "[::1]:7331", "localhost:7331"} {
		uriLB := buildCLIPairingURI(state, protocol.PeerStatusResponse{
			MachineID:     "m_rootless",
			MachineName:   "pro6000-frp",
			MachinePubKey: crypto.EncodePublicKey(pub),
			PeerListen:    listen,
			TailscaleDNS:  "user-sys-521ge-tnrt.tail7733c9.ts.net",
			TailscaleIPs:  []string{"fd7a:115c:a1e0::1", "100.117.73.118"},
			LANAddresses:  []string{"172.17.0.1", "172.18.0.1", "192.168.1.50"},
		})
		parsedLB, err := protocol.ParsePeerPairingURI(uriLB)
		if err != nil {
			t.Fatalf("ParsePeerPairingURI(%s): %v", listen, err)
		}
		wantLB := []string{
			"100.117.73.118:7331",
			"user-sys-521ge-tnrt.tail7733c9.ts.net:7331",
			"[fd7a:115c:a1e0::1]:7331",
		}
		if len(parsedLB.Addresses) != len(wantLB) {
			t.Fatalf("loopback(%s) QR addresses = %v, want %v", listen, parsedLB.Addresses, wantLB)
		}
		for i := range wantLB {
			if parsedLB.Addresses[i] != wantLB[i] {
				t.Fatalf("loopback(%s) QR addresses[%d] = %q, want %q", listen, i, parsedLB.Addresses[i], wantLB[i])
			}
		}
	}
}
