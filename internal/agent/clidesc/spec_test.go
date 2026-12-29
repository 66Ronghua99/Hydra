package clidesc

import (
	"reflect"
	"strings"
	"testing"
)

func TestSupportedCLISpecsRegistryConsistency(t *testing.T) {
	wantIDs := []string{"codex", "omp", "kimi-code", "agy", "opencode", "qwen-code", "claude"}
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
	if len(specs) != 7 {
		t.Fatalf("len(SupportedSpecs()) = %d, want 7", len(specs))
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
	for _, bad := range []string{"", "unknown", "kimi", "qwen", "claude-code", "../etc"} {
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
	if s, ok := LookupSpec("qwen"); !ok || s.ID != "qwen-code" {
		t.Fatalf("LookupSpec(qwen) = (%+v, %v), want qwen-code", s, ok)
	}
	if s, ok := LookupSpec("claude-code"); !ok || s.ID != "claude" {
		t.Fatalf("LookupSpec(claude-code) = (%+v, %v), want claude", s, ok)
	}
	if NormalizeAgentType("qwen") != "qwen-code" || NormalizeAgentType("QWEN") != "qwen-code" || NormalizeAgentType("claude-code") != "claude" {
		t.Fatalf("NormalizeAgentType alias mismatch")
	}

	// SingleCWD semantics match legacy + Stage 1/2 behavior.
	if !IsSingleCWD("omp") || !IsSingleCWD("kimi-code") || !IsSingleCWD("kimi") || !IsSingleCWD("opencode") || !IsSingleCWD("qwen-code") || !IsSingleCWD("qwen") {
		t.Fatalf("expected omp, kimi-code, opencode, and qwen-code to be SingleCWD")
	}
	if IsSingleCWD("codex") || IsSingleCWD("agy") || IsSingleCWD("claude") || IsSingleCWD("unknown") {
		t.Fatalf("expected codex, agy, claude, and unknown to not be SingleCWD")
	}

	// DescriptorViews parity.
	views := DescriptorViews()
	if len(views) != 7 {
		t.Fatalf("len(DescriptorViews()) = %d, want 7", len(views))
	}
	if views[6].ID != "claude" || views[6].SupportsOAuthAccount || views[6].SingleCWD || !reflect.DeepEqual(views[6].APIKeyEnvs, []string{"ANTHROPIC_API_KEY"}) {
		t.Fatalf("unexpected claude descriptor view: %+v", views[6])
	}

	// Upstream registry metadata parity across all 7 CLIs.
	wantUpstream := map[string][2]string{
		"codex":     {"npm", "@openai/codex"},
		"omp":       {"npm", "@oh-my-pi/pi-coding-agent"},
		"kimi-code": {"", ""},
		"agy":       {"", ""},
		"opencode":  {"npm", "@opencode/cli"},
		"qwen-code": {"npm", "@qwen-code/qwen-code"},
		"claude":    {"npm", "@anthropic-ai/claude-code"},
	}
	for id, want := range wantUpstream {
		spec, ok := LookupSpec(id)
		if !ok {
			t.Fatalf("LookupSpec(%q) failed", id)
		}
		if spec.UpstreamRegistry != want[0] || spec.UpstreamPackage != want[1] {
			t.Fatalf("spec %q upstream = (%q, %q), want (%q, %q)", id, spec.UpstreamRegistry, spec.UpstreamPackage, want[0], want[1])
		}
	}

	// InstallRecipe, ExtraWinHomeSubdirs, RequiresGitBashOnWindows & defensive copy checks.
	kimiSpec, _ := LookupSpec("kimi-code")
	if !kimiSpec.RequiresGitBashOnWindows || !reflect.DeepEqual(kimiSpec.ExtraWinHomeSubdirs, []string{".kimi-code/bin"}) {
		t.Fatalf("unexpected kimi-code windows metadata: %+v", kimiSpec)
	}
	if kimiSpec.InstallRecipe.Tool != "" || !strings.Contains(kimiSpec.InstallRecipe.GuidedUnixCommand, "code.kimi.com/kimi-code/install.sh") {
		t.Fatalf("unexpected kimi-code install recipe: %+v", kimiSpec.InstallRecipe)
	}
	qwenSpec, _ := LookupSpec("qwen-code")
	if qwenSpec.InstallRecipe.Tool != "npm" || qwenSpec.InstallRecipe.MinNodeMajor != 20 {
		t.Fatalf("unexpected qwen-code install recipe: %+v", qwenSpec.InstallRecipe)
	}
	agySpec, _ := LookupSpec("agy")
	if agySpec.InstallRecipe.Tool != "" || agySpec.InstallRecipe.GuidedUnixCommand == "" || agySpec.InstallRecipe.GuidedWinCommand == "" {
		t.Fatalf("unexpected agy install recipe: %+v", agySpec.InstallRecipe)
	}
	opencodeSpec, _ := LookupSpec("opencode")
	if !reflect.DeepEqual(opencodeSpec.ExtraWinHomeSubdirs, []string{".opencode/bin"}) {
		t.Fatalf("unexpected opencode extra win subdirs: %v", opencodeSpec.ExtraWinHomeSubdirs)
	}
	claudeSpec, _ := LookupSpec("claude")
	if !reflect.DeepEqual(claudeSpec.ExtraWinHomeSubdirs, []string{".local/bin"}) || !reflect.DeepEqual(claudeSpec.InstallRecipe.SelfUpdateArgs, []string{"update"}) {
		t.Fatalf("unexpected claude spec metadata: %+v", claudeSpec)
	}
	ompSpec, _ := LookupSpec("omp")
	if !reflect.DeepEqual(ompSpec.InstallRecipe.SelfUpdateArgs, []string{"update"}) {
		t.Fatalf("unexpected omp self-update args: %+v", ompSpec.InstallRecipe.SelfUpdateArgs)
	}

	// Mutating returned slices must never mutate the global registry.
	kimiSpec.ExtraWinHomeSubdirs[0] = "mutated"
	claudeSpec.InstallRecipe.Args[0] = "mutated"
	claudeSpec.InstallRecipe.SelfUpdateArgs[0] = "mutated"
	freshKimi, _ := LookupSpec("kimi-code")
	freshClaude, _ := LookupSpec("claude")
	if freshKimi.ExtraWinHomeSubdirs[0] != ".kimi-code/bin" || freshClaude.InstallRecipe.Args[0] != "install" || freshClaude.InstallRecipe.SelfUpdateArgs[0] != "update" {
		t.Fatalf("cloneCLISpec leaked mutable slices: kimi=%+v claude=%+v", freshKimi, freshClaude)
	}
}

func TestAllowedAPIKeysAndLeastPrivilegeMatrix(t *testing.T) {
	specs := AllAPIKeySpecs()
	if len(specs) != 6 {
		t.Fatalf("len(AllAPIKeySpecs()) = %d, want 6", len(specs))
	}

	wantConsumers := map[string][]string{
		"OPENAI_API_KEY":     {"codex", "omp", "opencode", "qwen-code"},
		"ANTHROPIC_API_KEY":  {"omp", "opencode", "claude"},
		"MOONSHOT_API_KEY":   {"omp", "kimi-code", "opencode"},
		"DEEPSEEK_API_KEY":   {"omp", "opencode"},
		"OPENROUTER_API_KEY": {"omp", "opencode"},
		"DASHSCOPE_API_KEY":  {"opencode", "qwen-code"},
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
	if !CLIAllowsAPIKeyEnv("opencode", "DASHSCOPE_API_KEY") || !CLIAllowsAPIKeyEnv("opencode", "ANTHROPIC_API_KEY") {
		t.Fatalf("opencode should allow all 6 official API keys")
	}
	if !CLIAllowsAPIKeyEnv("qwen-code", "DASHSCOPE_API_KEY") || !CLIAllowsAPIKeyEnv("qwen-code", "OPENAI_API_KEY") {
		t.Fatalf("qwen-code should allow DASHSCOPE_API_KEY and OPENAI_API_KEY")
	}
	if CLIAllowsAPIKeyEnv("qwen-code", "ANTHROPIC_API_KEY") || CLIAllowsAPIKeyEnv("qwen-code", "MOONSHOT_API_KEY") {
		t.Fatalf("qwen-code must reject ANTHROPIC_API_KEY and MOONSHOT_API_KEY")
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
