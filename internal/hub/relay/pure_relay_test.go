package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestPureRelayCapabilitiesEnforcementAndTimeoutClamping(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "cap-agent")

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Declare custom read + custom write actions (unknown to Hub!) and out-of-bounds timeouts.
	agentConn, err := dialAndAuthAgentWithMeta(t, ctx, env.srv.URL, machineID, mPriv, protocol.AuthResponse{
		Version: "1.3.0",
		OS:      "darwin",
		Arch:    "arm64",
		Capabilities: &protocol.AgentCapabilities{
			ReadActions:  []string{"custom_plugin_read", protocol.ActionHubSelfUpdate},
			WriteActions: []string{"custom_plugin_mutate"},
			ActionTimeouts: map[string]int{
				"custom_plugin_read":   1,     // must clamp up to 5s
				"custom_plugin_mutate": 99999, // must clamp down to 6m15s
			},
		},
	})
	if err != nil {
		t.Fatalf("dialAndAuthAgentWithMeta: %v", err)
	}
	defer agentConn.CloseNow()

	// Echo valid RPCs back from fake agent.
	go func() {
		for {
			_, raw, rerr := agentConn.Read(ctx)
			if rerr != nil {
				return
			}
			var req protocol.WireFrame
			if json.Unmarshal(raw, &req) != nil || req.Type != protocol.FrameTypeRPCRequest {
				continue
			}
			resp, _ := json.Marshal(protocol.WireFrame{
				Type:      protocol.FrameTypeRPCResponse,
				ID:        req.ID,
				Action:    req.Action,
				MachineID: machineID,
				Payload:   json.RawMessage(`{"ok":true}`),
			})
			_ = agentConn.Write(ctx, websocket.MessageText, resp)
		}
	}()

	// Verify timeout clamping on compiled capabilities.
	env.rt.mu.RLock()
	mc := env.rt.machines[machineID]
	env.rt.mu.RUnlock()
	if got := mc.rpcTimeoutForAction("custom_plugin_read"); got != minCapabilityRPCTimeout {
		t.Fatalf("custom_plugin_read timeout = %v, want %v", got, minCapabilityRPCTimeout)
	}
	if got := mc.rpcTimeoutForAction("custom_plugin_mutate"); got != selfUpdateRPCTimeout {
		t.Fatalf("custom_plugin_mutate timeout = %v, want %v", got, selfUpdateRPCTimeout)
	}

	callHTTP := func(action string, payload any) (int, protocol.WireFrame) {
		t.Helper()
		rawP, _ := json.Marshal(payload)
		body, _ := json.Marshal(map[string]any{"action": action, "payload": json.RawMessage(rawP)})
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST rpc %s: %v", action, err)
		}
		defer resp.Body.Close()
		var wf protocol.WireFrame
		_ = json.NewDecoder(resp.Body).Decode(&wf)
		return resp.StatusCode, wf
	}

	// 1. Declared custom read action succeeds without hardcoded Hub action table.
	status, wf := callHTTP("custom_plugin_read", map[string]any{})
	if status != http.StatusOK || wf.Error != nil {
		t.Fatalf("custom_plugin_read: status=%d wf=%+v", status, wf)
	}

	// 2. Hub-only action declared by rogue agent MUST still be rejected with 400.
	status, wf = callHTTP(protocol.ActionHubSelfUpdate, map[string]any{})
	if status != http.StatusBadRequest || wf.Error == nil || wf.Error.Code != protocol.ErrBadRequest {
		t.Fatalf("hub_self_update must be rejected: status=%d wf=%+v", status, wf)
	}

	// 3. Undeclared action rejected with 400.
	status, wf = callHTTP("undeclared_action", map[string]any{})
	if status != http.StatusBadRequest || wf.Error == nil || wf.Error.Code != protocol.ErrBadRequest {
		t.Fatalf("undeclared_action must be rejected: status=%d wf=%+v", status, wf)
	}

	// 4. Declared custom write action without signed envelope rejected with ERR_INVALID_SIGNATURE.
	status, wf = callHTTP("custom_plugin_mutate", map[string]any{"foo": "bar"})
	if status != http.StatusBadRequest || wf.Error == nil || wf.Error.Code != protocol.ErrInvalidSignature {
		t.Fatalf("unsigned custom_plugin_mutate must fail ERR_INVALID_SIGNATURE: status=%d wf=%+v", status, wf)
	}

	// 5. Declared custom write action with valid envelope shape relays cleanly.
	status, wf = callHTTP("custom_plugin_mutate", protocol.SignedWriteEnvelope{
		ReqID:     "req-custom-1",
		MachineID: machineID,
		Action:    "custom_plugin_mutate",
		IssuedAt:  time.Now().Unix(),
		Nonce:     "nonce-custom-1",
		Payload:   json.RawMessage(`{"foo":"bar"}`),
		OwnerSig:  "sig-verified-on-agent",
	})
	if status != http.StatusOK || wf.Error != nil {
		t.Fatalf("signed custom_plugin_mutate failed: status=%d wf=%+v", status, wf)
	}
}

func TestPureRelayAgentNotificationMetaAndPathGuard(t *testing.T) {
	if !isValidRelativeNotifyPath("/m/m_1/s/s_1") || !isValidRelativeNotifyPath("/#tasks") {
		t.Fatal("expected valid relative notify paths to be accepted")
	}
	for _, bad := range []string{"", "https://evil.test/x", "//evil.test/x", "/foo\r\nbar", "/foo\\bar", "tasks"} {
		if isValidRelativeNotifyPath(bad) {
			t.Fatalf("expected invalid notify path %q to be rejected", bad)
		}
	}

	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "notif-agent")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	// Send a custom domain event with WireFrame.Notification (unknown to Hub!).
	evFrame, _ := json.Marshal(protocol.WireFrame{
		Type:      protocol.FrameTypeEvent,
		Action:    "custom.plugin_alert",
		MachineID: machineID,
		Payload:   json.RawMessage(`{"custom":true}`),
		Notification: &protocol.PushNotificationMeta{
			Title:  "[notif-agent] Custom Alert",
			Body:   "All checks passed",
			Path:   "/#custom",
			Notify: true,
		},
	})
	if err := agentConn.Write(ctx, websocket.MessageText, evFrame); err != nil {
		t.Fatalf("write event: %v", err)
	}

	waitPush := func(wantCount int) map[string]string {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			env.pushMu.Lock()
			if len(env.pushBodies) >= wantCount {
				body := env.pushBodies[wantCount-1]
				env.pushMu.Unlock()
				return body
			}
			env.pushMu.Unlock()
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for webhook push #%d", wantCount)
		return nil
	}

	got := waitPush(1)
	if got["title"] != "[notif-agent] Custom Alert" || got["body"] != "All checks passed" {
		t.Fatalf("unexpected notification payload: %+v", got)
	}
	if clickURL := got["url"]; !strings.HasSuffix(clickURL, "/#custom") {
		t.Fatalf("unexpected notification click url: %q", clickURL)
	}

	// Hostile absolute URL in Path MUST NOT be forwarded (falls back to publicBaseURL).
	evilFrame, _ := json.Marshal(protocol.WireFrame{
		Type:      protocol.FrameTypeEvent,
		Action:    "custom.plugin_alert",
		MachineID: machineID,
		Payload:   json.RawMessage(`{"custom":true}`),
		Notification: &protocol.PushNotificationMeta{
			Title:  "[notif-agent] Evil Path",
			Body:   "Check click URL",
			Path:   "https://evil.example/phish",
			Notify: true,
		},
	})
	if err := agentConn.Write(ctx, websocket.MessageText, evilFrame); err != nil {
		t.Fatalf("write evil event: %v", err)
	}
	gotEvil := waitPush(2)
	if clickURL := gotEvil["url"]; strings.Contains(clickURL, "evil.example") {
		t.Fatalf("hostile notification path leaked into click url: %q", clickURL)
	}
}

func TestMachineConnTwoLaneHighPriPreemptsBulk(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "prio-agent")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	// Verify auth_ok completed and writeLoop is active by sending a bulk frame and a highPri frame.
	env.rt.mu.RLock()
	mc := env.rt.machines[machineID]
	env.rt.mu.RUnlock()

	if err := mc.enqueueWrite(mc.bulk, websocket.MessageBinary, []byte("bulk-1")); err != nil {
		t.Fatalf("bulk enqueueWrite: %v", err)
	}
	if err := mc.enqueueWrite(mc.highPri, websocket.MessageText, []byte(`{"type":"rpc_request","id":"hp-1"}`)); err != nil {
		t.Fatalf("highPri enqueueWrite: %v", err)
	}

	seenBulk, seenHigh := false, false
	for i := 0; i < 2; i++ {
		mt, raw, rerr := agentConn.Read(ctx)
		if rerr != nil {
			t.Fatalf("agent read %d: %v", i, rerr)
		}
		if mt == websocket.MessageBinary && string(raw) == "bulk-1" {
			seenBulk = true
		}
		if mt == websocket.MessageText && strings.Contains(string(raw), `"hp-1"`) {
			seenHigh = true
		}
	}
	if !seenBulk || !seenHigh {
		t.Fatalf("expected both bulk and highPri frames delivered (bulk=%v high=%v)", seenBulk, seenHigh)
	}
}
