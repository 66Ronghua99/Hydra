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

	// 1. Connect Hub tunnel.
	hubRunDone := make(chan error, 1)
	go func() { hubRunDone <- tc.Run(ctx) }()
	hubConn := <-hubAccepted
	defer func() {
		_ = hubConn.conn.CloseNow()
		close(hubConn.done)
	}()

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

	// Emit more events than highPriWriteQueueSize (128) and verify EmitEvent never blocks
	// and both Hub + ctrl-fast receive every single event.
	const totalEvents = highPriWriteQueueSize + 20
	var hubGot, fastGot int
	var readWG sync.WaitGroup
	readWG.Add(2)

	readAllEvents := func(name string, conn *websocket.Conn, out *int) {
		defer readWG.Done()
		rctx, rcancel := context.WithTimeout(ctx, 5*time.Second)
		defer rcancel()
		for *out < totalEvents {
			_, raw, err := conn.Read(rctx)
			if err != nil {
				t.Errorf("%s read failed at %d/%d: %v", name, *out, totalEvents, err)
				return
			}
			var f protocol.WireFrame
			if json.Unmarshal(raw, &f) == nil && f.Type == protocol.FrameTypeEvent && f.Action == "test.burst" {
				*out++
			}
		}
	}
	go readAllEvents("hub", hubConn.conn, &hubGot)
	go readAllEvents("ctrl-fast", fastPeer, &fastGot)

	start := time.Now()
	for i := 0; i < totalEvents; i++ {
		if err := tc.EmitEvent(ctx, "test.burst", map[string]int{"seq": i}); err != nil {
			t.Fatalf("EmitEvent %d failed: %v", i, err)
		}
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("EmitEvent stalled on slow peer: took %s", elapsed)
	}

	readWG.Wait()
	if hubGot != totalEvents || fastGot != totalEvents {
		t.Fatalf("expected %d events on both hub (%d) and fastPeer (%d)", totalEvents, hubGot, fastGot)
	}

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
