package peerclient

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestLocalAdminTokenClientFullLifecycleAndPeerManagerAutoConnect(t *testing.T) {
	dir := t.TempDir()
	_, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:   "m_win_local",
		PeerEnabled: true,
		Mode:        config.ModeControl,
	}
	g, err := guard.New(cfg, filepath.Join(dir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, mPriv, g, nil)
	tc.RegisterRead("ping_win", 0, func(_ context.Context, _ json.RawMessage) (any, *protocol.RPCError) {
		return map[string]string{"node": "m_win_local"}, nil
	})
	st, err := peer.NewStore(filepath.Join(dir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := peer.NewPairingManager()
	srv, err := peer.NewServer(peer.ServerOptions{
		MachineID:  cfg.MachineID,
		ListenAddr: "127.0.0.1:0",
		PrivKey:    mPriv,
		Store:      st,
		Pairing:    pm,
		Guard:      g,
		Transport:  tc,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	defer srv.Close()

	tokenPath := filepath.Join(dir, peer.DefaultAdminTokenFileName)
	startAdmin := func() *peer.AdminUDSServer {
		a, err := peer.NewAdminUDSServer(peer.AdminUDSOptions{
			TokenFilePath: tokenPath,
			Server:        srv,
			Store:         st,
			Pairing:       pm,
			Guard:         g,
			Transport:     tc,
		})
		if err != nil {
			t.Fatalf("NewAdminUDSServer: %v", err)
		}
		if err := a.Start(ctx); err != nil {
			t.Fatalf("admin.Start: %v", err)
		}
		return a
	}

	admin1 := startAdmin()
	adminClient := NewLocalAdminClientForEndpoint(tokenPath)
	if adminClient.TokenFilePath() != tokenPath || adminClient.SockPath() != "" {
		t.Fatalf("expected token-file mode for .json endpoint")
	}

	// 1. PeerClientManager auto-authorizes and connects locally via peer-admin.json (zero code!).
	router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:8080")
	mgr, err := NewManager(ManagerOptions{
		DataDir:        t.TempDir(),
		Identity:       newTestControllerIdentity(t, "ctrl_win_desktop"),
		Router:         router,
		LocalAdmin:     adminClient,
		DialTimeout:    2 * time.Second,
		InitialBackoff: 50 * time.Millisecond,
		MaxBackoff:     200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	router.SetPeerDirectory(mgr)
	mgr.Start(ctx)
	defer mgr.Close()

	waitForPeerCondition(t, 5*time.Second, "local node online via peer-admin.json", func() bool {
		for _, p := range mgr.ListPeers() {
			if p.MachineID == "m_win_local" && p.IsLocal && p.Online {
				return true
			}
		}
		return false
	})

	rpcResp, err := router.CallMachineRPC(ctx, "m_win_local", "ping_win", json.RawMessage(`{}`))
	if err != nil || rpcResp.Error != nil || !strings.Contains(string(rpcResp.Payload), "m_win_local") {
		t.Fatalf("RPC over Windows-parity local peer failed: resp=%+v err=%v", rpcResp, err)
	}

	// 2. Pair This Device operations work end-to-end over loopback bearer token.
	codeState, err := adminClient.GeneratePairingCode(ctx, 120)
	if err != nil || !codeState.Active || len(codeState.Code) != 6 {
		t.Fatalf("GeneratePairingCode failed: st=%+v err=%v", codeState, err)
	}
	if err := adminClient.CancelPairingCode(ctx); err != nil {
		t.Fatalf("CancelPairingCode: %v", err)
	}
	discVal, err := adminClient.SetDiscoverable(ctx, false)
	if err != nil || discVal {
		t.Fatalf("SetDiscoverable(false): val=%v err=%v", discVal, err)
	}
	ctrls, err := adminClient.ListControllers(ctx)
	if err != nil || len(ctrls) != 1 || !ctrls[0].IsLocal {
		t.Fatalf("ListControllers: %+v err=%v", ctrls, err)
	}

	// 3. Restarting admin server rotates ephemeral port & token; client reloads dynamically.
	if err := admin1.Close(); err != nil {
		t.Fatalf("admin1.Close: %v", err)
	}
	admin2 := startAdmin()
	defer admin2.Close()

	stAfterRestart, err := adminClient.Status(ctx)
	if err != nil || stAfterRestart.MachineID != "m_win_local" || stAfterRestart.Discoverable {
		t.Fatalf("Status after admin token rotation failed: %+v err=%v", stAfterRestart, err)
	}
}

func TestLocalAdminTokenFileRejectsTamperedOrUnsafeFiles(t *testing.T) {
	dir := t.TempDir()
	validHex := strings.Repeat("a", 64)

	cases := []struct {
		name    string
		content string
	}{
		{
			name:    "non-loopback-ip-ssrf",
			content: `{"addr":"192.168.1.50:7331","token":"` + validHex + `"}`,
		},
		{
			name:    "public-ip-ssrf",
			content: `{"addr":"8.8.8.8:80","token":"` + validHex + `"}`,
		},
		{
			name:    "zero-port",
			content: `{"addr":"127.0.0.1:0","token":"` + validHex + `"}`,
		},
		{
			name:    "short-token",
			content: `{"addr":"127.0.0.1:12345","token":"abcd"}`,
		},
		{
			name:    "non-hex-token",
			content: `{"addr":"127.0.0.1:12345","token":"` + strings.Repeat("z", 64) + `"}`,
		},
		{
			name:    "oversized-file",
			content: strings.Repeat(" ", maxAdminTokenFileBytes+16),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(dir, tc.name+".json")
			if err := os.WriteFile(p, []byte(tc.content), 0o600); err != nil {
				t.Fatalf("WriteFile: %v", err)
			}
			if _, _, err := readLocalAdminTokenFile(p); err == nil {
				t.Fatalf("expected readLocalAdminTokenFile(%s) to fail", tc.name)
			}
		})
	}

	// Reject symlink token file and overly permissive (0644) permissions on Unix.
	if runtime.GOOS != "windows" {
		realFile := filepath.Join(dir, "real.json")
		if err := os.WriteFile(realFile, []byte(`{"addr":"127.0.0.1:12345","token":"`+validHex+`"}`), 0o600); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
		symFile := filepath.Join(dir, "sym.json")
		if err := os.Symlink(realFile, symFile); err != nil {
			t.Fatalf("Symlink: %v", err)
		}
		if _, _, err := readLocalAdminTokenFile(symFile); err == nil {
			t.Fatalf("expected readLocalAdminTokenFile to reject symlink")
		}

		looseFile := filepath.Join(dir, "loose.json")
		if err := os.WriteFile(looseFile, []byte(`{"addr":"127.0.0.1:12345","token":"`+validHex+`"}`), 0o644); err != nil {
			t.Fatalf("WriteFile loose: %v", err)
		}
		if err := os.Chmod(looseFile, 0o644); err != nil {
			t.Fatalf("Chmod loose: %v", err)
		}
		if _, _, err := readLocalAdminTokenFile(looseFile); err == nil {
			t.Fatalf("expected readLocalAdminTokenFile to reject 0644 permissions on Unix")
		}
	}
}
