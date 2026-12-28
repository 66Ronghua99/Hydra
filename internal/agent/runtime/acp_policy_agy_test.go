package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestSummarizeACPRawInputNULOnlyFallsThrough(t *testing.T) {
	raw := json.RawMessage(`{"command":"\u0000\u0000","path":"internal/agent/runtime/acp.go"}`)
	got := summarizeACPRawInput(raw)
	if got != "internal/agent/runtime/acp.go" {
		t.Fatalf("summarizeACPRawInput(%s) = %q, want %q", string(raw), got, "internal/agent/runtime/acp.go")
	}
}

func TestACPDeterministicInteractionSupersededPendingNoSpuriousResolve(t *testing.T) {
	t.Run("permission_superseded", func(t *testing.T) {
		drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
		defer drv.Shutdown(context.Background())

		var mu sync.Mutex
		var requestedIDs []string
		var resolvedIDs []string
		reqCh := make(chan string, 4)
		drv.SetCallbacks(DriverCallbacks{
			OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
				mu.Lock()
				requestedIDs = append(requestedIDs, item.InteractionID)
				mu.Unlock()
				reqCh <- item.InteractionID
			},
			OnInteractionResolved: func(_ SessionKey, interactionID string) {
				mu.Lock()
				resolvedIDs = append(resolvedIDs, interactionID)
				mu.Unlock()
			},
		})

		drv.mu.Lock()
		drv.sessions["s-perm"] = &acpSessionMeta{sessionID: "s-perm", permissionMode: "default", activeTurn: true, turnID: "t1"}
		drv.mu.Unlock()

		permParams := json.RawMessage(`{
			"sessionId": "s-perm",
			"toolCall": {"toolCallId": "tc-1", "title": "Edit file", "kind": "edit"},
			"options": [{"optionId": "allow_once", "name": "Allow", "kind": "allow_once"}]
		}`)

		type permResult struct {
			res any
			err error
		}
		res1Ch := make(chan permResult, 1)
		ctx1, cancel1 := context.WithCancel(withServerRequestID(context.Background(), json.RawMessage(`42`)))
		defer cancel1()
		go func() {
			res, err := drv.handleServerRequest(ctx1, "session/request_permission", permParams)
			res1Ch <- permResult{res: res, err: err}
		}()

		select {
		case <-reqCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first permission request")
		}

		// Second request with canonically identical JSON-RPC ID supersedes the first.
		res2Ch := make(chan permResult, 1)
		ctx2, cancel2 := context.WithCancel(withServerRequestID(context.Background(), json.RawMessage(`42.0`)))
		defer cancel2()
		go func() {
			res, err := drv.handleServerRequest(ctx2, "session/request_permission", permParams)
			res2Ch <- permResult{res: res, err: err}
		}()

		// First goroutine must unblock and exit cleanly with cancelled outcome.
		select {
		case r1 := <-res1Ch:
			if r1.err != nil {
				t.Fatalf("first permission handler returned error: %v", r1.err)
			}
			m, _ := r1.res.(map[string]any)
			out, _ := m["outcome"].(map[string]any)
			if out["outcome"] != "cancelled" {
				t.Fatalf("expected first superseded permission to return cancelled, got %+v", r1.res)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first superseded permission handler to exit")
		}

		select {
		case <-reqCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for second permission request")
		}

		expectedID := DeterministicInteractionID("agy", "s-perm", json.RawMessage(`42`))

		// Second entry must still be pending and no spurious OnInteractionResolved may have fired.
		drv.mu.Lock()
		_, stillPending := drv.pending[expectedID]
		drv.mu.Unlock()
		if !stillPending {
			t.Fatalf("expected second permission interaction %q to remain pending after first exited", expectedID)
		}

		mu.Lock()
		if len(resolvedIDs) != 0 {
			mu.Unlock()
			t.Fatalf("expected zero spurious OnInteractionResolved events, got %+v", resolvedIDs)
		}
		mu.Unlock()

		// RespondInteraction must deliver the answer to the second handler.
		if err := drv.RespondInteraction(context.Background(), "s-perm", InteractionResponse{
			InteractionID: expectedID,
			Decision:      "allow_once",
		}); err != nil {
			t.Fatalf("RespondInteraction for second permission failed: %v", err)
		}

		select {
		case r2 := <-res2Ch:
			if r2.err != nil {
				t.Fatalf("second permission handler returned error: %v", r2.err)
			}
			m, _ := r2.res.(map[string]any)
			out, _ := m["outcome"].(map[string]any)
			if out["outcome"] != "selected" || out["optionId"] != "allow_once" {
				t.Fatalf("expected second permission selected allow_once, got %+v", r2.res)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for second permission handler to complete")
		}

		mu.Lock()
		defer mu.Unlock()
		if len(requestedIDs) != 2 || requestedIDs[0] != expectedID || requestedIDs[1] != expectedID {
			t.Fatalf("expected both permission requests to use deterministic ID %q, got %+v", expectedID, requestedIDs)
		}
		if len(resolvedIDs) != 0 {
			t.Fatalf("expected zero OnInteractionResolved events when superseded then answered, got %+v", resolvedIDs)
		}
	})

	t.Run("elicitation_superseded", func(t *testing.T) {
		drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
		defer drv.Shutdown(context.Background())

		var mu sync.Mutex
		var requestedIDs []string
		var resolvedIDs []string
		reqCh := make(chan string, 4)
		drv.SetCallbacks(DriverCallbacks{
			OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
				mu.Lock()
				requestedIDs = append(requestedIDs, item.InteractionID)
				mu.Unlock()
				reqCh <- item.InteractionID
			},
			OnInteractionResolved: func(_ SessionKey, interactionID string) {
				mu.Lock()
				resolvedIDs = append(resolvedIDs, interactionID)
				mu.Unlock()
			},
		})

		drv.mu.Lock()
		drv.sessions["s-elicit"] = &acpSessionMeta{sessionID: "s-elicit", permissionMode: "default", activeTurn: true, turnID: "t1"}
		drv.mu.Unlock()

		elicitParams := json.RawMessage(`{
			"sessionId": "s-elicit",
			"message": "Choose target",
			"requestedSchema": {
				"type": "object",
				"properties": {
					"env": {"type": "string", "title": "Environment", "enum": ["dev", "prod"]}
				},
				"required": ["env"]
			}
		}`)

		type elicitResult struct {
			res any
			err error
		}
		res1Ch := make(chan elicitResult, 1)
		ctx1, cancel1 := context.WithCancel(withServerRequestID(context.Background(), json.RawMessage(`77`)))
		defer cancel1()
		go func() {
			res, err := drv.handleServerRequest(ctx1, "elicitation/create", elicitParams)
			res1Ch <- elicitResult{res: res, err: err}
		}()

		select {
		case <-reqCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first elicitation request")
		}

		// Second request with canonically identical JSON-RPC ID supersedes the first.
		res2Ch := make(chan elicitResult, 1)
		ctx2, cancel2 := context.WithCancel(withServerRequestID(context.Background(), json.RawMessage(`77.0`)))
		defer cancel2()
		go func() {
			res, err := drv.handleServerRequest(ctx2, "elicitation/create", elicitParams)
			res2Ch <- elicitResult{res: res, err: err}
		}()

		// First goroutine must exit cleanly with action=cancel.
		select {
		case r1 := <-res1Ch:
			if r1.err != nil {
				t.Fatalf("first elicitation handler returned error: %v", r1.err)
			}
			m, _ := r1.res.(map[string]any)
			if m["action"] != "cancel" {
				t.Fatalf("expected first superseded elicitation to return cancel, got %+v", r1.res)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first superseded elicitation handler to exit")
		}

		select {
		case <-reqCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for second elicitation request")
		}

		expectedID := DeterministicInteractionID("agy", "s-elicit", json.RawMessage(`77`))

		drv.mu.Lock()
		_, stillPending := drv.pending[expectedID]
		drv.mu.Unlock()
		if !stillPending {
			t.Fatalf("expected second elicitation interaction %q to remain pending after first exited", expectedID)
		}

		mu.Lock()
		if len(resolvedIDs) != 0 {
			mu.Unlock()
			t.Fatalf("expected zero spurious OnInteractionResolved events, got %+v", resolvedIDs)
		}
		mu.Unlock()

		if err := drv.RespondInteraction(context.Background(), "s-elicit", InteractionResponse{
			InteractionID: expectedID,
			Decision:      "accept",
			Answers:       map[string][]string{"env": {"dev"}},
		}); err != nil {
			t.Fatalf("RespondInteraction for second elicitation failed: %v", err)
		}

		select {
		case r2 := <-res2Ch:
			if r2.err != nil {
				t.Fatalf("second elicitation handler returned error: %v", r2.err)
			}
			m, _ := r2.res.(map[string]any)
			content, _ := m["content"].(map[string]any)
			if m["action"] != "accept" || content["env"] != "dev" {
				t.Fatalf("expected second elicitation accepted with env=dev, got %+v", r2.res)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for second elicitation handler to complete")
		}

		mu.Lock()
		defer mu.Unlock()
		if len(requestedIDs) != 2 || requestedIDs[0] != expectedID || requestedIDs[1] != expectedID {
			t.Fatalf("expected both elicitation requests to use deterministic ID %q, got %+v", expectedID, requestedIDs)
		}
		if len(resolvedIDs) != 0 {
			t.Fatalf("expected zero OnInteractionResolved events when superseded then answered, got %+v", resolvedIDs)
		}
	})
}

func TestACPDriverReadOnlyDisablesAutoApproveTools(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy"})
	var (
		mu             sync.Mutex
		autoApproved   bool
		requestedItems []protocol.PendingInteraction
	)
	reqCh := make(chan protocol.PendingInteraction, 1)
	drv.SetCallbacks(DriverCallbacks{
		OnAutoApproved: func(_ SessionKey, _ string, _ string) {
			mu.Lock()
			autoApproved = true
			mu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			mu.Lock()
			requestedItems = append(requestedItems, item)
			mu.Unlock()
			select {
			case reqCh <- item:
			default:
			}
		},
	})

	// Even if a session has autoApproveTools=true and toolApprovalMode=all,
	// permissionMode="read-only" MUST suppress auto-approval and require explicit interaction.
	drv.mu.Lock()
	drv.sessions["s-ro"] = &acpSessionMeta{
		sessionID:        "s-ro",
		permissionMode:   "read-only",
		allowFull:        true,
		autoApproveTools: true,
		toolApprovalMode: ToolApprovalAll,
	}
	drv.mu.Unlock()

	params := json.RawMessage(`{
		"sessionId": "s-ro",
		"toolCall": {"toolCallId": "tc-1", "title": "Write file", "kind": "edit"},
		"options": [
			{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
			{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"}
		]
	}`)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ctx = withServerRequestID(ctx, json.RawMessage(`"req-ro-1"`))

	resCh := make(chan struct {
		res any
		err error
	}, 1)
	go func() {
		res, err := drv.handlePermissionRequest(ctx, params)
		resCh <- struct {
			res any
			err error
		}{res: res, err: err}
	}()

	var pending protocol.PendingInteraction
	select {
	case pending = <-reqCh:
	case <-time.After(1 * time.Second):
		t.Fatal("expected read-only session to surface PendingInteraction instead of auto-approving")
	}

	mu.Lock()
	wasAutoApproved := autoApproved
	mu.Unlock()
	if wasAutoApproved {
		t.Fatal("ACPDriver auto-approved tool request despite permissionMode=read-only")
	}

	if err := drv.RespondInteraction(context.Background(), "s-ro", InteractionResponse{
		InteractionID: pending.InteractionID,
		Decision:      "reject_once",
	}); err != nil {
		t.Fatalf("RespondInteraction: %v", err)
	}

	select {
	case r := <-resCh:
		if r.err != nil {
			t.Fatalf("handlePermissionRequest returned error: %v", r.err)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for handlePermissionRequest to finish")
	}

	// Verify mergePatches preserves AdditionalDirs.
	base := ConfigPatch{UseBotBroker: true}
	override := ConfigPatch{AdditionalDirs: []string{"/repo/a", "/repo/b"}}
	merged := mergePatches(base, override)
	if len(merged.AdditionalDirs) != 2 || merged.AdditionalDirs[0] != "/repo/a" || merged.AdditionalDirs[1] != "/repo/b" {
		t.Fatalf("mergePatches dropped AdditionalDirs: got %+v", merged.AdditionalDirs)
	}
}

func TestACPDriverUpdateConfigReadOnlyBlocksAndRevertsAutoMode(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:     "agy",
		DefaultBinary: os.Args[0],
		ACPArgs:       []string{"-test.run=^TestHelperACPServer$"},
		ExtraEnv:      []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
	})
	defer drv.Shutdown(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	policy := config.CLIPolicy{AllowFullAccess: true}

	// 1. Open session in full-access -> CLI-native mode enters "auto".
	fullPerm := "full-access"
	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		ProjectPath: "/tmp",
		CreateNew:   true,
		Policy:      policy,
		Patch:       ConfigPatch{PermissionMode: &fullPerm},
	})
	if err != nil {
		t.Fatalf("OpenSession(full-access): %v", err)
	}
	if snap.Config.CurrentAgentMode != "auto" {
		t.Fatalf("expected full-access session to enter CLI mode=auto, got %q", snap.Config.CurrentAgentMode)
	}

	// 2. Transition full-access -> read-only: CLI-native mode MUST revert out of "auto" to "default".
	roPerm := "read-only"
	cfg, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{
		PermissionMode: &roPerm,
	}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(read-only): %v", err)
	}
	if cfg.PermissionMode != "read-only" {
		t.Fatalf("expected PermissionMode=read-only, got %q", cfg.PermissionMode)
	}
	if cfg.CurrentAgentMode != "default" {
		t.Fatalf("expected read-only transition to revert CLI mode from auto to default, got %q", cfg.CurrentAgentMode)
	}

	// 3. Explicitly passing AgentMode="auto" alongside PermissionMode="read-only" MUST NOT enter "auto".
	autoMode := "auto"
	cfg, err = drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{
		PermissionMode: &roPerm,
		AgentMode:      &autoMode,
	}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(read-only + auto): %v", err)
	}
	if strings.EqualFold(cfg.CurrentAgentMode, "auto") {
		t.Fatalf("expected read-only session to reject AgentMode=auto, got %q", cfg.CurrentAgentMode)
	}

	// 4. Passing ONLY AgentMode="auto" on an already read-only session (nil PermissionMode) MUST NOT enter "auto".
	cfg, err = drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{
		AgentMode: &autoMode,
	}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(auto on already read-only): %v", err)
	}
	if strings.EqualFold(cfg.CurrentAgentMode, "auto") {
		t.Fatalf("expected already read-only session to reject AgentMode=auto, got %q", cfg.CurrentAgentMode)
	}

	// 5. Non-auto mode like "plan" is still permitted in read-only mode.
	planMode := "plan"
	cfg, err = drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{
		AgentMode: &planMode,
	}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(plan on read-only): %v", err)
	}
	if cfg.CurrentAgentMode != "plan" {
		t.Fatalf("expected plan mode to remain allowed in read-only, got %q", cfg.CurrentAgentMode)
	}
}

func TestACPDriverContextTelemetryNotificationsAndBounds(t *testing.T) {
	var (
		mu         sync.Mutex
		telemetry  []ContextTelemetry
		telKeys    []SessionKey
		activities []protocol.LiveActivity
		deltas     []string
	)
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
	defer drv.Shutdown(context.Background())

	drv.SetCallbacks(DriverCallbacks{
		OnContextTelemetry: func(key SessionKey, ev ContextTelemetry) {
			mu.Lock()
			telKeys = append(telKeys, key)
			telemetry = append(telemetry, ev)
			mu.Unlock()
		},
		OnActivity: func(_ SessionKey, act protocol.LiveActivity) {
			mu.Lock()
			activities = append(activities, act)
			mu.Unlock()
		},
		OnContentDelta: func(_ SessionKey, _, _, delta string) {
			mu.Lock()
			deltas = append(deltas, delta)
			mu.Unlock()
		},
	})

	// Register idle, active, and cancelled sessions to verify suppression boundaries.
	drv.mu.Lock()
	drv.sessions["s-idle"] = &acpSessionMeta{sessionID: "s-idle", activeTurn: false}
	drv.sessions["s-active"] = &acpSessionMeta{sessionID: "s-active", activeTurn: true, turnID: "t1"}
	drv.sessions["s-cancelled"] = &acpSessionMeta{sessionID: "s-cancelled", activeTurn: true, turnID: "t-c", cancelledTurnID: "t-c"}
	drv.mu.Unlock()

	// 1. agy session/new emits usage_update with used=0, size=1048576 BEFORE session is in d.sessions.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-brand-new","update":{"sessionUpdate":"usage_update","used":0,"size":1048576}}`))

	// 2. agy turn usage_update with _meta.antigravity.turnUsage on idle/post-turn session (kimi timing too).
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":13601,"size":1048576,"_meta":{"antigravity":{"turnUsage":{"inputTokens":2290,"outputTokens":20,"cachedReadTokens":11291,"totalTokens":13601}}}}}`))

	// 3. omp usage_update with cost field and snake_case session_id/session_update aliases.
	drv.handleNotification("session/update", json.RawMessage(`{"session_id":"s-omp","update":{"session_update":"usage_update","used_tokens":20606,"context_window":1000000,"cost":{"amount":0.00024,"currency":"USD"}}}`))

	// 4. Malformed, negative, fractional, string, and oversized (>100_000_000) usage_update payloads MUST be ignored safely.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":-5,"size":-100}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":12.5,"size":100000001}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":"13505","size":{"bad":true}}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":0,"size":0}}`))
	// Partial valid: invalid used (overflow), valid size -> emits size only without poisoning InputTokens;
	// invalid primary alias (-1) falls through to valid fallback alias (usedTokens).
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":200000000,"size":500000}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"usage_update","used":-1,"usedTokens":4200,"size":0.0,"contextWindow":256000}}`))

	// 5. Malformed usage_update MUST NOT break subsequent normal agent_message_chunk streaming.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-active","update":{"sessionUpdate":"usage_update","used":1e30,"size":"nope","content":"unexpected-type"}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-active","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello world"}}}`))

	// 6. compaction_update:
	// - in_progress MUST be suppressed on idle & cancelled sessions (never leaves stuck LiveActivity);
	// - in_progress emits activity on active turn;
	// - completed ALWAYS bypasses suppressTurnUpdates to record CompactionCount.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-idle","status":"in_progress"}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-cancelled","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-cancel-inprog","status":"in_progress"}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-active","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-1","status":"in_progress"}}`))
	// completed with same compactionId emitted twice -> deduplicated to 1 telemetry event.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-1","status":"completed"}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-1","status":"completed"}}`))
	// completed with empty compactionId MUST NOT be deduplicated.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","status":"completed"}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compaction_id":"","status":"completed"}}`))
	// oversized compactionId (>128 bytes) MUST be rejected.
	longID := strings.Repeat("x", maxACPCompactionIDBytes+1)
	drv.handleNotification("session/update", json.RawMessage(fmt.Sprintf(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compactionId":%q,"status":"completed"}}`, longID)))
	// failed/cancelled compaction_update MUST NOT emit Compacted=true.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-fail","status":"failed"}}`))
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-idle","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-cancel","status":"cancelled"}}`))
	// compaction_update for unknown session (nil d.sessions entry) MUST NOT panic.
	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-untracked","update":{"sessionUpdate":"compaction_update","compactionId":"cmp-u1","status":"completed"}}`))

	// 7. Bounded compactionId ring buffer (max 16 IDs): inserting >16 unique IDs keeps slice capped at 16.
	for i := 0; i < 20; i++ {
		drv.handleNotification("session/update", json.RawMessage(fmt.Sprintf(`{"sessionId":"s-active","update":{"sessionUpdate":"compaction_update","compactionId":"ring-%d","status":"completed"}}`, i)))
	}
	drv.mu.Lock()
	ringLen := len(drv.sessions["s-active"].seenCompactionIDs)
	drv.mu.Unlock()
	if ringLen != maxACPTrackedCompactionIDs {
		t.Fatalf("expected bounded seenCompactionIDs len=%d, got %d", maxACPTrackedCompactionIDs, ringLen)
	}

	// 8. finishACPTurn with prompt result usage MUST NOT emit ContextTelemetry (prompt.usage is billing delta, not window occupancy).
	drv.finishACPTurn("s-active", "t1", json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":500,"outputTokens":20,"totalTokens":520}}`), nil)

	mu.Lock()
	defer mu.Unlock()

	if len(deltas) != 1 || deltas[0] != "hello world" {
		t.Fatalf("expected agent_message_chunk unaffected, got %+v", deltas)
	}
	if len(activities) != 1 || activities[0].Phase != "thinking" || activities[0].Label != "Compacting context..." {
		t.Fatalf("expected 1 compacting activity, got %+v", activities)
	}

	// Expected telemetry events:
	// [0] s-brand-new: {InputTokens: 0, ContextWindow: 1048576}
	// [1] s-idle:      {InputTokens: 13601, ContextWindow: 1048576}
	// [2] s-omp:       {InputTokens: 20606, ContextWindow: 1000000}
	// [3] s-idle:      {InputTokens: 0, ContextWindow: 500000}
	// [4] s-idle:      {InputTokens: 4200, ContextWindow: 256000}
	// [5] s-idle:      {Compacted: true} (cmp-1, deduplicated)
	// [6] s-idle:      {Compacted: true} (empty id #1)
	// [7] s-idle:      {Compacted: true} (empty id #2)
	// [8] s-untracked: {Compacted: true} (cmp-u1)
	// [9..28] s-active: 20 ring compactions
	if len(telemetry) != 29 {
		t.Fatalf("expected 29 telemetry events, got %d (%+v)", len(telemetry), telemetry)
	}
	if telKeys[0].SessionID != "s-brand-new" || telemetry[0].InputTokens != 0 || telemetry[0].ContextWindow != 1048576 {
		t.Fatalf("unexpected telemetry[0]: key=%+v ev=%+v", telKeys[0], telemetry[0])
	}
	if telKeys[1].SessionID != "s-idle" || telemetry[1].InputTokens != 13601 || telemetry[1].ContextWindow != 1048576 {
		t.Fatalf("unexpected telemetry[1]: key=%+v ev=%+v", telKeys[1], telemetry[1])
	}
	if telKeys[2].SessionID != "s-omp" || telemetry[2].InputTokens != 20606 || telemetry[2].ContextWindow != 1000000 {
		t.Fatalf("unexpected telemetry[2]: key=%+v ev=%+v", telKeys[2], telemetry[2])
	}
	if telKeys[3].SessionID != "s-idle" || telemetry[3].InputTokens != 0 || telemetry[3].ContextWindow != 500000 {
		t.Fatalf("unexpected telemetry[3]: key=%+v ev=%+v", telKeys[3], telemetry[3])
	}
	if telKeys[4].SessionID != "s-idle" || telemetry[4].InputTokens != 4200 || telemetry[4].ContextWindow != 256000 {
		t.Fatalf("unexpected telemetry[4]: key=%+v ev=%+v", telKeys[4], telemetry[4])
	}
	for idx := 5; idx <= 8; idx++ {
		if !telemetry[idx].Compacted || telemetry[idx].InputTokens != 0 || telemetry[idx].ContextWindow != 0 {
			t.Fatalf("expected Compacted=true at telemetry[%d], got %+v", idx, telemetry[idx])
		}
	}
}

func TestAgyModelsCLINormalizationAndLegacyParse(t *testing.T) {
	// Realistic `agy models` output mixing tab and multi-space delimiters.
	rawOutput := strings.Join([]string{
		"Fetching available models...",
		"gemini-4-neon-high\tGemini Neon (High)",
		"gemini-4-neon-xhigh\tGemini Neon (XHigh)",
		"gemini-4-neon-medium   Gemini Neon (Medium)",
		"gemini-4-neon-low\tGemini Neon (Low)",
		"gemini-4-carbon-medium\tGemini Carbon (Medium)",
		"gemini-4-carbon-high  Gemini Carbon (High)",
		"gemini-4-carbon-low\tGemini Carbon (Low)",
		"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
		"gemini-pro-orchestrator  Orchestrator (Carbon)",
		"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
		"claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
		"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
		"claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
		"claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
		"claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
	}, "\n") + "\n"

	// Exercise real subprocess probeAgyModelsCLI via a temporary fake `agy` script.
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX /bin/sh fake CLI script")
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-agy")
	script := "#!/bin/sh\nif [ \"$1\" = \"models\" ]; then\ncat <<'EOF'\n" + rawOutput + "EOF\nexit 0\nfi\nexit 1\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake agy: %v", err)
	}

	drv := NewACPDriver(ACPDriverOptions{
		AgentType:     "agy",
		DefaultBinary: fakeBin,
	})
	defer drv.Shutdown(context.Background())

	cat, err := drv.probeAgyModelsCLI(context.Background(), config.CLIPolicy{})
	if err != nil {
		t.Fatalf("probeAgyModelsCLI: %v", err)
	}

	wantOrder := []struct {
		id         string
		name       string
		efforts    string
		defEffort  string
		nilEfforts bool
	}{
		{id: "gemini-4-neon", name: "Gemini Neon", efforts: "low,medium,high,xhigh", defEffort: "high"},
		{id: "gemini-4-carbon", name: "Gemini Carbon", efforts: "low,medium,high", defEffort: "medium"},
		{id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", nilEfforts: true},
		{id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", nilEfforts: true},
		{id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: "low,medium,high", defEffort: "low"},
		{id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: "low,medium,high", defEffort: "medium"},
	}

	if len(cat.Models) != len(wantOrder) {
		t.Fatalf("got %d normalized models, want %d: %+v", len(cat.Models), len(wantOrder), cat.Models)
	}
	for i, w := range wantOrder {
		got := cat.Models[i]
		if got.ID != w.id || got.Name != w.name {
			t.Fatalf("model[%d] = {%q, %q}, want {%q, %q}", i, got.ID, got.Name, w.id, w.name)
		}
		if w.nilEfforts {
			if len(got.SupportedEfforts) != 0 || got.DefaultEffort != "" {
				t.Fatalf("model[%d] (%s) expected no efforts, got efforts=%v default=%q", i, got.ID, got.SupportedEfforts, got.DefaultEffort)
			}
		} else {
			if strings.Join(got.SupportedEfforts, ",") != w.efforts || got.DefaultEffort != w.defEffort {
				t.Fatalf("model[%d] (%s) efforts=%v default=%q, want %s / %q", i, got.ID, got.SupportedEfforts, got.DefaultEffort, w.efforts, w.defEffort)
			}
		}
	}

	if cat.DefaultModel != "gemini-4-neon" || cat.DefaultEffort != "high" || strings.Join(cat.Efforts, ",") != "low,medium,high,xhigh" {
		t.Fatalf("unexpected top-level catalog defaults: DefaultModel=%q DefaultEffort=%q Efforts=%v", cat.DefaultModel, cat.DefaultEffort, cat.Efforts)
	}

	// Legacy `res.Models` fallback (without configOptions) for agy must also normalize composite IDs & CurrentModelID.
	legacyRes := acpSessionResponse{
		Models: &struct {
			CurrentModelID  string `json:"currentModelId"`
			AvailableModels []struct {
				ModelID string `json:"modelId"`
				Name    string `json:"name"`
			} `json:"availableModels"`
		}{
			CurrentModelID: "gemini-4-neon-xhigh",
			AvailableModels: []struct {
				ModelID string `json:"modelId"`
				Name    string `json:"name"`
			}{
				{ModelID: "gemini-4-neon-high", Name: "Gemini Neon (High)"},
				{ModelID: "gemini-4-neon-xhigh", Name: "Gemini Neon (XHigh)"},
				{ModelID: "gemini-pro-orchestrator-neon", Name: "Orchestrator (Neon)"},
			},
		},
	}
	legacyCfg, _, _ := parseACPSessionConfigForAgent("agy", legacyRes, "default", false)
	if legacyCfg.CurrentModel != "gemini-4-neon" || legacyCfg.CurrentEffort != "xhigh" {
		t.Fatalf("legacy agy parse expected CurrentModel=gemini-4-neon CurrentEffort=xhigh, got %q / %q", legacyCfg.CurrentModel, legacyCfg.CurrentEffort)
	}
	if len(legacyCfg.AvailableModels) != 2 || legacyCfg.AvailableModels[1].Name != "Orchestrator (Neon)" {
		t.Fatalf("unexpected legacy normalized models: %+v", legacyCfg.AvailableModels)
	}
}

func TestAgyListCatalogTTLExpiryPrefersActiveSessionAndMergesEfforts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX /bin/sh fake CLI script")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	// Wrapper script: responds to `models` with agy models output, and delegates `acp` to TestHelperACPServer.
	wrapper := filepath.Join(t.TempDir(), "agy-wrapper")
	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "models" ]; then
cat <<'EOF'
gemini-4-neon-high	Gemini Neon (High)
gemini-4-neon-xhigh	Gemini Neon (XHigh)
gemini-4-neon-medium	Gemini Neon (Medium)
gemini-4-neon-low	Gemini Neon (Low)
claude-opus-5-5-low	Claude Opus 5.5 (Low)
claude-opus-5-5-medium	Claude Opus 5.5 (Medium)
claude-opus-5-5-high	Claude Opus 5.5 (High)
EOF
exit 0
fi
exec %q -test.run=^TestHelperACPServer$
`, exe)
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatalf("write wrapper: %v", err)
	}

	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  wrapper,
		ACPArgs:        []string{"acp"},
		ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	ctx := context.Background()
	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}

	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		CreateNew:   true,
		ProjectPath: t.TempDir(),
		Policy:      policy,
	}); err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	// Expire both catalog and efforts TTL so ListCatalog refreshes while the session is active.
	drv.mu.Lock()
	drv.catalogFetchedAt = time.Now().Add(-(acpCatalogTTL + time.Minute))
	drv.agyModelEffortsFetchedAt = time.Now().Add(-(acpCatalogTTL + time.Minute))
	drv.mu.Unlock()

	cat, err := drv.ListCatalog(ctx, policy, "/tmp/proj")
	if err != nil {
		t.Fatalf("ListCatalog after TTL expiry: %v", err)
	}
	if cat.DefaultModel != "gemini-4-neon" || cat.DefaultEffort != "high" {
		t.Fatalf("expected active session authoritative defaults (gemini-4-neon/high), got %q/%q", cat.DefaultModel, cat.DefaultEffort)
	}
	if len(cat.Modes) == 0 {
		t.Fatalf("expected active session Modes preserved (proving configOptions took priority over probeAgyModelsCLI)")
	}
	byID := make(map[string]protocol.ModelOption, len(cat.Models))
	for _, m := range cat.Models {
		byID[m.ID] = m
	}
	if strings.Join(byID["gemini-4-neon"].SupportedEfforts, ",") != "low,medium,high,xhigh" {
		t.Fatalf("expected merged SupportedEfforts on gemini-4-neon, got %v", byID["gemini-4-neon"].SupportedEfforts)
	}
	if strings.Join(byID["claude-opus-5-5"].SupportedEfforts, ",") != "low,medium,high" {
		t.Fatalf("expected merged SupportedEfforts on claude-opus-5-5 (without xhigh), got %v", byID["claude-opus-5-5"].SupportedEfforts)
	}
}

func TestAgyUpdateConfigNormalizesLegacyCompositeModelID(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  exe,
		ACPArgs:        []string{"-test.run=^TestHelperACPServer$"},
		ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	ctx := context.Background()
	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}
	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		CreateNew:   true,
		ProjectPath: t.TempDir(),
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	// 1. Legacy composite model ID with nil Effort -> normalizes to base model + inferred effort, never writes dirty composite ID into meta.config.
	legacyComposite := "claude-opus-5-5-low"
	updated, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Model: &legacyComposite}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(legacy composite): %v", err)
	}
	if updated.CurrentModel != "claude-opus-5-5" {
		t.Fatalf("CurrentModel = %q, want normalized \"claude-opus-5-5\"", updated.CurrentModel)
	}
	if updated.CurrentEffort != "low" {
		t.Fatalf("CurrentEffort = %q, want inferred \"low\"", updated.CurrentEffort)
	}

	// 2. Explicit Effort takes precedence over composite suffix while Model is still normalized.
	compositeHigh := "gemini-4-neon-xhigh"
	explicitLow := "low"
	updated2, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Model: &compositeHigh, Effort: &explicitLow}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(composite + explicit effort): %v", err)
	}
	if updated2.CurrentModel != "gemini-4-neon" || updated2.CurrentEffort != "low" {
		t.Fatalf("expected gemini-4-neon / low, got %q / %q", updated2.CurrentModel, updated2.CurrentEffort)
	}
}

func TestAgyUpdateConfigFailClosedAndAllowedModelsGuard(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	ctx := context.Background()

	// 1. When thought_level session/set_config_option returns an error, UpdateConfig MUST fail closed
	//    (return error) and leave meta.config.CurrentEffort untouched.
	t.Run("thought_level_error_fails_closed", func(t *testing.T) {
		drv := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  exe,
			ACPArgs:        []string{"-test.run=^TestHelperACPServer$"},
			ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy", "ACP_REJECT_THOUGHT_LEVEL=1"},
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		defer drv.Shutdown(context.Background())

		policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}
		snap, err := drv.OpenSession(ctx, OpenSessionRequest{
			AgentType:   "agy",
			CreateNew:   true,
			ProjectPath: t.TempDir(),
			Policy:      policy,
		})
		if err != nil {
			t.Fatalf("OpenSession: %v", err)
		}

		badEffort := "xhigh"
		if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Effort: &badEffort}, policy); err == nil {
			t.Fatalf("expected UpdateConfig to return error when thought_level fails")
		}
		drv.mu.Lock()
		curEffort := drv.sessions[snap.SessionID].config.CurrentEffort
		drv.mu.Unlock()
		if curEffort != "high" {
			t.Fatalf("CurrentEffort was mutated after thought_level error: got %q, want \"high\"", curEffort)
		}
	})

	// 2. Model without thought_level configOption (e.g. Orchestrator (Neon)): UpdateConfig(Effort: "high")
	//    must NOT falsely write CurrentEffort into meta.config.
	t.Run("model_without_thought_level_does_not_fabricate_effort", func(t *testing.T) {
		drv := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  exe,
			ACPArgs:        []string{"-test.run=^TestHelperACPServer$"},
			ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy", "ACP_INCLUDE_ORCHESTRATOR=1"},
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		defer drv.Shutdown(context.Background())

		policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}
		snap, err := drv.OpenSession(ctx, OpenSessionRequest{
			AgentType:   "agy",
			CreateNew:   true,
			ProjectPath: t.TempDir(),
			Policy:      policy,
		})
		if err != nil {
			t.Fatalf("OpenSession: %v", err)
		}

		orch := "gemini-pro-orchestrator-neon"
		if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Model: &orch}, policy); err != nil {
			t.Fatalf("switch to orchestrator: %v", err)
		}
		wantEff := "high"
		after, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Effort: &wantEff}, policy)
		if err != nil {
			t.Fatalf("UpdateConfig(effort on no-thought_level model): %v", err)
		}
		if after.CurrentEffort != "" {
			t.Fatalf("expected CurrentEffort to remain empty for model without thought_level, got %q", after.CurrentEffort)
		}
	})

	// 3. Legacy composite normalization MUST NOT rewrite into a baseID excluded by policy.AllowedModels.
	t.Run("composite_normalization_respects_allowed_models", func(t *testing.T) {
		cfgLog := filepath.Join(t.TempDir(), "cfg.log")
		drv := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  exe,
			ACPArgs:        []string{"-test.run=^TestHelperACPServer$"},
			ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy", "ACP_CONFIG_LOG=" + cfgLog},
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		defer drv.Shutdown(context.Background())

		policy := config.CLIPolicy{
			DefaultPermission: "default",
			AllowFullAccess:   true,
			AllowedModels:     []string{"claude-opus-5-5-low"}, // base "claude-opus-5-5" is NOT allowed
		}
		snap, err := drv.OpenSession(ctx, OpenSessionRequest{
			AgentType:   "agy",
			CreateNew:   true,
			ProjectPath: t.TempDir(),
			Policy:      policy,
		})
		if err != nil {
			t.Fatalf("OpenSession: %v", err)
		}

		composite := "claude-opus-5-5-low"
		if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Model: &composite}, policy); err != nil {
			t.Fatalf("UpdateConfig: %v", err)
		}
		rawLog, err := os.ReadFile(cfgLog)
		if err != nil {
			t.Fatalf("read cfgLog: %v", err)
		}
		if strings.Contains(string(rawLog), "model=claude-opus-5-5\n") {
			t.Fatalf("composite ID was rewritten to disallowed base model: log=%q", string(rawLog))
		}
	})

	// 4. catalogFromSessionConfig deep-copies ModelOption.SupportedEfforts (no slice aliasing).
	t.Run("catalog_from_session_config_deep_copies_supported_efforts", func(t *testing.T) {
		src := protocol.SessionConfigState{
			CurrentModel: "gemini-4-neon",
			AvailableModels: []protocol.ModelOption{
				{ID: "gemini-4-neon", Name: "Gemini Neon", SupportedEfforts: []string{"low", "high"}},
			},
		}
		cat := catalogFromSessionConfig("agy", src)
		cat.Models[0].SupportedEfforts[0] = "mutated"
		if src.AvailableModels[0].SupportedEfforts[0] != "low" {
			t.Fatalf("catalogFromSessionConfig aliased SupportedEfforts slice: src=%v", src.AvailableModels[0].SupportedEfforts)
		}
	})
}
