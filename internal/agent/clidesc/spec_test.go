package clidesc

import (
	"reflect"
	"strings"
	"testing"
)

func TestSupportedCLISpecsRegistryConsistency(t *testing.T) {
	wantIDs := []string{"codex", "omp", "kimi-code", "agy"}
	gotIDs := SupportedIDs()
	if !reflect.DeepEqual(gotIDs, wantIDs) {
		t.Fatalf("SupportedIDs() = %v, want %v", gotIDs, wantIDs)
	}

	// Ensure defensive copies cannot mutate the global registry.
	gotIDs[0] = "mutated"
	if SupportedIDs()[0] != "codex" {
		t.Fatalf("SupportedIDs() returned shared slice")
	}

	specs := SupportedSpecs()
	if len(specs) != 4 {
		t.Fatalf("len(SupportedSpecs()) = %d, want 4", len(specs))
	}
	for _, spec := range specs {
		if !IsSupportedCLI(spec.ID) {
			t.Fatalf("IsSupportedCLI(%q) = false", spec.ID)
		}
		if _, ok := Lookup(spec.ID); !ok {
			t.Fatalf("Descriptor Lookup(%q) missing for CLISpec", spec.ID)
		}
		looked, ok := LookupSpec(spec.ID)
		if !ok || looked.ID != spec.ID {
			t.Fatalf("LookupSpec(%q) failed: ok=%v looked=%+v", spec.ID, ok, looked)
		}
		if len(spec.BrokerBaseArgs) == 0 || spec.DefaultBinary == "" {
			t.Fatalf("spec %q missing binary/args: %+v", spec.ID, spec)
		}
	}

	// Unknown CLIs fail closed.
	for _, bad := range []string{"", "unknown", "kimi", "claude", "../etc"} {
		if IsSupportedCLI(bad) {
			t.Fatalf("IsSupportedCLI(%q) = true, want false", bad)
		}
	}
	if _, ok := LookupSpec("nonexistent"); ok {
		t.Fatalf("LookupSpec(nonexistent) unexpectedly succeeded")
	}
	if s, ok := LookupSpec("kimi"); !ok || s.ID != "kimi-code" {
		t.Fatalf("LookupSpec(kimi) = (%+v, %v), want kimi-code", s, ok)
	}

	// SingleCWD semantics match legacy behavior.
	if !IsSingleCWD("omp") || !IsSingleCWD("kimi-code") || !IsSingleCWD("kimi") {
		t.Fatalf("expected omp and kimi-code to be SingleCWD")
	}
	if IsSingleCWD("codex") || IsSingleCWD("agy") || IsSingleCWD("unknown") {
		t.Fatalf("expected codex, agy, and unknown to not be SingleCWD")
	}

	// DescriptorViews parity.
	views := DescriptorViews()
	if len(views) != 4 {
		t.Fatalf("len(DescriptorViews()) = %d, want 4", len(views))
	}
	if views[0].ID != "codex" || !views[0].SupportsOAuthAccount || !reflect.DeepEqual(views[0].APIKeyEnvs, []string{"OPENAI_API_KEY"}) {
		t.Fatalf("unexpected codex descriptor view: %+v", views[0])
	}
	if views[3].ID != "agy" || !views[3].SupportsOAuthAccount || len(views[3].APIKeyEnvs) != 0 {
		t.Fatalf("unexpected agy descriptor view: %+v", views[3])
	}
}

func TestAllowedAPIKeysAndLeastPrivilegeMatrix(t *testing.T) {
	specs := AllAPIKeySpecs()
	if len(specs) != 6 {
		t.Fatalf("len(AllAPIKeySpecs()) = %d, want 6", len(specs))
	}

	wantConsumers := map[string][]string{
		"OPENAI_API_KEY":     {"codex", "omp"},
		"ANTHROPIC_API_KEY":  {"omp"},
		"MOONSHOT_API_KEY":   {"omp", "kimi-code"},
		"DEEPSEEK_API_KEY":   {"omp"},
		"OPENROUTER_API_KEY": {"omp"},
		"DASHSCOPE_API_KEY":  {},
	}
	for _, spec := range specs {
		want, ok := wantConsumers[spec.EnvKey]
		if !ok {
			t.Fatalf("unexpected api key in whitelist: %s", spec.EnvKey)
		}
		if !reflect.DeepEqual(spec.Consumers, want) {
			t.Fatalf("consumers for %s = %v, want %v", spec.EnvKey, spec.Consumers, want)
		}
	}

	// Case-sensitive exact lookup only.
	if _, ok := AllowedAPIKeySpec("openai_api_key"); ok {
		t.Fatalf("lowercase openai_api_key must be rejected")
	}
	for _, bad := range []string{"PATH", "LD_PRELOAD", "NODE_OPTIONS", "FOO_KEY", "GEMINI_API_KEY"} {
		if _, ok := AllowedAPIKeySpec(bad); ok {
			t.Fatalf("disallowed env key %q must be rejected", bad)
		}
	}

	// Per-CLI least-privilege checks.
	if !CLIAllowsAPIKeyEnv("codex", "OPENAI_API_KEY") {
		t.Fatalf("codex should allow OPENAI_API_KEY")
	}
	if CLIAllowsAPIKeyEnv("codex", "ANTHROPIC_API_KEY") {
		t.Fatalf("codex must reject ANTHROPIC_API_KEY")
	}
	if CLIAllowsAPIKeyEnv("agy", "OPENAI_API_KEY") || CLIAllowsAPIKeyEnv("agy", "ANTHROPIC_API_KEY") {
		t.Fatalf("agy must reject all API keys")
	}
	if !CLIAllowsAPIKeyEnv("kimi-code", "MOONSHOT_API_KEY") || CLIAllowsAPIKeyEnv("kimi-code", "OPENAI_API_KEY") {
		t.Fatalf("kimi-code API key allowlist mismatch")
	}
	if !CLIAllowsAPIKeyEnv("omp", "OPENROUTER_API_KEY") || CLIAllowsAPIKeyEnv("omp", "DASHSCOPE_API_KEY") {
		t.Fatalf("omp API key allowlist mismatch")
	}
	if CLIAllowsAPIKeyEnv("unknown", "OPENAI_API_KEY") {
		t.Fatalf("unknown CLI must fail closed")
	}

	// Value validation rejects short, oversized, and control chars without echoing secret.
	secret := "sk-secret\nvalue-1234"
	if _, err := NormalizeAndValidateAPIKeyValue(secret); err == nil {
		t.Fatalf("expected newline in api key to be rejected")
	} else if strings.Contains(err.Error(), "sk-secret") {
		t.Fatalf("error message leaked secret value: %v", err)
	}
	if _, err := NormalizeAndValidateAPIKeyValue("short77"); err == nil {
		t.Fatalf("expected <8 byte key to be rejected")
	}
	if _, err := NormalizeAndValidateAPIKeyValue(strings.Repeat("a", MaxAPIKeyValueBytes+1)); err == nil {
		t.Fatalf("expected >512 byte key to be rejected")
	}
	if v, err := NormalizeAndValidateAPIKeyValue("  sk-valid-123456  "); err != nil || v != "sk-valid-123456" {
		t.Fatalf("expected valid key to succeed after trimming spaces, got v=%q err=%v", v, err)
	}
}
