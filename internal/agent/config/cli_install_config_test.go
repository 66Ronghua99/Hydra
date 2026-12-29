package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestBuildCLIInstallProxyEnvIgnoresApplyToRuntimes(t *testing.T) {
	netCfg := updater.NetworkConfig{
		Mode:            updater.NetworkModeProxy,
		ProxyURL:        "http://alice:s3cr3t@127.0.0.1:7890",
		NoProxy:         "internal.corp, 10.0.0.0/8",
		ApplyToRuntimes: false,
	}
	hubURL := "https://hub.example.ts.net:443"

	if rtEnv := BuildRuntimeProxyEnv(netCfg, hubURL); len(rtEnv) != 0 {
		t.Fatalf("expected BuildRuntimeProxyEnv empty when ApplyToRuntimes=false, got %v", rtEnv)
	}

	env := BuildCLIInstallProxyEnv(netCfg, hubURL)
	if len(env) != 8 {
		t.Fatalf("expected 8 proxy env vars, got %d (%v)", len(env), env)
	}
	kv := make(map[string]string, len(env))
	for _, entry := range env {
		parts := strings.SplitN(entry, "=", 2)
		if len(parts) == 2 {
			kv[parts[0]] = parts[1]
		}
	}
	for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		if kv[key] != "http://alice:s3cr3t@127.0.0.1:7890" {
			t.Fatalf("%s = %q, want proxy URL", key, kv[key])
		}
	}
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		for _, want := range []string{"127.0.0.1", "localhost", "::1", "hub.example.ts.net", "internal.corp", "10.0.0.0/8"} {
			if !strings.Contains(kv[key], want) {
				t.Fatalf("%s = %q missing %q", key, kv[key], want)
			}
		}
	}

	// Direct mode or invalid proxy URL returns nil.
	if env := BuildCLIInstallProxyEnv(updater.NetworkConfig{Mode: updater.NetworkModeDirect}, hubURL); len(env) != 0 {
		t.Fatalf("expected nil for direct mode, got %v", env)
	}
	if env := BuildCLIInstallProxyEnv(updater.NetworkConfig{Mode: updater.NetworkModeProxy, ProxyURL: "ftp://bad:21"}, hubURL); len(env) != 0 {
		t.Fatalf("expected nil for invalid proxy scheme, got %v", env)
	}
}

func TestDiscoverPrereqBinaryAndTestBinDirHook(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable bit test")
	}

	// Create two temp directories: one designated via HYDRA_CLI_INSTALL_TEST_BIN_DIR
	// and one unrelated /tmp directory that must stay rejected.
	testBinDir := t.TempDir()
	otherTmpDir := t.TempDir()

	writeExec := func(dir, name string, mode os.FileMode) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\necho ok\n"), mode); err != nil {
			t.Fatal(err)
		}
		return p
	}

	npmInTest := writeExec(testBinDir, "npm", 0o755)
	uvInTest := writeExec(testBinDir, "uv", 0o755)
	codexInTest := writeExec(testBinDir, "codex", 0o755)
	_ = writeExec(testBinDir, "arbitrary-tool", 0o755)
	_ = writeExec(testBinDir, "git", 0o644) // non-executable must be rejected
	_ = writeExec(otherTmpDir, "npm", 0o755)
	_ = writeExec(otherTmpDir, "codex", 0o755)

	// 1. Without HYDRA_CLI_INSTALL_TEST_BIN_DIR, temp dirs are strictly rejected.
	envEmpty := func(k string) string {
		if k == "PATH" {
			return testBinDir + ":" + otherTmpDir
		}
		return ""
	}
	if p, ok := DiscoverPrereqBinary("npm", DiscoverPrereqOptions{
		GOOS:                runtime.GOOS,
		HomeDir:             t.TempDir(),
		EnvLookup:           envEmpty,
		SkipDefaultScanDirs: true,
		ExtraScanDirs:       []DiscoverScanDir{{Dir: testBinDir, Source: "path"}, {Dir: otherTmpDir, Source: "path"}},
	}); ok {
		t.Fatalf("expected /tmp npm rejected without test env hook, got %q", p)
	}

	// 2. With HYDRA_CLI_INSTALL_TEST_BIN_DIR set to testBinDir:
	envWithHook := func(k string) string {
		if k == EnvCLIInstallTestBinDir {
			return testBinDir
		}
		return ""
	}
	if p, ok := DiscoverPrereqBinary("npm", DiscoverPrereqOptions{
		GOOS:                runtime.GOOS,
		HomeDir:             t.TempDir(),
		EnvLookup:           envWithHook,
		SkipDefaultScanDirs: true,
	}); !ok || p != npmInTest {
		t.Fatalf("expected npm=%q from test bin dir, got ok=%v path=%q", npmInTest, ok, p)
	}
	if p, ok := DiscoverPrereqBinary("uv", DiscoverPrereqOptions{
		GOOS:                runtime.GOOS,
		HomeDir:             t.TempDir(),
		EnvLookup:           envWithHook,
		SkipDefaultScanDirs: true,
	}); !ok || p != uvInTest {
		t.Fatalf("expected uv=%q from test bin dir, got ok=%v path=%q", uvInTest, ok, p)
	}
	// Non-executable git in testBinDir is still rejected.
	if p, ok := DiscoverPrereqBinary("git", DiscoverPrereqOptions{
		GOOS:                runtime.GOOS,
		HomeDir:             t.TempDir(),
		EnvLookup:           envWithHook,
		SkipDefaultScanDirs: true,
	}); ok {
		t.Fatalf("expected non-executable git rejected even in test bin dir, got %q", p)
	}
	// Unknown tool name is still rejected.
	if p, ok := DiscoverPrereqBinary("arbitrary-tool", DiscoverPrereqOptions{
		GOOS:                runtime.GOOS,
		HomeDir:             t.TempDir(),
		EnvLookup:           envWithHook,
		SkipDefaultScanDirs: true,
	}); ok {
		t.Fatalf("expected non-whitelisted prereq rejected, got %q", p)
	}
	// DiscoverCLIBinaries also discovers codex from testBinDir while still rejecting otherTmpDir.
	resp, err := DiscoverCLIBinaries(DiscoverCLIBinariesOptions{
		CLI:                 "codex",
		GOOS:                runtime.GOOS,
		HomeDir:             t.TempDir(),
		EnvLookup:           envWithHook,
		SkipDefaultScanDirs: true,
		ExtraScanDirs:       []DiscoverScanDir{{Dir: otherTmpDir, Source: "path"}},
	})
	if err != nil {
		t.Fatalf("DiscoverCLIBinaries: %v", err)
	}
	if len(resp.CLIs) != 1 || resp.CLIs[0].AutoResolvedPath != codexInTest || len(resp.CLIs[0].Candidates) != 1 {
		t.Fatalf("unexpected codex discovery with testBinDir hook: %+v", resp.CLIs)
	}

	// Windows prereq whitelist check.
	if names := allowedBinaryNamesForPrereq("npm", "windows"); len(names) != 2 || names[0] != "npm.cmd" {
		t.Fatalf("unexpected windows npm names: %v", names)
	}
	if names := allowedBinaryNamesForPrereq("uv", "windows"); len(names) != 1 || names[0] != "uv.exe" {
		t.Fatalf("unexpected windows uv names: %v", names)
	}
	if names := allowedBinaryNamesForPrereq("git", "windows"); len(names) != 1 || names[0] != "git.exe" {
		t.Fatalf("unexpected windows git names: %v", names)
	}
}
