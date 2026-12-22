package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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
