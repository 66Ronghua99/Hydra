package peerclient

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const knownPeersStoreVersion = 1

// KnownPeerRecord matches the frozen Desktop P2P REST API contract for
// GET /api/peers and POST /api/peers/pair.
type KnownPeerRecord struct {
	MachineID     string   `json:"machine_id"`
	Name          string   `json:"name"`
	MachinePubKey string   `json:"machine_pubkey"`
	OS            string   `json:"os"`
	Arch          string   `json:"arch,omitempty"`
	Version       string   `json:"version,omitempty"`
	Addresses     []string `json:"addresses"`
	PairedAt      int64    `json:"paired_at"`
	IsLocal       bool     `json:"is_local"`
	Online        bool     `json:"online"`
	ActiveAddress string   `json:"active_address,omitempty"`
}

type persistedKnownPeer struct {
	MachineID     string   `json:"machine_id"`
	Name          string   `json:"name"`
	MachinePubKey string   `json:"machine_pubkey"`
	OS            string   `json:"os"`
	Arch          string   `json:"arch,omitempty"`
	Version       string   `json:"version,omitempty"`
	Addresses     []string `json:"addresses"`
	PairedAt      int64    `json:"paired_at"`
}

type persistedKnownPeersFile struct {
	Version int                  `json:"version"`
	Peers   []persistedKnownPeer `json:"peers"`
}

type storedKnownPeer struct {
	rec    persistedKnownPeer
	pubKey ed25519.PublicKey
}

// Store atomically persists paired remote peers to <desktop-data-dir>/known_peers.json (0600).
type Store struct {
	mu    sync.RWMutex
	path  string
	peers map[string]storedKnownPeer
}

// NewStore loads or initializes known_peers.json at path.
func NewStore(path string) (*Store, error) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return nil, errors.New("known_peers store path must not be empty")
	}
	s := &Store{
		path:  trimmed,
		peers: make(map[string]storedKnownPeer),
	}
	raw, err := os.ReadFile(trimmed)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, fmt.Errorf("read known peers %s: %w", trimmed, err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return s, nil
	}
	var file persistedKnownPeersFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return nil, fmt.Errorf("parse known peers %s: %w", trimmed, err)
	}
	for _, p := range file.Peers {
		id := strings.TrimSpace(p.MachineID)
		if id == "" {
			continue
		}
		pub, err := crypto.DecodePublicKey(strings.TrimSpace(p.MachinePubKey))
		if err != nil {
			continue
		}
		addrs := normalizeAddressList(p.Addresses)
		if len(addrs) == 0 {
			continue
		}
		p.MachineID = id
		p.Name = fallbackString(strings.TrimSpace(p.Name), id)
		p.MachinePubKey = crypto.EncodePublicKey(pub)
		p.Addresses = addrs
		s.peers[id] = storedKnownPeer{rec: p, pubKey: pub}
	}
	return s, nil
}

// Upsert inserts or updates a paired remote peer and atomically persists known_peers.json.
func (s *Store) Upsert(rec KnownPeerRecord) (KnownPeerRecord, ed25519.PublicKey, error) {
	id := strings.TrimSpace(rec.MachineID)
	if id == "" {
		return KnownPeerRecord{}, nil, errors.New("machine_id is required")
	}
	pub, err := crypto.DecodePublicKey(strings.TrimSpace(rec.MachinePubKey))
	if err != nil {
		return KnownPeerRecord{}, nil, fmt.Errorf("invalid machine_pubkey: %w", err)
	}
	addrs := normalizeAddressList(rec.Addresses)
	if len(addrs) == 0 {
		return KnownPeerRecord{}, nil, errors.New("at least one valid peer address is required")
	}
	nowUnix := time.Now().Unix()

	s.mu.Lock()
	defer s.mu.Unlock()
	prev, existed := s.peers[id]
	mergedAddrs := addrs
	pairedAt := rec.PairedAt
	if existed {
		mergedAddrs = mergeAddresses(addrs, prev.rec.Addresses)
		if pairedAt == 0 {
			pairedAt = prev.rec.PairedAt
		}
	}
	if pairedAt == 0 {
		pairedAt = nowUnix
	}

	next := persistedKnownPeer{
		MachineID:     id,
		Name:          fallbackString(strings.TrimSpace(rec.Name), id),
		MachinePubKey: crypto.EncodePublicKey(pub),
		OS:            strings.TrimSpace(rec.OS),
		Arch:          strings.TrimSpace(rec.Arch),
		Version:       strings.TrimSpace(rec.Version),
		Addresses:     mergedAddrs,
		PairedAt:      pairedAt,
	}
	s.peers[id] = storedKnownPeer{rec: next, pubKey: pub}
	if err := s.persistLocked(); err != nil {
		if existed {
			s.peers[id] = prev
		} else {
			delete(s.peers, id)
		}
		return KnownPeerRecord{}, nil, err
	}
	pubCopy := make(ed25519.PublicKey, len(pub))
	copy(pubCopy, pub)
	return persistedToKnownRecord(next), pubCopy, nil
}

// UpdateMetadata refreshes live metadata (name, os, arch, version) learned on PeerAuthOK.
func (s *Store) UpdateMetadata(machineID, name, osName, arch, ver string) error {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, ok := s.peers[id]
	if !ok {
		return nil
	}
	next := cur.rec
	changed := false
	if n := strings.TrimSpace(name); n != "" && n != next.Name {
		next.Name = n
		changed = true
	}
	if o := strings.TrimSpace(osName); o != "" && o != next.OS {
		next.OS = o
		changed = true
	}
	if a := strings.TrimSpace(arch); a != "" && a != next.Arch {
		next.Arch = a
		changed = true
	}
	if v := strings.TrimSpace(ver); v != "" && v != next.Version {
		next.Version = v
		changed = true
	}
	if !changed {
		return nil
	}
	s.peers[id] = storedKnownPeer{rec: next, pubKey: cur.pubKey}
	if err := s.persistLocked(); err != nil {
		s.peers[id] = cur
		return err
	}
	return nil
}

// Remove deletes machineID from known_peers.json atomically.
func (s *Store) Remove(machineID string) (bool, error) {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.peers[id]
	if !ok {
		return false, nil
	}
	delete(s.peers, id)
	if err := s.persistLocked(); err != nil {
		s.peers[id] = prev
		return false, err
	}
	return true, nil
}

// Get looks up a persisted peer record and its decoded Ed25519 public key.
func (s *Store) Get(machineID string) (KnownPeerRecord, ed25519.PublicKey, bool) {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return KnownPeerRecord{}, nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	cur, ok := s.peers[id]
	if !ok {
		return KnownPeerRecord{}, nil, false
	}
	pubCopy := make(ed25519.PublicKey, len(cur.pubKey))
	copy(pubCopy, cur.pubKey)
	return persistedToKnownRecord(cur.rec), pubCopy, true
}

// List returns all persisted remote peers sorted deterministically.
func (s *Store) List() []KnownPeerRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()
	recs := s.sortedPersistedLocked()
	out := make([]KnownPeerRecord, 0, len(recs))
	for _, r := range recs {
		out = append(out, persistedToKnownRecord(r))
	}
	return out
}

func (s *Store) sortedPersistedLocked() []persistedKnownPeer {
	out := make([]persistedKnownPeer, 0, len(s.peers))
	for _, entry := range s.peers {
		cp := entry.rec
		cp.Addresses = append([]string{}, entry.rec.Addresses...)
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].PairedAt != out[j].PairedAt {
			return out[i].PairedAt < out[j].PairedAt
		}
		return out[i].MachineID < out[j].MachineID
	})
	return out
}

func (s *Store) persistLocked() error {
	payload := persistedKnownPeersFile{
		Version: knownPeersStoreVersion,
		Peers:   s.sortedPersistedLocked(),
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return fssec.WriteFileAtomic(s.path, data, 0o600)
}

func persistedToKnownRecord(p persistedKnownPeer) KnownPeerRecord {
	return KnownPeerRecord{
		MachineID:     p.MachineID,
		Name:          p.Name,
		MachinePubKey: p.MachinePubKey,
		OS:            p.OS,
		Arch:          p.Arch,
		Version:       p.Version,
		Addresses:     append([]string{}, p.Addresses...),
		PairedAt:      p.PairedAt,
		IsLocal:       false,
	}
}

func normalizeAddressList(raw []string) []string {
	var out []string
	seen := make(map[string]struct{}, len(raw))
	for _, a := range raw {
		norm, err := discovery.NormalizePeerAddress(a, discovery.DefaultPeerPort)
		if err != nil {
			continue
		}
		if _, dup := seen[norm]; !dup {
			seen[norm] = struct{}{}
			out = append(out, norm)
		}
	}
	return out
}

func mergeAddresses(primary, existing []string) []string {
	out := make([]string, 0, len(primary)+len(existing))
	seen := make(map[string]struct{}, len(primary)+len(existing))
	for _, list := range [][]string{primary, existing} {
		for _, a := range list {
			if _, dup := seen[a]; !dup {
				seen[a] = struct{}{}
				out = append(out, a)
			}
		}
	}
	return out
}

func fallbackString(val, fallback string) string {
	if val != "" {
		return val
	}
	return fallback
}
