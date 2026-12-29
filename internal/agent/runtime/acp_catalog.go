package runtime

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// ListCatalog discovers available models/efforts/modes for this ACP CLI without creating stray sessions.
func (d *ACPDriver) ListCatalog(ctx context.Context, policy config.CLIPolicy, projectPath string) (*protocol.CLICatalog, error) {
	now := time.Now()
	d.mu.Lock()
	cachedCmds := d.projectCommandsLocked(projectPath)
	if d.catalog != nil && len(d.catalog.Models) > 0 && !d.catalogFetchedAt.IsZero() && now.Sub(d.catalogFetchedAt) < acpCatalogTTL {
		cp := cloneCLICatalog(d.catalog)
		needAgyEfforts := d.opts.AgentType == "agy" &&
			(d.agyModelEfforts == nil || d.agyModelEffortsFetchedAt.IsZero() || now.Sub(d.agyModelEffortsFetchedAt) >= acpCatalogTTL)
		d.mu.Unlock()
		if needAgyEfforts {
			if efforts := d.ensureAgyModelEfforts(ctx, policy); len(efforts) > 0 {
				cp = mergeAgyModelEfforts(cp, efforts)
				d.mu.Lock()
				if d.catalog != nil && !d.catalogFetchedAt.IsZero() && time.Since(d.catalogFetchedAt) < acpCatalogTTL {
					d.catalog = mergeAgyModelEfforts(d.catalog, efforts)
				}
				cp.Commands = d.projectCommandsLocked(projectPath)
				d.mu.Unlock()
				return cp, nil
			}
		}
		cp.Commands = cachedCmds
		return cp, nil
	}

	// Prefer authoritative configOptions from any active session when catalog is
	// uninitialized, or always for agy (even after TTL expiry) so live agy
	// configOptions are never overwritten by probeAgyModelsCLI.
	if d.catalog == nil || d.opts.AgentType == "agy" {
		if activeCfg, ok := d.pickActiveSessionConfigLocked(); ok {
			cat := catalogFromSessionConfig(d.opts.AgentType, activeCfg)
			d.mu.Unlock()
			if d.opts.AgentType == "agy" {
				if efforts := d.ensureAgyModelEfforts(ctx, policy); len(efforts) > 0 {
					cat = mergeAgyModelEfforts(cat, efforts)
				}
			}
			d.mu.Lock()
			d.catalog = cloneCLICatalog(cat)
			d.catalogFetchedAt = time.Now()
			cp := cloneCLICatalog(cat)
			cp.Commands = d.projectCommandsLocked(projectPath)
			d.mu.Unlock()
			return cp, nil
		}
	}

	var staleCatalog *protocol.CLICatalog
	if d.catalog != nil && len(d.catalog.Models) > 0 {
		staleCatalog = cloneCLICatalog(d.catalog)
	}
	d.mu.Unlock()

	// Fast non-invasive CLI model probe for agy (`agy models`).
	if d.opts.AgentType == "agy" {
		if cat, efforts, err := d.probeAgyModelsCLIWithMeta(ctx, policy); err == nil && len(cat.Models) > 0 {
			fetchedAt := time.Now()
			d.mu.Lock()
			d.catalog = cloneCLICatalog(cat)
			d.catalogFetchedAt = fetchedAt
			if len(efforts) > 0 {
				d.agyModelEfforts = cloneAgyModelEffortsMap(efforts)
				d.agyModelEffortsFetchedAt = fetchedAt
			}
			cp := cloneCLICatalog(cat)
			cp.Commands = d.projectCommandsLocked(projectPath)
			d.mu.Unlock()
			return cp, nil
		}
	}

	// Probe an existing session via session/list + read-only session/resume + immediate session/close.
	conn, releaseConn, err := d.acquireConn(ctx, policy)
	if err != nil {
		if staleCatalog != nil {
			d.mu.Lock()
			staleCatalog.Commands = d.projectCommandsLocked(projectPath)
			d.mu.Unlock()
			return staleCatalog, nil
		}
		return nil, err
	}
	defer releaseConn()
	listCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	var listRes struct {
		Sessions []struct {
			SessionID string `json:"sessionId"`
			CWD       string `json:"cwd"`
		} `json:"sessions"`
	}
	if err := conn.Call(listCtx, "session/list", map[string]any{}, &listRes); err == nil && len(listRes.Sessions) > 0 {
		var candSessionID, candCWD string
		d.mu.Lock()
		for _, s := range listRes.Sessions {
			sid := strings.TrimSpace(s.SessionID)
			cwd := strings.TrimSpace(s.CWD)
			if sid == "" || cwd == "" {
				continue
			}
			if _, isOpen := d.sessions[sid]; isOpen {
				continue
			}
			candSessionID = sid
			candCWD = cwd
			break
		}
		d.mu.Unlock()
		if candSessionID != "" {
			var res acpSessionResponse
			if rErr := conn.Call(listCtx, "session/resume", map[string]any{
				"sessionId":  candSessionID,
				"cwd":        candCWD,
				"mcpServers": []any{},
			}, &res); rErr == nil {
				d.mu.Lock()
				_, openedConcurrently := d.sessions[candSessionID]
				d.mu.Unlock()
				if !openedConcurrently {
					_ = conn.Call(listCtx, "session/close", map[string]any{"sessionId": candSessionID}, nil)
				}
				cfg, _, _ := parseACPSessionConfigForAgent(d.opts.AgentType, res, "default", policy.AllowFullAccess)
				cfg.PromptCapabilities = d.promptCapabilitiesCopy()
				cat := catalogFromSessionConfig(d.opts.AgentType, cfg)
				d.mu.Lock()
				if _, nowOpen := d.sessions[candSessionID]; !nowOpen {
					delete(d.sessionCommands, candSessionID)
				}
				if d.opts.AgentType == "agy" && len(d.agyModelEfforts) > 0 {
					cat = mergeAgyModelEfforts(cat, d.agyModelEfforts)
				}
				d.catalog = cloneCLICatalog(cat)
				d.catalogFetchedAt = time.Now()
				cp := cloneCLICatalog(cat)
				cp.Commands = d.projectCommandsLocked(projectPath)
				d.mu.Unlock()
				return cp, nil
			}
		}
	}

	d.mu.Lock()
	fallbackCmds := d.projectCommandsLocked(projectPath)
	if activeCfg, ok := d.pickActiveSessionConfigLocked(); ok {
		cat := catalogFromSessionConfig(d.opts.AgentType, activeCfg)
		if d.opts.AgentType == "agy" && len(d.agyModelEfforts) > 0 {
			cat = mergeAgyModelEfforts(cat, d.agyModelEfforts)
		}
		d.catalog = cloneCLICatalog(cat)
		d.catalogFetchedAt = time.Now()
		cp := cloneCLICatalog(cat)
		cp.Commands = fallbackCmds
		d.mu.Unlock()
		return cp, nil
	}
	d.mu.Unlock()
	if staleCatalog != nil {
		staleCatalog.Commands = fallbackCmds
		return staleCatalog, nil
	}
	return &protocol.CLICatalog{
		AgentType:          d.opts.AgentType,
		NativeSupported:    true,
		Models:             []protocol.ModelOption{},
		Commands:           fallbackCmds,
		PromptCapabilities: d.promptCapabilitiesCopy(),
	}, nil
}

func (d *ACPDriver) pickActiveSessionConfigLocked() (protocol.SessionConfigState, bool) {
	var bestID string
	var best *acpSessionMeta
	for sid, meta := range d.sessions {
		if meta == nil || len(meta.config.AvailableModels) == 0 {
			continue
		}
		if best == nil {
			best = meta
			bestID = sid
			continue
		}
		if best.forkUnowned && !meta.forkUnowned {
			best = meta
			bestID = sid
			continue
		}
		if best.forkUnowned == meta.forkUnowned && sid < bestID {
			best = meta
			bestID = sid
		}
	}
	if best == nil {
		return protocol.SessionConfigState{}, false
	}
	return best.config, true
}

func catalogFromSessionConfig(agentType string, cfg protocol.SessionConfigState) *protocol.CLICatalog {
	var pc *protocol.PromptCapabilities
	if cfg.PromptCapabilities != nil {
		cp := *cfg.PromptCapabilities
		pc = &cp
	}
	models := make([]protocol.ModelOption, len(cfg.AvailableModels))
	for i, m := range cfg.AvailableModels {
		mCopy := m
		if m.SupportedEfforts != nil {
			mCopy.SupportedEfforts = append([]string(nil), m.SupportedEfforts...)
		}
		models[i] = mCopy
	}
	return &protocol.CLICatalog{
		AgentType:          agentType,
		NativeSupported:    true,
		DefaultModel:       cfg.CurrentModel,
		DefaultEffort:      cfg.CurrentEffort,
		Models:             models,
		Efforts:            append([]string(nil), cfg.AvailableEfforts...),
		Modes:              append([]protocol.ModeOption(nil), cfg.AvailableAgentModes...),
		PromptCapabilities: pc,
	}
}

type acpConfigOption struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Category     string `json:"category"`
	Type         string `json:"type"`
	CurrentValue string `json:"currentValue"`
	Options      []struct {
		Value       string `json:"value"`
		Name        string `json:"name"`
		Description string `json:"description"`
	} `json:"options"`
}

type acpSessionResponse struct {
	SessionID     string            `json:"sessionId"`
	ConfigOptions []acpConfigOption `json:"configOptions"`
	Models        *struct {
		CurrentModelID  string `json:"currentModelId"`
		AvailableModels []struct {
			ModelID string `json:"modelId"`
			Name    string `json:"name"`
		} `json:"availableModels"`
	} `json:"models"`
	Modes *struct {
		CurrentModeID  string `json:"currentModeId"`
		AvailableModes []struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"availableModes"`
	} `json:"modes"`
}

func parseACPSessionConfigForAgent(agentType string, res acpSessionResponse, permMode string, allowFull bool) (protocol.SessionConfigState, map[string]string, bool) {
	cfg := protocol.SessionConfigState{
		PermissionMode:  permMode,
		AllowFullAccess: allowFull,
		AvailableModels: []protocol.ModelOption{},
		RuntimeActive:   true,
	}
	configIDs := make(map[string]string)
	hasConfigOpts := len(res.ConfigOptions) > 0

	for _, opt := range res.ConfigOptions {
		cat := strings.ToLower(strings.TrimSpace(opt.Category))
		if cat == "" {
			cat = strings.ToLower(strings.TrimSpace(opt.ID))
		}
		configIDs[cat] = opt.ID
		switch cat {
		case "model":
			cfg.CurrentModel = opt.CurrentValue
			models := make([]protocol.ModelOption, 0, len(opt.Options))
			for _, o := range opt.Options {
				name := strings.TrimSpace(o.Name)
				if name == "" {
					name = o.Value
				}
				models = append(models, protocol.ModelOption{ID: o.Value, Name: name})
			}
			cfg.AvailableModels = models
		case "thought_level", "thinking", "effort", "reasoning_effort":
			configIDs["thought_level"] = opt.ID
			cfg.CurrentEffort = opt.CurrentValue
			efforts := make([]string, 0, len(opt.Options))
			for _, o := range opt.Options {
				efforts = append(efforts, o.Value)
			}
			cfg.AvailableEfforts = efforts
		case "mode":
			cfg.CurrentAgentMode = opt.CurrentValue
			modes := make([]protocol.ModeOption, 0, len(opt.Options))
			for _, o := range opt.Options {
				modes = append(modes, protocol.ModeOption{
					ID:          o.Value,
					Name:        o.Name,
					Description: o.Description,
				})
			}
			cfg.AvailableAgentModes = modes
		}
	}

	// Fallback to legacy models/modes fields if configOptions omitted them.
	if len(cfg.AvailableModels) == 0 && res.Models != nil {
		rawModels := make([]protocol.ModelOption, 0, len(res.Models.AvailableModels))
		for _, m := range res.Models.AvailableModels {
			name := strings.TrimSpace(m.Name)
			if name == "" {
				name = m.ModelID
			}
			rawModels = append(rawModels, protocol.ModelOption{ID: m.ModelID, Name: name})
		}
		if agentType == "agy" {
			normModels, effortMeta := normalizeAgyModelOptions(rawModels)
			cfg.AvailableModels = normModels
			if baseID, _, inferredEffort, stripped := splitAgyCompositeModel(res.Models.CurrentModelID, ""); stripped {
				cfg.CurrentModel = baseID
				if cfg.CurrentEffort == "" && inferredEffort != "" {
					cfg.CurrentEffort = inferredEffort
				}
			} else {
				cfg.CurrentModel = strings.TrimSpace(res.Models.CurrentModelID)
			}
			if len(cfg.AvailableEfforts) == 0 && cfg.CurrentModel != "" {
				if meta, ok := effortMeta[cfg.CurrentModel]; ok && len(meta.SupportedEfforts) > 0 {
					cfg.AvailableEfforts = append([]string(nil), meta.SupportedEfforts...)
				}
			}
		} else {
			cfg.CurrentModel = res.Models.CurrentModelID
			cfg.AvailableModels = rawModels
		}
	}
	if len(cfg.AvailableAgentModes) == 0 && res.Modes != nil {
		cfg.CurrentAgentMode = res.Modes.CurrentModeID
		for _, m := range res.Modes.AvailableModes {
			cfg.AvailableAgentModes = append(cfg.AvailableAgentModes, protocol.ModeOption{
				ID:          m.ID,
				Name:        m.Name,
				Description: m.Description,
			})
		}
	}

	return cfg, configIDs, hasConfigOpts
}

func (d *ACPDriver) UpdateConfig(ctx context.Context, sessionID string, patch ConfigPatch, policy config.CLIPolicy) (*protocol.SessionConfigState, error) {
	d.mu.Lock()
	meta, ok := d.sessions[sessionID]
	if !ok {
		d.mu.Unlock()
		return nil, fmt.Errorf("acp session %q not open", sessionID)
	}
	conn := meta.conn
	configIDs := make(map[string]string, len(meta.configIDs))
	for k, v := range meta.configIDs {
		configIDs[k] = v
	}
	hasConfigOpts := meta.hasConfigOpts
	currentPermMode := meta.permissionMode
	currentAgentMode := meta.config.CurrentAgentMode
	availableModels := append([]protocol.ModelOption(nil), meta.config.AvailableModels...)
	availableEfforts := append([]string(nil), meta.config.AvailableEfforts...)
	availableModes := append([]protocol.ModeOption(nil), meta.config.AvailableAgentModes...)
	d.mu.Unlock()
	if conn == nil {
		return nil, fmt.Errorf("acp session %q has no active connection", sessionID)
	}
	select {
	case <-conn.Done():
		return nil, fmt.Errorf("acp connection for session %q exited", sessionID)
	default:
	}

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	setOpt := func(category, fallbackMethod, fallbackField, val string) (appliedFromOpts bool, applied bool, err error) {
		val = strings.TrimSpace(val)
		if val == "" {
			return false, false, nil
		}
		if hasConfigOpts {
			if cfgID := configIDs[category]; cfgID != "" {
				var out struct {
					ConfigOptions []acpConfigOption `json:"configOptions"`
				}
				if callErr := conn.Call(callCtx, "session/set_config_option", map[string]any{
					"sessionId": sessionID,
					"configId":  cfgID,
					"value":     val,
				}, &out); callErr == nil {
					if len(out.ConfigOptions) > 0 {
						d.applyConfigOptionsUpdate(sessionID, out.ConfigOptions)
						return true, true, nil
					}
					return false, true, nil
				} else if fallbackMethod == "" {
					return false, false, callErr
				}
			}
		}
		if fallbackMethod != "" {
			if callErr := conn.Call(callCtx, fallbackMethod, map[string]any{
				"sessionId":   sessionID,
				fallbackField: val,
			}, nil); callErr != nil {
				return false, false, callErr
			}
			return false, true, nil
		}
		return false, false, nil
	}

	desiredModel := ""
	if patch.Model != nil {
		desiredModel = strings.TrimSpace(*patch.Model)
	}
	desiredEffort := ""
	if patch.Effort != nil {
		desiredEffort = strings.TrimSpace(*patch.Effort)
	}
	inferredEffort := ""
	if d.opts.AgentType == "agy" && hasConfigOpts && desiredModel != "" && !hasModelID(availableModels, desiredModel) {
		if baseID, _, eff, stripped := splitAgyCompositeModel(desiredModel, ""); stripped && hasModelID(availableModels, baseID) && isAllowedModel(policy.AllowedModels, baseID) {
			desiredModel = baseID
			if desiredEffort == "" && eff != "" {
				inferredEffort = eff
			}
		}
	}

	modelAppliedFromOpts := false
	modelApplied := false
	if desiredModel != "" {
		fromOpts, applied, err := setOpt("model", "session/set_model", "modelId", desiredModel)
		if err != nil {
			return nil, fmt.Errorf("%s set model: %w", d.opts.AgentType, err)
		}
		modelAppliedFromOpts = fromOpts
		modelApplied = applied
		if modelAppliedFromOpts {
			// Refresh configIDs & availableEfforts after model switch (e.g. thought_level options may change per model).
			d.mu.Lock()
			if cur, exists := d.sessions[sessionID]; exists && cur != nil {
				configIDs = make(map[string]string, len(cur.configIDs))
				for k, v := range cur.configIDs {
					configIDs[k] = v
				}
				hasConfigOpts = cur.hasConfigOpts
				availableEfforts = append([]string(nil), cur.config.AvailableEfforts...)
				availableModes = append([]protocol.ModeOption(nil), cur.config.AvailableAgentModes...)
			}
			d.mu.Unlock()
		}
	}

	effectiveEffort := desiredEffort
	if effectiveEffort == "" && inferredEffort != "" {
		if configIDs["thought_level"] != "" && (len(availableEfforts) == 0 || hasString(availableEfforts, inferredEffort)) {
			effectiveEffort = inferredEffort
		}
	}
	effortAppliedFromOpts := false
	effortApplied := false
	if effectiveEffort != "" {
		fromOpts, applied, err := setOpt("thought_level", "", "", effectiveEffort)
		if err != nil {
			return nil, fmt.Errorf("%s set effort: %w", d.opts.AgentType, err)
		}
		effortAppliedFromOpts = fromOpts
		effortApplied = applied
	}

	effectivePermMode := currentPermMode
	if patch.PermissionMode != nil {
		effectivePermMode = normalizePermissionMode(*patch.PermissionMode, policy)
	}
	inPlan := strings.EqualFold(strings.TrimSpace(currentAgentMode), "plan")
	explicitClearAgentMode := patch.AgentMode != nil && strings.TrimSpace(*patch.AgentMode) == ""
	disallowPrivileged := !policy.AllowFullAccess || effectivePermMode == protocol.PermissionModeReadOnly

	desiredAgentMode := ""
	switch {
	case patch.AgentMode != nil:
		rawMode := strings.TrimSpace(*patch.AgentMode)
		if rawMode == "" {
			// Explicit clear override (e.g. exiting Plan mode): restore permission-aligned native mode.
			desiredAgentMode = nativeAgentModeForPermission(effectivePermMode, policy.AllowFullAccess, availableModes)
		} else if disallowPrivileged && clidesc.IsPrivilegedAgentMode(d.opts.AgentType, rawMode) {
			desiredAgentMode = nativeAgentModeForPermission(effectivePermMode, policy.AllowFullAccess, availableModes)
			if desiredAgentMode == "" {
				return nil, fmt.Errorf("%s privileged agent mode %q is not allowed under permission %q", d.opts.AgentType, rawMode, effectivePermMode)
			}
		} else {
			desiredAgentMode = rawMode
		}
	case patch.PermissionMode != nil:
		// Permission change without explicit agent_mode: keep "plan" while in Plan mode;
		// otherwise immediately sync native mode (e.g. downgrade out of "auto").
		if !inPlan {
			desiredAgentMode = nativeAgentModeForPermission(effectivePermMode, policy.AllowFullAccess, availableModes)
		}
	case disallowPrivileged && clidesc.IsPrivilegedAgentMode(d.opts.AgentType, currentAgentMode):
		desiredAgentMode = nativeAgentModeForPermission(effectivePermMode, policy.AllowFullAccess, availableModes)
		if desiredAgentMode == "" {
			return nil, fmt.Errorf("%s residual privileged agent mode %q cannot be downgraded under permission %q", d.opts.AgentType, currentAgentMode, effectivePermMode)
		}
	}
	modeAppliedFromOpts := false
	modeApplied := false
	if desiredAgentMode != "" {
		fromOpts, applied, err := setOpt("mode", "session/set_mode", "modeId", desiredAgentMode)
		if err != nil {
			return nil, fmt.Errorf("%s set mode: %w", d.opts.AgentType, err)
		}
		modeAppliedFromOpts = fromOpts
		modeApplied = applied
	}

	d.mu.Lock()
	meta, ok = d.sessions[sessionID]
	if !ok {
		d.mu.Unlock()
		return nil, fmt.Errorf("acp session %q closed during config update", sessionID)
	}
	meta.forkUnowned = false
	meta.allowFull = policy.AllowFullAccess
	if patch.PermissionMode != nil {
		meta.permissionMode = normalizePermissionMode(*patch.PermissionMode, policy)
		meta.config.PermissionMode = meta.permissionMode
	}
	switch {
	case meta.permissionMode == protocol.PermissionModeReadOnly:
		meta.autoApproveTools = false
		if mode := patch.EffectiveToolApprovalMode(); mode == ToolApprovalDeny {
			meta.toolApprovalMode = ToolApprovalDeny
		} else if meta.toolApprovalMode != ToolApprovalDeny {
			meta.toolApprovalMode = ToolApprovalNone
		}
	case patch.PermissionMode != nil && meta.permissionMode == protocol.PermissionModeDefault && !patch.AutoApproveTools && patch.EffectiveToolApprovalMode() == ToolApprovalNone:
		meta.autoApproveTools = false
		if meta.toolApprovalMode != ToolApprovalDeny {
			meta.toolApprovalMode = ToolApprovalNone
		}
	default:
		if mode := patch.EffectiveToolApprovalMode(); mode == ToolApprovalDeny {
			meta.autoApproveTools = false
			meta.toolApprovalMode = ToolApprovalDeny
		} else {
			if patch.AutoApproveTools {
				meta.autoApproveTools = true
			}
			if mode != ToolApprovalNone {
				meta.toolApprovalMode = mode
			}
		}
	}
	meta.config.AllowFullAccess = policy.AllowFullAccess
	if modelApplied && !modelAppliedFromOpts && desiredModel != "" {
		meta.config.CurrentModel = desiredModel
	}
	if effortApplied && !effortAppliedFromOpts && effectiveEffort != "" {
		meta.config.CurrentEffort = effectiveEffort
	}
	if modeApplied && !modeAppliedFromOpts && desiredAgentMode != "" {
		meta.config.CurrentAgentMode = desiredAgentMode
	} else if explicitClearAgentMode && desiredAgentMode == "" {
		meta.config.CurrentAgentMode = ""
	}
	outCfg := meta.config
	d.mu.Unlock()
	d.syncLatestSessionMeta(sessionID)
	return &outCfg, nil
}

// nativeAgentModeForPermission maps Hydra's 4-tier permission mode to the safest
// CLI-native ACP agent mode advertised in availableModes. Importantly, "workspace-write"
// stays on native "default" (never native "auto") so ACP approvals are mediated locally
// by handlePermissionRequest with Plan-mode and interactive-question awareness.
func nativeAgentModeForPermission(permMode string, allowFull bool, availableModes []protocol.ModeOption) string {
	switch permMode {
	case protocol.PermissionModeReadOnly:
		if hasModeID(availableModes, "read-only") {
			return "read-only"
		}
		if hasModeID(availableModes, "default") {
			return "default"
		}
		return ""
	case protocol.PermissionModeFullAccess:
		if allowFull && hasModeID(availableModes, "auto") {
			return "auto"
		}
		if hasModeID(availableModes, "default") {
			return "default"
		}
		return ""
	default:
		if hasModeID(availableModes, "default") {
			return "default"
		}
		return ""
	}
}

func isAllowedModel(allowed []string, modelID string) bool {
	if len(allowed) == 0 {
		return true
	}
	modelID = strings.TrimSpace(modelID)
	if modelID == "" {
		return false
	}
	for _, a := range allowed {
		if strings.TrimSpace(a) == modelID {
			return true
		}
	}
	return false
}

func hasModelID(models []protocol.ModelOption, id string) bool {
	for _, m := range models {
		if m.ID == id {
			return true
		}
	}
	return false
}

func hasString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func hasModeID(modes []protocol.ModeOption, id string) bool {
	for _, m := range modes {
		if m.ID == id {
			return true
		}
	}
	return false
}

func (d *ACPDriver) applyConfigOptionsUpdate(sessionID string, opts []acpConfigOption) {
	d.mu.Lock()
	meta, ok := d.sessions[sessionID]
	if !ok {
		d.mu.Unlock()
		return
	}
	cfg, ids, has := parseACPSessionConfigForAgent(d.opts.AgentType, acpSessionResponse{ConfigOptions: opts}, meta.permissionMode, meta.allowFull)
	if d.promptCaps != nil {
		cp := *d.promptCaps
		cfg.PromptCapabilities = &cp
	}
	meta.config = cfg
	meta.configIDs = ids
	meta.hasConfigOpts = has
	cb := d.cb
	d.mu.Unlock()
	d.syncLatestSessionMeta(sessionID)

	if cb.OnConfigChanged != nil {
		cb.OnConfigChanged(SessionKey{AgentType: d.opts.AgentType, SessionID: sessionID}, cfg)
	}
}
