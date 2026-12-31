package updater

import (
	"strings"

	"github.com/66Ronghua99/Hydra/internal/hub/store"
)

type staticOwnerPubKeyStore struct {
	pubKeyB64 string
}

func (s staticOwnerPubKeyStore) GetOwner() (*store.OwnerAuth, error) {
	return &store.OwnerAuth{OwnerPubKey: s.pubKeyB64}, nil
}

// StaticOwnerPubKeyStore returns an OwnerPubKeyStore backed by an explicit
// Ed25519 public key (used by --desktop-local mode where hub.db has no Owner row).
func StaticOwnerPubKeyStore(pubKeyB64 string) OwnerPubKeyStore {
	trimmed := strings.TrimSpace(pubKeyB64)
	if trimmed == "" {
		return nil
	}
	return staticOwnerPubKeyStore{pubKeyB64: trimmed}
}

func resolveOwnerPubKeyStore(override OwnerPubKeyStore, fallback OwnerPubKeyStore) OwnerPubKeyStore {
	if override != nil {
		return override
	}
	return fallback
}
