package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestIsKnownActionIncludesFileSearch(t *testing.T) {
	if !isMachineRelayAction(protocol.ActionFileSearch) {
		t.Fatalf("expected Hub router syntax gate to accept %q", protocol.ActionFileSearch)
	}
	if !isMachineRelayAction(protocol.ActionDismissError) {
		t.Fatalf("expected Hub router syntax gate to accept %q", protocol.ActionDismissError)
	}
	for _, invalid := range []string{"", "UPPER_CASE", "dotted.event", "bad action", strings.Repeat("a", 65)} {
		if isMachineRelayAction(invalid) {
			t.Fatalf("expected Hub router syntax gate to reject %q", invalid)
		}
	}
}

func TestIsKnownActionIncludesTaskHubActions(t *testing.T) {
	actions := []string{
		protocol.ActionListBots,
		protocol.ActionListTasks,
		protocol.ActionGetTaskDetail,
		protocol.ActionListWorktrees,
		protocol.ActionGetBotMemory,
		protocol.ActionGetTaskMetrics,
		protocol.ActionGetMachineSkillsStatus,
		protocol.ActionListTaskGroups,
		protocol.ActionGetTaskGroupDetail,
		protocol.ActionGetBotSchema,
		protocol.ActionCreateTask,
		protocol.ActionCancelTask,
		protocol.ActionRetryTask,
		protocol.ActionResumeTask,
		protocol.ActionResolveTaskAsk,
		protocol.ActionTrustBot,
		protocol.ActionSetBotEnabled,
		protocol.ActionInitBotPack,
		protocol.ActionCleanupWorktree,
		protocol.ActionSaveBotMemory,
		protocol.ActionArchiveTasks,
		protocol.ActionSyncMachineSkills,
		protocol.ActionUninstallMachineSkills,
		protocol.ActionCreateTaskGroup,
		protocol.ActionApproveTaskGroup,
		protocol.ActionUpdateTaskGroup,
		protocol.ActionCancelTaskGroup,
		protocol.ActionArchiveTaskGroup,
		protocol.ActionSelfUpdate,
	}
	for _, a := range actions {
		if !isMachineRelayAction(a) {
			t.Fatalf("expected Hub router syntax gate to accept %q", a)
		}
	}
	if isMachineRelayAction(protocol.ActionHubSelfUpdate) {
		t.Fatalf("expected Hub router gate to reject hub-only action %q on machine RPC", protocol.ActionHubSelfUpdate)
	}
}

func dialAndAuthAgentWithMeta(t *testing.T, ctx context.Context, srvURL, machineID string, priv ed25519.PrivateKey, meta protocol.AuthResponse) (*websocket.Conn, error) {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srvURL, "http") + "/ws/agent"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		return nil, err
	}

	_, rawChal, err := conn.Read(ctx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, err
	}
	var chalFrame protocol.WireFrame
	if err := json.Unmarshal(rawChal, &chalFrame); err != nil {
		_ = conn.CloseNow()
		return nil, err
	}
	var chal protocol.AuthChallenge
	if err := json.Unmarshal(chalFrame.Payload, &chal); err != nil {
		_ = conn.CloseNow()
		return nil, err
	}

	meta.MachineID = machineID
	meta.Nonce = chal.Nonce
	meta.Timestamp = chal.Timestamp
	meta.Signature = crypto.SignBytes(priv, crypto.ChallengeMessage(machineID, chal.Nonce, chal.Timestamp))

	arPayload, _ := json.Marshal(meta)
	arBytes, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthResponse, Payload: arPayload})
	if err := conn.Write(ctx, websocket.MessageText, arBytes); err != nil {
		_ = conn.CloseNow()
		return nil, err
	}

	_, rawOK, err := conn.Read(ctx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, err
	}
	var okFrame protocol.WireFrame
	if err := json.Unmarshal(rawOK, &okFrame); err != nil {
		_ = conn.CloseNow()
		return nil, err
	}
	if okFrame.Type != protocol.FrameTypeAuthOK || okFrame.MachineID != machineID {
		_ = conn.CloseNow()
		return nil, context.Canceled
	}
	return conn, nil
}

func TestHandshakeRuntimeMetaExposedInMemoryOnly(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "meta-box")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Report runtime metadata during handshake (including an oversized version string to test truncation).
	longVer := "v0.2.0-" + strings.Repeat("x", maxMachineMetaLen+50)
	agentConn, err := dialAndAuthAgentWithMeta(t, ctx, env.srv.URL, machineID, mPriv, protocol.AuthResponse{
		Version: longVer,
		Channel: "dev",
		Commit:  "5026a8b91234567890abcdef1234567890abcdef",
		OS:      "darwin",
		Arch:    "arm64",
		Mode:    "control",
	})
	if err != nil {
		t.Fatalf("dialAndAuthAgentWithMeta: %v", err)
	}

	listMachines := func() []protocol.MachineInfo {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines", nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET /api/machines: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/machines status=%d, want 200", resp.StatusCode)
		}
		var body struct {
			Machines []protocol.MachineInfo `json:"machines"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("decode machines: %v", err)
		}
		return body.Machines
	}

	machines := listMachines()
	if len(machines) != 1 {
		t.Fatalf("expected 1 machine, got %d", len(machines))
	}
	m := machines[0]
	if !m.Online || m.OS != "darwin" || m.Arch != "arm64" || m.Mode != "control" || m.Channel != "dev" || m.Commit != "5026a8b91234567890abcdef1234567890abcdef" {
		t.Fatalf("unexpected online MachineInfo metadata: %+v", m)
	}
	if len(m.Version) != maxMachineMetaLen {
		t.Fatalf("expected truncated Version len=%d, got %d", maxMachineMetaLen, len(m.Version))
	}

	// Verify ListMachineRuntimeMeta returns a thread-safe in-memory snapshot.
	runtimeMeta := env.rt.ListMachineRuntimeMeta()
	rm, ok := runtimeMeta[machineID]
	if !ok || !rm.Online || rm.OS != "darwin" || rm.Arch != "arm64" || rm.Channel != "dev" || rm.Mode != "control" {
		t.Fatalf("unexpected ListMachineRuntimeMeta entry: %+v (ok=%v)", rm, ok)
	}

	// Live mode change event updates in-memory mode without writing to SQLite.
	modePayload, _ := json.Marshal(map[string]any{"machine_id": machineID, "online": true, "mode": "readonly"})
	modeFrame, _ := json.Marshal(protocol.WireFrame{
		Type:      protocol.FrameTypeEvent,
		Action:    "machine.status",
		MachineID: machineID,
		Payload:   modePayload,
	})
	if err := agentConn.Write(ctx, websocket.MessageText, modeFrame); err != nil {
		t.Fatalf("write machine.status event: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if env.rt.ListMachineRuntimeMeta()[machineID].Mode == "readonly" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := env.rt.ListMachineRuntimeMeta()[machineID].Mode; got != "readonly" {
		t.Fatalf("expected in-memory mode=readonly after machine.status event, got %q", got)
	}

	// Verify Hub SQLite store never persisted handshake runtime metadata (OS remains enrolled "linux").
	rec, err := env.st.GetMachine(machineID)
	if err != nil || rec == nil {
		t.Fatalf("GetMachine(%s): %v", machineID, err)
	}
	if rec.OS != "linux" {
		t.Fatalf("expected Hub SQLite MachineRecord.OS to remain enrolled value \"linux\", got %q", rec.OS)
	}

	// Once agent disconnects, ephemeral metadata must disappear cleanly from /api/machines and ListMachineRuntimeMeta.
	_ = agentConn.CloseNow()
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(env.rt.ListMachineRuntimeMeta()) == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if len(env.rt.ListMachineRuntimeMeta()) != 0 {
		t.Fatalf("expected empty ListMachineRuntimeMeta after disconnect, got %+v", env.rt.ListMachineRuntimeMeta())
	}

	offlineMachines := listMachines()
	if len(offlineMachines) != 1 {
		t.Fatalf("expected 1 machine after disconnect, got %d", len(offlineMachines))
	}
	om := offlineMachines[0]
	if om.Online || om.Version != "" || om.Channel != "" || om.Commit != "" || om.Arch != "" || om.Mode != "" || om.OS != "linux" {
		t.Fatalf("expected offline machine to contain zero persisted runtime metadata, got %+v", om)
	}
}

func TestRouterCallMachineRPCAndBroadcastEvent(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, machinePriv := env.enrollMachine(t, cookies, "RPCBox")

	// Calling an offline machine returns ErrMachineOffline.
	if _, err := env.rt.CallMachineRPC(context.Background(), machineID, protocol.ActionSelfUpdate, json.RawMessage(`{}`)); err != ErrMachineOffline {
		t.Fatalf("expected ErrMachineOffline when disconnected, got %v", err)
	}

	// Connect agent WS and client WS.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, machinePriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer func() { _ = agentConn.CloseNow() }()

	// Wait for machine registration.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := env.rt.ListMachineRuntimeMeta()[machineID]; ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Agent loop responds to self_update RPC.
	agentErrCh := make(chan error, 1)
	go func() {
		_, raw, err := agentConn.Read(ctx)
		if err != nil {
			agentErrCh <- err
			return
		}
		var req protocol.WireFrame
		if err := json.Unmarshal(raw, &req); err != nil {
			agentErrCh <- err
			return
		}
		respBytes, _ := json.Marshal(protocol.WireFrame{
			Type:      protocol.FrameTypeRPCResponse,
			ID:        req.ID,
			Action:    req.Action,
			MachineID: machineID,
			Payload:   json.RawMessage(`{"status":"restarting","previous_version":"v0.1.0","target_version":"v0.2.0"}`),
		})
		agentErrCh <- agentConn.Write(ctx, websocket.MessageText, respBytes)
	}()

	frame, err := env.rt.CallMachineRPC(ctx, machineID, protocol.ActionSelfUpdate, json.RawMessage(`{"ok":true}`))
	if err != nil {
		t.Fatalf("CallMachineRPC: %v", err)
	}
	if err := <-agentErrCh; err != nil {
		t.Fatalf("agent responder: %v", err)
	}
	if frame.Error != nil || !strings.Contains(string(frame.Payload), `"restarting"`) {
		t.Fatalf("unexpected RPC response frame: %+v", frame)
	}

	// Connect client WS and verify BroadcastEvent delivers system.fleet_update frame.
	clientURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	hdr := http.Header{}
	for _, c := range cookies {
		hdr.Add("Cookie", c.String())
	}
	clientConn, _, err := websocket.Dial(ctx, clientURL, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		t.Fatalf("dial client WS: %v", err)
	}
	defer func() { _ = clientConn.CloseNow() }()

	// Wait until client is registered in Router.
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	delivered := env.rt.BroadcastEvent(protocol.EventFleetUpdateProgress, protocol.FleetUpdateSnapshot{
		RolloutID: "rollout_test",
		Channel:   "release",
		Version:   "v0.2.0",
		Status:    "running",
		Machines:  []protocol.FleetNodeProgress{},
	})
	if delivered != 1 {
		t.Fatalf("BroadcastEvent delivered=%d, want 1", delivered)
	}

	_, rawEvent, err := clientConn.Read(ctx)
	if err != nil {
		t.Fatalf("client read broadcast event: %v", err)
	}
	var evFrame protocol.WireFrame
	if err := json.Unmarshal(rawEvent, &evFrame); err != nil {
		t.Fatalf("unmarshal event frame: %v", err)
	}
	if evFrame.Type != protocol.FrameTypeEvent || evFrame.Action != protocol.EventFleetUpdateProgress {
		t.Fatalf("unexpected event frame: %+v", evFrame)
	}
	var snap protocol.FleetUpdateSnapshot
	if err := json.Unmarshal(evFrame.Payload, &snap); err != nil {
		t.Fatalf("unmarshal snapshot payload: %v", err)
	}
	if snap.RolloutID != "rollout_test" || snap.Version != "v0.2.0" {
		t.Fatalf("unexpected snapshot payload: %+v", snap)
	}
}

func dialAndAuthAgentWithOpts(
	t *testing.T,
	ctx context.Context,
	srvURL, machineID string,
	priv ed25519.PrivateKey,
	dialOpts *websocket.DialOptions,
) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srvURL, "http") + "/ws/agent"
	conn, resp, err := websocket.Dial(ctx, wsURL, dialOpts)
	if err != nil {
		return nil, resp, err
	}
	conn.SetReadLimit(agentReadLimit)

	_, rawChal, err := conn.Read(ctx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, resp, err
	}
	var chalFrame protocol.WireFrame
	if err := json.Unmarshal(rawChal, &chalFrame); err != nil {
		_ = conn.CloseNow()
		return nil, resp, err
	}
	var chal protocol.AuthChallenge
	if err := json.Unmarshal(chalFrame.Payload, &chal); err != nil {
		_ = conn.CloseNow()
		return nil, resp, err
	}

	sig := crypto.SignBytes(priv, crypto.ChallengeMessage(machineID, chal.Nonce, chal.Timestamp))
	arPayload, _ := json.Marshal(protocol.AuthResponse{
		MachineID: machineID,
		Nonce:     chal.Nonce,
		Timestamp: chal.Timestamp,
		Signature: sig,
	})
	arBytes, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthResponse, Payload: arPayload})
	if err := conn.Write(ctx, websocket.MessageText, arBytes); err != nil {
		_ = conn.CloseNow()
		return nil, resp, err
	}

	_, rawOK, err := conn.Read(ctx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, resp, err
	}
	var okFrame protocol.WireFrame
	if err := json.Unmarshal(rawOK, &okFrame); err != nil {
		_ = conn.CloseNow()
		return nil, resp, err
	}
	if okFrame.Type != protocol.FrameTypeAuthOK || okFrame.MachineID != machineID {
		_ = conn.CloseNow()
		return nil, resp, context.Canceled
	}
	return conn, resp, nil
}

func TestAgentWSCompressionLargePayloadHeartbeatAndBackwardCompat(t *testing.T) {
	if wsHandshakeTimeout != 20*time.Second ||
		wsPingInterval != 25*time.Second ||
		wsPingTimeout != 20*time.Second ||
		wsMaxMissedPings != 3 ||
		agentWriteTimeout != 45*time.Second ||
		streamSessionTimeout != 12*time.Second {
		t.Fatalf("unexpected hub relay timeout constants: handshake=%v pingInterval=%v pingTimeout=%v maxMissed=%d agentWrite=%v streamSession=%v",
			wsHandshakeTimeout, wsPingInterval, wsPingTimeout, wsMaxMissedPings, agentWriteTimeout, streamSessionTimeout)
	}

	// Build a ~280KB JSON payload resembling a large list_sessions_summary response.
	type sessionEntry struct {
		SessionID string `json:"session_id"`
		Title     string `json:"title"`
		Status    string `json:"status"`
	}
	entries := make([]sessionEntry, 1200)
	pad := strings.Repeat("compressible-hub-relay-payload-", 6)
	for i := range entries {
		entries[i] = sessionEntry{
			SessionID: fmt.Sprintf("sess-%04d", i),
			Title:     fmt.Sprintf("Task %d %s", i, pad),
			Status:    "idle",
		}
	}
	largePayload, err := json.Marshal(map[string]any{"sessions": entries})
	if err != nil {
		t.Fatalf("marshal large payload: %v", err)
	}
	if len(largePayload) < 260*1024 {
		t.Fatalf("expected test payload >= 260KB, got %d", len(largePayload))
	}

	runCase := func(t *testing.T, mode websocket.CompressionMode, wantDeflate bool) {
		env := newTestHubEnv(t)
		env.rt.wsPingIntervalOverride = 60 * time.Millisecond
		env.rt.wsPingTimeoutOverride = 500 * time.Millisecond

		cookies := env.loginOwner(t)
		machineID, _, mPriv := env.enrollMachine(t, cookies, "comp-agent")

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		agentConn, resp, err := dialAndAuthAgentWithOpts(t, ctx, env.srv.URL, machineID, mPriv, &websocket.DialOptions{
			CompressionMode: mode,
		})
		if err != nil {
			t.Fatalf("dialAndAuthAgentWithOpts: %v", err)
		}
		defer agentConn.CloseNow()

		ext := resp.Header.Get("Sec-WebSocket-Extensions")
		gotDeflate := strings.Contains(ext, "permessage-deflate")
		if gotDeflate != wantDeflate {
			t.Fatalf("Sec-WebSocket-Extensions=%q: got deflate=%v, want %v", ext, gotDeflate, wantDeflate)
		}
		if wantDeflate && (!strings.Contains(ext, "server_no_context_takeover") || !strings.Contains(ext, "client_no_context_takeover")) {
			t.Fatalf("expected no_context_takeover parameters in Sec-WebSocket-Extensions=%q", ext)
		}

		loopDone := make(chan error, 1)
		go func() {
			for {
				_, raw, rErr := agentConn.Read(ctx)
				if rErr != nil {
					loopDone <- rErr
					return
				}
				var req protocol.WireFrame
				if err := json.Unmarshal(raw, &req); err != nil || req.Type != protocol.FrameTypeRPCRequest {
					continue
				}
				respBytes, _ := json.Marshal(protocol.WireFrame{
					Type:      protocol.FrameTypeRPCResponse,
					ID:        req.ID,
					Action:    req.Action,
					MachineID: machineID,
					Payload:   largePayload,
				})
				if wErr := agentConn.Write(ctx, websocket.MessageText, respBytes); wErr != nil {
					loopDone <- wErr
					return
				}
			}
		}()

		doLargeRPC := func() {
			t.Helper()
			body, _ := json.Marshal(rpcHTTPRequest{
				Action:  protocol.ActionListSessions,
				Payload: json.RawMessage(`{}`),
			})
			req, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(body))
			for _, c := range cookies {
				req.AddCookie(c)
			}
			httpResp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("RPC request: %v", err)
			}
			defer httpResp.Body.Close()
			if httpResp.StatusCode != http.StatusOK {
				t.Fatalf("RPC status: got %d, want 200", httpResp.StatusCode)
			}
			var wf protocol.WireFrame
			if err := json.NewDecoder(httpResp.Body).Decode(&wf); err != nil {
				t.Fatalf("decode RPC response: %v", err)
			}
			if wf.Error != nil || !bytes.Equal(wf.Payload, largePayload) {
				t.Fatalf("large RPC payload mismatch: rpcErr=%+v gotLen=%d wantLen=%d", wf.Error, len(wf.Payload), len(largePayload))
			}
		}

		doLargeRPC()
		// Wait across multiple Hub heartbeat Ping/Pong cycles (60ms interval).
		time.Sleep(200 * time.Millisecond)
		doLargeRPC()

		select {
		case loopErr := <-loopDone:
			t.Fatalf("agent websocket unexpectedly closed during heartbeat/large-payload test: %v", loopErr)
		default:
		}
	}

	t.Run("compressed_no_context_takeover", func(t *testing.T) {
		runCase(t, websocket.CompressionNoContextTakeover, true)
	})
	t.Run("backward_compat_uncompressed_agent", func(t *testing.T) {
		runCase(t, websocket.CompressionDisabled, false)
	})
	t.Run("compressed_pre_auth_read_limit_still_enforced", func(t *testing.T) {
		env := newTestHubEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		wsURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/agent"
		conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		if err != nil {
			t.Fatalf("dial /ws/agent: %v", err)
		}
		defer conn.CloseNow()

		if _, _, err := conn.Read(ctx); err != nil {
			t.Fatalf("read challenge: %v", err)
		}
		// Highly compressible 8192-byte payload still exceeds 4096-byte decompressed pre-auth limit.
		oversized := bytes.Repeat([]byte("A"), 8192)
		_ = conn.Write(ctx, websocket.MessageText, oversized)
		if _, _, err := conn.Read(ctx); err == nil {
			t.Fatalf("expected compressed oversized pre-auth frame to be rejected")
		}
	})
}

func TestClientWSCompressionAndOriginEnforcement(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	clientWSURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	makeHeader := func(origin string) http.Header {
		h := http.Header{}
		for _, c := range cookies {
			h.Add("Cookie", c.Name+"="+c.Value)
		}
		if origin != "" {
			h.Set("Origin", origin)
		}
		return h
	}

	// 1. Cross-origin and malformed Origin headers must still be rejected (403) even with compression requested.
	for _, badOrigin := range []string{"https://evil.example", "://malformed-origin", "https://"} {
		conn, resp, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
			HTTPHeader:      makeHeader(badOrigin),
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		if err == nil {
			_ = conn.CloseNow()
			t.Fatalf("expected /ws/client with bad Origin %q to be rejected", badOrigin)
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			var code int
			if resp != nil {
				code = resp.StatusCode
			}
			t.Fatalf("expected 403 Forbidden for Origin %q, got %d (err=%v)", badOrigin, code, err)
		}
	}

	// 2. Valid same-origin client with CompressionNoContextTakeover negotiates permessage-deflate and receives large events.
	compConn, compResp, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
		HTTPHeader:      makeHeader(env.srv.URL),
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		t.Fatalf("dial compressed /ws/client: %v", err)
	}
	defer compConn.CloseNow()
	if ext := compResp.Header.Get("Sec-WebSocket-Extensions"); !strings.Contains(ext, "permessage-deflate") {
		t.Fatalf("expected /ws/client to negotiate permessage-deflate, got %q", ext)
	}

	// 3. Valid same-origin legacy client with CompressionDisabled works cleanly without permessage-deflate.
	plainConn, plainResp, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
		HTTPHeader:      makeHeader(env.srv.URL),
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		t.Fatalf("dial uncompressed /ws/client: %v", err)
	}
	defer plainConn.CloseNow()
	if ext := plainResp.Header.Get("Sec-WebSocket-Extensions"); strings.Contains(ext, "permessage-deflate") {
		t.Fatalf("expected uncompressed /ws/client not to negotiate permessage-deflate, got %q", ext)
	}

	// Wait for both clients to register.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Broadcast an event > 2KB (above the 512B permessage-deflate threshold) and verify both clients receive it intact.
	largeMarker := strings.Repeat("compressed-client-event-", 120)
	delivered := env.rt.BroadcastEvent("session.updated", map[string]any{"detail": largeMarker})
	if delivered != 2 {
		t.Fatalf("expected BroadcastEvent to deliver to 2 clients, got %d", delivered)
	}

	for name, c := range map[string]*websocket.Conn{"compressed": compConn, "uncompressed": plainConn} {
		_, raw, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("%s client read failed: %v", name, err)
		}
		var ev protocol.WireFrame
		if err := json.Unmarshal(raw, &ev); err != nil {
			t.Fatalf("%s client unmarshal failed: %v", name, err)
		}
		if ev.Action != "session.updated" || !strings.Contains(string(ev.Payload), largeMarker) {
			t.Fatalf("%s client received unexpected frame: action=%q payloadLen=%d", name, ev.Action, len(ev.Payload))
		}
	}
}

func TestNetworkConfigActionGatingAndRelay(t *testing.T) {
	if !isMachineRelayAction(protocol.ActionGetMachineNetworkConfig) {
		t.Fatalf("expected Hub router gate to accept %q", protocol.ActionGetMachineNetworkConfig)
	}
	if !isMachineRelayAction(protocol.ActionSetMachineNetworkConfig) {
		t.Fatalf("expected Hub router gate to accept %q", protocol.ActionSetMachineNetworkConfig)
	}
	if isMachineRelayAction(protocol.ActionSetHubNetworkConfig) {
		t.Fatalf("expected Hub router gate to reject hub-only action %q on machine RPC", protocol.ActionSetHubNetworkConfig)
	}

	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "net-box")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	var receivedSetPayload atomic.Value
	go func() {
		for {
			_, raw, err := agentConn.Read(ctx)
			if err != nil {
				return
			}
			var req protocol.WireFrame
			if err := json.Unmarshal(raw, &req); err != nil || req.Type != protocol.FrameTypeRPCRequest {
				continue
			}
			var respPayload json.RawMessage
			switch req.Action {
			case protocol.ActionGetMachineNetworkConfig:
				respPayload, _ = json.Marshal(protocol.NetworkAccelConfigView{
					Mode:            "direct",
					EffectiveSource: "default",
				})
			case protocol.ActionSetMachineNetworkConfig:
				receivedSetPayload.Store(string(req.Payload))
				var signedEnv protocol.SignedWriteEnvelope
				if err := json.Unmarshal(req.Payload, &signedEnv); err != nil {
					respPayload = json.RawMessage(`{"error":"bad envelope"}`)
				} else if canon, err := protocol.CanonicalWriteBytes(signedEnv); err == nil && crypto.VerifyBytes(env.ownerPub, canon, signedEnv.OwnerSig) {
					respPayload, _ = json.Marshal(protocol.NetworkAccelConfigView{
						Mode:                "proxy",
						ProxyURL:            "http://proxy.example.com:8080",
						HasProxyCredentials: true,
						ApplyToRuntimes:     true,
						EffectiveSource:     "config",
						UpdatedAt:           1796220200,
					})
				} else {
					respPayload = json.RawMessage(`{"error":"invalid signature"}`)
				}
			default:
				respPayload = json.RawMessage(`{}`)
			}
			respBytes, _ := json.Marshal(protocol.WireFrame{
				Type:      protocol.FrameTypeRPCResponse,
				ID:        req.ID,
				Action:    req.Action,
				MachineID: machineID,
				Payload:   respPayload,
			})
			if err := agentConn.Write(ctx, websocket.MessageText, respBytes); err != nil {
				return
			}
		}
	}()

	doRPC := func(body []byte) (*http.Response, protocol.WireFrame) {
		req, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(body))
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("rpc request: %v", err)
		}
		defer resp.Body.Close()
		var wf protocol.WireFrame
		_ = json.NewDecoder(resp.Body).Decode(&wf)
		return resp, wf
	}

	// 1. Hub-only action must be rejected by machine RPC router.
	hubOnlyBody, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionSetHubNetworkConfig,
		Payload: json.RawMessage(`{}`),
	})
	hubResp, hubFrame := doRPC(hubOnlyBody)
	if hubResp.StatusCode != http.StatusBadRequest || hubFrame.Error == nil || hubFrame.Error.Code != protocol.ErrBadRequest {
		t.Fatalf("expected 400 ERR_BAD_REQUEST for %s on machine RPC, got status=%d frame=%+v", protocol.ActionSetHubNetworkConfig, hubResp.StatusCode, hubFrame)
	}

	// 2. Read RPC get_machine_network_config succeeds without a signed envelope.
	getBody, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionGetMachineNetworkConfig,
		Payload: json.RawMessage(`{}`),
	})
	getResp, getFrame := doRPC(getBody)
	if getResp.StatusCode != http.StatusOK || getFrame.Error != nil {
		t.Fatalf("get_machine_network_config failed: status=%d frame=%+v", getResp.StatusCode, getFrame)
	}
	var gotView protocol.NetworkAccelConfigView
	if err := json.Unmarshal(getFrame.Payload, &gotView); err != nil {
		t.Fatalf("unmarshal get_machine_network_config payload: %v", err)
	}
	if gotView.Mode != "direct" || gotView.EffectiveSource != "default" {
		t.Fatalf("unexpected get_machine_network_config view: %+v", gotView)
	}

	// 3. Unsigned set_machine_network_config must be rejected with ERR_INVALID_SIGNATURE.
	unsignedBody, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionSetMachineNetworkConfig,
		Payload: json.RawMessage(`{"mode":"proxy","proxy_url":"http://proxy.example.com:8080","apply_to_runtimes":true}`),
	})
	unsignedResp, unsignedFrame := doRPC(unsignedBody)
	if unsignedResp.StatusCode != http.StatusBadRequest || unsignedFrame.Error == nil || unsignedFrame.Error.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected 400 ERR_INVALID_SIGNATURE for unsigned %s, got status=%d frame=%+v", protocol.ActionSetMachineNetworkConfig, unsignedResp.StatusCode, unsignedFrame)
	}

	// 4. Signed envelope with wrong machine_id or missing signature must be rejected.
	wrongMachineBody, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionSetMachineNetworkConfig,
		Payload: json.RawMessage(`{"req_id":"r1","machine_id":"m_other","action":"set_machine_network_config","issued_at":1796220200,"nonce":"n1","owner_sig":"sig","payload":{"mode":"direct","apply_to_runtimes":false}}`),
	})
	wrongResp, wrongFrame := doRPC(wrongMachineBody)
	if wrongResp.StatusCode != http.StatusBadRequest || wrongFrame.Error == nil || wrongFrame.Error.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected 400 ERR_INVALID_SIGNATURE for wrong machine_id, got status=%d frame=%+v", wrongResp.StatusCode, wrongFrame)
	}

	// 5. Valid signed set_machine_network_config is relayed verbatim without re-marshaling.
	payloadRaw := json.RawMessage(`{"proxy_url":"http://proxy.example.com:8080","apply_to_runtimes":true,"mode":"proxy"}`)
	signedEnv := protocol.SignedWriteEnvelope{
		ReqID:     "req-net-relay",
		MachineID: machineID,
		Action:    protocol.ActionSetMachineNetworkConfig,
		IssuedAt:  time.Now().Unix(),
		Nonce:     "nonce-net-relay",
		Payload:   payloadRaw,
	}
	canon, err := protocol.CanonicalWriteBytes(signedEnv)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes: %v", err)
	}
	signedEnv.OwnerSig = crypto.SignBytes(env.ownerPriv, canon)

	rawVerbatim := `{"owner_sig":"` + signedEnv.OwnerSig + `","nonce":"` + signedEnv.Nonce + `","issued_at":` +
		jsonNumber(signedEnv.IssuedAt) + `,"action":"` + protocol.ActionSetMachineNetworkConfig + `","machine_id":"` +
		machineID + `","req_id":"req-net-relay","payload":` + string(payloadRaw) + `}`
	setHTTPBody := []byte(`{"action":"` + protocol.ActionSetMachineNetworkConfig + `","payload":` + rawVerbatim + `}`)

	setResp, setFrame := doRPC(setHTTPBody)
	if setResp.StatusCode != http.StatusOK || setFrame.Error != nil {
		t.Fatalf("signed set_machine_network_config failed: status=%d frame=%+v", setResp.StatusCode, setFrame)
	}
	var updatedView protocol.NetworkAccelConfigView
	if err := json.Unmarshal(setFrame.Payload, &updatedView); err != nil {
		t.Fatalf("unmarshal set_machine_network_config payload: %v", err)
	}
	if updatedView.Mode != "proxy" || !updatedView.HasProxyCredentials || !updatedView.ApplyToRuntimes {
		t.Fatalf("unexpected updated NetworkAccelConfigView: %+v", updatedView)
	}
	gotVerbatim, _ := receivedSetPayload.Load().(string)
	if gotVerbatim != rawVerbatim {
		t.Fatalf("signed write payload was mutated during relay:\ngot:  %s\nwant: %s", gotVerbatim, rawVerbatim)
	}
}

func TestRouterOnMachineConnectedCallback(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, machinePriv := env.enrollMachine(t, cookies, "CallbackMac")

	connectedCh := make(chan MachineRuntimeMeta, 1)
	env.rt.SetOnMachineConnected(func(meta MachineRuntimeMeta) {
		select {
		case connectedCh <- meta:
		default:
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := dialAndAuthAgentWithOpts(t, ctx, env.srv.URL, machineID, machinePriv, nil)
	if err != nil {
		t.Fatalf("dialAndAuthAgentWithOpts: %v", err)
	}
	defer conn.CloseNow()

	select {
	case meta := <-connectedCh:
		if meta.MachineID != machineID || !meta.Online || meta.Name != "CallbackMac" {
			t.Fatalf("unexpected MachineRuntimeMeta in OnMachineConnected: %+v", meta)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for OnMachineConnected callback")
	}
}

func TestPromptQueueActionGatingRelayAndEventPassThrough(t *testing.T) {
	for _, action := range []string{protocol.ActionCancelQueuedPrompt, protocol.ActionInsertQueuedPrompt} {
		if !isMachineRelayAction(action) {
			t.Fatalf("expected Hub router gate to accept %q", action)
		}
		if !protocol.IsControlWriteAction(action) {
			t.Fatalf("expected %q to be classified as control write action", action)
		}
	}

	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "queue-box")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	var receivedPayloads sync.Map
	go func() {
		for {
			_, raw, err := agentConn.Read(ctx)
			if err != nil {
				return
			}
			var req protocol.WireFrame
			if err := json.Unmarshal(raw, &req); err != nil || req.Type != protocol.FrameTypeRPCRequest {
				continue
			}
			var respPayload json.RawMessage
			switch req.Action {
			case protocol.ActionCancelQueuedPrompt, protocol.ActionInsertQueuedPrompt:
				receivedPayloads.Store(req.Action, string(req.Payload))
				var signedEnv protocol.SignedWriteEnvelope
				if err := json.Unmarshal(req.Payload, &signedEnv); err != nil {
					respPayload = json.RawMessage(`{"error":"bad envelope"}`)
				} else if canon, err := protocol.CanonicalWriteBytes(signedEnv); err == nil && crypto.VerifyBytes(env.ownerPub, canon, signedEnv.OwnerSig) {
					respPayload, _ = json.Marshal(protocol.QueuedPromptActionResponse{
						OK: true,
						QueuedPrompts: []protocol.QueuedPromptView{
							{
								QueueID:   "q-remaining",
								Text:      "next queued prompt",
								Preview:   "next queued prompt",
								CreatedAt: 1796220405,
								State:     "queued",
							},
						},
					})
				} else {
					respPayload = json.RawMessage(`{"error":"invalid signature"}`)
				}
			default:
				respPayload = json.RawMessage(`{}`)
			}
			respBytes, _ := json.Marshal(protocol.WireFrame{
				Type:      protocol.FrameTypeRPCResponse,
				ID:        req.ID,
				Action:    req.Action,
				MachineID: machineID,
				Payload:   respPayload,
			})
			if err := agentConn.Write(ctx, websocket.MessageText, respBytes); err != nil {
				return
			}
		}
	}()

	doRPC := func(body []byte) (*http.Response, protocol.WireFrame) {
		req, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(body))
		for _, c := range cookies {
			req.AddCookie(c)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("rpc request: %v", err)
		}
		defer resp.Body.Close()
		var wf protocol.WireFrame
		_ = json.NewDecoder(resp.Body).Decode(&wf)
		return resp, wf
	}

	// 1. Both actions must reject unsigned, wrong-machine, and mismatched-action payloads.
	for _, action := range []string{protocol.ActionCancelQueuedPrompt, protocol.ActionInsertQueuedPrompt} {
		unsignedBody, _ := json.Marshal(rpcHTTPRequest{
			Action:  action,
			Payload: json.RawMessage(`{"agent":"codex","session_id":"s1","queue_id":"q1"}`),
		})
		resp, wf := doRPC(unsignedBody)
		if resp.StatusCode != http.StatusBadRequest || wf.Error == nil || wf.Error.Code != protocol.ErrInvalidSignature {
			t.Fatalf("expected 400 ERR_INVALID_SIGNATURE for unsigned %s, got status=%d frame=%+v", action, resp.StatusCode, wf)
		}

		wrongMachineBody, _ := json.Marshal(rpcHTTPRequest{
			Action:  action,
			Payload: json.RawMessage(`{"req_id":"r1","machine_id":"m_other","action":"` + action + `","issued_at":1796220400,"nonce":"n1","owner_sig":"sig","payload":{"agent":"codex","session_id":"s1","queue_id":"q1"}}`),
		})
		resp, wf = doRPC(wrongMachineBody)
		if resp.StatusCode != http.StatusBadRequest || wf.Error == nil || wf.Error.Code != protocol.ErrInvalidSignature {
			t.Fatalf("expected 400 ERR_INVALID_SIGNATURE for wrong machine_id on %s, got status=%d frame=%+v", action, resp.StatusCode, wf)
		}

		wrongActionBody, _ := json.Marshal(rpcHTTPRequest{
			Action:  action,
			Payload: json.RawMessage(`{"req_id":"r1","machine_id":"` + machineID + `","action":"send_prompt","issued_at":1796220400,"nonce":"n1","owner_sig":"sig","payload":{"agent":"codex","session_id":"s1","queue_id":"q1"}}`),
		})
		resp, wf = doRPC(wrongActionBody)
		if resp.StatusCode != http.StatusBadRequest || wf.Error == nil || wf.Error.Code != protocol.ErrInvalidSignature {
			t.Fatalf("expected 400 ERR_INVALID_SIGNATURE for action mismatch on %s, got status=%d frame=%+v", action, resp.StatusCode, wf)
		}
	}

	// 2. Valid signed envelopes for both actions are relayed verbatim without re-marshaling.
	for i, action := range []string{protocol.ActionCancelQueuedPrompt, protocol.ActionInsertQueuedPrompt} {
		payloadRaw := json.RawMessage(`{"queue_id":"q-001","session_id":"sess-q-1","agent":"codex"}`)
		signedEnv := protocol.SignedWriteEnvelope{
			ReqID:     fmt.Sprintf("req-q-%d", i),
			MachineID: machineID,
			Action:    action,
			IssuedAt:  time.Now().Unix(),
			Nonce:     fmt.Sprintf("nonce-q-%d", i),
			Payload:   payloadRaw,
		}
		canon, err := protocol.CanonicalWriteBytes(signedEnv)
		if err != nil {
			t.Fatalf("CanonicalWriteBytes(%s): %v", action, err)
		}
		signedEnv.OwnerSig = crypto.SignBytes(env.ownerPriv, canon)

		// Deliberately use non-alphabetical key order to prove Hub forwards req.Payload verbatim.
		rawVerbatim := `{"owner_sig":"` + signedEnv.OwnerSig + `","nonce":"` + signedEnv.Nonce + `","issued_at":` +
			jsonNumber(signedEnv.IssuedAt) + `,"action":"` + action + `","machine_id":"` +
			machineID + `","req_id":"` + signedEnv.ReqID + `","payload":` + string(payloadRaw) + `}`
		httpBody := []byte(`{"action":"` + action + `","payload":` + rawVerbatim + `}`)

		resp, wf := doRPC(httpBody)
		if resp.StatusCode != http.StatusOK || wf.Error != nil {
			t.Fatalf("signed %s failed: status=%d frame=%+v", action, resp.StatusCode, wf)
		}
		var actionResp protocol.QueuedPromptActionResponse
		if err := json.Unmarshal(wf.Payload, &actionResp); err != nil {
			t.Fatalf("unmarshal %s response: %v", action, err)
		}
		if !actionResp.OK || len(actionResp.QueuedPrompts) != 1 || actionResp.QueuedPrompts[0].QueueID != "q-remaining" {
			t.Fatalf("unexpected %s response: %+v", action, actionResp)
		}
		gotVerbatim, _ := receivedPayloads.Load(action)
		if gotVerbatim != rawVerbatim {
			t.Fatalf("signed write payload for %s was mutated during relay:\ngot:  %v\nwant: %s", action, gotVerbatim, rawVerbatim)
		}
	}

	// 3. session.queue_updated passes through handleAgentEvent -> broadcastToClients verbatim with zero Hub disk persistence.
	clientURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	hdr := http.Header{}
	for _, c := range cookies {
		hdr.Add("Cookie", c.String())
	}
	clientConn, _, err := websocket.Dial(ctx, clientURL, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		t.Fatalf("dial client WS: %v", err)
	}
	defer func() { _ = clientConn.CloseNow() }()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	secretPromptMarker := "TOP_SECRET_QUEUED_PROMPT_NEVER_PERSIST_ON_HUB_9f42a"
	queuePayloadRaw := json.RawMessage(`{"machine_id":"` + machineID + `","agent_type":"codex","session_id":"sess-q-1","queued_prompts":[{"queue_id":"q-live-1","text":"` + secretPromptMarker + `","preview":"` + secretPromptMarker + `","attachment_count":1,"image_count":1,"file_paths":["README.md"],"created_at":1796220410,"state":"queued"}],"queue_paused":false}`)
	eventFrameBytes, _ := json.Marshal(protocol.WireFrame{
		Type:      protocol.FrameTypeEvent,
		Action:    protocol.EventSessionQueueUpdated,
		MachineID: machineID,
		Payload:   queuePayloadRaw,
	})
	if err := agentConn.Write(ctx, websocket.MessageText, eventFrameBytes); err != nil {
		t.Fatalf("write session.queue_updated event: %v", err)
	}

	_, rawClientEvent, err := clientConn.Read(ctx)
	if err != nil {
		t.Fatalf("client read session.queue_updated: %v", err)
	}
	var gotFrame protocol.WireFrame
	if err := json.Unmarshal(rawClientEvent, &gotFrame); err != nil {
		t.Fatalf("unmarshal client event frame: %v", err)
	}
	if gotFrame.Type != protocol.FrameTypeEvent || gotFrame.Action != protocol.EventSessionQueueUpdated || gotFrame.MachineID != machineID {
		t.Fatalf("unexpected client event frame metadata: %+v", gotFrame)
	}
	if !bytes.Equal(gotFrame.Payload, queuePayloadRaw) {
		t.Fatalf("session.queue_updated payload was not relayed verbatim:\ngot:  %s\nwant: %s", string(gotFrame.Payload), string(queuePayloadRaw))
	}

	// Disconnect client and emit another session.queue_updated to verify zero offline push and zero disk persistence.
	_ = clientConn.CloseNow()
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := agentConn.Write(ctx, websocket.MessageText, eventFrameBytes); err != nil {
		t.Fatalf("write offline session.queue_updated event: %v", err)
	}
	time.Sleep(100 * time.Millisecond)
	if env.pushHits.Load() != 0 {
		t.Fatalf("expected session.queue_updated to trigger 0 offline pushes, got %d", env.pushHits.Load())
	}

	// Pure Relay Hub invariant: verify Hub SQLite files contain zero bytes of prompt text/preview.
	for _, p := range []string{env.dbPath, env.dbPath + "-wal", env.dbPath + "-shm"} {
		data, readErr := os.ReadFile(p)
		if readErr != nil {
			continue
		}
		if bytes.Contains(data, []byte(secretPromptMarker)) {
			t.Fatalf("Pure Relay Hub violation: found queued prompt text persisted in %s", p)
		}
	}
}

func TestRouterOfflinePushForTaskGroupPendingApproval(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "TaskGroupBox")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	sendGroupEvent := func(summary protocol.TaskGroupSummary) {
		t.Helper()
		payload, err := json.Marshal(summary)
		if err != nil {
			t.Fatal(err)
		}
		frameBytes, err := json.Marshal(protocol.WireFrame{
			Type:      protocol.FrameTypeEvent,
			Action:    protocol.EventTaskGroupUpdated,
			MachineID: machineID,
			Payload:   payload,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := agentConn.Write(ctx, websocket.MessageText, frameBytes); err != nil {
			t.Fatalf("write task_group.updated event: %v", err)
		}
	}

	waitForHits := func(want int32) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && env.pushHits.Load() < want {
			time.Sleep(20 * time.Millisecond)
		}
		if got := env.pushHits.Load(); got != want {
			t.Fatalf("push hits: got %d, want %d", got, want)
		}
	}

	// 1. pending_approval with notify=false MUST NOT trigger offline push.
	sendGroupEvent(protocol.TaskGroupSummary{
		ID:          "tg-no-notify",
		MachineID:   machineID,
		MachineName: "TaskGroupBox",
		ProjectName: "ACtrls",
		Title:       "Edited pending group",
		Status:      "pending_approval",
		Notify:      false,
	})
	// 2. active status even with notify=true MUST NOT trigger offline push.
	sendGroupEvent(protocol.TaskGroupSummary{
		ID:          "tg-active",
		MachineID:   machineID,
		MachineName: "TaskGroupBox",
		ProjectName: "ACtrls",
		Title:       "Active group",
		Status:      "active",
		Notify:      true,
	})
	time.Sleep(150 * time.Millisecond)
	if got := env.pushHits.Load(); got != 0 {
		t.Fatalf("expected 0 pushes for notify=false / non-pending_approval, got %d", got)
	}

	// 3. pending_approval with notify=true & project name sends offline push with project title.
	sendGroupEvent(protocol.TaskGroupSummary{
		ID:          "tg-proj-1",
		MachineID:   machineID,
		MachineName: "TaskGroupBox",
		ProjectName: "ACtrls",
		Title:       "  Ship Global Tasks Sync  ",
		Status:      "pending_approval",
		Notify:      true,
	})
	waitForHits(1)
	env.pushMu.Lock()
	first := env.pushBodies[0]
	env.pushMu.Unlock()
	if first["title"] != "[TaskGroupBox · ACtrls] Approval Needed" {
		t.Fatalf("unexpected push title: %q", first["title"])
	}
	if first["body"] != "Ship Global Tasks Sync" {
		t.Fatalf("unexpected push body: %q", first["body"])
	}
	if first["url"] != env.srv.URL+"/#tasks" {
		t.Fatalf("unexpected push url: %q", first["url"])
	}

	// 4. Global project name, empty title fallback, and fallback machine label when MachineName is empty.
	sendGroupEvent(protocol.TaskGroupSummary{
		ID:          "tg-global-1",
		ProjectName: "Global",
		Title:       "   ",
		Status:      "pending_approval",
		Notify:      true,
	})
	waitForHits(2)
	env.pushMu.Lock()
	second := env.pushBodies[1]
	env.pushMu.Unlock()
	if second["title"] != fmt.Sprintf("[%s · Tasks] Approval Needed", machineID) {
		t.Fatalf("unexpected global push title: %q", second["title"])
	}
	if second["body"] != "Task group awaiting approval" {
		t.Fatalf("unexpected fallback push body: %q", second["body"])
	}

	// 5. Long Unicode title gets rune-truncated to 180 runes + "...".
	longTitle := strings.Repeat("测", 200)
	sendGroupEvent(protocol.TaskGroupSummary{
		ID:          "tg-long-1",
		MachineName: "TaskGroupBox",
		ProjectName: "ACtrls",
		Title:       longTitle,
		Status:      "pending_approval",
		Notify:      true,
	})
	waitForHits(3)
	env.pushMu.Lock()
	third := env.pushBodies[2]
	env.pushMu.Unlock()
	wantTrunc := strings.Repeat("测", 180) + "..."
	if third["body"] != wantTrunc {
		t.Fatalf("unexpected truncated body len=%d, want %d", len([]rune(third["body"])), len([]rune(wantTrunc)))
	}

	// 6. When a client WS is online, event is relayed to client and offline push is suppressed.
	ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	hdr := http.Header{}
	for _, c := range cookies {
		hdr.Add("Cookie", c.String())
	}
	clientConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		t.Fatalf("dial /ws/client: %v", err)
	}
	defer clientConn.CloseNow()

	registered := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == 1 {
			registered = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !registered {
		t.Fatalf("timed out waiting for online client registration in router")
	}

	sendGroupEvent(protocol.TaskGroupSummary{
		ID:          "tg-online-1",
		MachineID:   machineID,
		MachineName: "TaskGroupBox",
		ProjectName: "ACtrls",
		Title:       "While client online",
		Status:      "pending_approval",
		Notify:      true,
	})
	_, rawClientFrame, err := clientConn.Read(ctx)
	if err != nil {
		t.Fatalf("read client frame: %v", err)
	}
	var gotFrame protocol.WireFrame
	if err := json.Unmarshal(rawClientFrame, &gotFrame); err != nil {
		t.Fatalf("unmarshal client frame: %v", err)
	}
	if gotFrame.Action != protocol.EventTaskGroupUpdated {
		t.Fatalf("expected relayed %s, got %+v", protocol.EventTaskGroupUpdated, gotFrame)
	}
	time.Sleep(150 * time.Millisecond)
	if got := env.pushHits.Load(); got != 3 {
		t.Fatalf("expected offline push suppressed while client online, got %d hits", got)
	}
}
