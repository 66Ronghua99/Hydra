package peerclient

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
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

type miniPeerNode struct {
	dir         string
	machineID   string
	machinePub  ed25519.PublicKey
	machinePriv ed25519.PrivateKey
	store       *peer.Store
	pairing     *peer.PairingManager
	guard       *guard.Guard
	tc          *client.TunnelClient
	server      *peer.Server
	adminUDS    *peer.AdminUDSServer
	sockPath    string
}

func startMiniPeerNode(t *testing.T, machineID, name, listenAddr string, existingPriv ed25519.PrivateKey, existingDir string) *miniPeerNode {
	t.Helper()
	dir := existingDir
	if dir == "" {
		if runtime.GOOS == "windows" {
			dir = t.TempDir()
		} else {
			var err error
			dir, err = os.MkdirTemp("/tmp", "hmp-*")
			if err != nil {
				t.Fatalf("MkdirTemp: %v", err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(dir) })
		}
	}

	var pub ed25519.PublicKey
	priv := existingPriv
	if len(priv) == 0 {
		var err error
		pub, priv, err = crypto.GenerateEd25519Keypair()
		if err != nil {
			t.Fatalf("GenerateEd25519Keypair: %v", err)
		}
	} else {
		pub = priv.Public().(ed25519.PublicKey)
	}

	cfg := &config.Config{
		MachineID:   machineID,
		MachineName: name,
		Mode:        config.ModeControl,
		PeerEnabled: true,
		PeerListen:  listenAddr,
	}
	g, err := guard.New(cfg, filepath.Join(dir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, priv, g, nil)
	tc.RegisterRead("ping_test", 0, func(_ context.Context, _ json.RawMessage) (any, *protocol.RPCError) {
		return map[string]string{"pong": machineID}, nil
	})
	st, err := peer.NewStore(filepath.Join(dir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("peer.NewStore: %v", err)
	}
	g.SetTrustedControllers(st.PublicKeysMap())
	pm := peer.NewPairingManager()
	srv, err := peer.NewServer(peer.ServerOptions{
		MachineID:     machineID,
		MachineNameFn: tc.MachineName,
		ModeFn:        g.Mode,
		ListenAddr:    listenAddr,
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
		t.Fatalf("srv.Start(%s): %v", listenAddr, err)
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

	return &miniPeerNode{
		dir:         dir,
		machineID:   machineID,
		machinePub:  pub,
		machinePriv: priv,
		store:       st,
		pairing:     pm,
		guard:       g,
		tc:          tc,
		server:      srv,
		adminUDS:    adminUDS,
		sockPath:    sockPath,
	}
}

func newTestControllerIdentity(t *testing.T, id string) ControllerIdentity {
	t.Helper()
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	return ControllerIdentity{
		ID:           id,
		Name:         "Desktop Controller",
		PublicKeyB64: crypto.EncodePublicKey(pub),
		PrivateKey:   priv,
	}
}

func waitForPeerCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", desc)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestKnownPeersStorePersistenceAndPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), KnownPeersFileName)
	st, err := NewStore(path)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pub, _, _ := crypto.GenerateEd25519Keypair()
	rec, _, err := st.Upsert(KnownPeerRecord{
		MachineID:     "m_remote_1",
		Name:          "Build Box",
		MachinePubKey: crypto.EncodePublicKey(pub),
		OS:            "linux",
		Addresses:     []string{"100.64.0.10:7331"},
	})
	if err != nil {
		t.Fatalf("Upsert: %v", err)
	}
	if rec.PairedAt == 0 {
		t.Fatalf("expected non-zero paired_at")
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 on known_peers.json: err=%v", err)
		}
	}

	// Second upsert merges addresses.
	merged, _, err := st.Upsert(KnownPeerRecord{
		MachineID:     "m_remote_1",
		Name:          "Build Box",
		MachinePubKey: crypto.EncodePublicKey(pub),
		OS:            "linux",
		Addresses:     []string{"192.168.1.10:7331"},
	})
	if err != nil || len(merged.Addresses) != 2 {
		t.Fatalf("expected 2 merged addresses, got %+v err=%v", merged.Addresses, err)
	}

	reloaded, err := NewStore(path)
	if err != nil {
		t.Fatalf("reload NewStore: %v", err)
	}
	if len(reloaded.List()) != 1 {
		t.Fatalf("expected 1 peer after reload, got %d", len(reloaded.List()))
	}
}

func TestPeerClientManagerLocalAutoAuthFailoverRestartAndMITM(t *testing.T) {
	localNode := startMiniPeerNode(t, "m_local_dev", "This Mac", "127.0.0.1:0", nil, "")
	// Remote node listening on TWO addresses sharing the exact same machine_id & machine.key (simulates Tailnet + LAN!).
	remoteNode1 := startMiniPeerNode(t, "m_remote_linux", "Linux GPU", "127.0.0.1:0", nil, "")
	remoteNode2 := startMiniPeerNode(t, "m_remote_linux", "Linux GPU", "127.0.0.1:0", remoteNode1.machinePriv, remoteNode1.dir)

	dataDir := t.TempDir()
	router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:8080")
	ident := newTestControllerIdentity(t, "ctrl_desktop_main")

	mgr, err := NewManager(ManagerOptions{
		DataDir:        dataDir,
		Identity:       ident,
		Router:         router,
		LocalAdmin:     NewLocalAdminClientForEndpoint(localNode.sockPath),
		DialTimeout:    2 * time.Second,
		InitialBackoff: 40 * time.Millisecond,
		MaxBackoff:     150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	router.SetPeerDirectory(mgr)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr.Start(ctx)
	defer mgr.Close()

	// 1. Local node automatically authorizes & connects online with ZERO pairing code!
	waitForPeerCondition(t, 5*time.Second, "local node online", func() bool {
		for _, p := range mgr.ListPeers() {
			if p.MachineID == localNode.machineID && p.IsLocal && p.Online {
				return true
			}
		}
		return false
	})
	// Cannot remove local machine.
	if err := mgr.RemovePeer(localNode.machineID); !errors.Is(err, ErrCannotRemoveLocal) {
		t.Fatalf("expected ErrCannotRemoveLocal, got %v", err)
	}
	// RPC to local node works directly through relay.Router!
	resp, err := router.CallMachineRPC(ctx, localNode.machineID, "ping_test", json.RawMessage(`{}`))
	if err != nil || resp.Error != nil {
		t.Fatalf("CallMachineRPC(local) failed: resp=%+v err=%v", resp, err)
	}

	// 2. Pair remoteNode1 (with extra address remoteNode2.server.Addr()) using 6-digit code.
	codeSt, err := remoteNode1.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	paired, err := mgr.PairPeer(ctx, remoteNode1.server.Addr(), []string{remoteNode2.server.Addr()}, codeSt.Code)
	if err != nil {
		t.Fatalf("PairPeer: %v", err)
	}
	if paired.MachineID != remoteNode1.machineID {
		t.Fatalf("unexpected paired record: %+v", paired)
	}

	// Sync remoteNode2's in-memory store with the newly paired controller from shared peers_trusted.json!
	_, _, _, _ = remoteNode2.store.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: ident.ID,
		Name:         ident.Name,
		PubKey:       ident.PublicKeyB64,
	})
	remoteNode2.guard.SetTrustedControllers(remoteNode2.store.PublicKeysMap())

	addr1 := remoteNode1.server.Addr()
	addr2 := remoteNode2.server.Addr()
	waitForPeerCondition(t, 5*time.Second, "remote node online on addr1", func() bool {
		for _, p := range mgr.ListPeers() {
			if p.MachineID == remoteNode1.machineID && p.Online && p.ActiveAddress == addr1 {
				return true
			}
		}
		return false
	})

	// 3. Multi-address failover: shut down addr1 -> PeerClientManager automatically switches to addr2!
	_ = remoteNode1.server.Close()
	waitForPeerCondition(t, 5*time.Second, "remote node failover to addr2", func() bool {
		for _, p := range mgr.ListPeers() {
			if p.MachineID == remoteNode1.machineID && p.Online && p.ActiveAddress == addr2 {
				return true
			}
		}
		return false
	})

	// 4. Remote peer restart auto-reconnect: close addr2 and start fresh Peer Server on same addr2!
	_ = remoteNode2.server.Close()
	waitForPeerCondition(t, 5*time.Second, "remote node offline during restart", func() bool {
		for _, p := range mgr.ListPeers() {
			if p.MachineID == remoteNode1.machineID && !p.Online {
				return true
			}
		}
		return false
	})
	restartedSrv, err := peer.NewServer(peer.ServerOptions{
		MachineID:     remoteNode1.machineID,
		MachineNameFn: remoteNode2.tc.MachineName,
		ModeFn:        remoteNode2.guard.Mode,
		ListenAddr:    addr2,
		PrivKey:       remoteNode1.machinePriv,
		Store:         remoteNode2.store,
		Pairing:       remoteNode2.pairing,
		Guard:         remoteNode2.guard,
		Transport:     remoteNode2.tc,
	})
	if err != nil {
		t.Fatalf("NewServer restart: %v", err)
	}
	if err := restartedSrv.Start(ctx); err != nil {
		t.Fatalf("restartedSrv.Start: %v", err)
	}
	defer restartedSrv.Close()

	waitForPeerCondition(t, 5*time.Second, "remote node auto-reconnect after restart", func() bool {
		for _, p := range mgr.ListPeers() {
			if p.MachineID == remoteNode1.machineID && p.Online && p.ActiveAddress == addr2 {
				return true
			}
		}
		return false
	})

	// 5. Persistence across desktop gateway restart: Close mgr #1, launch mgr #2 with same DataDir.
	mgr.Close()
	router2 := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:8080")
	mgr2, err := NewManager(ManagerOptions{
		DataDir:        dataDir,
		Identity:       ident,
		Router:         router2,
		DialTimeout:    2 * time.Second,
		InitialBackoff: 40 * time.Millisecond,
		MaxBackoff:     150 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager #2: %v", err)
	}
	mgr2.Start(ctx)
	defer mgr2.Close()

	waitForPeerCondition(t, 5*time.Second, "mgr2 auto-reconnect from known_peers.json", func() bool {
		for _, p := range mgr2.ListPeers() {
			if p.MachineID == remoteNode1.machineID && p.Online {
				return true
			}
		}
		return false
	})

	// 6. RemovePeer immediately disconnects and deletes from known_peers.json.
	if err := mgr2.RemovePeer(remoteNode1.machineID); err != nil {
		t.Fatalf("RemovePeer: %v", err)
	}
	if len(mgr2.ListPeers()) != 0 {
		t.Fatalf("expected 0 peers after RemovePeer, got %+v", mgr2.ListPeers())
	}
	mgr2.mu.RLock()
	_, hasStaleState := mgr2.states[remoteNode1.machineID]
	mgr2.mu.RUnlock()
	if hasStaleState {
		t.Fatalf("expected RemovePeer to leave zero stale runtime state after worker exits")
	}
	if _, err := router2.CallMachineRPC(ctx, remoteNode1.machineID, "ping_test", json.RawMessage(`{}`)); !errors.Is(err, relay.ErrMachineOffline) {
		t.Fatalf("expected ErrMachineOffline after RemovePeer, got %v", err)
	}
}

func TestPeerClientManagerConcurrentStartAndCloseNoRace(t *testing.T) {
	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	for i := 0; i < 20; i++ {
		dir := t.TempDir()
		st, err := NewStore(filepath.Join(dir, KnownPeersFileName))
		if err != nil {
			t.Fatalf("NewStore: %v", err)
		}
		if _, _, err := st.Upsert(KnownPeerRecord{
			MachineID:     "m_race_peer",
			Name:          "RacePeer",
			MachinePubKey: crypto.EncodePublicKey(pub),
			Addresses:     []string{"127.0.0.1:1"},
		}); err != nil {
			t.Fatalf("Upsert: %v", err)
		}

		router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:8080")
		mgr, err := NewManager(ManagerOptions{
			DataDir:        dir,
			Identity:       newTestControllerIdentity(t, "ctrl_race_start_close"),
			Router:         router,
			LocalAdmin:     NewLocalAdminClient(filepath.Join(dir, "missing.sock")),
			DialTimeout:    50 * time.Millisecond,
			InitialBackoff: 10 * time.Millisecond,
			MaxBackoff:     50 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			mgr.Start(context.Background())
		}()
		go func() {
			defer wg.Done()
			mgr.Close()
		}()
		wg.Wait()
		mgr.Close()
	}
}

func TestPeerClientManagerMITMBlockedOnPairAndWS(t *testing.T) {
	// Spin up a rogue TLS server whose cert uses keyA, but /peer/pair lies and returns keyB!
	certPub, certPriv, _ := crypto.GenerateEd25519Keypair()
	fakePub, _, _ := crypto.GenerateEd25519Keypair()
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(9),
		Subject:      pkix.Name{CommonName: "mitm-peer"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, _ := x509.CreateCertificate(rand.Reader, tmpl, tmpl, certPub, certPriv)
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	tlsLn := tls.NewListener(rawLn, &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: certPriv}},
	})
	httpSrv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(protocol.PeerPairResponse{
			MachineID:     "m_spoof",
			Name:          "Spoof",
			MachinePubKey: crypto.EncodePublicKey(fakePub), // Mismatches TLS leaf cert!
			OS:            "linux",
		})
	})}
	go func() { _ = httpSrv.Serve(tlsLn) }()
	defer httpSrv.Close()

	router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:8080")
	mgr, err := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Identity: newTestControllerIdentity(t, "ctrl_mitm_test"),
		Router:   router,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close()

	// 1. PairPeer MUST reject channel-binding mismatch.
	if _, err := mgr.PairPeer(context.Background(), rawLn.Addr().String(), nil, "123456"); !errors.Is(err, ErrPeerUnreachable) {
		t.Fatalf("expected MITM PairPeer to be rejected, got %v", err)
	}
	// 2. dialAndAuthPeerWS with pinned fakePub against certPub server MUST reject TLS handshake.
	if _, _, err := mgr.dialAndAuthPeerWS(context.Background(), rawLn.Addr().String(), "m_spoof", fakePub); err == nil {
		t.Fatalf("expected MITM /ws/peer dial with mismatched machine_pubkey to fail TLS pinning")
	}
}
