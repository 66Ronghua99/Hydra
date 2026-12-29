package main

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveEnrollTokenSecurePaths(t *testing.T) {
	dir := t.TempDir()

	// 1. --token-file regular file succeeds.
	tokPath := filepath.Join(dir, "enroll.tok")
	if err := os.WriteFile(tokPath, []byte("  actrl_pair_from_file_123 \n"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	tok, err := resolveEnrollToken(enrollTokenSource{tokenFile: tokPath})
	if err != nil || tok != "actrl_pair_from_file_123" {
		t.Fatalf("--token-file = (%q, %v)", tok, err)
	}

	// 2. --token-file rejects symlink.
	symPath := filepath.Join(dir, "sym.tok")
	if err := os.Symlink(tokPath, symPath); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if _, err := resolveEnrollToken(enrollTokenSource{tokenFile: symPath}); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("expected symlink rejection, got: %v", err)
	}

	// 3. --token-file rejects oversized file (> 4096 bytes).
	bigPath := filepath.Join(dir, "big.tok")
	if err := os.WriteFile(bigPath, bytes.Repeat([]byte("a"), maxEnrollTokenBytes+10), 0o600); err != nil {
		t.Fatalf("WriteFile big: %v", err)
	}
	if _, err := resolveEnrollToken(enrollTokenSource{tokenFile: bigPath}); err == nil || !strings.Contains(err.Error(), "limit") {
		t.Fatalf("expected oversized token file rejection, got: %v", err)
	}

	// 4. --token-file - reads from stdin cleanly.
	tok, err = resolveEnrollToken(enrollTokenSource{
		tokenFile: "-",
		stdin:     strings.NewReader("actrl_pair_stdin_456\n"),
	})
	if err != nil || tok != "actrl_pair_stdin_456" {
		t.Fatalf("--token-file - = (%q, %v)", tok, err)
	}

	// 5. HYDRA_ENROLL_TOKEN env var succeeds without warning.
	var envStderr bytes.Buffer
	tok, err = resolveEnrollToken(enrollTokenSource{
		getenv: func(k string) string {
			if k == "HYDRA_ENROLL_TOKEN" {
				return "actrl_pair_env_789"
			}
			return ""
		},
		stderr: &envStderr,
	})
	if err != nil || tok != "actrl_pair_env_789" || envStderr.Len() != 0 {
		t.Fatalf("HYDRA_ENROLL_TOKEN = (%q, %v, stderr=%q)", tok, err, envStderr.String())
	}

	// 6. --token works for backward compatibility and emits /proc warning on stderr.
	var flagStderr bytes.Buffer
	tok, err = resolveEnrollToken(enrollTokenSource{
		flagToken: "actrl_pair_flag_000",
		stderr:    &flagStderr,
	})
	if err != nil || tok != "actrl_pair_flag_000" || !strings.Contains(flagStderr.String(), "/proc") {
		t.Fatalf("--token = (%q, %v, stderr=%q)", tok, err, flagStderr.String())
	}

	// 7. --token and --token-file together fail fast.
	if _, err := resolveEnrollToken(enrollTokenSource{
		flagToken: "a",
		tokenFile: tokPath,
	}); err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
		t.Fatalf("expected mutual exclusion error, got: %v", err)
	}

	// 8. Interactive TTY hidden prompt path works when no flag/env is set.
	dummyFile, err := os.CreateTemp(dir, "tty-*")
	if err != nil {
		t.Fatalf("CreateTemp: %v", err)
	}
	defer dummyFile.Close()
	tok, err = resolveEnrollToken(enrollTokenSource{
		stdinFile: dummyFile,
		isTTY:     func(*os.File) bool { return true },
		readHiddenTTY: func(_ *os.File, _ io.Writer, _ string) (string, error) {
			return "actrl_pair_tty_secret", nil
		},
	})
	if err != nil || tok != "actrl_pair_tty_secret" {
		t.Fatalf("hidden TTY prompt = (%q, %v)", tok, err)
	}

	// 9. Missing token on non-TTY fails clearly.
	if _, err := resolveEnrollToken(enrollTokenSource{
		stdinFile: dummyFile,
		isTTY:     func(*os.File) bool { return false },
	}); err == nil {
		t.Fatalf("expected error when no token source is available")
	}
}
