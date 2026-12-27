package secrets

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	secretsSubdirName = "secrets"
	cliEnvFileName    = "cli_env.json"
	cliEnvFileVersion = 1

	SourceHydraSecret = "hydra_secret"
	SourceHostEnv     = "host_env"
	SourceUnset       = "unset"
)

var (
	// ErrInvalidInput indicates a rejected env_key or API key value.
	ErrInvalidInput = errors.New("invalid api key input")
	// ErrUnsafeSecretPath indicates secrets/ or cli_env.json is a symlink, junction,
	// or unexpected file type (fail-closed security guard).
	ErrUnsafeSecretPath = errors.New("unsafe secret storage path")
)

type storedSecretEntry struct {
	Value     string `json:"value"`
	UpdatedAt int64  `json:"updated_at"`
}

type cliEnvFile struct {
	Version int                          `json:"version"`
	Entries map[string]storedSecretEntry `json:"entries"`
}

// StoreOptions configures optional injectable dependencies for deterministic tests.
type StoreOptions struct {
	HostEnvLookup func(key string) (string, bool)
	NowFn         func() time.Time
}

// Store manages write-only local official provider API keys stored exclusively
// in <configDir>/secrets/cli_env.json (directory 0700, file 0600, atomic writes,
// symlink-rejected). Plaintext key values are never returned by List/Set/Delete.
type Store struct {
	mu         sync.RWMutex
	secretsDir string
	filePath   string
	hostEnvFn  func(string) (string, bool)
	nowFn      func() time.Time
}

// NewStore constructs a Store rooted at <configDir>/secrets/cli_env.json.
func NewStore(configDir string) *Store {
	return NewStoreWithOptions(configDir, StoreOptions{})
}

// NewStoreWithOptions constructs a Store with injectable host env lookup and clock.
func NewStoreWithOptions(configDir string, opts StoreOptions) *Store {
	cleanDir := filepath.Clean(strings.TrimSpace(configDir))
	secretsDir := filepath.Join(cleanDir, secretsSubdirName)
	hostEnvFn := opts.HostEnvLookup
	if hostEnvFn == nil {
		hostEnvFn = os.LookupEnv
	}
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Store{
		secretsDir: secretsDir,
		filePath:   filepath.Join(secretsDir, cliEnvFileName),
		hostEnvFn:  hostEnvFn,
		nowFn:      nowFn,
	}
}

// FilePath returns the absolute/clean path to cli_env.json.
func (s *Store) FilePath() string {
	if s == nil {
		return ""
	}
	return s.filePath
}

// SecretsDir returns the path to the secrets directory.
func (s *Store) SecretsDir() string {
	if s == nil {
		return ""
	}
	return s.secretsDir
}

// MaskAPIKey produces a safe suffix-only mask without ever exposing key prefixes or plaintext.
//   - len >= 12 -> "••••" + last 4 bytes
//   - 8 <= len < 12 -> "••••" + last 2 bytes
//   - 1 <= len < 8 -> "••••"
//   - empty -> ""
func MaskAPIKey(raw string) string {
	trimmed := strings.TrimSpace(raw)
	n := len(trimmed)
	if n == 0 {
		return ""
	}
	if n >= 12 {
		return "••••" + trimmed[n-4:]
	}
	if n >= 8 {
		return "••••" + trimmed[n-2:]
	}
	return "••••"
}

// List returns the write-only status of all 6 allowlisted official provider API keys
// in canonical order. Plaintext values are never returned.
func (s *Store) List() ([]protocol.MachineAPIKeyItem, error) {
	if s == nil {
		return nil, fmt.Errorf("secret store is nil")
	}
	s.mu.RLock()
	entries, err := s.readLocked()
	s.mu.RUnlock()
	if err != nil {
		return nil, err
	}

	specs := clidesc.AllAPIKeySpecs()
	items := make([]protocol.MachineAPIKeyItem, 0, len(specs))
	for _, spec := range specs {
		items = append(items, s.buildItem(spec, entries))
	}
	return items, nil
}

// Set validates envKey against the hardcoded 6-key whitelist, validates and trims
// rawValue, atomically writes <configDir>/secrets/cli_env.json (0700/0600), and
// returns the resulting masked MachineAPIKeyItem (never plaintext).
func (s *Store) Set(envKey, rawValue string) (protocol.MachineAPIKeyItem, error) {
	if s == nil {
		return protocol.MachineAPIKeyItem{}, fmt.Errorf("secret store is nil")
	}
	spec, ok := clidesc.AllowedAPIKeySpec(envKey)
	if !ok {
		return protocol.MachineAPIKeyItem{}, fmt.Errorf("%w: unsupported official api key %q", ErrInvalidInput, envKey)
	}
	val, err := clidesc.NormalizeAndValidateAPIKeyValue(rawValue)
	if err != nil {
		return protocol.MachineAPIKeyItem{}, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := s.readLocked()
	if err != nil {
		return protocol.MachineAPIKeyItem{}, err
	}
	entries[spec.EnvKey] = storedSecretEntry{
		Value:     val,
		UpdatedAt: s.nowFn().Unix(),
	}
	if err := s.writeLocked(entries); err != nil {
		return protocol.MachineAPIKeyItem{}, err
	}
	return s.buildItem(spec, entries), nil
}

// Delete removes envKey from Hydra's local secret file and returns the effective
// fallback status ("host_env" if present in host environment, otherwise "unset").
func (s *Store) Delete(envKey string) (protocol.MachineAPIKeyItem, error) {
	if s == nil {
		return protocol.MachineAPIKeyItem{}, fmt.Errorf("secret store is nil")
	}
	spec, ok := clidesc.AllowedAPIKeySpec(envKey)
	if !ok {
		return protocol.MachineAPIKeyItem{}, fmt.Errorf("%w: unsupported official api key %q", ErrInvalidInput, envKey)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := s.readLocked()
	if err != nil {
		return protocol.MachineAPIKeyItem{}, err
	}
	if _, exists := entries[spec.EnvKey]; exists {
		delete(entries, spec.EnvKey)
		if err := s.writeLocked(entries); err != nil {
			return protocol.MachineAPIKeyItem{}, err
		}
	}
	return s.buildItem(spec, entries), nil
}

// EnvForCLI returns KEY=VALUE overrides strictly scoped to cliID's
// AllowedAPIKeyEnvs from cli_env.json. Unknown CLIs, CLIs with no allowed API keys
// (e.g. "agy"), or unreadable/unsafe secret paths fail closed and return nil.
func (s *Store) EnvForCLI(cliID string) []string {
	if s == nil {
		return nil
	}
	spec, ok := clidesc.LookupSpec(cliID)
	if !ok || len(spec.AllowedAPIKeyEnvs) == 0 {
		return nil
	}

	s.mu.RLock()
	entries, err := s.readLocked()
	s.mu.RUnlock()
	if err != nil || len(entries) == 0 {
		return nil
	}

	out := make([]string, 0, len(spec.AllowedAPIKeyEnvs))
	for _, envKey := range spec.AllowedAPIKeyEnvs {
		entry, exists := entries[envKey]
		if !exists {
			continue
		}
		if err := clidesc.ValidateAPIKeyEnvValue(entry.Value); err != nil {
			continue
		}
		out = append(out, envKey+"="+entry.Value)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *Store) buildItem(spec clidesc.APIKeySpec, entries map[string]storedSecretEntry) protocol.MachineAPIKeyItem {
	consumers := make([]string, len(spec.Consumers))
	copy(consumers, spec.Consumers)
	item := protocol.MachineAPIKeyItem{
		EnvKey:      spec.EnvKey,
		ProviderID:  spec.ProviderID,
		DisplayName: spec.DisplayName,
		Source:      SourceUnset,
		Consumers:   consumers,
	}
	if entry, ok := entries[spec.EnvKey]; ok && strings.TrimSpace(entry.Value) != "" {
		item.Source = SourceHydraSecret
		item.MaskedHint = MaskAPIKey(entry.Value)
		item.UpdatedAt = entry.UpdatedAt
		return item
	}
	if s.hostEnvFn != nil {
		if hostVal, ok := s.hostEnvFn(spec.EnvKey); ok && strings.TrimSpace(hostVal) != "" {
			item.Source = SourceHostEnv
			item.MaskedHint = MaskAPIKey(hostVal)
			return item
		}
	}
	return item
}

func (s *Store) checkPathsSafeLocked() error {
	if info, err := os.Lstat(s.secretsDir); err == nil {
		if fssec.IsReparseOrSymlink(info) || !info.IsDir() {
			return fmt.Errorf("%w: secrets directory must be a real directory", ErrUnsafeSecretPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect secrets directory: %w", err)
	}

	if finfo, err := os.Lstat(s.filePath); err == nil {
		if fssec.IsReparseOrSymlink(finfo) || !finfo.Mode().IsRegular() {
			return fmt.Errorf("%w: cli_env.json must be a regular file", ErrUnsafeSecretPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect secrets file: %w", err)
	}
	return nil
}

func (s *Store) readLocked() (map[string]storedSecretEntry, error) {
	if err := s.checkPathsSafeLocked(); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return make(map[string]storedSecretEntry), nil
		}
		return nil, fmt.Errorf("read local api key store: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return make(map[string]storedSecretEntry), nil
	}
	var doc cliEnvFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse local api key store: invalid json")
	}
	out := make(map[string]storedSecretEntry, len(doc.Entries))
	for k, entry := range doc.Entries {
		if _, ok := clidesc.AllowedAPIKeySpec(k); !ok {
			continue
		}
		if err := clidesc.ValidateAPIKeyEnvValue(entry.Value); err != nil {
			continue
		}
		out[k] = entry
	}
	return out, nil
}

func (s *Store) writeLocked(entries map[string]storedSecretEntry) error {
	if err := s.checkPathsSafeLocked(); err != nil {
		return err
	}
	if err := fssec.EnsurePrivateDir(s.secretsDir); err != nil {
		return fmt.Errorf("prepare secrets directory: %w", err)
	}
	if err := s.checkPathsSafeLocked(); err != nil {
		return err
	}
	doc := cliEnvFile{
		Version: cliEnvFileVersion,
		Entries: entries,
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("encode local api key store: %w", err)
	}
	data = append(data, '\n')
	if err := fssec.WriteFileAtomic(s.filePath, data, 0o600); err != nil {
		return fmt.Errorf("write local api key store: %w", err)
	}
	return nil
}
