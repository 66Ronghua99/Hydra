package runtime

import (
	"strings"
	"testing"
)

func TestAgentGuardrailEnvInjectionAndWindowsCleanup(t *testing.T) {
	// 1. omp injects PI_NO_PTY=1
	ompEnv := applyAgentGuardrailEnv("omp", []string{"PATH=/usr/bin"}, nil, "linux")
	if !hasEnvEntry(ompEnv, "PI_NO_PTY=1") {
		t.Fatalf("expected omp env to contain PI_NO_PTY=1, got %v", ompEnv)
	}

	// 2. kimi-code injects KIMI_CODE_NO_AUTO_UPDATE=1
	kimiEnv := applyAgentGuardrailEnv("kimi-code", []string{"Path=C:\\Bin"}, nil, "windows")
	if !hasEnvEntry(kimiEnv, "KIMI_CODE_NO_AUTO_UPDATE=1") {
		t.Fatalf("expected kimi-code env to contain KIMI_CODE_NO_AUTO_UPDATE=1, got %v", kimiEnv)
	}

	// 3. agy on Windows strips conflicting auto-update env vars case-insensitively and merges PATH case-insensitively.
	base := []string{
		`Path=C:\Windows\System32`,
		"agy_auto_update=1",
		"ANTIGRAVITY_AUTO_UPDATE=true",
		"Agy_Update_Check=always",
		"HTTP_PROXY=http://old:8080",
	}
	overrides := []string{
		`PATH=C:\CustomBin`,
		"http_proxy=http://new:9090",
		"antigravity_update_check=1",
	}
	agyEnv := applyAgentGuardrailEnv("agy", base, overrides, "windows")
	for _, kv := range agyEnv {
		upperKey, _, _ := strings.Cut(strings.ToUpper(kv), "=")
		switch upperKey {
		case "AGY_AUTO_UPDATE", "ANTIGRAVITY_AUTO_UPDATE", "AGY_UPDATE_CHECK", "ANTIGRAVITY_UPDATE_CHECK":
			t.Fatalf("conflicting agy update env %q should have been stripped on Windows", kv)
		}
	}
	if !hasEnvEntry(agyEnv, `PATH=C:\CustomBin`) {
		t.Fatalf("expected case-insensitive PATH override in %v", agyEnv)
	}
	if !hasEnvEntry(agyEnv, "http_proxy=http://new:9090") {
		t.Fatalf("expected case-insensitive proxy override in %v", agyEnv)
	}
	if hasEnvEntry(agyEnv, `Path=C:\Windows\System32`) || hasEnvEntry(agyEnv, "HTTP_PROXY=http://old:8080") {
		t.Fatalf("expected duplicate-case Windows keys deduplicated, got %v", agyEnv)
	}
}

func hasEnvEntry(env []string, want string) bool {
	for _, kv := range env {
		if kv == want {
			return true
		}
	}
	return false
}

func TestProjectPathCacheKeysWindowsCaseInsensitive(t *testing.T) {
	if got1, got2 := normalizeProjectCommandKeyForOS(`C:\Users\Alice\Proj`, "windows"), normalizeProjectCommandKeyForOS(`c:/users/alice/proj`, "windows"); got1 != got2 || got1 != `c:\users\alice\proj` {
		t.Fatalf("ACP Windows project command keys mismatch: %q vs %q", got1, got2)
	}
	if got1, got2 := normalizeCodexSkillCacheKeyForOS(`D:\Work\Hydra`, "windows"), normalizeCodexSkillCacheKeyForOS(`d:/work/hydra`, "windows"); got1 != got2 || got1 != `d:\work\hydra` {
		t.Fatalf("Codex Windows skill cache keys mismatch: %q vs %q", got1, got2)
	}
	if normalizeProjectCommandKeyForOS("/Users/Alice/Proj", "linux") == normalizeProjectCommandKeyForOS("/users/alice/proj", "linux") {
		t.Fatalf("Linux project command keys must remain case-sensitive")
	}
}
