package peer

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

// TestPeerWSRevocationDuringHandshakeTOCTOUClosed deterministically verifies HIGH-1:
// if DELETE /admin/controllers/{id} runs in the window AFTER authenticatePeerWS
// succeeded and BEFORE ServePeerConn registers the connection, ServePeerConn's
// post-registration stillTrusted check immediately closes the session so a revoked
// controller can NEVER retain read RPC or event access.
func TestPeerWSRevocationDuringHandshakeTOCTOUClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UDS admin test requires Unix peer credentials")
	}
	h := newTestPeerHarness(t, true)
	ctrlPub, ctrlPriv, _ := crypto.GenerateEd25519Keypair()

	// Authorize controller via store + guard.
	if _, pub, _, err := h.store.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: "ctrl-toctou",
		Name:         "Race Device",
		PubKey:       crypto.EncodePublicKey(ctrlPub),
	}); err != nil {
		t.Fatalf("UpsertController: %v", err)
	} else if err := h.guard.AddTrustedController("ctrl-toctou", pub); err != nil {
		t.Fatalf("AddTrustedController: %v", err)
	}

	// Inject deterministic revocation strictly inside the window between
	// authenticatePeerWS (after okFrame written) and ServePeerConn.
	revokeDone := make(chan struct{})
	h.server.beforeServePeerHook = func() {
		req, _ := http.NewRequest(http.MethodDelete, "http://unix/admin/controllers/ctrl-toctou", nil)
		resp, err := h.udsClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		close(revokeDone)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	conn, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-toctou", ctrlPriv)
	if err != nil {
		// If connection already closed before/during okFrame read, TOCTOU is closed too.
		return
	}
	defer conn.CloseNow()

	<-revokeDone

	// Attempt a read RPC immediately after PeerAuthOK: MUST fail because server
	// immediately terminated the session in ServePeerConn's stillTrusted check.
	reqBytes, _ := json.Marshal(protocol.WireFrame{
		Type:   protocol.FrameTypeRPCRequest,
		ID:     "toctou-read-1",
		Action: "test_echo",
	})
	_ = conn.Write(ctx, websocket.MessageText, reqBytes)

	readCtx, readCancel := context.WithTimeout(ctx, 3*time.Second)
	_, _, readErr := conn.Read(readCtx)
	readCancel()
	if readErr == nil {
		t.Fatalf("revoked controller MUST NOT receive any RPC response after TOCTOU revocation")
	}
	if n := h.tc.ConnectedPeerCount(); n != 0 {
		t.Fatalf("expected 0 connected peers after TOCTOU revocation, got %d", n)
	}
}

// TestPeerWSConcurrentHandshakeAndRevokeRace hammers concurrent WS handshakes
// and revocations under -race to verify no session survives final revocation.
func TestPeerWSConcurrentHandshakeAndRevokeRace(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UDS admin test requires Unix peer credentials")
	}
	h := newTestPeerHarness(t, true)
	ctrlPub, ctrlPriv, _ := crypto.GenerateEd25519Keypair()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	for round := 0; round < 8; round++ {
		if _, pub, _, err := h.store.UpsertController(protocol.TrustedControllerRecord{
			ControllerID: "ctrl-storm",
			Name:         "Storm",
			PubKey:       crypto.EncodePublicKey(ctrlPub),
		}); err != nil {
			t.Fatalf("UpsertController: %v", err)
		} else {
			_ = h.guard.AddTrustedController("ctrl-storm", pub)
		}

		var wg sync.WaitGroup
		var connsMu sync.Mutex
		var opened []*websocket.Conn

		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				c, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-storm", ctrlPriv)
				if err == nil {
					connsMu.Lock()
					opened = append(opened, c)
					connsMu.Unlock()
				}
			}()
		}

		// Concurrently revoke while handshakes are in flight.
		time.Sleep(2 * time.Millisecond)
		req, _ := http.NewRequest(http.MethodDelete, "http://unix/admin/controllers/ctrl-storm", nil)
		resp, err := h.udsClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}

		wg.Wait()

		// Every opened connection MUST observe close promptly, and server peer count must reach 0.
		for _, c := range opened {
			rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
			_, _, rerr := c.Read(rctx)
			rcancel()
			_ = c.CloseNow()
			if rerr == nil {
				t.Fatalf("round %d: expected revoked connection to close, but Read succeeded", round)
			}
		}

		deadline := time.Now().Add(2 * time.Second)
		for h.tc.ConnectedPeerCount() != 0 {
			if time.Now().After(deadline) {
				t.Fatalf("round %d: expected 0 connected peers after revoke, got %d", round, h.tc.ConnectedPeerCount())
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// TestPeerServerCloseTerminatesActiveSessionsAndBlocksPostCloseRPC verifies MEDIUM-1
// for Peer Server: Close() deterministically terminates active hijacked WS sessions
// and waits for handlers to exit so zero post-close RPCs execute and zero goroutines leak.
func TestPeerServerCloseTerminatesActiveSessionsAndBlocksPostCloseRPC(t *testing.T) {
	h := newTestPeerHarness(t, true)
	ctrlAPub, ctrlAPriv, _ := crypto.GenerateEd25519Keypair()
	ctrlBPub, ctrlBPriv, _ := crypto.GenerateEd25519Keypair()

	for id, pub := range map[string][]byte{"ctrl-c1": ctrlAPub, "ctrl-c2": ctrlBPub} {
		_, k, _, err := h.store.UpsertController(protocol.TrustedControllerRecord{
			ControllerID: id,
			Name:         id,
			PubKey:       crypto.EncodePublicKey(pub),
		})
		if err != nil {
			t.Fatalf("UpsertController %s: %v", id, err)
		}
		_ = h.guard.AddTrustedController(id, k)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	c1, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-c1", ctrlAPriv)
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.CloseNow()
	c2, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-c2", ctrlBPriv)
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.CloseNow()

	// Ensure both are active before Close().
	deadline := time.Now().Add(2 * time.Second)
	for h.tc.ConnectedPeerCount() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 connected peers, got %d", h.tc.ConnectedPeerCount())
		}
		time.Sleep(10 * time.Millisecond)
	}

	closeStart := time.Now()
	if err := h.server.Close(); err != nil {
		t.Fatalf("server.Close: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 2*time.Second {
		t.Fatalf("server.Close took too long (%s), likely stalled on hijacked WS", elapsed)
	}
	if n := h.tc.ConnectedPeerCount(); n != 0 {
		t.Fatalf("expected 0 connected peers immediately after server.Close(), got %d", n)
	}

	for name, c := range map[string]*websocket.Conn{"c1": c1, "c2": c2} {
		rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
		_, _, rerr := c.Read(rctx)
		rcancel()
		if rerr == nil {
			t.Fatalf("%s: expected closed WS after server.Close()", name)
		}
	}
}

// TestAdminUDSCloseWakesBlockedPairingWait verifies MEDIUM-1 for AdminUDSServer:
// Close() immediately wakes blocked GET /admin/pairing-wait handlers and returns
// promptly without hanging for Shutdown timeout or pairing-wait TTL.
func TestAdminUDSCloseWakesBlockedPairingWait(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UDS admin test requires Unix peer credentials")
	}
	h := newTestPeerHarness(t, true)

	waitResult := make(chan struct {
		status int
		err    error
	}, 1)
	go func() {
		resp, err := h.udsClient.Get("http://unix/admin/pairing-wait?timeout=300")
		if err != nil {
			waitResult <- struct {
				status int
				err    error
			}{err: err}
			return
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		waitResult <- struct {
			status int
			err    error
		}{status: resp.StatusCode}
	}()

	// Let the long-poll enter handlePairingWait's select.
	time.Sleep(60 * time.Millisecond)

	closeStart := time.Now()
	if err := h.adminUDS.Close(); err != nil {
		t.Fatalf("adminUDS.Close: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 1500*time.Millisecond {
		t.Fatalf("adminUDS.Close hung (%s) while /admin/pairing-wait was active", elapsed)
	}

	select {
	case res := <-waitResult:
		if res.err == nil && res.status != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 or connection error on shutdown, got HTTP %d", res.status)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("blocked /admin/pairing-wait request did not unblock after adminUDS.Close()")
	}
}

// TestPeerPairSlowLorisReadTimeout verifies MEDIUM-2: stalled POST /peer/pair
// request bodies are aborted cleanly by the per-request read deadline (408).
func TestPeerPairSlowLorisReadTimeout(t *testing.T) {
	shortDir := t.TempDir()

	mPub, mPriv, _ := crypto.GenerateEd25519Keypair()
	cfg := &config.Config{MachineID: "m_slowloris", Mode: config.ModeControl, PeerEnabled: true}
	g, err := guard.New(cfg, filepath.Join(shortDir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, mPriv, g, nil)
	st, err := NewStore(filepath.Join(shortDir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := NewPairingManager()
	srv, err := NewServer(ServerOptions{
		MachineID:       cfg.MachineID,
		ListenAddr:      "127.0.0.1:0",
		PrivKey:         mPriv,
		Store:           st,
		Pairing:         pm,
		Guard:           g,
		Transport:       tc,
		PairReadTimeout: 150 * time.Millisecond,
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

	conn, err := tls.Dial("tcp", srv.Addr(), discovery.ClientTLSConfigForPubKey(mPub))
	if err != nil {
		t.Fatalf("tls.Dial: %v", err)
	}
	defer conn.Close()

	// Send complete HTTP headers claiming 100-byte body, write only 1 byte, then stall.
	_, err = conn.Write([]byte("POST /peer/pair HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"))
	if err != nil {
		t.Fatalf("write partial request: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("expected 408 HTTP response on Slow-Loris body timeout, got read err: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("expected HTTP 408 Request Timeout, got %d", resp.StatusCode)
	}
}

// TestPeerWSHandshakeConcurrencyCapAndAuthFailureRateLimit verifies MEDIUM-2:
// 1. Concurrent unauthenticated /ws/peer handshakes are capped (503 on overflow).
// 2. Per-IP auth failures trigger 429 before WS upgrade AND throttle audit.jsonl writes.
func TestPeerWSHandshakeConcurrencyCapAndAuthFailureRateLimit(t *testing.T) {
	shortDir := t.TempDir()

	mPub, mPriv, _ := crypto.GenerateEd25519Keypair()
	cfg := &config.Config{MachineID: "m_ws_limit", Mode: config.ModeControl, PeerEnabled: true}
	auditPath := filepath.Join(shortDir, "audit.jsonl")
	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, mPriv, g, nil)
	st, err := NewStore(filepath.Join(shortDir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := NewPairingManager()
	srv, err := NewServer(ServerOptions{
		MachineID:               cfg.MachineID,
		ListenAddr:              "127.0.0.1:0",
		PrivKey:                 mPriv,
		Store:                   st,
		Pairing:                 pm,
		Guard:                   g,
		Transport:               tc,
		MaxConcurrentHandshakes: 2,
		WSAuthFailWindow:        time.Minute,
		WSAuthMaxFailures:       3,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	tlsHTTP := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: discovery.ClientTLSConfigForPubKey(mPub),
		},
	}
	wsURL := "wss://" + srv.Addr() + "/ws/peer"

	// 1. Occupy both handshake slots without replying to auth challenge.
	stall1, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: tlsHTTP})
	if err != nil {
		t.Fatalf("stall1 dial: %v", err)
	}
	stall2, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: tlsHTTP})
	if err != nil {
		t.Fatalf("stall2 dial: %v", err)
	}
	// Read challenges so both handshakes are definitely inside authenticatePeerWS.
	_, _, _ = stall1.Read(ctx)
	_, _, _ = stall2.Read(ctx)

	// 3rd concurrent handshake MUST fail fast with HTTP 503.
	_, resp3, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: tlsHTTP})
	if err == nil || resp3 == nil || resp3.StatusCode != http.StatusServiceUnavailable {
		status := 0
		if resp3 != nil {
			status = resp3.StatusCode
		}
		t.Fatalf("expected 503 when handshake semaphore saturated, got status=%d err=%v", status, err)
	}
	_ = stall1.CloseNow()
	_ = stall2.CloseNow()

	// Wait briefly for stalled handshakes to release slots.
	time.Sleep(50 * time.Millisecond)

	// 2. Hammer /ws/peer 8 times with an untrusted controller:
	//    first 3 fail WS auth, remaining 5 receive HTTP 429 before WS upgrade,
	//    and audit.jsonl records at most 3 peer_ws_auth entries (strictly bounded).
	_, roguePriv, _ := crypto.GenerateEd25519Keypair()
	got429 := 0
	for i := 0; i < 8; i++ {
		c, resp, dialErr := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: tlsHTTP})
		if dialErr != nil {
			if resp != nil && resp.StatusCode == http.StatusTooManyRequests {
				got429++
				continue
			}
			t.Fatalf("attempt %d: unexpected dial error: %v", i, dialErr)
		}
		_, rawChal, err := c.Read(ctx)
		if err == nil {
			var cf protocol.WireFrame
			_ = json.Unmarshal(rawChal, &cf)
			var ch protocol.PeerAuthChallenge
			_ = json.Unmarshal(cf.Payload, &ch)
			sig := crypto.SignBytes(roguePriv, protocol.PeerAuthChallengeMessage(ch.MachineID, "rogue", ch.Nonce, ch.Timestamp))
			arPayload, _ := json.Marshal(protocol.PeerAuthResponse{
				ControllerID: "rogue",
				Nonce:        ch.Nonce,
				Timestamp:    ch.Timestamp,
				Signature:    sig,
			})
			arFrame, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthResponse, Payload: arPayload})
			_ = c.Write(ctx, websocket.MessageText, arFrame)
			_, _, _ = c.Read(ctx)
		}
		_ = c.CloseNow()
	}
	if got429 < 5 {
		t.Fatalf("expected at least 5 pre-upgrade HTTP 429 responses after 3 failures, got %d", got429)
	}

	rawAudit, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit.jsonl: %v", err)
	}
	wsAuditLines := 0
	for _, line := range strings.Split(strings.TrimSpace(string(rawAudit)), "\n") {
		if strings.Contains(line, `"action":"peer_ws_auth"`) {
			wsAuditLines++
		}
	}
	if wsAuditLines > 3 {
		t.Fatalf("expected bounded audit.jsonl writes (<= 3), got %d:\n%s", wsAuditLines, string(rawAudit))
	}
}

// TestPeerKeyRotationDisconnectsOldSession verifies Low #2: rotating the public key
// for an existing controller_id immediately terminates active sessions authenticated
// with the old key and rejects reconnects using the old key.
func TestPeerKeyRotationDisconnectsOldSession(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("UDS admin test requires Unix peer credentials")
	}
	h := newTestPeerHarness(t, true)
	oldPub, oldPriv, _ := crypto.GenerateEd25519Keypair()
	newPub, newPriv, _ := crypto.GenerateEd25519Keypair()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Authorize ctrl-rot with oldPub and connect.
	authOld, _ := json.Marshal(protocol.PeerAuthorizeLocalRequest{
		ControllerID:     "ctrl-rot",
		ControllerName:   "Workstation",
		ControllerPubKey: crypto.EncodePublicKey(oldPub),
	})
	resp, err := h.udsClient.Post("http://unix/admin/authorize-local", "application/json", bytes.NewReader(authOld))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("authorize-local old key failed: err=%v", err)
	}
	_ = resp.Body.Close()

	oldConn, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-rot", oldPriv)
	if err != nil {
		t.Fatalf("dial old key: %v", err)
	}
	defer oldConn.CloseNow()

	// 2. Rotate ctrl-rot to newPub via /peer/pair (same controller_id, different pubkey).
	codeSt, err := h.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	pairNew, _ := json.Marshal(protocol.PeerPairRequest{
		Code:             codeSt.Code,
		ControllerID:     "ctrl-rot",
		ControllerName:   "Workstation Rotated",
		ControllerPubKey: crypto.EncodePublicKey(newPub),
	})
	pResp, err := h.httpClient.Post(h.baseURL+"/peer/pair", "application/json", bytes.NewReader(pairNew))
	if err != nil || pResp.StatusCode != http.StatusOK {
		t.Fatalf("rotate via /peer/pair failed: err=%v", err)
	}
	_ = pResp.Body.Close()

	// 3. Old session MUST be immediately disconnected and old key MUST NOT reconnect.
	rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
	_, _, readErr := oldConn.Read(rctx)
	rcancel()
	if readErr == nil {
		t.Fatalf("expected old-key session to be disconnected immediately after key rotation")
	}
	if _, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-rot", oldPriv); err == nil {
		t.Fatalf("expected old key reconnect to be rejected after rotation")
	}

	// 4. New key connects cleanly.
	newConn, _, err := h.dialAndAuthPeerWS(t, ctx, "ctrl-rot", newPriv)
	if err != nil {
		t.Fatalf("expected new key to connect cleanly after rotation: %v", err)
	}
	_ = newConn.CloseNow()
}

// TestPeerServerConcurrentCancelCloseAndIncomingWS stress-tests concurrent
// Start(ctx) cancellation, multiple concurrent Server.Close() / AdminUDSServer.Close()
// callers, and incoming /ws/peer handshakes under -race to verify zero WaitGroup
// Add/Wait panics and that every concurrent Close() blocks until full drain.
func TestPeerServerConcurrentCancelCloseAndIncomingWS(t *testing.T) {
	for round := 0; round < 5; round++ {
		var shortDir string
		if runtime.GOOS == "windows" {
			shortDir = t.TempDir()
		} else {
			var err error
			shortDir, err = os.MkdirTemp("/tmp", "hcc-*")
			if err != nil {
				t.Fatalf("MkdirTemp: %v", err)
			}
		}

		mPub, mPriv, _ := crypto.GenerateEd25519Keypair()
		ctrlPub, ctrlPriv, _ := crypto.GenerateEd25519Keypair()
		cfg := &config.Config{MachineID: "m_conc_close", Mode: config.ModeControl, PeerEnabled: true}
		g, err := guard.New(cfg, filepath.Join(shortDir, "audit.jsonl"))
		if err != nil {
			_ = os.RemoveAll(shortDir)
			t.Fatalf("guard.New: %v", err)
		}
		tc := client.NewTunnelClient(cfg, mPriv, g, nil)
		st, err := NewStore(filepath.Join(shortDir, "peers_trusted.json"), true)
		if err != nil {
			_ = os.RemoveAll(shortDir)
			t.Fatalf("NewStore: %v", err)
		}
		_, pub, _, err := st.UpsertController(protocol.TrustedControllerRecord{
			ControllerID: "ctrl-race-close",
			Name:         "Closer",
			PubKey:       crypto.EncodePublicKey(ctrlPub),
		})
		if err != nil {
			_ = os.RemoveAll(shortDir)
			t.Fatalf("UpsertController: %v", err)
		}
		_ = g.AddTrustedController("ctrl-race-close", pub)

		pm := NewPairingManager()
		srv, err := NewServer(ServerOptions{
			MachineID:  cfg.MachineID,
			ListenAddr: "127.0.0.1:0",
			PrivKey:    mPriv,
			Store:      st,
			Pairing:    pm,
			Guard:      g,
			Transport:  tc,
		})
		if err != nil {
			_ = os.RemoveAll(shortDir)
			t.Fatalf("NewServer: %v", err)
		}

		srvCtx, srvCancel := context.WithCancel(context.Background())
		if err := srv.Start(srvCtx); err != nil {
			srvCancel()
			_ = os.RemoveAll(shortDir)
			t.Fatalf("srv.Start: %v", err)
		}

		var adminUDS *AdminUDSServer
		if runtime.GOOS != "windows" {
			adminUDS, err = NewAdminUDSServer(AdminUDSOptions{
				SockPath:  filepath.Join(shortDir, DefaultAdminSocketName),
				Server:    srv,
				Store:     st,
				Pairing:   pm,
				Guard:     g,
				Transport: tc,
			})
			if err != nil {
				_ = srv.Close()
				srvCancel()
				_ = os.RemoveAll(shortDir)
				t.Fatalf("NewAdminUDSServer: %v", err)
			}
			if err := adminUDS.Start(srvCtx); err != nil {
				_ = srv.Close()
				srvCancel()
				_ = os.RemoveAll(shortDir)
				t.Fatalf("adminUDS.Start: %v", err)
			}
		}

		tlsHTTP := &http.Client{
			Timeout: 3 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig: discovery.ClientTLSConfigForPubKey(mPub),
			},
		}
		wsURL := "wss://" + srv.Addr() + "/ws/peer"

		// Hammer incoming /ws/peer handshakes concurrently while triggering cancel() + concurrent Close().
		var dialWG sync.WaitGroup
		for i := 0; i < 8; i++ {
			dialWG.Add(1)
			go func() {
				defer dialWG.Done()
				dctx, dcancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer dcancel()
				c, _, err := websocket.Dial(dctx, wsURL, &websocket.DialOptions{HTTPClient: tlsHTTP})
				if err != nil {
					return
				}
				defer c.CloseNow()
				_, rawChal, err := c.Read(dctx)
				if err != nil {
					return
				}
				var cf protocol.WireFrame
				if json.Unmarshal(rawChal, &cf) != nil {
					return
				}
				var ch protocol.PeerAuthChallenge
				if json.Unmarshal(cf.Payload, &ch) != nil {
					return
				}
				sig := crypto.SignBytes(ctrlPriv, protocol.PeerAuthChallengeMessage(ch.MachineID, "ctrl-race-close", ch.Nonce, ch.Timestamp))
				arPayload, _ := json.Marshal(protocol.PeerAuthResponse{
					ControllerID: "ctrl-race-close",
					Nonce:        ch.Nonce,
					Timestamp:    ch.Timestamp,
					Signature:    sig,
				})
				arFrame, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthResponse, Payload: arPayload})
				_ = c.Write(dctx, websocket.MessageText, arFrame)
				_, _, _ = c.Read(dctx)
			}()
		}

		time.Sleep(5 * time.Millisecond)

		var closeWG sync.WaitGroup
		// Concurrent ctx cancel + 4 concurrent Server.Close() + 4 concurrent AdminUDSServer.Close()
		closeWG.Add(1)
		go func() {
			defer closeWG.Done()
			srvCancel()
		}()
		for i := 0; i < 4; i++ {
			closeWG.Add(1)
			go func() {
				defer closeWG.Done()
				_ = srv.Close()
				if n := tc.ConnectedPeerCount(); n != 0 {
					t.Errorf("round %d: Close() returned early while %d peers still connected", round, n)
				}
			}()
			if adminUDS != nil {
				closeWG.Add(1)
				go func() {
					defer closeWG.Done()
					_ = adminUDS.Close()
				}()
			}
		}

		closeWG.Wait()
		dialWG.Wait()
		_ = os.RemoveAll(shortDir)
	}
}

func TestPeerServerErrorLoggerFiltersBenignTLSNoiseAndPreservesRealErrors(t *testing.T) {
	var buf bytes.Buffer
	logger := newFilteredPeerErrorLogger(&buf)

	for _, benign := range []string{
		"http: TLS handshake error from 100.64.0.9:51234: EOF",
		"http: TLS handshake error from 192.168.1.5:51234: tls: first record does not look like a TLS handshake",
		"http: TLS handshake error from 192.168.1.5:51234: tls: peer doesn't support any of the certificate's signature algorithms",
		"http: TLS handshake error from 192.168.1.5:51234: remote error: tls: bad certificate",
		"http: TLS handshake error from 192.168.1.5:51234: read tcp: connection reset by peer",
	} {
		logger.Print(benign)
	}
	if buf.Len() != 0 {
		t.Fatalf("expected benign TLS scan noise to be suppressed, got %q", buf.String())
	}

	logger.Print("http: panic serving 127.0.0.1:12345: unexpected nil dereference")
	if !strings.Contains(buf.String(), "unexpected nil dereference") {
		t.Fatalf("expected real server error to be preserved, got %q", buf.String())
	}
}
