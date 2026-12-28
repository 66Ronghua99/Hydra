package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestRPCHandlerRegistryCapabilitiesAndSignedWriteMiddleware(t *testing.T) {
	ownerPub, ownerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatal(err)
	}
	g, err := guard.New(&config.Config{
		MachineID:   "m_reg_test",
		OwnerPubKey: crypto.EncodePublicKey(ownerPub),
		Mode:        config.ModeControl,
	}, "")
	if err != nil {
		t.Fatal(err)
	}

	reg := NewRPCHandlerRegistry()
	if reg.Capabilities() != nil {
		t.Fatalf("empty registry must return nil Capabilities")
	}

	reg.RegisterRead("custom_read", 45*time.Second, func(_ context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		return map[string]any{"echo": string(raw)}, nil
	})
	reg.RegisterSignedWrite("custom_write", 6*time.Minute, func(_ context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		return map[string]any{"req_id": env.ReqID}, nil
	})

	caps := reg.Capabilities()
	if caps == nil || len(caps.ReadActions) != 1 || caps.ReadActions[0] != "custom_read" {
		t.Fatalf("unexpected ReadActions: %+v", caps)
	}
	if len(caps.WriteActions) != 1 || caps.WriteActions[0] != "custom_write" {
		t.Fatalf("unexpected WriteActions: %+v", caps)
	}
	if caps.ActionTimeouts["custom_read"] != 50 || caps.ActionTimeouts["custom_write"] != 375 {
		t.Fatalf("unexpected ActionTimeouts with Hub margin: %+v", caps.ActionTimeouts)
	}

	// Read action works without signature.
	res, rpcErr := reg.Dispatch(context.Background(), g, "custom_read", json.RawMessage(`{"k":"v"}`))
	if rpcErr != nil || res == nil {
		t.Fatalf("custom_read failed: res=%+v err=%+v", res, rpcErr)
	}

	// Write action rejects unsigned payload centrally via ControlGuard.
	if _, rpcErr := reg.Dispatch(context.Background(), g, "custom_write", json.RawMessage(`{"x":1}`)); rpcErr == nil {
		t.Fatalf("expected unsigned custom_write to be rejected")
	}

	// Write action accepts properly signed canonical envelope.
	env := protocol.SignedWriteEnvelope{
		ReqID:     "req-reg-1",
		MachineID: "m_reg_test",
		Action:    "custom_write",
		IssuedAt:  time.Now().Unix(),
		Nonce:     "nonce-reg-1",
		Payload:   json.RawMessage(`{"x":1}`),
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		t.Fatal(err)
	}
	env.OwnerSig = crypto.SignBytes(ownerPriv, canon)
	rawEnv, _ := json.Marshal(env)
	wRes, rpcErr := reg.Dispatch(context.Background(), g, "custom_write", rawEnv)
	if rpcErr != nil || wRes.(map[string]any)["req_id"] != "req-reg-1" {
		t.Fatalf("signed custom_write failed: res=%+v err=%+v", wRes, rpcErr)
	}

	// Unknown action returns ERR_BAD_REQUEST.
	if _, rpcErr := reg.Dispatch(context.Background(), g, "nope", json.RawMessage(`{}`)); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for unknown action, got %+v", rpcErr)
	}
}

func TestGenericRPCRegistrationHelpers(t *testing.T) {
	ownerPub, ownerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatal(err)
	}
	g, err := guard.New(&config.Config{
		MachineID:   "m_gen_test",
		OwnerPubKey: crypto.EncodePublicKey(ownerPub),
		Mode:        config.ModeControl,
	}, "")
	if err != nil {
		t.Fatal(err)
	}

	type reqPayload struct {
		Name string `json:"name"`
	}
	type valResp struct {
		Value string
		ReqID string
	}

	reg := NewRPCHandlerRegistry()
	// Nil/empty guards must be no-ops and never panic.
	RegisterEmptyRead[valResp](nil, "noop", 0, func(context.Context) (valResp, *protocol.RPCError) { return valResp{}, nil })
	RegisterTypedRead[reqPayload, valResp](reg, "", 0, func(context.Context, reqPayload) (valResp, *protocol.RPCError) { return valResp{}, nil })
	RegisterOptionalRead[reqPayload, valResp](reg, "noop", 0, nil)
	RegisterTypedWrite[reqPayload, valResp](nil, "noop", 0, nil)
	RegisterOptionalWrite[reqPayload, valResp](reg, "", 0, nil)

	RegisterEmptyRead(reg, "empty_read", 0, func(context.Context) (valResp, *protocol.RPCError) {
		return valResp{Value: "ok"}, nil
	})
	RegisterTypedRead(reg, "typed_read", 30*time.Second, func(_ context.Context, req reqPayload) (valResp, *protocol.RPCError) {
		return valResp{Value: "hello:" + req.Name}, nil
	})
	RegisterOptionalRead(reg, "opt_read", 0, func(_ context.Context, req reqPayload) (map[string]any, *protocol.RPCError) {
		return map[string]any{"name": req.Name}, nil
	})
	RegisterTypedWrite(reg, "typed_write", 0, func(_ context.Context, env protocol.SignedWriteEnvelope, req reqPayload) (valResp, *protocol.RPCError) {
		return valResp{Value: req.Name, ReqID: env.ReqID}, nil
	})
	RegisterOptionalWrite(reg, "opt_write", 0, func(_ context.Context, env protocol.SignedWriteEnvelope, req reqPayload) (valResp, *protocol.RPCError) {
		return valResp{Value: req.Name, ReqID: env.ReqID}, nil
	})

	ctx := context.Background()

	// 1. Empty read returns concrete value type (not forced to pointer).
	res, rpcErr := reg.Dispatch(ctx, g, "empty_read", nil)
	if rpcErr != nil || res.(valResp).Value != "ok" {
		t.Fatalf("empty_read = (%#v, %+v), want valResp{Value:\"ok\"}", res, rpcErr)
	}

	// 2. Typed read decodes JSON and rejects malformed JSON with exact message.
	res, rpcErr = reg.Dispatch(ctx, g, "typed_read", json.RawMessage(`{"name":"hydra"}`))
	if rpcErr != nil || res.(valResp).Value != "hello:hydra" {
		t.Fatalf("typed_read = (%#v, %+v)", res, rpcErr)
	}
	if _, rpcErr = reg.Dispatch(ctx, g, "typed_read", json.RawMessage(`{bad`)); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest || rpcErr.Message != "invalid typed_read payload" {
		t.Fatalf("typed_read malformed = %+v, want ERR_BAD_REQUEST / invalid typed_read payload", rpcErr)
	}

	// 3. Optional read accepts nil, empty, null, and valid JSON; rejects malformed JSON.
	for _, raw := range []json.RawMessage{nil, json.RawMessage(``), json.RawMessage(`null`), json.RawMessage(`  null  `)} {
		res, rpcErr = reg.Dispatch(ctx, g, "opt_read", raw)
		if rpcErr != nil || res.(map[string]any)["name"] != "" {
			t.Fatalf("opt_read(%q) = (%#v, %+v)", string(raw), res, rpcErr)
		}
	}
	if _, rpcErr = reg.Dispatch(ctx, g, "opt_read", json.RawMessage(`{"name":123}`)); rpcErr == nil || rpcErr.Message != "invalid opt_read payload" {
		t.Fatalf("opt_read type mismatch = %+v", rpcErr)
	}

	// 4. Typed & optional writes enforce ControlGuard signature and pass envelope through.
	sign := func(action, reqID, nonce, payload string) json.RawMessage {
		env := protocol.SignedWriteEnvelope{
			ReqID:     reqID,
			MachineID: "m_gen_test",
			Action:    action,
			IssuedAt:  time.Now().Unix(),
			Nonce:     nonce,
			Payload:   json.RawMessage(payload),
		}
		canon, err := protocol.CanonicalWriteBytes(env)
		if err != nil {
			t.Fatal(err)
		}
		env.OwnerSig = crypto.SignBytes(ownerPriv, canon)
		b, _ := json.Marshal(env)
		return b
	}
	if _, rpcErr = reg.Dispatch(ctx, g, "typed_write", json.RawMessage(`{"name":"unsigned"}`)); rpcErr == nil {
		t.Fatalf("expected unsigned typed_write rejected")
	}
	res, rpcErr = reg.Dispatch(ctx, g, "typed_write", sign("typed_write", "r-1", "n-1", `{"name":"ok"}`))
	if rpcErr != nil || res.(valResp) != (valResp{Value: "ok", ReqID: "r-1"}) {
		t.Fatalf("typed_write = (%#v, %+v)", res, rpcErr)
	}
	if _, rpcErr = reg.Dispatch(ctx, g, "typed_write", sign("typed_write", "r-2", "n-2", `{"name":42}`)); rpcErr == nil || rpcErr.Message != "invalid typed_write payload" {
		t.Fatalf("typed_write type mismatch = %+v", rpcErr)
	}
	res, rpcErr = reg.Dispatch(ctx, g, "opt_write", sign("opt_write", "r-3", "n-3", `{}`))
	if rpcErr != nil || res.(valResp) != (valResp{Value: "", ReqID: "r-3"}) {
		t.Fatalf("opt_write = (%#v, %+v)", res, rpcErr)
	}
}

func TestFormatEventNotificationCoversAllSixNotifyingEvents(t *testing.T) {
	cases := []struct {
		action     string
		payload    any
		wantPath   string
		wantSubstr string
	}{
		{
			action: "session.turn_completed",
			payload: protocol.TurnCompletedEvent{
				MachineName: "MacMini", AgentType: "codex", ProjectName: "Hydra",
				SessionID: "s 1", Title: "Refactor", Preview: "Done!", Notify: true,
			},
			wantPath:   "/m/m_1/s/s%201",
			wantSubstr: "Done!",
		},
		{
			action: "session.interaction_requested",
			payload: protocol.InteractionRequestedEvent{
				MachineName: "MacMini",
				ProjectName: "Hydra",
				PendingInteraction: protocol.PendingInteraction{
					AgentType: "agy",
					SessionID: "s2",
					Kind:      "question",
					Summary:   "Proceed?",
				},
				Notify: true,
			},
			wantPath:   "/m/m_1/s/s2",
			wantSubstr: "Question: Proceed?",
		},
		{
			action: protocol.EventTaskAskOpened,
			payload: protocol.TaskAskOpenedEvent{
				MachineName: "MacMini", ProjectName: "Hydra",
				Ask: protocol.TaskAskItem{Prompt: "Approve deploy?"}, Notify: true,
			},
			wantPath:   "/#tasks",
			wantSubstr: "Approve deploy?",
		},
		{
			action: protocol.EventTaskChainCompleted,
			payload: protocol.TaskChainCompletedEvent{
				MachineName: "MacMini", ProjectName: "Hydra", Status: "completed",
				Title: "Build pipeline", Notify: true,
			},
			wantPath:   "/#tasks",
			wantSubstr: "Build pipeline",
		},
		{
			action: protocol.EventTaskGroupUpdated,
			payload: protocol.TaskGroupSummary{
				MachineName: "MacMini", ProjectName: "Hydra", Status: "pending_approval",
				Title: "Phase 1", Notify: true,
			},
			wantPath:   "/#tasks",
			wantSubstr: "Phase 1",
		},
		{
			action: protocol.EventWorkroomNeedsAttention,
			payload: protocol.WorkroomNeedsAttentionEvent{
				MachineName: "MacMini", Title: "Needs review", Body: "Ready for merge", Notify: true,
			},
			wantPath:   "/#coworkers",
			wantSubstr: "Ready for merge",
		},
	}

	for _, tc := range cases {
		raw, _ := json.Marshal(tc.payload)
		meta := formatEventNotification("m_1", "FallbackMac", tc.action, raw)
		if meta == nil || !meta.Notify {
			t.Fatalf("%s: expected non-nil Notify=true meta", tc.action)
		}
		if meta.Path != tc.wantPath {
			t.Fatalf("%s: path=%q want %q", tc.action, meta.Path, tc.wantPath)
		}
		if !strings.Contains(meta.Body, tc.wantSubstr) {
			t.Fatalf("%s: body=%q missing %q", tc.action, meta.Body, tc.wantSubstr)
		}
	}

	// High-frequency non-notifying event returns nil (preserves Hub fast path).
	if meta := formatEventNotification("m_1", "MacMini", "session.live_update", json.RawMessage(`{}`)); meta != nil {
		t.Fatalf("expected nil notification meta for session.live_update, got %+v", meta)
	}
}

func TestActiveConnTwoLaneHighPriPreemptsBulk(t *testing.T) {
	received := make(chan string, 16)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		for {
			mt, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			if mt == websocket.MessageText {
				received <- "high:" + string(data)
			} else {
				received <- "bulk:" + string(data)
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()

	ac := newActiveConn(conn, ctx, 5*time.Second)
	gate := make(chan struct{})
	ac.writeGate.Store(&gate)

	// Queue bulk-1 first (blocks in writeOne at gate), then queue bulk-2..bulk-4 + high-1..high-2.
	b1Done := make(chan error, 1)
	go func() { b1Done <- ac.enqueue(ctx, ac.bulk, websocket.MessageBinary, []byte("b1")) }()
	time.Sleep(15 * time.Millisecond) // let b1 enter writeOne and block on gate

	errCh := make(chan error, 5)
	for _, label := range []string{"b2", "b3", "b4"} {
		lbl := label
		go func() { errCh <- ac.enqueue(ctx, ac.bulk, websocket.MessageBinary, []byte(lbl)) }()
	}
	for _, label := range []string{"h1", "h2"} {
		lbl := label
		go func() { errCh <- ac.enqueue(ctx, ac.highPri, websocket.MessageText, []byte(lbl)) }()
	}
	time.Sleep(25 * time.Millisecond)

	// Release gate -> after in-progress b1 finishes, highPri frames h1/h2 MUST arrive before remaining bulk!
	ac.writeGate.Store(nil)
	close(gate)

	var order []string
	for i := 0; i < 6; i++ {
		select {
		case msg := <-received:
			order = append(order, msg)
		case <-ctx.Done():
			t.Fatalf("timed out reading frames, got %v", order)
		}
	}
	// After b1 (index 0), indices 1 & 2 must be high-priority frames preempting queued bulk frames!
	if !strings.HasPrefix(order[1], "high:") || !strings.HasPrefix(order[2], "high:") {
		t.Fatalf("expected highPri frames to preempt queued bulk frames right after in-flight b1, got order=%v", order)
	}
}
