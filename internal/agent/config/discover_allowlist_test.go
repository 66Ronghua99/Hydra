package config

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
)

func TestDiscoverOfficialCLIBinDirsWithFSPolicyActiveAndSymlinkEscapeBlocked(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable & symlink fixture test")
	}

	home := t.TempDir()
	policy := fspolicy.New(fspolicy.Options{HomeDir: home})

	// 1. Official ~/.kimi-code/bin/kimi and ~/.opencode/bin/opencode MUST be discovered
	//    even when fspolicy.Policy is active (Bug #5 fix).
	kimiBinDir := filepath.Join(home, ".kimi-code", "bin")
	opencodeBinDir := filepath.Join(home, ".opencode", "bin")
	if err := os.MkdirAll(kimiBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(opencodeBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	kimiBin := filepath.Join(kimiBinDir, "kimi")
	opencodeBin := filepath.Join(opencodeBinDir, "opencode")
	if err := os.WriteFile(kimiBin, []byte("#!/bin/sh\necho 2.10.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(opencodeBin, []byte("#!/bin/sh\necho 2.6.7\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Ensure file browser guard fspolicy.IsSensitivePath remains strictly unchanged (still true!).
	if !fspolicy.IsSensitivePath(kimiBin) {
		t.Fatalf("fspolicy.IsSensitivePath(%q) must remain true for read-only file browser", kimiBin)
	}

	// 2. Plant a symlink inside ~/.kimi-code/bin pointing to ~/.kimi-code/credentials.json (MUST be rejected!).
	credFile := filepath.Join(home, ".kimi-code", "credentials.json")
	if err := os.WriteFile(credFile, []byte("#!/bin/sh\nsecret\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	evilSym := filepath.Join(kimiBinDir, "kimi-code")
	if err := os.Symlink(credFile, evilSym); err != nil {
		t.Fatal(err)
	}

	// 3. Plant an executable directly under ~/.kimi-code/ (outside bin/) — MUST be rejected as configured binary.
	rootKimi := filepath.Join(home, ".kimi-code", "kimi")
	if err := os.WriteFile(rootKimi, []byte("#!/bin/sh\necho bad\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	resp, err := DiscoverCLIBinaries(DiscoverCLIBinariesOptions{
		GOOS:     runtime.GOOS,
		HomeDir:  home,
		PathEnv:  kimiBinDir + ":" + opencodeBinDir,
		TempDirs: []string{"/nonexistent-tmp-sentinel"},
		FSPolicy: policy,
		ConfiguredPolicies: map[string]CLIPolicy{
			"codex": {BinaryPath: rootKimi},
		},
	})
	if err != nil {
		t.Fatalf("DiscoverCLIBinaries: %v", err)
	}

	byCLI := make(map[string]int, len(resp.CLIs))
	for i, item := range resp.CLIs {
		byCLI[item.CLI] = i
	}

	kimiItem := resp.CLIs[byCLI["kimi-code"]]
	if kimiItem.AutoResolvedPath != kimiBin {
		t.Fatalf("expected kimi-code AutoResolvedPath=%q, got %+v", kimiBin, kimiItem)
	}
	for _, c := range kimiItem.Candidates {
		if c.Path == evilSym {
			t.Fatalf("symlink escaping ~/.kimi-code/bin to credentials.json was not blocked: %+v", c)
		}
	}

	ocItem := resp.CLIs[byCLI["opencode"]]
	if ocItem.AutoResolvedPath != opencodeBin {
		t.Fatalf("expected opencode AutoResolvedPath=%q, got %+v", opencodeBin, ocItem)
	}

	codexItem := resp.CLIs[byCLI["codex"]]
	if codexItem.ConfiguredValid {
		t.Fatalf("expected configured binary directly inside ~/.kimi-code/ (outside bin/) to be rejected")
	}

	// 4. HIGH-2(b): Sensitive subdirectory segments inside allowlisted bin dirs (.ssh / .git) MUST be rejected.
	for _, sub := range []string{".ssh", ".git"} {
		subDir := filepath.Join(kimiBinDir, sub)
		if err := os.MkdirAll(subDir, 0o755); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(subDir, "kimi")
		if err := os.WriteFile(target, []byte("#!/bin/sh\necho bad\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if isAllowlistedOfficialCLIBinary(filepath.Join(kimiBinDir, "kimi"), target, home, runtime.GOOS, policy) {
			t.Fatalf("expected target inside %s subdir (%q) to be rejected", sub, target)
		}
	}

	// 5. HIGH-2(a): Policy IsHostHardDenied MUST still block resolved targets outside officialCLITargetDirs
	//    (e.g., symlink from ~/.local/bin/codex pointing to ~/Library/Keychains/codex or /etc/hosts).
	localBinDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(localBinDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hardDeniedDir := filepath.Join(home, "Library", "Keychains")
	if err := os.MkdirAll(hardDeniedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hardDeniedBin := filepath.Join(hardDeniedDir, "codex")
	if err := os.WriteFile(hardDeniedBin, []byte("#!/bin/sh\necho evil\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if isAllowlistedOfficialCLIBinary(filepath.Join(localBinDir, "codex"), hardDeniedBin, home, runtime.GOOS, policy) {
		t.Fatalf("expected policy hard-denied target %q to be rejected", hardDeniedBin)
	}
	if !isBlockedBySensitivityOrPolicy(filepath.Join(localBinDir, "codex"), hardDeniedBin, home, runtime.GOOS, policy) {
		t.Fatalf("expected isBlockedBySensitivityOrPolicy to reject hard-denied target %q", hardDeniedBin)
	}

	// 6. HIGH-2(a) symlinked bin dir pointing to hard-denied dir MUST be rejected.
	symHome := t.TempDir()
	symPolicy := fspolicy.New(fspolicy.Options{HomeDir: symHome})
	symTarget := filepath.Join(symHome, "Library", "Keychains")
	_ = os.MkdirAll(symTarget, 0o755)
	_ = os.MkdirAll(filepath.Join(symHome, ".kimi-code"), 0o755)
	symKimiBin := filepath.Join(symHome, ".kimi-code", "bin")
	if err := os.Symlink(symTarget, symKimiBin); err != nil {
		t.Fatal(err)
	}
	if isAllowlistedOfficialCLIBinDir(symKimiBin, symHome, runtime.GOOS, symPolicy) {
		t.Fatalf("expected symlinked ~/.kimi-code/bin -> Library/Keychains to be rejected")
	}
}
