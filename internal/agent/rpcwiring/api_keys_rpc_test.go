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

func TestMachineAPIKeysRPCSecurityAuditAndIdleRecycle(t *testing.T) {
	ctx := context.Background()
	tc, ownerPriv, cfgMgr, _, cliMgr, auditPath, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{
		Mode: updater.NetworkModeDirect,
	}, nil)
	_, wrongPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	secretDir := t.TempDir()
	hostEnv := map[string]string{
		"OPENAI_API_KEY": "sk-host-fallback-7777",
	}
	store := secrets.NewStoreWithOptions(secretDir, secrets.StoreOptions{
		HostEnvLookup: func(k string) (string, bool) {
			v, ok := hostEnv[k]
			return v, ok
		},
	})

	var recycledMu sync.Mutex
	var recycled []string
	tc.SetAPIKeyStore(store, func(_ context.Context, cli string) (bool, int) {
		recycledMu.Lock()
		recycled = append(recycled, cli)
		recycledMu.Unlock()
		return true, 0
	})

	// 1. GetMachineConfig & GetMachineCLIStatus expose CLIDescriptors.
	cfgResp := cfgMgr.GetMachineConfig()
	if len(cfgResp.CLIDescriptors) != 7 || cfgResp.CLIDescriptors[0].ID != "codex" || cfgResp.CLIDescriptors[4].ID != "opencode" || cfgResp.CLIDescriptors[5].ID != "qwen-code" || cfgResp.CLIDescriptors[6].ID != "claude" {
		t.Fatalf("GetMachineConfig().CLIDescriptors = %+v", cfgResp.CLIDescriptors)
	}
	cliStatusResp, cliStatusErr := cliMgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{})
	if cliStatusErr != nil {
		t.Fatalf("GetStatus error: %+v", cliStatusErr)
	}
	if len(cliStatusResp.CLIDescriptors) != 7 || cliStatusResp.CLIDescriptors[3].ID != "agy" || cliStatusResp.CLIDescriptors[6].ID != "claude" {
		t.Fatalf("GetStatus().CLIDescriptors = %+v", cliStatusResp.CLIDescriptors)
	}

	// 2. Read RPC list_machine_api_keys works without signature and never returns plaintext.
	rawListRes, listErr := tc.dispatch(ctx, protocol.ActionListMachineAPIKeys, json.RawMessage(`{}`))
	if listErr != nil {
		t.Fatalf("list_machine_api_keys failed: %+v", listErr)
	}
	listJSON, err := json.Marshal(rawListRes)
	if err != nil {
		t.Fatalf("marshal list result: %v", err)
	}
	if strings.Contains(string(listJSON), "sk-host-fallback-7777") {
		t.Fatalf("list_machine_api_keys leaked host env plaintext: %s", string(listJSON))
	}
	listResp, ok := rawListRes.(*protocol.ListMachineAPIKeysResponse)
	if !ok {
		t.Fatalf("unexpected list response type: %T", rawListRes)
	}
	if len(listResp.Keys) != 6 || listResp.Keys[0].Source != secrets.SourceHostEnv || listResp.Keys[0].MaskedHint != "••••7777" {
		t.Fatalf("unexpected list response: %+v", listResp)
	}

	// 3. Unsigned & wrong-signature writes are rejected by ControlGuard.
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionSetMachineAPIKey, json.RawMessage(`{"env_key":"OPENAI_API_KEY","value":"sk-unsigned-12345678"}`)); rpcErr == nil {
		t.Fatalf("expected unsigned set_machine_api_key to be rejected")
	}
	wrongSigEnv := signUpdateEnvelope(t, wrongPriv, tc.cfg.MachineID, protocol.ActionSetMachineAPIKey, "wrong-sig-1", protocol.SetMachineAPIKeyPayload{
		EnvKey: "OPENAI_API_KEY",
		Value:  "sk-wrongsig-12345678",
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionSetMachineAPIKey, wrongSigEnv); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected ERR_INVALID_SIGNATURE for wrong signature, got %+v", rpcErr)
	}

	// 4. Signed set_machine_api_key succeeds, recycles consumers (codex, omp), never leaks plaintext.
	secretPlaintext := "sk-live-super-secret-xyz9"
	signedSet := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionSetMachineAPIKey, "set-nonce-1", protocol.SetMachineAPIKeyPayload{
		EnvKey: "OPENAI_API_KEY",
		Value:  secretPlaintext,
	})
	rawSetRes, setErr := tc.dispatch(ctx, protocol.ActionSetMachineAPIKey, signedSet)
	if setErr != nil {
		t.Fatalf("set_machine_api_key failed: %+v", setErr)
	}
	setJSON, _ := json.Marshal(rawSetRes)
	if strings.Contains(string(setJSON), secretPlaintext) {
		t.Fatalf("set_machine_api_key response leaked plaintext: %s", string(setJSON))
	}
	setResp, ok := rawSetRes.(*protocol.SetMachineAPIKeyResponse)
	if !ok || !setResp.OK || setResp.Item.Source != secrets.SourceHydraSecret || setResp.Item.MaskedHint != "••••xyz9" {
		t.Fatalf("unexpected set response: %+v", rawSetRes)
	}

	recycledMu.Lock()
	gotRecycled := append([]string(nil), recycled...)
	recycled = nil
	recycledMu.Unlock()
	if !reflect.DeepEqual(gotRecycled, []string{"codex", "omp", "opencode", "qwen-code"}) {
		t.Fatalf("expected RecycleIdleDriver called for [codex omp opencode qwen-code], got %v", gotRecycled)
	}

	// 5. Replaying the exact same signed envelope is rejected by ControlGuard.
	if _, replayErr := tc.dispatch(ctx, protocol.ActionSetMachineAPIKey, signedSet); replayErr == nil || replayErr.Code != protocol.ErrReplayNonce {
		t.Fatalf("expected ERR_REPLAY_NONCE on replay, got %+v", replayErr)
	}

	// 6. Disallowed env key is rejected with ERR_BAD_REQUEST and does not leak secret in error or audit.
	badKeySecret := "sk-rejected-secret-5555"
	badKeyEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionSetMachineAPIKey, "bad-key-1", protocol.SetMachineAPIKeyPayload{
		EnvKey: "LD_PRELOAD",
		Value:  badKeySecret,
	})
	if _, badKeyErr := tc.dispatch(ctx, protocol.ActionSetMachineAPIKey, badKeyEnv); badKeyErr == nil || badKeyErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for LD_PRELOAD, got %+v", badKeyErr)
	} else if strings.Contains(badKeyErr.Message, badKeySecret) {
		t.Fatalf("error message leaked secret: %s", badKeyErr.Message)
	}

	// 7. ModeReadOnly hard-blocks set and delete write RPCs while keeping list allowed.
	if err := tc.guard.SetMode(config.ModeReadOnly); err != nil {
		t.Fatalf("SetMode(readonly): %v", err)
	}
	roSetEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionSetMachineAPIKey, "ro-set-1", protocol.SetMachineAPIKeyPayload{
		EnvKey: "ANTHROPIC_API_KEY",
		Value:  "sk-ant-readonly-9876",
	})
	if _, roErr := tc.dispatch(ctx, protocol.ActionSetMachineAPIKey, roSetEnv); roErr == nil || roErr.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("expected ERR_MACHINE_READONLY on set in readonly mode, got %+v", roErr)
	}
	roDelEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionDeleteMachineAPIKey, "ro-del-1", protocol.DeleteMachineAPIKeyPayload{
		EnvKey: "OPENAI_API_KEY",
	})
	if _, roErr := tc.dispatch(ctx, protocol.ActionDeleteMachineAPIKey, roDelEnv); roErr == nil || roErr.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("expected ERR_MACHINE_READONLY on delete in readonly mode, got %+v", roErr)
	}
	if _, roListErr := tc.dispatch(ctx, protocol.ActionListMachineAPIKeys, json.RawMessage(`{}`)); roListErr != nil {
		t.Fatalf("list_machine_api_keys must still succeed in readonly mode: %+v", roListErr)
	}

	// 8. Switch back to control mode and delete OPENAI_API_KEY -> falls back to host_env and recycles consumers.
	if err := tc.guard.SetMode(config.ModeControl); err != nil {
		t.Fatalf("SetMode(control): %v", err)
	}
	delEnv := signUpdateEnvelope(t, ownerPriv, tc.cfg.MachineID, protocol.ActionDeleteMachineAPIKey, "del-nonce-1", protocol.DeleteMachineAPIKeyPayload{
		EnvKey: "OPENAI_API_KEY",
	})
	rawDelRes, delErr := tc.dispatch(ctx, protocol.ActionDeleteMachineAPIKey, delEnv)
	if delErr != nil {
		t.Fatalf("delete_machine_api_key failed: %+v", delErr)
	}
	delResp, ok := rawDelRes.(*protocol.DeleteMachineAPIKeyResponse)
	if !ok || !delResp.OK || delResp.Item.Source != secrets.SourceHostEnv || delResp.Item.MaskedHint != "••••7777" {
		t.Fatalf("unexpected delete response: %+v", rawDelRes)
	}
	recycledMu.Lock()
	gotRecycled = append([]string(nil), recycled...)
	recycledMu.Unlock()
	if !reflect.DeepEqual(gotRecycled, []string{"codex", "omp", "opencode", "qwen-code"}) {
		t.Fatalf("expected RecycleIdleDriver called for [codex omp opencode qwen-code] on delete, got %v", gotRecycled)
	}

	// 9. Audit log must NEVER contain any plaintext API key values.
	auditRaw, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit log: %v", err)
	}
	auditText := string(auditRaw)
	for _, forbidden := range []string{secretPlaintext, badKeySecret, "sk-ant-readonly-9876", "sk-host-fallback-7777", "sk-wrongsig-12345678"} {
		if strings.Contains(auditText, forbidden) {
			t.Fatalf("audit.jsonl leaked plaintext API key %q:\n%s", forbidden, auditText)
		}
	}
	if !strings.Contains(auditText, "env_key=OPENAI_API_KEY masked=••••xyz9") {
		t.Fatalf("expected masked audit entry in audit.jsonl, got:\n%s", auditText)
	}
}
