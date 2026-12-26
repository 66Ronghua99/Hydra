package taskhub

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Prompt Construction & JSON Parsing ---

func (m *Manager) buildTaskHubDraftPrompt(req protocol.StartTaskHubDraftRequest) (string, error) {
	reg, err := m.loadRegistryForScope(req.ScopeRoot)
	if err != nil {
		return "", fmt.Errorf("load scope registry: %w", err)
	}
	scopeLabel := "Global"
	if req.ScopeRoot != "" {
		scopeLabel = filepath.Base(req.ScopeRoot)
	}
	schema := BotSchema()

	type promptTypeInfo struct {
		Name        string                   `json:"name"`
		Description string                   `json:"description,omitempty"`
		Fields      map[string]TaskFieldSpec `json:"fields,omitempty"`
	}
	typeNames := make([]string, 0, len(reg.TaskTypes))
	for name := range reg.TaskTypes {
		typeNames = append(typeNames, name)
	}
	sort.Strings(typeNames)
	existingTypes := make([]promptTypeInfo, 0, len(typeNames))
	for _, name := range typeNames {
		ts := reg.TaskTypes[name]
		existingTypes = append(existingTypes, promptTypeInfo{
			Name:        ts.Name,
			Description: ts.Description,
			Fields:      ts.Fields,
		})
	}

	type promptBotInfo struct {
		ID      string   `json:"id"`
		Name    string   `json:"name"`
		Accepts []string `json:"accepts"`
		Emits   []string `json:"emits,omitempty"`
	}
	botIDs := make([]string, 0, len(reg.Bots))
	for id := range reg.Bots {
		botIDs = append(botIDs, id)
	}
	sort.Strings(botIDs)
	existingBots := make([]promptBotInfo, 0, len(botIDs))
	for _, id := range botIDs {
		b := reg.Bots[id]
		existingBots = append(existingBots, promptBotInfo{
			ID:      b.ID,
			Name:    b.Name,
			Accepts: b.Accepts,
			Emits:   b.Emits,
		})
	}

	type cliPolicyHint struct {
		CLI             string   `json:"cli"`
		AllowFullAccess bool     `json:"allow_full_access"`
		AllowedModels   []string `json:"allowed_models,omitempty"`
	}
	var cliHints []cliPolicyHint
	if m.currentConfig() != nil {
		for _, c := range m.currentConfig().EnabledCLIs {
			c = strings.TrimSpace(c)
			if c == "" {
				continue
			}
			pol := m.currentConfig().CLIPolicies[c]
			cliHints = append(cliHints, cliPolicyHint{
				CLI:             c,
				AllowFullAccess: pol.AllowFullAccess,
				AllowedModels:   pol.AllowedModels,
			})
		}
	}

	wsModes := make([]string, 0, len(schema.WorkspaceModes))
	for _, entry := range schema.WorkspaceModes {
		if req.ScopeRoot != "" && !reg.IsGitRepo && entry.RequiresGit {
			continue
		}
		wsModes = append(wsModes, entry.Name)
	}
	permModes := make([]string, 0, len(schema.CLIPermissions))
	for _, entry := range schema.CLIPermissions {
		permModes = append(permModes, entry.Name)
	}

	contextObj := map[string]any{
		"mode":                req.Mode,
		"scope_name":          scopeLabel,
		"is_global_scope":     req.ScopeRoot == "",
		"is_git_repo":         reg.IsGitRepo,
		"default_cli":         req.CLI,
		"default_model":       req.Model,
		"default_effort":      req.Effort,
		"available_clis":      cliHints,
		"allowed_workspace":   wsModes,
		"allowed_permissions": permModes,
		"existing_task_types": existingTypes,
		"existing_bots":       existingBots,
	}
	ctxJSON, _ := json.MarshalIndent(contextObj, "", "  ")

	var modeInstructions string
	switch req.Mode {
	case protocol.TaskHubDraftModeTask:
		modeInstructions = `Mode "task" rules:
- Output either "task" (single task) OR "task_group" (multi-task DAG), NEVER both.
- Do NOT include "bots" or "task_types" (omit them or leave empty).
- Every task "type" MUST exist in existing_task_types (and must NEVER be "finish").
- Provide all required fields for each task type.
- For "task_group", assign unique "ref_id" slugs to tasks and use "depends_on" to form an acyclic DAG.`
	case protocol.TaskHubDraftModeBot:
		modeInstructions = `Mode "bot" rules:
- Output exactly 1 bot in "bots" and any new custom "task_types" it needs (up to 16).
- Do NOT include "task" or "task_group".
- Never redefine "finish" or "general.task", and never conflict with existing_bots IDs or alter existing_task_types definitions.
- Include thorough, practical markdown in "soul_md".`
	case protocol.TaskHubDraftModeWorkflow:
		modeInstructions = `Mode "workflow" rules:
- Output 1 to 8 bots in "bots" connected via accepts -> emits, plus any new "task_types" (up to 16).
- Optionally include a kickoff "task" OR "task_group" (mutually exclusive) to launch the workflow.
- If any bots form an emits -> accepts cycle, EVERY bot in the cycle MUST set budget.max_hops > 0.
- Never redefine "finish" or "general.task", and never conflict with existing_bots IDs or alter existing_task_types definitions.`
	}

	gitConstraint := ""
	if req.ScopeRoot != "" && !reg.IsGitRepo {
		gitConstraint = "\n- Target scope is NOT a Git repository: NEVER use workspace.mode = \"worktree\", \"inherit_worktree\", or \"branch_worktree\"."
	}

	return fmt.Sprintf(`You are drafting a Hydra Task Hub %q blueprint from the Owner's description.
IMPORTANT EXECUTION CONSTRAINTS (headless non-interactive mode):
- This is a pure text JSON generation step. Do NOT call any tools, do NOT execute any shell commands, do NOT read or list local files or directories, and do NOT ask interactive questions.
- Return ONLY a single valid JSON object matching the schema below (no surrounding prose outside JSON).%s
- For any CLI with allow_full_access=false, NEVER set permissions.cli_permission="full-access" or privileged agent_mode.
- Limits: bots <= %d, task_types <= %d, task_group.tasks <= %d, gates per bot <= %d (timeout_sec in [0, %d]), triggers per bot <= %d.

%s

Sanitized scope metadata:
%s

Expected JSON schema:
{
  "summary": "Concise human-readable summary of this blueprint",
  "task_types": [
    {
      "name": "domain.action",
      "description": "What this task type represents",
      "fields": {
        "field_name": { "type": "string|number|boolean|enum|path|string[]", "required": true, "default": "...", "values": ["..."], "description": "..." }
      }
    }
  ],
  "bots": [
    {
      "id": "lowercase-slug",
      "name": "Display Name",
      "description": "One-sentence role summary",
      "accepts": ["domain.action"],
      "emits": ["finish"],
      "runtime": { "cli": %q, "model": %q, "effort": %q, "timeout_sec": 1800 },
      "workspace": { "mode": "readonly|none|worktree|inherit_worktree|branch_worktree|direct" },
      "permissions": { "cli_permission": "read-only|default|workspace-write|full-access", "emit_tasks": true, "notify_owner": true, "approval_on_start": false, "approval_on_complete": false },
      "gates": [{ "name": "tests", "cmd": "go test ./...", "timeout_sec": 300 }],
      "triggers": [{ "id": "daily", "schedule": "0 9 * * 1-5", "task_type": "domain.action", "title": "Daily check" }],
      "budget": { "max_concurrency": 1, "max_retries": 1, "retry_strategy": "resume", "max_hops": 4 },
      "soul_md": "# Bot Name\n\nDetailed operational instructions...",
      "memory_md": "# Bot Memory\n\nInitial notes..."
    }
  ],
  "task": {
    "type": "general.task",
    "title": "Task title",
    "target_bot_id": "",
    "fields": {},
    "body_md": "Detailed markdown instructions"
  },
  "task_group": {
    "title": "Group title",
    "description": "Group description",
    "context": {},
    "bot_limits": {},
    "tasks": [
      { "ref_id": "step-1", "type": "general.task", "title": "First step", "fields": {}, "body_md": "...", "depends_on": [], "depends_mode": "task" }
    ]
  }
}

Owner request:
%s`,
		req.Mode,
		gitConstraint,
		maxDraftBots, maxDraftTaskTypes, maxDraftGroupTasks, maxDraftBotGates, maxDraftGateTimeoutSec, maxDraftBotTriggers,
		modeInstructions,
		string(ctxJSON),
		req.CLI, req.Model, req.Effort,
		req.Prompt,
	), nil
}

func stripOuterMarkdownFence(s string) (string, bool) {
	trimmed := strings.TrimSpace(s)
	if !strings.HasPrefix(trimmed, "```") {
		return "", false
	}
	nl := strings.IndexByte(trimmed, '\n')
	if nl < 0 {
		return "", false
	}
	rest := trimmed[nl+1:]
	endIdx := strings.LastIndex(rest, "```")
	if endIdx < 0 {
		return "", false
	}
	// Only treat as outer fence if nothing non-whitespace follows the closing fence.
	if strings.TrimSpace(rest[endIdx+3:]) != "" {
		return "", false
	}
	return strings.TrimSpace(rest[:endIdx]), true
}

func parseTaskHubDraftOutput(raw, mode, defaultCLI, defaultModel, defaultEffort string) (*protocol.TaskHubDraftPreview, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("AI draft returned empty output")
	}

	var preview protocol.TaskHubDraftPreview
	var lastErr error
	candidates := []string{trimmed}
	if inner, ok := stripOuterMarkdownFence(trimmed); ok && inner != "" {
		candidates = append(candidates, inner)
	}
	if start := strings.Index(trimmed, "{"); start >= 0 {
		if end := strings.LastIndex(trimmed, "}"); end > start {
			span := strings.TrimSpace(trimmed[start : end+1])
			if span != "" && span != trimmed {
				candidates = append(candidates, span)
			}
		}
	}

	parsed := false
	for _, cand := range candidates {
		if err := json.Unmarshal([]byte(cand), &preview); err == nil {
			parsed = true
			break
		} else {
			lastErr = err
		}
	}
	if !parsed {
		return nil, fmt.Errorf("parse AI draft JSON: %w", lastErr)
	}
	preview.Summary = strings.TrimSpace(preview.Summary)
	if preview.Summary == "" {
		preview.Summary = fmt.Sprintf("AI-drafted %s blueprint", mode)
	}

	for i := range preview.TaskTypes {
		preview.TaskTypes[i].Name = strings.TrimSpace(preview.TaskTypes[i].Name)
		preview.TaskTypes[i].Description = strings.TrimSpace(preview.TaskTypes[i].Description)
	}
	for i := range preview.Bots {
		b := &preview.Bots[i]
		b.ID = strings.ToLower(strings.TrimSpace(b.ID))
		b.Name = strings.TrimSpace(b.Name)
		if b.Name == "" {
			b.Name = b.ID
		}
		b.Description = strings.TrimSpace(b.Description)
		for j := range b.Accepts {
			b.Accepts[j] = strings.TrimSpace(b.Accepts[j])
		}
		for j := range b.Emits {
			b.Emits[j] = strings.TrimSpace(b.Emits[j])
		}
		b.Runtime.CLI = strings.TrimSpace(b.Runtime.CLI)
		b.Runtime.Model = strings.TrimSpace(b.Runtime.Model)
		b.Runtime.Effort = strings.TrimSpace(b.Runtime.Effort)
		b.Runtime.AgentMode = strings.TrimSpace(b.Runtime.AgentMode)
		if b.Runtime.CLI == "" {
			b.Runtime.CLI = defaultCLI
			if b.Runtime.Model == "" {
				b.Runtime.Model = defaultModel
			}
			if b.Runtime.Effort == "" {
				b.Runtime.Effort = defaultEffort
			}
		}
		b.Workspace.Mode = strings.TrimSpace(b.Workspace.Mode)
		if b.Workspace.Mode == "" {
			b.Workspace.Mode = WorkspaceReadOnly
		}
		b.Permissions.CLIPermission = strings.TrimSpace(b.Permissions.CLIPermission)
		if b.Permissions.CLIPermission == "" {
			b.Permissions.CLIPermission = CLIPermDefault
		}
		b.SoulMD = strings.TrimSpace(b.SoulMD)
		b.MemoryMD = strings.TrimSpace(b.MemoryMD)
	}
	if preview.Task != nil {
		normalizeDraftTaskItem(preview.Task)
	}
	if preview.TaskGroup != nil {
		preview.TaskGroup.Title = strings.TrimSpace(preview.TaskGroup.Title)
		preview.TaskGroup.Description = strings.TrimSpace(preview.TaskGroup.Description)
		for i := range preview.TaskGroup.Tasks {
			normalizeDraftTaskItem(&preview.TaskGroup.Tasks[i])
		}
	}
	return &preview, nil
}

func normalizeDraftTaskItem(item *protocol.DraftTaskItemSpec) {
	item.RefID = strings.TrimSpace(item.RefID)
	item.Type = strings.TrimSpace(item.Type)
	item.Title = strings.TrimSpace(item.Title)
	item.TargetBotID = strings.TrimSpace(item.TargetBotID)
	item.DependsMode = strings.TrimSpace(item.DependsMode)
	for i := range item.DependsOn {
		item.DependsOn[i] = strings.TrimSpace(item.DependsOn[i])
	}
}
