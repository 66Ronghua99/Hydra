package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
)

func writeFakeExec(t *testing.T, p string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
	if err := os.WriteFile(p, []byte("#!/bin/sh\necho fake\n"), mode); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func TestDiscoverCLIBinariesSecurityAndSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix executable permission & symlink test")
	}
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	trustedBin := filepath.Join(base, "homebrew", "bin")
	nodeModBin := filepath.Join(base, "homebrew", "lib", "node_modules", "@openai", "codex", "bin")
	secondBin := filepath.Join(base, "local", "bin")
	poisonRepo := filepath.Join(homeDir, "evil-repo")
	poisonBin := filepath.Join(poisonRepo, "bin")
	fakeTempDir := filepath.Join(base, "fake-tmp")
	sshDir := filepath.Join(homeDir, ".ssh")

	for _, d := range []string{homeDir, trustedBin, nodeModBin, secondBin, poisonBin, fakeTempDir, sshDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// 1. Homebrew / npm global style symlink where resolved basename is codex.js (NOT codex!).
	codexTarget := filepath.Join(nodeModBin, "codex.js")
	writeFakeExec(t, codexTarget, 0o755)
	codexLink := filepath.Join(trustedBin, "codex")
	if err := os.Symlink(codexTarget, codexLink); err != nil {
		t.Fatalf("symlink codex: %v", err)
	}

	// 2. Non-whitelist executables must NEVER be discovered.
	writeFakeExec(t, filepath.Join(trustedBin, "bash"), 0o755)
	writeFakeExec(t, filepath.Join(trustedBin, "sh"), 0o755)
	writeFakeExec(t, filepath.Join(trustedBin, "python"), 0o755)
	writeFakeExec(t, filepath.Join(trustedBin, "evil"), 0o755)

	// 3. Directory named "omp" and non-executable "agy" must be rejected.
	if err := os.MkdirAll(filepath.Join(trustedBin, "omp"), 0o755); err != nil {
		t.Fatalf("mkdir omp dir: %v", err)
	}
	writeFakeExec(t, filepath.Join(trustedBin, "agy"), 0o644) // non-executable

	// 4. Valid kimi executable in secondBin + dangling symlink for agy in secondBin.
	kimiPath := filepath.Join(secondBin, "kimi")
	writeFakeExec(t, kimiPath, 0o755)
	if err := os.Symlink(filepath.Join(secondBin, "missing-target"), filepath.Join(secondBin, "agy")); err != nil {
		t.Fatalf("dangling symlink: %v", err)
	}

	// 5. Poisoned .git repo containing a fake codex executable MUST be rejected.
	if err := os.MkdirAll(filepath.Join(poisonRepo, ".git"), 0o755); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	writeFakeExec(t, filepath.Join(poisonBin, "codex"), 0o755)

	// 6. Fake temp dir and sensitive .ssh dir binaries MUST be rejected.
	writeFakeExec(t, filepath.Join(fakeTempDir, "codex"), 0o755)
	writeFakeExec(t, filepath.Join(sshDir, "codex"), 0o755)

	// 7. Custom local configured binary outside trusted dirs: reported as configured_binary_path
	//    but NOT injected into candidates.
	customCodex := filepath.Join(base, "custom", "my-codex")
	writeFakeExec(t, customCodex, 0o755)

	policy := fspolicy.New(fspolicy.Options{
		AllowedRoots: []string{base},
		HomeDir:      homeDir,
	})

	resp, err := DiscoverCLIBinaries(DiscoverCLIBinariesOptions{
		GOOS:                "darwin",
		HomeDir:             homeDir,
		TempDirs:            []string{fakeTempDir},
		SkipDefaultScanDirs: true,
		ExtraScanDirs: []DiscoverScanDir{
			{Dir: trustedBin, Source: "homebrew", FromPathEnv: true},
			{Dir: secondBin, Source: "local_bin", FromPathEnv: false},
			{Dir: poisonBin, Source: "path", FromPathEnv: false},
			{Dir: fakeTempDir, Source: "path", FromPathEnv: false},
			{Dir: sshDir, Source: "path", FromPathEnv: false},
		},
		FSPolicy: policy,
		ConfiguredPolicies: map[string]CLIPolicy{
			"codex": {BinaryPath: customCodex},
		},
	})
	if err != nil {
		t.Fatalf("DiscoverCLIBinaries: %v", err)
	}
	if len(resp.CLIs) != 7 {
		t.Fatalf("expected 7 supported CLIs, got %d", len(resp.CLIs))
	}

	byCLI := make(map[string]int)
	for i, item := range resp.CLIs {
		byCLI[item.CLI] = i
	}

	codexItem := resp.CLIs[byCLI["codex"]]
	if len(codexItem.Candidates) != 1 || codexItem.Candidates[0].Path != codexLink || !codexItem.Candidates[0].IsAutoDefault {
		t.Fatalf("expected ONLY npm/homebrew symlink %q as auto default candidate for codex, got %+v", codexLink, codexItem.Candidates)
	}
	if codexItem.AutoResolvedPath != codexLink {
		t.Fatalf("expected AutoResolvedPath=%q, got %q", codexLink, codexItem.AutoResolvedPath)
	}
	if codexItem.ConfiguredBinaryPath != customCodex || !codexItem.ConfiguredValid {
		t.Fatalf("expected custom configured binary reported truthfully without injecting into candidates: %+v", codexItem)
	}

	kimiItem := resp.CLIs[byCLI["kimi-code"]]
	if len(kimiItem.Candidates) != 1 || kimiItem.Candidates[0].Path != kimiPath {
		t.Fatalf("expected kimi candidate %q, got %+v", kimiPath, kimiItem.Candidates)
	}

	ompItem := resp.CLIs[byCLI["omp"]]
	if len(ompItem.Candidates) != 0 {
		t.Fatalf("expected 0 candidates for omp (directory must be rejected), got %+v", ompItem.Candidates)
	}

	agyItem := resp.CLIs[byCLI["agy"]]
	if len(agyItem.Candidates) != 0 {
		t.Fatalf("expected 0 candidates for agy (non-exec & dangling symlink rejected), got %+v", agyItem.Candidates)
	}
}

func TestDiscoverCLIBinariesWindowsPathValidation(t *testing.T) {
	// ValidateWindowsBinaryPath & matchesAllowedBinaryName reject UNC, ADS, and non-runnable extensions.
	badPaths := []string{
		`\\evil-server\share\codex.exe`,
		`C:\Tools\codex.exe:ads`,
		`C:\Tools\codex.sh`,
		`C:\Tools\codex`,
		`C:\Tools\codex.ps1`,
		`C:\Tools\bash.exe`,
	}
	for _, bp := range badPaths {
		if _, ok := validateCandidateBinary(bp, "codex", "windows", nil, nil, nil, func(string) bool { return true }); ok {
			t.Fatalf("expected Windows candidate %q to be rejected", bp)
		}
	}

	if !matchesAllowedBinaryName("CODEX.CMD", "codex", "windows") {
		t.Fatalf("expected case-insensitive match for CODEX.CMD on windows")
	}
	if !matchesAllowedBinaryName("kimi-code.exe", "kimi-code", "windows") {
		t.Fatalf("expected kimi-code.exe allowed on windows")
	}
	if matchesAllowedBinaryName("codex.js", "codex", "windows") {
		t.Fatalf("expected codex.js rejected as entry basename on windows")
	}
}

func TestSavePreservingYAMLPreservesUnknownKeysAndCreatesBackup(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "config.yaml")
	rootA := filepath.Join(tmp, "rootA")
	rootB := filepath.Join(tmp, "rootB")
	_ = os.MkdirAll(rootA, 0o755)
	_ = os.MkdirAll(rootB, 0o755)

	origContent := `# Top-level operator comment
hub_url: https://hub.example.ts.net
machine_id: m-persist-1
machine_name: OldBox
owner_pubkey: ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
mode: control
allowed_roots:
  - ` + rootA + `
enabled_clis:
  - codex
custom_future_field: keep_this_verbatim
custom_nested:
  alpha: 42
`
	if err := os.WriteFile(cfgPath, []byte(origContent), 0o600); err != nil {
		t.Fatalf("write initial config.yaml: %v", err)
	}

	loaded, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	updated := Clone(loaded)
	updated.MachineName = "NewBox"
	updated.AllowedRoots = []string{rootB}
	updated.EnabledCLIs = []string{"codex", "agy"}
	updated.CLIPolicies["codex"] = CLIPolicy{
		DefaultPermission: "workspace-write",
		AllowFullAccess:   false,
		AllowedModels:     []string{"gpt-5"},
	}

	backupCreated, err := SavePreservingYAML(cfgPath, updated, []string{"machine_name", "allowed_roots", "enabled_clis", "cli_policies"})
	if err != nil {
		t.Fatalf("SavePreservingYAML: %v", err)
	}
	if !backupCreated {
		t.Fatalf("expected backupCreated=true")
	}

	// Verify .bak matches original verbatim and has 0600 on Unix.
	bakBytes, err := os.ReadFile(cfgPath + ".bak")
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	if string(bakBytes) != origContent {
		t.Fatalf("backup content mismatch")
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(cfgPath + ".bak"); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 backup perm, got %v err=%v", info.Mode().Perm(), err)
		}
		if info, err := os.Stat(cfgPath); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 config perm, got %v err=%v", info.Mode().Perm(), err)
		}
	}

	// Verify unknown YAML fields & comment preserved.
	newRaw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read updated config.yaml: %v", err)
	}
	for _, want := range []string{"# Top-level operator comment", "custom_future_field: keep_this_verbatim", "alpha: 42"} {
		if !strings.Contains(string(newRaw), want) {
			t.Fatalf("updated config.yaml lost %q:\n%s", want, string(newRaw))
		}
	}

	// Verify Load round-trip sees all updated values.
	reloaded, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load reloaded: %v", err)
	}
	if reloaded.MachineName != "NewBox" || len(reloaded.AllowedRoots) != 1 || reloaded.AllowedRoots[0] != rootB {
		t.Fatalf("reloaded mismatch: %+v", reloaded)
	}
	if reloaded.CLIPolicies["codex"].AllowFullAccess || reloaded.CLIPolicies["codex"].DefaultPermission != "workspace-write" {
		t.Fatalf("reloaded cli_policies mismatch: %+v", reloaded.CLIPolicies["codex"])
	}

	// Refuse symlink config.yaml.
	if runtime.GOOS != "windows" {
		symCfg := filepath.Join(tmp, "sym-config.yaml")
		if err := os.Symlink(cfgPath, symCfg); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if _, err := SavePreservingYAML(symCfg, updated, []string{"machine_name"}); err == nil {
			t.Fatalf("expected SavePreservingYAML to refuse symlink config file")
		}
	}
}

func TestOpenCodeBinDiscoveryAndSensitivePaths(t *testing.T) {
	home := t.TempDir()
	// 1. IsSensitivePath must block OpenCode and Qwen credential/data directories.
	for _, sensitive := range []string{
		filepath.Join(home, ".local", "share", "opencode", "opencode.db"),
		filepath.Join(home, ".local", "share", "opencode", "auth.json"),
		filepath.Join(home, ".config", "opencode", "opencode.json"),
		filepath.Join(home, "AppData", "Local", "opencode", "opencode.db"),
		filepath.Join(home, "AppData", "Roaming", "opencode", "auth.json"),
		filepath.Join(home, ".qwen", "oauth_creds.json"),
	} {
		if !fspolicy.IsSensitivePath(sensitive) {
			t.Fatalf("expected fspolicy.IsSensitivePath(%q) == true", sensitive)
		}
	}

	// 2. ~/.opencode/bin is included in default trusted scan dirs and discovers opencode.
	if runtime.GOOS == "windows" {
		return
	}
	fakeHome := t.TempDir()
	opencodeBinDir := filepath.Join(fakeHome, ".opencode", "bin")
	if err := os.MkdirAll(opencodeBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	opencodeBin := filepath.Join(opencodeBinDir, "opencode")
	if err := os.WriteFile(opencodeBin, []byte("#!/bin/sh\necho opencode 2.6.7\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Use empty TempDirs so t.TempDir() isn't filtered out as /tmp during this unit test.
	resp, err := DiscoverCLIBinaries(DiscoverCLIBinariesOptions{
		CLI:      "opencode",
		GOOS:     "linux",
		HomeDir:  fakeHome,
		PathEnv:  "",
		TempDirs: []string{"/nonexistent-tmp-sentinel"},
		EnvLookup: func(string) string {
			return ""
		},
	})
	if err != nil {
		t.Fatalf("DiscoverCLIBinaries(opencode) error: %v", err)
	}
	if len(resp.CLIs) != 1 || len(resp.CLIs[0].Candidates) == 0 {
		t.Fatalf("expected ~/.opencode/bin/opencode to be discovered, got %+v", resp.CLIs)
	}
	found := false
	for _, c := range resp.CLIs[0].Candidates {
		if c.Path == opencodeBin {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected %q in candidates, got %+v", opencodeBin, resp.CLIs[0].Candidates)
	}

	// 3. DiscoverPrereqBinary supports "node".
	nodeDir := filepath.Join(fakeHome, ".local", "bin")
	if err := os.MkdirAll(nodeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	nodeBin := filepath.Join(nodeDir, "node")
	if err := os.WriteFile(nodeBin, []byte("#!/bin/sh\necho v20.11.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	gotNode, ok := DiscoverPrereqBinary("node", DiscoverPrereqOptions{
		GOOS:     "linux",
		HomeDir:  fakeHome,
		PathEnv:  nodeDir,
		TempDirs: []string{"/nonexistent-tmp-sentinel"},
		EnvLookup: func(string) string {
			return ""
		},
	})
	if !ok || gotNode != nodeBin {
		t.Fatalf("DiscoverPrereqBinary(node) = (%q, %v), want (%q, true)", gotNode, ok, nodeBin)
	}
}
