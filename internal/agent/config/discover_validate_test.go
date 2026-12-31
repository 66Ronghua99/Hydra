package config

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
)

func TestPrepareDiscoverContextWindowsPrereqDirs(t *testing.T) {
	// Ensure POSIX filepath.Abs on synthetic Windows drive paths does not inherit
	// a parent worktree path containing ".hydra" (a sensitive dir name).
	t.Chdir(t.TempDir())

	envLookup := func(k string) string {
		if k == "ProgramFiles" {
			return `C:\Program Files`
		}
		return ""
	}

	cliCtx := prepareDiscoverContext(discoverEnvOptions{
		goos:                     "windows",
		homeDir:                  `C:\Users\dev`,
		envLookup:                envLookup,
		tempDirs:                 []string{`C:\Temp`},
		includeWindowsPrereqDirs: false,
	})
	prereqCtx := prepareDiscoverContext(discoverEnvOptions{
		goos:                     "windows",
		homeDir:                  `C:\Users\dev`,
		envLookup:                envLookup,
		tempDirs:                 []string{`C:\Temp`},
		includeWindowsPrereqDirs: true,
	})

	hasDir := func(dirs []DiscoverScanDir, want string) bool {
		wantKey := candidateDedupKey(want, "windows")
		for _, sd := range dirs {
			if candidateDedupKey(sd.Dir, "windows") == wantKey {
				return true
			}
		}
		return false
	}

	nodeDir := filepath.Join(`C:\Program Files`, "nodejs")
	gitDir := filepath.Join(`C:\Program Files`, "Git", "cmd")
	if hasDir(cliCtx.scanDirs, nodeDir) || hasDir(cliCtx.scanDirs, gitDir) {
		t.Fatalf("CLI discovery context should not include Windows prereq dirs, got %+v", cliCtx.scanDirs)
	}
	if !hasDir(prereqCtx.scanDirs, nodeDir) || !hasDir(prereqCtx.scanDirs, gitDir) {
		t.Fatalf("prereq discovery context missing Windows nodejs/Git dirs: %+v", prereqCtx.scanDirs)
	}
}

func TestExpandAndDedupePathsRootSeparatorHandling(t *testing.T) {
	sep := string(filepath.Separator)
	gotSkipRoot := expandAndDedupePaths([]string{sep, "/tmp", "/tmp"}, "linux", true)
	for _, p := range gotSkipRoot {
		if p == sep {
			t.Fatalf("expected root separator %q to be skipped when skipRootSeparator=true", sep)
		}
	}

	gotKeepRoot := expandAndDedupePaths([]string{sep, "/usr/local"}, "linux", false)
	foundRoot := false
	for _, p := range gotKeepRoot {
		if p == sep {
			foundRoot = true
		}
	}
	if !foundRoot {
		t.Fatalf("expected root separator %q to be retained when skipRootSeparator=false, got %v", sep, gotKeepRoot)
	}
}

func TestValidateVettedVsConfiguredBinaryParity(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable & symlink fixture test")
	}

	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	repoDir := filepath.Join(homeDir, "repo")
	repoBin := filepath.Join(repoDir, "bin")
	trustedBin := filepath.Join(base, "trusted", "bin")
	fakeTmp := filepath.Join(base, "tmp")

	for _, d := range []string{homeDir, filepath.Join(repoDir, ".git"), repoBin, trustedBin, fakeTmp} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// Custom-named binary inside a .git repo:
	// - validateVettedBinary MUST reject (fails both basename allowlist and .git ancestor check).
	// - validateConfiguredBinary MUST allow (explicitly configured custom path skips basename and .git checks).
	customInRepo := filepath.Join(repoBin, "my-custom-codex")
	writeFakeExec(t, customInRepo, 0o755)
	namedInRepo := filepath.Join(repoBin, "codex")
	writeFakeExec(t, namedInRepo, 0o755)

	// Symlink from trusted dir escaping into fakeTmp MUST be rejected by BOTH.
	tmpTarget := filepath.Join(fakeTmp, "codex-real")
	writeFakeExec(t, tmpTarget, 0o755)
	escapedLink := filepath.Join(trustedBin, "codex")
	if err := os.Symlink(tmpTarget, escapedLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	policy := fspolicy.New(fspolicy.Options{AllowedRoots: []string{base}, HomeDir: homeDir})
	tempDirs := resolveTempDirPrefixes([]string{fakeTmp}, runtime.GOOS)
	stopRoots := buildTrustedPackageRoots(homeDir, runtime.GOOS, func(string) string { return "" })
	isRunnable := func(p string) bool {
		info, err := os.Stat(p)
		return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
	}

	if _, ok := validateVettedBinary(customInRepo, []string{"codex"}, homeDir, runtime.GOOS, tempDirs, nil, stopRoots, policy, isRunnable); ok {
		t.Fatalf("expected validateVettedBinary to reject non-allowlisted basename in .git repo")
	}
	if _, ok := validateVettedBinary(namedInRepo, []string{"codex"}, homeDir, runtime.GOOS, tempDirs, nil, stopRoots, policy, isRunnable); ok {
		t.Fatalf("expected validateVettedBinary to reject binary inside .git repo")
	}
	if !validateConfiguredBinary(customInRepo, homeDir, runtime.GOOS, tempDirs, nil, policy, isRunnable) {
		t.Fatalf("expected validateConfiguredBinary to allow custom executable outside temp/sensitive dirs")
	}

	if _, ok := validateVettedBinary(escapedLink, []string{"codex"}, homeDir, runtime.GOOS, tempDirs, nil, stopRoots, policy, isRunnable); ok {
		t.Fatalf("expected validateVettedBinary to reject symlink escaping into temp dir")
	}
	if validateConfiguredBinary(escapedLink, homeDir, runtime.GOOS, tempDirs, nil, policy, isRunnable) {
		t.Fatalf("expected validateConfiguredBinary to reject symlink escaping into temp dir")
	}

	// Windows invalid paths rejected by both.
	if _, ok := validateVettedBinary(`\\evil\share\codex.exe`, []string{"codex.exe"}, homeDir, "windows", nil, nil, nil, nil, func(string) bool { return true }); ok {
		t.Fatalf("expected validateVettedBinary to reject Windows UNC path")
	}
	if validateConfiguredBinary(`\\evil\share\codex.exe`, homeDir, "windows", nil, nil, nil, func(string) bool { return true }) {
		t.Fatalf("expected validateConfiguredBinary to reject Windows UNC path")
	}
}
