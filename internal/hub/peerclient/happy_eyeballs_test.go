package peerclient

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/json"
	"net"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestHappyEyeballsConcurrentDialBypassesStalledAddressFast(t *testing.T) {
	// 1. Start a blackhole TCP listener that accepts connections and stalls forever
	//    (simulating a dead LAN IP after switching Wi-Fi -> 5G).
	blackholeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen blackhole: %v", err)
	}
	blackholeStop := make(chan struct{})
	var blackholeMu sync.Mutex
	var blackholeConns []net.Conn
	defer func() {
		close(blackholeStop)
		_ = blackholeLn.Close()
		blackholeMu.Lock()
		for _, c := range blackholeConns {
			_ = c.Close()
		}
		blackholeMu.Unlock()
	}()
	go func() {
		for {
			c, aerr := blackholeLn.Accept()
			if aerr != nil {
				return
			}
			blackholeMu.Lock()
			blackholeConns = append(blackholeConns, c)
			blackholeMu.Unlock()
			go func(conn net.Conn) {
				<-blackholeStop
				_ = conn.Close()
			}(c)
		}
	}()

	// 2. Start a real healthy peer node.
	node := startMiniPeerNode(t, "m_he_fast", "Fast-Node", "127.0.0.1:0", nil, "")
	ctrlID := newTestControllerIdentity(t, "ctrl_he_1")
	if _, _, _, err := node.store.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: ctrlID.ID,
		Name:         ctrlID.Name,
		PubKey:       ctrlID.PublicKeyB64,
		PairedAt:     time.Now().Unix(),
	}); err != nil {
		t.Fatalf("UpsertController: %v", err)
	}
	node.guard.SetTrustedControllers(node.store.PublicKeysMap())

	router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:18080")
	mgr, err := NewManager(ManagerOptions{
		DataDir:              t.TempDir(),
		Identity:             ctrlID,
		Router:               router,
		DialTimeout:          4 * time.Second,
		HappyEyeballsStagger: 80 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close()

	// Candidate 0 is the stalled 4s blackhole; Candidate 1 is the live peer.
	// Happy Eyeballs must connect via Candidate 1 in well under 1s!
	start := time.Now()
	conn, okPayload, winningAddr, err := mgr.dialPeerHappyEyeballs(
		context.Background(),
		[]string{blackholeLn.Addr().String(), node.server.Addr()},
		node.machineID,
		node.machinePub,
	)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("dialPeerHappyEyeballs failed: %v", err)
	}
	defer conn.CloseNow()

	if winningAddr != node.server.Addr() {
		t.Fatalf("winningAddr = %q, want %q", winningAddr, node.server.Addr())
	}
	if okPayload.MachineID != node.machineID {
		t.Fatalf("okPayload.MachineID = %q, want %q", okPayload.MachineID, node.machineID)
	}
	if elapsed >= time.Second {
		t.Fatalf("expected Happy Eyeballs to bypass 4s blackhole in <1s, took %s", elapsed)
	}
}

func TestPeerClockSkewCalibrationCompensatesDriftAndClampsMaliciousSkew(t *testing.T) {
	peerPub, peerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	ctrlID := newTestControllerIdentity(t, "ctrl_clock_1")

	startSkewedPeerServer := func(t *testing.T, machineID string, challengeTimestamp int64) string {
		t.Helper()
		cert, err := peer.NewSelfSignedCertificate(machineID, peerPriv)
		if err != nil {
			t.Fatalf("NewSelfSignedCertificate: %v", err)
		}
		ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
			MinVersion:   tls.VersionTLS13,
			Certificates: []tls.Certificate{cert},
		})
		if err != nil {
			t.Fatalf("tls.Listen: %v", err)
		}
		mux := http.NewServeMux()
		mux.HandleFunc("/ws/peer", func(w http.ResponseWriter, r *http.Request) {
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer c.CloseNow()
			chalPayload, _ := json.Marshal(protocol.PeerAuthChallenge{
				MachineID: machineID,
				Nonce:     "nonce-skew-1",
				Timestamp: challengeTimestamp,
			})
			chalFrame, _ := json.Marshal(protocol.WireFrame{
				Type:    protocol.FrameTypeAuthChallenge,
				Payload: chalPayload,
			})
			_ = c.Write(r.Context(), websocket.MessageText, chalFrame)

			_, rawResp, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var rf protocol.WireFrame
			if err := json.Unmarshal(rawResp, &rf); err != nil || rf.Type != protocol.FrameTypeAuthResponse {
				return
			}
			okPayload, _ := json.Marshal(protocol.PeerAuthOK{
				MachineID: machineID,
				Name:      "Skewed-Peer",
				Mode:      config.ModeControl,
			})
			okFrame, _ := json.Marshal(protocol.WireFrame{
				Type:    protocol.FrameTypeAuthOK,
				Payload: okPayload,
			})
			_ = c.Write(r.Context(), websocket.MessageText, okFrame)
			time.Sleep(150 * time.Millisecond)
		})
		srv := &http.Server{Handler: mux}
		go func() { _ = srv.Serve(ln) }()
		t.Cleanup(func() {
			_ = srv.Close()
			_ = ln.Close()
		})
		return ln.Addr().String()
	}

	baseNow := time.Unix(1796220000, 0)
	router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:18080")
	mgr, err := NewManager(ManagerOptions{
		DataDir:  t.TempDir(),
		Identity: ctrlID,
		Router:   router,
		Now:      func() time.Time { return baseNow },
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close()

	// 1. Peer with +90s clock drift (outside Guard's 60s window without compensation):
	//    handshake records +90s offset, and SignPeerWrite compensates so Guard verifies cleanly!
	peerDriftTime := baseNow.Add(90 * time.Second)
	driftAddr := startSkewedPeerServer(t, "m_drift", peerDriftTime.Unix())
	conn, _, err := mgr.dialAndAuthPeerWS(context.Background(), driftAddr, "m_drift", peerPub)
	if err != nil {
		t.Fatalf("dialAndAuthPeerWS drift: %v", err)
	}
	_ = conn.CloseNow()

	gotOffset := mgr.PeerClockOffset("m_drift")
	if gotOffset != 90*time.Second {
		t.Fatalf("PeerClockOffset(m_drift) = %s, want 90s", gotOffset)
	}

	env, err := mgr.SignPeerWrite("m_drift", protocol.ActionSendPrompt, json.RawMessage(`{"text":"hi"}`))
	if err != nil {
		t.Fatalf("SignPeerWrite: %v", err)
	}
	if env.IssuedAt != peerDriftTime.Unix() {
		t.Fatalf("SignPeerWrite IssuedAt = %d, want %d", env.IssuedAt, peerDriftTime.Unix())
	}

	// Verify against a real ControlGuard running on the +90s peer clock (still enforces strict 60s window!).
	g, err := guard.New(&config.Config{
		MachineID:   "m_drift",
		Mode:        config.ModeControl,
		PeerEnabled: true,
	}, "")
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	ctrlPubBytes, _ := crypto.DecodePublicKey(ctrlID.PublicKeyB64)
	g.SetTrustedControllers(map[string]ed25519.PublicKey{ctrlID.ID: ctrlPubBytes})
	if rpcErr := g.VerifyWrite(env, peerDriftTime); rpcErr != nil {
		t.Fatalf("expected calibrated write envelope to pass ControlGuard 60s window on drifted peer, got %+v", rpcErr)
	}

	// 2. Rogue peer advertising +2 hours clock offset MUST be clamped to +5m (maxPeerClockOffset).
	rogueAddr := startSkewedPeerServer(t, "m_rogue", baseNow.Add(2*time.Hour).Unix())
	conn2, _, err := mgr.dialAndAuthPeerWS(context.Background(), rogueAddr, "m_rogue", peerPub)
	if err != nil {
		t.Fatalf("dialAndAuthPeerWS rogue: %v", err)
	}
	_ = conn2.CloseNow()

	rogueOffset := mgr.PeerClockOffset("m_rogue")
	if rogueOffset != maxPeerClockOffset {
		t.Fatalf("PeerClockOffset(m_rogue) = %s, want clamped %s", rogueOffset, maxPeerClockOffset)
	}
}
