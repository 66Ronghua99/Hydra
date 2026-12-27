package broker

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/version"
)

func TestAllowlistEnforcesEnabledCLIsFailClosed(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	geminiDir := filepath.Join(root, ".gemini")
	for _, d := range []string{cfgDir, geminiDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	fakeBin := writeFakeCLIWrapper(t, root, "fake-cli.sh")

	// Empty EnabledCLIs must fail closed for every CLI.
	writeTestBrokerConfig(t, cfgDir, fakeBin, func(cfg *config.Config) {
		cfg.EnabledCLIs = nil
	})
	for _, cli := range []string{"agy", "codex", "omp", "kimi-code"} {
		if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{AgentType: cli}); err == nil {
			t.Fatalf("expected empty enabled_clis to fail closed for %q", cli)
		}
	}

	// Only explicitly enabled CLIs may spawn; disabled ones must be rejected.
	writeTestBrokerConfig(t, cfgDir, fakeBin, func(cfg *config.Config) {
		cfg.EnabledCLIs = []string{"agy"}
	})
	if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{AgentType: "agy"}); err != nil {
		t.Fatalf("expected enabled agy to succeed: %v", err)
	}
	for _, cli := range []string{"codex", "omp", "kimi-code"} {
		if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{AgentType: cli}); err == nil {
			t.Fatalf("expected disabled CLI %q to be rejected", cli)
		}
	}
}

func TestResolveAndValidateArgsRejectsParentTraversal(t *testing.T) {
	root := makeShortTempDir(t)
	geminiDir := filepath.Join(root, ".gemini")
	insideDir := filepath.Join(geminiDir, "sessions", "s1")
	siblingDir := filepath.Join(root, "other", "sessions")
	for _, d := range []string{insideDir, siblingDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// Subdirectory inside geminiDir succeeds.
	clean, args, err := resolveAndValidateArgs("agy", []string{"acp"}, insideDir, geminiDir)
	if err != nil {
		t.Fatalf("valid insideDir failed: %v", err)
	}
	if clean != insideDir || len(args) != 3 || args[1] != "--app-data-dir" || args[2] != filepath.Join("sessions", "s1") {
		t.Fatalf("unexpected args for insideDir: clean=%q args=%v", clean, args)
	}

	// Exact parent directory (rel == "..") must be rejected.
	if _, _, err := resolveAndValidateArgs("agy", []string{"acp"}, root, geminiDir); err == nil {
		t.Fatalf("expected parent dir (rel == '..') to be rejected")
	}

	// Sibling directory (rel == "../other/sessions") must be rejected.
	if _, _, err := resolveAndValidateArgs("agy", []string{"acp"}, siblingDir, geminiDir); err == nil {
		t.Fatalf("expected sibling dir (rel starting with '../') to be rejected")
	}

	// Same directory (rel == ".") must be rejected.
	if _, _, err := resolveAndValidateArgs("agy", []string{"acp"}, geminiDir, geminiDir); err == nil {
		t.Fatalf("expected geminiDir itself (rel == '.') to be rejected")
	}
}

func TestBotBrokerPathsWelcomeAndRunSockIsolation(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}

	if got, want := DefaultBotSocketPath(cfgDir), filepath.Join(cfgDir, "run", "runtime-broker-bot-v1.sock"); got != want {
		t.Fatalf("DefaultBotSocketPath = %q, want %q", got, want)
	}
	if got, want := DefaultBotLockPath(cfgDir), filepath.Join(cfgDir, "run", "runtime-broker-bot-v1.lock"); got != want {
		t.Fatalf("DefaultBotLockPath = %q, want %q", got, want)
	}
	if got, want := DefaultRunSocketPath(cfgDir), filepath.Join(cfgDir, "run", "run.sock"); got != want {
		t.Fatalf("DefaultRunSocketPath = %q, want %q", got, want)
	}

	fakeBin := writeFakeCLIWrapper(t, root, "fake-cli.sh")
	writeTestBrokerConfig(t, cfgDir, fakeBin, nil)

	botSrv, botSock, _, stopBot := startTestServer(t, Options{
		ConfigDir:  cfgDir,
		SocketPath: DefaultBotSocketPath(cfgDir),
		LockPath:   DefaultBotLockPath(cfgDir),
		BotMode:    true,
	})
	defer func() { _ = stopBot() }()
	_ = botSrv

	stdoutCh := make(chan []byte, 8)
	exitCh := make(chan string, 1)
	client, welcome, err := Dial(context.Background(), botSock, ClientHandlers{
		OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
			stdoutCh <- append([]byte(nil), line...)
		},
		OnProcExited: func(_, _ string, _ []string, exitErr string) {
			select {
			case exitCh <- exitErr:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("Dial bot broker: %v", err)
	}
	defer func() { _ = client.Close() }()

	if welcome.ProtocolVersion != ProtocolVersion {
		t.Fatalf("ProtocolVersion = %d, want %d", welcome.ProtocolVersion, ProtocolVersion)
	}
	if wantVer := version.Current().Version; welcome.BinaryVersion != wantVer {
		t.Fatalf("BinaryVersion = %q, want %q", welcome.BinaryVersion, wantVer)
	}
	if wantCommit := version.Current().Commit; welcome.BinaryCommit != wantCommit {
		t.Fatalf("BinaryCommit = %q, want %q", welcome.BinaryCommit, wantCommit)
	}

	// Even if a caller passes control.sock in EnvOverrides, the Bot Broker must enforce run.sock!
	snap, err := client.EnsureProc(context.Background(), EnsureProcRequest{
		AgentType:    "agy",
		EnvOverrides: []string{"HYDRA_SOCK=/tmp/control.sock", "ACTRL_SOCK=/tmp/control.sock"},
	})
	if err != nil {
		t.Fatalf("EnsureProc on bot broker: %v", err)
	}
	if snap.ProcID != "agy:" {
		t.Fatalf("ProcID = %q, want unchanged format %q", snap.ProcID, "agy:")
	}

	if err := client.SendStdin(snap.ProcID, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)); err != nil {
		t.Fatalf("SendStdin: %v", err)
	}

	select {
	case line := <-stdoutCh:
		var env struct {
			Result struct {
				HydraSock string `json:"hydra_sock"`
				ActrlSock string `json:"actrl_sock"`
			} `json:"result"`
		}
		if err := json.Unmarshal(line, &env); err != nil {
			t.Fatalf("unmarshal stdout %q: %v", string(line), err)
		}
		wantRunSock := DefaultRunSocketPath(cfgDir)
		if env.Result.HydraSock != wantRunSock || env.Result.ActrlSock != wantRunSock {
			t.Fatalf("bot broker child env = (HYDRA_SOCK=%q, ACTRL_SOCK=%q), want %q",
				env.Result.HydraSock, env.Result.ActrlSock, wantRunSock)
		}
		if !strings.HasSuffix(env.Result.HydraSock, "run.sock") {
			t.Fatalf("expected HYDRA_SOCK to end with run.sock, got %q", env.Result.HydraSock)
		}
	case exitErr := <-exitCh:
		t.Fatalf("fake CLI exited prematurely before initialize response: %s", exitErr)
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for fake CLI initialize response")
	}
}

func TestAllowlistSSHConnectionOnlyForAgy(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	geminiDir := filepath.Join(root, ".gemini")
	for _, d := range []string{cfgDir, geminiDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	fakeBin := writeFakeCLIWrapper(t, root, "fake-cli.sh")
	writeTestBrokerConfig(t, cfgDir, fakeBin, func(cfg *config.Config) {
		cfg.EnabledCLIs = []string{"agy", "codex", "omp", "kimi-code"}
	})

	// Valid SSH_CONNECTION is allowed for agy.
	validEnv := []string{"SSH_CONNECTION=127.0.0.1 1 127.0.0.1 22"}
	spec, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
		AgentType:    "agy",
		EnvOverrides: validEnv,
	})
	if err != nil {
		t.Fatalf("expected SSH_CONNECTION to be allowed for agy, got %v", err)
	}
	if len(spec.EnvOverrides) != 1 || spec.EnvOverrides[0] != validEnv[0] {
		t.Fatalf("unexpected EnvOverrides: %v", spec.EnvOverrides)
	}

	// SSH_CONNECTION must be rejected for all non-agy agent types.
	for _, cli := range []string{"codex", "omp", "kimi-code"} {
		if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
			AgentType:    cli,
			EnvOverrides: validEnv,
		}); err == nil {
			t.Fatalf("expected SSH_CONNECTION to be rejected for %q", cli)
		}
	}

	// Control characters and overlong values (> 128 bytes) must be rejected even for agy.
	badValues := []string{
		"SSH_CONNECTION=127.0.0.1\n127.0.0.1",
		"SSH_CONNECTION=127.0.0.1\r127.0.0.1",
		"SSH_CONNECTION=127.0.0.1\x1b[31m",
		"SSH_CONNECTION=127.0.0.1\x7f",
		"SSH_CONNECTION=" + strings.Repeat("a", 129),
	}
	for _, bad := range badValues {
		if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
			AgentType:    "agy",
			EnvOverrides: []string{bad},
		}); err == nil {
			t.Fatalf("expected invalid SSH_CONNECTION %q to be rejected", bad)
		}
	}

	// Exactly 128 bytes without control chars is permitted for agy.
	maxValid := "SSH_CONNECTION=" + strings.Repeat("a", 128)
	if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
		AgentType:    "agy",
		EnvOverrides: []string{maxValid},
	}); err != nil {
		t.Fatalf("expected 128-byte SSH_CONNECTION to be allowed for agy, got %v", err)
	}
}

func TestDefaultAgentEnvOverridesLinuxAgy(t *testing.T) {
	origGOOS := currentGOOS
	t.Cleanup(func() { currentGOOS = origGOOS })

	currentGOOS = "linux"
	got := defaultAgentEnvOverrides("agy", nil, nil)
	if len(got) != 1 || got[0] != DefaultAgyLinuxSSHConnectionEnv {
		t.Fatalf("linux agy default env = %v, want [%q]", got, DefaultAgyLinuxSSHConnectionEnv)
	}

	// Existing non-empty SSH_CONNECTION in base env or overrides must not be duplicated.
	if got := defaultAgentEnvOverrides("agy", []string{"SSH_CONNECTION=10.0.0.1 1 10.0.0.2 22"}, nil); len(got) != 0 {
		t.Fatalf("expected no default when baseEnv sets SSH_CONNECTION, got %v", got)
	}
	if got := defaultAgentEnvOverrides("agy", nil, []string{"SSH_CONNECTION=10.0.0.1 1 10.0.0.2 22"}); len(got) != 0 {
		t.Fatalf("expected no default when overrides set SSH_CONNECTION, got %v", got)
	}
	// Empty SSH_CONNECTION= in baseEnv still gets the safe default.
	if got := defaultAgentEnvOverrides("agy", []string{"SSH_CONNECTION="}, nil); len(got) != 1 || got[0] != DefaultAgyLinuxSSHConnectionEnv {
		t.Fatalf("expected default when baseEnv has empty SSH_CONNECTION, got %v", got)
	}

	// Non-agy CLIs never receive SSH_CONNECTION default.
	for _, cli := range []string{"codex", "omp", "kimi-code"} {
		if got := defaultAgentEnvOverrides(cli, nil, nil); len(got) != 0 {
			t.Fatalf("expected no SSH_CONNECTION default for %q on linux, got %v", cli, got)
		}
	}

	// macOS must not inject SSH_CONNECTION (macOS uses Keychain regardless).
	currentGOOS = "darwin"
	if got := defaultAgentEnvOverrides("agy", nil, nil); len(got) != 0 {
		t.Fatalf("expected no SSH_CONNECTION default for agy on darwin, got %v", got)
	}
}

func TestWelcomeCapabilitiesAndStaleBrokerDetection(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}
	fakeBin := writeFakeCLIWrapper(t, root, "fake-cli.sh")
	writeTestBrokerConfig(t, cfgDir, fakeBin, nil)

	_, sockPath, _, stopSrv := startTestServer(t, Options{
		ConfigDir:  cfgDir,
		SocketPath: DefaultSocketPath(cfgDir),
		LockPath:   DefaultLockPath(cfgDir),
	})
	defer func() { _ = stopSrv() }()

	client, welcome, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.Close() }()

	if !welcome.HasCapability(CapabilityAgySSHConnectionEnv) {
		t.Fatalf("expected welcome to advertise %q, got %v", CapabilityAgySSHConnectionEnv, welcome.Capabilities)
	}
	if !client.HasCapability(CapabilityAgySSHConnectionEnv) {
		t.Fatalf("expected client.HasCapability(%q) == true", CapabilityAgySSHConnectionEnv)
	}

	cur := version.Current()
	if IsStaleWelcome(welcome, cur.Version, cur.Commit) {
		t.Fatalf("expected current broker welcome not to be stale")
	}
	if client.IsStale(cur.Version, cur.Commit) {
		t.Fatalf("expected current broker client not to be stale")
	}

	status, err := QueryStatus(context.Background(), sockPath)
	if err != nil {
		t.Fatalf("QueryStatus: %v", err)
	}
	foundCap := false
	for _, c := range status.Capabilities {
		if c == CapabilityAgySSHConnectionEnv {
			foundCap = true
		}
	}
	if !foundCap {
		t.Fatalf("expected BrokerStatus to advertise %q, got %v", CapabilityAgySSHConnectionEnv, status.Capabilities)
	}

	// Unit matrix for IsStaleWelcome.
	legacyWelcome := &WelcomePayload{ProtocolVersion: ProtocolVersion, BinaryVersion: "v0.2.0", BinaryCommit: "aaaa111"}
	if !IsStaleWelcome(legacyWelcome, "dev-local", "") {
		t.Fatalf("expected welcome without %q to be stale even in dev-local", CapabilityAgySSHConnectionEnv)
	}
	sameCapsOldCommit := &WelcomePayload{
		ProtocolVersion: ProtocolVersion,
		BinaryVersion:   "v0.3.0",
		BinaryCommit:    "aaaa111",
		Capabilities:    CurrentCapabilities(),
	}
	if !IsStaleWelcome(sameCapsOldCommit, "v0.3.0", "bbbb222") {
		t.Fatalf("expected mismatched concrete commit to be stale")
	}
	if IsStaleWelcome(sameCapsOldCommit, "v0.3.0", "aaaa111") {
		t.Fatalf("expected matching concrete version+commit+capabilities not to be stale")
	}
	if !IsStaleWelcome(sameCapsOldCommit, "v0.3.1", "") {
		t.Fatalf("expected mismatched concrete version to be stale")
	}
	if IsStaleWelcome(sameCapsOldCommit, "dev-local", "") {
		t.Fatalf("expected dev-local build with empty commit not to mark capable broker stale")
	}
}

func TestLookPathInEnvForOSWindowsRejectsUNCAndADS(t *testing.T) {
	unsafeBins := []string{
		`\\attacker\share\codex.exe`,
		`//attacker/share/codex.exe`,
		`\/attacker\share\codex.exe`,
		`/\attacker/share/codex.exe`,
		`\\?\C:\tools\codex.exe`,
		`\\.\pipe\codex.exe`,
		`C:codex.exe`,
		`C:\tools\codex.exe:$DATA`,
		`C:\tools\CON.exe`,
		`C:\tools\codex`,
	}
	for _, bin := range unsafeBins {
		if _, err := lookPathInEnvForOS(bin, "", "windows"); err == nil {
			t.Fatalf("lookPathInEnvForOS(%q, windows) = nil, want fail-closed error", bin)
		}
	}

	// PATH containing only UNC/device/relative entries must never resolve.
	badPath := `\\attacker\share;\/attacker\share;/\attacker/share;relative\bin`
	if _, err := lookPathInEnvForOS("codex", badPath, "windows"); err == nil {
		t.Fatalf("expected unsafe Windows PATH entries to be rejected")
	}
}

func TestValidateEnvOverridesPerCLIAPIKeysAndGlobalSyncRejection(t *testing.T) {
	// Allowed per-CLI official API keys pass.
	if got, err := validateEnvOverrides("codex", []string{"OPENAI_API_KEY=sk-valid-openai-1234"}); err != nil || len(got) != 1 {
		t.Fatalf("codex OPENAI_API_KEY should be allowed, got (%v, %v)", got, err)
	}
	if got, err := validateEnvOverrides("omp", []string{
		"OPENAI_API_KEY=sk-valid-openai-1234",
		"ANTHROPIC_API_KEY=sk-ant-valid-1234",
		"MOONSHOT_API_KEY=sk-moon-valid-1234",
		"DEEPSEEK_API_KEY=sk-deep-valid-1234",
		"OPENROUTER_API_KEY=sk-or-valid-1234",
	}); err != nil || len(got) != 5 {
		t.Fatalf("omp official API keys should be allowed, got (%v, %v)", got, err)
	}
	if got, err := validateEnvOverrides("kimi-code", []string{"MOONSHOT_API_KEY=sk-moon-valid-1234"}); err != nil || len(got) != 1 {
		t.Fatalf("kimi-code MOONSHOT_API_KEY should be allowed, got (%v, %v)", got, err)
	}
	if got, err := validateEnvOverrides("opencode", []string{
		"OPENAI_API_KEY=sk-valid-openai-1234",
		"ANTHROPIC_API_KEY=sk-ant-valid-1234",
		"MOONSHOT_API_KEY=sk-moon-valid-1234",
		"DEEPSEEK_API_KEY=sk-deep-valid-1234",
		"OPENROUTER_API_KEY=sk-or-valid-1234",
		"DASHSCOPE_API_KEY=sk-dash-valid-1234",
	}); err != nil || len(got) != 6 {
		t.Fatalf("opencode official API keys should be allowed, got (%v, %v)", got, err)
	}
	if got, err := validateEnvOverrides("qwen-code", []string{
		"DASHSCOPE_API_KEY=sk-dash-valid-1234",
		"OPENAI_API_KEY=sk-valid-openai-1234",
	}); err != nil || len(got) != 2 {
		t.Fatalf("qwen-code official API keys should be allowed, got (%v, %v)", got, err)
	}

	// Cross-CLI injection and disallowed keys are hard-rejected.
	crossCases := []struct {
		cli string
		kv  string
	}{
		{"codex", "ANTHROPIC_API_KEY=sk-ant-valid-1234"},
		{"codex", "MOONSHOT_API_KEY=sk-moon-valid-1234"},
		{"agy", "OPENAI_API_KEY=sk-valid-openai-1234"},
		{"agy", "ANTHROPIC_API_KEY=sk-ant-valid-1234"},
		{"kimi-code", "OPENAI_API_KEY=sk-valid-openai-1234"},
		{"omp", "DASHSCOPE_API_KEY=sk-dash-valid-1234"},
		{"qwen-code", "ANTHROPIC_API_KEY=sk-ant-valid-1234"},
		{"qwen-code", "MOONSHOT_API_KEY=sk-moon-valid-1234"},
		{"opencode", "GEMINI_API_KEY=sk-gem-valid-1234"},
		{"opencode", "PATH=/evil"},
		{"qwen-code", "LD_PRELOAD=/evil.so"},
		{"codex", "PATH=/evil"},
		{"codex", "LD_PRELOAD=/evil.so"},
		{"codex", "OPENAI_API_KEY=short7"},
		{"codex", "OPENAI_API_KEY=sk-ctrl\n12345678"},
		{"codex", "OPENAI_API_KEY=" + strings.Repeat("a", 513)},
	}
	for _, tc := range crossCases {
		if _, err := validateEnvOverrides(tc.cli, []string{tc.kv}); err == nil {
			t.Fatalf("expected validateEnvOverrides(%q, %q) to be rejected", tc.cli, tc.kv)
		}
	}

	// API keys must NEVER be accepted into global syncableSpawnEnvKeys.
	if _, err := validateSyncableSpawnEnv([]string{"OPENAI_API_KEY=sk-valid-openai-1234"}); err == nil {
		t.Fatalf("validateSyncableSpawnEnv must reject OPENAI_API_KEY")
	}
	if collected := collectSyncableSpawnEnv([]string{"PATH=/usr/bin", "OPENAI_API_KEY=sk-valid-openai-1234"}); len(collected) != 1 || collected[0] != "PATH=/usr/bin" {
		t.Fatalf("collectSyncableSpawnEnv must ignore API keys, got %v", collected)
	}

	// Claude-specific provider profile env vars are strictly scoped to claude and validated.
	claudeValidEnv := []string{
		"ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic",
		"ANTHROPIC_AUTH_TOKEN=sk-mm-valid-123456",
		"ANTHROPIC_MODEL=MiniMax-M1",
		"ANTHROPIC_DEFAULT_SONNET_MODEL=claude-sonnet-4-5",
		"ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-5",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku-4-5",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
	}
	if got, err := validateEnvOverrides("claude", claudeValidEnv); err != nil || len(got) != len(claudeValidEnv) {
		t.Fatalf("expected valid claude profile env overrides allowed, got (%v, %v)", got, err)
	}
	// Reject Claude profile env vars on non-claude CLIs and reject unsafe values even on claude.
	for _, tc := range []struct {
		cli string
		kv  string
	}{
		{"codex", "ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic"},
		{"omp", "ANTHROPIC_AUTH_TOKEN=sk-mm-valid-123456"},
		{"opencode", "ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic"},
		{"agy", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"},
		{"claude", "ANTHROPIC_BASE_URL=http://insecure.example.com"},
		{"claude", "ANTHROPIC_BASE_URL=https://169.254.169.254/latest"},
		{"claude", "ANTHROPIC_BASE_URL=https://user:pass@api.anthropic.com"},
		{"claude", "ANTHROPIC_MODEL=bad model with spaces"},
		{"claude", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=yes"},
		{"claude", "OPENAI_API_KEY=sk-valid-openai-1234"},
	} {
		if _, err := validateEnvOverrides(tc.cli, []string{tc.kv}); err == nil {
			t.Fatalf("expected validateEnvOverrides(%q, %q) to be rejected", tc.cli, tc.kv)
		}
	}
	if _, err := validateSyncableSpawnEnv([]string{"ANTHROPIC_AUTH_TOKEN=sk-mm-valid-123456"}); err == nil {
		t.Fatalf("validateSyncableSpawnEnv must reject ANTHROPIC_AUTH_TOKEN")
	}
	if _, err := validateSyncableSpawnEnv([]string{"ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic"}); err == nil {
		t.Fatalf("validateSyncableSpawnEnv must reject ANTHROPIC_BASE_URL")
	}
}

func TestAllowlistClaudePerSessionArgsAndFailClosed(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	geminiDir := filepath.Join(root, ".gemini")
	projDir := filepath.Join(root, "project")
	extraDir := filepath.Join(root, "extra")
	for _, d := range []string{cfgDir, geminiDir, projDir, extraDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	fakeBin := writeFakeCLIWrapper(t, root, "fake-claude.sh")
	writeTestBrokerConfig(t, cfgDir, fakeBin, func(cfg *config.Config) {
		cfg.EnabledCLIs = []string{"agy", "codex", "omp", "kimi-code", "claude"}
		cfg.CLIPolicies["claude"] = config.CLIPolicy{
			BinaryPath:      fakeBin,
			AllowFullAccess: false,
		}
	})

	// 1. Valid fresh Claude session request resolves canonical ProcID, WorkDir, and exact args.
	spec, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
		AgentType:      "claude",
		SessionID:      "sess-123",
		ProjectPath:    projDir,
		Resume:         false,
		PermissionMode: protocol.PermissionModeWorkspaceWrite,
		AgentMode:      "default",
		Model:          "claude-sonnet-4-6",
		Effort:         "high",
		AdditionalDirs: []string{extraDir},
	})
	if err != nil {
		t.Fatalf("valid claude EnsureProcRequest failed: %v", err)
	}
	if spec.ProcID != "claude:sess-123" {
		t.Fatalf("ProcID = %q, want %q", spec.ProcID, "claude:sess-123")
	}
	if spec.WorkDir != projDir {
		t.Fatalf("WorkDir = %q, want %q", spec.WorkDir, projDir)
	}
	joined := strings.Join(spec.Args, " ")
	for _, want := range []string{
		"--permission-mode=acceptEdits",
		"--session-id=sess-123",
		"--model=claude-sonnet-4-6",
		"--effort=high",
		"--add-dir " + extraDir,
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected args to contain %q, got %v", want, spec.Args)
		}
	}

	// 2. Resume=true + read-only / plan produces --permission-mode=plan and --resume=<id>.
	resumeSpec, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
		ProcID:         ProcIDForSession("claude", "sess-123"),
		AgentType:      "claude",
		SessionID:      "sess-123",
		ProjectPath:    projDir,
		Resume:         true,
		PermissionMode: protocol.PermissionModeWorkspaceWrite,
		AgentMode:      "plan",
	})
	if err != nil {
		t.Fatalf("valid resume claude EnsureProcRequest failed: %v", err)
	}
	resumeJoined := strings.Join(resumeSpec.Args, " ")
	if !strings.Contains(resumeJoined, "--permission-mode=plan") || !strings.Contains(resumeJoined, "--resume=sess-123") {
		t.Fatalf("unexpected resume args: %v", resumeSpec.Args)
	}

	roSpec, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
		AgentType:      "claude",
		SessionID:      "sess-ro",
		ProjectPath:    projDir,
		PermissionMode: protocol.PermissionModeReadOnly,
	})
	if err != nil {
		t.Fatalf("valid read-only claude EnsureProcRequest failed: %v", err)
	}
	if !strings.Contains(strings.Join(roSpec.Args, " "), "--permission-mode=plan") {
		t.Fatalf("expected --permission-mode=plan for read-only, got %v", roSpec.Args)
	}

	// 3. Non-claude CLIs MUST reject any per-session launch field fail-closed (including whitespace-only).
	for _, cli := range []string{"agy", "codex", "omp", "kimi-code"} {
		badReqs := []EnsureProcRequest{
			{AgentType: cli, SessionID: "s1"},
			{AgentType: cli, SessionID: "   "},
			{AgentType: cli, ProjectPath: projDir},
			{AgentType: cli, ProjectPath: " "},
			{AgentType: cli, Resume: true},
			{AgentType: cli, PermissionMode: protocol.PermissionModeDefault},
			{AgentType: cli, AgentMode: "plan"},
			{AgentType: cli, Model: "claude-sonnet-4-6"},
			{AgentType: cli, Effort: "high"},
			{AgentType: cli, AdditionalDirs: []string{extraDir}},
		}
		for _, req := range badReqs {
			if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, req); err == nil {
				t.Fatalf("expected non-claude %q to reject per-session request %+v", cli, req)
			}
		}
	}

	// 4. Fail-closed rejections for invalid Claude fields, underscored modes, and policy violations.
	notADirFile := filepath.Join(root, "plain.txt")
	if err := os.WriteFile(notADirFile, []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	invalidClaudeReqs := []struct {
		name string
		req  EnsureProcRequest
	}{
		{"empty_session_id", EnsureProcRequest{AgentType: "claude", ProjectPath: projDir}},
		{"flag_session_id", EnsureProcRequest{AgentType: "claude", SessionID: "--evil", ProjectPath: projDir}},
		{"slash_session_id", EnsureProcRequest{AgentType: "claude", SessionID: "a/b", ProjectPath: projDir}},
		{"space_session_id", EnsureProcRequest{AgentType: "claude", SessionID: "a b", ProjectPath: projDir}},
		{"dotdot_session_id", EnsureProcRequest{AgentType: "claude", SessionID: "..", ProjectPath: projDir}},
		{"relative_project_path", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: "rel/dir"}},
		{"missing_project_path", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: filepath.Join(root, "nope")}},
		{"file_project_path", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: notADirFile}},
		{"app_data_dir_on_claude", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, AppDataDir: projDir}},
		{"full_access_disallowed", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, PermissionMode: protocol.PermissionModeFullAccess}},
		{"underscored_workspace_write", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, PermissionMode: "workspace_write"}},
		{"underscored_read_only", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, PermissionMode: "read_only"}},
		{"underscored_full_access", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, PermissionMode: "full_access"}},
		{"unknown_permission_mode", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, PermissionMode: "yolo"}},
		{"unknown_agent_mode", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, AgentMode: "evil"}},
		{"bad_model", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, Model: "--exec=bad"}},
		{"bad_effort", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, Effort: "ultra"}},
		{"relative_additional_dir", EnsureProcRequest{AgentType: "claude", SessionID: "s1", ProjectPath: projDir, AdditionalDirs: []string{"relative"}}},
		{"mismatched_proc_id", EnsureProcRequest{AgentType: "claude", ProcID: "claude:other", SessionID: "s1", ProjectPath: projDir}},
	}
	for _, tc := range invalidClaudeReqs {
		if _, err := resolveSpawnSpec(cfgDir, geminiDir, nil, tc.req); err == nil {
			t.Fatalf("expected invalid claude request %q (%+v) to be rejected", tc.name, tc.req)
		}
	}

	// 5. full-access succeeds once AllowFullAccess=true is explicitly enabled in config.yaml.
	writeTestBrokerConfig(t, cfgDir, fakeBin, func(cfg *config.Config) {
		cfg.EnabledCLIs = []string{"claude"}
		cfg.CLIPolicies["claude"] = config.CLIPolicy{
			BinaryPath:      fakeBin,
			AllowFullAccess: true,
		}
	})
	fullSpec, err := resolveSpawnSpec(cfgDir, geminiDir, nil, EnsureProcRequest{
		AgentType:      "claude",
		SessionID:      "s-full",
		ProjectPath:    projDir,
		PermissionMode: protocol.PermissionModeFullAccess,
	})
	if err != nil {
		t.Fatalf("expected full-access to succeed when AllowFullAccess=true, got %v", err)
	}
	if !strings.Contains(strings.Join(fullSpec.Args, " "), "--permission-mode=bypassPermissions") {
		t.Fatalf("expected --permission-mode=bypassPermissions, got %v", fullSpec.Args)
	}
}

func TestPrepareChildEnvClaudeHostKeyIsolation(t *testing.T) {
	baseEnv := []string{
		"PATH=/usr/bin",
		"ANTHROPIC_API_KEY=sk-host-official-secret",
		"ANTHROPIC_AUTH_TOKEN=sk-host-old-token",
		"ANTHROPIC_BASE_URL=https://stale.host.example",
		"ANTHROPIC_MODEL=claude-host-model",
		"ANTHROPIC_DEFAULT_SONNET_MODEL=sonnet-host",
		"ANTHROPIC_DEFAULT_OPUS_MODEL=opus-host",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL=haiku-host",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=0",
	}
	thirdParty := []string{
		"ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic",
		"ANTHROPIC_AUTH_TOKEN=sk-mm-profile-token-9999",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
	}

	got := prepareChildEnv("claude", baseEnv, thirdParty)
	envMap := make(map[string]string, len(got))
	for _, kv := range got {
		if idx := strings.IndexByte(kv, '='); idx > 0 {
			envMap[kv[:idx]] = kv[idx+1:]
		}
	}
	for _, strippedKey := range []string{
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL",
	} {
		if _, leaked := envMap[strippedKey]; leaked {
			t.Fatalf("host %s leaked into third-party claude child env: %v", strippedKey, got)
		}
	}
	if envMap["ANTHROPIC_BASE_URL"] != "https://api.minimaxi.com/anthropic" ||
		envMap["ANTHROPIC_AUTH_TOKEN"] != "sk-mm-profile-token-9999" ||
		envMap["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] != "1" {
		t.Fatalf("expected third-party overrides applied cleanly, got %v", envMap)
	}

	// Official profile (no ANTHROPIC_BASE_URL override) preserves host ANTHROPIC_API_KEY.
	official := prepareChildEnv("claude", []string{"PATH=/usr/bin", "ANTHROPIC_API_KEY=sk-host-official-secret"}, nil)
	foundHost := false
	for _, kv := range official {
		if kv == "ANTHROPIC_API_KEY=sk-host-official-secret" {
			foundHost = true
		}
	}
	if !foundHost {
		t.Fatalf("expected official claude profile to preserve host ANTHROPIC_API_KEY, got %v", official)
	}

	// End-to-end broker spawn verifies host ANTHROPIC_API_KEY never leaks into child process.
	t.Setenv("ANTHROPIC_API_KEY", "sk-host-live-secret-do-not-leak")
	t.Setenv("ANTHROPIC_MODEL", "claude-host-leaked")

	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	projDir := filepath.Join(root, "proj")
	for _, d := range []string{cfgDir, projDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	envDump := filepath.Join(root, "claude-broker-env.txt")
	cwdDump := filepath.Join(root, "claude-broker-cwd.txt")
	fakeClaude := filepath.Join(root, "fake-claude.sh")
	script := "#!/bin/sh\npwd > \"" + cwdDump + "\"\nenv > \"" + envDump + "\"\n" +
		"echo '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-iso\"}'\n" +
		"while IFS= read -r _; do echo '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}'; done\n"
	if err := os.WriteFile(fakeClaude, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestBrokerConfig(t, cfgDir, fakeClaude, func(cfg *config.Config) {
		cfg.EnabledCLIs = []string{"claude"}
		cfg.CLIPolicies["claude"] = config.CLIPolicy{BinaryPath: fakeClaude}
	})

	_, sock, _, stopSrv := startTestServer(t, Options{
		ConfigDir:  cfgDir,
		SocketPath: DefaultSocketPath(cfgDir),
		LockPath:   DefaultLockPath(cfgDir),
	})
	defer func() { _ = stopSrv() }()

	stdoutCh := make(chan []byte, 4)
	client, welcome, err := Dial(context.Background(), sock, ClientHandlers{
		OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
			stdoutCh <- append([]byte(nil), line...)
		},
	})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.Close() }()

	if !welcome.HasCapability(CapabilityClaudePerSession) {
		t.Fatalf("expected welcome to advertise %q, got %v", CapabilityClaudePerSession, welcome.Capabilities)
	}

	snap, err := client.EnsureProc(context.Background(), EnsureProcRequest{
		AgentType:    "claude",
		SessionID:    "s-iso",
		ProjectPath:  projDir,
		EnvOverrides: thirdParty,
	})
	if err != nil {
		t.Fatalf("EnsureProc(claude): %v", err)
	}
	if snap.ProcID != "claude:s-iso" {
		t.Fatalf("ProcID = %q, want %q", snap.ProcID, "claude:s-iso")
	}

	select {
	case <-stdoutCh:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for fake claude init frame")
	}

	dumpedEnv, err := os.ReadFile(envDump)
	if err != nil {
		t.Fatalf("read env dump: %v", err)
	}
	if strings.Contains(string(dumpedEnv), "ANTHROPIC_API_KEY=") || strings.Contains(string(dumpedEnv), "sk-host-live-secret") {
		t.Fatalf("host ANTHROPIC_API_KEY leaked through broker into claude child:\n%s", string(dumpedEnv))
	}
	if strings.Contains(string(dumpedEnv), "claude-host-leaked") {
		t.Fatalf("host ANTHROPIC_MODEL leaked through broker into claude child:\n%s", string(dumpedEnv))
	}
	if !strings.Contains(string(dumpedEnv), "ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic") {
		t.Fatalf("missing ANTHROPIC_BASE_URL override in claude child:\n%s", string(dumpedEnv))
	}
	dumpedCwd, err := os.ReadFile(cwdDump)
	if err != nil {
		t.Fatalf("read cwd dump: %v", err)
	}
	gotCwd, _ := filepath.EvalSymlinks(strings.TrimSpace(string(dumpedCwd)))
	wantCwd, _ := filepath.EvalSymlinks(projDir)
	if gotCwd != wantCwd {
		t.Fatalf("claude child cwd = %q, want %q", gotCwd, wantCwd)
	}
}
