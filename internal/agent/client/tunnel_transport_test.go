package client

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	hubstore "github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func makeLargeSessionSummaries(machineID string, count int) []protocol.SessionSummary {
	out := make([]protocol.SessionSummary, count)
	pad := strings.Repeat("compressible-session-context-", 6)
	for i := 0; i < count; i++ {
		out[i] = protocol.SessionSummary{
			MachineID:   machineID,
			AgentType:   "codex",
			ProjectName: "demo-project",
			ProjectPath: "/workspace/demo-project",
			SessionID:   fmt.Sprintf("sess-%04d", i),
			Title:       fmt.Sprintf("Session %d: %s", i, pad),
			Status:      "idle",
		}
	}
	return out
}

type mockSessionProvider struct {
	mu       sync.Mutex
	sessions []protocol.SessionSummary
	messages map[string][]protocol.ContentMessage
}

func (m *mockSessionProvider) ListSessions(_ context.Context) ([]protocol.SessionSummary, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]protocol.SessionSummary(nil), m.sessions...), nil
}
func (m *mockSessionProvider) ReadMessages(_ context.Context, agentType, sessionID string, _ int64, _ int) ([]protocol.ContentMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]protocol.ContentMessage(nil), m.messages[agentType+":"+sessionID]...), nil
}
func (m *mockSessionProvider) GetCLICatalog(context.Context, string, string) (*protocol.CLICatalog, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) GetSessionLiveState(context.Context, string, string) (*protocol.SessionLiveState, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) CheckpointDiff(context.Context, string, string, int64) (*protocol.CheckpointDiffResponse, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) SendPrompt(context.Context, string, string, string, []protocol.PromptAttachment, runtime.ConfigPatch) (*protocol.SendPromptResponse, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) CreateSession(context.Context, string, string, string, []protocol.PromptAttachment, runtime.ConfigPatch) (*protocol.SessionSummary, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) SetSessionConfig(context.Context, string, string, string, runtime.ConfigPatch) (*protocol.SessionConfigState, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) RespondInteraction(context.Context, string, string, runtime.InteractionResponse) *protocol.RPCError { return nil }
func (m *mockSessionProvider) TakeoverNative(context.Context, string, string, string) (*protocol.SessionSummary, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) RewindSession(context.Context, protocol.RewindSessionPayload) (*protocol.RewindSessionResponse, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) ForkSession(context.Context, protocol.ForkSessionPayload) (*protocol.ForkSessionResponse, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) AbortSession(context.Context, string, string) *protocol.RPCError { return nil }
func (m *mockSessionProvider) CancelQueuedPrompt(context.Context, string, string, string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) InsertQueuedPrompt(context.Context, string, string, string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) { return nil, nil }
func (m *mockSessionProvider) PauseAllPromptQueues(context.Context, string) {}

type blockingSessionProvider struct {
	*mockSessionProvider
	listFn func(ctx context.Context) ([]protocol.SessionSummary, error)
}

func (b *blockingSessionProvider) ListSessions(ctx context.Context) ([]protocol.SessionSummary, error) {
	if b.listFn != nil {
		return b.listFn(ctx)
	}
	return b.mockSessionProvider.ListSessions(ctx)
}

func newTransportTestClient(cfg *config.Config, mPriv []byte, g *guard.Guard, _ any, _ any, _ any, sp SessionProvider) *TunnelClient {
	tc := NewTunnelClient(cfg, mPriv, g, nil)
	if sp != nil {
		tc.RegisterRead(protocol.ActionListSessions, 0, func(ctx context.Context, _ json.RawMessage) (any, *protocol.RPCError) {
			list, err := sp.ListSessions(ctx)
			if err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
			}
			return map[string]any{"sessions": list}, nil
		})
		tc.RegisterRead(protocol.ActionReadMessages, 0, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
			var p struct {
				Agent     string `json:"agent"`
				SessionID string `json:"session_id"`
			}
			_ = json.Unmarshal(raw, &p)
			msgs, err := sp.ReadMessages(ctx, p.Agent, p.SessionID, 0, 100)
			if err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
			}
			return map[string]any{"messages": msgs}, nil
		})
	}
	return tc
}

func TestHandleRPCDropsExpiredResponseWithoutKillingConn(t *testing.T) {
	if dialTimeout != 25*time.Second ||
		handshakeTimeout != 20*time.Second ||
		writeTimeout != 45*time.Second ||
		pingInterval != 25*time.Second ||
		pingTimeout != 20*time.Second ||
		maxMissedPings != 3 ||
		maxBackoff != 10*time.Second {
		t.Fatalf("unexpected agent tunnel timeout constants: dial=%v handshake=%v write=%v pingInterval=%v pingTimeout=%v maxMissed=%d maxBackoff=%v",
			dialTimeout, handshakeTimeout, writeTimeout, pingInterval, pingTimeout, maxMissedPings, maxBackoff)
	}

	const machineID = "m_expire_test"
	cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
	srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	cfg.HubURL = srv.URL

	g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	dispatchEntered := make(chan struct{}, 4)
	dispatchReturned := make(chan struct{}, 4)
	var gateMu sync.Mutex
	releaseCh := make(chan struct{})

	baseSP := &mockSessionProvider{
		messages: map[string][]protocol.ContentMessage{
			"codex:s1": {{Seq: 1, Role: "assistant", Markdown: "healthy", Timestamp: 1}},
		},
	}
	sp := &blockingSessionProvider{
		mockSessionProvider: baseSP,
		listFn: func(_ context.Context) ([]protocol.SessionSummary, error) {
			dispatchEntered <- struct{}{}
			gateMu.Lock()
			ch := releaseCh
			gateMu.Unlock()
			if ch != nil {
				<-ch
			}
			dispatchReturned <- struct{}{}
			return makeLargeSessionSummaries(machineID, 50), nil
		},
	}

	tc := newTransportTestClient(cfg, mPriv, g, nil, nil, nil, sp)
	tc.rpcTimeoutOverride =  60 * time.Millisecond
	tc.initialBackoffOverride = 20 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- tc.Run(ctx) }()

	var mac *mockAgentConn
	select {
	case mac = <-acceptedCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for TunnelClient handshake")
	}
	defer close(mac.done)

	// Wait until tc.active is populated.
	deadline := time.Now().Add(2 * time.Second)
	var initialActive *activeConn
	for time.Now().Before(deadline) {
		tc.mu.Lock()
		initialActive = tc.active
		tc.mu.Unlock()
		if initialActive != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if initialActive == nil {
		t.Fatalf("expected active connection")
	}

	sendReq := func(id, action string, payload string) {
		t.Helper()
		b, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      id,
			Action:  action,
			Payload: json.RawMessage(payload),
		})
		wctx, wcancel := context.WithTimeout(ctx, 2*time.Second)
		defer wcancel()
		if err := mac.conn.Write(wctx, websocket.MessageText, b); err != nil {
			t.Fatalf("write RPC %s: %v", id, err)
		}
	}
	readResp := func() protocol.WireFrame {
		t.Helper()
		rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
		defer rcancel()
		_, raw, err := mac.conn.Read(rctx)
		if err != nil {
			t.Fatalf("read RPC response: %v", err)
		}
		var wf protocol.WireFrame
		if err := json.Unmarshal(raw, &wf); err != nil {
			t.Fatalf("unmarshal response: %v", err)
		}
		return wf
	}

	// Case A: rpcCtx expires while inside dispatch -> response must be dropped before marshaling/writing.
	sendReq("req-expired-dispatch", protocol.ActionListSessions, `{}`)
	select {
	case <-dispatchEntered:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for ListSessions entry")
	}
	time.Sleep(110 * time.Millisecond) // exceeds 60ms rpcTimeoutOverride
	close(releaseCh)
	select {
	case <-dispatchReturned:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for ListSessions return")
	}
	time.Sleep(25 * time.Millisecond)

	sendReq("req-healthy-1", protocol.ActionReadMessages, `{"agent":"codex","session_id":"s1"}`)
	resp1 := readResp()
	if resp1.ID != "req-healthy-1" || resp1.Error != nil {
		t.Fatalf("expected first frame to be req-healthy-1 (stale expired response must be dropped), got %+v", resp1)
	}

	// Case B: dispatch finishes before timeout, but rpcCtx expires while blocked on ac.writeMu.
	gateMu.Lock()
	releaseCh = nil // do not block inside dispatch
	gateMu.Unlock()

	resumeWrites := tc.PauseActiveWritesForTest()
	sendReq("req-expired-writemu", protocol.ActionListSessions, `{}`)
	select {
	case <-dispatchReturned:
	case <-time.After(2 * time.Second):
		resumeWrites()
		t.Fatalf("timed out waiting for fast ListSessions return")
	}
	time.Sleep(110 * time.Millisecond) // let rpcCtx expire while blocked in writer
	resumeWrites()
	time.Sleep(25 * time.Millisecond)

	sendReq("req-healthy-2", protocol.ActionReadMessages, `{"agent":"codex","session_id":"s1"}`)
	resp2 := readResp()
	if resp2.ID != "req-healthy-2" || resp2.Error != nil {
		t.Fatalf("expected req-healthy-2 without stale writeMu response, got %+v", resp2)
	}

	// Confirm the exact same active connection survived both expired RPCs intact.
	tc.mu.Lock()
	afterActive := tc.active
	tc.mu.Unlock()
	if afterActive != initialActive {
		t.Fatalf("expected healthy active connection to remain intact after expired RPC drops")
	}

	cancel()
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("TunnelClient.Run did not exit cleanly")
	}
}

func TestStuckRPCDoesNotBlockReconnectAndCapsConcurrency(t *testing.T) {
	const machineID = "m_stuck_reconnect"
	cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
	srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	cfg.HubURL = srv.URL

	g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	// Verify NewTunnelClient initializes the global semaphore to maxConcurrentRPCs.
	defaultTC := newTransportTestClient(cfg, mPriv, g, nil, nil, nil, nil)
	if cap(defaultTC.rpcSem) != maxConcurrentRPCs {
		t.Fatalf("expected default rpcSem capacity %d, got %d", maxConcurrentRPCs, cap(defaultTC.rpcSem))
	}

	entered := make(chan struct{}, 4)
	exited := make(chan struct{}, 4)
	releaseStuck := make(chan struct{})
	baseSP := &mockSessionProvider{
		messages: map[string][]protocol.ContentMessage{
			"codex:s1": {{Seq: 1, Role: "assistant", Markdown: "recovered", Timestamp: 1}},
		},
	}
	sp := &blockingSessionProvider{
		mockSessionProvider: baseSP,
		listFn: func(_ context.Context) ([]protocol.SessionSummary, error) {
			// Deliberately ignore ctx to simulate a stuck/uninterruptible RPC.
			entered <- struct{}{}
			<-releaseStuck
			exited <- struct{}{}
			return []protocol.SessionSummary{}, nil
		},
	}

	tc := newTransportTestClient(cfg, mPriv, g, nil, nil, nil, sp)
	tc.rpcSem = make(chan struct{}, 2)
	tc.rpcDrainTimeoutOverride = 40 * time.Millisecond
	tc.initialBackoffOverride = 20 * time.Millisecond
	tc.rpcTimeoutOverride =  5 * time.Second

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- tc.Run(ctx) }()

	// 1. Wait for connection #1 and wedge both global semaphore slots with stuck RPCs.
	var mac1 *mockAgentConn
	select {
	case mac1 = <-acceptedCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for connection #1")
	}

	sendReq := func(c *websocket.Conn, id, action, payload string) {
		t.Helper()
		b, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      id,
			Action:  action,
			Payload: json.RawMessage(payload),
		})
		wctx, wcancel := context.WithTimeout(ctx, 2*time.Second)
		defer wcancel()
		if err := c.Write(wctx, websocket.MessageText, b); err != nil {
			t.Fatalf("write RPC %s: %v", id, err)
		}
	}

	sendReq(mac1.conn, "stuck-1", protocol.ActionListSessions, `{}`)
	sendReq(mac1.conn, "stuck-2", protocol.ActionListSessions, `{}`)
	for i := 0; i < 2; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for stuck RPC %d to enter dispatch", i+1)
		}
	}

	// 2. Force-close connection #1 while both stuck RPCs are still blocked.
	disconnectAt := time.Now()
	_ = mac1.conn.CloseNow()
	close(mac1.done)

	// 3. TunnelClient must reconnect promptly without waiting for stuck RPCs to finish.
	var mac2 *mockAgentConn
	select {
	case mac2 = <-acceptedCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("TunnelClient reconnect was blocked by stuck RPC goroutines")
	}
	defer close(mac2.done)
	if elapsed := time.Since(disconnectAt); elapsed > 1500*time.Millisecond {
		t.Fatalf("reconnect took too long with stuck RPCs: %v", elapsed)
	}

	// 4. On connection #2, global rpcSem (capacity 2) is still full from the 2 lingering RPCs,
	// so a 3rd RPC must immediately be rejected with "too many concurrent RPC requests".
	sendReq(mac2.conn, "req-overflow", protocol.ActionReadMessages, `{"agent":"codex","session_id":"s1"}`)
	rctx, rcancel := context.WithTimeout(ctx, 2*time.Second)
	_, rawOverflow, err := mac2.conn.Read(rctx)
	rcancel()
	if err != nil {
		t.Fatalf("read overflow response: %v", err)
	}
	var overflowResp protocol.WireFrame
	if err := json.Unmarshal(rawOverflow, &overflowResp); err != nil {
		t.Fatalf("unmarshal overflow response: %v", err)
	}
	if overflowResp.ID != "req-overflow" || overflowResp.Error == nil || !strings.Contains(overflowResp.Error.Message, "too many concurrent RPC requests") {
		t.Fatalf("expected global semaphore rejection across reconnect, got %+v", overflowResp)
	}

	// 5. Release the 2 stuck RPCs from connection #1; slots must free cleanly without leaking stale frames onto conn #2.
	close(releaseStuck)
	for i := 0; i < 2; i++ {
		select {
		case <-exited:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for stuck RPC %d to exit", i+1)
		}
	}
	semDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(semDeadline) && len(tc.rpcSem) > 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if len(tc.rpcSem) != 0 {
		t.Fatalf("expected global rpcSem to drain to 0 after stuck RPCs exited, got %d", len(tc.rpcSem))
	}

	sendReq(mac2.conn, "req-recovered", protocol.ActionReadMessages, `{"agent":"codex","session_id":"s1"}`)
	rctx2, rcancel2 := context.WithTimeout(ctx, 2*time.Second)
	_, rawRec, err := mac2.conn.Read(rctx2)
	rcancel2()
	if err != nil {
		t.Fatalf("read recovered response: %v", err)
	}
	var recResp protocol.WireFrame
	if err := json.Unmarshal(rawRec, &recResp); err != nil {
		t.Fatalf("unmarshal recovered response: %v", err)
	}
	if recResp.ID != "req-recovered" || recResp.Error != nil || !strings.Contains(string(recResp.Payload), "recovered") {
		t.Fatalf("expected clean recovered RPC response on conn #2, got %+v", recResp)
	}

	cancel()
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("TunnelClient.Run did not exit cleanly")
	}
}

func TestTunnelCompressionLargePayloadHeartbeatAndBackwardCompat(t *testing.T) {
	t.Run("compressed_hub_agent_large_payload_and_heartbeat", func(t *testing.T) {
		hst, err := hubstore.Open(filepath.Join(t.TempDir(), "hub.db"))
		if err != nil {
			t.Fatalf("hubstore.Open: %v", err)
		}
		defer hst.Close()

		pwHash, _ := crypto.HashPassword("owner-pass-123")
		totpSecret, _ := crypto.GenerateTOTPSecret()
		ownerPub, _, _ := crypto.DeriveOwnerKeyFromPassphrase("vault-pass-123", []byte("0123456789abcdef"))
		if err := hst.InitOwner(hubstore.OwnerAuth{
			PasswordHash:   pwHash,
			TOTPSecret:     totpSecret,
			VaultSalt:      []byte("0123456789abcdef"),
			OwnerPubKey:    crypto.EncodePublicKey(ownerPub),
			RecoveryHashes: []string{},
			JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
		}); err != nil {
			t.Fatalf("InitOwner: %v", err)
		}

		authSvc := auth.NewService(hst, false, nil)
		mux := http.NewServeMux()
		authSvc.RegisterRoutes(mux)

		var sawReqExt, sawRespExt atomic.Value
		wrappedHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/ws/agent" {
				sawReqExt.Store(r.Header.Get("Sec-WebSocket-Extensions"))
				rw := &headerCaptureResponseWriter{ResponseWriter: w}
				mux.ServeHTTP(rw, r)
				sawRespExt.Store(rw.Header().Get("Sec-WebSocket-Extensions"))
				return
			}
			mux.ServeHTTP(w, r)
		})

		hubSrv := httptest.NewServer(wrappedHandler)
		defer hubSrv.Close()
		rt := relay.NewRouter(hst, authSvc, nil, hubSrv.URL)
		rt.RegisterRoutes(mux)

		code, _ := crypto.ComputeTOTP(totpSecret, time.Now())
		loginBody, _ := json.Marshal(map[string]string{
			"password":     "owner-pass-123",
			"totp_code":    code,
			"device_label": "CompressionTest",
		})
		lresp, err := http.Post(hubSrv.URL+"/api/auth/login", "application/json", bytes.NewReader(loginBody))
		if err != nil || lresp.StatusCode != http.StatusOK {
			t.Fatalf("login failed: err=%v resp=%v", err, lresp)
		}
		cookies := lresp.Cookies()
		_ = lresp.Body.Close()

		preq, _ := http.NewRequest(http.MethodPost, hubSrv.URL+"/api/machines/pairing-token", nil)
		for _, c := range cookies {
			preq.AddCookie(c)
		}
		presp, err := http.DefaultClient.Do(preq)
		if err != nil || presp.StatusCode != http.StatusOK {
			t.Fatalf("pairing-token failed: err=%v", err)
		}
		var pairData struct {
			Token            string `json:"token"`
			OwnerFingerprint string `json:"owner_fingerprint"`
		}
		_ = json.NewDecoder(presp.Body).Decode(&pairData)
		_ = presp.Body.Close()

		cfgDir := t.TempDir()
		cfg, err := config.Enroll(context.Background(), config.EnrollOptions{
			HubURL:                   hubSrv.URL,
			Token:                    pairData.Token,
			ExpectedOwnerFingerprint: pairData.OwnerFingerprint,
			MachineName:              "comp-box",
			AllowedRoots:             []string{t.TempDir()},
			ConfigDir:                cfgDir,
			HTTPClient:               hubSrv.Client(),
		})
		if err != nil {
			t.Fatalf("Enroll: %v", err)
		}
		_, mPriv, err := config.LoadOrCreateMachineKey(filepath.Join(cfgDir, "machine.key"))
		if err != nil {
			t.Fatalf("LoadOrCreateMachineKey: %v", err)
		}
		g, err := guard.New(cfg, filepath.Join(cfgDir, "audit.jsonl"))
		if err != nil {
			t.Fatalf("guard.New: %v", err)
		}

		largeSessions := makeLargeSessionSummaries(cfg.MachineID, 900)
		mockSP := &mockSessionProvider{sessions: largeSessions}
		tc := newTransportTestClient(cfg, mPriv, g, nil, nil, nil, mockSP)
		tc.pingIntervalOverride = 70 * time.Millisecond
		tc.pingTimeoutOverride = 500 * time.Millisecond

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		runDone := make(chan error, 1)
		go func() { runDone <- tc.Run(ctx) }()

		callList := func() (protocol.WireFrame, bool) {
			rb, _ := json.Marshal(map[string]any{"action": protocol.ActionListSessions, "payload": json.RawMessage(`{}`)})
			req, _ := http.NewRequest(http.MethodPost, hubSrv.URL+"/api/machines/"+cfg.MachineID+"/rpc", bytes.NewReader(rb))
			for _, c := range cookies {
				req.AddCookie(c)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("rpc list_sessions: %v", err)
			}
			defer resp.Body.Close()
			var wf protocol.WireFrame
			if err := json.NewDecoder(resp.Body).Decode(&wf); err != nil {
				t.Fatalf("decode rpc response: %v", err)
			}
			return wf, resp.StatusCode == http.StatusOK && wf.Error == nil
		}

		var wf protocol.WireFrame
		deadline := time.Now().Add(5 * time.Second)
		ok := false
		for time.Now().Before(deadline) {
			wf, ok = callList()
			if ok {
				break
			}
			time.Sleep(40 * time.Millisecond)
		}
		if !ok {
			t.Fatalf("agent did not come online for compressed RPC")
		}
		if len(wf.Payload) < 260*1024 {
			t.Fatalf("expected large payload >= 260KB, got %d bytes", len(wf.Payload))
		}
		var listResp struct {
			Sessions []protocol.SessionSummary `json:"sessions"`
		}
		if err := json.Unmarshal(wf.Payload, &listResp); err != nil || len(listResp.Sessions) != len(largeSessions) {
			t.Fatalf("unexpected decoded large session list: count=%d err=%v", len(listResp.Sessions), err)
		}

		reqExt, _ := sawReqExt.Load().(string)
		if !strings.Contains(reqExt, "permessage-deflate") {
			t.Fatalf("expected TunnelClient to offer permessage-deflate, got Sec-WebSocket-Extensions=%q", reqExt)
		}

		// Wait across multiple heartbeat intervals and confirm connection stays intact.
		tc.mu.Lock()
		activeBefore := tc.active
		tc.mu.Unlock()
		time.Sleep(220 * time.Millisecond)
		tc.mu.Lock()
		activeAfter := tc.active
		tc.mu.Unlock()
		if activeBefore == nil || activeAfter != activeBefore {
			t.Fatalf("expected compressed tunnel connection to survive heartbeat pings without reconnecting")
		}
		if _, ok := callList(); !ok {
			t.Fatalf("expected follow-up large RPC after heartbeats to succeed")
		}

		cancel()
		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("TunnelClient.Run did not exit cleanly")
		}
	})

	t.Run("backward_compat_uncompressed_server", func(t *testing.T) {
		const machineID = "m_legacy_hub"
		cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
		srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
			CompressionMode: websocket.CompressionDisabled,
		})
		cfg.HubURL = srv.URL

		g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
		if err != nil {
			t.Fatalf("guard.New: %v", err)
		}

		largeSessions := makeLargeSessionSummaries(machineID, 900)
		tc := newTransportTestClient(cfg, mPriv, g, nil, nil, nil, &mockSessionProvider{sessions: largeSessions})
		tc.pingIntervalOverride = 70 * time.Millisecond
		tc.pingTimeoutOverride = 500 * time.Millisecond

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		runDone := make(chan error, 1)
		go func() { runDone <- tc.Run(ctx) }()

		var mac *mockAgentConn
		select {
		case mac = <-acceptedCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for uncompressed fallback handshake")
		}
		defer close(mac.done)

		if !strings.Contains(mac.reqExtHdr, "permessage-deflate") {
			t.Fatalf("expected client to advertise permessage-deflate, got %q", mac.reqExtHdr)
		}
		if strings.Contains(mac.respExtHdr, "permessage-deflate") {
			t.Fatalf("expected uncompressed server not to negotiate permessage-deflate, got %q", mac.respExtHdr)
		}

		// coder/websocket requires an active reader to process incoming Pong/Ping control frames.
		respCh := make(chan protocol.WireFrame, 1)
		readErrCh := make(chan error, 1)
		readCtx, readCancel := context.WithCancel(ctx)
		defer readCancel()
		go func() {
			for {
				_, raw, rErr := mac.conn.Read(readCtx)
				if rErr != nil {
					readErrCh <- rErr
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

		reqBytes, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      "req-legacy-large",
			Action:  protocol.ActionListSessions,
			Payload: json.RawMessage(`{}`),
		})
		if err := mac.conn.Write(ctx, websocket.MessageText, reqBytes); err != nil {
			t.Fatalf("write legacy RPC: %v", err)
		}
		var resp protocol.WireFrame
		select {
		case resp = <-respCh:
		case rErr := <-readErrCh:
			t.Fatalf("read legacy RPC response: %v", rErr)
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for legacy large RPC response")
		}
		if resp.Error != nil || len(resp.Payload) < 260*1024 {
			t.Fatalf("unexpected legacy large RPC response: rpcErr=%+v payloadLen=%d", resp.Error, len(resp.Payload))
		}

		// Ping from server and verify TunnelClient responds cleanly.
		pctx, pcancel := context.WithTimeout(ctx, 2*time.Second)
		err = mac.conn.Ping(pctx)
		pcancel()
		if err != nil {
			t.Fatalf("server Ping on uncompressed fallback failed: %v", err)
		}
		// Wait across agent heartbeat pings too and verify connection stays intact.
		time.Sleep(180 * time.Millisecond)
		select {
		case rErr := <-readErrCh:
			t.Fatalf("uncompressed fallback connection closed unexpectedly: %v", rErr)
		default:
		}

		cancel()
		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("TunnelClient.Run did not exit cleanly")
		}
	})
}

func TestTunnelSelfUpdateTimeoutAndHubHTTPClientProxyBypass(t *testing.T) {
	if selfUpdateRPCTimeout != 6*time.Minute {
		t.Fatalf("selfUpdateRPCTimeout = %s, want %s", selfUpdateRPCTimeout, 6*time.Minute)
	}

	tc := newTransportTestClient(&config.Config{HubURL: "https://hub.example.com", MachineID: "m-proxy-bypass"}, nil, nil, nil, nil, nil, nil)
	hc, err := tc.hubHTTPClient()
	if err != nil || hc == nil {
		t.Fatalf("hubHTTPClient() = (%v, %v)", hc, err)
	}
	hc2, err := tc.hubHTTPClient()
	if err != nil || hc != hc2 {
		t.Fatalf("hubHTTPClient() should reuse the same client instance")
	}
	tr, ok := hc.Transport.(*http.Transport)
	if !ok || tr == nil {
		t.Fatalf("expected *http.Transport, got %T", hc.Transport)
	}
	if tr.Proxy != nil {
		t.Fatalf("expected Hub transport Proxy == nil so local proxies never break the WSS tunnel")
	}
	if tr.TLSClientConfig == nil || tr.TLSClientConfig.MinVersion != 0x0303 { // tls.VersionTLS12
		t.Fatalf("expected TLSClientConfig MinVersion TLS 1.2, got %+v", tr.TLSClientConfig)
	}

	// Prove hubHTTPClient ignores hostile HTTP_PROXY/HTTPS_PROXY/ALL_PROXY env vars.
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("ALL_PROXY", "http://127.0.0.1:1")
	t.Setenv("NO_PROXY", "")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("direct-ok"))
	}))
	defer srv.Close()

	resp, err := hc.Get(srv.URL)
	if err != nil {
		t.Fatalf("hubHTTPClient().Get(%s) failed despite Proxy:nil: %v", srv.URL, err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
}

func TestHubAgentRPCTimeoutContract(t *testing.T) {
	const minMargin = 5 * time.Second
	tc := &TunnelClient{}

	actions := []string{
		protocol.ActionListSessions,
		protocol.ActionSendPrompt,
		protocol.ActionFileWrite,
		protocol.ActionFileTree,
		protocol.ActionFileDelete,
		protocol.ActionFileRead,
		protocol.ActionRefreshCLIAccount,
		protocol.ActionAIDraftCoworker,
		protocol.ActionSelfUpdate,
	}
	for _, action := range actions {
		agentTO := tc.rpcTimeoutForAction(action)
		hubTO := relay.RPCTimeoutForAction(action)
		if hubTO < agentTO+minMargin {
			t.Errorf("timeout inversion/insufficient margin for %q: hub=%v agent=%v (want hub >= agent + %v)", action, hubTO, agentTO, minMargin)
		}
	}

	rawAgentTO := tc.rpcTimeoutForAction(protocol.ActionFileReadRaw)
	rawHubTO := relay.RawFileRPCTimeout()
	if rawHubTO < rawAgentTO+minMargin {
		t.Errorf("raw file timeout inversion/insufficient margin: hub=%v agent=%v (want hub >= agent + %v)", rawHubTO, rawAgentTO, minMargin)
	}
}
