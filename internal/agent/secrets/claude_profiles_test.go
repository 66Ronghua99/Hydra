package secrets

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestClaudeProfilesStoreCRUDPermissionsAntiConflictAndSSRF(t *testing.T) {
	home := t.TempDir()
	cfgDir := filepath.Join(home, ".hydra")
	claudeDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	origSettings := `{"theme":"dark"}`
	settingsPath := filepath.Join(claudeDir, "settings.json")
	if err := os.WriteFile(settingsPath, []byte(origSettings), 0o600); err != nil {
		t.Fatal(err)
	}
	origCfg := "machine_id: m-claude\n"
	cfgPath := filepath.Join(cfgDir, "config.yaml")
	if err := os.WriteFile(cfgPath, []byte(origCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	apiKeyStore := NewStore(cfgDir)
	if _, err := apiKeyStore.Set("ANTHROPIC_API_KEY", "sk-ant-cli-env-1111"); err != nil {
		t.Fatal(err)
	}

	now := time.Unix(1796223000, 0)
	ps := NewClaudeProfilesStoreWithClock(cfgDir, func() time.Time { return now })

	// 1. Initial List returns built-in "official" active + 6 presets.
	activeID, list0, presets, err := ps.List()
	if err != nil {
		t.Fatalf("List() initial error: %v", err)
	}
	if activeID != OfficialClaudeProfileID || len(list0) != 1 || !list0[0].BuiltIn || !list0[0].Active {
		t.Fatalf("unexpected initial profiles: active=%q list=%+v", activeID, list0)
	}
	if len(presets) != 6 {
		t.Fatalf("expected 6 built-in presets, got %d", len(presets))
	}
	// Under "official", EnvForClaude delegates to cli_env.json ANTHROPIC_API_KEY.
	if got := ps.EnvForClaude(apiKeyStore); !reflect.DeepEqual(got, []string{"ANTHROPIC_API_KEY=sk-ant-cli-env-1111"}) {
		t.Fatalf("EnvForClaude(official) = %v, want ANTHROPIC_API_KEY from cli_env.json", got)
	}

	// 2. Upsert + Activate MiniMax profile: creates 0700 dir & 0600 file, never touches ~/.claude or config.yaml.
	mmToken := "sk-mm-live-token-abcd"
	activeID, mmView, list1, err := ps.Upsert(protocol.UpsertClaudeProfilePayload{
		Name:                       "MiniMax Coding",
		PresetID:                   "minimax",
		BaseURL:                    "https://api.minimaxi.com/anthropic/",
		AuthMode:                   ClaudeAuthModeToken,
		AuthToken:                  mmToken,
		Model:                      "MiniMax-M1",
		DisableNonessentialTraffic: true,
		Activate:                   true,
	})
	if err != nil {
		t.Fatalf("Upsert(MiniMax) error: %v", err)
	}
	if activeID != "minimax-coding" || mmView.ID != "minimax-coding" || mmView.BaseURL != "https://api.minimaxi.com/anthropic" {
		t.Fatalf("unexpected upserted profile: active=%q view=%+v", activeID, mmView)
	}
	if !mmView.HasToken || mmView.TokenMasked != "••••abcd" || !mmView.Active {
		t.Fatalf("unexpected masked view: %+v", mmView)
	}
	rawList1, _ := json.Marshal(list1)
	if strings.Contains(string(rawList1), mmToken) {
		t.Fatalf("List leaked plaintext token: %s", string(rawList1))
	}

	// Verify 0700/0600 perms and zero writes to ~/.claude/settings.json & config.yaml.
	if runtime.GOOS != "windows" {
		dInfo, _ := os.Stat(ps.SecretsDir())
		fInfo, _ := os.Stat(ps.FilePath())
		if dInfo.Mode().Perm() != 0o700 || fInfo.Mode().Perm() != 0o600 {
			t.Fatalf("unexpected perms: dir=%04o file=%04o", dInfo.Mode().Perm(), fInfo.Mode().Perm())
		}
	}
	if b, _ := os.ReadFile(settingsPath); string(b) != origSettings {
		t.Fatalf("~/.claude/settings.json was modified!")
	}
	if b, _ := os.ReadFile(cfgPath); string(b) != origCfg {
		t.Fatalf("config.yaml was modified!")
	}
	if _, err := os.Stat(cfgPath + ".bak"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("config.yaml.bak must not be created")
	}

	// 3. Anti-conflict check: active MiniMax profile injects ONLY profile vars and suppresses cli_env.json ANTHROPIC_API_KEY!
	gotEnv := ps.EnvForClaude(apiKeyStore)
	wantEnv := []string{
		"ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic",
		"ANTHROPIC_AUTH_TOKEN=" + mmToken,
		"ANTHROPIC_MODEL=MiniMax-M1",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
	}
	if !reflect.DeepEqual(gotEnv, wantEnv) {
		t.Fatalf("EnvForClaude(minimax) = %v, want %v", gotEnv, wantEnv)
	}
	for _, kv := range gotEnv {
		if strings.HasPrefix(kv, "ANTHROPIC_API_KEY=") {
			t.Fatalf("cli_env.json ANTHROPIC_API_KEY leaked into third-party profile env: %v", gotEnv)
		}
	}

	// 4. Update with preserve_token=true keeps old token when auth_token is omitted.
	_, updatedView, _, err := ps.Upsert(protocol.UpsertClaudeProfilePayload{
		ID:                         "minimax-coding",
		Name:                       "MiniMax Pro",
		PresetID:                   "minimax",
		BaseURL:                    "https://api.minimaxi.com/anthropic",
		AuthMode:                   ClaudeAuthModeToken,
		PreserveToken:              true,
		Model:                      "MiniMax-M2",
		DisableNonessentialTraffic: true,
	})
	if err != nil {
		t.Fatalf("Upsert preserve_token error: %v", err)
	}
	if !updatedView.HasToken || updatedView.TokenMasked != "••••abcd" || updatedView.Model != "MiniMax-M2" {
		t.Fatalf("preserve_token failed: %+v", updatedView)
	}

	// 5. Built-in "official" cannot be modified or deleted.
	if _, _, _, err := ps.Upsert(protocol.UpsertClaudeProfilePayload{
		ID:        OfficialClaudeProfileID,
		Name:      "Hack Official",
		BaseURL:   "https://example.com",
		AuthToken: "sk-hack-12345678",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput modifying official, got %v", err)
	}
	if _, _, err := ps.Delete(OfficialClaudeProfileID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput deleting official, got %v", err)
	}

	// 6. Deleting currently active custom profile falls back cleanly to "official".
	activeAfterDel, _, err := ps.Delete("minimax-coding")
	if err != nil {
		t.Fatalf("Delete(minimax-coding) error: %v", err)
	}
	if activeAfterDel != OfficialClaudeProfileID {
		t.Fatalf("active profile after delete = %q, want official", activeAfterDel)
	}
	if got := ps.EnvForClaude(apiKeyStore); !reflect.DeepEqual(got, []string{"ANTHROPIC_API_KEY=sk-ant-cli-env-1111"}) {
		t.Fatalf("EnvForClaude after fallback to official = %v", got)
	}

	// 7. Hard-reject http://, file://, embedded credentials, query/fragment, and cloud metadata SSRF targets.
	badURLs := []string{
		"http://api.minimaxi.com/anthropic",
		"file:///etc/passwd",
		"https://user:pass@api.anthropic.com",
		"https://api.anthropic.com?foo=bar",
		"https://api.anthropic.com#frag",
		"https://169.254.169.254/latest/meta-data",
		"https://[fe80::1]/anthropic",
		"https://0.0.0.0/anthropic",
		"https://[::]/anthropic",
		"https://metadata.google.internal/computeMetadata",
		"https://metadata.google.internal./computeMetadata",
		"https://[::ffff:169.254.169.254]/latest",
		"https://" + strings.Repeat("a", 250) + ".com",
	}
	for _, badURL := range badURLs {
		if _, _, _, err := ps.Upsert(protocol.UpsertClaudeProfilePayload{
			Name:      "Bad URL",
			BaseURL:   badURL,
			AuthToken: "sk-valid-12345678",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected SSRF/URL rejection for %q, got err=%v", badURL, err)
		}
	}

	// Allow legitimate self-hosted LAN / Tailscale HTTPS gateways.
	if _, _, _, err := ps.Upsert(protocol.UpsertClaudeProfilePayload{
		ID:        "tailscale-gw",
		Name:      "Tailscale Gateway",
		BaseURL:   "https://gateway.tail1234.ts.net/anthropic",
		AuthToken: "sk-ts-valid-1234",
	}); err != nil {
		t.Fatalf("expected valid https Tailscale gateway allowed, got %v", err)
	}

	// 8. Symlink fail-closed check on claude_profiles.json.
	if runtime.GOOS != "windows" {
		symCfgDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(symCfgDir, "secrets"), 0o700); err != nil {
			t.Fatal(err)
		}
		outsideFile := filepath.Join(t.TempDir(), "evil.json")
		if err := os.WriteFile(outsideFile, []byte(`{"version":1,"active_profile_id":"official","profiles":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideFile, filepath.Join(symCfgDir, "secrets", "claude_profiles.json")); err != nil {
			t.Fatal(err)
		}
		symStore := NewClaudeProfilesStore(symCfgDir)
		if _, _, _, err := symStore.List(); !errors.Is(err, ErrUnsafeSecretPath) {
			t.Fatalf("expected ErrUnsafeSecretPath on symlink claude_profiles.json, got %v", err)
		}
		if env := symStore.EnvForClaude(apiKeyStore); len(env) != 0 {
			t.Fatalf("EnvForClaude on symlink store must fail closed, got %v", env)
		}
	}
}
