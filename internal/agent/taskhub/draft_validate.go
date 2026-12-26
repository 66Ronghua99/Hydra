package taskhub

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"gopkg.in/yaml.v3"
)

var validTaskTypeNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func isValidTaskFieldType(t string) bool {
	switch strings.TrimSpace(t) {
	case "string", "number", "boolean", "enum", "path", "string[]":
		return true
	default:
		return false
	}
}

func cloneScopeRegistry(src *ScopeRegistry) *ScopeRegistry {
	if src == nil {
		return &ScopeRegistry{
			TaskTypes: map[string]TaskTypeSpec{
				DefaultTaskTypeGeneral: BuiltinGeneralTaskType(),
				DefaultTaskTypeFinish:  BuiltinFinishTaskType(),
			},
			Bots:     make(map[string]BotSpec),
			BotGroup: make(map[string]string),
		}
	}
	dst := &ScopeRegistry{
		ScopeRoot: src.ScopeRoot,
		IsGitRepo: src.IsGitRepo,
		TaskTypes: make(map[string]TaskTypeSpec, len(src.TaskTypes)),
		Bots:      make(map[string]BotSpec, len(src.Bots)),
		BotGroup:  make(map[string]string, len(src.BotGroup)),
	}
	for k, v := range src.TaskTypes {
		cp := v
		if len(v.Fields) > 0 {
			cp.Fields = make(map[string]TaskFieldSpec, len(v.Fields))
			for fn, fs := range v.Fields {
				fcp := fs
				fcp.Values = append([]string(nil), fs.Values...)
				cp.Fields[fn] = fcp
			}
		} else {
			cp.Fields = map[string]TaskFieldSpec{}
		}
		dst.TaskTypes[k] = cp
	}
	for k, v := range src.Bots {
		cp := v
		cp.Accepts = append([]string(nil), v.Accepts...)
		cp.Emits = append([]string(nil), v.Emits...)
		cp.Workspace.SharedPaths = append([]string(nil), v.Workspace.SharedPaths...)
		cp.Gates.Commands = append([]CommandGateSpec(nil), v.Gates.Commands...)
		cp.Triggers = append([]CronTriggerSpec(nil), v.Triggers...)
		cp.Budget.Locks = append([]ResourceLockSpec(nil), v.Budget.Locks...)
		dst.Bots[k] = cp
	}
	for k, v := range src.BotGroup {
		dst.BotGroup[k] = v
	}
	return dst
}

func draftTaskTypeToSpec(dt protocol.DraftTaskTypeSpec, scopeRoot string) TaskTypeSpec {
	fields := make(map[string]TaskFieldSpec, len(dt.Fields))
	for fn, fs := range dt.Fields {
		vals := make([]string, 0, len(fs.Values))
		for _, v := range fs.Values {
			vals = append(vals, strings.TrimSpace(v))
		}
		fields[strings.TrimSpace(fn)] = TaskFieldSpec{
			Type:        strings.TrimSpace(fs.Type),
			Required:    fs.Required,
			Default:     fs.Default,
			Values:      vals,
			Description: strings.TrimSpace(fs.Description),
		}
	}
	return TaskTypeSpec{
		Name:        strings.TrimSpace(dt.Name),
		ScopeRoot:   scopeRoot,
		Description: strings.TrimSpace(dt.Description),
		Fields:      fields,
	}
}

func normalizedTaskTypeBytes(spec TaskTypeSpec) ([]byte, error) {
	type normField struct {
		Type        string   `json:"type"`
		Required    bool     `json:"required"`
		Default     any      `json:"default,omitempty"`
		Values      []string `json:"values,omitempty"`
		Description string   `json:"description,omitempty"`
	}
	normFields := make(map[string]normField, len(spec.Fields))
	for k, f := range spec.Fields {
		vals := make([]string, 0, len(f.Values))
		for _, v := range f.Values {
			vals = append(vals, strings.TrimSpace(v))
		}
		normFields[strings.TrimSpace(k)] = normField{
			Type:        strings.TrimSpace(f.Type),
			Required:    f.Required,
			Default:     f.Default,
			Values:      vals,
			Description: strings.TrimSpace(f.Description),
		}
	}
	norm := struct {
		Name        string               `json:"name"`
		Description string               `json:"description,omitempty"`
		Fields      map[string]normField `json:"fields,omitempty"`
	}{
		Name:        strings.TrimSpace(spec.Name),
		Description: strings.TrimSpace(spec.Description),
		Fields:      normFields,
	}
	return json.Marshal(norm)
}

func taskTypeSpecsEqual(a, b TaskTypeSpec) bool {
	ab, errA := normalizedTaskTypeBytes(a)
	bb, errB := normalizedTaskTypeBytes(b)
	if errA != nil || errB != nil {
		return false
	}
	return string(ab) == string(bb)
}

func draftBotToSpec(db protocol.DraftBotSpec, scopeRoot string) BotSpec {
	var gates []CommandGateSpec
	for _, g := range db.Gates {
		gates = append(gates, CommandGateSpec{
			Name:       strings.TrimSpace(g.Name),
			Cmd:        strings.TrimSpace(g.Cmd),
			TimeoutSec: g.TimeoutSec,
		})
	}
	var triggers []CronTriggerSpec
	for _, tr := range db.Triggers {
		var skipPtr *bool
		if tr.SkipIfRunning != nil {
			v := *tr.SkipIfRunning
			skipPtr = &v
		}
		triggers = append(triggers, CronTriggerSpec{
			ID:            strings.TrimSpace(tr.ID),
			Schedule:      strings.TrimSpace(tr.Schedule),
			Timezone:      strings.TrimSpace(tr.Timezone),
			TaskType:      strings.TrimSpace(tr.TaskType),
			Title:         strings.TrimSpace(tr.Title),
			Fields:        tr.Fields,
			BodyMD:        tr.BodyMD,
			SkipIfRunning: skipPtr,
		})
	}
	var locks []ResourceLockSpec
	for _, lk := range db.Budget.Locks {
		locks = append(locks, ResourceLockSpec{
			Key:   strings.TrimSpace(lk.Key),
			Limit: lk.Limit,
		})
	}
	var enabledPtr *bool
	if db.Enabled != nil {
		v := *db.Enabled
		enabledPtr = &v
	}
	wsMode := strings.TrimSpace(db.Workspace.Mode)
	if wsMode == "" {
		wsMode = WorkspaceReadOnly
	}
	cliPerm := strings.TrimSpace(db.Permissions.CLIPermission)
	if cliPerm == "" {
		cliPerm = CLIPermDefault
	}
	return BotSpec{
		ID:          strings.ToLower(strings.TrimSpace(db.ID)),
		Name:        strings.TrimSpace(db.Name),
		Description: strings.TrimSpace(db.Description),
		Enabled:     enabledPtr,
		Accepts:     append([]string(nil), db.Accepts...),
		Emits:       append([]string(nil), db.Emits...),
		Runtime: BotRuntimeSpec{
			CLI:        strings.TrimSpace(db.Runtime.CLI),
			Model:      strings.TrimSpace(db.Runtime.Model),
			Effort:     strings.TrimSpace(db.Runtime.Effort),
			AgentMode:  strings.TrimSpace(db.Runtime.AgentMode),
			TimeoutSec: db.Runtime.TimeoutSec,
		},
		Workspace: BotWorkspaceSpec{
			Mode:            wsMode,
			BranchField:     strings.TrimSpace(db.Workspace.BranchField),
			CreateFromField: strings.TrimSpace(db.Workspace.CreateFromField),
			SharedPaths:     append([]string(nil), db.Workspace.SharedPaths...),
			RetainHours:     db.Workspace.RetainHours,
		},
		Permissions: BotPermissionsSpec{
			CLIPermission: cliPerm,
			Actions: BotActionsSpec{
				EmitTasks:   db.Permissions.EmitTasks,
				NotifyOwner: db.Permissions.NotifyOwner,
			},
			Approval: BotApprovalSpec{
				OnStart:    db.Permissions.ApprovalOnStart,
				OnComplete: db.Permissions.ApprovalOnComplete,
			},
		},
		Gates:    BotGatesSpec{Commands: gates},
		Triggers: triggers,
		Budget: BotBudgetSpec{
			MaxConcurrency: db.Budget.MaxConcurrency,
			MaxRetries:     db.Budget.MaxRetries,
			RetryStrategy:  strings.TrimSpace(db.Budget.RetryStrategy),
			MaxHops:        db.Budget.MaxHops,
			MaxQueued:      db.Budget.MaxQueued,
			RateLimitPerHr: db.Budget.RateLimitPerHr,
			Locks:          locks,
		},
		ScopeRoot: scopeRoot,
		SoulMD:    db.SoulMD,
	}
}

func validateDraftSharedPath(raw string) error {
	p := strings.TrimSpace(raw)
	if p == "" {
		return fmt.Errorf("shared_paths entry must not be empty")
	}
	if strings.ContainsAny(p, "\x00\r\n") {
		return fmt.Errorf("shared_paths entry %q contains invalid control characters", raw)
	}
	// Normalize backslashes so Windows-style absolute/traversal paths are rejected on all OSes.
	norm := strings.ReplaceAll(p, "\\", "/")
	if strings.HasPrefix(norm, "/") || filepath.IsAbs(p) || (len(norm) >= 2 && norm[1] == ':') {
		return fmt.Errorf("shared_paths entry %q must be a relative path inside the repository", raw)
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return fmt.Errorf("shared_paths entry %q must not contain path traversal (..)", raw)
		}
	}
	clean := filepath.Clean(norm)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) || filepath.IsAbs(clean) {
		return fmt.Errorf("shared_paths entry %q must be a clean relative path inside the repository", raw)
	}
	return nil
}

// validateDraftPreview merges preview into an in-memory deep copy of the live ScopeRegistry
// and performs complete schema, conflict, policy, graph, and DAG validation with zero disk side effects.
func (m *Manager) validateDraftPreview(scopeRoot, mode string, preview *protocol.TaskHubDraftPreview) (*protocol.TaskHubDraftValidation, error) {
	if preview == nil {
		return nil, fmt.Errorf("draft preview is nil")
	}
	existingReg, err := m.loadRegistryForScope(scopeRoot)
	if err != nil {
		return nil, err
	}
	var globalReg *ScopeRegistry
	if scopeRoot != "" {
		if gReg, gErr := m.loadRegistryForScope(""); gErr == nil {
			globalReg = gReg
		}
	}

	mergedReg := cloneScopeRegistry(existingReg)
	val := &protocol.TaskHubDraftValidation{
		Valid:     true,
		BotErrors: make(map[string]string),
	}

	addErr := func(msg string) {
		val.Valid = false
		val.Errors = append(val.Errors, msg)
	}
	addBotErr := func(botID, msg string) {
		val.Valid = false
		val.Errors = append(val.Errors, fmt.Sprintf("bot %q: %s", botID, msg))
		if prev := val.BotErrors[botID]; prev != "" {
			val.BotErrors[botID] = prev + "; " + msg
		} else {
			val.BotErrors[botID] = msg
		}
	}

	// 1. Mode & structural anti-bloat limits.
	switch mode {
	case protocol.TaskHubDraftModeTask:
		if len(preview.Bots) > 0 {
			addErr("task mode must not define bots")
		}
		if len(preview.TaskTypes) > 0 {
			addErr("task mode must not define task_types")
		}
		if (preview.Task == nil && preview.TaskGroup == nil) || (preview.Task != nil && preview.TaskGroup != nil) {
			addErr("task mode must provide either task or task_group (mutually exclusive)")
		}
	case protocol.TaskHubDraftModeBot:
		if len(preview.Bots) != 1 {
			addErr(fmt.Sprintf("bot mode must define exactly 1 bot (got %d)", len(preview.Bots)))
		}
		if preview.Task != nil || preview.TaskGroup != nil {
			addErr("bot mode must not include kickoff task or task_group")
		}
	case protocol.TaskHubDraftModeWorkflow:
		if len(preview.Bots) < 1 || len(preview.Bots) > maxDraftBots {
			addErr(fmt.Sprintf("workflow mode must define between 1 and %d bots (got %d)", maxDraftBots, len(preview.Bots)))
		}
		if preview.Task != nil && preview.TaskGroup != nil {
			addErr("task and task_group are mutually exclusive")
		}
	default:
		addErr(fmt.Sprintf("unsupported draft mode %q", mode))
	}

	if len(preview.TaskTypes) > maxDraftTaskTypes {
		addErr(fmt.Sprintf("draft defines %d task_types (max %d)", len(preview.TaskTypes), maxDraftTaskTypes))
	}
	if len(preview.Bots) > maxDraftBots {
		addErr(fmt.Sprintf("draft defines %d bots (max %d)", len(preview.Bots), maxDraftBots))
	}
	if preview.TaskGroup != nil {
		if len(preview.TaskGroup.Tasks) == 0 {
			addErr("task_group.tasks must contain at least 1 task")
		} else if len(preview.TaskGroup.Tasks) > maxDraftGroupTasks {
			addErr(fmt.Sprintf("task_group defines %d tasks (max %d)", len(preview.TaskGroup.Tasks), maxDraftGroupTasks))
		}
	}

	// 2. Task Types validation, reuse detection & conflict detection.
	seenDraftTypes := make(map[string]bool, len(preview.TaskTypes))
	for i := range preview.TaskTypes {
		dt := &preview.TaskTypes[i]
		name := strings.TrimSpace(dt.Name)
		dt.Name = name
		dt.ReusedExisting = false

		if !validTaskTypeNameRe.MatchString(name) {
			addErr(fmt.Sprintf("invalid task_type name %q (must match %s)", name, validTaskTypeNameRe.String()))
			continue
		}
		if name == DefaultTaskTypeFinish {
			addErr(fmt.Sprintf("reserved task_type %q cannot be defined", DefaultTaskTypeFinish))
			continue
		}
		if name == DefaultTaskTypeGeneral {
			val.TaskTypeConflicts = append(val.TaskTypeConflicts, name)
			addErr(fmt.Sprintf("builtin task_type %q cannot be overridden", DefaultTaskTypeGeneral))
			continue
		}
		if seenDraftTypes[name] {
			addErr(fmt.Sprintf("duplicate task_type %q in draft", name))
			continue
		}
		seenDraftTypes[name] = true

		fieldOK := true
		for fn, fs := range dt.Fields {
			if err := ValidateFieldIdentifier(strings.TrimSpace(fn)); err != nil {
				addErr(fmt.Sprintf("task_type %q field %q: %v", name, fn, err))
				fieldOK = false
			}
			if !isValidTaskFieldType(fs.Type) {
				addErr(fmt.Sprintf("task_type %q field %q has invalid type %q", name, fn, fs.Type))
				fieldOK = false
			}
			if strings.TrimSpace(fs.Type) == "enum" && len(fs.Values) == 0 {
				addErr(fmt.Sprintf("task_type %q enum field %q must declare non-empty values", name, fn))
				fieldOK = false
			}
			if err := validateJSONSafeValue(fs.Default); err != nil {
				addErr(fmt.Sprintf("task_type %q field %q default: %v", name, fn, err))
				fieldOK = false
			}
		}
		if !fieldOK {
			continue
		}

		spec := draftTaskTypeToSpec(*dt, scopeRoot)
		if existing, exists := existingReg.TaskTypes[name]; exists {
			if taskTypeSpecsEqual(existing, spec) {
				dt.ReusedExisting = true
			} else {
				val.TaskTypeConflicts = append(val.TaskTypeConflicts, name)
				addErr(fmt.Sprintf("task_type %q already exists with a different schema (overwrite prohibited)", name))
			}
			continue
		}
		mergedReg.TaskTypes[name] = spec
	}

	// 3. Bots validation, conflict detection, YAML bounds, and in-memory merge.
	draftBotIDs := make(map[string]bool, len(preview.Bots))
	for i := range preview.Bots {
		db := &preview.Bots[i]
		botID := strings.ToLower(strings.TrimSpace(db.ID))
		db.ID = botID
		if err := ValidateBotID(botID); err != nil {
			addBotErr(botID, err.Error())
			continue
		}
		if draftBotIDs[botID] {
			addBotErr(botID, "duplicate bot id in draft")
			continue
		}
		draftBotIDs[botID] = true

		if _, exists := existingReg.Bots[botID]; exists {
			val.BotConflicts = append(val.BotConflicts, botID)
			addBotErr(botID, "bot id already exists in target scope (overwrite prohibited)")
			continue
		}
		if strings.TrimSpace(db.SoulMD) == "" {
			addBotErr(botID, "soul_md is required")
		} else if len(db.SoulMD) > maxSoulFileBytes {
			addBotErr(botID, fmt.Sprintf("soul_md exceeds %d byte limit", maxSoulFileBytes))
		}
		if len(db.MemoryMD) > maxSoulFileBytes {
			addBotErr(botID, fmt.Sprintf("memory_md exceeds %d byte limit", maxSoulFileBytes))
		}
		if len(db.Gates) > maxDraftBotGates {
			addBotErr(botID, fmt.Sprintf("too many gates (%d > max %d)", len(db.Gates), maxDraftBotGates))
		}
		for gi, g := range db.Gates {
			if strings.TrimSpace(g.Cmd) == "" {
				addBotErr(botID, fmt.Sprintf("gates[%d].cmd is required", gi))
			}
			if g.TimeoutSec < 0 || g.TimeoutSec > maxDraftGateTimeoutSec {
				addBotErr(botID, fmt.Sprintf("gates[%d].timeout_sec must be in [0, %d] (got %d)", gi, maxDraftGateTimeoutSec, g.TimeoutSec))
			}
		}
		if len(db.Triggers) > maxDraftBotTriggers {
			addBotErr(botID, fmt.Sprintf("too many cron triggers (%d > max %d)", len(db.Triggers), maxDraftBotTriggers))
		}
		if db.Runtime.TimeoutSec < 0 {
			addBotErr(botID, fmt.Sprintf("runtime.timeout_sec must be >= 0 (got %d)", db.Runtime.TimeoutSec))
		}
		if db.Workspace.RetainHours < 0 {
			addBotErr(botID, fmt.Sprintf("workspace.retain_hours must be >= 0 (got %d)", db.Workspace.RetainHours))
		}
		for si, sp := range db.Workspace.SharedPaths {
			if err := validateDraftSharedPath(sp); err != nil {
				addBotErr(botID, fmt.Sprintf("workspace.shared_paths[%d]: %v", si, err))
			}
		}
		if db.Budget.MaxConcurrency < 0 {
			addBotErr(botID, fmt.Sprintf("budget.max_concurrency must be >= 0 (got %d)", db.Budget.MaxConcurrency))
		}
		if db.Budget.MaxRetries < 0 {
			addBotErr(botID, fmt.Sprintf("budget.max_retries must be >= 0 (got %d)", db.Budget.MaxRetries))
		}
		if db.Budget.MaxHops < 0 {
			addBotErr(botID, fmt.Sprintf("budget.max_hops must be >= 0 (got %d)", db.Budget.MaxHops))
		}
		if db.Budget.MaxQueued < 0 {
			addBotErr(botID, fmt.Sprintf("budget.max_queued must be >= 0 (got %d)", db.Budget.MaxQueued))
		}
		if db.Budget.RateLimitPerHr < 0 {
			addBotErr(botID, fmt.Sprintf("budget.rate_limit_per_hour must be >= 0 (got %d)", db.Budget.RateLimitPerHr))
		}
		seenTriggerIDs := make(map[string]bool, len(db.Triggers))
		for ti, tr := range db.Triggers {
			tid := strings.TrimSpace(tr.ID)
			if tid != "" {
				if seenTriggerIDs[tid] {
					addBotErr(botID, fmt.Sprintf("triggers[%d]: duplicate trigger id %q", ti, tid))
				}
				seenTriggerIDs[tid] = true
			}
			if tz := strings.TrimSpace(tr.Timezone); tz != "" {
				if _, tzErr := time.LoadLocation(tz); tzErr != nil {
					addBotErr(botID, fmt.Sprintf("triggers[%d]: invalid timezone %q: %v", ti, tz, tzErr))
				}
			}
			if len(tr.BodyMD) > maxDraftTaskBodyBytes {
				addBotErr(botID, fmt.Sprintf("triggers[%d]: body_md exceeds %d byte limit", ti, maxDraftTaskBodyBytes))
			}
		}
		if rpcErr := guard.ValidateEffort(strings.TrimSpace(db.Runtime.Effort)); rpcErr != nil {
			addBotErr(botID, rpcErr.Message)
		}
		if m.guard != nil {
			if rpcErr := m.guard.ValidateModel(strings.TrimSpace(db.Runtime.CLI), strings.TrimSpace(db.Runtime.Model)); rpcErr != nil {
				addBotErr(botID, rpcErr.Message)
			}
			if rpcErr := m.guard.ValidateAgentMode(strings.TrimSpace(db.Runtime.CLI), strings.TrimSpace(db.Runtime.AgentMode)); rpcErr != nil {
				addBotErr(botID, rpcErr.Message)
			}
		}

		spec := draftBotToSpec(*db, scopeRoot)
		yamlBytes, yErr := yaml.Marshal(spec)
		if yErr != nil {
			addBotErr(botID, fmt.Sprintf("marshal bot.yaml: %v", yErr))
			continue
		}
		if len(yamlBytes) > maxConfigFileBytes {
			addBotErr(botID, fmt.Sprintf("bot.yaml exceeds %d byte limit", maxConfigFileBytes))
			continue
		}
		refTypes := make(map[string]TaskTypeSpec)
		for _, t := range spec.Accepts {
			if ts, ok := mergedReg.TaskTypes[t]; ok {
				refTypes[t] = ts
			}
		}
		for _, t := range spec.Emits {
			if ts, ok := mergedReg.TaskTypes[t]; ok {
				refTypes[t] = ts
			}
		}
		for _, tr := range spec.Triggers {
			if ts, ok := mergedReg.TaskTypes[tr.TaskType]; ok {
				refTypes[tr.TaskType] = ts
			}
		}
		hash, hErr := ComputeBotConfigHash(spec, spec.SoulMD, refTypes)
		if hErr != nil {
			addBotErr(botID, hErr.Error())
			continue
		}
		spec.ConfigHash = hash
		mergedReg.Bots[botID] = spec
	}

	// 4. Run ValidateRegistry & BuildBotGroups on mergedReg.
	rep := ValidateRegistry(mergedReg, m.currentConfig())
	groups := BuildBotGroups(mergedReg)
	touchedBots := make(map[string]bool, len(draftBotIDs))
	for bid := range draftBotIDs {
		touchedBots[bid] = true
	}
	for _, g := range groups {
		hasDraft := false
		for _, bid := range g.BotIDs {
			if draftBotIDs[bid] {
				hasDraft = true
				break
			}
		}
		if !hasDraft {
			continue
		}
		for _, bid := range g.BotIDs {
			touchedBots[bid] = true
		}
		val.PreviewGroups = append(val.PreviewGroups, protocol.BotGroupSummary{
			ID:         g.ID,
			ScopeRoot:  g.ScopeRoot,
			Name:       g.Name,
			EntryTypes: g.EntryTypes,
			BotIDs:     g.BotIDs,
			Edges:      g.Edges,
			HasCycle:   g.HasCycle,
		})
	}
	if len(draftBotIDs) > 0 {
		botErrIDs := make([]string, 0, len(rep.BotErrs))
		for bid := range rep.BotErrs {
			if touchedBots[bid] {
				botErrIDs = append(botErrIDs, bid)
			}
		}
		sort.Strings(botErrIDs)
		for _, bid := range botErrIDs {
			addBotErr(bid, rep.BotErrs[bid])
		}
		val.Warnings = append(val.Warnings, rep.Warnings...)
	}

	// 5. Validate Task or TaskGroup (including intra-group DAG cycle detection).
	if preview.Task != nil {
		m.validateDraftTaskItem(preview.Task, mergedReg, globalReg, nil, "task", val)
	}
	if preview.TaskGroup != nil {
		tg := preview.TaskGroup
		if strings.TrimSpace(tg.Title) == "" {
			addErr("task_group.title is required")
		}
		if err := validateBotLimits(tg.BotLimits); err != nil {
			addErr(fmt.Sprintf("task_group.bot_limits: %v", err))
		}
		if err := validateJSONSafeValue(tg.Context); err != nil {
			addErr(fmt.Sprintf("task_group.context: %v", err))
		}
		refSeen := make(map[string]int, len(tg.Tasks))
		for i := range tg.Tasks {
			item := &tg.Tasks[i]
			label := fmt.Sprintf("task_group.tasks[%d]", i)
			if item.RefID != "" {
				if prevIdx, dup := refSeen[item.RefID]; dup {
					addErr(fmt.Sprintf("%s: duplicate ref_id %q (already used by task %d)", label, item.RefID, prevIdx))
				} else {
					refSeen[item.RefID] = i
				}
			}
			m.validateDraftTaskItem(item, mergedReg, globalReg, tg.Context, label, val)
		}
		// Verify depends_on references and check for cycles via Kahn's algorithm.
		for i, item := range tg.Tasks {
			label := fmt.Sprintf("task_group.tasks[%d]", i)
			for _, dep := range item.DependsOn {
				if dep == "" {
					addErr(fmt.Sprintf("%s: depends_on contains empty id", label))
					continue
				}
				if item.RefID != "" && dep == item.RefID {
					addErr(fmt.Sprintf("%s: depends_on cannot reference itself (%q)", label, dep))
					continue
				}
				if _, isLocalRef := refSeen[dep]; isLocalRef {
					continue
				}
				if m.store != nil {
					if existingTask, tErr := m.store.GetTask(context.Background(), dep); tErr == nil && existingTask != nil {
						continue
					}
				}
				addErr(fmt.Sprintf("%s: depends_on references unknown ref_id or task %q", label, dep))
			}
		}
		if _, dagErr := topologicalOrderDraftTasks(tg.Tasks); dagErr != nil {
			addErr(dagErr.Error())
		}
	}

	sort.Strings(val.BotConflicts)
	sort.Strings(val.TaskTypeConflicts)
	sort.Strings(val.Warnings)
	if len(val.BotErrors) == 0 {
		val.BotErrors = nil
	}
	return val, nil
}

func (m *Manager) validateDraftTaskItem(
	item *protocol.DraftTaskItemSpec,
	mergedReg *ScopeRegistry,
	globalReg *ScopeRegistry,
	groupContext map[string]any,
	label string,
	val *protocol.TaskHubDraftValidation,
) {
	addErr := func(msg string) {
		val.Valid = false
		val.Errors = append(val.Errors, fmt.Sprintf("%s: %s", label, msg))
	}
	if item.Type == "" {
		addErr("type is required")
		return
	}
	if item.Type == DefaultTaskTypeFinish {
		addErr(`task type "finish" is reserved for Bot-to-Human terminal handoff`)
		return
	}
	if item.Title == "" {
		addErr("title is required")
	}
	if len(item.BodyMD) > maxDraftTaskBodyBytes {
		addErr(fmt.Sprintf("body_md exceeds %d byte limit", maxDraftTaskBodyBytes))
	}
	if _, err := normalizeDependsMode(item.DependsMode); err != nil {
		addErr(err.Error())
	}
	if err := validateJSONSafeValue(item.Fields); err != nil {
		addErr(fmt.Sprintf("fields: %v", err))
	}
	if item.PermissionGrant != nil {
		if ws := strings.TrimSpace(item.PermissionGrant.WorkspaceMode); ws != "" {
			if _, ok := workspaceRank(ws); !ok {
				addErr(fmt.Sprintf("permission_grant.workspace_mode %q is invalid", ws))
			} else if (ws == WorkspaceWorktree || ws == WorkspaceInheritWorktree || ws == WorkspaceBranchWorktree) &&
				mergedReg.ScopeRoot != "" && !mergedReg.IsGitRepo {
				addErr(fmt.Sprintf("permission_grant.workspace_mode=%s requires a Git repository project", ws))
			}
		}
		if cp := strings.TrimSpace(item.PermissionGrant.CLIPermission); cp != "" {
			if _, ok := cliPermRank(cp); !ok {
				addErr(fmt.Sprintf("permission_grant.cli_permission %q is invalid", cp))
			}
		}
	}
	if item.RuntimeOverride != nil {
		if mStr := strings.TrimSpace(item.RuntimeOverride.Model); mStr != "" {
			if strings.ContainsAny(mStr, "\x00\r\n") || len(mStr) > 256 {
				addErr("runtime_override.model is invalid (control characters or > 256 bytes)")
			}
		}
		if rpcErr := guard.ValidateEffort(item.RuntimeOverride.Effort); rpcErr != nil {
			addErr(fmt.Sprintf("runtime_override.effort: %s", rpcErr.Message))
		}
	}

	typeSpec, ok := mergedReg.TaskTypes[item.Type]
	if !ok {
		addErr(fmt.Sprintf("unknown task type %q", item.Type))
		return
	}
	inputFields := item.Fields
	if len(groupContext) > 0 {
		inputFields = inheritGroupContextFields(typeSpec, item.Fields, groupContext)
	}
	if _, err := ValidateTaskFields(typeSpec, inputFields); err != nil {
		addErr(err.Error())
	}

	matchedBot := matchBotInRegistry(mergedReg, item.Type, item.TargetBotID)
	if matchedBot == nil && globalReg != nil {
		matchedBot = matchBotInRegistry(globalReg, item.Type, item.TargetBotID)
	}
	if item.TargetBotID != "" {
		if matchedBot == nil {
			addErr(fmt.Sprintf("target_bot_id %q does not exist or does not accept task type %q", item.TargetBotID, item.Type))
			return
		}
	} else if matchedBot == nil {
		if item.PermissionGrant != nil && strings.TrimSpace(item.PermissionGrant.CLIPermission) == CLIPermFullAccess {
			addErr("permission_grant.cli_permission=full-access is not permitted when no target bot policy is resolved")
		}
		val.Warnings = append(val.Warnings, fmt.Sprintf("%s: no bot in scope accepts task type %q yet", label, item.Type))
		return
	}

	if _, err := ResolveEffectivePolicy(m.currentConfig(), *matchedBot, item.PermissionGrant, item.RuntimeOverride); err != nil {
		addErr(err.Error())
	}
}

// topologicalOrderDraftTasks computes a deterministic topological ordering of intra-group tasks
// using Kahn's algorithm. Returns an error if a cycle exists among local ref_id dependencies.
func topologicalOrderDraftTasks(tasks []protocol.DraftTaskItemSpec) ([]int, error) {
	n := len(tasks)
	if n == 0 {
		return nil, nil
	}
	refToIdx := make(map[string]int, n)
	for i, t := range tasks {
		if t.RefID != "" {
			if _, exists := refToIdx[t.RefID]; !exists {
				refToIdx[t.RefID] = i
			}
		}
	}
	adj := make([][]int, n)
	inDegree := make([]int, n)
	for i, t := range tasks {
		seenDep := make(map[int]bool)
		for _, dep := range t.DependsOn {
			depIdx, ok := refToIdx[dep]
			if !ok {
				continue
			}
			if depIdx == i {
				return nil, fmt.Errorf("task_group contains self-dependency on ref_id %q", dep)
			}
			if !seenDep[depIdx] {
				seenDep[depIdx] = true
				adj[depIdx] = append(adj[depIdx], i)
				inDegree[i]++
			}
		}
	}

	var queue []int
	for i := 0; i < n; i++ {
		if inDegree[i] == 0 {
			queue = append(queue, i)
		}
	}
	order := make([]int, 0, n)
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		order = append(order, cur)
		for _, nxt := range adj[cur] {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
		sort.Ints(queue)
	}
	if len(order) != n {
		return nil, fmt.Errorf("task_group contains cyclic depends_on dependencies")
	}
	return order, nil
}
