package peer

import (
	"context"
	"encoding/json"
	"fmt"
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
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func createStubRootlessTailscale(t *testing.T, tsDir string) (sockPath, binPath string) {
	t.Helper()
	if err := os.MkdirAll(tsDir, 0o700); err != nil {
		t.Fatalf("mkdir tsDir: %v", err)
	}
	if err := os.Chmod(tsDir, 0o700); err != nil {
		t.Fatalf("chmod tsDir: %v", err)
	}
	sockPath = filepath.Join(tsDir, "tailscaled.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen dummy tailscaled.sock: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	binPath = filepath.Join(tsDir, "fake-tailscale")
	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "--socket=%s" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then
  printf '%%s\n' '{"BackendState":"Running","Self":{"HostName":"pro6000","DNSName":"user-sys-521ge-tnrt.tail7733c9.ts.net.","TailscaleIPs":["100.117.73.118","fd7a:115c:a1e0::7311"],"Online":true}}'
  exit 0
fi
echo "unexpected args: $*" >&2
exit 1
`, sockPath)
	if err := os.WriteFile(binPath, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake tailscale: %v", err)
	}
	return sockPath, binPath
}

func TestDiscoverLocalAddressesForwardsRootlessTailscaleSocketAndBin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("rootless Unix socket stub test requires POSIX /bin/sh and Unix sockets")
	}
	rootDir, err := os.MkdirTemp("/tmp", "hts-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(rootDir) })

	sockPath, binPath := createStubRootlessTailscale(t, filepath.Join(rootDir, "ts"))

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Explicit TailscaleSocket + TailscaleBin queries the rootless socket and skips LAN when requested.
	got := DiscoverLocalAddressesWithOptions(ctx, LocalAddressDiscoveryOptions{
		TailscaleBin:    binPath,
		TailscaleSocket: sockPath,
		SkipLAN:         true,
	})
	if got.TailscaleDNS != "user-sys-521ge-tnrt.tail7733c9.ts.net" {
		t.Fatalf("TailscaleDNS = %q, want user-sys-521ge-tnrt.tail7733c9.ts.net", got.TailscaleDNS)
	}
	if len(got.TailscaleIPs) != 2 || got.TailscaleIPs[0] != "100.117.73.118" {
		t.Fatalf("TailscaleIPs = %v, want [100.117.73.118 fd7a:115c:a1e0::7311]", got.TailscaleIPs)
	}
	if len(got.LANAddresses) != 0 {
		t.Fatalf("expected empty LANAddresses when SkipLAN=true, got %v", got.LANAddresses)
	}

	// 2. When TailscaleSocket is omitted and default invocation fails, RootlessTailscaleSocket fallback succeeds.
	gotFallback := DiscoverLocalAddressesWithOptions(ctx, LocalAddressDiscoveryOptions{
		TailscaleBin:            binPath,
		RootlessTailscaleSocket: sockPath,
		SkipLAN:                 true,
	})
	if gotFallback.TailscaleDNS != "user-sys-521ge-tnrt.tail7733c9.ts.net" || len(gotFallback.TailscaleIPs) != 2 {
		t.Fatalf("expected rootless fallback to succeed, got %+v", gotFallback)
	}

	// 3. When default socket hangs past the sub-timeout, rootless fallback still succeeds within localAddrProbeTimeout.
	hungBin := filepath.Join(rootDir, "ts", "fake-tailscale-hung-default")
	hungScript := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "--socket=%s" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then
  printf '%%s\n' '{"BackendState":"Running","Self":{"HostName":"pro6000","DNSName":"user-sys-521ge-tnrt.tail7733c9.ts.net.","TailscaleIPs":["100.117.73.118"],"Online":true}}'
  exit 0
fi
exec sleep 10
`, sockPath)
	if err := os.WriteFile(hungBin, []byte(hungScript), 0o700); err != nil {
		t.Fatalf("write hungBin: %v", err)
	}
	splitCtx, splitCancel := context.WithTimeout(context.Background(), localAddrProbeTimeout)
	defer splitCancel()
	gotSplit := DiscoverLocalAddressesWithOptions(splitCtx, LocalAddressDiscoveryOptions{
		TailscaleBin:            hungBin,
		RootlessTailscaleSocket: sockPath,
		SkipLAN:                 true,
	})
	if gotSplit.TailscaleDNS != "user-sys-521ge-tnrt.tail7733c9.ts.net" || len(gotSplit.TailscaleIPs) != 1 || gotSplit.TailscaleIPs[0] != "100.117.73.118" {
		t.Fatalf("expected rootless fallback to succeed after hung default sub-timeout, got %+v", gotSplit)
	}
}

func TestAdminStatusOmitsUnreachableLANWhenPeerListenIsLoopback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("peer-admin.sock UDS test requires Unix domain socket peer credentials")
	}
	rootDir, err := os.MkdirTemp("/tmp", "hlb-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(rootDir) })

	sockPath, binPath := createStubRootlessTailscale(t, filepath.Join(rootDir, "ts"))

	_, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:   "m_rootless_box",
		MachineName: "pro6000",
		Mode:        config.ModeControl,
		PeerEnabled: true,
		PeerListen:  "127.0.0.1:0",
	}
	g, err := guard.New(cfg, filepath.Join(rootDir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	st, err := NewStore(filepath.Join(rootDir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := NewPairingManager()
	tr := client.NewTunnelClient(cfg, priv, g, nil)
	srv, err := NewServer(ServerOptions{
		MachineID:     cfg.MachineID,
		MachineNameFn: func() string { return cfg.MachineName },
		ModeFn:        g.Mode,
		ListenAddr:    "127.0.0.1:0",
		PrivKey:       priv,
		Store:         st,
		Pairing:       pm,
		Guard:         g,
		Transport:     tr,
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

	adminSock := filepath.Join(rootDir, DefaultAdminSocketName)
	adminSrv, err := NewAdminUDSServer(AdminUDSOptions{
		SockPath:        adminSock,
		Server:          srv,
		Store:           st,
		Pairing:         pm,
		Guard:           g,
		Transport:       tr,
		TailscaleBin:    binPath,
		TailscaleSocket: sockPath,
	})
	if err != nil {
		t.Fatalf("NewAdminUDSServer: %v", err)
	}
	if err := adminSrv.Start(ctx); err != nil {
		t.Fatalf("adminSrv.Start: %v", err)
	}
	t.Cleanup(func() { _ = adminSrv.Close() })

	udsClient := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(dctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(dctx, "unix", adminSock)
			},
		},
	}
	resp, err := udsClient.Get("http://unix/admin/status")
	if err != nil {
		t.Fatalf("GET /admin/status: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /admin/status status = %d", resp.StatusCode)
	}
	var status protocol.PeerStatusResponse
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatalf("decode /admin/status: %v", err)
	}
	if status.TailscaleDNS != "user-sys-521ge-tnrt.tail7733c9.ts.net" {
		t.Fatalf("TailscaleDNS = %q, want user-sys-521ge-tnrt.tail7733c9.ts.net", status.TailscaleDNS)
	}
	if len(status.TailscaleIPs) != 2 || status.TailscaleIPs[0] != "100.117.73.118" {
		t.Fatalf("TailscaleIPs = %v, want [100.117.73.118 fd7a:115c:a1e0::7311]", status.TailscaleIPs)
	}
	if len(status.LANAddresses) != 0 {
		t.Fatalf("expected empty lan_addresses for loopback peer_listen=%q, got %v", status.PeerListen, status.LANAddresses)
	}
	if !strings.HasPrefix(status.PeerListen, "127.0.0.1:") {
		t.Fatalf("expected loopback PeerListen, got %q", status.PeerListen)
	}

	// Verify filterLANAddressesForListener directly for non-loopback vs loopback listeners.
	nonLB := filterLANAddressesForListener("0.0.0.0:7331", "box.ts.net", []string{"100.1.2.3"}, []string{"192.168.1.10"})
	if len(nonLB) != 1 || nonLB[0] != "192.168.1.10" {
		t.Fatalf("non-loopback listener should keep LAN addresses, got %v", nonLB)
	}
	lbWithTS := filterLANAddressesForListener("[::1]:7331", "box.ts.net", []string{"100.1.2.3"}, []string{"192.168.1.10", "127.0.0.1"})
	if len(lbWithTS) != 0 {
		t.Fatalf("loopback listener with Tailscale must omit all LAN addresses, got %v", lbWithTS)
	}
	lbNoTS := filterLANAddressesForListener("localhost:7331", "", nil, []string{"192.168.1.10", "127.0.0.1"})
	if len(lbNoTS) != 1 || lbNoTS[0] != "127.0.0.1" {
		t.Fatalf("loopback listener without Tailscale should drop non-loopback LAN IPs, got %v", lbNoTS)
	}
}
