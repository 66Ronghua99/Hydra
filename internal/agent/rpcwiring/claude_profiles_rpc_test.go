package rpcwiring

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/secrets"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestClaudeProfilesRPCSecurityAuditRedactionAndIdleRecycle(t *testing.T) {
	ctx := context.Background()
	tc, ownerPriv, _, _, _, auditPath, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{
		Mode: updater.NetworkModeDirect,
	}, nil)
	_, wrongPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	ps := secrets.NewClaudeProfilesStore(t.TempDir())
	var recycledMu sync.Mutex
	var recycled []string
	tc.SetClaudeProfilesStore(ps, func(_ context.Context, cli string) (bool, int) {
		recycledMu.Lock()
		recycled = append(recycled, cli)
		recycledMu.Unlock()
		return true, 0
	})

	// 1. Read RPC list_claude_profiles succeeds without signature and returns official + 6 presets.
	rawList, listErr := tc.dispatch(ctx, protocol.ActionListClaudeProfiles, json.RawMessage(`{}`))
	if listErr != nil {
		t.Fatalf("list_claude_profiles failed: %+v", listErr)
	}
	listResp, ok := rawList.(*protocol.ListClaudeProfilesResponse)
	if !ok || listResp.ActiveProfileID != secrets.OfficialClaudeProfileID || len(listResp.Profiles) != 1 || len(listResp.Presets) != 6 {
		t.Fatalf("unexpected list response: %+v", rawList)
	}

	// 2. Unsigned & wrong-signature write RPCs rejected.
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionUpsertClaudeProfile, json.RawMessage(`{"name":"X","base_url":"https://api.minimaxi.com/anthropic","auth_token":"sk-unsigned-123456"}`)); rpcErr == nil {
		t.Fatalf("expected unsigned upsert_claude_profile rejected")
	}
	wrongEnv := signUpdateEnvelope(t, wrongPriv, tc.cfg.MachineID, protocol.ActionUpsertClaudeProfile, "cp-wrong-1", protocol.UpsertClaudeProfilePayload{
		Name:      "MiniMax",
		BaseURL:   "https://api.minimaxi.com/anthropic",
		AuthToken: "sk-wrong-secret-9999",
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionUpsertClaudeProfile, wrongEnv); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected ERR_INVALID_SIGNATURE, got %+v", rpcErr)
	}

	// 3. Signed upsert_claude_profile succeeds, activates, recycles claude, never echoes plaintext.
	secretToken := "sk-mm-super-secret-8842"
	upsertEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionUpsertClaudeProfile, "cp-upsert-1", protocol.UpsertClaudeProfilePayload{
		ID:                         "minimax",
		Name:                       "MiniMax",
		PresetID:                   "minimax",
		BaseURL:                    "https://api.minimaxi.com/anthropic",
		AuthMode:                   secrets.ClaudeAuthModeToken,
		AuthToken:                  secretToken,
		DisableNonessentialTraffic: true,
		Activate:                   true,
	})
	rawUpsert, upsertErr := tc.dispatch(ctx, protocol.ActionUpsertClaudeProfile, upsertEnv)
	if upsertErr != nil {
		t.Fatalf("upsert_claude_profile failed: %+v", upsertErr)
	}
	upsertJSON, _ := json.Marshal(rawUpsert)
	if strings.Contains(string(upsertJSON), secretToken) {
		t.Fatalf("upsert_claude_profile leaked plaintext token: %s", string(upsertJSON))
	}
	upsertResp := rawUpsert.(*protocol.UpsertClaudeProfileResponse)
	if !upsertResp.OK || upsertResp.ActiveProfileID != "minimax" || upsertResp.Profile.TokenMasked != "••••8842" {
		t.Fatalf("unexpected upsert response: %+v", upsertResp)
	}

	// Replay rejected.
	if _, replayErr := tc.dispatch(ctx, protocol.ActionUpsertClaudeProfile, upsertEnv); replayErr == nil || replayErr.Code != protocol.ErrReplayNonce {
		t.Fatalf("expected ERR_REPLAY_NONCE on replay, got %+v", replayErr)
	}

	// SSRF base_url rejected without leaking auth_token in error message.
	ssrfToken := "sk-ssrf-secret-7777"
	ssrfEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionUpsertClaudeProfile, "cp-ssrf-1", protocol.UpsertClaudeProfilePayload{
		Name:      "SSRF",
		BaseURL:   "https://169.254.169.254/latest",
		AuthToken: ssrfToken,
	})
	if _, ssrfErr := tc.dispatch(ctx, protocol.ActionUpsertClaudeProfile, ssrfEnv); ssrfErr == nil || ssrfErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for SSRF base_url, got %+v", ssrfErr)
	} else if strings.Contains(ssrfErr.Message, ssrfToken) {
		t.Fatalf("error message leaked secret token: %s", ssrfErr.Message)
	}

	// 4. ModeReadOnly blocks upsert / activate / delete while allowing list.
	if err := tc.guard.SetMode(config.ModeReadOnly); err != nil {
		t.Fatal(err)
	}
	for _, tcCase := range []struct {
		action  string
		nonce   string
		payload any
	}{
		{protocol.ActionUpsertClaudeProfile, "ro-cp-1", protocol.UpsertClaudeProfilePayload{Name: "RO", BaseURL: "https://api.anthropic.com", AuthToken: "sk-ro-secret-1234"}},
		{protocol.ActionActivateClaudeProfile, "ro-cp-2", protocol.ActivateClaudeProfilePayload{ID: "official"}},
		{protocol.ActionDeleteClaudeProfile, "ro-cp-3", protocol.DeleteClaudeProfilePayload{ID: "minimax"}},
	} {
		env := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, tcCase.action, tcCase.nonce, tcCase.payload)
		if _, err := tc.dispatch(ctx, tcCase.action, env); err == nil || err.Code != protocol.ErrMachineReadOnly {
			t.Fatalf("expected ERR_MACHINE_READONLY for %s, got %+v", tcCase.action, err)
		}
	}
	if _, listROErr := tc.dispatch(ctx, protocol.ActionListClaudeProfiles, json.RawMessage(`{}`)); listROErr != nil {
		t.Fatalf("list_claude_profiles must remain allowed in readonly mode: %+v", listROErr)
	}

	// 5. Switch back to control mode: activate official, then delete minimax.
	if err := tc.guard.SetMode(config.ModeControl); err != nil {
		t.Fatal(err)
	}
	actEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionActivateClaudeProfile, "cp-act-1", protocol.ActivateClaudeProfilePayload{ID: "official"})
	rawAct, actErr := tc.dispatch(ctx, protocol.ActionActivateClaudeProfile, actEnv)
	if actErr != nil {
		t.Fatalf("activate_claude_profile failed: %+v", actErr)
	}
	if rawAct.(*protocol.ActivateClaudeProfileResponse).ActiveProfileID != "official" {
		t.Fatalf("expected active profile official")
	}

	delEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionDeleteClaudeProfile, "cp-del-1", protocol.DeleteClaudeProfilePayload{ID: "minimax"})
	rawDel, delErr := tc.dispatch(ctx, protocol.ActionDeleteClaudeProfile, delEnv)
	if delErr != nil {
		t.Fatalf("delete_claude_profile failed: %+v", delErr)
	}
	if len(rawDel.(*protocol.DeleteClaudeProfileResponse).Profiles) != 1 {
		t.Fatalf("expected only official profile remaining")
	}

	recycledMu.Lock()
	gotRecycled := append([]string(nil), recycled...)
	recycledMu.Unlock()
	if !reflect.DeepEqual(gotRecycled, []string{"claude", "claude", "claude"}) {
		t.Fatalf("expected RecycleIdleDriver(claude) called 3 times, got %v", gotRecycled)
	}

	// 6. Audit log must NEVER contain plaintext tokens.
	auditRaw, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit log: %v", err)
	}
	auditText := string(auditRaw)
	for _, forbidden := range []string{secretToken, ssrfToken, "sk-wrong-secret-9999", "sk-ro-secret-1234"} {
		if strings.Contains(auditText, forbidden) {
			t.Fatalf("audit.jsonl leaked plaintext token %q:\n%s", forbidden, auditText)
		}
	}
	if !strings.Contains(auditText, "id=minimax base_url=https://api.minimaxi.com/anthropic auth_mode=auth_token token_masked=••••8842 activate=true") {
		t.Fatalf("expected masked audit entry in audit.jsonl, got:\n%s", auditText)
	}
}
