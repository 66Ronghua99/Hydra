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
}
