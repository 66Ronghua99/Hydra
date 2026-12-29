package runtime

import (
	"context"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type catalogCacheKey struct {
	agentType   string
	projectPath string
}

type catalogCacheEntry struct {
	catalog   *protocol.CLICatalog
	fetchedAt time.Time
}

const catalogCacheMaxEntries = 64

func (m *Manager) policyFor(agentType string) config.CLIPolicy {
	return m.currentConfig().CLIPolicies[agentType]
}

func normalizePermissionMode(raw string, policy config.CLIPolicy) string {
	v := strings.ToLower(strings.TrimSpace(raw))
	if v == "" {
		v = strings.ToLower(strings.TrimSpace(policy.DefaultPermission))
	}
	switch v {
	case protocol.PermissionModeFullAccess:
		if policy.AllowFullAccess {
			return protocol.PermissionModeFullAccess
		}
		return protocol.PermissionModeDefault
	case protocol.PermissionModeWorkspaceWrite:
		return protocol.PermissionModeWorkspaceWrite
	case protocol.PermissionModeReadOnly:
		return protocol.PermissionModeReadOnly
	case protocol.PermissionModeDefault, "":
		return protocol.PermissionModeDefault
	default:
		return protocol.PermissionModeDefault
	}
}

func (m *Manager) validatePatch(agentType string, patch ConfigPatch) *protocol.RPCError {
	return guard.ValidatePromptConfig(agentType, m.policyFor(agentType), guard.PromptConfig{
		PermissionMode: patch.PermissionMode,
		Model:          patch.Model,
		Effort:         patch.Effort,
		AgentMode:      patch.AgentMode,
	})
}

func filterAllowedModes(agentType string, modes []protocol.ModeOption, allowFull bool) []protocol.ModeOption {
	if allowFull || len(modes) == 0 {
		out := make([]protocol.ModeOption, len(modes))
		copy(out, modes)
		return out
	}
	out := make([]protocol.ModeOption, 0, len(modes))
	for _, m := range modes {
		if !clidesc.IsPrivilegedAgentMode(agentType, m.ID) {
			out = append(out, m)
		}
	}
	return out
}

func filterAllowedModels(models []protocol.ModelOption, allowed []string) []protocol.ModelOption {
	if len(allowed) == 0 {
		out := make([]protocol.ModelOption, len(models))
		copy(out, models)
		return out
	}
	allowSet := make(map[string]bool, len(allowed))
	for _, a := range allowed {
		if t := strings.TrimSpace(a); t != "" {
			allowSet[t] = true
		}
	}
	out := make([]protocol.ModelOption, 0, len(models))
	for _, item := range models {
		if allowSet[item.ID] {
			out = append(out, item)
		}
	}
	return out
}

// ListCatalog queries (with short TTL cache) the CLI's live model/effort/mode/command catalog.
func (m *Manager) ListCatalog(ctx context.Context, agentType, projectPath string) (*protocol.CLICatalog, *protocol.RPCError) {
	agentType = strings.TrimSpace(agentType)
	cleanProject := strings.TrimSpace(projectPath)
	if cleanProject != "" {
		cleanProject = filepath.Clean(cleanProject)
	}
	policy := m.policyFor(agentType)
	defPerm := normalizePermissionMode("", policy)

	if !m.HasNativeDriver(agentType) {
		return &protocol.CLICatalog{
			AgentType:         agentType,
			NativeSupported:   false,
			AllowFullAccess:   policy.AllowFullAccess,
			DefaultPermission: defPerm,
			Models:            []protocol.ModelOption{},
			Diagnostic:        "native interactive runtime is unavailable or disabled for " + agentType,
		}, nil
	}

	cacheKey := catalogCacheKey{agentType: agentType, projectPath: cleanProject}
	m.mu.Lock()
	if cached, ok := m.catalogCache[cacheKey]; ok && m.now().Sub(cached.fetchedAt) < m.catalogCacheTTL {
		cp := cloneCLICatalog(cached.catalog)
		m.mu.Unlock()
		return cp, nil
	}
	d := m.drivers[agentType]
	m.mu.Unlock()

	cat, err := d.ListCatalog(ctx, policy, cleanProject)
	if err != nil {
		return &protocol.CLICatalog{
			AgentType:         agentType,
			NativeSupported:   true,
			AllowFullAccess:   policy.AllowFullAccess,
			DefaultPermission: defPerm,
			Models:            []protocol.ModelOption{},
			Diagnostic:        err.Error(),
		}, nil
	}
	if cat == nil {
		cat = &protocol.CLICatalog{AgentType: agentType}
	}
	cat.AgentType = agentType
	cat.NativeSupported = true
	cat.AllowFullAccess = policy.AllowFullAccess
	cat.DefaultPermission = defPerm
	cat.Models = filterAllowedModels(cat.Models, policy.AllowedModels)
	if len(policy.AllowedModels) > 0 {
		if len(cat.Models) == 0 {
			cat.DefaultModel = ""
			cat.DefaultEffort = ""
			cat.Efforts = nil
		} else {
			foundDefault := false
			if strings.TrimSpace(cat.DefaultModel) != "" {
				for _, item := range cat.Models {
					if item.ID == cat.DefaultModel {
						foundDefault = true
						break
					}
				}
			}
			if !foundDefault {
				cat.DefaultModel = ""
				hasPerModelEfforts := false
				seenEfforts := make(map[string]struct{})
				unionEfforts := make([]string, 0)
				for _, item := range cat.Models {
					if len(item.SupportedEfforts) > 0 {
						hasPerModelEfforts = true
						for _, eff := range item.SupportedEfforts {
							if _, dup := seenEfforts[eff]; !dup {
								seenEfforts[eff] = struct{}{}
								unionEfforts = append(unionEfforts, eff)
							}
						}
					}
				}
				if hasPerModelEfforts {
					cat.Efforts = unionEfforts
					cat.DefaultEffort = ""
				} else if cat.DefaultEffort != "" {
					inEfforts := false
					for _, eff := range cat.Efforts {
						if eff == cat.DefaultEffort {
							inEfforts = true
							break
						}
					}
					if !inEfforts {
						cat.DefaultEffort = ""
					}
				}
			}
		}
	}
	cat.Modes = filterAllowedModes(agentType, cat.Modes, policy.AllowFullAccess)
	cat.Commands = cloneSlashCommands(cat.Commands)

	m.mu.Lock()
	if len(m.catalogCache) >= catalogCacheMaxEntries {
		now := m.now()
		for k, entry := range m.catalogCache {
			if now.Sub(entry.fetchedAt) >= m.catalogCacheTTL {
				delete(m.catalogCache, k)
			}
		}
		if len(m.catalogCache) >= catalogCacheMaxEntries {
			m.catalogCache = make(map[catalogCacheKey]catalogCacheEntry)
		}
	}
	m.catalogCache[cacheKey] = catalogCacheEntry{catalog: cloneCLICatalog(cat), fetchedAt: m.now()}
	m.mu.Unlock()
	return cat, nil
}

func (m *Manager) persistedPatch(agentType, sessionID string) ConfigPatch {
	if m.state == nil || sessionID == "" {
		return ConfigPatch{}
	}
	st, err := m.state.Get(agentType, sessionID)
	if err != nil || st == nil {
		return ConfigPatch{}
	}
	var p ConfigPatch
	if st.PermissionMode != "" {
		v := st.PermissionMode
		p.PermissionMode = &v
	}
	if st.Model != "" {
		v := st.Model
		p.Model = &v
	}
	if st.Effort != "" {
		v := st.Effort
		p.Effort = &v
	}
	if st.AgentMode != "" {
		v := st.AgentMode
		p.AgentMode = &v
	}
	return p
}

func mergePatches(base, override ConfigPatch) ConfigPatch {
	out := base
	if override.PermissionMode != nil {
		out.PermissionMode = override.PermissionMode
	}
	if override.Model != nil {
		out.Model = override.Model
	}
	if override.Effort != nil {
		out.Effort = override.Effort
	}
	if override.AgentMode != nil {
		out.AgentMode = override.AgentMode
	}
	if override.AutoApproveTools {
		out.AutoApproveTools = true
	}
	if override.ToolApprovalMode != "" {
		out.ToolApprovalMode = override.ToolApprovalMode
	}
	if strings.EqualFold(strings.TrimSpace(out.ToolApprovalMode), ToolApprovalDeny) {
		out.ToolApprovalMode = ToolApprovalDeny
		out.AutoApproveTools = false
	}
	if override.UseBotBroker {
		out.UseBotBroker = true
	}
	if len(override.AdditionalDirs) > 0 {
		out.AdditionalDirs = append([]string(nil), override.AdditionalDirs...)
	}
	return out
}

func (m *Manager) lookupSessionAppDataDir(agentType, sessionID string) string {
	if m.callbacks.LookupSessionAppDataDir == nil || strings.TrimSpace(sessionID) == "" {
		return ""
	}
	dir := strings.TrimSpace(m.callbacks.LookupSessionAppDataDir(agentType, sessionID))
	if dir == "" {
		return ""
	}
	return filepath.Clean(dir)
}

func (m *Manager) persistConfig(agentType, sessionID string, patch ConfigPatch) {
	if m.state == nil || sessionID == "" || patch.IsEmpty() {
		return
	}
	_ = m.state.SetSessionConfig(agentType, sessionID, patch.PermissionMode, patch.Model, patch.Effort, patch.AgentMode)
}

// normalizedPersistPatch replaces non-nil Model/Effort fields in patch with the
// driver's authoritative normalized config values (never persisting raw legacy
// composite IDs into state.db) while leaving nil fields untouched unless fillMissing is true.
func normalizedPersistPatch(patch ConfigPatch, cfg protocol.SessionConfigState, fillMissing bool) ConfigPatch {
	out := patch
	if fillMissing {
		if out.PermissionMode == nil && strings.TrimSpace(cfg.PermissionMode) != "" {
			v := strings.TrimSpace(cfg.PermissionMode)
			out.PermissionMode = &v
		}
		if out.Model == nil && strings.TrimSpace(cfg.CurrentModel) != "" {
			v := strings.TrimSpace(cfg.CurrentModel)
			out.Model = &v
		}
		if out.Effort == nil && strings.TrimSpace(cfg.CurrentEffort) != "" {
			v := strings.TrimSpace(cfg.CurrentEffort)
			out.Effort = &v
		}
		if out.AgentMode == nil && strings.TrimSpace(cfg.CurrentAgentMode) != "" {
			v := strings.TrimSpace(cfg.CurrentAgentMode)
			out.AgentMode = &v
		}
	}
	if out.PermissionMode != nil && strings.TrimSpace(cfg.PermissionMode) != "" {
		v := strings.TrimSpace(cfg.PermissionMode)
		out.PermissionMode = &v
	}
	if out.Model != nil && strings.TrimSpace(cfg.CurrentModel) != "" {
		v := strings.TrimSpace(cfg.CurrentModel)
		out.Model = &v
	}
	if out.Effort != nil && strings.TrimSpace(cfg.CurrentEffort) != "" {
		v := strings.TrimSpace(cfg.CurrentEffort)
		out.Effort = &v
	}
	if out.AgentMode != nil {
		// Persist the driver's authoritative CurrentAgentMode (including when explicit
		// agent_mode="" exits Plan and restores the permission-aligned native mode).
		v := strings.TrimSpace(cfg.CurrentAgentMode)
		out.AgentMode = &v
	} else if out.PermissionMode != nil && strings.TrimSpace(cfg.CurrentAgentMode) != "" {
		// Keep persisted agent_mode aligned when a permission change syncs native mode
		// (e.g. full-access -> workspace-write exits native "auto", while Plan stays "plan").
		v := strings.TrimSpace(cfg.CurrentAgentMode)
		out.AgentMode = &v
	}
	return out
}

func (m *Manager) normalizeSessionConfig(agentType string, cfg protocol.SessionConfigState, policy config.CLIPolicy) protocol.SessionConfigState {
	cfg.AllowFullAccess = policy.AllowFullAccess
	cfg.PermissionMode = normalizePermissionMode(cfg.PermissionMode, policy)
	cfg.AvailableModels = filterAllowedModels(cfg.AvailableModels, policy.AllowedModels)
	cfg.AvailableAgentModes = filterAllowedModes(agentType, cfg.AvailableAgentModes, policy.AllowFullAccess)
	if !policy.AllowFullAccess && clidesc.IsPrivilegedAgentMode(agentType, cfg.CurrentAgentMode) {
		cfg.CurrentAgentMode = "default"
	}
	if cfg.AvailableModels == nil {
		cfg.AvailableModels = []protocol.ModelOption{}
	}
	return cfg
}
