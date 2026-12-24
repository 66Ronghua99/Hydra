package fspolicy

import (
	"os"
	"path/filepath"
	"runtime"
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

func TestDefaultDeniedDirNamesSingleSegmentContract(t *testing.T) {
	for _, name := range DefaultDeniedDirNames() {
		if strings.ContainsAny(name, `/\`) {
			t.Fatalf("DefaultDeniedDirNames() must stay single-segment, found %q", name)
		}
		if !IsSensitiveDirName(name) {
			t.Fatalf("DefaultDeniedDirNames() entry %q must match IsSensitiveDirName", name)
		}
	}
}

func TestSymlinkAndGitMetadataUNCDeviceGuards(t *testing.T) {
	// 1. sanitizeSymlinkTarget: strips local \\?\X:\... only, rejects UNC/device/ADS/reserved.
	if got, ok := sanitizeSymlinkTarget(`\\?\C:\Users\alice\proj`, "windows"); !ok || got != `C:\Users\alice\proj` {
		t.Fatalf("sanitizeSymlinkTarget local extended path = (%q, %v), want (C:\\Users\\alice\\proj, true)", got, ok)
	}
	if got, ok := sanitizeSymlinkTarget(`../sub/file.txt`, "windows"); !ok || got != `../sub/file.txt` {
		t.Fatalf("sanitizeSymlinkTarget relative path = (%q, %v), want (../sub/file.txt, true)", got, ok)
	}
	for _, bad := range []string{
		"",
		`\\attacker\share\file`,
		`//attacker/share/file`,
		`\/attacker\share\file`,
		`/\attacker/share/file`,
		`\\?\UNC\attacker\share\file`,
		`\\?\Volume{1234}\file`,
		`\\.\pipe\evil`,
		`\??\C:\Windows\System32`,
		`/??/C:/Windows/System32`,
		`C:\repo\file:ads`,
		`\\?\C:\repo\file:ads`,
		`C:\repo\CON`,
		`\drive-less-root`,
		"bad\x00path",
	} {
		if got, ok := sanitizeSymlinkTarget(bad, "windows"); ok {
			t.Fatalf("sanitizeSymlinkTarget(%q, windows) unexpectedly allowed -> %q", bad, got)
		}
	}
	for _, badUnix := range []string{
		`\\attacker\share`,
		`//attacker/share`,
		`\/attacker\share`,
		`/\attacker/share`,
		`\??\evil`,
		"bad\x00path",
	} {
		if got, ok := sanitizeSymlinkTarget(badUnix, "linux"); ok {
			t.Fatalf("sanitizeSymlinkTarget(%q, linux) unexpectedly allowed -> %q", badUnix, got)
		}
	}

	// 2. walkSymlinkChain rejects symlink pointing to UNC-like //attacker/share without following.
	if runtime.GOOS != "windows" {
		dir := t.TempDir()
		link := filepath.Join(dir, "unc-link")
		if err := os.Symlink("//attacker/share/secret", link); err != nil {
			t.Fatalf("Symlink: %v", err)
		}
		if _, overflow := walkSymlinkChain(link, maxSymlinkHops); !overflow {
			t.Fatalf("expected walkSymlinkChain to fail closed on //attacker/share symlink")
		}
	}

	// 3. validateUntrustedGitPathTargetForOS rejects UNC/device/ADS/reserved while allowing "../..".
	if err := validateUntrustedGitPathTargetForOS("../..", "windows"); err != nil {
		t.Fatalf("expected relative commondir ../.. allowed on windows, got %v", err)
	}
	if err := validateUntrustedGitPathTargetForOS(`C:\Users\alice\repo\.git`, "windows"); err != nil {
		t.Fatalf("expected normal windows gitdir allowed, got %v", err)
	}
	for _, bad := range []string{
		"",
		`\\attacker\share\repo`,
		`//attacker/share/repo`,
		`\/attacker\share\repo`,
		`/\attacker/share/repo`,
		`\\?\UNC\attacker\share\repo`,
		`\\.\pipe\git`,
		`\??\C:\repo`,
		`C:\repo:ads`,
		`..\repo:ads`,
		`C:relative`,
		`\root-without-drive`,
		`..\CON\gitdir`,
		`..\dir.\gitdir`,
		"foo\x00bar",
	} {
		if err := validateUntrustedGitPathTargetForOS(bad, "windows"); err == nil {
			t.Fatalf("validateUntrustedGitPathTargetForOS(%q, windows) unexpectedly succeeded", bad)
		}
	}

	// 4. End-to-end validateGitDir rejects malicious UNC gitdir: and commondir targets before EvalSymlinks.
	base := t.TempDir()
	pol := New(Options{AllowedRoots: []string{base}})

	for _, payload := range []string{
		`\\attacker\share\evil.git`,
		`//attacker/share/evil.git`,
		`\/attacker\share\evil.git`,
	} {
		repo := filepath.Join(base, "repo-"+strings.NewReplacer(`\`, "_", `/`, "_").Replace(payload))
		if err := os.MkdirAll(repo, 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(filepath.Join(repo, ".git"), []byte("gitdir: "+payload+"\n"), 0o600); err != nil {
			t.Fatalf("WriteFile .git: %v", err)
		}
		if _, err := validateGitDir(repo, "", pol); err == nil {
			t.Fatalf("validateGitDir unexpectedly accepted malicious gitdir %q", payload)
		}
	}

	// Malicious commondir inside a normal .git directory must also be rejected.
	repoBadCommon := filepath.Join(base, "repo-bad-commondir")
	if err := os.MkdirAll(filepath.Join(repoBadCommon, ".git"), 0o755); err != nil {
		t.Fatalf("MkdirAll .git: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoBadCommon, ".git", "commondir"), []byte(`\\attacker\share\common`+"\n"), 0o600); err != nil {
		t.Fatalf("WriteFile commondir: %v", err)
	}
	if _, err := validateGitDir(repoBadCommon, "", pol); err == nil {
		t.Fatalf("validateGitDir unexpectedly accepted malicious UNC commondir")
	}
}

func TestResolveWindowsGitBinaryQuotedPATH(t *testing.T) {
	getenv := func(string) string { return "" }
	environ := []string{
		`Path=\\attacker\share;relative\bin;"C:\Custom Git\cmd";C:\Fallback\bin`,
	}
	var probed []string
	got, err := resolveWindowsGitBinary(getenv, environ, func(p string) bool {
		probed = append(probed, p)
		return strings.EqualFold(p, `C:\Custom Git\cmd\git.exe`)
	})
	if err != nil {
		t.Fatalf("resolveWindowsGitBinary: %v", err)
	}
	if got != `C:\Custom Git\cmd\git.exe` {
		t.Fatalf("got %q, want C:\\Custom Git\\cmd\\git.exe", got)
	}
	for _, p := range probed {
		if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "relative") {
			t.Fatalf("unsafe PATH candidate was probed: %q", p)
		}
	}
}
