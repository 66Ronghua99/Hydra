package sysconfig

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

const (
	maxAllowedRootsCount  = 64
	maxAllowedModelsCount = 64
	maxModelNameBytes     = 256
	maxMachineNameRunes   = 64
)

// MachineConfigManagerOptions configures a unified MachineConfigManager.
type MachineConfigManagerOptions struct {
	ConfigPath string
	Initial    *config.Config
	Guard      *guard.Guard
	HomeDir    string
	GOOS         string
	DiscoverFn   func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error)
	OnApply      func(ctx context.Context, next *config.Config) []string
	RestartCapFn func() *protocol.AgentRestartCapability
}

// MachineConfigManager serializes all config.yaml persistence (mode, network, and
// hot-editable machine configuration) under a single mutex, enforces fail-closed
// validation and anti-brick YAML AST preservation + .bak backup, and coordinates
// atomic hot-reload across agent-server subsystems.
type MachineConfigManager struct {
	mu           sync.Mutex
	cfgPath      string
	current      *config.Config
	guard        *guard.Guard
	homeDir      string
	goos         string
	discoverFn   func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error)
	onApply      func(ctx context.Context, next *config.Config) []string
	restartCapFn func() *protocol.AgentRestartCapability
}

// NewMachineConfigManager constructs a thread-safe unified config manager.
func NewMachineConfigManager(opts MachineConfigManagerOptions) *MachineConfigManager {
	initial := config.Clone(opts.Initial)
	if initial == nil {
		initial = &config.Config{}
	}
	home := strings.TrimSpace(opts.HomeDir)
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home != "" {
		home = filepath.Clean(home)
	}
	goos := strings.TrimSpace(opts.GOOS)
	if goos == "" {
		goos = goruntime.GOOS
	}
	discoverFn := opts.DiscoverFn
	if discoverFn == nil {
		discoverFn = config.DiscoverCLIBinaries
	}
	return &MachineConfigManager{
		cfgPath:      strings.TrimSpace(opts.ConfigPath),
		current:      initial,
		guard:        opts.Guard,
		homeDir:      home,
		goos:         goos,
		discoverFn:   discoverFn,
		onApply:      opts.OnApply,
		restartCapFn: opts.RestartCapFn,
	}
}

// SetOnApply registers the hot-reload callback invoked after config.yaml is persisted.
func (m *MachineConfigManager) SetOnApply(fn func(ctx context.Context, next *config.Config) []string) {
	m.mu.Lock()
	m.onApply = fn
	m.mu.Unlock()
}

// SetRestartCapFn registers an optional callback that supplies read-only
// agent-server restart capability metadata on GetMachineConfig responses.
func (m *MachineConfigManager) SetRestartCapFn(fn func() *protocol.AgentRestartCapability) {
	m.mu.Lock()
	m.restartCapFn = fn
	m.mu.Unlock()
}

// ConfigPath returns the managed config.yaml file path.
func (m *MachineConfigManager) ConfigPath() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	p := m.cfgPath
	m.mu.Unlock()
	return p
}

// SnapshotConfig returns a deep-cloned copy of the current machine configuration.
func (m *MachineConfigManager) SnapshotConfig() *config.Config {
	if m == nil {
		return &config.Config{}
	}
	m.mu.Lock()
	clone := config.Clone(m.current)
	m.mu.Unlock()
	if clone == nil {
		return &config.Config{}
	}
	return clone
}

// PersistMode atomically updates the `mode` key in config.yaml under the unified cfgMu.
func (m *MachineConfigManager) PersistMode(mode string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	candidate := config.Clone(m.current)
	candidate.Mode = mode
	if m.cfgPath != "" {
		if _, err := config.SavePreservingYAML(m.cfgPath, candidate, []string{"mode"}); err != nil {
			return err
		}
	}
	m.current = candidate
	return nil
}

// PersistNetwork atomically updates the `network` key in config.yaml under the unified cfgMu.
func (m *MachineConfigManager) PersistNetwork(netCfg updater.NetworkConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	candidate := config.Clone(m.current)
	candidate.Network = netCfg
	if m.cfgPath != "" {
		if _, err := config.SavePreservingYAML(m.cfgPath, candidate, []string{"network"}); err != nil {
			return err
		}
	}
	m.current = candidate
	return nil
}

// GetMachineConfig returns a safe, credential-free snapshot of the hot-editable configuration.
func (m *MachineConfigManager) GetMachineConfig() protocol.GetMachineConfigResponse {
	m.mu.Lock()
	snap := m.buildViewLocked(m.current)
	capFn := m.restartCapFn
	m.mu.Unlock()
	if capFn != nil {
		snap.RestartCapability = capFn()
	}
	return snap
}

func (m *MachineConfigManager) buildViewLocked(cfg *config.Config) protocol.GetMachineConfigResponse {
	mode := cfg.Mode
	if m.guard != nil {
		mode = m.guard.Mode()
	}
	if mode == "" {
		mode = config.ModeControl
	}
	roots := make([]string, len(cfg.AllowedRoots))
	copy(roots, cfg.AllowedRoots)
	enabled := make([]string, len(cfg.EnabledCLIs))
	copy(enabled, cfg.EnabledCLIs)
	supported := make([]string, len(config.SupportedCLIs))
	copy(supported, config.SupportedCLIs)

	policies := make(map[string]protocol.MachineCLIPolicyView, len(config.SupportedCLIs))
	for _, cli := range config.SupportedCLIs {
		pol, ok := cfg.CLIPolicies[cli]
		if !ok {
			pol = config.CLIPolicy{
				DefaultPermission: "default",
				AllowFullAccess:   true,
			}
		}
		var models []string
		if len(pol.AllowedModels) > 0 {
			models = append([]string(nil), pol.AllowedModels...)
		}
		defPerm := strings.TrimSpace(pol.DefaultPermission)
		if defPerm == "" {
			defPerm = "default"
		}
		policies[cli] = protocol.MachineCLIPolicyView{
			BinaryPath:           strings.TrimSpace(pol.BinaryPath),
			DefaultPermission:    defPerm,
			AllowFullAccess:      pol.AllowFullAccess,
			AllowedModels:        models,
			DisableNativeRuntime: pol.DisableNativeRuntime,
		}
	}

	return protocol.GetMachineConfigResponse{
		MachineID:               cfg.MachineID,
		MachineName:             cfg.MachineName,
		Mode:                    mode,
		OS:                      m.goos,
		HomeDir:                 m.homeDir,
		ConfigPath:              m.cfgPath,
		AllowedRoots:            roots,
		UnrestrictedRootWarning: cfg.HasUnrestrictedRoot(),
		EnabledCLIs:             enabled,
		SupportedCLIs:           supported,
		CLIDescriptors:          clidesc.DescriptorViews(),
		CLIPolicies:             policies,
	}
}

// DiscoverCLIBinaries runs controlled, zero-exec discovery of vetted CLI executables.
func (m *MachineConfigManager) DiscoverCLIBinaries(req protocol.DiscoverCLIBinariesRequest) (*protocol.DiscoverCLIBinariesResponse, *protocol.RPCError) {
	cli := strings.TrimSpace(req.CLI)
	if cli != "" {
		cli = clidesc.NormalizeAgentType(cli)
		if !config.IsSupportedCLI(cli) {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("unsupported cli %q", req.CLI),
			}
		}
	}

	m.mu.Lock()
	policies := cloneCLIPolicyMap(m.current.CLIPolicies)
	m.mu.Unlock()

	var policy *fspolicy.Policy
	if m.guard != nil {
		policy = m.guard.FSPolicy()
	}
	resp, err := m.discoverFn(config.DiscoverCLIBinariesOptions{
		CLI:                cli,
		GOOS:               m.goos,
		HomeDir:            m.homeDir,
		FSPolicy:           policy,
		ConfiguredPolicies: policies,
	})
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}
	return resp, nil
}

// UpdateMachineConfig validates, atomically backs up and persists config.yaml preserving
// unknown YAML fields/comments, and hot-reloads all agent-server subsystems.
func (m *MachineConfigManager) UpdateMachineConfig(ctx context.Context, req protocol.UpdateMachineConfigPayload) (*protocol.UpdateMachineConfigResponse, *protocol.RPCError) {
	if req.MachineName == nil && req.AllowedRoots == nil && req.EnabledCLIs == nil && len(req.CLIPolicies) == 0 {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: "at least one configuration field must be provided",
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	// Re-check read-only state under m.mu to eliminate any TOCTOU window between
	// ControlGuard.VerifyWrite and acquiring the unified config mutex.
	if m.guard != nil && m.guard.Mode() == config.ModeReadOnly {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrMachineReadOnly,
			Message: "machine is in read-only kill-switch mode",
		}
	}

	candidate := config.Clone(m.current)
	if candidate.CLIPolicies == nil {
		candidate.CLIPolicies = defaultCLIPolicies()
	}
	var (
		changedKeys []string
		warnings    []string
	)

	// 1. Validate machine_name.
	if req.MachineName != nil {
		name, rpcErr := validateMachineName(*req.MachineName)
		if rpcErr != nil {
			return nil, rpcErr
		}
		candidate.MachineName = name
		changedKeys = append(changedKeys, "machine_name")
	}

	// 2. Validate allowed_roots (including broad-root confirmation gate).
	if req.AllowedRoots != nil {
		roots, rpcErr := m.validateAllowedRootsLocked(*req.AllowedRoots, req.ConfirmBroadRoot)
		if rpcErr != nil {
			return nil, rpcErr
		}
		candidate.AllowedRoots = roots
		changedKeys = append(changedKeys, "allowed_roots")
	}

	// 3. Validate enabled_clis.
	if req.EnabledCLIs != nil {
		clis, rpcErr := validateEnabledCLIs(*req.EnabledCLIs)
		if rpcErr != nil {
			return nil, rpcErr
		}
		candidate.EnabledCLIs = clis
		changedKeys = append(changedKeys, "enabled_clis")
	}

	// 4. Validate cli_policies (including controlled binary_path allowlist & allow_full_access downgrade).
	if len(req.CLIPolicies) > 0 {
		polWarnings, rpcErr := m.applyCLIPolicyPatchesLocked(candidate, req.CLIPolicies)
		if rpcErr != nil {
			return nil, rpcErr
		}
		warnings = append(warnings, polWarnings...)
		changedKeys = append(changedKeys, "cli_policies")
	}

	// 5. Full in-memory pre-flight validation + candidate FSPolicy construction.
	if err := config.ValidateCandidate(candidate); err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}
	_ = fspolicy.New(fspolicy.Options{
		AllowedRoots:    candidate.AllowedRoots,
		SecretDenyGlobs: candidate.SecretDenyGlobs,
		HomeDir:         m.homeDir,
	})

	// 6. Anti-brick persistence (YAML node preservation + round-trip check + .bak + atomic swap).
	var backupCreated bool
	if m.cfgPath != "" {
		var saveErr error
		backupCreated, saveErr = config.SavePreservingYAML(m.cfgPath, candidate, changedKeys)
		if saveErr != nil {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrInternal,
				Message: fmt.Sprintf("persist machine config: %v", saveErr),
			}
		}
	}

	// 7. Commit in-memory state and hot-reload all subsystems under cfgMu.
	m.current = candidate
	if m.onApply != nil {
		applyWarnings := m.onApply(ctx, config.Clone(candidate))
		warnings = append(warnings, applyWarnings...)
	}

	view := m.buildViewLocked(m.current)
	return &protocol.UpdateMachineConfigResponse{
		Config:        view,
		HotReloaded:   true,
		BackupCreated: backupCreated,
		Warnings:      warnings,
	}, nil
}

func validateMachineName(raw string) (string, *protocol.RPCError) {
	if hasDisallowedControlChars(raw) {
		return "", &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: "machine_name must not contain control characters",
		}
	}
	trimmed := strings.TrimSpace(raw)
	n := utf8.RuneCountInString(trimmed)
	if n < 1 || n > maxMachineNameRunes {
		return "", &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("machine_name must be 1..%d characters", maxMachineNameRunes),
		}
	}
	return trimmed, nil
}

func (m *MachineConfigManager) validateAllowedRootsLocked(rawRoots []string, confirmBroadRoot bool) ([]string, *protocol.RPCError) {
	if len(rawRoots) < 1 || len(rawRoots) > maxAllowedRootsCount {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("allowed_roots must contain 1..%d entries", maxAllowedRootsCount),
		}
	}

	var probePolicy *fspolicy.Policy
	if m.guard != nil {
		probePolicy = m.guard.FSPolicy()
	}
	if probePolicy == nil {
		probePolicy = fspolicy.New(fspolicy.Options{
			AllowedRoots:    m.current.AllowedRoots,
			SecretDenyGlobs: m.current.SecretDenyGlobs,
			HomeDir:         m.homeDir,
		})
	}

	existingBroad := make(map[string]struct{})
	for _, r := range m.current.AllowedRoots {
		canon := canonicalizeRootForComparison(r)
		if isBroadRootPath(canon, m.homeDir, m.goos) {
			existingBroad[broadRootKey(canon, m.goos)] = struct{}{}
		}
	}

	seen := make(map[string]struct{}, len(rawRoots))
	out := make([]string, 0, len(rawRoots))
	for _, raw := range rawRoots {
		if hasDisallowedControlChars(raw) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "allowed_root contains control characters"}
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "allowed_root must not be empty"}
		}
		if hasRawTraversalSegment(trimmed) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "allowed_root must not contain '..' path segments"}
		}
		if isUNCOrWindowsDevicePrefix(trimmed) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "UNC and Windows device paths are forbidden in allowed_roots"}
		}
		if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("unsafe allowed_root path %q", trimmed)}
		}
		if !filepath.IsAbs(trimmed) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("allowed_root must be an absolute path: %q", trimmed)}
		}

		absPath, err := filepath.Abs(trimmed)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("invalid allowed_root path %q", trimmed)}
		}
		cleanAbs := filepath.Clean(absPath)

		// Check raw path sensitivity before resolving symlinks.
		if fspolicy.IsSensitivePath(cleanAbs) || probePolicy.IsHostHardDenied(cleanAbs) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("sensitive or system directory is forbidden in allowed_roots: %q", trimmed)}
		}

		// Inspect symlink / existence carefully so dangling symlinks to sensitive dirs fail closed as ERR_PATH_FORBIDDEN.
		if linfo, lerr := os.Lstat(cleanAbs); lerr == nil && linfo.Mode()&os.ModeSymlink != 0 {
			if linkTarget, rerr := os.Readlink(cleanAbs); rerr == nil {
				resolvedLink := linkTarget
				if !filepath.IsAbs(resolvedLink) {
					resolvedLink = filepath.Join(filepath.Dir(cleanAbs), resolvedLink)
				}
				resolvedLink = filepath.Clean(resolvedLink)
				if fspolicy.IsSensitivePath(resolvedLink) || probePolicy.IsHostHardDenied(resolvedLink) {
					return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("symlink targets forbidden directory: %q", trimmed)}
				}
			}
		}

		// Check deepest-ancestor resolution as well (blocks symlink-escaped non-existent targets).
		if deepResolved, ok := fspolicy.ResolvePathWithDeepestAncestor(cleanAbs); !ok {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("failed to resolve allowed_root safely: %q", trimmed)}
		} else if fspolicy.IsSensitivePath(deepResolved) || probePolicy.IsHostHardDenied(deepResolved) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("sensitive or system directory is forbidden in allowed_roots: %q", trimmed)}
		}

		resolved, err := filepath.EvalSymlinks(cleanAbs)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				// Distinguish dangling symlink (ERR_PATH_FORBIDDEN) from plain missing dir (ERR_NOT_FOUND).
				if linfo, lerr := os.Lstat(cleanAbs); lerr == nil && linfo.Mode()&os.ModeSymlink != 0 {
					return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("dangling symlink is forbidden in allowed_roots: %q", trimmed)}
				}
				return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("directory does not exist: %q", trimmed)}
			}
			if errors.Is(err, os.ErrPermission) {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("directory permission denied: %q", trimmed)}
			}
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("cannot resolve allowed_root %q: %v", trimmed, err)}
		}
		resolved = filepath.Clean(resolved)

		if fspolicy.IsSensitivePath(resolved) || probePolicy.IsHostHardDenied(resolved) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("sensitive or system directory is forbidden in allowed_roots: %q", trimmed)}
		}

		info, statErr := os.Stat(resolved)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("directory does not exist: %q", trimmed)}
			}
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("cannot access directory %q", trimmed)}
		}
		if !info.IsDir() {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("allowed_root must be a directory: %q", trimmed)}
		}

		// Broad root gate: adding a NEW filesystem root or $HOME requires confirm_broad_root=true.
		if isBroadRootPath(resolved, m.homeDir, m.goos) {
			bk := broadRootKey(resolved, m.goos)
			if _, alreadyHad := existingBroad[bk]; !alreadyHad && !confirmBroadRoot {
				return nil, &protocol.RPCError{
					Code:    protocol.ErrBadRequest,
					Message: fmt.Sprintf("confirm_broad_root required to add broad root %q", resolved),
				}
			}
		}

		dedupKey := broadRootKey(resolved, m.goos)
		if _, dup := seen[dedupKey]; dup {
			continue
		}
		seen[dedupKey] = struct{}{}
		out = append(out, resolved)
	}

	if len(out) == 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "allowed_roots must contain at least 1 directory"}
	}
	return out, nil
}

func validateEnabledCLIs(raw []string) ([]string, *protocol.RPCError) {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		norm := clidesc.NormalizeAgentType(entry)
		if !config.IsSupportedCLI(norm) {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("unsupported CLI in enabled_clis: %q", entry),
			}
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	return out, nil
}

func (m *MachineConfigManager) applyCLIPolicyPatchesLocked(candidate *config.Config, patches map[string]protocol.MachineCLIPolicyPatch) ([]string, *protocol.RPCError) {
	var warnings []string
	var policy *fspolicy.Policy
	if m.guard != nil {
		policy = m.guard.FSPolicy()
	}

	for rawCLI, patch := range patches {
		cli := strings.TrimSpace(rawCLI)
		if !config.IsSupportedCLI(cli) {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("unsupported CLI key in cli_policies: %q", rawCLI),
			}
		}
		curPol, ok := candidate.CLIPolicies[cli]
		if !ok {
			curPol = config.CLIPolicy{
				DefaultPermission: "default",
				AllowFullAccess:   true,
			}
		}
		prevAllowFull := curPol.AllowFullAccess
		existingBin := strings.TrimSpace(curPol.BinaryPath)

		// 1. Controlled binary_path validation: allow ONLY "", unchanged current value,
		//    or an exact candidate returned by DiscoverCLIBinaries(cli).
		if patch.BinaryPath != nil {
			nextBin := strings.TrimSpace(*patch.BinaryPath)
			if hasDisallowedControlChars(nextBin) {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "binary_path contains control characters"}
			}
			if nextBin != "" && nextBin != existingBin {
				disc, derr := m.discoverFn(config.DiscoverCLIBinariesOptions{
					CLI:                cli,
					GOOS:               m.goos,
					HomeDir:            m.homeDir,
					FSPolicy:           policy,
					ConfiguredPolicies: candidate.CLIPolicies,
				})
				if derr != nil {
					return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: fmt.Sprintf("discover binaries for %s: %v", cli, derr)}
				}
				matched := false
				for _, item := range disc.CLIs {
					if item.CLI != cli {
						continue
					}
					for _, cand := range item.Candidates {
						if cand.Path == nextBin {
							matched = true
							break
						}
					}
				}
				if !matched {
					return nil, &protocol.RPCError{
						Code:    protocol.ErrPathForbidden,
						Message: fmt.Sprintf("binary_path %q is not in discovered trusted candidates for %s", nextBin, cli),
					}
				}
			}
			curPol.BinaryPath = nextBin
		}

		// 2. allow_full_access toggle.
		if patch.AllowFullAccess != nil {
			curPol.AllowFullAccess = *patch.AllowFullAccess
		}

		// 3. default_permission validation + automatic downgrade when disabling allow_full_access.
		if patch.DefaultPermission != nil {
			perm := strings.TrimSpace(*patch.DefaultPermission)
			switch perm {
			case "", "read-only", "default", "workspace-write", "full-access":
			default:
				return nil, &protocol.RPCError{
					Code:    protocol.ErrBadRequest,
					Message: fmt.Sprintf("invalid default_permission %q for %s", perm, cli),
				}
			}
			if perm == "full-access" && !curPol.AllowFullAccess {
				return nil, &protocol.RPCError{
					Code:    protocol.ErrBadRequest,
					Message: fmt.Sprintf("cannot set default_permission to full-access while allow_full_access is disabled for %s", cli),
				}
			}
			if perm == "" {
				perm = "default"
			}
			curPol.DefaultPermission = perm
		} else if prevAllowFull && !curPol.AllowFullAccess && strings.TrimSpace(curPol.DefaultPermission) == "full-access" {
			curPol.DefaultPermission = "default"
			warnings = append(warnings, fmt.Sprintf("default_permission for %s was downgraded from full-access to default because allow_full_access was disabled", cli))
		}

		// 4. allowed_models validation (empty slice clears restriction).
		if patch.AllowedModels != nil {
			if len(*patch.AllowedModels) > maxAllowedModelsCount {
				return nil, &protocol.RPCError{
					Code:    protocol.ErrBadRequest,
					Message: fmt.Sprintf("allowed_models for %s exceeds limit of %d entries", cli, maxAllowedModelsCount),
				}
			}
			seenModels := make(map[string]struct{}, len(*patch.AllowedModels))
			cleanModels := make([]string, 0, len(*patch.AllowedModels))
			for _, rawModel := range *patch.AllowedModels {
				if hasDisallowedControlChars(rawModel) {
					return nil, &protocol.RPCError{
						Code:    protocol.ErrBadRequest,
						Message: fmt.Sprintf("allowed_models entry for %s contains control characters", cli),
					}
				}
				trimmed := strings.TrimSpace(rawModel)
				if trimmed == "" || len(trimmed) > maxModelNameBytes {
					return nil, &protocol.RPCError{
						Code:    protocol.ErrBadRequest,
						Message: fmt.Sprintf("allowed_models entry for %s must be 1..%d bytes", cli, maxModelNameBytes),
					}
				}
				if _, dup := seenModels[trimmed]; dup {
					continue
				}
				seenModels[trimmed] = struct{}{}
				cleanModels = append(cleanModels, trimmed)
			}
			if len(cleanModels) == 0 {
				curPol.AllowedModels = nil
			} else {
				curPol.AllowedModels = cleanModels
			}
		}

		// 5. disable_native_runtime toggle.
		if patch.DisableNativeRuntime != nil {
			curPol.DisableNativeRuntime = *patch.DisableNativeRuntime
		}

		candidate.CLIPolicies[cli] = curPol
	}
	return warnings, nil
}

func defaultCLIPolicies() map[string]config.CLIPolicy {
	return map[string]config.CLIPolicy{
		"codex":     {DefaultPermission: "default", AllowFullAccess: true},
		"omp":       {DefaultPermission: "default", AllowFullAccess: true},
		"kimi-code": {DefaultPermission: "default", AllowFullAccess: true},
		"agy":       {DefaultPermission: "default", AllowFullAccess: true},
	}
}

func cloneCLIPolicyMap(in map[string]config.CLIPolicy) map[string]config.CLIPolicy {
	out := make(map[string]config.CLIPolicy, len(in))
	for k, v := range in {
		cp := v
		if v.AllowedModels != nil {
			cp.AllowedModels = append([]string(nil), v.AllowedModels...)
		}
		out[k] = cp
	}
	return out
}

func hasDisallowedControlChars(s string) bool {
	for _, r := range s {
		if r == 0 || r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) || unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func hasRawTraversalSegment(p string) bool {
	norm := strings.ReplaceAll(p, "\\", "/")
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isUNCOrWindowsDevicePrefix(p string) bool {
	return strings.HasPrefix(p, `\\`) ||
		strings.HasPrefix(p, `//`) ||
		strings.HasPrefix(p, `\??\`) ||
		strings.HasPrefix(p, `\/`) ||
		strings.HasPrefix(p, `/\`)
}

func canonicalizeRootForComparison(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if eval, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(eval)
	}
	return clean
}

func isBroadRootPath(cleanPath, homeDir, goos string) bool {
	if fspolicy.IsFilesystemRoot(cleanPath) {
		return true
	}
	if strings.TrimSpace(homeDir) == "" {
		return false
	}
	homeCanon := canonicalizeRootForComparison(homeDir)
	targetCanon := canonicalizeRootForComparison(cleanPath)
	if goos == "windows" || goos == "darwin" {
		return strings.EqualFold(targetCanon, homeCanon)
	}
	return targetCanon == homeCanon
}

func broadRootKey(p, goos string) string {
	clean := filepath.Clean(p)
	if goos == "windows" || goos == "darwin" {
		return strings.ToLower(clean)
	}
	return clean
}
