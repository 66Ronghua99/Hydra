package files

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
)

func BenchmarkFilesListTree500Files(b *testing.B) {
	base := b.TempDir()
	proj := filepath.Join(base, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 490; i++ {
		fp := filepath.Join(proj, fmt.Sprintf("source_file_%04d.go", i))
		if err := os.WriteFile(fp, []byte("package main\n"), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	for i := 0; i < 10; i++ {
		if err := os.MkdirAll(filepath.Join(proj, fmt.Sprintf("subdir_%02d", i)), 0o755); err != nil {
			b.Fatal(err)
		}
	}
	// Include a secret file to ensure it is filtered cleanly on every iteration.
	_ = os.WriteFile(filepath.Join(proj, ".env.local"), []byte("SECRET=1\n"), 0o600)

	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		b.Fatal(err)
	}
	g, err := guard.New(&config.Config{
		MachineID:    "m-bench",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		AllowedRoots: []string{base},
		EnabledCLIs:  []string{"codex"},
	}, "")
	if err != nil {
		b.Fatal(err)
	}
	svc := NewService(g, nil)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		entries, rpcErr := svc.ListTree(proj, "", false)
		if rpcErr != nil || len(entries) != 500 {
			b.Fatalf("ListTree: len=%d err=%+v", len(entries), rpcErr)
		}
	}
}

func TestFilesListTreeFastPathSymlinkAndSecretSecurityRegressions(t *testing.T) {
	base := t.TempDir()
	allowed := filepath.Join(base, "allowed")
	proj := filepath.Join(allowed, "proj")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{proj, filepath.Join(proj, ".git"), outside} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Regular allowed file.
	safeFile := filepath.Join(proj, "README.md")
	_ = os.WriteFile(safeFile, []byte("# hi\n"), 0o644)

	// Secret files (exact, prefix, suffix, glob, multi-segment, custom glob).
	for _, secretName := range []string{
		".env",
		".env.production",
		"tls.key",
		"ca.pem",
		"id_rsa",
		"credentials.json",
		"my_credentials_prod.json",
		"custom_secret.token",
	} {
		_ = os.WriteFile(filepath.Join(proj, secretName), []byte("secret"), 0o600)
	}
	_ = os.WriteFile(filepath.Join(proj, ".git", "config"), []byte("[core]\n"), 0o644)
	_ = os.WriteFile(filepath.Join(outside, "escape.txt"), []byte("outside"), 0o644)

	// Symlink attacks:
	// 1. Symlink escaping outside allowed root
	if err := os.Symlink(filepath.Join(outside, "escape.txt"), filepath.Join(proj, "escape_link.txt")); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}
	// 2. Symlink targeting an in-project secret file (.env)
	if err := os.Symlink(filepath.Join(proj, ".env"), filepath.Join(proj, "harmless_alias.txt")); err != nil {
		t.Fatal(err)
	}
	// 3. Dangling symlink
	if err := os.Symlink(filepath.Join(proj, "does_not_exist.txt"), filepath.Join(proj, "dangling_link.txt")); err != nil {
		t.Fatal(err)
	}
	// 4. Valid in-project symlink pointing to safe README.md
	if err := os.Symlink(safeFile, filepath.Join(proj, "readme_link.md")); err != nil {
		t.Fatal(err)
	}

	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatal(err)
	}
	g, err := guard.New(&config.Config{
		MachineID:    "m-test",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		AllowedRoots: []string{allowed},
		EnabledCLIs:  []string{"codex"},
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	svc := NewService(g, []string{"*.token"})

	entries, rpcErr := svc.ListTree(proj, "", true)
	if rpcErr != nil {
		t.Fatalf("ListTree: %+v", rpcErr)
	}
	seen := make(map[string]bool, len(entries))
	for _, e := range entries {
		seen[e.Name] = true
	}

	// Safe files and safe in-project symlink must be visible.
	if !seen["README.md"] || !seen["readme_link.md"] {
		t.Fatalf("expected README.md and readme_link.md to be listed, got %+v", seen)
	}

	// All secrets and unsafe symlinks must be strictly excluded!
	for _, forbidden := range []string{
		".env",
		".env.production",
		"tls.key",
		"ca.pem",
		"id_rsa",
		"credentials.json",
		"my_credentials_prod.json",
		"custom_secret.token",
		"escape_link.txt",
		"harmless_alias.txt",
		"dangling_link.txt",
	} {
		if seen[forbidden] {
			t.Fatalf("security failure: forbidden entry %q was exposed by ListTree!", forbidden)
		}
	}

	// Multi-segment secret .git/config must remain excluded even with includeIgnored=true.
	gitEntries, rpcErr := svc.ListTree(proj, ".git", true)
	if rpcErr != nil {
		t.Fatalf("ListTree(.git): %+v", rpcErr)
	}
	for _, e := range gitEntries {
		if e.Name == "config" {
			t.Fatalf("security failure: .git/config was exposed by ListTree!")
		}
	}

	// Sanity check fspolicy compiled matcher handles case-insensitive, multi-segment,
	// and leading/trailing slash single-segment patterns equivalently.
	pol := fspolicy.New(fspolicy.Options{
		AllowedRoots:    []string{allowed},
		SecretDenyGlobs: []string{"*.token", "sub/*/secret.txt"},
	}).WithExtraSecretGlobs([]string{"/secrets", "credentials/", ".env*/"})
	for _, mustBlock := range []string{
		"foo.token",
		"a/sub/x/secret.txt",
		"secrets",
		"a/secrets",
		"secrets/db.yaml",
		"credentials",
		"a/credentials/b",
		".env.custom",
		"dir/.env.custom",
	} {
		if !pol.IsSecretPath(mustBlock) {
			t.Fatalf("compiled fspolicy secret matcher missed %q", mustBlock)
		}
	}
	if pol.IsSecretPath("src/main.go") {
		t.Fatalf("compiled fspolicy secret matcher falsely flagged src/main.go")
	}
}
