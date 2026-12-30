package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestEmitEventFanOutNonBlockingAcrossSlowPeerAndHub(t *testing.T) {
	const machineID = "m_fanout_test"
	cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
	hubSrv, hubAccepted := newMockAgentWSServer(t, machineID, mPub, nil)
	cfg.HubURL = hubSrv.URL

	g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := NewTunnelClient(cfg, mPriv, g, nil)
	tc.pingIntervalOverride = 30 * time.Second

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. Connect Hub tunnel and wait until TunnelClient finishes reading auth_ok
	// and publishes tc.active so early EmitEvent calls are never dropped for Hub.
	hubRunDone := make(chan error, 1)
	go func() { hubRunDone <- tc.Run(ctx) }()
	hubConn := <-hubAccepted
	defer func() {
		_ = hubConn.conn.CloseNow()
		close(hubConn.done)
	}()
	_ = waitForActiveConn(t, tc, 3*time.Second)

	// 2. Host an HTTP test server that hands accepted WebSockets directly into tc.ServePeerConn.
	peerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctrlID := r.URL.Query().Get("ctrl")
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = tc.ServePeerConn(ctx, ctrlID, c, nil)
	}))
	defer peerSrv.Close()

	dialPeer := func(ctrlID string) *websocket.Conn {
		wsURL := "ws" + strings.TrimPrefix(peerSrv.URL, "http") + "?ctrl=" + ctrlID
		c, _, err := websocket.Dial(ctx, wsURL, nil)
		if err != nil {
			t.Fatalf("dial peer %s: %v", ctrlID, err)
		}
		return c
	}

	slowPeer := dialPeer("ctrl-slow")
	defer slowPeer.CloseNow()
	fastPeer := dialPeer("ctrl-fast")
	defer fastPeer.CloseNow()

	// Wait for both peers to register on TunnelClient.
	deadline := time.Now().Add(3 * time.Second)
	for tc.ConnectedPeerCount() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 connected peers, got %d", tc.ConnectedPeerCount())
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Pause ctrl-slow's writer completely so its bounded 128-frame highPri queue saturates.
	gateCh := make(chan struct{})
	tc.mu.Lock()
	var slowSession *peerSession
	for ps := range tc.peerConns {
		if ps.controllerID == "ctrl-slow" {
			slowSession = ps
			break
		}
	}
	tc.mu.Unlock()
	if slowSession == nil {
		t.Fatalf("ctrl-slow session not found")
	}
	slowSession.ac.writeGate.Store(&gateCh)
	defer close(gateCh)

	// Emit in two deterministic batches so hub & ctrl-fast stay strictly below
	// highPriWriteQueueSize (128) even on a slow 1-vCPU -race CI runner, while
	// ctrl-slow (blocked on writeGate) overflows 128 and drops excess frames
	// without ever blocking EmitEvent or delaying hub / ctrl-fast.
	const (
		batch1      = 100
		batch2      = 60
		totalEvents = batch1 + batch2
	)
	readBatch := func(name string, conn *websocket.Conn, want int) error {
		rctx, rcancel := context.WithTimeout(ctx, 5*time.Second)
		defer rcancel()
		got := 0
		for got < want {
			_, raw, err := conn.Read(rctx)
			if err != nil {
				return err
			}
			var f protocol.WireFrame
			if json.Unmarshal(raw, &f) == nil && f.Type == protocol.FrameTypeEvent && f.Action == "test.burst" {
				got++
			}
		}
		return nil
	}

	drainBoth := func(label string, count int) {
		t.Helper()
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			if err := readBatch("hub/"+label, hubConn.conn, count); err != nil {
				t.Errorf("hub %s read failed: %v", label, err)
			}
		}()
		go func() {
			defer wg.Done()
			if err := readBatch("ctrl-fast/"+label, fastPeer, count); err != nil {
				t.Errorf("ctrl-fast %s read failed: %v", label, err)
			}
		}()
		wg.Wait()
	}

	start := time.Now()
	for i := 0; i < batch1; i++ {
		if err := tc.EmitEvent(ctx, "test.burst", map[string]int{"seq": i}); err != nil {
			t.Fatalf("EmitEvent batch1 %d failed: %v", i, err)
		}
	}
	drainBoth("batch1", batch1)

	for i := batch1; i < totalEvents; i++ {
		if err := tc.EmitEvent(ctx, "test.burst", map[string]int{"seq": i}); err != nil {
			t.Fatalf("EmitEvent batch2 %d failed: %v", i, err)
		}
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("EmitEvent stalled on slow peer: took %s", elapsed)
	}
	drainBoth("batch2", batch2)

	// Disconnect ctrl-slow immediately; ctrl-fast remains connected.
	if n := tc.DisconnectController("ctrl-slow"); n != 1 {
		t.Fatalf("expected DisconnectController(ctrl-slow) = 1, got %d", n)
	}
	if tc.ConnectedPeerCount() != 1 {
		t.Fatalf("expected 1 remaining peer after disconnect, got %d", tc.ConnectedPeerCount())
	}

	cancel()
	<-hubRunDone
}
