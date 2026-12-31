package store

import (
	"errors"
	"fmt"
	"strings"
)

// ErrNotFound indicates the target record does not exist (or is no longer active).
var ErrNotFound = errors.New("not found")

// ErrOwnerAlreadyInitialized is returned when InitOwner is called on a Hub
// store that already contains an owner_auth record.
var ErrOwnerAlreadyInitialized = errors.New("hub owner is already initialized")

type OwnerAuth struct {
	PasswordHash   string
	TOTPSecret     string
	VaultSalt      []byte
	OwnerPubKey    string
	RecoveryHashes []string
	JWTSecret      []byte
}

type ClientDevice struct {
	ID               string `json:"id"`
	Label            string `json:"label"`
	RefreshTokenHash string `json:"-"`
	LastIP           string `json:"last_ip"`
	LastUA           string `json:"last_ua"`
	CreatedAt        int64  `json:"created_at"`
	LastUsedAt       int64  `json:"last_used_at"`
	Revoked          bool   `json:"revoked"`
}

type MachineRecord struct {
	ID         string `json:"machine_id"`
	Name       string `json:"name"`
	OS         string `json:"os"`
	PubKey     string `json:"-"`
	LastSeenAt int64  `json:"last_seen_at"`
	Revoked    bool   `json:"revoked"`
}

type NotifierRecord struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"` // ntfy | bark | webhook
	Name       string `json:"name"`
	ConfigJSON string `json:"config_json"`
	Enabled    bool   `json:"enabled"`
}

// AuditEntry captures a single Hub security audit event in memory.
type AuditEntry struct {
	Actor     string
	Event     string
	Detail    string
	IP        string
	CreatedAt int64
}

// HubStore defines the minimal Pure Relay Hub persistence contract shared by
// both the SQLite-backed Store and the pure-Go zero-SQLite MemStore.
type HubStore interface {
	Close() error

	InitOwner(o OwnerAuth) error
	GetOwner() (*OwnerAuth, error)
	ConsumeRecoveryCode(code string) (bool, error)

	CreateDevice(d ClientDevice) error
	GetDeviceByRefreshHash(hash string) (*ClientDevice, error)
	RotateDeviceRefresh(id, newHash, ip, ua string) error
	ListDevices() ([]ClientDevice, error)
	IsDeviceActive(id string) (bool, error)
	RevokeDevice(id string) error
	RevokeAllDevices() error

	CreatePairingToken(tokenHash string, expiresAt int64) error
	ConsumePairingToken(tokenHash string, now int64) (bool, error)
	PrunePairingTokens(now int64) (int64, error)

	RegisterMachine(m MachineRecord) error
	GetMachine(id string) (*MachineRecord, error)
	ListMachines() ([]MachineRecord, error)
	TouchMachine(id string, ts int64) error
	UpdateMachineName(id, name string) error
	RevokeMachine(id string) error

	SaveNotifier(n NotifierRecord) error
	ListEnabledNotifiers() ([]NotifierRecord, error)

	AppendAudit(actor, event, detail, ip string) error

	GetHubSetting(key string) (valueJSON string, updatedAt int64, found bool, err error)
	SetHubSetting(key, valueJSON string, updatedAt int64) error
}

func validateOwnerAuth(o OwnerAuth) error {
	if strings.TrimSpace(o.PasswordHash) == "" {
		return fmt.Errorf("password hash must not be empty")
	}
	if strings.TrimSpace(o.TOTPSecret) == "" {
		return fmt.Errorf("totp secret must not be empty")
	}
	if len(o.VaultSalt) == 0 {
		return fmt.Errorf("vault salt must not be empty")
	}
	if strings.TrimSpace(o.OwnerPubKey) == "" {
		return fmt.Errorf("owner public key must not be empty")
	}
	if len(o.JWTSecret) == 0 {
		return fmt.Errorf("jwt secret must not be empty")
	}
	return nil
}

func validateNotifierRecord(n NotifierRecord) error {
	if strings.TrimSpace(n.ID) == "" {
		return fmt.Errorf("notifier id must not be empty")
	}
	if strings.TrimSpace(n.Kind) == "" {
		return fmt.Errorf("notifier kind must not be empty")
	}
	if strings.TrimSpace(n.Name) == "" {
		return fmt.Errorf("notifier name must not be empty")
	}
	if strings.TrimSpace(n.ConfigJSON) == "" {
		return fmt.Errorf("notifier config must not be empty")
	}
	return nil
}
