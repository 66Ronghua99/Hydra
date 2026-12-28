package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestConfigPatchInternalFieldsWireDeserializationBlocked(t *testing.T) {
	raw := []byte(`{"permission_mode":"default","auto_approve_tools":true,"AutoApproveTools":true,"tool_approval_mode":"all","ToolApprovalMode":"all","use_bot_broker":true,"UseBotBroker":true}`)
	var patch ConfigPatch
	if err := json.Unmarshal(raw, &patch); err != nil {
		t.Fatalf("json.Unmarshal ConfigPatch: %v", err)
	}
	if patch.AutoApproveTools || patch.ToolApprovalMode != "" || patch.UseBotBroker {
		t.Fatalf("internal ConfigPatch fields must never deserialize from wire JSON, got %+v", patch)
	}
	if patch.EffectiveToolApprovalMode() != ToolApprovalNone {
		t.Fatalf("expected EffectiveToolApprovalMode=%q, got %q", ToolApprovalNone, patch.EffectiveToolApprovalMode())
	}
}

func TestACPKimiToolCallContentFallbackAndFailClosed(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "kimi-code", DefaultBinary: "kimi"})
	defer drv.Shutdown(context.Background())

	var mu sync.Mutex
	var requested []protocol.PendingInteraction
	var decisions []PermissionDecision
	drv.SetCallbacks(DriverCallbacks{
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			mu.Lock()
			requested = append(requested, item)
			mu.Unlock()
		},
		OnPermissionDecision: func(_ SessionKey, dec PermissionDecision) {
			mu.Lock()
			decisions = append(decisions, dec)
			mu.Unlock()
		},
	})

	drv.mu.Lock()
	drv.sessions["kimi-s1"] = &acpSessionMeta{
		sessionID:      "kimi-s1",
		projectPath:    "/tmp/sanitized-repo",
		permissionMode: "default",
		activeTurn:     true,
		turnID:         "turn-1",
	}
	drv.mu.Unlock()

	// 1. Kimi-style Bash permission request: rawInput is empty {}, command lives in toolCall.content.
	bashReq := json.RawMessage(`{
		"sessionId": "kimi-s1",
		"toolCall": {
			"toolCallId": "tc-bash-1",
			"title": "Run shell command",
			"kind": "execute",
			"rawInput": {},
			"content": [
				{"type": "content", "content": {"type": "text", "text": "go test -race ./internal/agent/runtime/...\u0000"}}
			],
			"locations": [{"path": "internal/agent/runtime/acp.go", "line": 42}]
		},
		"options": [
			{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
			{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"}
		]
	}`)
	reqCtx, cancel := context.WithCancel(withServerRequestID(context.Background(), json.RawMessage(`101`)))
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = drv.handleServerRequest(reqCtx, "session/request_permission", bashReq)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(requested)
		mu.Unlock()
		if n >= 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done

	// 2. Diff block in toolCall.content with absent rawInput and unstructured text trying to mimic an interactive question.
	diffReq := json.RawMessage(`{
		"sessionId": "kimi-s1",
		"toolCall": {
			"toolCallId": "tc-diff-2",
			"title": "Edit config",
			"kind": "edit",
			"content": [
				{"type": "diff", "path": "cmd/app/main.go", "oldText": "ask_user_question: approve?", "newText": "fmt.Println(\"ok\")"}
			]
		},
		"options": [
			{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
			{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"}
		]
	}`)
	reqCtx2, cancel2 := context.WithCancel(withServerRequestID(context.Background(), json.RawMessage(`102`)))
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		_, _ = drv.handleServerRequest(reqCtx2, "session/request_permission", diffReq)
	}()
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(requested)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel2()
	<-done2

	mu.Lock()
	defer mu.Unlock()
	if len(requested) != 2 {
		t.Fatalf("expected 2 escalated interactions, got %d", len(requested))
	}
	first := requested[0]
	if first.Kind != "approval" {
		t.Fatalf("expected kind=approval, got %q", first.Kind)
	}
	if !strings.Contains(first.Summary, "go test -race ./internal/agent/runtime/...") || strings.Contains(first.Summary, "\x00") {
		t.Fatalf("expected clean bash command in Summary, got %q", first.Summary)
	}
	if !strings.Contains(first.Detail, "internal/agent/runtime/acp.go:42") {
		t.Fatalf("expected location in Detail, got %q", first.Detail)
	}
	second := requested[1]
	if second.Kind != "approval" {
		t.Fatalf("unstructured content must not reclassify approval as question; got kind=%q", second.Kind)
	}
	if !strings.Contains(second.Summary, "diff cmd/app/main.go") || !strings.Contains(second.Detail, `+ fmt.Println("ok")`) {
		t.Fatalf("expected diff preview in Summary/Detail, got summary=%q detail=%q", second.Summary, second.Detail)
	}
	// Verify fail-closed escalation occurred for both in default mode.
	escalatedCount := 0
	for _, d := range decisions {
		if d.Verdict == "escalated" && d.Reason == "user_approval_required" {
			escalatedCount++
		}
	}
	if escalatedCount != 2 {
		t.Fatalf("expected 2 fail-closed user_approval_required escalations, got %d (%+v)", escalatedCount, decisions)
	}
}

func TestACPToolCallEmitsSegmentBoundaryBeforeActivity(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
	defer drv.Shutdown(context.Background())

	var mu sync.Mutex
	var events []string
	drv.SetCallbacks(DriverCallbacks{
		OnSegmentBoundary: func(_ SessionKey, turnID, segmentID, reason string) {
			mu.Lock()
			events = append(events, fmt.Sprintf("boundary:%s:%s:%s", turnID, segmentID, reason))
			mu.Unlock()
		},
		OnActivity: func(_ SessionKey, act protocol.LiveActivity) {
			mu.Lock()
			events = append(events, fmt.Sprintf("activity:%s:%s", act.Phase, act.Label))
			mu.Unlock()
		},
	})

	drv.mu.Lock()
	drv.sessions["s-seg"] = &acpSessionMeta{sessionID: "s-seg", activeTurn: true, turnID: "turn-9"}
	drv.mu.Unlock()

	// 1. tool_call emits boundary before activity.
	drv.handleNotification("session/update", json.RawMessage(`{
		"sessionId": "s-seg",
		"update": {"sessionUpdate": "tool_call", "toolCallId": "tc-1", "title": "Read file"}
	}`))
	// 2. tool_call_update for the SAME toolCallId emits activity only (no duplicate boundary).
	drv.handleNotification("session/update", json.RawMessage(`{
		"sessionId": "s-seg",
		"update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc-1", "title": "Read file (done)"}
	}`))
	// 3. tool_call_update switching to a NEW toolCallId emits boundary before activity.
	drv.handleNotification("session/update", json.RawMessage(`{
		"sessionId": "s-seg",
		"update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc-2", "title": "Run tests"}
	}`))

	mu.Lock()
	got := append([]string(nil), events...)
	mu.Unlock()

	want := []string{
		"boundary:turn-9::tool_call",
		"activity:tool:Read file",
		"activity:tool:Read file (done)",
		"boundary:turn-9::tool_call",
		"activity:tool:Run tests",
	}
	if len(got) != len(want) {
		t.Fatalf("events=%v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("events[%d]=%q, want %q (all=%v)", i, got[i], want[i], got)
		}
	}
}

func TestACPProjectScopedCommandsIsolation(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  exe,
		ACPArgs:        []string{"-test.run=TestHelperACPServer"},
		ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	ctx := context.Background()
	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}

	projA := filepath.Join(t.TempDir(), "project-a")
	projB := filepath.Join(t.TempDir(), "project-b")
	if err := os.MkdirAll(projA, 0o755); err != nil {
		t.Fatalf("mkdir projA: %v", err)
	}
	if err := os.MkdirAll(projB, 0o755); err != nil {
		t.Fatalf("mkdir projB: %v", err)
	}

	snapA, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-proj-a",
		ProjectPath: projA,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession projA: %v", err)
	}

	// Deliver project-A specific commands.
	drv.handleNotification("session/update", json.RawMessage(fmt.Sprintf(`{
		"sessionId": %q,
		"update": {
			"sessionUpdate": "available_commands_update",
			"availableCommands": [
				{"name": "proj-a-skill", "description": "Only for project A"}
			]
		}
	}`, snapA.SessionID)))

	// Opening another session in Project A inherits Project A's cached commands.
	snapA2, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-proj-a-2",
		ProjectPath: projA,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession projA2: %v", err)
	}
	if len(snapA2.Commands) != 1 || snapA2.Commands[0].Name != "proj-a-skill" {
		t.Fatalf("expected second session in project A to receive proj-a-skill, got %+v", snapA2.Commands)
	}

	// Opening a new session in Project B must NOT inherit Project A's commands.
	snapB, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-proj-b",
		ProjectPath: projB,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession projB: %v", err)
	}
	if len(snapB.Commands) != 0 {
		t.Fatalf("project A commands leaked into project B OpenSession: %+v", snapB.Commands)
	}

	// Forking into Project B must NOT inherit Project A's commands.
	forkID, err := drv.ForkSession(ctx, snapB.SessionID, projB, "", -1, policy)
	if err != nil {
		t.Fatalf("ForkSession projB: %v", err)
	}
	drv.mu.Lock()
	forkMeta := drv.sessions[forkID]
	drv.mu.Unlock()
	if forkMeta == nil || len(forkMeta.commands) != 0 {
		t.Fatalf("project A commands leaked into project B ForkSession: %+v", forkMeta)
	}

	// ListCatalog for Project A returns Project A's commands; for Project B returns none.
	catA, err := drv.ListCatalog(ctx, policy, projA)
	if err != nil {
		t.Fatalf("ListCatalog projA: %v", err)
	}
	if len(catA.Commands) != 1 || catA.Commands[0].Name != "proj-a-skill" {
		t.Fatalf("expected projA catalog commands, got %+v", catA.Commands)
	}
	catB, err := drv.ListCatalog(ctx, policy, projB)
	if err != nil {
		t.Fatalf("ListCatalog projB: %v", err)
	}
	if len(catB.Commands) != 0 {
		t.Fatalf("project A commands leaked into project B ListCatalog: %+v", catB.Commands)
	}
}

func TestACPDeterministicInteractionIDAndUnansweredResolution(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
	defer drv.Shutdown(context.Background())

	var mu sync.Mutex
	var requestedIDs []string
	var resolvedIDs []string
	drv.SetCallbacks(DriverCallbacks{
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			mu.Lock()
			requestedIDs = append(requestedIDs, item.InteractionID)
			mu.Unlock()
		},
		OnInteractionResolved: func(_ SessionKey, interactionID string) {
			mu.Lock()
			resolvedIDs = append(resolvedIDs, interactionID)
			mu.Unlock()
		},
	})

	drv.mu.Lock()
	drv.sessions["s-det"] = &acpSessionMeta{sessionID: "s-det", permissionMode: "default", activeTurn: true, turnID: "t1"}
	drv.mu.Unlock()

	permParams := json.RawMessage(`{
		"sessionId": "s-det",
		"toolCall": {"toolCallId": "tc-1", "title": "Edit file", "kind": "edit"},
		"options": [{"optionId": "allow_once", "name": "Allow", "kind": "allow_once"}]
	}`)

	runCancelledPerm := func(rawID json.RawMessage) {
		ctx, cancel := context.WithCancel(withServerRequestID(context.Background(), rawID))
		done := make(chan struct{})
		go func() {
			defer close(done)
			_, _ = drv.handleServerRequest(ctx, "session/request_permission", permParams)
		}()
		wantCount := 0
		mu.Lock()
		wantCount = len(requestedIDs) + 1
		mu.Unlock()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			mu.Lock()
			n := len(requestedIDs)
			mu.Unlock()
			if n >= wantCount {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		cancel()
		<-done
	}

	runCancelledPerm(json.RawMessage(`42`))
	runCancelledPerm(json.RawMessage(`42.0`))

	mu.Lock()
	defer mu.Unlock()
	expectedID := DeterministicInteractionID("agy", "s-det", json.RawMessage(`42`))
	if len(requestedIDs) != 2 || requestedIDs[0] != expectedID || requestedIDs[1] != expectedID {
		t.Fatalf("expected deterministic interaction ID %q for both calls, got %+v", expectedID, requestedIDs)
	}
	if len(resolvedIDs) != 2 || resolvedIDs[0] != expectedID || resolvedIDs[1] != expectedID {
		t.Fatalf("expected OnInteractionResolved emitted on unanswered cancellation, got %+v", resolvedIDs)
	}
}

func TestACPCatalogTTLAndForkUnownedEviction(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  exe,
		ACPArgs:        []string{"-test.run=TestHelperACPServer"},
		ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}
	ctx := context.Background()

	// 1. ForkSession marks the unowned fork entry evictable by EvictIdleProcess.
	forkID, err := drv.ForkSession(ctx, "acp-sess-1", "/tmp/proj", "", -1, policy)
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}
	drv.mu.Lock()
	forkMeta := drv.sessions[forkID]
	if forkMeta == nil || !forkMeta.forkUnowned {
		drv.mu.Unlock()
		t.Fatalf("expected forkMeta present with forkUnowned=true, got %+v", forkMeta)
	}
	forkMeta.forkedAt = time.Now().Add(-2 * time.Minute)
	drv.mu.Unlock()

	drv.EvictIdleProcess(ctx, time.Minute)

	drv.mu.Lock()
	_, stillPresent := drv.sessions[forkID]
	drv.mu.Unlock()
	if stillPresent {
		t.Fatalf("expected unowned fork session %q to be evicted after idleTTL", forkID)
	}

	// 2. Catalog TTL: fresh catalog is served from cache; expired catalog triggers refresh.
	drv.mu.Lock()
	drv.catalog = &protocol.CLICatalog{
		AgentType:       "agy",
		NativeSupported: true,
		Models:          []protocol.ModelOption{{ID: "old-model", Name: "Old Model"}},
	}
	drv.catalogFetchedAt = time.Now()
	drv.mu.Unlock()

	freshCat, err := drv.ListCatalog(ctx, policy, "/tmp/proj")
	if err != nil {
		t.Fatalf("ListCatalog fresh: %v", err)
	}
	if len(freshCat.Models) != 1 || freshCat.Models[0].ID != "old-model" {
		t.Fatalf("expected fresh cached catalog, got %+v", freshCat.Models)
	}

	// Expire catalog beyond acpCatalogTTL and verify ListCatalog refreshes from live server.
	drv.mu.Lock()
	drv.catalogFetchedAt = time.Now().Add(-(acpCatalogTTL + time.Minute))
	drv.mu.Unlock()

	refreshedCat, err := drv.ListCatalog(ctx, policy, "/tmp/proj")
	if err != nil {
		t.Fatalf("ListCatalog refreshed: %v", err)
	}
	if len(refreshedCat.Models) == 0 || refreshedCat.Models[0].ID == "old-model" {
		t.Fatalf("expected expired catalog to refresh from ACP server, got %+v", refreshedCat.Models)
	}
}

func TestACPListCatalogTTLRefreshNeverClosesActiveSession(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}

	t.Run("all_listed_sessions_active_skips_close_and_preserves_commands", func(t *testing.T) {
		closeLog := filepath.Join(t.TempDir(), "close.log")
		projDir := t.TempDir()
		drv := NewACPDriver(ACPDriverOptions{
			AgentType:      "kimi-code",
			DefaultBinary:  exe,
			ACPArgs:        []string{"-test.run=^TestHelperACPServer$"},
			ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=kimi", "ACP_CLOSE_LOG=" + closeLog},
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		defer drv.Shutdown(context.Background())

		snap, err := drv.OpenSession(ctx, OpenSessionRequest{
			AgentType:   "kimi-code",
			SessionID:   "existing-1",
			ProjectPath: projDir,
			Policy:      policy,
		})
		if err != nil {
			t.Fatalf("OpenSession: %v", err)
		}
		drv.handleNotification("session/update", json.RawMessage(fmt.Sprintf(`{
			"sessionId": %q,
			"update": {
				"sessionUpdate": "available_commands_update",
				"availableCommands": [{"name": "live-cmd", "description": "Active session command"}]
			}
		}`, snap.SessionID)))

		// Expire catalog so ListCatalog enters the refresh path (non-agy bypasses probeAgyModelsCLI).
		drv.mu.Lock()
		drv.catalog = &protocol.CLICatalog{
			AgentType:       "kimi-code",
			NativeSupported: true,
			Models:          []protocol.ModelOption{{ID: "stale-model", Name: "Stale"}},
		}
		drv.catalogFetchedAt = time.Now().Add(-(acpCatalogTTL + time.Minute))
		drv.mu.Unlock()

		cat, err := drv.ListCatalog(ctx, policy, projDir)
		if err != nil {
			t.Fatalf("ListCatalog: %v", err)
		}
		if len(cat.Models) == 0 || cat.Models[0].ID == "stale-model" {
			t.Fatalf("expected fallback to open session models, got %+v", cat.Models)
		}
		if len(cat.Commands) != 1 || cat.Commands[0].Name != "live-cmd" {
			t.Fatalf("expected project commands preserved, got %+v", cat.Commands)
		}

		// Verify session/close was NEVER called for active session existing-1.
		if raw, err := os.ReadFile(closeLog); err == nil && strings.TrimSpace(string(raw)) != "" {
			t.Fatalf("expected no session/close calls for active session, got %q", string(raw))
		}
		drv.mu.Lock()
		cmds := drv.sessionCommands["existing-1"]
		drv.mu.Unlock()
		if len(cmds) != 1 || cmds[0].Name != "live-cmd" {
			t.Fatalf("expected sessionCommands[existing-1] preserved, got %+v", cmds)
		}

		// When open session has no AvailableModels, fall back to staleCatalog without closing active session.
		drv.mu.Lock()
		drv.sessions["existing-1"].config.AvailableModels = nil
		drv.catalog = &protocol.CLICatalog{
			AgentType:       "kimi-code",
			NativeSupported: true,
			Models:          []protocol.ModelOption{{ID: "stale-fallback", Name: "Stale Fallback"}},
		}
		drv.catalogFetchedAt = time.Now().Add(-(acpCatalogTTL + time.Minute))
		drv.mu.Unlock()

		staleCat, err := drv.ListCatalog(ctx, policy, projDir)
		if err != nil {
			t.Fatalf("ListCatalog stale fallback: %v", err)
		}
		if len(staleCat.Models) != 1 || staleCat.Models[0].ID != "stale-fallback" {
			t.Fatalf("expected staleCatalog fallback, got %+v", staleCat.Models)
		}
		if raw, err := os.ReadFile(closeLog); err == nil && strings.TrimSpace(string(raw)) != "" {
			t.Fatalf("expected no session/close calls on stale fallback, got %q", string(raw))
		}
	})

	t.Run("picks_non_open_session_candidate_and_only_closes_it", func(t *testing.T) {
		closeLog := filepath.Join(t.TempDir(), "close.log")
		projDir := t.TempDir()
		listJSON := `[{"sessionId":"existing-1","cwd":"/tmp"},{"sessionId":"closed-2","cwd":"/tmp"}]`
		drv := NewACPDriver(ACPDriverOptions{
			AgentType:      "kimi-code",
			DefaultBinary:  exe,
			ACPArgs:        []string{"-test.run=^TestHelperACPServer$"},
			ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=kimi", "ACP_CLOSE_LOG=" + closeLog, "ACP_LIST_SESSIONS=" + listJSON},
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		defer drv.Shutdown(context.Background())

		if _, err := drv.OpenSession(ctx, OpenSessionRequest{
			AgentType:   "kimi-code",
			SessionID:   "existing-1",
			ProjectPath: projDir,
			Policy:      policy,
		}); err != nil {
			t.Fatalf("OpenSession: %v", err)
		}
		drv.handleNotification("session/update", json.RawMessage(`{
			"sessionId": "existing-1",
			"update": {
				"sessionUpdate": "available_commands_update",
				"availableCommands": [{"name": "active-cmd", "description": "Active"}]
			}
		}`))

		drv.mu.Lock()
		drv.catalog = &protocol.CLICatalog{
			AgentType:       "kimi-code",
			NativeSupported: true,
			Models:          []protocol.ModelOption{{ID: "expired-model", Name: "Expired"}},
		}
		drv.catalogFetchedAt = time.Now().Add(-(acpCatalogTTL + time.Minute))
		drv.mu.Unlock()

		cat, err := drv.ListCatalog(ctx, policy, projDir)
		if err != nil {
			t.Fatalf("ListCatalog: %v", err)
		}
		if len(cat.Models) == 0 || cat.Models[0].ID == "expired-model" {
			t.Fatalf("expected refreshed catalog from closed-2, got %+v", cat.Models)
		}

		raw, err := os.ReadFile(closeLog)
		if err != nil {
			t.Fatalf("read close log: %v", err)
		}
		closedIDs := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(closedIDs) != 1 || closedIDs[0] != "closed-2" {
			t.Fatalf("expected only closed-2 closed, got %v", closedIDs)
		}
		drv.mu.Lock()
		cmds := drv.sessionCommands["existing-1"]
		drv.mu.Unlock()
		if len(cmds) != 1 || cmds[0].Name != "active-cmd" {
			t.Fatalf("expected sessionCommands[existing-1] preserved, got %+v", cmds)
		}
	})
}

func TestACPAttachFromBrokerExcludesForkUnownedAndEvictsCleanly(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Seed a broker proc with:
	// 1) owned-1 (ForkUnowned=false, ActiveTurn=false) -> MUST be in reattached
	// 2) fork-idle (ForkUnowned=true, ActiveTurn=false) -> MUST NOT be in reattached, MUST be evicted by EvictIdleProcess
	// 3) fork-active (ForkUnowned=true, ActiveTurn=true) -> MUST be in reattached
	c1, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{})
	if err != nil {
		t.Fatalf("broker.Dial: %v", err)
	}
	proc, err := c1.EnsureProc(ctx, broker.EnsureProcRequest{AgentType: "agy"})
	if err != nil {
		t.Fatalf("EnsureProc: %v", err)
	}
	if err := c1.SetInitResult(proc.ProcID, json.RawMessage(`{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"fork":{}}}}`)); err != nil {
		t.Fatalf("SetInitResult: %v", err)
	}
	seedSession := func(ps acpPersistedSession) {
		raw, mErr := json.Marshal(ps)
		if mErr != nil {
			t.Fatalf("marshal %s: %v", ps.SessionID, mErr)
		}
		if err := c1.UpsertSession(proc.ProcID, ps.SessionID, raw); err != nil {
			t.Fatalf("UpsertSession %s: %v", ps.SessionID, err)
		}
	}
	oldForkTime := time.Now().Add(-5 * time.Minute).Unix()
	seedSession(acpPersistedSession{
		SessionID:   "owned-1",
		ProjectPath: env.projDir,
		ForkUnowned: false,
	})
	seedSession(acpPersistedSession{
		SessionID:   "fork-idle",
		ProjectPath: env.projDir,
		ForkUnowned: true,
		ForkedAt:    oldForkTime,
	})
	seedSession(acpPersistedSession{
		SessionID:   "fork-active",
		ProjectPath: env.projDir,
		ForkUnowned: true,
		ForkedAt:    oldForkTime,
		ActiveTurn:  true,
		TurnID:      "turn-active-1",
	})
	// Barrier round-trip so all one-way UpsertSession frames are processed before closing c1.
	if _, err := c1.Replay(ctx, proc.ProcID, 0); err != nil {
		t.Fatalf("Replay barrier: %v", err)
	}
	_ = c1.Close()

	// Attach through Manager so we verify both ACPDriver.AttachFromBroker and Manager.sessions consistency.
	mgr := env.newManager(ManagerCallbacks{})
	defer mgr.Shutdown(context.Background())

	if err := mgr.AttachExisting(ctx); err != nil {
		t.Fatalf("AttachExisting: %v", err)
	}

	mgr.mu.Lock()
	_, hasOwnedInMgr := mgr.sessions[SessionKey{AgentType: "agy", SessionID: "owned-1"}]
	_, hasForkIdleInMgr := mgr.sessions[SessionKey{AgentType: "agy", SessionID: "fork-idle"}]
	_, hasForkActiveInMgr := mgr.sessions[SessionKey{AgentType: "agy", SessionID: "fork-active"}]
	mgr.mu.Unlock()
	if !hasOwnedInMgr {
		t.Fatalf("expected owned-1 registered in Manager.sessions")
	}
	if hasForkIdleInMgr {
		t.Fatalf("expected idle ForkUnowned session fork-idle excluded from Manager.sessions")
	}
	if !hasForkActiveInMgr {
		t.Fatalf("expected active-turn fork-active registered in Manager.sessions")
	}

	drv := mgr.drivers["agy"].(*ACPDriver)
	drv.mu.Lock()
	forkMeta, hasForkIdleInDrv := drv.sessions["fork-idle"]
	forkActiveMeta, hasForkActiveInDrv := drv.sessions["fork-active"]
	drv.mu.Unlock()
	if !hasForkIdleInDrv || forkMeta == nil || !forkMeta.forkUnowned {
		t.Fatalf("expected fork-idle kept in ACPDriver.sessions with forkUnowned=true, got %+v", forkMeta)
	}
	if !hasForkActiveInDrv || forkActiveMeta == nil || forkActiveMeta.forkUnowned {
		t.Fatalf("expected reattached fork-active to clear forkUnowned=false, got %+v", forkActiveMeta)
	}

	// EvictIdleProcess reaps fork-idle cleanly from driver and broker while keeping owned-1 and fork-active intact.
	drv.EvictIdleProcess(ctx, time.Minute)

	// Completing fork-active's turn must NOT allow EvictIdleProcess to evict it while Manager.sessions owns it.
	drv.finishACPTurn("fork-active", "turn-active-1", json.RawMessage(`{"stopReason":"end_turn"}`), nil)
	drv.EvictIdleProcess(ctx, time.Minute)

	drv.mu.Lock()
	_, forkStillInDrv := drv.sessions["fork-idle"]
	_, ownedStillInDrv := drv.sessions["owned-1"]
	forkActiveAfterFinish, forkActiveStillInDrv := drv.sessions["fork-active"]
	drv.mu.Unlock()
	if forkStillInDrv {
		t.Fatalf("expected fork-idle evicted from ACPDriver.sessions")
	}
	if !ownedStillInDrv {
		t.Fatalf("expected owned-1 preserved in ACPDriver.sessions")
	}
	if !forkActiveStillInDrv || forkActiveAfterFinish == nil || forkActiveAfterFinish.activeTurn || forkActiveAfterFinish.forkUnowned {
		t.Fatalf("expected fork-active preserved in ACPDriver.sessions after finishACPTurn + EvictIdleProcess, got %+v", forkActiveAfterFinish)
	}

	// Verify broker deleted fork-idle metadata and Manager can cleanly open/adopt fork-idle later without zombie desync.
	// Use read-only QueryStatus so we do not displace Manager's active broker connection while its one-way DeleteSession frame is in flight.
	deadline := time.Now().Add(5 * time.Second)
	for {
		status, err := broker.QueryStatus(ctx, env.sockPath)
		if err != nil {
			t.Fatalf("broker.QueryStatus verify: %v", err)
		}
		var hasForkIdle, hasOwned bool
		for _, p := range status.Procs {
			if p.ProcID == proc.ProcID {
				_, hasForkIdle = p.Sessions["fork-idle"]
				_, hasOwned = p.Sessions["owned-1"]
			}
		}
		if !hasOwned {
			t.Fatalf("expected owned-1 retained in broker metadata")
		}
		if !hasForkIdle {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected fork-idle deleted from broker metadata after EvictIdleProcess")
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Subsequent SendPrompt on fork-idle via Manager must cleanly open via ensureOpenSession -> OpenSession (not fail with 'acp session not open').
	if rpcErr := mgr.SendPrompt(ctx, "agy", "fork-idle", env.projDir, PromptInput{Text: "adopt after eviction"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("Manager.SendPrompt on evicted fork-idle failed: %v", rpcErr)
	}
}

func TestACPSendPromptOnTurnStartedOrderingAndFinishOutcomes(t *testing.T) {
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

	var mu sync.Mutex
	var events []string
	var startedTurnID string
	var finishedOutcome TurnOutcome
	doneCh := make(chan struct{}, 1)
	drv.SetCallbacks(DriverCallbacks{
		OnTurnStarted: func(_ SessionKey, turnID string) {
			mu.Lock()
			startedTurnID = turnID
			events = append(events, "started:"+turnID)
			mu.Unlock()
		},
		OnTurnFinished: func(_ SessionKey, outcome TurnOutcome) {
			mu.Lock()
			finishedOutcome = outcome
			events = append(events, "finished:"+outcome.TurnID)
			mu.Unlock()
			select {
			case doneCh <- struct{}{}:
			default:
			}
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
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
	if err := drv.SendPrompt(ctx, snap.SessionID, PromptInput{Text: "hello"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for OnTurnFinished")
	}

	mu.Lock()
	gotEvents := append([]string(nil), events...)
	gotStarted := startedTurnID
	gotFinished := finishedOutcome
	mu.Unlock()

	if gotStarted == "" {
		t.Fatalf("expected non-empty turnID from OnTurnStarted")
	}
	if gotFinished.TurnID != gotStarted {
		t.Fatalf("OnTurnFinished turnID=%q != OnTurnStarted turnID=%q", gotFinished.TurnID, gotStarted)
	}
	if gotFinished.State != "completed" {
		t.Fatalf("expected State=completed, got %+v", gotFinished)
	}
	if len(gotEvents) != 2 || gotEvents[0] != "started:"+gotStarted || gotEvents[1] != "finished:"+gotStarted {
		t.Fatalf("expected OnTurnStarted before OnTurnFinished with matching turnID, got %v", gotEvents)
	}

	// Verify finishACPTurn emits non-normal TurnOutcomes (truncated, interrupted, cancelled, error).
	cases := []struct {
		name         string
		turnID       string
		cancelled    bool
		promptRes    json.RawMessage
		callErr      error
		wantState    string
		wantStop     string
		wantErrSubst string
	}{
		{
			name:      "truncated_max_tokens",
			turnID:    "t-trunc",
			promptRes: json.RawMessage(`{"stopReason":"max_tokens"}`),
			wantState: "truncated",
			wantStop:  "max_tokens",
		},
		{
			name:      "interrupted_refusal",
			turnID:    "t-int-refusal",
			promptRes: json.RawMessage(`{"stopReason":"refusal"}`),
			wantState: "interrupted",
			wantStop:  "refusal",
		},
		{
			name:      "cancelled_was_cancelled",
			turnID:    "t-cancel-flag",
			cancelled: true,
			callErr:   errors.New("aborted"),
			wantState: "cancelled",
			wantStop:  "cancelled",
		},
		{
			name:         "error_call_err",
			turnID:       "t-err",
			callErr:      errors.New("upstream 502 bad gateway"),
			wantState:    "error",
			wantStop:     "rpc_error",
			wantErrSubst: "502 bad gateway",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got TurnOutcome
			called := false
			drv.SetCallbacks(DriverCallbacks{
				OnTurnFinished: func(_ SessionKey, outcome TurnOutcome) {
					called = true
					got = outcome
				},
			})
			drv.mu.Lock()
			meta := &acpSessionMeta{
				sessionID:  "s-outcome",
				activeTurn: true,
				turnID:     tc.turnID,
			}
			if tc.cancelled {
				meta.cancelledTurnID = tc.turnID
			}
			drv.sessions["s-outcome"] = meta
			drv.mu.Unlock()

			drv.finishACPTurn("s-outcome", tc.turnID, tc.promptRes, tc.callErr)

			if !called {
				t.Fatalf("expected OnTurnFinished called")
			}
			if got.TurnID != tc.turnID {
				t.Fatalf("got TurnID=%q, want %q", got.TurnID, tc.turnID)
			}
			if got.State != tc.wantState {
				t.Fatalf("got State=%q, want %q (full=%+v)", got.State, tc.wantState, got)
			}
			if tc.wantStop != "" && got.StopReason != tc.wantStop {
				t.Fatalf("got StopReason=%q, want %q", got.StopReason, tc.wantStop)
			}
			if tc.wantErrSubst != "" && !strings.Contains(got.Error, tc.wantErrSubst) {
				t.Fatalf("got Error=%q, want substring %q", got.Error, tc.wantErrSubst)
			}
		})
	}
}
