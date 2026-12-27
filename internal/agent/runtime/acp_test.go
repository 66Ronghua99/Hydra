package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/testkit/fakeacp"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestMain(m *testing.M) {
	// Prevent recursive test-binary fork storms when ACPDriver probes
	// `<DefaultBinary> models` against os.Args[0] without -test.run.
	if len(os.Args) > 1 && os.Args[1] == "models" {
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestHelperACPServer(t *testing.T) {
	if os.Getenv("GO_WANT_ACP_HELPER") != "1" {
		return
	}
	fakeacp.RunRuntimeUnitServer(os.Stdin, os.Stdout)
	os.Exit(0)
}

func TestACPDriverDynamicConfigApprovalsAndFullAccess(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:     "agy",
		DefaultBinary: os.Args[0],
		ACPArgs:       []string{"-test.run=^TestHelperACPServer$"},
		ExtraEnv:      []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
	})
	defer drv.Shutdown(context.Background())

	var mu sync.Mutex
	var deltas []string
	var activities []protocol.LiveActivity
	reqCh := make(chan protocol.PendingInteraction, 4)
	doneCh := make(chan error, 4)

	drv.SetCallbacks(DriverCallbacks{
		OnContentDelta: func(_ SessionKey, _, _ string, delta string) {
			mu.Lock()
			deltas = append(deltas, delta)
			mu.Unlock()
		},
		OnActivity: func(_ SessionKey, act protocol.LiveActivity) {
			mu.Lock()
			activities = append(activities, act)
			mu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			reqCh <- item
		},
		OnTurnFinished: func(_ SessionKey, outcome protocol.TurnOutcome) {
			if outcome.Error != "" {
				doneCh <- errors.New(outcome.Error)
			} else {
				doneCh <- nil
			}
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	policy := config.CLIPolicy{AllowFullAccess: true}

	// 1. OpenSession parses configOptions cleanly.
	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		ProjectPath: "/tmp",
		CreateNew:   true,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}
	if snap.Config.CurrentModel != "gemini-4-neon" || snap.Config.CurrentEffort != "high" || len(snap.Config.AvailableModels) != 2 {
		t.Fatalf("unexpected parsed ACP config: %+v", snap.Config)
	}

	// 2. Zero-restart model & effort switch.
	m := "claude-opus-5-5"
	e := "xhigh"
	updated, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{Model: &m, Effort: &e}, policy)
	if err != nil || updated.CurrentModel != "claude-opus-5-5" || updated.CurrentEffort != "xhigh" {
		t.Fatalf("UpdateConfig failed: cfg=%+v err=%v", updated, err)
	}

	// 3. Default mode: session/request_permission emits PendingInteraction and waits for RespondInteraction.
	if err := drv.SendPrompt(ctx, snap.SessionID, PromptInput{Text: "please need_approval"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt default: %v", err)
	}
	var pending protocol.PendingInteraction
	select {
	case pending = <-reqCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for ACP permission interaction")
	}
	if pending.Kind != "approval" || pending.Summary != "go test ./..." || len(pending.Options) != 3 {
		t.Fatalf("unexpected pending ACP approval: %+v", pending)
	}
	if err := drv.RespondInteraction(ctx, snap.SessionID, InteractionResponse{
		InteractionID: pending.InteractionID,
		Decision:      "allow_once",
	}); err != nil {
		t.Fatalf("RespondInteraction: %v", err)
	}
	select {
	case turnErr := <-doneCh:
		if turnErr != nil {
			t.Fatalf("turn failed: %v", turnErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for turn finish")
	}

	mu.Lock()
	joined := strings.Join(deltas, "")
	deltas = nil
	mu.Unlock()
	if strings.Contains(joined, "secret reasoning") {
		t.Fatalf("reasoning leaked into content deltas: %q", joined)
	}
	if !strings.Contains(joined, `"optionId":"allow_once"`) {
		t.Fatalf("expected allow_once echoed back by fake ACP server, got %q", joined)
	}

	// 4. Switch to full-access mid-session (zero restart) -> tool permission auto-approves without prompting!
	full := "full-access"
	if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: &full}, policy); err != nil {
		t.Fatalf("UpdateConfig full-access: %v", err)
	}
	if err := drv.SendPrompt(ctx, snap.SessionID, PromptInput{Text: "again need_approval"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt full-access: %v", err)
	}
	select {
	case unexpected := <-reqCh:
		t.Fatalf("expected auto-approval in full-access, but got interaction: %+v", unexpected)
	case turnErr := <-doneCh:
		if turnErr != nil {
			t.Fatalf("full-access turn failed: %v", turnErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for full-access turn finish")
	}
	mu.Lock()
	joined2 := strings.Join(deltas, "")
	mu.Unlock()
	if !strings.Contains(joined2, `"optionId":"allow_once"`) {
		t.Fatalf("expected allow_once auto-approval in full-access (not persistent allow_always), got %q", joined2)
	}
}

func TestACPDriverCancelTurnWithoutActiveConnNotifiesTurnFinished(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:     "agy",
		DefaultBinary: "agy",
	})
	defer drv.Shutdown(context.Background())

	doneCh := make(chan SessionKey, 1)
	drv.SetCallbacks(DriverCallbacks{
		OnTurnFinished: func(key SessionKey, outcome protocol.TurnOutcome) {
			if outcome.Error != "" {
				t.Errorf("unexpected error in OnTurnFinished: %s", outcome.Error)
			}
			doneCh <- key
		},
	})

	if err := drv.CancelTurn(context.Background(), "orphan-session"); err != nil {
		t.Fatalf("CancelTurn returned error: %v", err)
	}
	select {
	case key := <-doneCh:
		if key.AgentType != "agy" || key.SessionID != "orphan-session" {
			t.Fatalf("unexpected key: %+v", key)
		}
	case <-time.After(time.Second):
		t.Fatalf("expected OnTurnFinished when CancelTurn called with no active connection")
	}
}

func TestACPInitCapabilitiesAndMultimodalBlocks(t *testing.T) {
	rawInit := json.RawMessage(`{
		"protocolVersion": 1,
		"agentCapabilities": {
			"promptCapabilities": {
				"image": true,
				"embeddedContext": true
			}
		}
	}`)
	caps := parseACPInitPromptCapabilities(rawInit)
	if caps == nil || !caps.Image || !caps.EmbeddedContext {
		t.Fatalf("unexpected parsed prompt capabilities: %+v", caps)
	}

	blocks := buildACPPromptBlocks(PromptInput{
		Text: "explain this",
		Images: []ResolvedImage{
			{MIMEType: "image/png", DataBase64: "iVBORw0KGgo="},
		},
		Files: []ResolvedFile{
			{RelPath: "a.go", URI: "file:///repo/a.go", MIMEType: "text/x-go", Mode: "embedded", Content: "package a"},
			{RelPath: "big.log", URI: "file:///repo/big.log", MIMEType: "text/plain", Mode: "link"},
		},
	}, caps)

	if len(blocks) != 4 {
		t.Fatalf("expected 4 ACP blocks, got %d: %+v", len(blocks), blocks)
	}
	if blocks[0]["type"] != "text" || blocks[1]["type"] != "image" || blocks[1]["mimeType"] != "image/png" {
		t.Fatalf("unexpected text/image blocks: %+v", blocks[:2])
	}
	if blocks[2]["type"] != "resource" {
		t.Fatalf("expected embedded file mapped to resource, got %+v", blocks[2])
	}
	if blocks[3]["type"] != "resource_link" || blocks[3]["name"] != "big.log" {
		t.Fatalf("expected link file mapped to resource_link, got %+v", blocks[3])
	}

	// When CLI does not support embeddedContext, even embedded files downgrade to resource_link.
	noEmbedCaps := &protocol.PromptCapabilities{Image: true, EmbeddedContext: false}
	downgraded := buildACPPromptBlocks(PromptInput{
		Files: []ResolvedFile{
			{RelPath: "a.go", URI: "file:///repo/a.go", MIMEType: "text/x-go", Mode: "embedded", Content: "package a"},
		},
	}, noEmbedCaps)
	if len(downgraded) != 1 || downgraded[0]["type"] != "resource_link" {
		t.Fatalf("expected downgrade to resource_link when embeddedContext=false, got %+v", downgraded)
	}
}

func TestACPAvailableCommandsParsingAndLiveUpdates(t *testing.T) {
	// 1. Parser sanitization, deduplication, and kind classification across flavors.
	raw := []acpAvailableCommand{
		{Name: "/compact", Description: "Compact context", Input: &struct {
			Hint string `json:"hint"`
		}{Hint: "[focus]"}},
		{Name: "compact", Description: "Duplicate should be skipped"},
		{Name: "bad name", Description: "Whitespace rejected"},
		{Name: "skill:brainstorming", Description: "Design skill"},
		{Name: "frontend-slides", Description: "Slides skill"},
	}
	agyCmds := parseACPAvailableCommands("agy", raw)
	if len(agyCmds) != 3 {
		t.Fatalf("expected 3 sanitized agy commands, got %+v", agyCmds)
	}
	if agyCmds[0].Name != "compact" || agyCmds[0].Kind != "command" || agyCmds[0].InputHint != "[focus]" {
		t.Fatalf("unexpected agy compact cmd: %+v", agyCmds[0])
	}
	if agyCmds[1].Name != "skill:brainstorming" || agyCmds[1].Kind != "skill" {
		t.Fatalf("unexpected agy skill: %+v", agyCmds[1])
	}
	if agyCmds[2].Name != "frontend-slides" || agyCmds[2].Kind != "skill" {
		t.Fatalf("expected agy non-builtin frontend-slides classified as skill, got %+v", agyCmds[2])
	}

	ompCmds := parseACPAvailableCommands("omp", raw)
	if ompCmds[2].Kind != "command" {
		t.Fatalf("expected omp non-skill: command classified as command, got %+v", ompCmds[2])
	}

	// 2. Notification arriving before session registration is captured in sessionCommands,
	//    and mid-session update fires OnCommandsChanged callback.
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
	defer drv.Shutdown(context.Background())

	var gotKey SessionKey
	var gotCmds []protocol.SlashCommand
	drv.SetCallbacks(DriverCallbacks{
		OnCommandsChanged: func(key SessionKey, cmds []protocol.SlashCommand) {
			gotKey = key
			gotCmds = cmds
		},
	})

	earlyParams := json.RawMessage(`{
		"sessionId": "s-early",
		"update": {
			"sessionUpdate": "available_commands_update",
			"availableCommands": [
				{"name": "plan", "description": "Plan carefully"},
				{"name": "brainstorming", "description": "Explore design"}
			]
		}
	}`)
	drv.handleNotification("session/update", earlyParams)
	if len(gotCmds) != 0 {
		t.Fatalf("expected no callback before session registered, got %+v", gotCmds)
	}
	drv.mu.Lock()
	if len(drv.sessionCommands["s-early"]) != 2 || len(drv.projectCommands) != 0 {
		drv.mu.Unlock()
		t.Fatalf("expected early commands captured only in sessionCommands before project binding")
	}
	drv.sessions["s-early"] = &acpSessionMeta{sessionID: "s-early", projectPath: "/tmp/proj-early"}
	drv.mu.Unlock()

	liveParams := json.RawMessage(`{
		"sessionId": "s-early",
		"update": {
			"sessionUpdate": "available_commands_update",
			"availableCommands": [
				{"name": "compact", "description": "Compact now", "input": {"hint": "[focus]"}}
			]
		}
	}`)
	drv.handleNotification("session/update", liveParams)
	if gotKey.SessionID != "s-early" || len(gotCmds) != 1 || gotCmds[0].Name != "compact" || gotCmds[0].InputHint != "[focus]" {
		t.Fatalf("expected OnCommandsChanged callback with compact, got key=%+v cmds=%+v", gotKey, gotCmds)
	}
}

func TestACPDriverForkSession(t *testing.T) {
	if !parseACPInitSupportsFork(json.RawMessage(`{"agentCapabilities":{"sessionCapabilities":{"fork":{}}}}`)) {
		t.Fatalf("expected camelCase fork capability parsed")
	}
	if !parseACPInitSupportsFork(json.RawMessage(`{"agent_capabilities":{"session_capabilities":{"fork":{}}}}`)) {
		t.Fatalf("expected snake_case fork capability parsed")
	}
	if parseACPInitSupportsFork(json.RawMessage(`{"agentCapabilities":{"sessionCapabilities":{"list":{}}}}`)) {
		t.Fatalf("expected missing fork capability to return false")
	}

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
	if drv.SupportsMidHistoryFork() {
		t.Fatalf("ACP v1 driver must report SupportsMidHistoryFork() == false")
	}
	newID, err := drv.ForkSession(context.Background(), "acp-sess-1", "/tmp/proj", "", -1, policy)
	if err != nil || newID != "acp-sess-1-forked" {
		t.Fatalf("ACP ForkSession failed: newID=%q err=%v", newID, err)
	}
}

func TestACPAutoApproveToolsAndCodexPolicy(t *testing.T) {
	// Security invariant: AutoApproveTools must never deserialize from wire JSON.
	var patch ConfigPatch
	if err := json.Unmarshal([]byte(`{"permission_mode":"default","auto_approve_tools":true,"AutoApproveTools":true}`), &patch); err != nil {
		t.Fatalf("unmarshal ConfigPatch: %v", err)
	}
	if patch.AutoApproveTools {
		t.Fatalf("AutoApproveTools must ignore wire JSON deserialization")
	}

	// Codex policy: workspace-write Bot auto-approves inside workspaceWrite sandbox even when allowFull=false.
	ap, sm, _ := codexPolicyArgs("default", false, true)
	if ap != "never" || sm != "workspace-write" {
		t.Fatalf("expected never/workspace-write for autoApproveTools=true, got %q/%q", ap, sm)
	}
	apDef, smDef, _ := codexPolicyArgs("default", false, false)
	if apDef != "on-request" || smDef != "workspace-write" {
		t.Fatalf("expected on-request/workspace-write for interactive default, got %q/%q", apDef, smDef)
	}

	// ACP driver: workspace-write Bot (autoApproveTools=true, allowFull=false) auto-approves tool calls
	// while still refusing to auto-answer interactive questions.
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy"})
	var (
		cbMu          sync.Mutex
		approvedTitle string
		requestedItem *protocol.PendingInteraction
	)
	drv.SetCallbacks(DriverCallbacks{
		OnAutoApproved: func(_ SessionKey, title, _ string) {
			cbMu.Lock()
			approvedTitle = title
			cbMu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			cp := item
			cbMu.Lock()
			requestedItem = &cp
			cbMu.Unlock()
		},
	})
	drv.mu.Lock()
	drv.sessions["bot-s1"] = &acpSessionMeta{
		sessionID:        "bot-s1",
		permissionMode:   "default",
		allowFull:        false,
		autoApproveTools: true,
	}
	drv.mu.Unlock()

	toolParams := json.RawMessage(`{
		"sessionId": "bot-s1",
		"toolCall": {"toolCallId": "tc-1", "title": "Run git status", "kind": "execute"},
		"options": [
			{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
			{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"}
		]
	}`)
	res, err := drv.handleServerRequest(context.Background(), "session/request_permission", toolParams)
	if err != nil {
		t.Fatalf("handleServerRequest tool error: %v", err)
	}
	cbMu.Lock()
	gotApproved := approvedTitle
	gotReqBefore := requestedItem
	cbMu.Unlock()
	if gotApproved != "Run git status" {
		t.Fatalf("expected OnAutoApproved for tool call, got %q (res=%+v)", gotApproved, res)
	}
	if gotReqBefore != nil {
		t.Fatalf("expected no blocking interaction for auto-approved tool, got %+v", gotReqBefore)
	}

	// Interactive question must never be auto-approved even when autoApproveTools=true.
	qCtx, cancel := context.WithCancel(context.Background())
	qDone := make(chan struct{})
	qParams := json.RawMessage(`{
		"sessionId": "bot-s1",
		"toolCall": {"toolCallId": "tc-q", "title": "Ask User Question", "kind": "ask_user_question", "rawInput": {"question": "Pick option?"}},
		"options": [{"optionId": "opt-a", "name": "Option A", "kind": "allow_once"}]
	}`)
	go func() {
		defer close(qDone)
		_, _ = drv.handleServerRequest(qCtx, "session/request_permission", qParams)
	}()
	deadline := time.Now().Add(2 * time.Second)
	var gotReq *protocol.PendingInteraction
	for time.Now().Before(deadline) {
		cbMu.Lock()
		gotReq = requestedItem
		cbMu.Unlock()
		if gotReq != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-qDone
	if gotReq == nil || gotReq.Kind != "question" {
		t.Fatalf("expected interactive question to trigger PendingInteraction even with autoApproveTools=true, got %+v", gotReq)
	}
}

func TestACPDriverIsolatedAppDataDirRoutingAndLifecycle(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	root := t.TempDir()
	geminiDir := filepath.Join(root, ".gemini")
	orcaHashDir := filepath.Join(geminiDir, "orca", "agy-sessions", "hash-abc")
	outsideDir := filepath.Join(root, "Library", "Application Support", "orca", "agy-sessions", "hash-abc")
	projDir := filepath.Join(root, "codes", "CoResidentAgents")
	for _, d := range []string{geminiDir, orcaHashDir, outsideDir, projDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	argsLog := filepath.Join(root, "acp-args.log")

	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  exe,
		ACPArgs:        []string{"-test.run=TestHelperACPServer", "--"},
		ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy", "ACP_ARGS_LOG=" + argsLog},
		GeminiDir:      geminiDir,
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}
	ctx := context.Background()

	// 1. Open default session (no --app-data-dir).
	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "default-s1",
		ProjectPath: projDir,
		Policy:      policy,
	}); err != nil {
		t.Fatalf("OpenSession default: %v", err)
	}

	// 2. Open Orca isolated session (spawns separate process with relative --app-data-dir).
	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "orca-s1",
		ProjectPath: projDir,
		AppDataDir:  orcaHashDir,
		Policy:      policy,
	}); err != nil {
		t.Fatalf("OpenSession orca: %v", err)
	}

	// Verify two distinct connections were spawned, and the Orca one passed a relative --app-data-dir.
	expectedRel, err := filepath.Rel(geminiDir, orcaHashDir)
	if err != nil || filepath.IsAbs(expectedRel) {
		t.Fatalf("expected relative path, got %q err=%v", expectedRel, err)
	}
	rawArgs, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatalf("read args log: %v", err)
	}
	lines := strings.Split(strings.TrimSuffix(string(rawArgs), "\n"), "\n")
	if len(lines) != 2 || lines[0] != "" || lines[1] != expectedRel {
		t.Fatalf("expected 2 spawns (default '', orca %q), got %q", expectedRel, lines)
	}

	// 3. Reject relative, parent-traversal, or symlinked app_data_dir.
	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "bad-rel",
		ProjectPath: projDir,
		AppDataDir:  "relative/path",
		Policy:      policy,
	}); err == nil {
		t.Fatalf("expected relative app_data_dir rejected")
	}
	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "bad-outside",
		ProjectPath: projDir,
		AppDataDir:  outsideDir,
		Policy:      policy,
	}); err == nil {
		t.Fatalf("expected parent-traversal app_data_dir outside geminiDir rejected")
	}
	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "bad-parent",
		ProjectPath: projDir,
		AppDataDir:  root,
		Policy:      policy,
	}); err == nil {
		t.Fatalf("expected parent app_data_dir (rel == '..') rejected")
	}
	symDir := filepath.Join(root, "sym-orca")
	if err := os.Symlink(orcaHashDir, symDir); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "bad-sym",
		ProjectPath: projDir,
		AppDataDir:  symDir,
		Policy:      policy,
	}); err == nil {
		t.Fatalf("expected symlinked app_data_dir rejected")
	}

	// 4. Closing Orca session closes its isolated conn while keeping the default conn intact.
	if err := drv.CloseSession(ctx, "orca-s1"); err != nil {
		t.Fatalf("CloseSession orca: %v", err)
	}
	drv.mu.Lock()
	_, hasDefault := drv.conns[acpConnKey{}]
	_, hasOrca := drv.conns[acpConnKey{dirKey: orcaHashDir}]
	drv.mu.Unlock()
	if !hasDefault || hasOrca {
		t.Fatalf("expected default conn alive and orca conn closed, hasDefault=%v hasOrca=%v", hasDefault, hasOrca)
	}
}

func TestACPDriverSuppressesTrailingUpdatesWhenInactiveOrCancelled(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
	defer drv.Shutdown(context.Background())

	var mu sync.Mutex
	var deltas []string
	var activities []protocol.LiveActivity
	var commands []protocol.SlashCommand
	drv.SetCallbacks(DriverCallbacks{
		OnContentDelta: func(_ SessionKey, _, _ string, delta string) {
			mu.Lock()
			deltas = append(deltas, delta)
			mu.Unlock()
		},
		OnActivity: func(_ SessionKey, act protocol.LiveActivity) {
			mu.Lock()
			activities = append(activities, act)
			mu.Unlock()
		},
		OnCommandsChanged: func(_ SessionKey, cmds []protocol.SlashCommand) {
			mu.Lock()
			commands = append(commands, cmds...)
			mu.Unlock()
		},
	})

	drv.mu.Lock()
	drv.sessions["s-cancel"] = &acpSessionMeta{
		sessionID:       "s-cancel",
		activeTurn:      true,
		turnID:          "turn-1",
		cancelledTurnID: "turn-1",
	}
	drv.sessions["s-idle"] = &acpSessionMeta{
		sessionID:  "s-idle",
		activeTurn: false,
		turnID:     "turn-0",
	}
	drv.mu.Unlock()

	for _, sid := range []string{"s-cancel", "s-idle"} {
		drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"`+sid+`","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"stale"}}}`))
		drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"`+sid+`","update":{"sessionUpdate":"agent_thought_chunk"}}`))
		drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"`+sid+`","update":{"sessionUpdate":"tool_call","title":"stale tool"}}`))
		drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"`+sid+`","update":{"sessionUpdate":"retrying","message":"EOF"}}`))
		drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"`+sid+`","update":{"sessionUpdate":"error","message":"stale error"}}`))
		drv.handleNotification("session/error", json.RawMessage(`{"sessionId":"`+sid+`","message":"stale session error"}`))
	}
	// Stderr retry signal must also skip cancelled turns.
	drv.handleStderrLine("API error (attempt 2/8): unexpected EOF; retrying in 4s")

	// Session metadata updates (available_commands_update) must still be processed while idle/cancelled.
	drv.handleNotification("session/update", json.RawMessage(`{
		"sessionId": "s-cancel",
		"update": {
			"sessionUpdate": "available_commands_update",
			"availableCommands": [{"name": "plan", "description": "Plan work"}]
		}
	}`))

	// Trailing permission request on cancelled, idle, or closed sessions must immediately return cancelled without blocking.
	for _, sid := range []string{"s-cancel", "s-idle", "s-closed"} {
		permRes, permErr := drv.handleServerRequest(context.Background(), "session/request_permission", json.RawMessage(`{
			"sessionId": "`+sid+`",
			"toolCall": {"toolCallId": "tc-1", "title": "Run shell"},
			"options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}]
		}`))
		if permErr != nil {
			t.Fatalf("handleServerRequest(%s): %v", sid, permErr)
		}
		outcomeMap, _ := permRes.(map[string]any)["outcome"].(map[string]any)
		if outcomeMap["outcome"] != "cancelled" {
			t.Fatalf("expected cancelled permission outcome for %s, got %+v", sid, permRes)
		}
	}

	mu.Lock()
	if len(deltas) != 0 || len(activities) != 0 {
		t.Fatalf("expected all trailing deltas/activities suppressed, got deltas=%+v activities=%+v", deltas, activities)
	}
	if len(commands) != 1 || commands[0].Name != "plan" {
		t.Fatalf("expected available_commands_update to still apply, got %+v", commands)
	}
	mu.Unlock()

	// Starting a fresh turn on s-cancel clears cancelledTurnID and allows deltas again.
	drv.mu.Lock()
	drv.sessions["s-cancel"].activeTurn = true
	drv.sessions["s-cancel"].turnID = "turn-2"
	drv.sessions["s-cancel"].cancelledTurnID = ""
	drv.mu.Unlock()

	drv.handleNotification("session/update", json.RawMessage(`{"sessionId":"s-cancel","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"fresh"}}}`))
	mu.Lock()
	if len(deltas) != 1 || deltas[0] != "fresh" {
		t.Fatalf("expected fresh turn delta delivered, got %+v", deltas)
	}
	mu.Unlock()
}

func TestACPDriverDynamicEnvProvider(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://stale-host-proxy:1111")
	envLog := filepath.Join(t.TempDir(), "acp-env.jsonl")

	var envMu sync.RWMutex
	curNetCfg := updater.NetworkConfig{
		Mode:            updater.NetworkModeProxy,
		ProxyURL:        "http://127.0.0.1:7890",
		NoProxy:         "corp.local",
		ApplyToRuntimes: true,
	}

	drv := NewACPDriver(ACPDriverOptions{
		AgentType:     "agy",
		DefaultBinary: os.Args[0],
		ACPArgs:       []string{"-test.run=^TestHelperACPServer$"},
		ExtraEnv:      []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy", "ACP_ENV_LOG=" + envLog},
		EnvProvider: func() []string {
			envMu.RLock()
			cfg := curNetCfg
			envMu.RUnlock()
			return config.BuildRuntimeProxyEnv(cfg, "https://hub.example.com:8443")
		},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}

	// First spawn receives initial dynamic proxy env.
	snap1, err := drv.OpenSession(ctx, OpenSessionRequest{ProjectPath: t.TempDir(), CreateNew: true, Policy: policy})
	if err != nil {
		t.Fatalf("OpenSession #1: %v", err)
	}
	if err := drv.CloseSession(ctx, snap1.SessionID); err != nil {
		t.Fatalf("CloseSession #1: %v", err)
	}
	drv.EvictIdleProcess(ctx, 0)

	// Dynamically update proxy config before spawning next process.
	envMu.Lock()
	curNetCfg = updater.NetworkConfig{
		Mode:            updater.NetworkModeProxy,
		ProxyURL:        "socks5://127.0.0.1:1080",
		NoProxy:         "updated.local",
		ApplyToRuntimes: true,
	}
	envMu.Unlock()

	snap2, err := drv.OpenSession(ctx, OpenSessionRequest{ProjectPath: t.TempDir(), CreateNew: true, Policy: policy})
	if err != nil {
		t.Fatalf("OpenSession #2: %v", err)
	}
	_ = drv.CloseSession(ctx, snap2.SessionID)

	raw, err := os.ReadFile(envLog)
	if err != nil {
		t.Fatalf("read env log: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 spawned process env snapshots, got %d (%q)", len(lines), string(raw))
	}
	var first, second map[string]string
	if err := json.Unmarshal([]byte(lines[0]), &first); err != nil {
		t.Fatalf("unmarshal snapshot #1: %v", err)
	}
	if err := json.Unmarshal([]byte(lines[1]), &second); err != nil {
		t.Fatalf("unmarshal snapshot #2: %v", err)
	}

	if first["HTTP_PROXY"] != "http://127.0.0.1:7890" || first["HTTPS_PROXY"] != "http://127.0.0.1:7890" || first["ALL_PROXY"] != "http://127.0.0.1:7890" {
		t.Fatalf("unexpected first proxy env: %+v", first)
	}
	if first["NO_PROXY"] != "127.0.0.1,localhost,::1,hub.example.com,corp.local" {
		t.Fatalf("unexpected first NO_PROXY: %q", first["NO_PROXY"])
	}
	if second["HTTP_PROXY"] != "socks5://127.0.0.1:1080" || second["http_proxy"] != "socks5://127.0.0.1:1080" || second["ALL_PROXY"] != "socks5://127.0.0.1:1080" {
		t.Fatalf("unexpected second proxy env: %+v", second)
	}
	if second["NO_PROXY"] != "127.0.0.1,localhost,::1,hub.example.com,updated.local" || second["no_proxy"] != second["NO_PROXY"] {
		t.Fatalf("unexpected second NO_PROXY: %+v", second)
	}
}
