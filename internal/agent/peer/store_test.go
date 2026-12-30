package peer

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestStorePersistenceAndPermissions(t *testing.T) {
	storePath := filepath.Join(t.TempDir(), "peers_trusted.json")

	st, err := NewStore(storePath, true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	if !st.Discoverable() {
		t.Fatalf("expected default discoverable=true")
	}

	pubA, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	pubB, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}

	// Reject invalid controller IDs and keys.
	if _, _, _, err := st.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: "../evil",
		PubKey:       crypto.EncodePublicKey(pubA),
	}); err == nil {
		t.Fatalf("expected path-traversal controller_id to be rejected")
	}
	if _, _, _, err := st.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: "ctrl-bad-key",
		PubKey:       "not-base64",
	}); err == nil {
		t.Fatalf("expected invalid pubkey to be rejected")
	}

	recA, _, keyChangedA, err := st.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: "ctrl-macbook",
		Name:         "Cory MacBook",
		PubKey:       crypto.EncodePublicKey(pubA),
		IsLocal:      true,
	})
	if err != nil {
		t.Fatalf("UpsertController A: %v", err)
	}
	if recA.PairedAt == 0 || !recA.IsLocal || keyChangedA {
		t.Fatalf("unexpected record A: %+v keyChanged=%v", recA, keyChangedA)
	}

	if _, _, _, err := st.UpsertController(protocol.TrustedControllerRecord{
		ControllerID: "ctrl-linux",
		Name:         "Build Box",
		PubKey:       crypto.EncodePublicKey(pubB),
	}); err != nil {
		t.Fatalf("UpsertController B: %v", err)
	}

	if err := st.SetDiscoverable(false); err != nil {
		t.Fatalf("SetDiscoverable(false): %v", err)
	}

	if runtime.GOOS != "windows" {
		info, err := os.Stat(storePath)
		if err != nil {
			t.Fatalf("stat peer store: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 permissions on peers_trusted.json, got %04o", perm)
		}
	}

	// Reload from disk and verify full fidelity.
	reloaded, err := NewStore(storePath, true)
	if err != nil {
		t.Fatalf("reload NewStore: %v", err)
	}
	if reloaded.Discoverable() {
		t.Fatalf("expected persisted discoverable=false after reload")
	}
	if reloaded.Count() != 2 {
		t.Fatalf("expected 2 controllers after reload, got %d", reloaded.Count())
	}
	gotA, gotPubA, ok := reloaded.GetController("ctrl-macbook")
	if !ok || !gotA.IsLocal || gotA.Name != "Cory MacBook" || crypto.EncodePublicKey(gotPubA) != crypto.EncodePublicKey(pubA) {
		t.Fatalf("unexpected reloaded ctrl-macbook: ok=%v rec=%+v", ok, gotA)
	}
	if err := reloaded.TouchLastSeen("ctrl-macbook", gotA.LastSeenAt+60); err != nil {
		t.Fatalf("TouchLastSeen: %v", err)
	}

	removed, err := reloaded.RemoveController("ctrl-linux")
	if err != nil || !removed {
		t.Fatalf("RemoveController: removed=%v err=%v", removed, err)
	}
	if _, _, ok := reloaded.GetController("ctrl-linux"); ok {
		t.Fatalf("expected ctrl-linux to be removed")
	}
	if len(reloaded.PublicKeysMap()) != 1 {
		t.Fatalf("expected 1 pubkey remaining, got %d", len(reloaded.PublicKeysMap()))
	}
}
