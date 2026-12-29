package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

type relayLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *relayLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *relayLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func captureRelayStdLog(t *testing.T) *relayLogBuffer {
	t.Helper()
	buf := &relayLogBuffer{}
	origOut := log.Writer()
	origFlags := log.Flags()
	log.SetOutput(buf)
	t.Cleanup(func() {
		log.SetOutput(origOut)
		log.SetFlags(origFlags)
	})
	return buf
}

func waitForRelayLog(t *testing.T, buf *relayLogBuffer, substr string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if strings.Contains(buf.String(), substr) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for hub log %q; logs:\n%s", substr, buf.String())
}

func waitForMachineOnlineState(t *testing.T, rt *Router, machineID string, wantOnline bool, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		_, online := rt.ListMachineRuntimeMeta()[machineID]
		if online == wantOnline {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for machine %s online=%v", machineID, wantOnline)
}

func TestAgentWSHeartbeatToleratesMissedPingsAndLogsClearReason(t *testing.T) {
	t.Run("tolerates_two_missed_pings_then_recovers_on_pong", func(t *testing.T) {
		logBuf := captureRelayStdLog(t)
		env := newTestHubEnv(t)
		env.rt.wsPingIntervalOverride = 60 * time.Millisecond
		env.rt.wsPingTimeoutOverride = 45 * time.Millisecond
		env.rt.wsMaxMissedPingsOverride = 3

		cookies := env.loginOwner(t)
		machineID, _, mPriv := env.enrollMachine(t, cookies, "weak-net-linux")

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent: %v", err)
		}
		defer agentConn.CloseNow()

		// Pause reading on agentConn so zero Pongs are sent for 2 consecutive pings.
		waitForRelayLog(t, logBuf, "agent ping timeout (2/3)", 3*time.Second)

		if _, online := env.rt.ListMachineRuntimeMeta()[machineID]; !online {
			t.Fatalf("expected machine to stay online after 2/3 missed pings; logs:\n%s", logBuf.String())
		}

		// Resume reading on agentConn so Pong replies resume and handle an RPC.
		go func() {
			for {
				_, raw, rErr := agentConn.Read(ctx)
				if rErr != nil {
					return
				}
				var req protocol.WireFrame
				if json.Unmarshal(raw, &req) != nil || req.Type != protocol.FrameTypeRPCRequest {
					continue
				}
				respBytes, _ := json.Marshal(protocol.WireFrame{
					Type:      protocol.FrameTypeRPCResponse,
					ID:        req.ID,
					Action:    req.Action,
					MachineID: machineID,
					Payload:   json.RawMessage(`{"ok":true}`),
				})
				_ = agentConn.Write(ctx, websocket.MessageText, respBytes)
			}
		}()

		time.Sleep(180 * time.Millisecond)
		if _, online := env.rt.ListMachineRuntimeMeta()[machineID]; !online {
			t.Fatalf("expected machine to remain online after Pong recovery; logs:\n%s", logBuf.String())
		}
		resp, err := env.rt.CallMachineRPC(ctx, machineID, protocol.ActionListSessions, json.RawMessage(`{}`))
		if err != nil || resp.Error != nil {
			t.Fatalf("CallMachineRPC after Pong recovery failed: resp=%+v err=%v", resp, err)
		}
	})

	t.Run("business_frame_resets_missed_pings", func(t *testing.T) {
		logBuf := captureRelayStdLog(t)
		env := newTestHubEnv(t)
		env.rt.wsPingIntervalOverride = 60 * time.Millisecond
		env.rt.wsPingTimeoutOverride = 45 * time.Millisecond
		env.rt.wsMaxMissedPingsOverride = 3

		cookies := env.loginOwner(t)
		machineID, _, mPriv := env.enrollMachine(t, cookies, "active-stream-linux")

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent: %v", err)
		}
		defer agentConn.CloseNow()

		// Wait for 1st missed ping (agent never calls Read so zero Pongs are sent).
		waitForRelayLog(t, logBuf, "agent ping timeout (1/3)", 3*time.Second)

		// Periodically send valid agent event frames without reading/replying Pong.
		evBytes, _ := json.Marshal(protocol.WireFrame{
			Type:      protocol.FrameTypeEvent,
			Action:    "session.updated",
			MachineID: machineID,
			Payload:   json.RawMessage(`{"session_id":"s1"}`),
		})
		for i := 0; i < 12; i++ {
			if err := agentConn.Write(ctx, websocket.MessageText, evBytes); err != nil {
				t.Fatalf("agent write event %d failed: %v", i, err)
			}
			time.Sleep(30 * time.Millisecond)
		}

		if _, online := env.rt.ListMachineRuntimeMeta()[machineID]; !online {
			t.Fatalf("expected active business frames to keep agent online; logs:\n%s", logBuf.String())
		}
		if strings.Contains(logBuf.String(), "agent disconnected") {
			t.Fatalf("unexpected disconnect log while agent was sending frames:\n%s", logBuf.String())
		}
	})

	t.Run("disconnects_on_third_consecutive_missed_ping_with_sanitized_logs", func(t *testing.T) {
		logBuf := captureRelayStdLog(t)
		env := newTestHubEnv(t)
		env.rt.wsPingIntervalOverride = 45 * time.Millisecond
		env.rt.wsPingTimeoutOverride = 35 * time.Millisecond
		env.rt.wsMaxMissedPingsOverride = 3

		cookies := env.loginOwner(t)
		machineID, _, mPriv := env.enrollMachine(t, cookies, "silent-drop-linux")

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent: %v", err)
		}
		defer agentConn.CloseNow()

		// Neither reading nor writing: Hub must disconnect after 3 missed pings.
		waitForMachineOnlineState(t, env.rt, machineID, false, 4*time.Second)
		waitForRelayLog(t, logBuf, "reason=ping timeout after 3 missed pings", 2*time.Second)

		logs := logBuf.String()
		if !strings.Contains(logs, "hub relay: agent connected machine_id="+machineID+` name="silent-drop-linux"`) {
			t.Fatalf("missing agent connected log; logs:\n%s", logs)
		}
		if !strings.Contains(logs, "agent ping timeout (1/3)") || !strings.Contains(logs, "agent ping timeout (2/3)") {
			t.Fatalf("missing 1/3 and 2/3 ping timeout logs; logs:\n%s", logs)
		}
		if !strings.Contains(logs, "hub relay: agent disconnected machine_id="+machineID+` name="silent-drop-linux" reason=ping timeout after 3 missed pings`) {
			t.Fatalf("missing clear disconnect reason log; logs:\n%s", logs)
		}
		for _, forbidden := range []string{"actrl_pair_", "owner_sig", "signature", "nonce", "pubkey"} {
			if strings.Contains(strings.ToLower(logs), forbidden) {
				t.Fatalf("relay log leaked forbidden token %q:\n%s", forbidden, logs)
			}
		}
	})
}

func TestAgentWSRevokeAndReplaceDisconnectImmediately(t *testing.T) {
	t.Run("revoke_disconnects_immediately", func(t *testing.T) {
		logBuf := captureRelayStdLog(t)
		env := newTestHubEnv(t)
		// Very long heartbeat timers prove RevokeMachine is never delayed by tolerant heartbeats.
		env.rt.wsPingIntervalOverride = 30 * time.Second
		env.rt.wsPingTimeoutOverride = 30 * time.Second
		env.rt.wsMaxMissedPingsOverride = 5

		cookies := env.loginOwner(t)
		machineID, _, mPriv := env.enrollMachine(t, cookies, "revoke-fast-box")

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent: %v", err)
		}
		defer agentConn.CloseNow()

		readErrCh := make(chan error, 1)
		go func() {
			_, _, rErr := agentConn.Read(ctx)
			readErrCh <- rErr
		}()

		start := time.Now()
		req, _ := http.NewRequest(http.MethodDelete, env.srv.URL+"/api/machines/"+machineID, nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("DELETE /api/machines/%s: %v", machineID, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("revoke status = %d, want 200", resp.StatusCode)
		}

		select {
		case rErr := <-readErrCh:
			elapsed := time.Since(start)
			if elapsed > 500*time.Millisecond {
				t.Fatalf("RevokeMachine took too long to close agent WS: %v", elapsed)
			}
			if status := websocket.CloseStatus(rErr); status != websocket.StatusPolicyViolation {
				t.Fatalf("expected StatusPolicyViolation on revoke, got status=%v err=%v", status, rErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("agent WS did not close immediately on RevokeMachine")
		}

		if _, online := env.rt.ListMachineRuntimeMeta()[machineID]; online {
			t.Fatalf("revoked machine must be offline immediately")
		}
		waitForRelayLog(t, logBuf, "machine_id="+machineID+` name="revoke-fast-box" reason=revoked`, 2*time.Second)
	})

	t.Run("replace_disconnects_old_connection_immediately", func(t *testing.T) {
		logBuf := captureRelayStdLog(t)
		env := newTestHubEnv(t)
		env.rt.wsPingIntervalOverride = 30 * time.Second
		env.rt.wsPingTimeoutOverride = 30 * time.Second
		env.rt.wsMaxMissedPingsOverride = 5

		cookies := env.loginOwner(t)
		machineID, _, mPriv := env.enrollMachine(t, cookies, "replace-fast-box")

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		conn1, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent #1: %v", err)
		}
		defer conn1.CloseNow()

		conn1ErrCh := make(chan error, 1)
		go func() {
			_, _, rErr := conn1.Read(ctx)
			conn1ErrCh <- rErr
		}()

		start := time.Now()
		conn2, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent #2: %v", err)
		}
		defer conn2.CloseNow()

		select {
		case rErr := <-conn1ErrCh:
			elapsed := time.Since(start)
			if elapsed > 500*time.Millisecond {
				t.Fatalf("replacement took too long to close old agent WS: %v", elapsed)
			}
			if status := websocket.CloseStatus(rErr); status != websocket.StatusNormalClosure {
				t.Fatalf("expected StatusNormalClosure on replacement, got status=%v err=%v", status, rErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("old agent WS did not close immediately on replacement")
		}

		waitForRelayLog(t, logBuf, "machine_id="+machineID+` name="replace-fast-box" reason=replaced`, 2*time.Second)
		if _, online := env.rt.ListMachineRuntimeMeta()[machineID]; !online {
			t.Fatalf("replacement connection #2 must remain online")
		}
	})
}
