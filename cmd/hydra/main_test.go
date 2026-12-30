package main

import (
	"path/filepath"
	"testing"
)

func TestDefaultSockPathPrecedence(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("HYDRA_RUN_SOCK", "")
	t.Setenv("HYDRA_SOCK", "")

	wantHydra := filepath.Join(home, ".hydra", "run", "control.sock")
	if got := defaultSockPath(); got != wantHydra {
		t.Fatalf("defaultSockPath() = %q, want %q", got, wantHydra)
	}

	// HYDRA_SOCK overrides the default socket path.
	t.Setenv("HYDRA_SOCK", "/tmp/hydra.sock")
	if got := defaultSockPath(); got != "/tmp/hydra.sock" {
		t.Fatalf("HYDRA_SOCK override = %q, want /tmp/hydra.sock", got)
	}

	// HYDRA_RUN_SOCK takes precedence over HYDRA_SOCK (injected into script runs).
	t.Setenv("HYDRA_RUN_SOCK", "/tmp/run.sock")
	if got := defaultSockPath(); got != "/tmp/run.sock" {
		t.Fatalf("HYDRA_RUN_SOCK override = %q, want /tmp/run.sock", got)
	}

	// Token file env precedence: HYDRA_RUN_TOKEN_FILE > HYDRA_TOKEN_FILE.
	t.Setenv("HYDRA_RUN_TOKEN_FILE", "")
	t.Setenv("HYDRA_TOKEN_FILE", "/tmp/script.tok")
	if got := defaultRunTokenFile(); got != "/tmp/script.tok" {
		t.Fatalf("HYDRA_TOKEN_FILE fallback = %q, want /tmp/script.tok", got)
	}
	t.Setenv("HYDRA_RUN_TOKEN_FILE", "/tmp/run.tok")
	if got := defaultRunTokenFile(); got != "/tmp/run.tok" {
		t.Fatalf("HYDRA_RUN_TOKEN_FILE override = %q, want /tmp/run.tok", got)
	}
}
