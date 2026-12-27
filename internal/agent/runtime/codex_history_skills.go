package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func codexBuiltInCommands() []protocol.SlashCommand {
	return []protocol.SlashCommand{
		{
			Name:        "compact",
			Description: "Compact conversation history to free context window",
			Kind:        "command",
		},
		{
			Name:        "review",
			Description: "Run code review (uncommitted changes by default, or custom instructions)",
			InputHint:   "[instructions]",
			Kind:        "command",
		},
	}
}

func combineCodexCommands(skills []protocol.SlashCommand) []protocol.SlashCommand {
	builtIns := codexBuiltInCommands()
	seen := make(map[string]struct{}, len(builtIns)+len(skills))
	out := make([]protocol.SlashCommand, 0, len(builtIns)+len(skills))
	for _, cmd := range builtIns {
		seen[cmd.Name] = struct{}{}
		out = append(out, cmd)
	}
	for _, sk := range skills {
		if _, dup := seen[sk.Name]; dup {
			continue
		}
		seen[sk.Name] = struct{}{}
		out = append(out, sk)
	}
	return out
}

func normalizeCodexSkillCacheKey(projectPath string) string {
	return normalizeCodexSkillCacheKeyForOS(projectPath, goruntime.GOOS)
}

func normalizeCodexSkillCacheKeyForOS(projectPath, goos string) string {
	p := strings.TrimSpace(projectPath)
	if p == "" {
		return ""
	}
	cleaned := filepath.Clean(p)
	if goos == "windows" {
		return strings.ToLower(strings.ReplaceAll(cleaned, "/", `\`))
	}
	return cleaned
}

func (d *CodexDriver) getProjectSkills(ctx context.Context, conn *jsonrpcConn, projectPath string) (map[string]codexSkillEntry, []protocol.SlashCommand, error) {
	key := normalizeCodexSkillCacheKey(projectPath)
	wireCWD := strings.TrimSpace(projectPath)
	if wireCWD != "" {
		wireCWD = filepath.Clean(wireCWD)
	}

	d.mu.Lock()
	if cached, ok := d.skillCache[key]; ok && time.Since(cached.fetchedAt) < codexSkillCacheTTL {
		byName := make(map[string]codexSkillEntry, len(cached.byName))
		for k, v := range cached.byName {
			byName[k] = v
		}
		cmds := cloneSlashCommands(cached.commands)
		d.mu.Unlock()
		return byName, cmds, nil
	}
	d.mu.Unlock()

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	params := map[string]any{}
	if wireCWD != "" {
		params["cwds"] = []string{wireCWD}
	}

	var res struct {
		Data []struct {
			CWD    string `json:"cwd"`
			Skills []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
				Path        string `json:"path"`
				Enabled     bool   `json:"enabled"`
				Interface   *struct {
					DisplayName      string `json:"displayName"`
					ShortDescription string `json:"shortDescription"`
				} `json:"interface"`
			} `json:"skills"`
		} `json:"data"`
	}
	if err := conn.Call(callCtx, "skills/list", params, &res); err != nil {
		return nil, nil, fmt.Errorf("codex skills/list: %w", err)
	}

	byName := make(map[string]codexSkillEntry)
	cmds := make([]protocol.SlashCommand, 0)
	for _, bucket := range res.Data {
		for _, s := range bucket.Skills {
			if len(cmds) >= maxSlashCommands {
				break
			}
			if !s.Enabled {
				continue
			}
			name := strings.TrimPrefix(strings.TrimSpace(s.Name), "/")
			name = strings.TrimPrefix(name, "$")
			path := strings.TrimSpace(s.Path)
			if !isValidSlashCommandName(name) || path == "" {
				continue
			}
			if _, dup := byName[name]; dup {
				continue
			}
			desc := ""
			if s.Interface != nil && strings.TrimSpace(s.Interface.ShortDescription) != "" {
				desc = truncateRunes(s.Interface.ShortDescription, maxSlashDescRunes)
			} else {
				desc = truncateRunes(s.Description, maxSlashDescRunes)
			}
			byName[name] = codexSkillEntry{
				Name:        name,
				Description: desc,
				Path:        path,
			}
			cmds = append(cmds, protocol.SlashCommand{
				Name:        name,
				Description: desc,
				Kind:        "skill",
			})
		}
	}

	d.mu.Lock()
	if len(d.skillCache) >= codexSkillCacheMaxEntries {
		now := time.Now()
		for k, entry := range d.skillCache {
			if now.Sub(entry.fetchedAt) >= codexSkillCacheTTL {
				delete(d.skillCache, k)
			}
		}
		if len(d.skillCache) >= codexSkillCacheMaxEntries {
			d.skillCache = make(map[string]codexSkillCacheEntry)
		}
	}
	cachedByName := make(map[string]codexSkillEntry, len(byName))
	for k, v := range byName {
		cachedByName[k] = v
	}
	d.skillCache[key] = codexSkillCacheEntry{
		byName:    cachedByName,
		commands:  cloneSlashCommands(cmds),
		fetchedAt: time.Now(),
	}
	d.mu.Unlock()

	return byName, cmds, nil
}

func cloneCLICatalog(cat *protocol.CLICatalog) *protocol.CLICatalog {
	if cat == nil {
		return nil
	}
	cp := *cat
	if len(cat.Models) > 0 {
		cp.Models = make([]protocol.ModelOption, len(cat.Models))
		for i, m := range cat.Models {
			mCopy := m
			if m.SupportedEfforts != nil {
				mCopy.SupportedEfforts = append([]string(nil), m.SupportedEfforts...)
			}
			cp.Models[i] = mCopy
		}
	}
	if len(cat.Efforts) > 0 {
		cp.Efforts = append([]string(nil), cat.Efforts...)
	}
	if len(cat.Modes) > 0 {
		cp.Modes = append([]protocol.ModeOption(nil), cat.Modes...)
	}
	if len(cat.Commands) > 0 {
		cp.Commands = cloneSlashCommands(cat.Commands)
	}
	if cat.PromptCapabilities != nil {
		pc := *cat.PromptCapabilities
		cp.PromptCapabilities = &pc
	}
	return &cp
}

func (d *CodexDriver) ListCatalog(ctx context.Context, policy config.CLIPolicy, projectPath string) (*protocol.CLICatalog, error) {
	conn, releaseConn, err := d.acquireConn(ctx, policy)
	if err != nil {
		return nil, err
	}
	defer releaseConn()
	return d.listCatalogOnConn(ctx, conn, projectPath)
}

func (d *CodexDriver) listCatalogOnConn(ctx context.Context, conn *jsonrpcConn, projectPath string) (*protocol.CLICatalog, error) {

	d.mu.Lock()
	var cached *protocol.CLICatalog
	if d.catalog != nil && len(d.catalog.Models) > 0 && time.Since(d.catalogFetchedAt) < codexCatalogTTL {
		cached = cloneCLICatalog(d.catalog)
	}
	d.mu.Unlock()

	var cat *protocol.CLICatalog
	if cached != nil && len(cached.Models) > 0 {
		cat = cached
	} else {
		callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
		defer cancel()

		var res struct {
			Data []struct {
				ID                        string `json:"id"`
				Model                     string `json:"model"`
				DisplayName               string `json:"displayName"`
				Hidden                    bool   `json:"hidden"`
				IsDefault                 bool   `json:"isDefault"`
				DefaultReasoningEffort    string `json:"defaultReasoningEffort"`
				SupportedReasoningEfforts []struct {
					ReasoningEffort string `json:"reasoningEffort"`
				} `json:"supportedReasoningEfforts"`
			} `json:"data"`
		}
		if err := conn.Call(callCtx, "model/list", map[string]any{"limit": 100}, &res); err != nil {
			return nil, fmt.Errorf("codex model/list: %w", err)
		}

		models := make([]protocol.ModelOption, 0, len(res.Data))
		var defaultModel, defaultEffort string
		var defaultEfforts []string
		for _, item := range res.Data {
			if item.Hidden {
				continue
			}
			id := strings.TrimSpace(item.Model)
			if id == "" {
				id = strings.TrimSpace(item.ID)
			}
			name := strings.TrimSpace(item.DisplayName)
			if name == "" {
				name = id
			}
			efforts := make([]string, 0, len(item.SupportedReasoningEfforts))
			for _, e := range item.SupportedReasoningEfforts {
				if ev := strings.TrimSpace(e.ReasoningEffort); ev != "" {
					efforts = append(efforts, ev)
				}
			}
			models = append(models, protocol.ModelOption{
				ID:               id,
				Name:             name,
				SupportedEfforts: efforts,
				DefaultEffort:    item.DefaultReasoningEffort,
				IsDefault:        item.IsDefault,
			})
			if item.IsDefault || defaultModel == "" {
				defaultModel = id
				defaultEffort = item.DefaultReasoningEffort
				defaultEfforts = efforts
			}
		}

		cat = &protocol.CLICatalog{
			AgentType:          "codex",
			NativeSupported:    true,
			DefaultModel:       defaultModel,
			DefaultEffort:      defaultEffort,
			Models:             models,
			Efforts:            defaultEfforts,
			PromptCapabilities: &protocol.PromptCapabilities{Image: true, EmbeddedContext: true},
		}
		d.mu.Lock()
		d.catalog = cloneCLICatalog(cat)
		d.catalogFetchedAt = time.Now()
		d.mu.Unlock()
	}

	_, skillCmds, _ := d.getProjectSkills(ctx, conn, projectPath)
	cat.Commands = combineCodexCommands(skillCmds)
	return cloneCLICatalog(cat), nil
}

func codexPolicyArgs(permMode string, allowFull bool, autoApproveTools bool) (approvalPolicy string, sandboxMode string, sandboxPolicy map[string]any) {
	mode := ToolApprovalNone
	if autoApproveTools {
		mode = ToolApprovalAll
	}
	return codexPolicyArgsForMode(permMode, allowFull, mode)
}

func codexPolicyArgsForMode(permMode string, allowFull bool, toolApprovalMode string) (approvalPolicy string, sandboxMode string, sandboxPolicy map[string]any) {
	if toolApprovalMode == ToolApprovalDeny {
		return "on-request", "read-only", map[string]any{"type": "readOnly"}
	}
	switch permMode {
	case protocol.PermissionModeReadOnly:
		return "on-request", "read-only", map[string]any{"type": "readOnly"}
	case protocol.PermissionModeFullAccess:
		if allowFull {
			return "never", "danger-full-access", map[string]any{"type": "dangerFullAccess"}
		}
		return "on-request", "workspace-write", map[string]any{"type": "workspaceWrite"}
	case protocol.PermissionModeWorkspaceWrite:
		return "never", "workspace-write", map[string]any{"type": "workspaceWrite"}
	default:
		if toolApprovalMode == ToolApprovalAll {
			return "never", "workspace-write", map[string]any{"type": "workspaceWrite"}
		}
		return "on-request", "workspace-write", map[string]any{"type": "workspaceWrite"}
	}
}

func effortsForCodexModel(models []protocol.ModelOption, modelID string) []string {
	for _, m := range models {
		if m.ID == modelID && len(m.SupportedEfforts) > 0 {
			return append([]string(nil), m.SupportedEfforts...)
		}
	}
	if len(models) > 0 && len(models[0].SupportedEfforts) > 0 {
		return append([]string(nil), models[0].SupportedEfforts...)
	}
	return []string{"low", "medium", "high", "xhigh"}
}

func (d *CodexDriver) resolveTurnID(ctx context.Context, conn *jsonrpcConn, sessionID, explicitTurnID string, userTurnIndex int) (string, error) {
	if tid := strings.TrimSpace(explicitTurnID); tid != "" {
		return tid, nil
	}
	if userTurnIndex < 0 {
		return "", nil
	}
	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	var turnsListRes struct {
		Turns []struct {
			ID string `json:"id"`
		} `json:"turns"`
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := conn.Call(callCtx, "thread/turns/list", map[string]any{"threadId": sessionID}, &turnsListRes); err == nil {
		turns := turnsListRes.Turns
		if len(turns) == 0 {
			turns = turnsListRes.Data
		}
		if userTurnIndex < len(turns) && strings.TrimSpace(turns[userTurnIndex].ID) != "" {
			return strings.TrimSpace(turns[userTurnIndex].ID), nil
		}
	}

	var readRes struct {
		Thread struct {
			Turns []struct {
				ID string `json:"id"`
			} `json:"turns"`
		} `json:"thread"`
	}
	if err := conn.Call(callCtx, "thread/read", map[string]any{"threadId": sessionID, "includeTurns": true}, &readRes); err == nil {
		if userTurnIndex < len(readRes.Thread.Turns) && strings.TrimSpace(readRes.Thread.Turns[userTurnIndex].ID) != "" {
			return strings.TrimSpace(readRes.Thread.Turns[userTurnIndex].ID), nil
		}
	}
	return "", fmt.Errorf("could not resolve codex turn id for turn index %d", userTurnIndex)
}

// RevertSession natively truncates Codex durable conversation history to before the target turn.
func (d *CodexDriver) RevertSession(ctx context.Context, sessionID, projectPath, beforeTurnID string, userTurnIndex int, policy config.CLIPolicy) error {
	conn, releaseConn, err := d.acquireConnForThread(ctx, sessionID, policy)
	if err != nil {
		return err
	}
	defer releaseConn()
	resolvedID, err := d.resolveTurnID(ctx, conn, sessionID, beforeTurnID, userTurnIndex)
	if err != nil {
		return err
	}
	if resolvedID == "" {
		return fmt.Errorf("codex revert requires beforeTurnId")
	}

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	var res json.RawMessage
	if err := conn.Call(callCtx, "thread/revert", map[string]any{
		"threadId":     sessionID,
		"beforeTurnId": resolvedID,
	}, &res); err != nil {
		return fmt.Errorf("codex thread/revert: %w", err)
	}
	return nil
}

func (d *CodexDriver) SupportsMidHistoryFork() bool { return true }

// ForkSession natively forks a Codex thread at the current tail (userTurnIndex < 0 && lastTurnID == "")
// or inclusively through a historical turn (lastTurnId).
func (d *CodexDriver) ForkSession(ctx context.Context, sessionID, projectPath, lastTurnID string, userTurnIndex int, policy config.CLIPolicy) (string, error) {
	conn, releaseConn, err := d.acquireConnForThread(ctx, sessionID, policy)
	if err != nil {
		return "", err
	}
	defer releaseConn()
	params := map[string]any{
		"threadId": sessionID,
	}
	if strings.TrimSpace(projectPath) != "" {
		params["cwd"] = projectPath
	}
	if strings.TrimSpace(lastTurnID) != "" || userTurnIndex >= 0 {
		resolvedID, err := d.resolveTurnID(ctx, conn, sessionID, lastTurnID, userTurnIndex)
		if err != nil {
			return "", err
		}
		if resolvedID != "" {
			params["lastTurnId"] = resolvedID
		}
	}

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	var res struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
	}
	if err := conn.Call(callCtx, "thread/fork", params, &res); err != nil {
		return "", fmt.Errorf("codex thread/fork: %w", err)
	}
	newID := strings.TrimSpace(res.Thread.ID)
	if newID == "" {
		return "", fmt.Errorf("codex thread/fork returned empty thread id")
	}
	// Do not insert an unowned d.threads[newID] entry here: callers open the forked thread via
	// OpenSession (thread/resume) when attaching, preventing idle-eviction and memory leaks for
	// forks that are never opened.
	return newID, nil
}

func parseLeadingSlashCommand(text string) (name string, args string, ok bool) {
	trimmed := strings.TrimSpace(text)
	if !strings.HasPrefix(trimmed, "/") {
		return "", "", false
	}
	rest := trimmed[1:]
	if rest == "" {
		return "", "", false
	}
	sepIdx := strings.IndexFunc(rest, unicode.IsSpace)
	if sepIdx < 0 {
		return rest, "", true
	}
	if sepIdx == 0 {
		return "", "", false
	}
	return rest[:sepIdx], strings.TrimSpace(rest[sepIdx:]), true
}

func mayReferenceCodexSkill(text string) bool {
	trimmed := strings.TrimSpace(text)
	return strings.HasPrefix(trimmed, "/") || strings.ContainsRune(text, '$')
}

func resolveCodexSkillsInText(text string, byName map[string]codexSkillEntry) (string, []codexSkillEntry) {
	if len(byName) == 0 || strings.TrimSpace(text) == "" {
		return text, nil
	}
	outText := text
	seen := make(map[string]struct{})
	var matched []codexSkillEntry
	addSkill := func(entry codexSkillEntry) {
		if _, dup := seen[entry.Name]; dup {
			return
		}
		seen[entry.Name] = struct{}{}
		matched = append(matched, entry)
	}

	// If text starts with /<known-skill>, rewrite leading slash to native $<skill>.
	leadIdx := strings.IndexFunc(outText, func(r rune) bool { return !unicode.IsSpace(r) })
	if leadIdx >= 0 && outText[leadIdx] == '/' {
		afterSlash := outText[leadIdx+1:]
		tokenEnd := strings.IndexFunc(afterSlash, unicode.IsSpace)
		var token string
		if tokenEnd < 0 {
			token = afterSlash
		} else {
			token = afterSlash[:tokenEnd]
		}
		if entry, ok := byName[token]; ok {
			outText = outText[:leadIdx] + "$" + afterSlash
			addSkill(entry)
		}
	}

	// Scan for $<known-skill> tokens at string start or after whitespace.
	for i := 0; i < len(outText); i++ {
		if outText[i] != '$' {
			continue
		}
		if i > 0 {
			prevRune, _ := utf8.DecodeLastRuneInString(outText[:i])
			if !unicode.IsSpace(prevRune) {
				continue
			}
		}
		rest := outText[i+1:]
		end := strings.IndexFunc(rest, unicode.IsSpace)
		var token string
		if end < 0 {
			token = rest
		} else {
			token = rest[:end]
		}
		// Strip trailing punctuation like comma/period so "$brainstorming," still matches.
		cleanToken := strings.TrimRight(token, ".,;:!?)]}\"'")
		if entry, ok := byName[cleanToken]; ok {
			addSkill(entry)
		}
	}

	return outText, matched
}

func buildCodexInputItems(input PromptInput, skills []codexSkillEntry) []map[string]any {
	items := make([]map[string]any, 0, 1+len(input.Images)+len(input.Files)+len(skills))
	if strings.TrimSpace(input.Text) != "" {
		items = append(items, map[string]any{
			"type": "text",
			"text": input.Text,
		})
	}
	for _, sk := range skills {
		items = append(items, map[string]any{
			"type": "skill",
			"name": sk.Name,
			"path": sk.Path,
		})
	}
	for _, img := range input.Images {
		items = append(items, map[string]any{
			"type": "image",
			"url":  "data:" + img.MIMEType + ";base64," + img.DataBase64,
		})
	}
	for _, f := range input.Files {
		if f.Mode == "embedded" {
			items = append(items, map[string]any{
				"type": "text",
				"text": formatCodexEmbeddedFile(f),
			})
		} else {
			items = append(items, map[string]any{
				"type": "mention",
				"name": f.RelPath,
				"path": f.AbsPath,
			})
		}
	}
	return items
}

func escapeXMLAttr(s string) string {
	return strings.NewReplacer(
		"&", "&amp;",
		`"`, "&quot;",
		"<", "&lt;",
		">", "&gt;",
	).Replace(s)
}

func formatCodexEmbeddedFile(f ResolvedFile) string {
	var header strings.Builder
	header.WriteString("<file path=\"")
	header.WriteString(escapeXMLAttr(f.RelPath))
	header.WriteString("\"")
	if f.StartLine > 0 {
		if f.EndLine > f.StartLine {
			fmt.Fprintf(&header, " lines=\"%d-%d\"", f.StartLine, f.EndLine)
		} else {
			fmt.Fprintf(&header, " lines=\"%d\"", f.StartLine)
		}
	}
	header.WriteString(">\n")
	header.WriteString(f.Content)
	if !strings.HasSuffix(f.Content, "\n") {
		header.WriteByte('\n')
	}
	header.WriteString("</file>")
	return header.String()
}

func reconcileCodexEffort(models []protocol.ModelOption, modelID, current string) string {
	for _, m := range models {
		if m.ID == modelID {
			for _, e := range m.SupportedEfforts {
				if e == current {
					return current
				}
			}
			return m.DefaultEffort
		}
	}
	return current
}
