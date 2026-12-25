package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestNormalizeAndValidateFourTierPermissionModes(t *testing.T) {
	allowCfg := &config.Config{
		CLIPolicies: map[string]config.CLIPolicy{
			"agy": {DefaultPermission: "default", AllowFullAccess: true},
		},
	}
	denyCfg := &config.Config{
		CLIPolicies: map[string]config.CLIPolicy{
			"agy": {DefaultPermission: "workspace-write", AllowFullAccess: false},
		},
	}

	// 1. normalizePermissionMode preserves all 4 tiers; never swallows workspace-write into default.
	cases := []struct {
		raw    string
		policy config.CLIPolicy
		want   string
	}{
		{"read-only", allowCfg.CLIPolicies["agy"], protocol.PermissionModeReadOnly},
		{"default", allowCfg.CLIPolicies["agy"], protocol.PermissionModeDefault},
		{"workspace-write", allowCfg.CLIPolicies["agy"], protocol.PermissionModeWorkspaceWrite},
		{"workspace-write", denyCfg.CLIPolicies["agy"], protocol.PermissionModeWorkspaceWrite},
		{"full-access", allowCfg.CLIPolicies["agy"], protocol.PermissionModeFullAccess},
		{"full-access", denyCfg.CLIPolicies["agy"], protocol.PermissionModeDefault},
		{"", denyCfg.CLIPolicies["agy"], protocol.PermissionModeWorkspaceWrite},
		{"", config.CLIPolicy{DefaultPermission: "full-access", AllowFullAccess: false}, protocol.PermissionModeDefault},
		{"", config.CLIPolicy{DefaultPermission: "read-only"}, protocol.PermissionModeReadOnly},
		{"bogus", allowCfg.CLIPolicies["agy"], protocol.PermissionModeDefault},
	}
	for _, tc := range cases {
		if got := normalizePermissionMode(tc.raw, tc.policy); got != tc.want {
			t.Errorf("normalizePermissionMode(%q, %+v) = %q, want %q", tc.raw, tc.policy, got, tc.want)
		}
	}

	// 2. validatePatch accepts all 4 tiers, rejects invalid mode, gates full-access, and rejects read-only + privileged agent_mode combo.
	mgrAllow := NewManager(allowCfg, nil, nil, ManagerCallbacks{})
	defer mgrAllow.Shutdown(context.Background())
	mgrDeny := NewManager(denyCfg, nil, nil, ManagerCallbacks{})
	defer mgrDeny.Shutdown(context.Background())

	strPtr := func(s string) *string { return &s }

	for _, pm := range []string{
		protocol.PermissionModeReadOnly,
		protocol.PermissionModeDefault,
		protocol.PermissionModeWorkspaceWrite,
		protocol.PermissionModeFullAccess,
	} {
		if rpcErr := mgrAllow.validatePatch("agy", ConfigPatch{PermissionMode: strPtr(pm)}); rpcErr != nil {
			t.Fatalf("mgrAllow.validatePatch(%q) unexpected error: %+v", pm, rpcErr)
		}
	}
	if rpcErr := mgrDeny.validatePatch("agy", ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeWorkspaceWrite)}); rpcErr != nil {
		t.Fatalf("workspace-write must be allowed even when AllowFullAccess=false: %+v", rpcErr)
	}
	if rpcErr := mgrDeny.validatePatch("agy", ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeFullAccess)}); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for full-access when disallowed, got %+v", rpcErr)
	}
	if rpcErr := mgrAllow.validatePatch("agy", ConfigPatch{PermissionMode: strPtr("yolo")}); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for invalid permission_mode, got %+v", rpcErr)
	}
	if rpcErr := mgrAllow.validatePatch("agy", ConfigPatch{
		PermissionMode: strPtr(protocol.PermissionModeReadOnly),
		AgentMode:      strPtr("auto"),
	}); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for read-only + privileged agent_mode combo, got %+v", rpcErr)
	}
	// read-only + plan is valid (plan is non-privileged).
	if rpcErr := mgrAllow.validatePatch("agy", ConfigPatch{
		PermissionMode: strPtr(protocol.PermissionModeReadOnly),
		AgentMode:      strPtr("plan"),
	}); rpcErr != nil {
		t.Fatalf("read-only + plan should be valid, got %+v", rpcErr)
	}
	// Explicit empty agent_mode ("") is valid (exit Plan signal).
	if rpcErr := mgrAllow.validatePatch("agy", ConfigPatch{AgentMode: strPtr("")}); rpcErr != nil {
		t.Fatalf("explicit empty agent_mode should be valid, got %+v", rpcErr)
	}
}

func TestCodexPolicyArgsForModeFourTiers(t *testing.T) {
	tests := []struct {
		name        string
		perm        string
		allowFull   bool
		toolMode    string
		wantAppr    string
		wantSandbox string
		wantType    string
	}{
		{"read-only", protocol.PermissionModeReadOnly, true, ToolApprovalAll, "on-request", "read-only", "readOnly"},
		{"default", protocol.PermissionModeDefault, true, ToolApprovalNone, "on-request", "workspace-write", "workspaceWrite"},
		{"default-internal-auto", protocol.PermissionModeDefault, false, ToolApprovalAll, "never", "workspace-write", "workspaceWrite"},
		{"workspace-write", protocol.PermissionModeWorkspaceWrite, false, ToolApprovalNone, "never", "workspace-write", "workspaceWrite"},
		{"full-access-allowed", protocol.PermissionModeFullAccess, true, ToolApprovalNone, "never", "danger-full-access", "dangerFullAccess"},
		{"full-access-denied", protocol.PermissionModeFullAccess, false, ToolApprovalAll, "on-request", "workspace-write", "workspaceWrite"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			appr, sb, pol := codexPolicyArgsForMode(tc.perm, tc.allowFull, tc.toolMode)
			if appr != tc.wantAppr || sb != tc.wantSandbox || pol["type"] != tc.wantType {
				t.Fatalf("got (%q, %q, %v), want (%q, %q, type=%q)", appr, sb, pol, tc.wantAppr, tc.wantSandbox, tc.wantType)
			}
		})
	}
}

func TestNativeAgentModeForPermission(t *testing.T) {
	modes := []protocol.ModeOption{
		{ID: "default", Name: "Default"},
		{ID: "plan", Name: "Plan"},
		{ID: "auto", Name: "Auto"},
		{ID: "read-only", Name: "Read-Only"},
	}
	if got := nativeAgentModeForPermission(protocol.PermissionModeReadOnly, true, modes); got != "read-only" {
		t.Fatalf("read-only -> %q, want read-only", got)
	}
	if got := nativeAgentModeForPermission(protocol.PermissionModeDefault, true, modes); got != "default" {
		t.Fatalf("default -> %q, want default", got)
	}
	if got := nativeAgentModeForPermission(protocol.PermissionModeWorkspaceWrite, true, modes); got != "default" {
		t.Fatalf("workspace-write must stay on native default (never auto), got %q", got)
	}
	if got := nativeAgentModeForPermission(protocol.PermissionModeFullAccess, true, modes); got != "auto" {
		t.Fatalf("full-access allowed -> %q, want auto", got)
	}
	if got := nativeAgentModeForPermission(protocol.PermissionModeFullAccess, false, modes); got != "default" {
		t.Fatalf("full-access denied -> %q, want default", got)
	}
	// Without explicit read-only mode advertised, falls back to default.
	noRO := []protocol.ModeOption{{ID: "default", Name: "Default"}, {ID: "plan", Name: "Plan"}, {ID: "auto", Name: "Auto"}}
	if got := nativeAgentModeForPermission(protocol.PermissionModeReadOnly, true, noRO); got != "default" {
		t.Fatalf("read-only fallback -> %q, want default", got)
	}
}

func TestACPDriverFourTierPermissionsPlanToggleAndOpenDowngrade(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX /bin/sh fake CLI script")
	}
	// Spawn a lightweight fake ACP script that advertises default/plan/auto modes,
	// returns initial mode from ACP_INITIAL_MODE, and updates mode on session/set_mode.
	script := filepath.Join(t.TempDir(), "fake-acp-modes.sh")
	scriptBody := `#!/bin/sh
python3 -u -c '
import json, os, sys
mode = os.environ.get("ACP_INITIAL_MODE", "default")
def modes_obj():
    return {
        "currentModeId": mode,
        "availableModes": [
            {"id": "default", "name": "Default"},
            {"id": "plan", "name": "Plan"},
            {"id": "auto", "name": "Auto"}
        ]
    }
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    rid = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif method in ("session/new", "session/resume", "session/load"):
        sid = params.get("sessionId") or "sess-modes-1"
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":sid,"modes":modes_obj()}}), flush=True)
    elif method == "session/set_mode":
        mode = params.get("modeId", mode)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
    elif rid is not None:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
'
`
	if err := os.WriteFile(script, []byte(scriptBody), 0o700); err != nil {
		t.Fatalf("write fake acp script: %v", err)
	}

	strPtr := func(s string) *string { return &s }
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. OpenSession with residual CLI mode="auto" but permMode="workspace-write" must downgrade CLI to "default"!
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  script,
		ACPArgs:        []string{"--noop"},
		ExtraEnv:       []string{"ACP_INITIAL_MODE=auto"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	var decisions []PermissionDecision
	drv.SetCallbacks(DriverCallbacks{
		OnPermissionDecision: func(_ SessionKey, dec PermissionDecision) {
			decisions = append(decisions, dec)
		},
	})

	policy := config.CLIPolicy{DefaultPermission: protocol.PermissionModeWorkspaceWrite, AllowFullAccess: true}
	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-resumed-auto",
		ProjectPath: t.TempDir(),
		CreateNew:   false,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}
	if snap.Config.PermissionMode != protocol.PermissionModeWorkspaceWrite {
		t.Fatalf("expected workspace-write preserved, got %q", snap.Config.PermissionMode)
	}
	if snap.Config.CurrentAgentMode != "default" {
		t.Fatalf("expected residual CLI mode=auto downgraded to default on OpenSession, got %q", snap.Config.CurrentAgentMode)
	}

	// 2. Under workspace-write (not in Plan), handlePermissionRequest auto-approves with reason="workspace_write".
	permParams, _ := json.Marshal(map[string]any{
		"sessionId": snap.SessionID,
		"toolCall":  map[string]any{"toolCallId": "tc-1", "title": "Write file", "kind": "edit"},
		"options":   []map[string]any{{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"}},
	})
	res, err := drv.handlePermissionRequest(ctx, permParams)
	if err != nil {
		t.Fatalf("handlePermissionRequest(workspace-write): %v", err)
	}
	resMap := res.(map[string]any)["outcome"].(map[string]any)
	if resMap["outcome"] != "selected" || resMap["optionId"] != "allow_once" {
		t.Fatalf("expected workspace-write auto-approval, got %+v", res)
	}
	if len(decisions) == 0 || decisions[len(decisions)-1].Reason != "workspace_write" {
		t.Fatalf("expected decision reason=workspace_write, got %+v", decisions)
	}

	// 3. Switch to full-access -> CLI mode syncs to "auto".
	cfgFull, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeFullAccess)}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(full-access): %v", err)
	}
	if cfgFull.PermissionMode != protocol.PermissionModeFullAccess || cfgFull.CurrentAgentMode != "auto" {
		t.Fatalf("expected full-access + auto, got %+v", cfgFull)
	}

	// 4. Enable Plan mode -> CurrentAgentMode="plan", PermissionMode stays full-access.
	cfgPlan, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{AgentMode: strPtr("plan")}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(plan): %v", err)
	}
	if cfgPlan.PermissionMode != protocol.PermissionModeFullAccess || cfgPlan.CurrentAgentMode != "plan" {
		t.Fatalf("expected full-access + plan, got %+v", cfgPlan)
	}

	// 5. While in Plan mode, handlePermissionRequest MUST pause auto-approval (never auto-approve even in full-access!).
	drv.mu.Lock()
	drv.sessions[snap.SessionID].activeTurn = true
	drv.mu.Unlock()
	planPermDone := make(chan any, 1)
	go func() {
		r, _ := drv.handlePermissionRequest(ctx, permParams)
		planPermDone <- r
	}()
	select {
	case got := <-planPermDone:
		t.Fatalf("expected Plan mode to pause auto-approval and wait for human interaction, but resolved immediately: %+v", got)
	case <-time.After(150 * time.Millisecond):
		// Correctly paused awaiting human interaction; resolve it cleanly!
		drv.mu.Lock()
		var pendingID string
		for id := range drv.pending {
			pendingID = id
		}
		drv.mu.Unlock()
		if pendingID == "" {
			t.Fatalf("expected pending interaction registered while in Plan mode")
		}
		if err := drv.RespondInteraction(ctx, snap.SessionID, InteractionResponse{InteractionID: pendingID, Decision: "allow_once"}); err != nil {
			t.Fatalf("RespondInteraction: %v", err)
		}
		<-planPermDone
	}

	// 6. Changing permission_mode while in Plan keeps Plan active; exiting Plan via agent_mode="" restores permission-aligned mode!
	cfgPlanWS, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeWorkspaceWrite)}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(workspace-write in plan): %v", err)
	}
	if cfgPlanWS.CurrentAgentMode != "plan" || cfgPlanWS.PermissionMode != protocol.PermissionModeWorkspaceWrite {
		t.Fatalf("expected Plan preserved during permission change, got %+v", cfgPlanWS)
	}
	// Exit Plan -> workspace-write restores "default" (never "auto").
	cfgExitWS, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{AgentMode: strPtr("")}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(exit plan under workspace-write): %v", err)
	}
	if cfgExitWS.CurrentAgentMode != "default" {
		t.Fatalf("expected exit Plan under workspace-write -> default, got %q", cfgExitWS.CurrentAgentMode)
	}

	// Re-enter full-access + Plan, then exit Plan via agent_mode="" -> restores "auto"!
	_, _ = drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeFullAccess)}, policy)
	_, _ = drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{AgentMode: strPtr("plan")}, policy)
	cfgExitFull, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{AgentMode: strPtr("")}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(exit plan under full-access): %v", err)
	}
	if cfgExitFull.CurrentAgentMode != "auto" {
		t.Fatalf("expected exit Plan under full-access -> auto, got %q", cfgExitFull.CurrentAgentMode)
	}

	// Downgrading full-access -> read-only while NOT in Plan exits "auto" -> "default".
	cfgRO, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeReadOnly)}, policy)
	if err != nil {
		t.Fatalf("UpdateConfig(read-only): %v", err)
	}
	if cfgRO.PermissionMode != protocol.PermissionModeReadOnly || cfgRO.CurrentAgentMode != "default" {
		t.Fatalf("expected read-only downgrade -> default, got %+v", cfgRO)
	}
}

func writeFakeACPModesScript(t *testing.T, includeReadOnly bool) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "fake-acp-modes-ext.sh")
	extraMode := ""
	if includeReadOnly {
		extraMode = `, {"id": "read-only", "name": "Read-Only"}`
	}
	scriptBody := `#!/bin/sh
python3 -u -c '
import json, os, sys
mode = os.environ.get("ACP_INITIAL_MODE", "default")
fail_set_mode = os.environ.get("ACP_FAIL_SET_MODE", "") == "1"
def modes_obj():
    return {
        "currentModeId": mode,
        "availableModes": [
            {"id": "default", "name": "Default"},
            {"id": "plan", "name": "Plan"},
            {"id": "auto", "name": "Auto"}` + extraMode + `
        ]
    }
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    rid = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif method in ("session/new", "session/resume", "session/load"):
        sid = params.get("sessionId") or "sess-modes-ext"
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":sid,"modes":modes_obj()}}), flush=True)
    elif method == "session/set_mode":
        if fail_set_mode:
            print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32000,"message":"set_mode rejected"}}), flush=True)
        else:
            mode = params.get("modeId", mode)
            print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
    elif rid is not None:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
'
`
	if err := os.WriteFile(script, []byte(scriptBody), 0o700); err != nil {
		t.Fatalf("write fake acp script: %v", err)
	}
	return script
}

func assertACPPermissionPausesForHuman(t *testing.T, ctx context.Context, drv *ACPDriver, sessionID string, permParams []byte) {
	t.Helper()
	drv.mu.Lock()
	drv.sessions[sessionID].activeTurn = true
	drv.mu.Unlock()
	done := make(chan any, 1)
	go func() {
		r, _ := drv.handlePermissionRequest(ctx, permParams)
		done <- r
	}()
	select {
	case got := <-done:
		t.Fatalf("expected manual approval pause, but auto-approved immediately: %+v", got)
	case <-time.After(150 * time.Millisecond):
		drv.mu.Lock()
		var pendingID string
		for id := range drv.pending {
			pendingID = id
		}
		drv.mu.Unlock()
		if pendingID == "" {
			t.Fatalf("expected pending interaction registered while waiting for manual approval")
		}
		if err := drv.RespondInteraction(ctx, sessionID, InteractionResponse{InteractionID: pendingID, Decision: "allow_once"}); err != nil {
			t.Fatalf("RespondInteraction: %v", err)
		}
		<-done
	}
}

func TestACPDriverDowngradeClearsStickyAutoApprove(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX /bin/sh fake CLI script")
	}
	script := writeFakeACPModesScript(t, true)
	strPtr := func(s string) *string { return &s }
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  script,
		ACPArgs:        []string{"--noop"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	policy := config.CLIPolicy{DefaultPermission: protocol.PermissionModeDefault, AllowFullAccess: true}
	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		ProjectPath: t.TempDir(),
		CreateNew:   true,
		Policy:      policy,
		Patch: ConfigPatch{
			PermissionMode:   strPtr(protocol.PermissionModeWorkspaceWrite),
			AutoApproveTools: true,
			ToolApprovalMode: ToolApprovalAll,
		},
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	permParams, _ := json.Marshal(map[string]any{
		"sessionId": snap.SessionID,
		"toolCall":  map[string]any{"toolCallId": "tc-downgrade", "title": "Write file", "kind": "edit"},
		"options":   []map[string]any{{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"}},
	})

	// 1. Live downgrade workspace-write (+ sticky AutoApproveTools/ToolApprovalAll) -> default MUST revoke auto-approval.
	if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeDefault)}, policy); err != nil {
		t.Fatalf("UpdateConfig(default): %v", err)
	}
	drv.mu.Lock()
	meta := drv.sessions[snap.SessionID]
	if meta.autoApproveTools || meta.toolApprovalMode != ToolApprovalNone {
		drv.mu.Unlock()
		t.Fatalf("expected sticky flags cleared on downgrade to default, got auto=%v mode=%q", meta.autoApproveTools, meta.toolApprovalMode)
	}
	drv.mu.Unlock()
	assertACPPermissionPausesForHuman(t, ctx, drv, snap.SessionID, permParams)

	// 2. Re-enable full-access + sticky flags, then workspace-write -> read-only -> default MUST keep auto-approval revoked.
	if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{
		PermissionMode:   strPtr(protocol.PermissionModeFullAccess),
		AutoApproveTools: true,
		ToolApprovalMode: ToolApprovalAll,
	}, policy); err != nil {
		t.Fatalf("UpdateConfig(full-access): %v", err)
	}
	if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeReadOnly)}, policy); err != nil {
		t.Fatalf("UpdateConfig(read-only): %v", err)
	}
	if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeDefault)}, policy); err != nil {
		t.Fatalf("UpdateConfig(default after read-only): %v", err)
	}
	assertACPPermissionPausesForHuman(t, ctx, drv, snap.SessionID, permParams)

	// 3. Explicit internal AutoApproveTools=true on default patch still works for internal callers.
	if _, err := drv.UpdateConfig(ctx, snap.SessionID, ConfigPatch{
		PermissionMode:   strPtr(protocol.PermissionModeDefault),
		AutoApproveTools: true,
		ToolApprovalMode: ToolApprovalAll,
	}, policy); err != nil {
		t.Fatalf("UpdateConfig(default with explicit auto-approve): %v", err)
	}
	res, err := drv.handlePermissionRequest(ctx, permParams)
	if err != nil {
		t.Fatalf("handlePermissionRequest(explicit auto-approve): %v", err)
	}
	if outcome := res.(map[string]any)["outcome"].(map[string]any)["outcome"]; outcome != "selected" {
		t.Fatalf("expected explicit internal AutoApproveTools to auto-approve, got %+v", res)
	}
}

func TestACPDriverOpenSessionFailClosedAndAllowFullAccessGuard(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX /bin/sh fake CLI script")
	}
	strPtr := func(s string) *string { return &s }
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. Residual CLI "auto" mode + failing session/set_mode MUST fail closed and leave no session registered.
	failScript := writeFakeACPModesScript(t, true)
	drvFail := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  failScript,
		ACPArgs:        []string{"--noop"},
		ExtraEnv:       []string{"ACP_INITIAL_MODE=auto", "ACP_FAIL_SET_MODE=1"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer func() { _ = drvFail.Shutdown(context.Background()) }()

	if _, err := drvFail.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-residual-fail",
		ProjectPath: t.TempDir(),
		CreateNew:   false,
		Policy:      config.CLIPolicy{DefaultPermission: protocol.PermissionModeDefault, AllowFullAccess: true},
	}); err == nil {
		t.Fatalf("expected OpenSession to fail closed when downgrading residual auto mode fails")
	}
	drvFail.mu.Lock()
	remaining := len(drvFail.sessions)
	drvFail.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected failed OpenSession to clean up d.sessions, found %d entries", remaining)
	}

	// 2. UpdateConfig with AllowFullAccess=false downgrades both explicit and residual privileged agent_mode.
	okScript := writeFakeACPModesScript(t, true)
	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  okScript,
		ACPArgs:        []string{"--noop"},
		ExtraEnv:       []string{"ACP_INITIAL_MODE=default"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	allowPolicy := config.CLIPolicy{DefaultPermission: protocol.PermissionModeFullAccess, AllowFullAccess: true}
	denyPolicy := config.CLIPolicy{DefaultPermission: protocol.PermissionModeDefault, AllowFullAccess: false}

	// Cold start with empty patch under DefaultPermission=full-access + AllowFullAccess=true proactively syncs CLI to "auto".
	snapFull, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-cold-full",
		ProjectPath: t.TempDir(),
		CreateNew:   true,
		Policy:      allowPolicy,
	})
	if err != nil {
		t.Fatalf("OpenSession(cold full-access): %v", err)
	}
	if snapFull.Config.PermissionMode != protocol.PermissionModeFullAccess || snapFull.Config.CurrentAgentMode != "auto" {
		t.Fatalf("expected cold full-access to sync native mode=auto, got %+v", snapFull.Config)
	}

	// Residual "auto" with AllowFullAccess=false and empty patch -> downgraded to "default".
	cfgDowngraded, err := drv.UpdateConfig(ctx, snapFull.SessionID, ConfigPatch{}, denyPolicy)
	if err != nil {
		t.Fatalf("UpdateConfig(residual auto under denyPolicy): %v", err)
	}
	if cfgDowngraded.CurrentAgentMode != "default" {
		t.Fatalf("expected residual auto downgraded to default under AllowFullAccess=false, got %q", cfgDowngraded.CurrentAgentMode)
	}

	// Explicit AgentMode="auto" under AllowFullAccess=false -> downgraded to "default".
	cfgBlocked, err := drv.UpdateConfig(ctx, snapFull.SessionID, ConfigPatch{AgentMode: strPtr("auto")}, denyPolicy)
	if err != nil {
		t.Fatalf("UpdateConfig(explicit auto under denyPolicy): %v", err)
	}
	if cfgBlocked.CurrentAgentMode != "default" {
		t.Fatalf("expected explicit auto blocked/downgraded to default under AllowFullAccess=false, got %q", cfgBlocked.CurrentAgentMode)
	}

	// 3. Cold start with empty patch under DefaultPermission=read-only proactively syncs CLI to "read-only".
	drvRO := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  okScript,
		ACPArgs:        []string{"--noop"},
		ExtraEnv:       []string{"ACP_INITIAL_MODE=default"},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer func() { _ = drvRO.Shutdown(context.Background()) }()

	snapRO, err := drvRO.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "agy",
		SessionID:   "sess-cold-ro",
		ProjectPath: t.TempDir(),
		CreateNew:   true,
		Policy:      config.CLIPolicy{DefaultPermission: protocol.PermissionModeReadOnly, AllowFullAccess: false},
	})
	if err != nil {
		t.Fatalf("OpenSession(cold read-only): %v", err)
	}
	if snapRO.Config.PermissionMode != protocol.PermissionModeReadOnly || snapRO.Config.CurrentAgentMode != "read-only" {
		t.Fatalf("expected cold read-only to sync native mode=read-only, got %+v", snapRO.Config)
	}
}

func TestCodexDriverDowngradeClearsStickyAutoApprove(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX /bin/sh fake CLI script")
	}
	tmpDir := t.TempDir()
	rpcLog := filepath.Join(tmpDir, "codex-rpc.jsonl")
	script := filepath.Join(tmpDir, "fake-codex-perm.sh")
	scriptBody := `#!/bin/sh
python3 -u -c '
import json, os, sys
log_path = os.environ["CODEX_RPC_LOG"]
def record(method, params):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps({"method": method, "params": params}) + "\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    rid = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}
    if method == "initialize":
        print(json.dumps({"id": rid, "result": {"userAgent": "codex-perm-test/1.0"}}), flush=True)
    elif method == "model/list":
        print(json.dumps({"id": rid, "result": {"data": [{"id": "gpt-5.4", "model": "gpt-5.4", "displayName": "GPT-5.4", "isDefault": True, "defaultReasoningEffort": "medium", "supportedReasoningEfforts": [{"reasoningEffort": "medium"}]}]}}), flush=True)
    elif method == "skills/list":
        print(json.dumps({"id": rid, "result": {"data": []}}), flush=True)
    elif method in ("thread/start", "thread/resume"):
        record(method, params)
        tid = params.get("threadId") or "codex-perm-thread"
        print(json.dumps({"id": rid, "result": {"thread": {"id": tid}, "model": "gpt-5.4", "reasoningEffort": "medium"}}), flush=True)
    elif method == "thread/settings/update":
        record(method, params)
        print(json.dumps({"id": rid, "result": {}}), flush=True)
    elif method == "turn/start":
        record(method, params)
        tid = params.get("threadId", "codex-perm-thread")
        print(json.dumps({"id": rid, "result": {"turn": {"id": "turn-1"}}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": "turn-1", "status": "completed"}}}), flush=True)
    elif rid is not None:
        print(json.dumps({"id": rid, "result": {}}), flush=True)
'
`
	if err := os.WriteFile(script, []byte(scriptBody), 0o700); err != nil {
		t.Fatalf("write fake codex script: %v", err)
	}

	readRecorded := func() []struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	} {
		data, err := os.ReadFile(rpcLog)
		if err != nil {
			t.Fatalf("read rpcLog: %v", err)
		}
		var out []struct {
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		for _, line := range splitNonEmptyLines(string(data)) {
			var item struct {
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			if err := json.Unmarshal([]byte(line), &item); err != nil {
				t.Fatalf("unmarshal rpc log line %q: %v", line, err)
			}
			out = append(out, item)
		}
		return out
	}

	strPtr := func(s string) *string { return &s }
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	drv := NewCodexDriver(CodexDriverOptions{
		DefaultBinary:  script,
		ExtraEnv:       []string{"CODEX_RPC_LOG=" + rpcLog},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	policy := config.CLIPolicy{DefaultPermission: protocol.PermissionModeDefault, AllowFullAccess: true}

	// 1. OpenSession with read-only + sticky flags must clear stored flags and use approvalPolicy="on-request".
	roSnap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "codex",
		ProjectPath: tmpDir,
		CreateNew:   true,
		Policy:      policy,
		Patch: ConfigPatch{
			PermissionMode:   strPtr(protocol.PermissionModeReadOnly),
			AutoApproveTools: true,
			ToolApprovalMode: ToolApprovalAll,
		},
	})
	if err != nil {
		t.Fatalf("OpenSession(read-only): %v", err)
	}
	drv.mu.Lock()
	roMeta := drv.threads[roSnap.SessionID]
	if roMeta.autoApproveTools || roMeta.toolApprovalMode != ToolApprovalNone {
		drv.mu.Unlock()
		t.Fatalf("expected read-only OpenSession to clear sticky flags, got auto=%v mode=%q", roMeta.autoApproveTools, roMeta.toolApprovalMode)
	}
	drv.mu.Unlock()

	// 2. OpenSession with workspace-write + sticky flags, then downgrade to default -> approvalPolicy must revert to "on-request"!
	wsSnap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:   "codex",
		SessionID:   "codex-ws-thread",
		ProjectPath: tmpDir,
		CreateNew:   false,
		Policy:      policy,
		Patch: ConfigPatch{
			PermissionMode:   strPtr(protocol.PermissionModeWorkspaceWrite),
			AutoApproveTools: true,
			ToolApprovalMode: ToolApprovalAll,
		},
	})
	if err != nil {
		t.Fatalf("OpenSession(workspace-write): %v", err)
	}
	if _, err := drv.UpdateConfig(ctx, wsSnap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeDefault)}, policy); err != nil {
		t.Fatalf("UpdateConfig(default): %v", err)
	}
	drv.mu.Lock()
	wsMeta := drv.threads[wsSnap.SessionID]
	if wsMeta.autoApproveTools || wsMeta.toolApprovalMode != ToolApprovalNone {
		drv.mu.Unlock()
		t.Fatalf("expected Codex downgrade to default to clear sticky flags, got auto=%v mode=%q", wsMeta.autoApproveTools, wsMeta.toolApprovalMode)
	}
	drv.mu.Unlock()

	// SendPrompt after downgrade must send approvalPolicy="on-request".
	if err := drv.SendPrompt(ctx, wsSnap.SessionID, PromptInput{Text: "check"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt(after downgrade): %v", err)
	}

	// Also verify workspace-write -> read-only -> default stays on-request.
	if _, err := drv.UpdateConfig(ctx, wsSnap.SessionID, ConfigPatch{
		PermissionMode:   strPtr(protocol.PermissionModeWorkspaceWrite),
		AutoApproveTools: true,
		ToolApprovalMode: ToolApprovalAll,
	}, policy); err != nil {
		t.Fatalf("UpdateConfig(workspace-write): %v", err)
	}
	if _, err := drv.UpdateConfig(ctx, wsSnap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeReadOnly)}, policy); err != nil {
		t.Fatalf("UpdateConfig(read-only): %v", err)
	}
	if _, err := drv.UpdateConfig(ctx, wsSnap.SessionID, ConfigPatch{PermissionMode: strPtr(protocol.PermissionModeDefault)}, policy); err != nil {
		t.Fatalf("UpdateConfig(default after read-only): %v", err)
	}

	recs := readRecorded()
	// Verify:
	// [0] thread/start (read-only): approvalPolicy="on-request", sandbox="read-only"
	// [1] thread/resume (workspace-write): approvalPolicy="never", sandbox="workspace-write"
	// [2] thread/settings/update (default): approvalPolicy="on-request"
	// [3] turn/start (default): approvalPolicy="on-request"
	// [4] thread/settings/update (workspace-write): approvalPolicy="never"
	// [5] thread/settings/update (read-only): approvalPolicy="on-request"
	// [6] thread/settings/update (default): approvalPolicy="on-request"
	if len(recs) < 7 {
		t.Fatalf("expected at least 7 recorded Codex RPCs, got %d: %+v", len(recs), recs)
	}
	if recs[0].Method != "thread/start" || recs[0].Params["approvalPolicy"] != "on-request" || recs[0].Params["sandbox"] != "read-only" {
		t.Fatalf("unexpected RPC[0]: %+v", recs[0])
	}
	if recs[1].Method != "thread/resume" || recs[1].Params["approvalPolicy"] != "never" || recs[1].Params["sandbox"] != "workspace-write" {
		t.Fatalf("unexpected RPC[1]: %+v", recs[1])
	}
	if recs[2].Method != "thread/settings/update" || recs[2].Params["approvalPolicy"] != "on-request" {
		t.Fatalf("expected downgrade UpdateConfig approvalPolicy=on-request, got %+v", recs[2])
	}
	if recs[3].Method != "turn/start" || recs[3].Params["approvalPolicy"] != "on-request" {
		t.Fatalf("expected turn/start after downgrade approvalPolicy=on-request, got %+v", recs[3])
	}
	if recs[5].Method != "thread/settings/update" || recs[5].Params["approvalPolicy"] != "on-request" {
		t.Fatalf("expected read-only UpdateConfig approvalPolicy=on-request, got %+v", recs[5])
	}
	if recs[6].Method != "thread/settings/update" || recs[6].Params["approvalPolicy"] != "on-request" {
		t.Fatalf("expected default-after-read-only UpdateConfig approvalPolicy=on-request, got %+v", recs[6])
	}
}

func splitNonEmptyLines(s string) []string {
	var out []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			if i > start {
				out = append(out, s[start:i])
			}
			start = i + 1
		}
	}
	if start < len(s) {
		out = append(out, s[start:])
	}
	return out
}

func TestToolApprovalDenyPrecedenceAndJSONIsolation(t *testing.T) {
	// Wire JSON must never deserialize ToolApprovalMode (deny or all) or AutoApproveTools.
	var patch ConfigPatch
	if err := json.Unmarshal([]byte(`{"permission_mode":"read-only","tool_approval_mode":"deny","ToolApprovalMode":"deny","auto_approve_tools":true}`), &patch); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if patch.ToolApprovalMode != "" || patch.AutoApproveTools || patch.EffectiveToolApprovalMode() != ToolApprovalNone {
		t.Fatalf("wire JSON must not populate internal approval fields: %+v", patch)
	}

	// ToolApprovalDeny takes strict precedence over AutoApproveTools in both EffectiveToolApprovalMode and mergePatches.
	denyPatch := ConfigPatch{AutoApproveTools: true, ToolApprovalMode: ToolApprovalDeny}
	if got := denyPatch.EffectiveToolApprovalMode(); got != ToolApprovalDeny {
		t.Fatalf("EffectiveToolApprovalMode = %q, want %q", got, ToolApprovalDeny)
	}
	merged := mergePatches(
		ConfigPatch{AutoApproveTools: true, ToolApprovalMode: ToolApprovalAll},
		ConfigPatch{ToolApprovalMode: ToolApprovalDeny},
	)
	if merged.ToolApprovalMode != ToolApprovalDeny || merged.AutoApproveTools {
		t.Fatalf("mergePatches must enforce ToolApprovalDeny and clear AutoApproveTools: %+v", merged)
	}

	// codexPolicyArgsForMode must fail-closed to on-request + read-only when ToolApprovalDeny is active.
	for _, perm := range []string{
		protocol.PermissionModeReadOnly,
		protocol.PermissionModeDefault,
		protocol.PermissionModeWorkspaceWrite,
		protocol.PermissionModeFullAccess,
	} {
		appr, sb, pol := codexPolicyArgsForMode(perm, true, ToolApprovalDeny)
		if appr != "on-request" || sb != "read-only" || pol["type"] != "readOnly" {
			t.Fatalf("codexPolicyArgsForMode(%q, true, deny) = (%q, %q, %v), want (on-request, read-only, readOnly)", perm, appr, sb, pol)
		}
	}
}

func TestACPDriverToolApprovalDenyHeadless(t *testing.T) {
	drv := NewACPDriver(ACPDriverOptions{AgentType: "agy"})
	var (
		mu             sync.Mutex
		requestedItems []protocol.PendingInteraction
		decisions      []PermissionDecision
	)
	drv.SetCallbacks(DriverCallbacks{
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			mu.Lock()
			requestedItems = append(requestedItems, item)
			mu.Unlock()
		},
		OnPermissionDecision: func(_ SessionKey, dec PermissionDecision) {
			mu.Lock()
			decisions = append(decisions, dec)
			mu.Unlock()
		},
	})

	drv.mu.Lock()
	drv.sessions["s-draft"] = &acpSessionMeta{
		sessionID:        "s-draft",
		permissionMode:   protocol.PermissionModeReadOnly,
		allowFull:        true,
		autoApproveTools: false,
		toolApprovalMode: ToolApprovalDeny,
		activeTurn:       true,
	}
	drv.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	// 1. Tool approval with reject_once -> immediately auto-denied with reject_once (not reject_always, not allow_once).
	res, err := drv.handlePermissionRequest(withServerRequestID(ctx, json.RawMessage(`"req-1"`)), json.RawMessage(`{
		"sessionId": "s-draft",
		"toolCall": {"toolCallId": "tc-1", "title": "List directory", "kind": "execute"},
		"options": [
			{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
			{"optionId": "reject_always", "name": "Always reject", "kind": "reject_always"},
			{"optionId": "reject_once", "name": "Reject once", "kind": "reject_once"}
		]
	}`))
	if err != nil {
		t.Fatalf("handlePermissionRequest(reject_once): %v", err)
	}
	outcome, _ := res.(map[string]any)["outcome"].(map[string]any)
	if outcome["outcome"] != "selected" || outcome["optionId"] != "reject_once" {
		t.Fatalf("expected outcome=selected optionId=reject_once, got %+v", res)
	}

	// 2. Tool approval with NO reject option -> immediately cancelled with headless_no_reject_option.
	res, err = drv.handlePermissionRequest(withServerRequestID(ctx, json.RawMessage(`"req-2"`)), json.RawMessage(`{
		"sessionId": "s-draft",
		"toolCall": {"toolCallId": "tc-2", "title": "Run shell", "kind": "execute"},
		"options": [
			{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
			{"optionId": "allow_always", "name": "Allow always", "kind": "allow_always"}
		]
	}`))
	if err != nil {
		t.Fatalf("handlePermissionRequest(no_reject): %v", err)
	}
	outcome, _ = res.(map[string]any)["outcome"].(map[string]any)
	if outcome["outcome"] != "cancelled" {
		t.Fatalf("expected outcome=cancelled when no reject option, got %+v", res)
	}

	// 3. Interactive question via session/request_permission -> immediately cancelled with headless_interactive_question.
	res, err = drv.handlePermissionRequest(withServerRequestID(ctx, json.RawMessage(`"req-3"`)), json.RawMessage(`{
		"sessionId": "s-draft",
		"toolCall": {"toolCallId": "tc-3", "title": "ask_question", "kind": "ask_question", "rawInput": {"question": "Which stack?"}},
		"options": [
			{"optionId": "opt_a", "name": "Go", "kind": "allow_once"},
			{"optionId": "reject_once", "name": "Cancel", "kind": "reject_once"}
		]
	}`))
	if err != nil {
		t.Fatalf("handlePermissionRequest(question): %v", err)
	}
	outcome, _ = res.(map[string]any)["outcome"].(map[string]any)
	if outcome["outcome"] != "cancelled" {
		t.Fatalf("expected outcome=cancelled for headless question, got %+v", res)
	}

	// 4. ACP elicitation/create -> immediately returns action=cancel without blocking.
	elicitRes, err := drv.handleElicitationRequest(withServerRequestID(ctx, json.RawMessage(`"req-4"`)), json.RawMessage(`{
		"sessionId": "s-draft",
		"message": "Provide project details"
	}`))
	if err != nil {
		t.Fatalf("handleElicitationRequest: %v", err)
	}
	if elicitRes.(map[string]any)["action"] != "cancel" {
		t.Fatalf("expected elicitation action=cancel, got %+v", elicitRes)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(requestedItems) != 0 {
		t.Fatalf("headless ToolApprovalDeny must NEVER emit OnInteractionRequested to Owner, got %+v", requestedItems)
	}
	if len(decisions) != 4 {
		t.Fatalf("expected 4 permission decisions, got %d: %+v", len(decisions), decisions)
	}
	if decisions[0].Verdict != "auto_denied" || decisions[0].OptionID != "reject_once" || decisions[0].Reason != "headless_non_interactive" {
		t.Fatalf("unexpected decision[0]: %+v", decisions[0])
	}
	if decisions[1].Verdict != "cancelled" || decisions[1].Reason != "headless_no_reject_option" {
		t.Fatalf("unexpected decision[1]: %+v", decisions[1])
	}
	if decisions[2].Verdict != "cancelled" || decisions[2].Reason != "headless_interactive_question" {
		t.Fatalf("unexpected decision[2]: %+v", decisions[2])
	}
	if decisions[3].Verdict != "cancelled" || decisions[3].Reason != "headless_interactive_question" {
		t.Fatalf("unexpected decision[3]: %+v", decisions[3])
	}
}

func TestCodexDriverToolApprovalDenyHeadless(t *testing.T) {
	drv := NewCodexDriver(CodexDriverOptions{})
	var (
		mu             sync.Mutex
		requestedItems []protocol.PendingInteraction
		decisions      []PermissionDecision
	)
	drv.SetCallbacks(DriverCallbacks{
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			mu.Lock()
			requestedItems = append(requestedItems, item)
			mu.Unlock()
		},
		OnPermissionDecision: func(_ SessionKey, dec PermissionDecision) {
			mu.Lock()
			decisions = append(decisions, dec)
			mu.Unlock()
		},
	})

	drv.mu.Lock()
	drv.threads["thr-draft"] = &codexThreadMeta{
		threadID:         "thr-draft",
		permissionMode:   protocol.PermissionModeReadOnly,
		allowFull:        true,
		autoApproveTools: false,
		toolApprovalMode: ToolApprovalDeny,
		turnActive:       true,
	}
	drv.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	// 1. Command approval -> immediate decline.
	cmdRes, err := drv.handleCommandApproval(ctx, json.RawMessage(`{"threadId":"thr-draft","command":["ls","-la"],"cwd":"/tmp"}`))
	if err != nil {
		t.Fatalf("handleCommandApproval: %v", err)
	}
	if cmdRes.(map[string]any)["decision"] != "decline" {
		t.Fatalf("expected decision=decline, got %+v", cmdRes)
	}

	// 2. File change approval -> immediate decline.
	fileRes, err := drv.handleFileChangeApproval(ctx, json.RawMessage(`{"threadId":"thr-draft","files":["/tmp/a.txt"]}`))
	if err != nil {
		t.Fatalf("handleFileChangeApproval: %v", err)
	}
	if fileRes.(map[string]any)["decision"] != "decline" {
		t.Fatalf("expected decision=decline, got %+v", fileRes)
	}

	// 3. Additional permissions approval -> immediate empty permissions.
	permRes, err := drv.handlePermissionsApproval(ctx, json.RawMessage(`{"threadId":"thr-draft","reason":"network","permissions":{"network":true}}`))
	if err != nil {
		t.Fatalf("handlePermissionsApproval: %v", err)
	}
	granted, _ := permRes.(map[string]any)["permissions"].(map[string]any)
	if len(granted) != 0 {
		t.Fatalf("expected empty granted permissions, got %+v", permRes)
	}

	// 4. Interactive user input -> immediate empty answers without blocking.
	qRes, err := drv.handleRequestUserInput(ctx, json.RawMessage(`{"threadId":"thr-draft","questions":[{"id":"q1","header":"Stack","question":"Go or Rust?"}]}`))
	if err != nil {
		t.Fatalf("handleRequestUserInput: %v", err)
	}
	answers, _ := qRes.(map[string]any)["answers"].(map[string]any)
	if len(answers) != 0 {
		t.Fatalf("expected empty answers for headless question, got %+v", qRes)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(requestedItems) != 0 {
		t.Fatalf("headless ToolApprovalDeny must NEVER emit OnInteractionRequested to Owner, got %+v", requestedItems)
	}
	if len(decisions) != 4 {
		t.Fatalf("expected 4 permission decisions, got %d: %+v", len(decisions), decisions)
	}
	for i := 0; i < 3; i++ {
		if decisions[i].Verdict != "auto_denied" || decisions[i].OptionID != "decline" || decisions[i].Reason != "headless_non_interactive" {
			t.Fatalf("unexpected decision[%d]: %+v", i, decisions[i])
		}
	}
	if decisions[3].Verdict != "cancelled" || decisions[3].Reason != "headless_interactive_question" {
		t.Fatalf("unexpected decision[3]: %+v", decisions[3])
	}
}
