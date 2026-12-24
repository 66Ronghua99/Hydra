package fspolicy

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestWindowsSensitivePathsAndGlobs(t *testing.T) {
	// Verify Windows system hard-deny paths resolve from env and defaults.
	sysPaths := windowsSystemHardDenyPaths(func(k string) string {
		switch k {
		case "SystemRoot":
			return `D:\Windows`
		case "ProgramData":
			return `E:\ProgramData`
		default:
			return ""
		}
	})
	wantSys := []string{`D:\Windows`, `E:\ProgramData\Microsoft\Crypto`, `E:\ProgramData\ssh`}
	if len(sysPaths) != len(wantSys) {
		t.Fatalf("windowsSystemHardDenyPaths = %v, want %v", sysPaths, wantSys)
	}
	for i, w := range wantSys {
		if sysPaths[i] != w {
			t.Fatalf("sysPaths[%d] = %q, want %q", i, sysPaths[i], w)
		}
	}

	// Verify defaults when env vars are empty.
	defPaths := windowsSystemHardDenyPaths(func(string) string { return "" })
	if defPaths[0] != `C:\Windows` || defPaths[1] != `C:\ProgramData\Microsoft\Crypto` || defPaths[2] != `C:\ProgramData\ssh` {
		t.Fatalf("unexpected default windows system hard deny paths: %v", defPaths)
	}

	// Verify home-relative Windows credential directories are built into hardDenyPaths.
	home := filepath.Join(t.TempDir(), "winhome")
	pol := New(Options{
		AllowedRoots: []string{home},
		HomeDir:      home,
	})
	deniedHomeRel := []string{
		"AppData/Roaming/Microsoft/Credentials/blob",
		"AppData/Roaming/Microsoft/Protect/key",
		"AppData/Roaming/Microsoft/Vault/item",
		"AppData/Local/Microsoft/Credentials/blob",
		"AppData/Local/Microsoft/Vault/item",
		"AppData/Roaming/gnupg/secring.gpg",
		"AppData/Roaming/GitHub CLI/hosts.yml",
		"AppData/Roaming/gcloud/credentials.db",
		".hydra/machine.key",
		".ssh/id_ed25519",
		".codex/auth.json",
		".gemini/antigravity-cli/token.json",
		".claude/settings.json",
		".omp/agent/auth.json",
		".kimi-code/config.toml",
		".aws/credentials",
		".kube/config",
		".docker/config.json",
		".azure/accessTokens.json",
	}
	for _, rel := range deniedHomeRel {
		target := filepath.Join(home, filepath.FromSlash(rel))
		if !pol.IsHostHardDenied(target) {
			t.Fatalf("expected Windows sensitive home path %q to be hard-denied", rel)
		}
	}

	// Verify NTUSER.DAT* and backslash-separated multi-segment secret globs are matched.
	matcher := compileSecretMatcher(DefaultSecretDenyGlobs(), true)
	for _, secret := range []string{
		"NTUSER.DAT",
		"ntuser.dat.LOG1",
		`sub\NTUSER.DAT.LOG2`,
		`.git\config`,
		`dir\.env.local`,
	} {
		if !matcher.matchRelPath(secret) {
			t.Fatalf("expected secret matcher to match %q", secret)
		}
	}
}

func TestSafeGitWindowsEnvAndArgs(t *testing.T) {
	winEnv := safeGitEnvForOS([]string{
		"PATH=C:\\Windows\\System32",
		"GIT_ASKPASS=C:\\evil.exe",
		"GCM_INTERACTIVE=always",
		"GIT_TERMINAL_PROMPT=1",
		"KEEP=1",
	}, "windows")
	envMap := make(map[string]string, len(winEnv))
	for _, kv := range winEnv {
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[k] = v
		}
	}
	if envMap["GIT_TERMINAL_PROMPT"] != "0" {
		t.Fatalf("expected GIT_TERMINAL_PROMPT=0, got %q", envMap["GIT_TERMINAL_PROMPT"])
	}
	if envMap["GCM_INTERACTIVE"] != "never" {
		t.Fatalf("expected GCM_INTERACTIVE=never, got %q", envMap["GCM_INTERACTIVE"])
	}
	if envMap["GIT_ASKPASS"] != "" {
		t.Fatalf("expected empty GIT_ASKPASS on windows, got %q", envMap["GIT_ASKPASS"])
	}
	if envMap["KEEP"] != "1" {
		t.Fatalf("expected KEEP=1 preserved")
	}

	winArgs := strings.Join(safeGitArgsForOS("windows", "status"), " ")
	if !strings.Contains(winArgs, "-c core.hooksPath=NUL") {
		t.Fatalf("expected Windows safe git args to use core.hooksPath=NUL, got %q", winArgs)
	}
	unixArgs := strings.Join(safeGitArgsForOS("linux", "status"), " ")
	if !strings.Contains(unixArgs, "-c core.hooksPath=/dev/null") {
		t.Fatalf("expected Unix safe git args to use core.hooksPath=/dev/null, got %q", unixArgs)
	}
}
