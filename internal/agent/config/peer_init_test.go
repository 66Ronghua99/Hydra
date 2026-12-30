package config

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestEnsureStandalonePeerConfigAndValidation(t *testing.T) {
	tmp := t.TempDir()
	fakeHome := filepath.Join(tmp, "home")
	if err := os.MkdirAll(fakeHome, 0o700); err != nil {
		t.Fatalf("mkdir home: %v", err)
	}
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)

	cfgDir := filepath.Join(tmp, "agent-cfg")
	discFalse := false
	cfg, pub, priv, err := EnsureStandalonePeerConfig(cfgDir, "127.0.0.1:7441", &discFalse)
	if err != nil {
		t.Fatalf("EnsureStandalonePeerConfig: %v", err)
	}
	if cfg.MachineID == "" || len(pub) == 0 || len(priv) == 0 {
		t.Fatalf("expected generated machine_id and keypair")
	}
	if !cfg.PeerEnabled || cfg.EffectivePeerListen() != "127.0.0.1:7441" || cfg.EffectivePeerDiscoverable() {
		t.Fatalf("unexpected peer fields: enabled=%v listen=%q disc=%v", cfg.PeerEnabled, cfg.EffectivePeerListen(), cfg.EffectivePeerDiscoverable())
	}
	if len(cfg.AllowedRoots) == 0 || cfg.AllowedRoots[0] != fakeHome {
		t.Fatalf("expected allowed_roots to include HOME %q, got %v", fakeHome, cfg.AllowedRoots)
	}
	if len(cfg.SecretDenyGlobs) == 0 {
		t.Fatalf("expected default secret_deny_globs")
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(filepath.Join(cfgDir, "machine.key")); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 on machine.key: err=%v", err)
		}
	}

	// Second call preserves existing machine_id and config without overwriting.
	cfg2, pub2, _, err := EnsureStandalonePeerConfig(cfgDir, ":9999", nil)
	if err != nil {
		t.Fatalf("second EnsureStandalonePeerConfig: %v", err)
	}
	if cfg2.MachineID != cfg.MachineID || string(pub2) != string(pub) || cfg2.EffectivePeerListen() != "127.0.0.1:7441" {
		t.Fatalf("expected existing standalone config & key to be preserved")
	}

	// Invalid peer_listen addresses fail validation.
	for _, bad := range []string{"not-a-hostport", ":99999", ":abc", ":-1"} {
		badCfg := Clone(cfg)
		badCfg.PeerListen = bad
		if err := ValidateCandidate(badCfg); err == nil {
			t.Fatalf("expected invalid peer_listen %q to fail validation", bad)
		}
	}
}
