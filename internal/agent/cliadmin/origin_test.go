package cliadmin

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestDetectInstallOriginMatrix(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX symlink fixture test")
	}

	home := t.TempDir()
	claudeSpec, _ := clidesc.LookupSpec("claude")
	ompSpec, _ := clidesc.LookupSpec("omp")
	codexSpec, _ := clidesc.LookupSpec("codex")
	kimiSpec, _ := clidesc.LookupSpec("kimi-code")
	opencodeSpec, _ := clidesc.LookupSpec("opencode")

	// 1. Native claude symlink (~/.local/bin/claude -> ~/.local/share/claude/versions/2.1.149)
	claudeVerDir := filepath.Join(home, ".local", "share", "claude", "versions")
	localBin := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(claudeVerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatal(err)
	}
	claudeTarget := filepath.Join(claudeVerDir, "2.1.149")
	_ = os.WriteFile(claudeTarget, []byte("#!/bin/sh\necho 2.1.149\n"), 0o755)
	claudeBin := filepath.Join(localBin, "claude")
	if err := os.Symlink(claudeTarget, claudeBin); err != nil {
		t.Fatal(err)
	}

	// 2. Native omp binary (~/.local/bin/omp)
	ompBin := filepath.Join(localBin, "omp")
	_ = os.WriteFile(ompBin, []byte("#!/bin/sh\necho 19.8.15\n"), 0o755)

	// 3. npm global codex symlink (-> ../lib/node_modules/@openai/codex/bin/codex.js)
	nvmBin := filepath.Join(home, ".nvm", "versions", "node", "v24.14.0", "bin")
	codexTargetDir := filepath.Join(home, ".nvm", "versions", "node", "v24.14.0", "lib", "node_modules", "@openai", "codex", "bin")
	_ = os.MkdirAll(nvmBin, 0o755)
	_ = os.MkdirAll(codexTargetDir, 0o755)
	codexTarget := filepath.Join(codexTargetDir, "codex.js")
	_ = os.WriteFile(codexTarget, []byte("#!/usr/bin/env node\n"), 0o755)
	codexBin := filepath.Join(nvmBin, "codex")
	if err := os.Symlink(codexTarget, codexBin); err != nil {
		t.Fatal(err)
	}
	npmBin := filepath.Join(nvmBin, "npm")
	_ = os.WriteFile(npmBin, []byte("#!/bin/sh\n"), 0o755)

	// 4. Native kimi binary (~/.kimi-code/bin/kimi)
	kimiBinDir := filepath.Join(home, ".kimi-code", "bin")
	_ = os.MkdirAll(kimiBinDir, 0o755)
	kimiBin := filepath.Join(kimiBinDir, "kimi")
	_ = os.WriteFile(kimiBin, []byte("#!/bin/sh\necho 2.10.0\n"), 0o755)

	// 5. Native opencode binary (~/.opencode/bin/opencode)
	opencodeBinDir := filepath.Join(home, ".opencode", "bin")
	_ = os.MkdirAll(opencodeBinDir, 0o755)
	opencodeBin := filepath.Join(opencodeBinDir, "opencode")
	_ = os.WriteFile(opencodeBin, []byte("#!/bin/sh\necho 2.6.7\n"), 0o755)

	// 6. Pinned custom binary
	customDir := filepath.Join(home, "custom-tools")
	_ = os.MkdirAll(customDir, 0o755)
	customCodex := filepath.Join(customDir, "codex")
	_ = os.WriteFile(customCodex, []byte("#!/bin/sh\necho 0.173.0\n"), 0o755)

	prereqs := map[string]protocol.MachinePrereqStatus{
		"npm": {Available: true, Path: npmBin},
	}
	env := []string{"PATH=" + localBin + ":" + nvmBin}

	if got := detectInstallOrigin(claudeSpec, claudeBin, "", prereqs, env, home, "darwin"); got != InstallOriginNativeSelfUpdate {
		t.Fatalf("claude native origin = %q, want %q", got, InstallOriginNativeSelfUpdate)
	}
	if got := detectInstallOrigin(ompSpec, ompBin, "", prereqs, env, home, "darwin"); got != InstallOriginNativeSelfUpdate {
		t.Fatalf("omp native origin = %q, want %q", got, InstallOriginNativeSelfUpdate)
	}
	if got := detectInstallOrigin(codexSpec, codexBin, "", prereqs, env, home, "darwin"); got != InstallOriginNPMGlobal {
		t.Fatalf("codex npm origin = %q, want %q", got, InstallOriginNPMGlobal)
	}
	if got := detectInstallOrigin(kimiSpec, kimiBin, "", prereqs, env, home, "darwin"); got != InstallOriginNativeInstaller {
		t.Fatalf("kimi native origin = %q, want %q", got, InstallOriginNativeInstaller)
	}
	if got := detectInstallOrigin(opencodeSpec, opencodeBin, "", prereqs, env, home, "darwin"); got != InstallOriginNativeInstaller {
		t.Fatalf("opencode native origin = %q, want %q", got, InstallOriginNativeInstaller)
	}
	if got := detectInstallOrigin(codexSpec, customCodex, customCodex, prereqs, env, home, "darwin"); got != InstallOriginPinnedCustom {
		t.Fatalf("pinned codex origin = %q, want %q", got, InstallOriginPinnedCustom)
	}
	if got := detectInstallOrigin(codexSpec, "/opt/homebrew/bin/codex", "", prereqs, env, home, "darwin"); got != InstallOriginHomebrew {
		t.Fatalf("homebrew codex origin = %q, want %q", got, InstallOriginHomebrew)
	}
	if got := detectInstallOrigin(codexSpec, "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js", "", prereqs, env, home, "darwin"); got != InstallOriginNPMGlobal {
		t.Fatalf("homebrew-node node_modules origin = %q, want %q", got, InstallOriginNPMGlobal)
	}
	if got := detectInstallOrigin(codexSpec, "/usr/local/share/uv/tools/foo/bin/codex", "", prereqs, env, home, "darwin"); got != InstallOriginUVTool {
		t.Fatalf("uv tools origin = %q, want %q", got, InstallOriginUVTool)
	}
	if got := detectInstallOrigin(codexSpec, "/opt/vendor/bin/codex", "", prereqs, env, home, "darwin"); got != InstallOriginUnknown {
		t.Fatalf("unknown origin = %q, want %q", got, InstallOriginUnknown)
	}
}

func TestAutoNativeUpdateExecutesSelfUpdateAndNeverCallsNPM(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}

	home := t.TempDir()
	localBin := filepath.Join(home, ".local", "bin")
	nvmBin := filepath.Join(home, ".nvm", "bin")
	_ = os.MkdirAll(localBin, 0o755)
	_ = os.MkdirAll(nvmBin, 0o755)

	npmCalledSentinel := filepath.Join(home, "npm-was-called")
	npmBin := writeFakeScript(t, nvmBin, "npm", `if [ "$1" = "--version" ]; then echo "10.9.1"; exit 0; fi; touch "`+npmCalledSentinel+`"; exit 1`)

	claudeVerFile := filepath.Join(home, "claude-ver.txt")
	_ = os.WriteFile(claudeVerFile, []byte("2.1.149 (Claude Code)\n"), 0o600)
	claudeArgsLog := filepath.Join(home, "claude-args.log")
	claudeBin := writeFakeScript(t, localBin, "claude", `
if [ "$1" = "--version" ]; then
  cat "`+claudeVerFile+`"
  exit 0
fi
printf '%s\n' "$*" >> "`+claudeArgsLog+`"
if [ "$1" = "update" ]; then
  echo "2.1.150 (Claude Code)" > "`+claudeVerFile+`"
  echo "Updated Claude Code to 2.1.150"
  exit 0
fi
exit 1
`)

	cacheDir := t.TempDir()
	seedCache := CLIUpdateCache{
		Version:   cliUpdateCacheVersion,
		UpdatedAt: time.Now().Unix(),
		Entries: map[string]CLIUpdateCacheEntry{
			"claude": {
				Registry:      "npm",
				Package:       "@anthropic-ai/claude-code",
				LatestVersion: "2.1.150",
				Status:        "ok",
				CheckedAt:     time.Now().Unix(),
			},
		},
	}
	rawCache, _ := json.Marshal(seedCache)
	_ = os.WriteFile(filepath.Join(cacheDir, cliUpdateCacheFileName), rawCache, 0o600)

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-native-update",
		HomeDir:                      home,
		CacheDir:                     cacheDir,
		DisableBackgroundUpdateCheck: true,
		BaseEnv: func() []string {
			return []string{"PATH=" + localBin + ":" + nvmBin + ":/usr/bin:/bin"}
		},
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			if tool == "npm" {
				return npmBin, true
			}
			return "", false
		},
		DiscoverCLIsFn: func(_ config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			return &protocol.DiscoverCLIBinariesResponse{
				OS: goruntime.GOOS,
				CLIs: []protocol.CLIBinaryDiscoveryItem{
					{CLI: "claude", DefaultBinaryName: "claude", AutoResolvedPath: claudeBin},
				},
			}, nil
		},
		VersionTimeout: 5 * time.Second,
		InstallTimeout: 15 * time.Second,
		EmitThrottle:   10 * time.Millisecond,
	})
	defer mgr.Shutdown()

	st, rpcErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus: %+v", rpcErr)
	}
	items := mapCLIItems(st.CLIs)
	if items["claude"].InstallOrigin != InstallOriginNativeSelfUpdate ||
		items["claude"].InstallStrategy != "auto_native" ||
		items["claude"].PackageManager != "native" {
		t.Fatalf("expected claude auto_native/native_self_update, got %+v", items["claude"])
	}

	startResp, rpcErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{
		CLI:    "claude",
		Action: "update",
	})
	if rpcErr != nil {
		t.Fatalf("StartInstall(claude update): %+v", rpcErr)
	}
	finalSnap := waitForJobStatus(t, mgr, startResp.Job.JobID, "succeeded", 5*time.Second)
	if !strings.Contains(finalSnap.Version, "2.1.150") {
		t.Fatalf("expected updated claude version 2.1.150, got %+v", finalSnap)
	}
	gotArgs, _ := os.ReadFile(claudeArgsLog)
	if strings.TrimSpace(string(gotArgs)) != "update" {
		t.Fatalf("expected claude invoked with [update], got %q", string(gotArgs))
	}
	if _, err := os.Stat(npmCalledSentinel); !os.IsNotExist(err) {
		t.Fatalf("npm must NEVER be called for native self-updating claude")
	}
}

func TestPostUpdateVersionVerificationFailsWhenActiveBinaryUnchanged(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}

	home := t.TempDir()
	binDir := filepath.Join(home, "bin")
	_ = os.MkdirAll(binDir, 0o755)
	npmBin := writeFakeScript(t, binDir, "npm", `if [ "$1" = "--version" ]; then echo "10.9.1"; exit 0; fi; echo "added 1 package"; exit 0`)
	codexBin := writeFakeScript(t, binDir, "codex", `echo "codex-cli 0.173.0"`)

	cacheDir := t.TempDir()
	seedCache := CLIUpdateCache{
		Version:   cliUpdateCacheVersion,
		UpdatedAt: time.Now().Unix(),
		Entries: map[string]CLIUpdateCacheEntry{
			"codex": {
				Registry:      "npm",
				Package:       "@openai/codex",
				LatestVersion: "0.180.0",
				Status:        "ok",
				CheckedAt:     time.Now().Unix(),
			},
		},
	}
	rawCache, _ := json.Marshal(seedCache)
	_ = os.WriteFile(filepath.Join(cacheDir, cliUpdateCacheFileName), rawCache, 0o600)

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-verify-fail",
		HomeDir:                      home,
		CacheDir:                     cacheDir,
		DisableBackgroundUpdateCheck: true,
		BaseEnv:                      func() []string { return []string{"PATH=" + binDir + ":/usr/bin:/bin"} },
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			if tool == "npm" {
				return npmBin, true
			}
			return "", false
		},
		DiscoverCLIsFn: func(_ config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			return &protocol.DiscoverCLIBinariesResponse{
				OS: goruntime.GOOS,
				CLIs: []protocol.CLIBinaryDiscoveryItem{
					{CLI: "codex", DefaultBinaryName: "codex", AutoResolvedPath: codexBin},
				},
			}, nil
		},
		VersionTimeout: 5 * time.Second,
		InstallTimeout: 15 * time.Second,
		EmitThrottle:   10 * time.Millisecond,
	})
	defer mgr.Shutdown()

	startResp, rpcErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{
		CLI:    "codex",
		Action: "update",
	})
	if rpcErr != nil {
		t.Fatalf("StartInstall: %+v", rpcErr)
	}
	snap := waitForJobStatus(t, mgr, startResp.Job.JobID, "failed", 5*time.Second)
	if !strings.Contains(snap.Error, "0.173.0") || !strings.Contains(snap.Error, "0.180.0") || !strings.Contains(snap.Error, "PATH shadowing") {
		t.Fatalf("expected clear version-unchanged failure message, got %q", snap.Error)
	}
}

func TestPathShadowingAndHomebrewDowngradeToGuidedCopy(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}

	home := t.TempDir()
	dirA := filepath.Join(home, "dirA")
	dirB := filepath.Join(home, "dirB")
	_ = os.MkdirAll(dirA, 0o755)
	_ = os.MkdirAll(dirB, 0o755)

	shadowedCodex := writeFakeScript(t, dirA, "codex", `echo "codex-cli 0.170.0"`)
	npmBin := writeFakeScript(t, dirB, "npm", `echo "10.9.1"`)

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-shadow",
		HomeDir:                      home,
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
		BaseEnv:                      func() []string { return []string{"PATH=" + dirA + ":" + dirB + ":/usr/bin:/bin"} },
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			if tool == "npm" {
				return npmBin, true
			}
			return "", false
		},
		DiscoverCLIsFn: func(_ config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			return &protocol.DiscoverCLIBinariesResponse{
				OS: goruntime.GOOS,
				CLIs: []protocol.CLIBinaryDiscoveryItem{
					{CLI: "codex", DefaultBinaryName: "codex", AutoResolvedPath: shadowedCodex},
				},
			}, nil
		},
	})
	defer mgr.Shutdown()

	st, rpcErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus: %+v", rpcErr)
	}
	codexItem := mapCLIItems(st.CLIs)["codex"]
	if codexItem.InstallStrategy != "guided_copy" || codexItem.ShadowedWarning == "" {
		t.Fatalf("expected shadowed codex downgraded to guided_copy with warning, got %+v", codexItem)
	}
	if _, err := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "codex", Action: "update"}); err == nil || err.Code != protocol.ErrNotSupported {
		t.Fatalf("expected shadowed codex StartInstall rejected with ERR_NOT_SUPPORTED, got %+v", err)
	}
}

func TestProbeBinaryVersionSeparatesStdoutAndStderrAndPrependsNodePATH(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}

	binDir := t.TempDir()
	nodeDir := t.TempDir()

	// Bug #4 regression: codex prints WARNING to stderr and version to stdout.
	fakeCodex := writeFakeScript(t, binDir, "codex", `
echo "WARNING: Operation not permitted (os error 1)" >&2
echo "codex-cli 0.173.0"
`)

	// Bug #6 regression: node CLI uses `#!/usr/bin/env node` when PATH lacks nodeDir.
	fakeNode := writeFakeScript(t, nodeDir, "node", `echo "codex-cli 0.199.0"`)
	fakeEnvNodeCLI := filepath.Join(binDir, "env-cli")
	if err := os.WriteFile(fakeEnvNodeCLI, []byte("#!/usr/bin/env node\nconsole.log('ignored')\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-probe-split",
		HomeDir:                      t.TempDir(),
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
		BaseEnv:                      func() []string { return []string{"PATH=/usr/bin:/bin"} },
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			if tool == "node" {
				return fakeNode, true
			}
			return "", false
		},
		VersionTimeout: 5 * time.Second,
	})
	defer mgr.Shutdown()

	gotCodex, err := mgr.probeBinaryVersionWithErr(context.Background(), fakeCodex)
	if err != nil {
		t.Fatalf("probeBinaryVersionWithErr(codex): %v", err)
	}
	if gotCodex != "codex-cli 0.173.0" {
		t.Fatalf("got codex version %q, want %q", gotCodex, "codex-cli 0.173.0")
	}

	gotEnvCLI, err := mgr.probeBinaryVersionWithErr(context.Background(), fakeEnvNodeCLI)
	if err != nil {
		t.Fatalf("probeBinaryVersionWithErr(env-cli): %v", err)
	}
	if gotEnvCLI != "codex-cli 0.199.0" {
		t.Fatalf("expected nodeDir prepended to PATH so env node resolves, got %q", gotEnvCLI)
	}
}

func TestResolveCompanionNetworkAndHubReadsCompanionJSONRejectsSymlinkAndLoadsConfig(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX symlink test")
	}

	// 1. Reads companion.json (NOT companion_prefs.json) and loads config.yaml into ConfigManager.
	hydraDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(hydraDir, "companion_prefs.json"), []byte(`{"update_proxy_url":"http://127.0.0.1:9999"}`), 0o600)
	_ = os.WriteFile(filepath.Join(hydraDir, "companion.json"), []byte(`{"pinned_hub_url":"https://hub.real.ts.net","update_proxy_url":"http://127.0.0.1:7890"}`), 0o600)
	cfgYAML := "hub_url: https://hub.fallback.ts.net\nmachine_id: m-1\nenabled_clis:\n  - codex\ncli_policies:\n  codex:\n    binary_path: /custom/bin/codex\n"
	_ = os.WriteFile(filepath.Join(hydraDir, "config.yaml"), []byte(cfgYAML), 0o600)

	netCfg, hubURL, cfgMgr := resolveCompanionNetworkAndHub(hydraDir)
	if hubURL != "https://hub.real.ts.net" {
		t.Fatalf("hubURL = %q, want https://hub.real.ts.net", hubURL)
	}
	if netCfg.Mode != updater.NetworkModeProxy || netCfg.ProxyURL != "http://127.0.0.1:7890" {
		t.Fatalf("netCfg = %+v, want proxy http://127.0.0.1:7890 from companion.json", netCfg)
	}
	if cfgMgr == nil {
		t.Fatalf("expected non-nil ConfigManager loaded from config.yaml")
	}
	snap := cfgMgr.SnapshotConfig()
	if snap.CLIPolicies["codex"].BinaryPath != "/custom/bin/codex" {
		t.Fatalf("expected config.yaml binary_path preserved, got %+v", snap.CLIPolicies["codex"])
	}

	// 2. Rejects symlinked hydraDir fail-closed.
	symParent := t.TempDir()
	symHydraDir := filepath.Join(symParent, "hydra-link")
	if err := os.Symlink(hydraDir, symHydraDir); err != nil {
		t.Fatal(err)
	}
	symNet, symHub, symCfgMgr := resolveCompanionNetworkAndHub(symHydraDir)
	if symNet.Mode != updater.NetworkModeDirect || symHub != "" || symCfgMgr != nil {
		t.Fatalf("expected symlinked hydraDir rejected fail-closed, got net=%+v hub=%q cfgMgr=%v", symNet, symHub, symCfgMgr)
	}
}

func TestDetectInstallOriginHomebrewNodeCoexistence(t *testing.T) {
	codexSpec, _ := clidesc.LookupSpec("codex")
	claudeSpec, _ := clidesc.LookupSpec("claude")

	// Apple Silicon Mac with Homebrew Node at /opt/homebrew/bin/npm.
	hbPrereqs := map[string]protocol.MachinePrereqStatus{
		"npm": {Available: true, Path: "/opt/homebrew/bin/npm"},
	}
	env := []string{"PATH=/opt/homebrew/bin:/usr/bin:/bin"}

	// Homebrew formula/cask CLIs sharing /opt/homebrew/bin with Homebrew npm MUST be classified as homebrew (NEVER npm_global!).
	for _, tc := range []struct {
		name string
		spec clidesc.CLISpec
		path string
		want string
	}{
		{name: "homebrew codex bin", spec: codexSpec, path: "/opt/homebrew/bin/codex", want: InstallOriginHomebrew},
		{name: "homebrew codex cellar", spec: codexSpec, path: "/opt/homebrew/Cellar/codex/0.173.0/bin/codex", want: InstallOriginHomebrew},
		{name: "homebrew claude cask", spec: claudeSpec, path: "/opt/homebrew/Caskroom/claude-code/2.1.149/claude", want: InstallOriginHomebrew},
		{name: "homebrew claude bin", spec: claudeSpec, path: "/opt/homebrew/bin/claude", want: InstallOriginHomebrew},
		{name: "homebrew-hosted npm global codex", spec: codexSpec, path: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js", want: InstallOriginNPMGlobal},
		{name: "homebrew-hosted npm global claude", spec: claudeSpec, path: "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js", want: InstallOriginNPMGlobal},
	} {
		if got := detectInstallOrigin(tc.spec, tc.path, "", hbPrereqs, env, "/Users/test", "darwin"); got != tc.want {
			t.Fatalf("%s: detectInstallOrigin(%q) = %q, want %q", tc.name, tc.path, got, tc.want)
		}
	}
}

func TestNormOriginPathWindowsPrependSafetyAndMinimalPATHShadowing(t *testing.T) {
	// MEDIUM-1: Windows path.Clean normalization (.., //, drive roots).
	for _, tc := range []struct {
		in   string
		want string
	}{
		{in: `C:\Users\Dev\..\Dev\AppData\Roaming\npm\\`, want: "c:/users/dev/appdata/roaming/npm"},
		{in: `C:\`, want: "c:/"},
		{in: `C:`, want: "c:/"},
		{in: `D:\Tools\bin\.\`, want: "d:/tools/bin"},
	} {
		if got := normOriginPath(tc.in, "windows"); got != tc.want {
			t.Fatalf("normOriginPath(%q, windows) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// LOW-3: prependPathsToEnv rejects control chars and PATH separator injection.
	env := prependPathsToEnv([]string{"PATH=/usr/bin:/bin"}, "darwin", "/opt/good/bin", "/evil:/injected", "/bad\nline", "/bad\x00nul")
	gotPath := envValueFromSlice(env, "PATH", "darwin")
	if gotPath != "/opt/good/bin:/usr/bin:/bin" {
		t.Fatalf("prependPathsToEnv did not sanitize injected dirs: got %q", gotPath)
	}

	// LOW-1: Minimal launchd PATH (neither activeDir nor targetDir in PATH) still warns on mismatch.
	codexSpec, _ := clidesc.LookupSpec("codex")
	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-min-path",
		GOOS:                         "darwin",
		HomeDir:                      "/Users/dev",
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
		BaseEnv:                      func() []string { return []string{"PATH=/usr/bin:/bin"} },
	})
	defer mgr.Shutdown()

	warn := mgr.detectPathShadowing(
		codexSpec,
		"/usr/local/bin/codex",
		"",
		"npm",
		map[string]protocol.MachinePrereqStatus{
			"npm": {Available: true, Path: "/Users/dev/.nvm/versions/node/v24.14.0/bin/npm"},
		},
	)
	if warn == "" {
		t.Fatalf("expected shadowed_warning under minimal launchd PATH when activeDir != npm targetDir")
	}

	// Regression: pnpm/npm script lifecycle injects npm_config_prefix=<local-pkg-dir> alongside
	// npm_lifecycle_event; npmGlobalBinDir must ignore it so co-located npm+codex are NOT falsely
	// flagged as shadowed, and buildInstallProcessEnv must strip lifecycle prefix vars.
	lifecycleEnv := []string{
		"PATH=/usr/bin:/bin",
		"npm_lifecycle_event=test",
		"npm_config_prefix=/Users/dev/repo/e2e",
		"NPM_CONFIG_PREFIX=/Users/dev/repo/e2e",
	}
	if got := npmGlobalBinDir("/tmp/test-bins/npm", lifecycleEnv, "darwin"); got != "/tmp/test-bins" {
		t.Fatalf("npmGlobalBinDir under lifecycle = %q, want /tmp/test-bins", got)
	}
	// Windows case-insensitive env lookup must also ignore npm_config_prefix / NPM_CONFIG_PREFIX inside lifecycle.
	winLifecycleEnv := []string{
		`APPDATA=C:\Users\dev\AppData\Roaming`,
		"npm_lifecycle_event=test",
		`npm_config_prefix=C:\repo\e2e`,
	}
	if got := npmGlobalBinDir(`C:\Program Files\nodejs\npm.cmd`, winLifecycleEnv, "windows"); got != filepath.Join(`C:\Users\dev\AppData\Roaming`, "npm") {
		t.Fatalf("npmGlobalBinDir windows under lifecycle = %q, want APPDATA/npm", got)
	}
	// Outside lifecycle, explicit npm_config_prefix is still respected.
	if got := npmGlobalBinDir("/usr/bin/npm", []string{"npm_config_prefix=/Users/dev/.npm-global"}, "darwin"); got != "/Users/dev/.npm-global/bin" {
		t.Fatalf("npmGlobalBinDir outside lifecycle = %q, want /Users/dev/.npm-global/bin", got)
	}

	mgrLifecycle := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-lifecycle",
		GOOS:                         "darwin",
		HomeDir:                      "/Users/dev",
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
		BaseEnv:                      func() []string { return lifecycleEnv },
	})
	defer mgrLifecycle.Shutdown()
	if warn := mgrLifecycle.detectPathShadowing(
		codexSpec,
		"/tmp/test-bins/codex",
		"",
		"npm",
		map[string]protocol.MachinePrereqStatus{
			"npm": {Available: true, Path: "/tmp/test-bins/npm"},
		},
	); warn != "" {
		t.Fatalf("expected no false shadowing under pnpm/npm lifecycle, got %q", warn)
	}
	installEnv := mgrLifecycle.buildInstallProcessEnv("npm", updater.NetworkConfig{Mode: updater.NetworkModeDirect}, false, "/tmp/test-bins")
	if v := envValueFromSlice(installEnv, "npm_config_prefix", "darwin"); v != "" {
		t.Fatalf("expected npm_config_prefix stripped from npm install env under lifecycle, got %q", v)
	}
}
