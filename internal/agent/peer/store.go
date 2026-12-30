package peer

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	peerStoreVersion     = 1
	maxControllerNameLen = 128
)

var controllerIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)

type persistedPeerState struct {
	Version            int                                `json:"version"`
	Discoverable       bool                               `json:"discoverable"`
	TrustedControllers []protocol.TrustedControllerRecord `json:"trusted_controllers"`
}

type storedController struct {
	record protocol.TrustedControllerRecord
	pubKey ed25519.PublicKey
}

// Store atomically persists trusted P2P controllers and the discoverable flag
// to <config-dir>/peers_trusted.json with 0600 permissions.
type Store struct {
	mu                   sync.RWMutex
	path                 string
	discoverable         bool
	onDiscoverableChange func(bool)
	controllers          map[string]storedController
}

// ValidateControllerID checks that id is a safe, bounded identifier suitable
// for URL paths, persistence, and audit logs.
func ValidateControllerID(id string) error {
	trimmed := strings.TrimSpace(id)
	if !controllerIDRe.MatchString(trimmed) {
		return fmt.Errorf("invalid controller_id %q", id)
	}
	return nil
}

// SanitizeControllerName normalizes a display name and falls back to fallbackID.
func SanitizeControllerName(name, fallbackID string) string {
	trimmed := strings.TrimSpace(name)
	trimmed = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, trimmed)
	if trimmed == "" {
		return fallbackID
	}
	if runes := []rune(trimmed); len(runes) > maxControllerNameLen {
		return string(runes[:maxControllerNameLen])
	}
	return trimmed
}

// NewStore opens or initializes a Store backed by path. When the file does not
// exist yet, discoverable defaults to defaultDiscoverable.
func NewStore(path string, defaultDiscoverable bool) (*Store, error) {
	p := strings.TrimSpace(path)
	if p == "" {
		return nil, errors.New("peer store path must not be empty")
	}
	s := &Store{
		path:         p,
		discoverable: defaultDiscoverable,
		controllers:  make(map[string]storedController),
	}

	raw, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("read peer store %s: %w", p, err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return s, nil
	}

	var state persistedPeerState
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, fmt.Errorf("parse peer store %s: %w", p, err)
	}
	s.discoverable = state.Discoverable
	for _, rec := range state.TrustedControllers {
		id := strings.TrimSpace(rec.ControllerID)
		if err := ValidateControllerID(id); err != nil {
			continue
		}
		pub, err := crypto.DecodePublicKey(strings.TrimSpace(rec.PubKey))
		if err != nil {
			continue
		}
		rec.ControllerID = id
		rec.Name = SanitizeControllerName(rec.Name, id)
		rec.PubKey = crypto.EncodePublicKey(pub)
		s.controllers[id] = storedController{record: rec, pubKey: pub}
	}
	return s, nil
}

// Discoverable reports whether GET /peer/info is currently enabled.
func (s *Store) Discoverable() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.discoverable
}

// SetOnDiscoverableChange registers an optional callback invoked after
// SetDiscoverable commits a change (e.g., to toggle LAN mDNS advertising).
func (s *Store) SetOnDiscoverableChange(fn func(bool)) {
	s.mu.Lock()
	s.onDiscoverableChange = fn
	s.mu.Unlock()
}

// SetDiscoverable updates and atomically persists the discoverable flag.
func (s *Store) SetDiscoverable(enabled bool) error {
	s.mu.Lock()
	prev := s.discoverable
	s.discoverable = enabled
	if err := s.persistLocked(); err != nil {
		s.discoverable = prev
		s.mu.Unlock()
		return err
	}
	cb := s.onDiscoverableChange
	s.mu.Unlock()
	if cb != nil {
		cb(s.Discoverable())
	}
	return nil
}

// UpsertController validates, stores, and atomically persists a trusted controller.
// keyChanged is true when controllerID already existed with a different Ed25519 public key.
func (s *Store) UpsertController(rec protocol.TrustedControllerRecord) (protocol.TrustedControllerRecord, ed25519.PublicKey, bool, error) {
	id := strings.TrimSpace(rec.ControllerID)
	if err := ValidateControllerID(id); err != nil {
		return protocol.TrustedControllerRecord{}, nil, false, err
	}
	pub, err := crypto.DecodePublicKey(strings.TrimSpace(rec.PubKey))
	if err != nil {
		return protocol.TrustedControllerRecord{}, nil, false, fmt.Errorf("invalid controller_pubkey: %w", err)
	}
	nowUnix := time.Now().Unix()
	normalized := protocol.TrustedControllerRecord{
		ControllerID: id,
		Name:         SanitizeControllerName(rec.Name, id),
		PubKey:       crypto.EncodePublicKey(pub),
		PairedAt:     rec.PairedAt,
		LastSeenAt:   rec.LastSeenAt,
		IsLocal:      rec.IsLocal,
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	prev, hadPrev := s.controllers[id]
	keyChanged := hadPrev && !bytes.Equal(prev.pubKey, pub)
	if hadPrev && normalized.PairedAt == 0 {
		normalized.PairedAt = prev.record.PairedAt
	}
	if normalized.PairedAt == 0 {
		normalized.PairedAt = nowUnix
	}
	if normalized.LastSeenAt == 0 {
		normalized.LastSeenAt = nowUnix
	}
	s.controllers[id] = storedController{record: normalized, pubKey: pub}
	if err := s.persistLocked(); err != nil {
		if hadPrev {
			s.controllers[id] = prev
		} else {
			delete(s.controllers, id)
		}
		return protocol.TrustedControllerRecord{}, nil, false, err
	}
	pubCopy := make(ed25519.PublicKey, len(pub))
	copy(pubCopy, pub)
	return normalized, pubCopy, keyChanged, nil
}

// RemoveController removes controllerID and atomically persists the updated list.
func (s *Store) RemoveController(controllerID string) (bool, error) {
	id := strings.TrimSpace(controllerID)
	if id == "" {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, exists := s.controllers[id]
	if !exists {
		return false, nil
	}
	delete(s.controllers, id)
	if err := s.persistLocked(); err != nil {
		s.controllers[id] = prev
		return false, err
	}
	return true, nil
}

// GetController looks up a trusted controller record and its decoded Ed25519 public key.
func (s *Store) GetController(controllerID string) (protocol.TrustedControllerRecord, ed25519.PublicKey, bool) {
	id := strings.TrimSpace(controllerID)
	if id == "" {
		return protocol.TrustedControllerRecord{}, nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	entry, ok := s.controllers[id]
	if !ok {
		return protocol.TrustedControllerRecord{}, nil, false
	}
	pubCopy := make(ed25519.PublicKey, len(entry.pubKey))
	copy(pubCopy, entry.pubKey)
	return entry.record, pubCopy, true
}

// TouchLastSeen updates LastSeenAt for an existing trusted controller and persists it.
func (s *Store) TouchLastSeen(controllerID string, ts int64) error {
	id := strings.TrimSpace(controllerID)
	if id == "" {
		return nil
	}
	if ts <= 0 {
		ts = time.Now().Unix()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.controllers[id]
	if !ok {
		return nil
	}
	if ts <= entry.record.LastSeenAt {
		return nil
	}
	prev := entry
	entry.record.LastSeenAt = ts
	s.controllers[id] = entry
	if err := s.persistLocked(); err != nil {
		s.controllers[id] = prev
		return err
	}
	return nil
}

// ListControllers returns a deterministic sorted snapshot of trusted controllers.
func (s *Store) ListControllers() []protocol.TrustedControllerRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sortedRecordsLocked()
}

// PublicKeysMap returns a defensive map of controller_id -> Ed25519 public key
// suitable for syncing into ControlGuard.SetTrustedControllers.
func (s *Store) PublicKeysMap() map[string]ed25519.PublicKey {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]ed25519.PublicKey, len(s.controllers))
	for id, entry := range s.controllers {
		cp := make(ed25519.PublicKey, len(entry.pubKey))
		copy(cp, entry.pubKey)
		out[id] = cp
	}
	return out
}

// Count returns the number of currently trusted controllers.
func (s *Store) Count() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.controllers)
}

func (s *Store) sortedRecordsLocked() []protocol.TrustedControllerRecord {
	out := make([]protocol.TrustedControllerRecord, 0, len(s.controllers))
	for _, entry := range s.controllers {
		out = append(out, entry.record)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].PairedAt != out[j].PairedAt {
			return out[i].PairedAt < out[j].PairedAt
		}
		return out[i].ControllerID < out[j].ControllerID
	})
	return out
}

func (s *Store) persistLocked() error {
	payload := persistedPeerState{
		Version:            peerStoreVersion,
		Discoverable:       s.discoverable,
		TrustedControllers: s.sortedRecordsLocked(),
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return fssec.WriteFileAtomic(s.path, data, 0o600)
}
