package client

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func captureStdLog(t *testing.T) *syncLogBuffer {
	t.Helper()
	buf := &syncLogBuffer{}
	origOut := log.Writer()
	origFlags := log.Flags()
	log.SetOutput(buf)
	t.Cleanup(func() {
		log.SetOutput(origOut)
		log.SetFlags(origFlags)
	})
	return buf
}

func waitForLogSubstring(t *testing.T, buf *syncLogBuffer, substr string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if strings.Contains(buf.String(), substr) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for log substring %q; logs:\n%s", substr, buf.String())
}

func waitForActiveConn(t *testing.T, tc *TunnelClient, timeout time.Duration) *activeConn {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		tc.mu.Lock()
		ac := tc.active
		tc.mu.Unlock()
		if ac != nil {
			return ac
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for TunnelClient active connection")
	return nil
}

func TestTunnelHeartbeatToleratesMissedPingsAndDisconnectsOnThreshold(t *testing.T) {
	t.Run("tolerates_two_missed_pings_then_recovers_on_pong", func(t *testing.T) {
		logBuf := captureStdLog(t)

		const machineID = "m_hb_recover"
		cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
		srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		cfg.HubURL = srv.URL

		g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
		if err != nil {
			t.Fatalf("guard.New: %v", err)
		}
		tc := NewTunnelClient(cfg, mPriv, g, nil)
		tc.RegisterRead(protocol.ActionReadMessages, 0, func(_ context.Context, _ json.RawMessage) (any, *protocol.RPCError) {
			return map[string]any{"messages": []protocol.ContentMessage{{Seq: 1, Role: "assistant", Markdown: "pong-recovered", Timestamp: 1}}}, nil
		})
		tc.pingIntervalOverride = 60 * time.Millisecond
		tc.pingTimeoutOverride = 45 * time.Millisecond
		tc.maxMissedPingsOverride = 3
		tc.initialBackoffOverride = 20 * time.Millisecond

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		runDone := make(chan error, 1)
		go func() { runDone <- tc.Run(ctx) }()

		var mac *mockAgentConn
		select {
		case mac = <-acceptedCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for initial connection")
		}
		defer close(mac.done)

		initialActive := waitForActiveConn(t, tc, 2*time.Second)

		// Do not call mac.conn.Read yet, so peer answers zero Pongs.
		// Wait until 2 consecutive pong timeouts have been observed.
		waitForLogSubstring(t, logBuf, "heartbeat pong timeout (2/3)", 3*time.Second)

		// Connection must still be the exact same activeConn after 2 missed pings.
		tc.mu.Lock()
		stillSame := tc.active == initialActive
		tc.mu.Unlock()
		if !stillSame {
			t.Fatalf("expected tunnel to stay alive after 2/3 missed pings; logs:\n%s", logBuf.String())
		}

		// Now resume reading on peer so Pong replies work again and verify RPC succeeds on the same conn.
		respCh := make(chan protocol.WireFrame, 2)
		readCtx, readCancel := context.WithCancel(ctx)
		defer readCancel()
		go func() {
			for {
				_, raw, rErr := mac.conn.Read(readCtx)
				if rErr != nil {
					return
				}
				var wf protocol.WireFrame
				if json.Unmarshal(raw, &wf) == nil && wf.Type == protocol.FrameTypeRPCResponse {
					select {
					case respCh <- wf:
					default:
					}
				}
			}
		}()

		// Stay alive across multiple healthy heartbeat intervals after recovery.
		time.Sleep(180 * time.Millisecond)

		reqBytes, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      "req-after-2-misses",
			Action:  protocol.ActionReadMessages,
			Payload: json.RawMessage(`{"agent":"codex","session_id":"s1"}`),
		})
		if err := mac.conn.Write(ctx, websocket.MessageText, reqBytes); err != nil {
			t.Fatalf("write RPC after recovery: %v", err)
		}
		select {
		case resp := <-respCh:
			if resp.ID != "req-after-2-misses" || resp.Error != nil || !strings.Contains(string(resp.Payload), "pong-recovered") {
				t.Fatalf("unexpected recovery RPC response: %+v", resp)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for recovery RPC response")
		}

		tc.mu.Lock()
		afterActive := tc.active
		tc.mu.Unlock()
		if afterActive != initialActive {
			t.Fatalf("expected exact same activeConn after recovery")
		}
		select {
		case <-acceptedCh:
			t.Fatalf("unexpected reconnect occurred during 2-miss tolerance window")
		default:
		}

		cancel()
		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("TunnelClient.Run did not exit cleanly")
		}
	})

	t.Run("business_frame_resets_missed_pings", func(t *testing.T) {
		logBuf := captureStdLog(t)

		const machineID = "m_hb_activity"
		cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
		srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		cfg.HubURL = srv.URL

		g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
		if err != nil {
			t.Fatalf("guard.New: %v", err)
		}
		tc := NewTunnelClient(cfg, mPriv, g, nil)
		tc.pingIntervalOverride = 60 * time.Millisecond
		tc.pingTimeoutOverride = 45 * time.Millisecond
		tc.maxMissedPingsOverride = 3
		tc.initialBackoffOverride = 20 * time.Millisecond

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		runDone := make(chan error, 1)
		go func() { runDone <- tc.Run(ctx) }()

		var mac *mockAgentConn
		select {
		case mac = <-acceptedCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for initial connection")
		}
		defer close(mac.done)

		initialActive := waitForActiveConn(t, tc, 2*time.Second)

		// Peer never calls Read (so zero Pongs are sent), wait until 1st ping times out.
		waitForLogSubstring(t, logBuf, "heartbeat pong timeout (1/3)", 3*time.Second)

		// Now send lightweight non-RPC frames periodically without ever replying to Pong.
		// Receiving frames must continuously reset missedPings and keep the tunnel alive
		// well beyond 3x (pingInterval + pingTimeout).
		keepaliveBytes, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeEvent, Action: "noop"})
		for i := 0; i < 12; i++ {
			if err := mac.conn.Write(ctx, websocket.MessageText, keepaliveBytes); err != nil {
				t.Fatalf("write business frame %d failed: %v", i, err)
			}
			time.Sleep(30 * time.Millisecond)
		}

		tc.mu.Lock()
		afterActive := tc.active
		tc.mu.Unlock()
		if afterActive != initialActive {
			t.Fatalf("expected active business frames to prevent heartbeat disconnect; logs:\n%s", logBuf.String())
		}
		select {
		case <-acceptedCh:
			t.Fatalf("unexpected reconnect despite active incoming frames")
		default:
		}

		cancel()
		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("TunnelClient.Run did not exit cleanly")
		}
	})

	t.Run("disconnects_on_third_consecutive_missed_ping_with_clear_reason", func(t *testing.T) {
		logBuf := captureStdLog(t)

		const machineID = "m_hb_disconnect"
		cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
		srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		cfg.HubURL = srv.URL

		g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
		if err != nil {
			t.Fatalf("guard.New: %v", err)
		}
		tc := NewTunnelClient(cfg, mPriv, g, nil)
		tc.pingIntervalOverride = 45 * time.Millisecond
		tc.pingTimeoutOverride = 35 * time.Millisecond
		tc.maxMissedPingsOverride = 3
		tc.initialBackoffOverride = 20 * time.Millisecond

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		runDone := make(chan error, 1)
		go func() { runDone <- tc.Run(ctx) }()

		var mac1 *mockAgentConn
		select {
		case mac1 = <-acceptedCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for connection #1")
		}
		defer close(mac1.done)

		// Peer neither reads (no Pong) nor writes (no business frames):
		// connection must disconnect on the 3rd missed ping and reconnect as connection #2.
		var mac2 *mockAgentConn
		select {
		case mac2 = <-acceptedCh:
		case <-time.After(4 * time.Second):
			t.Fatalf("expected reconnect after 3 consecutive missed pings; logs:\n%s", logBuf.String())
		}
		defer close(mac2.done)

		logs := logBuf.String()
		if !strings.Contains(logs, "heartbeat pong timeout (1/3)") || !strings.Contains(logs, "heartbeat pong timeout (2/3)") {
			t.Fatalf("expected 1/3 and 2/3 warning logs before disconnect; logs:\n%s", logs)
		}
		if !strings.Contains(logs, "agent-server disconnected (heartbeat timeout after 3 missed pings)") {
			t.Fatalf("expected clear heartbeat timeout disconnect reason; logs:\n%s", logs)
		}
		if strings.Contains(logs, "use of closed network connection") {
			t.Fatalf("expected real close reason instead of generic closed-conn error; logs:\n%s", logs)
		}

		cancel()
		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("TunnelClient.Run did not exit cleanly")
		}
	})
}

func TestTunnelJitteredBackoffBounded(t *testing.T) {
	if maxBackoff != 10*time.Second {
		t.Fatalf("maxBackoff = %v, want 10s", maxBackoff)
	}
	if got := jitteredBackoff(2*time.Second, false); got != 2*time.Second {
		t.Fatalf("deterministic jitteredBackoff(2s, false) = %v, want 2s", got)
	}
	if got := jitteredBackoff(0, true); got != 0 {
		t.Fatalf("jitteredBackoff(0, true) = %v, want 0", got)
	}

	for _, base := range []time.Duration{initialBackoff, 4 * time.Second, maxBackoff} {
		minWant := time.Duration(float64(base) * 0.8)
		maxWant := time.Duration(float64(base) * 1.2)
		distinct := make(map[time.Duration]struct{})
		for i := 0; i < 500; i++ {
			d := jitteredBackoff(base, true)
			if d < minWant || d > maxWant {
				t.Fatalf("jitteredBackoff(%v, true) = %v outside [%v, %v]", base, d, minWant, maxWant)
			}
			distinct[d] = struct{}{}
		}
		if len(distinct) < 10 {
			t.Fatalf("expected random spread for jitteredBackoff(%v, true), got only %d distinct values", base, len(distinct))
		}
	}
}
