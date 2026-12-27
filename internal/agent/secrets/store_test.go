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
)

func TestStoreSetListDeletePermissionsAndFallback(t *testing.T) {
	cfgDir := t.TempDir()
	// Seed a config.yaml to verify Store NEVER modifies config.yaml or creates config.yaml.bak.
	cfgPath := filepath.Join(cfgDir, "config.yaml")
	origCfg := "machine_id: m-1\n"
	if err := os.WriteFile(cfgPath, []byte(origCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	hostEnv := map[string]string{
		"OPENAI_API_KEY":   "sk-host-openai-9999",
		"MOONSHOT_API_KEY": "sk-host-kimi-8888",
	}
	fixedNow := time.Unix(1796222000, 0)
	st := NewStoreWithOptions(cfgDir, StoreOptions{
		HostEnvLookup: func(k string) (string, bool) {
			v, ok := hostEnv[k]
			return v, ok
		},
		NowFn: func() time.Time { return fixedNow },
	})

	// Initial list reflects host_env and unset with masked hints only (zero plaintext).
	items0, err := st.List()
	if err != nil {
		t.Fatalf("List() initial error: %v", err)
	}
	if len(items0) != 6 {
		t.Fatalf("expected 6 allowlisted keys, got %d", len(items0))
	}
	rawJSON0, _ := json.Marshal(items0)
	for _, secretVal := range hostEnv {
		if strings.Contains(string(rawJSON0), secretVal) {
			t.Fatalf("List() leaked host env plaintext %q in %s", secretVal, string(rawJSON0))
		}
	}
	if items0[0].EnvKey != "OPENAI_API_KEY" || items0[0].Source != SourceHostEnv || items0[0].MaskedHint != "••••9999" {
		t.Fatalf("unexpected initial OPENAI_API_KEY item: %+v", items0[0])
	}
	if items0[1].EnvKey != "ANTHROPIC_API_KEY" || items0[1].Source != SourceUnset || items0[1].MaskedHint != "" {
		t.Fatalf("unexpected initial ANTHROPIC_API_KEY item: %+v", items0[1])
	}

	// Set OPENAI_API_KEY -> overrides host_env and creates 0700 dir + 0600 cli_env.json.
	hydraOpenAI := "sk-proj-hydra-secret-a9f2"
	setItem, err := st.Set("OPENAI_API_KEY", "  "+hydraOpenAI+"  ")
	if err != nil {
		t.Fatalf("Set(OPENAI_API_KEY) error: %v", err)
	}
	if setItem.Source != SourceHydraSecret || setItem.MaskedHint != "••••a9f2" || setItem.UpdatedAt != fixedNow.Unix() {
		t.Fatalf("unexpected set item: %+v", setItem)
	}
	if !reflect.DeepEqual(setItem.Consumers, []string{"codex", "omp", "opencode", "qwen-code"}) {
		t.Fatalf("unexpected OPENAI_API_KEY consumers: %v", setItem.Consumers)
	}

	// Verify permissions on Unix (0700 dir, 0600 file).
	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(st.SecretsDir())
		if err != nil {
			t.Fatalf("stat secrets dir: %v", err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("secrets dir perm = %04o, want 0700", perm)
		}
		fileInfo, err := os.Stat(st.FilePath())
		if err != nil {
			t.Fatalf("stat cli_env.json: %v", err)
		}
		if perm := fileInfo.Mode().Perm(); perm != 0o600 {
			t.Fatalf("cli_env.json perm = %04o, want 0600", perm)
		}
	}

	// Verify config.yaml was untouched and no config.yaml.bak was created.
	gotCfg, err := os.ReadFile(cfgPath)
	if err != nil || string(gotCfg) != origCfg {
		t.Fatalf("config.yaml was unexpectedly modified: %q err=%v", string(gotCfg), err)
	}
	if _, err := os.Stat(cfgPath + ".bak"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("config.yaml.bak must not be created by secret store")
	}

	// Set an 8-byte key to verify 2-char suffix masking rule.
	shortKey := "123456ab"
	shortItem, err := st.Set("ANTHROPIC_API_KEY", shortKey)
	if err != nil {
		t.Fatalf("Set(ANTHROPIC_API_KEY) error: %v", err)
	}
	if shortItem.MaskedHint != "••••ab" {
		t.Fatalf("8-byte MaskedHint = %q, want ••••ab", shortItem.MaskedHint)
	}

	// List must never leak plaintext.
	items1, err := st.List()
	if err != nil {
		t.Fatalf("List() after set error: %v", err)
	}
	rawJSON1, _ := json.Marshal(items1)
	if strings.Contains(string(rawJSON1), hydraOpenAI) || strings.Contains(string(rawJSON1), shortKey) {
		t.Fatalf("List() leaked plaintext secret in %s", string(rawJSON1))
	}

	// Least-privilege EnvForCLI isolation.
	codexEnv := st.EnvForCLI("codex")
	if !reflect.DeepEqual(codexEnv, []string{"OPENAI_API_KEY=" + hydraOpenAI}) {
		t.Fatalf("EnvForCLI(codex) = %v, want only OPENAI_API_KEY", codexEnv)
	}
	ompEnv := st.EnvForCLI("omp")
	if !reflect.DeepEqual(ompEnv, []string{"OPENAI_API_KEY=" + hydraOpenAI, "ANTHROPIC_API_KEY=" + shortKey}) {
		t.Fatalf("EnvForCLI(omp) = %v", ompEnv)
	}
	if agyEnv := st.EnvForCLI("agy"); len(agyEnv) != 0 {
		t.Fatalf("EnvForCLI(agy) must be empty, got %v", agyEnv)
	}
	if kimiEnv := st.EnvForCLI("kimi-code"); len(kimiEnv) != 0 {
		t.Fatalf("EnvForCLI(kimi-code) must not receive OPENAI/ANTHROPIC keys, got %v", kimiEnv)
	}
	if unknownEnv := st.EnvForCLI("unknown"); len(unknownEnv) != 0 {
		t.Fatalf("EnvForCLI(unknown) must be empty, got %v", unknownEnv)
	}

	// Delete OPENAI_API_KEY -> falls back to host_env.
	delOpenAI, err := st.Delete("OPENAI_API_KEY")
	if err != nil {
		t.Fatalf("Delete(OPENAI_API_KEY) error: %v", err)
	}
	if delOpenAI.Source != SourceHostEnv || delOpenAI.MaskedHint != "••••9999" {
		t.Fatalf("expected fallback to host_env after Delete, got %+v", delOpenAI)
	}

	// Delete ANTHROPIC_API_KEY -> falls back to unset (no host env).
	delAnth, err := st.Delete("ANTHROPIC_API_KEY")
	if err != nil {
		t.Fatalf("Delete(ANTHROPIC_API_KEY) error: %v", err)
	}
	if delAnth.Source != SourceUnset || delAnth.MaskedHint != "" {
		t.Fatalf("expected fallback to unset after Delete, got %+v", delAnth)
	}
	if got := st.EnvForCLI("codex"); len(got) != 0 {
		t.Fatalf("expected empty EnvForCLI(codex) after Delete, got %v", got)
	}
}

func TestStoreValidationAndSymlinkFailClosed(t *testing.T) {
	cfgDir := t.TempDir()
	st := NewStore(cfgDir)

	// Reject any non-allowlisted env key.
	for _, badKey := range []string{"PATH", "LD_PRELOAD", "NODE_OPTIONS", "FOO_KEY", "openai_api_key", "GEMINI_API_KEY", ""} {
		if _, err := st.Set(badKey, "sk-valid-12345678"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("Set(%q) err = %v, want ErrInvalidInput", badKey, err)
		}
		if _, err := st.Delete(badKey); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("Delete(%q) err = %v, want ErrInvalidInput", badKey, err)
		}
	}

	// Reject short, oversized, and control characters without echoing secret.
	badValues := []string{
		"",
		"short77",
		strings.Repeat("x", 513),
		"sk-nul\x00value-1234",
		"sk-cr\rvalue-1234",
		"sk-lf\nvalue-1234",
		"sk-esc\x1bvalue-1234",
		"sk-del\x7fvalue-1234",
	}
	for _, badVal := range badValues {
		_, err := st.Set("OPENAI_API_KEY", badVal)
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("Set(OPENAI_API_KEY, %q) err = %v, want ErrInvalidInput", badVal, err)
		}
		if len(badVal) >= 4 && strings.Contains(err.Error(), badVal[:4]) {
			t.Fatalf("error leaked secret substring: %v", err)
		}
	}

	if runtime.GOOS == "windows" {
		return
	}

	// Symlink secrets/ directory -> fail-closed on both List and Set.
	outsideDir := t.TempDir()
	symCfgDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(symCfgDir, "secrets")); err != nil {
		t.Fatalf("symlink secrets dir: %v", err)
	}
	symStore := NewStore(symCfgDir)
	if _, err := symStore.List(); !errors.Is(err, ErrUnsafeSecretPath) {
		t.Fatalf("List() with symlink secrets dir err = %v, want ErrUnsafeSecretPath", err)
	}
	if _, err := symStore.Set("OPENAI_API_KEY", "sk-valid-12345678"); !errors.Is(err, ErrUnsafeSecretPath) {
		t.Fatalf("Set() with symlink secrets dir err = %v, want ErrUnsafeSecretPath", err)
	}
	if env := symStore.EnvForCLI("codex"); len(env) != 0 {
		t.Fatalf("EnvForCLI() with symlink secrets dir must fail closed, got %v", env)
	}

	// Symlink cli_env.json file -> fail-closed on both List and Set.
	symFileCfgDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(symFileCfgDir, "secrets"), 0o700); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "stolen.json")
	if err := os.WriteFile(outsideFile, []byte(`{"version":1,"entries":{"OPENAI_API_KEY":{"value":"sk-outside-12345678","updated_at":1}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(symFileCfgDir, "secrets", "cli_env.json")); err != nil {
		t.Fatalf("symlink cli_env.json: %v", err)
	}
	symFileStore := NewStore(symFileCfgDir)
	if _, err := symFileStore.List(); !errors.Is(err, ErrUnsafeSecretPath) {
		t.Fatalf("List() with symlink cli_env.json err = %v, want ErrUnsafeSecretPath", err)
	}
	if _, err := symFileStore.Set("OPENAI_API_KEY", "sk-valid-12345678"); !errors.Is(err, ErrUnsafeSecretPath) {
		t.Fatalf("Set() with symlink cli_env.json err = %v, want ErrUnsafeSecretPath", err)
	}
	if env := symFileStore.EnvForCLI("codex"); len(env) != 0 {
		t.Fatalf("EnvForCLI() with symlink cli_env.json must fail closed, got %v", env)
	}
}
