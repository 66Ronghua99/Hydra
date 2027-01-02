package relay

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/compress"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestIsKnownActionCoversCLIAccountRPCs(t *testing.T) {
	allowed := []string{
		protocol.ActionListCLIAccounts,
		protocol.ActionGetCLILoginStatus,
		protocol.ActionStartCLILogin,
		protocol.ActionSubmitCLILoginCode,
		protocol.ActionCancelCLILogin,
		protocol.ActionSwitchCLIAccount,
		protocol.ActionRefreshCLIAccount,
		protocol.ActionUpdateCLIAccount,
		protocol.ActionDeleteCLIAccount,
	}
	for _, action := range allowed {
		if !isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == true", action)
		}
	}

	// Events must not be accepted as RPC actions.
	disallowed := []string{
		protocol.EventCLIAccountUpdated,
		protocol.EventCLILoginUpdated,
	}
	for _, action := range disallowed {
		if isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == false", action)
		}
	}
}

func TestIsKnownActionCoversCoworkerRPCs(t *testing.T) {
	allowed := []string{
		// Read RPCs (4)
		protocol.ActionListCoworkers,
		protocol.ActionGetCoworker,
		protocol.ActionListWorkrooms,
		protocol.ActionGetWorkroom,
		// Signed Write RPCs (16)
		protocol.ActionCreateCoworker,
		protocol.ActionUpdateCoworker,
		protocol.ActionDeleteCoworker,
		protocol.ActionTrustCoworker,
		protocol.ActionAIDraftCoworker,
		protocol.ActionCancelCoworkerDraft,
		protocol.ActionDismissCoworkerDraft,
		protocol.ActionCreateWorkroom,
		protocol.ActionUpdateWorkroom,
		protocol.ActionPostWorkroomMessage,
		protocol.ActionPauseWorkroom,
		protocol.ActionResumeWorkroom,
		protocol.ActionAcknowledgeWorkroom,
		protocol.ActionArchiveWorkroom,
		protocol.ActionUnarchiveWorkroom,
		protocol.ActionDeleteWorkroom,
		protocol.ActionInviteWorkroomMember,
		protocol.ActionRemoveWorkroomMember,
		protocol.ActionUpdateWorkroomMemberAccess,
		protocol.ActionSetWorkroomLead,
		protocol.ActionRefreshWorkroomMember,
		protocol.ActionRefreshWorkroomAll,
		protocol.ActionAbortWorkroomMember,
		protocol.ActionGetWorkroomMemory,
		protocol.ActionListMemoryCandidates,
		protocol.ActionListMemoryRevisions,
		protocol.ActionUpdateWorkroomMemory,
		protocol.ActionPromoteMemoryCandidate,
		protocol.ActionDismissMemoryCandidate,
		protocol.ActionRollbackMemoryRevision,
		protocol.ActionListWorkroomSchedules,
		protocol.ActionCreateWorkroomSchedule,
		protocol.ActionUpdateWorkroomSchedule,
		protocol.ActionDeleteWorkroomSchedule,
		protocol.ActionTriggerWorkroomSchedule,
		protocol.ActionListCoworkerSkills,
		protocol.ActionGetCoworkerSkill,
		protocol.ActionGetCoworkerSetupSession,
		protocol.ActionDeleteCoworkerSkill,
		protocol.ActionStartCoworkerSetupSession,
		protocol.ActionSendCoworkerSetupPrompt,
		protocol.ActionRespondCoworkerSetupInteraction,
		protocol.ActionAbortCoworkerSetupTurn,
		protocol.ActionCloseCoworkerSetupSession,
	}
	if len(allowed) != 48 {
		t.Fatalf("expected 48 coworker actions, got %d", len(allowed))
	}
	for _, action := range allowed {
		if !isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == true", action)
		}
	}

	disallowed := []string{
		protocol.EventCoworkerRosterUpdated,
		protocol.EventCoworkerDraftJobUpdated,
		protocol.EventCoworkerSetupSessionUpdated,
		protocol.EventWorkroomUpdated,
		protocol.EventWorkroomDeleted,
		protocol.EventWorkroomMessage,
		protocol.EventWorkroomMemberStatus,
		protocol.EventWorkroomNeedsAttention,
		protocol.EventWorkroomSchedulesUpdated,
	}
	for _, action := range disallowed {
		if isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == false", action)
		}
	}
}

func TestRPCTimeoutForAction(t *testing.T) {
	if rpcTimeout != 30*time.Second {
		t.Fatalf("expected default rpcTimeout 30s, got %v", rpcTimeout)
	}
	if got := rpcTimeoutForAction(protocol.ActionAIDraftCoworker); got != aiDraftCoworkerRPCTimeout || got < 125*time.Second {
		t.Fatalf("expected ActionAIDraftCoworker timeout >= 125s, got %v", got)
	}
	if got := rpcTimeoutForAction(protocol.ActionRefreshCLIAccount); got != refreshAccountRPCTimeout || got < 65*time.Second {
		t.Fatalf("expected ActionRefreshCLIAccount timeout >= 65s, got %v", got)
	}
	if got := rpcTimeoutForAction(protocol.ActionSelfUpdate); got != selfUpdateRPCTimeout || got < 6*time.Minute+15*time.Second {
		t.Fatalf("expected ActionSelfUpdate timeout >= 6m15s, got %v", got)
	}
	if fileTreeRPCTimeout != 50*time.Second || rpcTimeoutForAction(protocol.ActionFileTree) != fileTreeRPCTimeout {
		t.Fatalf("expected ActionFileTree timeout 50s, got %v", rpcTimeoutForAction(protocol.ActionFileTree))
	}
	if rpcTimeoutForAction(protocol.ActionFileDelete) != fileTreeRPCTimeout {
		t.Fatalf("expected ActionFileDelete timeout 50s, got %v", rpcTimeoutForAction(protocol.ActionFileDelete))
	}
	if fileReadRPCTimeout != 65*time.Second || rpcTimeoutForAction(protocol.ActionFileRead) != fileReadRPCTimeout {
		t.Fatalf("expected ActionFileRead timeout 65s, got %v", rpcTimeoutForAction(protocol.ActionFileRead))
	}
	if rawFileRPCTimeout != 95*time.Second || RawFileRPCTimeout() != 95*time.Second {
		t.Fatalf("expected rawFileRPCTimeout 95s, got %v", rawFileRPCTimeout)
	}
	rt := &Router{}
	if got := rt.effectiveRawFileTimeout(); got != 95*time.Second {
		t.Fatalf("expected default effectiveRawFileTimeout 95s, got %v", got)
	}
	rt.rawFileTimeoutOverride = 250 * time.Millisecond
	if got := rt.effectiveRawFileTimeout(); got != 250*time.Millisecond {
		t.Fatalf("expected overridden effectiveRawFileTimeout 250ms, got %v", got)
	}
	if got := rpcTimeoutForAction(protocol.ActionListCoworkers); got != rpcTimeout {
		t.Fatalf("expected default rpcTimeout %v, got %v", rpcTimeout, got)
	}

	// All 7 TaskHub async draft actions MUST be allowlisted and MUST use default short rpcTimeout.
	taskHubDraftActions := []string{
		protocol.ActionListTaskHubDrafts,
		protocol.ActionGetTaskHubDraft,
		protocol.ActionStartTaskHubDraft,
		protocol.ActionCancelTaskHubDraft,
		protocol.ActionRetryTaskHubDraft,
		protocol.ActionApplyTaskHubDraft,
		protocol.ActionDismissTaskHubDraft,
	}
	for _, action := range taskHubDraftActions {
		if !isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == true", action)
		}
		if got := rpcTimeoutForAction(action); got != rpcTimeout {
			t.Fatalf("expected async TaskHub draft action %q to use default short rpcTimeout %v, got %v", action, rpcTimeout, got)
		}
	}
	if isMachineRelayAction(protocol.EventTaskHubDraftJobUpdated) {
		t.Fatalf("event %q must not be accepted as RPC action", protocol.EventTaskHubDraftJobUpdated)
	}

	// All 5 Workroom Schedule actions MUST be allowlisted and use default short rpcTimeout.
	workroomScheduleActions := []string{
		protocol.ActionListWorkroomSchedules,
		protocol.ActionCreateWorkroomSchedule,
		protocol.ActionUpdateWorkroomSchedule,
		protocol.ActionDeleteWorkroomSchedule,
		protocol.ActionTriggerWorkroomSchedule,
	}
	for _, action := range workroomScheduleActions {
		if !isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == true", action)
		}
		if got := rpcTimeoutForAction(action); got != rpcTimeout {
			t.Fatalf("expected Workroom schedule action %q to use default short rpcTimeout %v, got %v", action, rpcTimeout, got)
		}
	}
	if isMachineRelayAction(protocol.EventWorkroomSchedulesUpdated) {
		t.Fatalf("event %q must not be accepted as RPC action", protocol.EventWorkroomSchedulesUpdated)
	}

	// All 9 Coworker private skills & setup session actions MUST be allowlisted and use default short rpcTimeout.
	coworkerSkillsSetupActions := []string{
		protocol.ActionListCoworkerSkills,
		protocol.ActionGetCoworkerSkill,
		protocol.ActionGetCoworkerSetupSession,
		protocol.ActionDeleteCoworkerSkill,
		protocol.ActionStartCoworkerSetupSession,
		protocol.ActionSendCoworkerSetupPrompt,
		protocol.ActionRespondCoworkerSetupInteraction,
		protocol.ActionAbortCoworkerSetupTurn,
		protocol.ActionCloseCoworkerSetupSession,
	}
	for _, action := range coworkerSkillsSetupActions {
		if !isMachineRelayAction(action) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == true", action)
		}
		if got := rpcTimeoutForAction(action); got != rpcTimeout {
			t.Fatalf("expected Coworker skill/setup action %q to use default short rpcTimeout %v, got %v", action, rpcTimeout, got)
		}
	}
	if isMachineRelayAction(protocol.EventCoworkerSetupSessionUpdated) {
		t.Fatalf("event %q must not be accepted as RPC action", protocol.EventCoworkerSetupSessionUpdated)
	}
}

func TestWorkroomNeedsAttentionOfflinePushAndSilentWhenOnline(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "coworker-box")

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	sendAttention := func(ev protocol.WorkroomNeedsAttentionEvent) {
		t.Helper()
		payload, _ := json.Marshal(ev)
		frameBytes, _ := json.Marshal(protocol.WireFrame{
			Type:      protocol.FrameTypeEvent,
			Action:    protocol.EventWorkroomNeedsAttention,
			MachineID: machineID,
			Payload:   payload,
		})
		if err := agentConn.Write(ctx, websocket.MessageText, frameBytes); err != nil {
			t.Fatalf("write workroom.needs_attention event: %v", err)
		}
	}

	// 1. Offline client + Notify=true -> triggers push notification.
	sendAttention(protocol.WorkroomNeedsAttentionEvent{
		MachineID:   machineID,
		MachineName: "coworker-box",
		RoomID:      "rm-1",
		Title:       "Workroom needs decision",
		Body:        "@owner please approve API shape",
		Notify:      true,
	})
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && env.pushHits.Load() < 1 {
		time.Sleep(20 * time.Millisecond)
	}
	if got := env.pushHits.Load(); got != 1 {
		t.Fatalf("expected 1 offline push for workroom.needs_attention, got %d", got)
	}

	// 2. Offline client + Notify=false -> suppressed.
	sendAttention(protocol.WorkroomNeedsAttentionEvent{
		MachineID:   machineID,
		MachineName: "coworker-box",
		RoomID:      "rm-1",
		Title:       "Silent update",
		Body:        "Should not push",
		Notify:      false,
	})
	time.Sleep(150 * time.Millisecond)
	if got := env.pushHits.Load(); got != 1 {
		t.Fatalf("expected Notify=false to suppress push, got %d hits", got)
	}

	// 3. Connect an authenticated client WS -> event relayed to client, offline push suppressed.
	clientWSURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	header := http.Header{}
	for _, c := range cookies {
		header.Add("Cookie", c.Name+"="+c.Value)
	}
	clientConn, _, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatalf("dial /ws/client: %v", err)
	}
	defer clientConn.CloseNow()

	regDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(regDeadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	sendAttention(protocol.WorkroomNeedsAttentionEvent{
		MachineID:   machineID,
		MachineName: "coworker-box",
		RoomID:      "rm-1",
		Title:       "While client online",
		Body:        "@owner check live UI",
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
	if gotFrame.Action != protocol.EventWorkroomNeedsAttention {
		t.Fatalf("expected relayed %s, got %+v", protocol.EventWorkroomNeedsAttention, gotFrame)
	}
	time.Sleep(150 * time.Millisecond)
	if got := env.pushHits.Load(); got != 1 {
		t.Fatalf("expected offline push suppressed while client online, got %d hits", got)
	}
}

func TestClientWSTailscaleServeOriginAlignment(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)

	// Reconfigure router as running behind local tailscale serve with public MagicDNS HTTPS origin.
	env.rt.publicBaseURL = "https://hydra-mac.tail1234.ts.net"
	env.rt.SetTailscaleServe(true)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	clientWSURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	makeHeader := func(origin, secFetch string) http.Header {
		h := http.Header{}
		for _, c := range cookies {
			h.Add("Cookie", c.Name+"="+c.Value)
		}
		if origin != "" {
			h.Set("Origin", origin)
		}
		if secFetch != "" {
			h.Set("Sec-Fetch-Site", secFetch)
		}
		return h
	}

	// 1. Valid public HTTPS MagicDNS Origin succeeds even though TCP Host is loopback 127.0.0.1:<port>.
	conn, _, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
		HTTPHeader: makeHeader("https://hydra-mac.tail1234.ts.net", "same-origin"),
	})
	if err != nil {
		t.Fatalf("expected tailscale public Origin to succeed over loopback proxy, got: %v", err)
	}
	_ = conn.CloseNow()

	// 2. Reject HTTP scheme downgrade, raw loopback origin, cross-origin, and cross-site Sec-Fetch-Site.
	for _, tc := range []struct {
		name     string
		origin   string
		secFetch string
	}{
		{name: "http downgrade", origin: "http://hydra-mac.tail1234.ts.net", secFetch: "same-origin"},
		{name: "raw loopback origin", origin: env.srv.URL, secFetch: "same-origin"},
		{name: "cross-origin", origin: "https://evil.example.com", secFetch: "cross-site"},
		{name: "cross-site fetch metadata", origin: "https://hydra-mac.tail1234.ts.net", secFetch: "cross-site"},
		{name: "same-site sibling", origin: "https://hydra-mac.tail1234.ts.net", secFetch: "same-site"},
		{name: "none fetch metadata rejected", origin: "https://hydra-mac.tail1234.ts.net", secFetch: "none"},
	} {
		badConn, resp, dialErr := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
			HTTPHeader: makeHeader(tc.origin, tc.secFetch),
		})
		if dialErr == nil {
			_ = badConn.CloseNow()
			t.Fatalf("%s: expected 403 rejection, got upgraded WS", tc.name)
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			var code int
			if resp != nil {
				code = resp.StatusCode
			}
			t.Fatalf("%s: expected 403, got %d (err=%v)", tc.name, code, dialErr)
		}
	}

	// 3. Duplicate Origin or Sec-Fetch-Site headers on /ws/client must fail closed (403).
	for _, tc := range []struct {
		name string
		hdr  func() http.Header
	}{
		{
			name: "duplicate Origin",
			hdr: func() http.Header {
				h := makeHeader("", "same-origin")
				h.Add("Origin", "https://hydra-mac.tail1234.ts.net")
				h.Add("Origin", "https://evil.example.com")
				return h
			},
		},
		{
			name: "duplicate Sec-Fetch-Site",
			hdr: func() http.Header {
				h := makeHeader("https://hydra-mac.tail1234.ts.net", "")
				h.Add("Sec-Fetch-Site", "same-origin")
				h.Add("Sec-Fetch-Site", "cross-site")
				return h
			},
		},
	} {
		badConn, resp, dialErr := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
			HTTPHeader: tc.hdr(),
		})
		if dialErr == nil {
			_ = badConn.CloseNow()
			t.Fatalf("%s: expected 403 rejection, got upgraded WS", tc.name)
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			var code int
			if resp != nil {
				code = resp.StatusCode
			}
			t.Fatalf("%s: expected 403, got %d (err=%v)", tc.name, code, dialErr)
		}
	}
}

type wsReadSpyConn struct {
	net.Conn
	mu        sync.Mutex
	capturing bool
	buf       bytes.Buffer
}

func (c *wsReadSpyConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.mu.Lock()
		if c.capturing {
			_, _ = c.buf.Write(p[:n])
		}
		c.mu.Unlock()
	}
	return n, err
}

func (c *wsReadSpyConn) startCapture() {
	c.mu.Lock()
	c.buf.Reset()
	c.capturing = true
	c.mu.Unlock()
}

func (c *wsReadSpyConn) takeCaptured() []byte {
	c.mu.Lock()
	out := append([]byte(nil), c.buf.Bytes()...)
	c.buf.Reset()
	c.mu.Unlock()
	return out
}

type wsRawFrameInfo struct {
	rsv1       bool
	opcode     byte
	payloadLen int
}

// parseServerWSFrames parses one or more unmasked server->client RFC 6455 frames.
func parseServerWSFrames(raw []byte) ([]wsRawFrameInfo, error) {
	var frames []wsRawFrameInfo
	off := 0
	for off < len(raw) {
		if off+2 > len(raw) {
			return nil, fmt.Errorf("truncated ws frame header at %d/%d", off, len(raw))
		}
		b0, b1 := raw[off], raw[off+1]
		off += 2
		rsv1 := (b0 & 0x40) != 0
		opcode := b0 & 0x0f
		masked := (b1 & 0x80) != 0
		plen := int(b1 & 0x7f)
		switch plen {
		case 126:
			if off+2 > len(raw) {
				return nil, fmt.Errorf("truncated 16-bit ws length")
			}
			plen = int(binary.BigEndian.Uint16(raw[off : off+2]))
			off += 2
		case 127:
			if off+8 > len(raw) {
				return nil, fmt.Errorf("truncated 64-bit ws length")
			}
			plen = int(binary.BigEndian.Uint64(raw[off : off+8]))
			off += 8
		}
		if masked {
			off += 4
		}
		if off+plen > len(raw) {
			return nil, fmt.Errorf("truncated ws payload: need %d have %d", plen, len(raw)-off)
		}
		off += plen
		frames = append(frames, wsRawFrameInfo{rsv1: rsv1, opcode: opcode, payloadLen: plen})
	}
	return frames, nil
}

func TestClientWSCompressionThreshold8KiBAndReadLimits(t *testing.T) {
	if clientCompressionThreshold != 8<<10 {
		t.Fatalf("clientCompressionThreshold = %d, want %d (8 KiB)", clientCompressionThreshold, 8<<10)
	}

	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var (
		spyMu sync.Mutex
		spy   *wsReadSpyConn
	)
	spyClient := &http.Client{
		Transport: &http.Transport{
			DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
				rawConn, err := (&net.Dialer{}).DialContext(dctx, network, addr)
				if err != nil {
					return nil, err
				}
				wrapped := &wsReadSpyConn{Conn: rawConn}
				spyMu.Lock()
				spy = wrapped
				spyMu.Unlock()
				return wrapped, nil
			},
		},
	}

	clientWSURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	hdr := http.Header{}
	for _, c := range cookies {
		hdr.Add("Cookie", c.Name+"="+c.Value)
	}
	hdr.Set("Origin", env.srv.URL)

	compConn, compResp, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
		HTTPClient:      spyClient,
		HTTPHeader:      hdr,
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		t.Fatalf("dial /ws/client: %v", err)
	}
	defer compConn.CloseNow()
	compConn.SetReadLimit(1 << 20)

	ext := compResp.Header.Get("Sec-WebSocket-Extensions")
	if !strings.Contains(ext, "permessage-deflate") ||
		!strings.Contains(ext, "server_no_context_takeover") ||
		!strings.Contains(ext, "client_no_context_takeover") {
		t.Fatalf("expected permessage-deflate with no_context_takeover, got %q", ext)
	}

	// Wait for client registration.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	spyMu.Lock()
	activeSpy := spy
	spyMu.Unlock()
	if activeSpy == nil {
		t.Fatalf("expected spy conn to be captured")
	}

	// 1. Small event (< 8 KiB, ~1 KiB streaming delta): RSV1 MUST be 0 (uncompressed).
	activeSpy.startCapture()
	smallDelta := strings.Repeat("delta-token-", 80) // ~960 B
	if delivered := env.rt.BroadcastEvent("session.live_update", map[string]any{"delta": smallDelta}); delivered != 1 {
		t.Fatalf("small BroadcastEvent delivered=%d, want 1", delivered)
	}
	_, smallDecoded, err := compConn.Read(ctx)
	if err != nil {
		t.Fatalf("read small event: %v", err)
	}
	if len(smallDecoded) >= clientCompressionThreshold {
		t.Fatalf("expected small event < %d B, got %d", clientCompressionThreshold, len(smallDecoded))
	}
	smallWire := activeSpy.takeCaptured()
	smallFrames, err := parseServerWSFrames(smallWire)
	if err != nil || len(smallFrames) == 0 {
		t.Fatalf("parse small wire frames failed: frames=%+v err=%v", smallFrames, err)
	}
	for _, f := range smallFrames {
		if f.opcode == 1 && f.rsv1 {
			t.Fatalf("expected RSV1=0 for < 8 KiB WS frame (%d B), got RSV1=1", len(smallDecoded))
		}
	}

	// 2. Large event (> 8 KiB, ~24 KiB Workroom batch): RSV1 MUST be 1 and wire reduction >= 60%.
	activeSpy.startCapture()
	type batchMsg struct {
		ID   int    `json:"id"`
		From string `json:"from"`
		Body string `json:"body"`
	}
	batch := make([]batchMsg, 180)
	for i := range batch {
		batch[i] = batchMsg{
			ID:   i + 1,
			From: "coworker:zerg",
			Body: fmt.Sprintf("Message #%d: Verified Hub HTTP gzip + 8 KiB /ws/client threshold with zero context takeover.", i+1),
		}
	}
	if delivered := env.rt.BroadcastEvent("workroom.message", map[string]any{"room_id": "rm-bench", "messages": batch}); delivered != 1 {
		t.Fatalf("large BroadcastEvent delivered=%d, want 1", delivered)
	}
	_, largeDecoded, err := compConn.Read(ctx)
	if err != nil {
		t.Fatalf("read large event: %v", err)
	}
	if len(largeDecoded) < 20*1024 {
		t.Fatalf("expected large event >= 20 KiB, got %d", len(largeDecoded))
	}
	largeWire := activeSpy.takeCaptured()
	largeFrames, err := parseServerWSFrames(largeWire)
	if err != nil || len(largeFrames) == 0 {
		t.Fatalf("parse large wire frames failed: frames=%+v err=%v", largeFrames, err)
	}
	sawCompressed := false
	wirePayloadBytes := 0
	for _, f := range largeFrames {
		if f.opcode == 1 || f.opcode == 0 {
			if f.opcode == 1 && f.rsv1 {
				sawCompressed = true
			}
			wirePayloadBytes += f.payloadLen
		}
	}
	if !sawCompressed {
		t.Fatalf("expected RSV1=1 for > 8 KiB WS frame (%d B), frames=%+v", len(largeDecoded), largeFrames)
	}
	reduction := 1.0 - float64(wirePayloadBytes)/float64(len(largeDecoded))
	if reduction < 0.60 {
		t.Fatalf("expected >= 60%% WS wire reduction on ~24KB event, got %.1f%% (%d -> %d B)", reduction*100, len(largeDecoded), wirePayloadBytes)
	}
	t.Logf("/ws/client >8KiB deflate reduction: %d B -> %d B (%.1f%% saved)", len(largeDecoded), wirePayloadBytes, reduction*100)

	// 3. clientReadLimit (64 KiB) enforced on DECOMPRESSED payload (zip-bomb defense [G1-4]).
	// A 128 KiB highly-compressible frame compresses to < 1 KiB on the wire, yet Hub MUST reject it.
	bombConn, _, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
		HTTPHeader:      hdr,
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		t.Fatalf("dial clientReadLimit conn: %v", err)
	}
	defer bombConn.CloseNow()
	clientBomb := bytes.Repeat([]byte("Z"), clientReadLimit+64*1024)
	_ = bombConn.Write(ctx, websocket.MessageText, clientBomb)
	if _, _, err := bombConn.Read(ctx); err == nil {
		t.Fatalf("expected compressed >64KiB client->Hub frame to be rejected by clientReadLimit")
	}

	// 4. agentReadLimit (16 MiB) enforced on DECOMPRESSED payload (zip-bomb defense [G1-4]).
	machineID, _, mPriv := env.enrollMachine(t, cookies, "zipbomb-agent")
	agentConn, _, err := dialAndAuthAgentWithOpts(t, ctx, env.srv.URL, machineID, mPriv, &websocket.DialOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		t.Fatalf("dial agentReadLimit conn: %v", err)
	}
	defer agentConn.CloseNow()
	agentBomb := bytes.Repeat([]byte("A"), agentReadLimit+1024*1024)
	_ = agentConn.Write(ctx, websocket.MessageText, agentBomb)
	if _, _, err := agentConn.Read(ctx); err == nil {
		t.Fatalf("expected compressed >16MiB agent->Hub frame to be rejected by agentReadLimit")
	}
}

func TestStreamSessionsWithGzipMiddlewareRealTimeFlush(t *testing.T) {
	// Verify real Router.handleStreamSessions wrapped by compress.Wrap delivers
	// machine A's gzipped NDJSON line immediately (< 150ms) while machine B delays 400ms.
	dbPath := filepath.Join(t.TempDir(), "hub.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	pwHash, _ := crypto.HashPassword("owner-pass-123")
	totpSecret, _ := crypto.GenerateTOTPSecret()
	ownerPub, _, _ := crypto.DeriveOwnerKeyFromPassphrase("vault-pass-123", []byte("0123456789abcdef"))
	if err := st.InitOwner(store.OwnerAuth{
		PasswordHash:   pwHash,
		TOTPSecret:     totpSecret,
		VaultSalt:      []byte("0123456789abcdef"),
		OwnerPubKey:    crypto.EncodePublicKey(ownerPub),
		RecoveryHashes: []string{},
		JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
	}); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	authSvc := auth.NewService(st, false, nil)
	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)
	srv := httptest.NewServer(compress.Wrap(mux))
	t.Cleanup(srv.Close)

	rt := NewRouter(st, authSvc, nil, srv.URL)
	rt.RegisterRoutes(mux)

	env := &testHubEnv{
		st:         st,
		authSvc:    authSvc,
		rt:         rt,
		srv:        srv,
		totpSecret: totpSecret,
		ownerPub:   ownerPub,
	}
	cookies := env.loginOwner(t)
	fastID, _, fastPriv := env.enrollMachine(t, cookies, "fast-box")
	slowID, _, slowPriv := env.enrollMachine(t, cookies, "slow-box")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	fastConn, err := dialAndAuthAgent(t, ctx, srv.URL, fastID, fastPriv)
	if err != nil {
		t.Fatalf("dial fast agent: %v", err)
	}
	defer fastConn.CloseNow()

	slowConn, err := dialAndAuthAgent(t, ctx, srv.URL, slowID, slowPriv)
	if err != nil {
		t.Fatalf("dial slow agent: %v", err)
	}
	defer slowConn.CloseNow()

	serveAgent := func(conn *websocket.Conn, machineID string, delay time.Duration) {
		payload, _ := json.Marshal(map[string]any{
			"mode": "control",
			"sessions": []map[string]any{
				{"id": "s-" + machineID, "title": strings.Repeat("session-title-", 35)},
			},
		})
		for {
			_, raw, rErr := conn.Read(ctx)
			if rErr != nil {
				return
			}
			var req protocol.WireFrame
			if json.Unmarshal(raw, &req) != nil || req.Type != protocol.FrameTypeRPCRequest {
				continue
			}
			time.Sleep(delay)
			respBytes, _ := json.Marshal(protocol.WireFrame{
				Type:      protocol.FrameTypeRPCResponse,
				ID:        req.ID,
				Action:    req.Action,
				MachineID: machineID,
				Payload:   payload,
			})
			_ = conn.Write(ctx, websocket.MessageText, respBytes)
		}
	}
	go serveAgent(fastConn, fastID, 10*time.Millisecond)
	go serveAgent(slowConn, slowID, 400*time.Millisecond)

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/machines/sessions/stream", nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	req.Header.Set("Accept-Encoding", "gzip")

	start := time.Now()
	resp, err := rawClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	if ce := resp.Header.Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("Content-Encoding=%q, want gzip", ce)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", cc)
	}
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("unexpected Content-Length=%q on gzipped stream", cl)
	}

	gr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer gr.Close()

	sc := bufio.NewScanner(gr)
	if !sc.Scan() {
		t.Fatalf("expected first NDJSON line, err=%v", sc.Err())
	}
	firstElapsed := time.Since(start)
	if firstElapsed >= 250*time.Millisecond {
		t.Fatalf("first machine NDJSON line took %v (expected < 250ms before slow machine 400ms)", firstElapsed)
	}
	var firstObj map[string]any
	if err := json.Unmarshal(sc.Bytes(), &firstObj); err != nil {
		t.Fatalf("unmarshal line 1: %v", err)
	}
	if firstObj["machine_id"] != fastID {
		t.Fatalf("expected fast machine %s first, got %v", fastID, firstObj["machine_id"])
	}

	if !sc.Scan() {
		t.Fatalf("expected second NDJSON line, err=%v", sc.Err())
	}
	var secondObj map[string]any
	if err := json.Unmarshal(sc.Bytes(), &secondObj); err != nil {
		t.Fatalf("unmarshal line 2: %v", err)
	}
	if secondObj["machine_id"] != slowID {
		t.Fatalf("expected slow machine %s second, got %v", slowID, secondObj["machine_id"])
	}
	if sc.Scan() {
		t.Fatalf("unexpected extra line: %s", sc.Text())
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}
	t.Logf("real Router handleStreamSessions gzip first line arrived in %v (slow machine delayed 400ms)", firstElapsed)
}

func TestIsKnownActionCoversMachineConfigAndProjectDirRPCs(t *testing.T) {
	allowed := []string{
		protocol.ActionGetMachineConfig,
		protocol.ActionDiscoverCLIBinaries,
		protocol.ActionUpdateMachineConfig,
		protocol.ActionCreateProjectDir,
		protocol.ActionGetMachineCLIStatus,
		protocol.ActionInstallMachineCLI,
		protocol.ActionCancelMachineCLIInstall,
		protocol.ActionRestartMachineAgent,
	}
	for _, act := range allowed {
		if !isMachineRelayAction(act) {
			t.Fatalf("expected Hub relay isMachineRelayAction(%q) == true", act)
		}
		if got := rpcTimeoutForAction(act); got != rpcTimeout {
			t.Fatalf("expected default rpcTimeout (%v) for %s, got %v", rpcTimeout, act, got)
		}
	}
	if isMachineRelayAction(protocol.EventMachineConfigUpdated) {
		t.Fatalf("event %q must not be accepted as RPC action", protocol.EventMachineConfigUpdated)
	}
	if isMachineRelayAction(protocol.EventMachineCLIInstallUpdated) {
		t.Fatalf("event %q must not be accepted as RPC action", protocol.EventMachineCLIInstallUpdated)
	}
}

func TestMachineStatusUpdatesMachineNameInMemoryAndStore(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	machineID, _, mPriv := env.enrollMachine(t, cookies, "OriginalBox")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	sendStatus := func(payload map[string]any) {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		frameBytes, err := json.Marshal(protocol.WireFrame{
			Type:      protocol.FrameTypeEvent,
			Action:    "machine.status",
			MachineID: machineID,
			Payload:   raw,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := agentConn.Write(ctx, websocket.MessageText, frameBytes); err != nil {
			t.Fatalf("write machine.status: %v", err)
		}
	}

	// 1. Valid name updates both live mc.name and store.GetMachine.
	sendStatus(map[string]any{
		"machine_id": machineID,
		"online":     true,
		"mode":       "control",
		"name":       "Renamed Studio Mac",
	})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rec, err := env.st.GetMachine(machineID)
		if err == nil && rec != nil && rec.Name == "Renamed Studio Mac" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	rec, err := env.st.GetMachine(machineID)
	if err != nil || rec == nil || rec.Name != "Renamed Studio Mac" {
		t.Fatalf("expected store machine name updated to 'Renamed Studio Mac', got rec=%+v err=%v", rec, err)
	}
	env.rt.mu.RLock()
	mcName := ""
	if mc, ok := env.rt.machines[machineID]; ok {
		mcName = mc.name
	}
	env.rt.mu.RUnlock()
	if mcName != "Renamed Studio Mac" {
		t.Fatalf("expected in-memory mc.name='Renamed Studio Mac', got %q", mcName)
	}

	// 2. Invalid names (control chars or >64 runes) are ignored.
	sendStatus(map[string]any{
		"machine_id": machineID,
		"online":     true,
		"name":       "bad\nname",
	})
	sendStatus(map[string]any{
		"machine_id": machineID,
		"online":     true,
		"name":       strings.Repeat("x", 65),
	})
	time.Sleep(100 * time.Millisecond)
	rec2, _ := env.st.GetMachine(machineID)
	if rec2 == nil || rec2.Name != "Renamed Studio Mac" {
		t.Fatalf("invalid machine.status name must not overwrite valid name, got %+v", rec2)
	}
}

func TestIsKnownActionCoversCoworkerWorkGroups(t *testing.T) {
	actions := []string{
		protocol.ActionListCoworkerGroups,
		protocol.ActionGetCoworkerGroup,
		protocol.ActionPreviewWorkroomGroupSync,
		protocol.ActionCreateCoworkerGroup,
		protocol.ActionUpdateCoworkerGroup,
		protocol.ActionDeleteCoworkerGroup,
		protocol.ActionImportGroupToWorkroom,
		protocol.ActionSyncWorkroomGroup,
		protocol.ActionUpdateWorkroomGroupLink,
		protocol.ActionUpdateWorkroomOrg,
	}
	for _, a := range actions {
		if !isMachineRelayAction(a) {
			t.Fatalf("expected relay isMachineRelayAction(%q) == true", a)
		}
	}
	if isMachineRelayAction(protocol.EventCoworkerGroupsUpdated) {
		t.Fatalf("event %q must not be accepted as RPC action", protocol.EventCoworkerGroupsUpdated)
	}
}

func TestIsKnownActionCoversMachineAPIKeys(t *testing.T) {
	for _, a := range []string{
		protocol.ActionListMachineAPIKeys,
		protocol.ActionSetMachineAPIKey,
		protocol.ActionDeleteMachineAPIKey,
		protocol.ActionListClaudeProfiles,
		protocol.ActionUpsertClaudeProfile,
		protocol.ActionDeleteClaudeProfile,
		protocol.ActionActivateClaudeProfile,
	} {
		if !isMachineRelayAction(a) {
			t.Fatalf("expected relay isMachineRelayAction(%q) == true", a)
		}
		if got := rpcTimeoutForAction(a); got != rpcTimeout {
			t.Fatalf("rpcTimeoutForAction(%q) = %v, want %v", a, got, rpcTimeout)
		}
	}
}

func TestHandleStreamSessionsBoundedConcurrency(t *testing.T) {
	env := newTestHubEnv(t)
	if got := env.rt.effectiveStreamSessionsConcurrency(); got != maxStreamSessionsConcurrency {
		t.Fatalf("default streamSessionsConcurrency = %d, want %d", got, maxStreamSessionsConcurrency)
	}
	const (
		machineCount   = 12
		maxConcurrency = 3
	)
	env.rt.streamSessionsConcurrencyOverride = maxConcurrency

	cookies := env.loginOwner(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var (
		inFlight    atomic.Int32
		maxInFlight atomic.Int32
	)
	expectedIDs := make(map[string]bool, machineCount)
	for i := 0; i < machineCount; i++ {
		name := fmt.Sprintf("fleet-box-%02d", i)
		machineID, _, mPriv := env.enrollMachine(t, cookies, name)
		expectedIDs[machineID] = false

		conn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
		if err != nil {
			t.Fatalf("dialAndAuthAgent(%s): %v", name, err)
		}
		t.Cleanup(func() { _ = conn.CloseNow() })

		go func(c *websocket.Conn, mid string) {
			payload, _ := json.Marshal(map[string]any{
				"mode":     "control",
				"sessions": []map[string]any{{"id": "s-" + mid}},
			})
			for {
				_, raw, rErr := c.Read(ctx)
				if rErr != nil {
					return
				}
				var req protocol.WireFrame
				if json.Unmarshal(raw, &req) != nil || req.Type != protocol.FrameTypeRPCRequest {
					continue
				}
				cur := inFlight.Add(1)
				for {
					prev := maxInFlight.Load()
					if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(40 * time.Millisecond)
				inFlight.Add(-1)

				respBytes, _ := json.Marshal(protocol.WireFrame{
					Type:      protocol.FrameTypeRPCResponse,
					ID:        req.ID,
					Action:    req.Action,
					MachineID: mid,
					Payload:   payload,
				})
				_ = c.Write(ctx, websocket.MessageText, respBytes)
			}
		}(conn, machineID)
	}

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, env.srv.URL+"/api/machines/sessions/stream", nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /api/machines/sessions/stream: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	sc := bufio.NewScanner(resp.Body)
	received := 0
	for sc.Scan() {
		var line struct {
			MachineID string          `json:"machine_id"`
			Data      json.RawMessage `json:"data"`
			Error     string          `json:"error"`
		}
		if err := json.Unmarshal(sc.Bytes(), &line); err != nil {
			t.Fatalf("invalid NDJSON line %q: %v", sc.Text(), err)
		}
		if line.Error != "" {
			t.Fatalf("unexpected error for %s: %s", line.MachineID, line.Error)
		}
		if _, ok := expectedIDs[line.MachineID]; !ok {
			t.Fatalf("unexpected machine_id %q", line.MachineID)
		}
		expectedIDs[line.MachineID] = true
		received++
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}
	if received != machineCount {
		t.Fatalf("received %d NDJSON lines, want %d", received, machineCount)
	}
	for id, seen := range expectedIDs {
		if !seen {
			t.Fatalf("missing stream response for machine %s", id)
		}
	}
	peak := maxInFlight.Load()
	if peak == 0 || peak > maxConcurrency {
		t.Fatalf("peak concurrent list_sessions RPCs = %d, want in [1, %d]", peak, maxConcurrency)
	}
	if peak < 2 {
		t.Fatalf("expected concurrent fan-out up to %d, observed peak=%d", maxConcurrency, peak)
	}
}
