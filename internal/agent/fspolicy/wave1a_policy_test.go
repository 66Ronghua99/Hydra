package fspolicy

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWave1A_EnvTemplatesCredentialsAndBenignAgentSubpaths(t *testing.T) {
	home := t.TempDir()
	proj := filepath.Join(home, "workspace", "app")

	dirs := []string{
		filepath.Join(proj, "src", "credentials"),
		filepath.Join(proj, ".aws"),
		filepath.Join(home, ".gemini", "antigravity-cli", "brain", "conv-1"),
		filepath.Join(home, ".claude", "plans"),
		filepath.Join(home, ".hydra", "worktrees", "repo", "task-1"),
		filepath.Join(home, ".hydra", "logs"),
		filepath.Join(home, ".ssh"),
		filepath.Join(home, ".aws"),
		filepath.Join(home, ".gnupg"),
	}
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// Write benign & secret files.
	filesToWrite := []string{
		filepath.Join(proj, ".env.example"),
		filepath.Join(proj, ".env.sample"),
		filepath.Join(proj, ".env.template"),
		filepath.Join(proj, ".env.dist"),
		filepath.Join(proj, ".env.schema"),
		filepath.Join(proj, ".env"),
		filepath.Join(proj, ".env.local"),
		filepath.Join(proj, ".env.production"),
		filepath.Join(proj, ".env.example.local"),
		filepath.Join(proj, "src", "credentials", "oauth.ts"),
		filepath.Join(proj, "credentials.json"),
		filepath.Join(proj, "app_credentials_prod.json"),
		filepath.Join(proj, ".git-credentials"),
		filepath.Join(proj, ".aws", "credentials"),
		filepath.Join(home, ".gemini", "antigravity-cli", "brain", "conv-1", "plan.md"),
		filepath.Join(home, ".gemini", "oauth_creds.json"),
		filepath.Join(home, ".claude", "plans", "design.md"),
		filepath.Join(home, ".claude", "auth.json"),
		filepath.Join(home, ".claude", "plans", "auth.json"),
		filepath.Join(home, ".hydra", "worktrees", "repo", "task-1", "main.go"),
		filepath.Join(home, ".hydra", "logs", "agent-server.log"),
		filepath.Join(home, ".hydra", "logs", "state.db"),
		filepath.Join(home, ".hydra", "logs", "machine.key"),
		filepath.Join(home, ".hydra", "machine.key"),
		filepath.Join(home, ".hydra", "state.db"),
		filepath.Join(home, ".ssh", "id_rsa"),
		filepath.Join(home, ".aws", "credentials"),
	}
	for _, f := range filesToWrite {
		if err := os.WriteFile(f, []byte("test"), 0o600); err != nil {
			t.Fatalf("write %s: %v", f, err)
		}
	}

	// Symlink traversal through .ssh pointing to benign .claude/plans MUST be blocked.
	sshLink := filepath.Join(home, ".ssh", "plans-link")
	if err := os.Symlink(filepath.Join(home, ".claude", "plans"), sshLink); err != nil {
		t.Fatalf("symlink sshLink: %v", err)
	}
	// Symlink inside benign plans pointing to ~/.hydra/machine.key MUST be blocked.
	keyLink := filepath.Join(home, ".claude", "plans", "leak.md")
	if err := os.Symlink(filepath.Join(home, ".hydra", "machine.key"), keyLink); err != nil {
		t.Fatalf("symlink keyLink: %v", err)
	}

	p := New(Options{
		AllowedRoots: []string{home},
		HomeDir:      home,
	})

	// 1. Benign .env templates allowed; real .env files strictly blocked.
	for _, benignEnv := range []string{".env.example", ".env.sample", ".env.template", ".env.dist", ".env.schema"} {
		if p.IsSecretPath(benignEnv) || p.IsSecretName(benignEnv) {
			t.Fatalf("expected benign template %q to be allowed", benignEnv)
		}
	}
	for _, realEnv := range []string{".env", ".env.local", ".env.production", ".env.example.local", ".envrc"} {
		if !p.IsSecretPath(realEnv) {
			t.Fatalf("expected secret env file %q to remain blocked", realEnv)
		}
	}

	// 2. Normal code directory src/credentials/oauth.ts allowed; real credential files blocked.
	if p.HasSecretSegment("src/credentials/oauth.ts") {
		t.Fatalf("expected src/credentials/oauth.ts not to be falsely blocked")
	}
	for _, cred := range []string{
		"credentials.json",
		"credentials.yaml",
		"credentials.yml",
		"credentials.toml",
		"app_credentials_prod.json",
		".git-credentials",
		".aws/credentials",
	} {
		if !p.HasSecretSegment(cred) {
			t.Fatalf("expected credential path %q to remain blocked", cred)
		}
	}

	// 3. Benign agent subpaths allowed under $HOME.
	allowedBenign := []string{
		filepath.Join(home, ".gemini", "antigravity-cli", "brain", "conv-1", "plan.md"),
		filepath.Join(home, ".claude", "plans", "design.md"),
		filepath.Join(home, ".hydra", "worktrees", "repo", "task-1", "main.go"),
		filepath.Join(home, ".hydra", "logs", "agent-server.log"),
	}
	for _, path := range allowedBenign {
		if !p.IsPathAllowed(path) {
			t.Fatalf("expected benign agent artifact %q to be allowed", path)
		}
		if p.IsSecretTarget(home, home, path, path, "") {
			t.Fatalf("expected IsSecretTarget(%q) == false", path)
		}
	}

	// 4. Sibling secrets, nested db/key/auth.json inside benign subpaths, and symlink tricks MUST remain blocked.
	mustBlock := []string{
		filepath.Join(home, ".gemini", "oauth_creds.json"),
		filepath.Join(home, ".claude", "auth.json"),
		filepath.Join(home, ".claude", "plans", "auth.json"),
		filepath.Join(home, ".hydra", "machine.key"),
		filepath.Join(home, ".hydra", "state.db"),
		filepath.Join(home, ".hydra", "logs", "state.db"),
		filepath.Join(home, ".hydra", "logs", "machine.key"),
		filepath.Join(home, ".ssh", "id_rsa"),
		filepath.Join(home, ".aws", "credentials"),
		filepath.Join(sshLink, "design.md"),
		keyLink,
	}
	for _, path := range mustBlock {
		if p.IsPathAllowed(path) && !p.IsSecretTarget(home, home, path, path, "") {
			t.Fatalf("expected sensitive path %q to remain strictly blocked", path)
		}
	}
}
