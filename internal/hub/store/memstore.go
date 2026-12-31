package store

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
)

const maxInMemoryAuditLogs = 512

type pairingTokenEntry struct {
	expiresAt int64
	used      bool
}

type hubSettingEntry struct {
	valueJSON string
	updatedAt int64
}

// MemStore is a pure-Go, zero-SQLite, thread-safe in-memory implementation of
// HubStore designed for mobile-local (`gomobile`) gateways and lightweight tests.
// Pure Relay Hub invariant: stores zero session transcripts, project names, or
// file contents, and bounds audit logs strictly in RAM.
type MemStore struct {
	mu            sync.RWMutex
	owner         *OwnerAuth
	devices       map[string]ClientDevice
	refreshIndex  map[string]string // refresh_token_hash -> device_id
	pairingTokens map[string]pairingTokenEntry
	machines      map[string]MachineRecord
	notifiers     map[string]NotifierRecord
	settings      map[string]hubSettingEntry
	auditLogs     []AuditEntry
	now           func() time.Time
}

var _ HubStore = (*MemStore)(nil)

// NewMemStore creates an empty pure-Go in-memory HubStore.
func NewMemStore() *MemStore {
	return &MemStore{
		devices:       make(map[string]ClientDevice),
		refreshIndex:  make(map[string]string),
		pairingTokens: make(map[string]pairingTokenEntry),
		machines:      make(map[string]MachineRecord),
		notifiers:     make(map[string]NotifierRecord),
		settings:      make(map[string]hubSettingEntry),
		auditLogs:     make([]AuditEntry, 0, 32),
		now:           time.Now,
	}
}

func (m *MemStore) Close() error {
	return nil
}

func cloneOwner(o *OwnerAuth) *OwnerAuth {
	if o == nil {
		return nil
	}
	cp := *o
	cp.VaultSalt = append([]byte(nil), o.VaultSalt...)
	cp.JWTSecret = append([]byte(nil), o.JWTSecret...)
	if o.RecoveryHashes == nil {
		cp.RecoveryHashes = []string{}
	} else {
		cp.RecoveryHashes = append([]string(nil), o.RecoveryHashes...)
	}
	return &cp
}

func (m *MemStore) InitOwner(o OwnerAuth) error {
	if err := validateOwnerAuth(o); err != nil {
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.owner != nil {
		return ErrOwnerAlreadyInitialized
	}
	m.owner = cloneOwner(&o)
	return nil
}

func (m *MemStore) GetOwner() (*OwnerAuth, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return cloneOwner(m.owner), nil
}

func (m *MemStore) ConsumeRecoveryCode(code string) (bool, error) {
	normalized := strings.ToUpper(strings.TrimSpace(code))
	if normalized == "" {
		return false, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.owner == nil || len(m.owner.RecoveryHashes) == 0 {
		return false, nil
	}
	matchedIdx := -1
	for i, h := range m.owner.RecoveryHashes {
		ok, err := crypto.VerifyPassword(normalized, h)
		if err == nil && ok && matchedIdx == -1 {
			matchedIdx = i
		}
	}
	if matchedIdx == -1 {
		return false, nil
	}
	remaining := make([]string, 0, len(m.owner.RecoveryHashes)-1)
	remaining = append(remaining, m.owner.RecoveryHashes[:matchedIdx]...)
	remaining = append(remaining, m.owner.RecoveryHashes[matchedIdx+1:]...)
	m.owner.RecoveryHashes = remaining
	return true, nil
}

func (m *MemStore) CreateDevice(d ClientDevice) error {
	if strings.TrimSpace(d.ID) == "" {
		return fmt.Errorf("device id must not be empty")
	}
	if strings.TrimSpace(d.RefreshTokenHash) == "" {
		return fmt.Errorf("refresh token hash must not be empty")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.devices[d.ID]; exists {
		return fmt.Errorf("device %q already exists", d.ID)
	}
	if _, dupHash := m.refreshIndex[d.RefreshTokenHash]; dupHash {
		return fmt.Errorf("duplicate refresh token hash")
	}
	d.Revoked = false
	m.devices[d.ID] = d
	m.refreshIndex[d.RefreshTokenHash] = d.ID
	return nil
}

func (m *MemStore) GetDeviceByRefreshHash(hash string) (*ClientDevice, error) {
	if strings.TrimSpace(hash) == "" {
		return nil, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	id, ok := m.refreshIndex[hash]
	if !ok {
		return nil, nil
	}
	d, ok := m.devices[id]
	if !ok {
		return nil, nil
	}
	cp := d
	return &cp, nil
}

func (m *MemStore) RotateDeviceRefresh(id, newHash, ip, ua string) error {
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("device id must not be empty")
	}
	if strings.TrimSpace(newHash) == "" {
		return fmt.Errorf("new refresh token hash must not be empty")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.devices[id]
	if !ok || d.Revoked {
		return fmt.Errorf("device not found or revoked: %w", ErrNotFound)
	}
	if existingID, dup := m.refreshIndex[newHash]; dup && existingID != id {
		return fmt.Errorf("duplicate refresh token hash")
	}
	delete(m.refreshIndex, d.RefreshTokenHash)
	d.RefreshTokenHash = newHash
	d.LastIP = ip
	d.LastUA = ua
	d.LastUsedAt = m.now().Unix()
	m.devices[id] = d
	m.refreshIndex[newHash] = id
	return nil
}

func (m *MemStore) ListDevices() ([]ClientDevice, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]ClientDevice, 0, len(m.devices))
	for _, d := range m.devices {
		cp := d
		cp.RefreshTokenHash = ""
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LastUsedAt != out[j].LastUsedAt {
			return out[i].LastUsedAt > out[j].LastUsedAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (m *MemStore) IsDeviceActive(id string) (bool, error) {
	if strings.TrimSpace(id) == "" {
		return false, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	d, ok := m.devices[id]
	return ok && !d.Revoked, nil
}

func (m *MemStore) RevokeDevice(id string) error {
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("device id must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	d, ok := m.devices[id]
	if !ok {
		return fmt.Errorf("device not found: %w", ErrNotFound)
	}
	d.Revoked = true
	m.devices[id] = d
	return nil
}

func (m *MemStore) RevokeAllDevices() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, d := range m.devices {
		if !d.Revoked {
			d.Revoked = true
			m.devices[id] = d
		}
	}
	return nil
}

func (m *MemStore) CreatePairingToken(tokenHash string, expiresAt int64) error {
	if strings.TrimSpace(tokenHash) == "" {
		return fmt.Errorf("pairing token hash must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.pairingTokens[tokenHash]; exists {
		return fmt.Errorf("pairing token already exists")
	}
	m.pairingTokens[tokenHash] = pairingTokenEntry{
		expiresAt: expiresAt,
		used:      false,
	}
	return nil
}

func (m *MemStore) ConsumePairingToken(tokenHash string, now int64) (bool, error) {
	if strings.TrimSpace(tokenHash) == "" {
		return false, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	entry, ok := m.pairingTokens[tokenHash]
	if !ok || entry.used || entry.expiresAt < now {
		return false, nil
	}
	entry.used = true
	m.pairingTokens[tokenHash] = entry
	return true, nil
}

func (m *MemStore) PrunePairingTokens(now int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var pruned int64
	for hash, entry := range m.pairingTokens {
		if entry.used || entry.expiresAt < now {
			delete(m.pairingTokens, hash)
			pruned++
		}
	}
	return pruned, nil
}

func (m *MemStore) RegisterMachine(rec MachineRecord) error {
	if strings.TrimSpace(rec.ID) == "" {
		return fmt.Errorf("machine id must not be empty")
	}
	if strings.TrimSpace(rec.Name) == "" {
		return fmt.Errorf("machine name must not be empty")
	}
	if strings.TrimSpace(rec.PubKey) == "" {
		return fmt.Errorf("machine public key must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.machines[rec.ID]; exists {
		return fmt.Errorf("machine %q already exists", rec.ID)
	}
	rec.Revoked = false
	m.machines[rec.ID] = rec
	return nil
}

func (m *MemStore) GetMachine(id string) (*MachineRecord, error) {
	if strings.TrimSpace(id) == "" {
		return nil, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	rec, ok := m.machines[id]
	if !ok {
		return nil, nil
	}
	cp := rec
	return &cp, nil
}

func (m *MemStore) ListMachines() ([]MachineRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]MachineRecord, 0, len(m.machines))
	for _, rec := range m.machines {
		if !rec.Revoked {
			out = append(out, rec)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (m *MemStore) TouchMachine(id string, ts int64) error {
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("machine id must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.machines[id]
	if !ok || rec.Revoked {
		return fmt.Errorf("machine not found or revoked: %w", ErrNotFound)
	}
	rec.LastSeenAt = ts
	m.machines[id] = rec
	return nil
}

func (m *MemStore) UpdateMachineName(id, name string) error {
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("machine id must not be empty")
	}
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return fmt.Errorf("machine name must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.machines[id]
	if !ok || rec.Revoked {
		return fmt.Errorf("machine not found or revoked: %w", ErrNotFound)
	}
	rec.Name = trimmed
	m.machines[id] = rec
	return nil
}

func (m *MemStore) RevokeMachine(id string) error {
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("machine id must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.machines[id]
	if !ok {
		return fmt.Errorf("machine not found: %w", ErrNotFound)
	}
	rec.Revoked = true
	m.machines[id] = rec
	return nil
}

func (m *MemStore) SaveNotifier(n NotifierRecord) error {
	if err := validateNotifierRecord(n); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.notifiers[n.ID] = n
	return nil
}

func (m *MemStore) ListEnabledNotifiers() ([]NotifierRecord, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]NotifierRecord, 0, len(m.notifiers))
	for _, n := range m.notifiers {
		if n.Enabled {
			out = append(out, n)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (m *MemStore) AppendAudit(actor, event, detail, ip string) error {
	if strings.TrimSpace(actor) == "" {
		return fmt.Errorf("audit actor must not be empty")
	}
	if strings.TrimSpace(event) == "" {
		return fmt.Errorf("audit event must not be empty")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.auditLogs) >= maxInMemoryAuditLogs {
		copy(m.auditLogs, m.auditLogs[1:])
		m.auditLogs = m.auditLogs[:maxInMemoryAuditLogs-1]
	}
	m.auditLogs = append(m.auditLogs, AuditEntry{
		Actor:     actor,
		Event:     event,
		Detail:    detail,
		IP:        ip,
		CreatedAt: m.now().Unix(),
	})
	return nil
}

// AuditLogs returns a copy of the bounded in-memory security audit log entries.
func (m *MemStore) AuditLogs() []AuditEntry {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return append([]AuditEntry(nil), m.auditLogs...)
}

func (m *MemStore) GetHubSetting(key string) (valueJSON string, updatedAt int64, found bool, err error) {
	k := strings.TrimSpace(key)
	if k == "" {
		return "", 0, false, nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	entry, ok := m.settings[k]
	if !ok {
		return "", 0, false, nil
	}
	return entry.valueJSON, entry.updatedAt, true, nil
}

func (m *MemStore) SetHubSetting(key, valueJSON string, updatedAt int64) error {
	k := strings.TrimSpace(key)
	if k == "" {
		return fmt.Errorf("hub setting key must not be empty")
	}
	v := strings.TrimSpace(valueJSON)
	if v == "" || !json.Valid([]byte(v)) {
		return fmt.Errorf("hub setting value must be valid JSON")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings[k] = hubSettingEntry{
		valueJSON: v,
		updatedAt: updatedAt,
	}
	return nil
}
