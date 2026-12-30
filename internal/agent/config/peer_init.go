package config

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/crypto"
)

// defaultStandalonePeerAllowedRoots returns the user's home directory when safe
// (non-root), falling back to defaultEnrollAllowedRoots().
func defaultStandalonePeerAllowedRoots() []string {
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		cleaned := filepath.Clean(home)
		if !fspolicy.IsFilesystemRoot(cleaned) {
			return []string{cleaned}
		}
	}
	return defaultEnrollAllowedRoots()
}

// EnsureStandalonePeerConfig initializes configDir, machine.key, and config.yaml
// if missing so agent-server can start in zero-Hub standalone P2P mode.
// Existing config.yaml and machine.key files are preserved without overwriting.
func EnsureStandalonePeerConfig(
	configDir string,
	peerListen string,
	peerDiscoverable *bool,
) (*Config, ed25519.PublicKey, ed25519.PrivateKey, error) {
	if strings.TrimSpace(configDir) == "" {
		configDir = DefaultConfigDir()
	}
	if err := ensureSecureDir(configDir); err != nil {
		return nil, nil, nil, fmt.Errorf("prepare config dir: %w", err)
	}
	mPub, mPriv, err := LoadOrCreateMachineKey(filepath.Join(configDir, "machine.key"))
	if err != nil {
		return nil, nil, nil, fmt.Errorf("ensure machine key: %w", err)
	}

	cfgPath := filepath.Join(configDir, "config.yaml")
	cfg, err := Load(cfgPath)
	if err == nil {
		modified := false
		if strings.TrimSpace(cfg.MachineID) == "" {
			id, idErr := crypto.RandomToken("m_", 8)
			if idErr != nil {
				return nil, nil, nil, fmt.Errorf("generate machine_id: %w", idErr)
			}
			cfg.MachineID = id
			modified = true
		}
		if strings.TrimSpace(cfg.MachineName) == "" {
			cfg.MachineName = defaultMachineHostname()
			modified = true
		}
		if modified {
			if saveErr := Save(cfgPath, cfg); saveErr != nil {
				return nil, nil, nil, fmt.Errorf("persist initialized config: %w", saveErr)
			}
		}
		return cfg, mPub, mPriv, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil, fmt.Errorf("load config: %w", err)
	}

	machineID, err := crypto.RandomToken("m_", 8)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("generate machine_id: %w", err)
	}
	discVal := true
	if peerDiscoverable != nil {
		discVal = *peerDiscoverable
	}
	listen := strings.TrimSpace(peerListen)
	if listen == "" {
		listen = DefaultPeerListen
	}

	cfg = &Config{
		MachineID:        machineID,
		MachineName:      defaultMachineHostname(),
		Mode:             ModeControl,
		AllowedRoots:     defaultStandalonePeerAllowedRoots(),
		EnabledCLIs:      clidesc.SupportedIDs(),
		PeerEnabled:      true,
		PeerListen:       listen,
		PeerDiscoverable: &discVal,
	}
	if err := Save(cfgPath, cfg); err != nil {
		return nil, nil, nil, fmt.Errorf("save standalone peer config: %w", err)
	}
	return cfg, mPub, mPriv, nil
}

func defaultMachineHostname() string {
	host, err := os.Hostname()
	host = strings.TrimSpace(host)
	if err != nil || host == "" {
		return "hydra-node"
	}
	return host
}
