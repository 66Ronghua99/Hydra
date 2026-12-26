package config

import (
	"bytes"
	"errors"
	"fmt"
	"os"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	"gopkg.in/yaml.v3"
)

// ValidateCandidate runs strict validation and default normalization on a candidate
// Config without writing it to disk.
func ValidateCandidate(cfg *Config) error {
	if cfg == nil {
		return fmt.Errorf("config must not be nil")
	}
	return validateAndApplyDefaults(cfg, true, "")
}

// ResolvePathWithDeepestAncestor resolves symlinks on cleanAbs or, when cleanAbs
// does not yet exist, resolves its deepest existing ancestor and re-appends the
// remaining suffix. Returns (resolved, false) on symlink loops or errors.
func ResolvePathWithDeepestAncestor(cleanAbs string) (string, bool) {
	return resolvePathWithDeepestAncestor(cleanAbs, 0)
}

// Clone returns a deep copy of cfg safe to mutate independently of live state.
func Clone(cfg *Config) *Config {
	if cfg == nil {
		return nil
	}
	cp := *cfg
	if cfg.AllowedRoots != nil {
		cp.AllowedRoots = append([]string(nil), cfg.AllowedRoots...)
	}
	if cfg.EnabledCLIs != nil {
		cp.EnabledCLIs = append([]string(nil), cfg.EnabledCLIs...)
	}
	if cfg.SecretDenyGlobs != nil {
		cp.SecretDenyGlobs = append([]string(nil), cfg.SecretDenyGlobs...)
	}
	if cfg.CLIPolicies != nil {
		cp.CLIPolicies = make(map[string]CLIPolicy, len(cfg.CLIPolicies))
		for k, v := range cfg.CLIPolicies {
			pv := v
			if v.AllowedModels != nil {
				pv.AllowedModels = append([]string(nil), v.AllowedModels...)
			}
			cp.CLIPolicies[k] = pv
		}
	}
	if cfg.Checkpoints.Enabled != nil {
		b := *cfg.Checkpoints.Enabled
		cp.Checkpoints.Enabled = &b
	}
	if cfg.Accounts.Enabled != nil {
		b := *cfg.Accounts.Enabled
		cp.Accounts.Enabled = &b
	}
	if cfg.Accounts.AllowRemoteLogin != nil {
		b := *cfg.Accounts.AllowRemoteLogin
		cp.Accounts.AllowRemoteLogin = &b
	}
	if cfg.Accounts.DefaultKeepAlive != nil {
		b := *cfg.Accounts.DefaultKeepAlive
		cp.Accounts.DefaultKeepAlive = &b
	}
	return &cp
}

// SavePreservingYAML validates candidate, patches only changedKeys in the existing
// config.yaml YAML AST (preserving comments and unknown keys), verifies a full
// round-trip parse+validate, backs up the existing file to <path>.bak (0600), and
// atomically replaces <path> (0600).
func SavePreservingYAML(path string, candidate *Config, changedKeys []string) (backupCreated bool, err error) {
	if candidate == nil {
		return false, fmt.Errorf("config must not be nil")
	}
	validated := Clone(candidate)
	if err := validateAndApplyDefaults(validated, true, path); err != nil {
		return false, err
	}

	var (
		origRaw    []byte
		origExists bool
		doc        yaml.Node
	)
	if info, lerr := os.Lstat(path); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return false, fmt.Errorf("refusing to modify symlink config file %s", path)
		}
		if !info.Mode().IsRegular() {
			return false, fmt.Errorf("config path %s is not a regular file", path)
		}
		origRaw, err = os.ReadFile(path)
		if err != nil {
			return false, fmt.Errorf("read existing config %s: %w", path, err)
		}
		origExists = true
		if len(bytes.TrimSpace(origRaw)) > 0 {
			if err := yaml.Unmarshal(origRaw, &doc); err != nil {
				return false, fmt.Errorf("parse existing config yaml %s: %w", path, err)
			}
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return false, fmt.Errorf("stat config %s: %w", path, lerr)
	}

	var newYAML []byte
	if !origExists || len(doc.Content) == 0 || len(changedKeys) == 0 {
		newYAML, err = yaml.Marshal(validated)
		if err != nil {
			return false, fmt.Errorf("marshal config yaml: %w", err)
		}
	} else {
		rootMap := doc.Content[0]
		if rootMap.Kind != yaml.MappingNode {
			return false, fmt.Errorf("invalid config yaml: top-level document must be a mapping")
		}
		for _, key := range changedKeys {
			val, ok := configFieldValueForKey(validated, key)
			if !ok {
				return false, fmt.Errorf("unsupported config patch key %q", key)
			}
			valNode, encErr := encodeYAMLNode(val)
			if encErr != nil {
				return false, fmt.Errorf("encode yaml key %q: %w", key, encErr)
			}
			setYAMLMappingKey(rootMap, key, valNode)
		}
		var buf bytes.Buffer
		enc := yaml.NewEncoder(&buf)
		enc.SetIndent(2)
		if err := enc.Encode(&doc); err != nil {
			_ = enc.Close()
			return false, fmt.Errorf("encode patched config yaml: %w", err)
		}
		if err := enc.Close(); err != nil {
			return false, fmt.Errorf("flush patched config yaml: %w", err)
		}
		newYAML = buf.Bytes()
	}

	// Round-trip self-check: guarantee the serialized YAML loads and passes strict validation.
	var roundTrip Config
	if err := yaml.Unmarshal(newYAML, &roundTrip); err != nil {
		return false, fmt.Errorf("round-trip unmarshal failed: %w", err)
	}
	if err := validateAndApplyDefaults(&roundTrip, true, path); err != nil {
		return false, fmt.Errorf("round-trip validation failed: %w", err)
	}

	if origExists {
		if err := fssec.WriteFileAtomic(path+".bak", origRaw, 0o600); err != nil {
			return false, fmt.Errorf("write config backup: %w", err)
		}
		backupCreated = true
	}
	if err := fssec.WriteFileAtomic(path, newYAML, 0o600); err != nil {
		return backupCreated, fmt.Errorf("write config file: %w", err)
	}
	return backupCreated, nil
}

func configFieldValueForKey(cfg *Config, key string) (any, bool) {
	switch key {
	case "machine_name":
		return cfg.MachineName, true
	case "allowed_roots":
		return cfg.AllowedRoots, true
	case "enabled_clis":
		return cfg.EnabledCLIs, true
	case "cli_policies":
		return cfg.CLIPolicies, true
	case "mode":
		return cfg.Mode, true
	case "network":
		return cfg.Network, true
	default:
		return nil, false
	}
}

func encodeYAMLNode(v any) (*yaml.Node, error) {
	raw, err := yaml.Marshal(v)
	if err != nil {
		return nil, err
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	if len(doc.Content) == 0 {
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!null"}, nil
	}
	return doc.Content[0], nil
}

func setYAMLMappingKey(mapping *yaml.Node, key string, val *yaml.Node) {
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if mapping.Content[i].Kind == yaml.ScalarNode && mapping.Content[i].Value == key {
			// Preserve key comments while updating value node.
			val.HeadComment = mapping.Content[i+1].HeadComment
			val.LineComment = mapping.Content[i+1].LineComment
			val.FootComment = mapping.Content[i+1].FootComment
			mapping.Content[i+1] = val
			return
		}
	}
	mapping.Content = append(mapping.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
		val,
	)
}
