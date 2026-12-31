package desktop

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/google/uuid"
)

const (
	ControllerKeyFileName = "controller.key"
	identityFileVersion   = 1
	defaultControllerName = "Hydra Desktop"
	maxControllerNameLen  = 128
)

// Identity holds the persistent local controller Ed25519 keypair and metadata
// used by `hub serve --desktop-local` for silent loopback write signing.
type Identity struct {
	ControllerID   string
	ControllerName string
	PublicKey      ed25519.PublicKey
	PublicKeyB64   string
	PrivateKey     ed25519.PrivateKey
}

type persistedControllerKey struct {
	Version        int    `json:"version"`
	ControllerID   string `json:"controller_id"`
	ControllerName string `json:"controller_name"`
	PrivateKeySeed string `json:"private_key_seed"`
	PublicKey      string `json:"public_key"`
	CreatedAt      int64  `json:"created_at"`
}

// Fingerprint returns the canonical Ed25519 public key fingerprint.
func (id *Identity) Fingerprint() string {
	if id == nil {
		return ""
	}
	return crypto.PublicKeyFingerprint(id.PublicKey)
}

// NewIdentityFromSeed builds an in-memory Identity from a 32-byte Ed25519
// private seed supplied by a native host Keystore/Keychain without touching disk.
// When controllerID is empty, a stable ID is derived deterministically from the
// public key hash so paired peers recognize this controller across restarts.
func NewIdentityFromSeed(seed []byte, controllerID, controllerName string) (*Identity, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("invalid controller private key seed length: %d", len(seed))
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	pubB64 := crypto.EncodePublicKey(pub)

	ctrlID := strings.TrimSpace(controllerID)
	if ctrlID == "" {
		sum := sha256.Sum256(pub)
		ctrlID = "ctrl_" + hex.EncodeToString(sum[:16])
	}
	name := normalizeControllerName(controllerName)
	return &Identity{
		ControllerID:   ctrlID,
		ControllerName: name,
		PublicKey:      pub,
		PublicKeyB64:   pubB64,
		PrivateKey:     priv,
	}, nil
}

// LoadOrCreateIdentity loads <dataDir>/controller.key (0600) or silently
// generates and persists a new Ed25519 controller identity on first launch.
func LoadOrCreateIdentity(dataDir string) (*Identity, error) {
	trimmedDir := strings.TrimSpace(dataDir)
	if trimmedDir == "" {
		return nil, fmt.Errorf("desktop data dir must not be empty")
	}
	if err := fssec.EnsurePrivateDir(trimmedDir); err != nil {
		return nil, fmt.Errorf("ensure desktop data dir: %w", err)
	}

	keyPath := filepath.Join(trimmedDir, ControllerKeyFileName)
	if _, err := os.Lstat(keyPath); err == nil {
		return loadVerifiedExistingIdentity(keyPath)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("stat controller key file: %w", err)
	}

	return createIdentityFile(keyPath)
}

func loadIdentityFile(keyPath string) (*Identity, error) {
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		return nil, fmt.Errorf("read controller key: %w", err)
	}
	defer clear(raw)
	var persisted persistedControllerKey
	if err := json.Unmarshal(raw, &persisted); err != nil {
		return nil, fmt.Errorf("decode controller key: %w", err)
	}
	if persisted.Version != identityFileVersion {
		return nil, fmt.Errorf("unsupported controller key version %d", persisted.Version)
	}
	controllerID := strings.TrimSpace(persisted.ControllerID)
	if controllerID == "" {
		return nil, fmt.Errorf("controller key missing controller_id")
	}
	persistedPub := strings.TrimSpace(persisted.PublicKey)
	if persistedPub == "" {
		return nil, fmt.Errorf("controller key missing public_key")
	}
	seed, err := base64.StdEncoding.Strict().DecodeString(strings.TrimSpace(persisted.PrivateKeySeed))
	if err != nil {
		return nil, fmt.Errorf("decode controller private key seed: %w", err)
	}
	defer clear(seed)
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("invalid controller private key seed length: %d", len(seed))
	}

	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	pubB64 := crypto.EncodePublicKey(pub)
	if persistedPub != pubB64 {
		return nil, fmt.Errorf("controller key public_key does not match private seed")
	}

	name := normalizeControllerName(persisted.ControllerName)
	return &Identity{
		ControllerID:   controllerID,
		ControllerName: name,
		PublicKey:      pub,
		PublicKeyB64:   pubB64,
		PrivateKey:     priv,
	}, nil
}

func createIdentityFile(keyPath string) (*Identity, error) {
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		return nil, fmt.Errorf("generate controller ed25519 keypair: %w", err)
	}
	seed := priv.Seed()
	defer clear(seed)

	controllerID := "ctrl_" + uuid.NewString()
	controllerName := normalizeControllerName("")
	pubB64 := crypto.EncodePublicKey(pub)

	persisted := persistedControllerKey{
		Version:        identityFileVersion,
		ControllerID:   controllerID,
		ControllerName: controllerName,
		PrivateKeySeed: base64.StdEncoding.EncodeToString(seed),
		PublicKey:      pubB64,
		CreatedAt:      time.Now().Unix(),
	}
	raw, err := json.MarshalIndent(persisted, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal controller key: %w", err)
	}
	raw = append(raw, '\n')
	defer clear(raw)

	// Stage the fully synced 0600 file in the same directory and atomically
	// link it into keyPath without overwriting an existing file so concurrent
	// cold starts never clobber each other or expose partially written bytes.
	tmpPath := filepath.Join(filepath.Dir(keyPath), ".controller.key.tmp."+uuid.NewString())
	if err := fssec.WriteFileAtomic(tmpPath, raw, 0o600); err != nil {
		return nil, fmt.Errorf("write temporary controller key: %w", err)
	}
	defer func() { _ = os.Remove(tmpPath) }()

	if linkErr := os.Link(tmpPath, keyPath); linkErr != nil {
		if errors.Is(linkErr, os.ErrExist) {
			return loadVerifiedExistingIdentity(keyPath)
		}
		// Fallback for filesystems without hard-link support: exclusive O_CREATE|O_EXCL.
		if exclErr := writeFileExclusive(keyPath, raw); exclErr != nil {
			if errors.Is(exclErr, os.ErrExist) {
				return loadVerifiedExistingIdentity(keyPath)
			}
			return nil, fmt.Errorf("write controller key: %w", exclErr)
		}
	}
	return &Identity{
		ControllerID:   controllerID,
		ControllerName: controllerName,
		PublicKey:      pub,
		PublicKeyB64:   pubB64,
		PrivateKey:     priv,
	}, nil
}

func loadVerifiedExistingIdentity(keyPath string) (*Identity, error) {
	info, err := os.Lstat(keyPath)
	if err != nil {
		return nil, fmt.Errorf("stat existing controller key: %w", err)
	}
	if fssec.IsReparseOrSymlink(info) {
		return nil, fmt.Errorf("refusing to load symlink or reparse point %q", keyPath)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("controller key path %q is not a regular file", keyPath)
	}
	if err := fssec.RestrictFile(keyPath); err != nil {
		return nil, fmt.Errorf("restrict existing controller key: %w", err)
	}
	return loadIdentityFile(keyPath)
}

func writeFileExclusive(keyPath string, raw []byte) error {
	f, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = os.Remove(keyPath)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(keyPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(keyPath)
		return err
	}
	return fssec.RestrictFile(keyPath)
}

func normalizeControllerName(raw string) string {
	name := strings.TrimSpace(raw)
	if name == "" {
		if host, err := os.Hostname(); err == nil {
			name = strings.TrimSpace(host)
		}
	}
	if name == "" {
		name = defaultControllerName
	}
	return truncateUTF8(name, maxControllerNameLen)
}

func truncateUTF8(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := 0
	for i, r := range s {
		next := i + utf8.RuneLen(r)
		if next > maxBytes {
			break
		}
		cut = next
	}
	return s[:cut]
}
