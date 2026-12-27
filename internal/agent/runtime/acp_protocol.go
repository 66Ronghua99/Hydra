package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type acpAvailableCommand struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Input       *struct {
		Hint string `json:"hint"`
	} `json:"input"`
}

const (
	maxSlashCommands  = 256
	maxSlashDescRunes = 240
	maxSlashHintRunes = 120
	maxSlashNameRunes = 128
)

var agyBuiltinCommands = map[string]bool{
	"goal":     true,
	"compact":  true,
	"schedule": true,
	"browser":  true,
	"plan":     true,
	"grill-me": true,
	"teamwork": true,
	"learn":    true,
	"boost":    true,
	"swarm":    true,
	"help":     true,
	"status":   true,
	"usage":    true,
	"context":  true,
	"clear":    true,
	"mcp":      true,
	"tasks":    true,
	"tools":    true,
	"review":   true,
	"init":     true,
}

func cloneSlashCommands(cmds []protocol.SlashCommand) []protocol.SlashCommand {
	if len(cmds) == 0 {
		return nil
	}
	out := make([]protocol.SlashCommand, len(cmds))
	copy(out, cmds)
	return out
}

func truncateRunes(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if maxRunes <= 0 || s == "" {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes])
}

func isValidSlashCommandName(name string) bool {
	if name == "" || len([]rune(name)) > maxSlashNameRunes {
		return false
	}
	for _, r := range name {
		if unicode.IsSpace(r) || r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func classifyACPSlashCommandKind(agentType, name string) string {
	if strings.HasPrefix(name, "skill:") {
		return "skill"
	}
	if agentType == "agy" {
		if agyBuiltinCommands[strings.ToLower(name)] {
			return "command"
		}
		return "skill"
	}
	return "command"
}

func parseACPAvailableCommands(agentType string, raw []acpAvailableCommand) []protocol.SlashCommand {
	if len(raw) == 0 {
		return []protocol.SlashCommand{}
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]protocol.SlashCommand, 0, min(len(raw), maxSlashCommands))
	for _, item := range raw {
		if len(out) >= maxSlashCommands {
			break
		}
		name := strings.TrimPrefix(strings.TrimSpace(item.Name), "/")
		if !isValidSlashCommandName(name) {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		hint := ""
		if item.Input != nil {
			hint = truncateRunes(item.Input.Hint, maxSlashHintRunes)
		}
		out = append(out, protocol.SlashCommand{
			Name:        name,
			Description: truncateRunes(item.Description, maxSlashDescRunes),
			InputHint:   hint,
			Kind:        classifyACPSlashCommandKind(agentType, name),
		})
	}
	return out
}

func normalizeProjectCommandKey(projectPath string) string {
	return normalizeProjectCommandKeyForOS(projectPath, goruntime.GOOS)
}

func normalizeProjectCommandKeyForOS(projectPath, goos string) string {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if goos == "windows" {
		return strings.ToLower(strings.ReplaceAll(cleaned, "/", `\`))
	}
	return cleaned
}

func (d *ACPDriver) setProjectCommandsLocked(projectPath string, cmds []protocol.SlashCommand) {
	key := normalizeProjectCommandKey(projectPath)
	if key == "" {
		return
	}
	if len(cmds) == 0 {
		delete(d.projectCommands, key)
		return
	}
	if d.projectCommands == nil {
		d.projectCommands = make(map[string][]protocol.SlashCommand)
	}
	if _, exists := d.projectCommands[key]; !exists && len(d.projectCommands) >= maxProjectCommandCacheEntries {
		activeProjects := make(map[string]struct{}, len(d.sessions))
		for _, m := range d.sessions {
			if m != nil {
				if pk := normalizeProjectCommandKey(m.projectPath); pk != "" {
					activeProjects[pk] = struct{}{}
				}
			}
		}
		evicted := false
		for k := range d.projectCommands {
			if _, active := activeProjects[k]; !active {
				delete(d.projectCommands, k)
				evicted = true
				break
			}
		}
		if !evicted {
			for k := range d.projectCommands {
				delete(d.projectCommands, k)
				break
			}
		}
	}
	d.projectCommands[key] = cloneSlashCommands(cmds)
}

func (d *ACPDriver) projectCommandsLocked(projectPath string) []protocol.SlashCommand {
	key := normalizeProjectCommandKey(projectPath)
	if key == "" {
		return nil
	}
	if cmds := d.projectCommands[key]; len(cmds) > 0 {
		return cloneSlashCommands(cmds)
	}
	for _, meta := range d.sessions {
		if meta != nil && normalizeProjectCommandKey(meta.projectPath) == key && len(meta.commands) > 0 {
			return cloneSlashCommands(meta.commands)
		}
	}
	return nil
}

// --- Incoming ACP Notifications & Server Requests ---

func (d *ACPDriver) handleNotification(method string, params json.RawMessage) {
	if method == "session/error" || method == "error" {
		var p struct {
			SessionID      string          `json:"sessionId"`
			SessionIDSnake string          `json:"session_id"`
			WillRetry      *bool           `json:"willRetry"`
			WillRetrySnake *bool           `json:"will_retry"`
			Message        string          `json:"message"`
			Reason         string          `json:"reason"`
			Error          json.RawMessage `json:"error"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		sid := strings.TrimSpace(firstNonEmpty(p.SessionID, p.SessionIDSnake))
		if sid == "" {
			return
		}
		d.mu.Lock()
		meta := d.sessions[sid]
		suppress := meta.turnUpdateSuppressed()
		cb := d.cb
		d.mu.Unlock()
		if suppress || cb.OnActivity == nil {
			return
		}
		willRetry := false
		if p.WillRetry != nil {
			willRetry = *p.WillRetry
		} else if p.WillRetrySnake != nil {
			willRetry = *p.WillRetrySnake
		}
		detail := protocol.ExtractSanitizedError(p.Error, p.Message, p.Reason)
		phase := "error"
		label := detail
		if willRetry {
			phase = "retrying"
			label = formatRetryActivityLabel(detail)
		} else if label == "" {
			label = "Agent encountered an error"
		}
		cb.OnActivity(SessionKey{AgentType: d.opts.AgentType, SessionID: sid}, protocol.LiveActivity{
			Phase: phase,
			Label: label,
		})
		return
	}
	if method != "session/update" {
		return
	}
	var envelope struct {
		SessionID      string          `json:"sessionId"`
		SessionIDSnake string          `json:"session_id"`
		Update         json.RawMessage `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return
	}
	sid := strings.TrimSpace(firstNonEmpty(envelope.SessionID, envelope.SessionIDSnake))
	if sid == "" || len(bytes.TrimSpace(envelope.Update)) == 0 {
		return
	}
	var updateKind struct {
		SessionUpdate      string `json:"sessionUpdate"`
		SessionUpdateSnake string `json:"session_update"`
	}
	if json.Unmarshal(envelope.Update, &updateKind) != nil {
		return
	}
	sessionUpdate := strings.TrimSpace(firstNonEmpty(updateKind.SessionUpdate, updateKind.SessionUpdateSnake))
	if sessionUpdate == "" {
		return
	}

	key := SessionKey{AgentType: d.opts.AgentType, SessionID: sid}

	// Handle telemetry updates with dedicated, tolerant parsers and bypass
	// suppressTurnUpdates: agy emits usage_update on session/new & session/load,
	// and kimi emits usage_update asynchronously after session/prompt resolves.
	switch sessionUpdate {
	case "usage_update":
		d.handleACPUsageUpdate(key, envelope.Update)
		return
	case "compaction_update":
		d.handleACPCompactionUpdate(key, envelope.Update)
		return
	}

	var update struct {
		ToolCallID    string `json:"toolCallId"`
		ToolCallIDSnk string `json:"tool_call_id"`
		Content       *struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Title             string                `json:"title"`
		Kind              string                `json:"kind"`
		Status            string                `json:"status"`
		Message           string                `json:"message"`
		Reason            string                `json:"reason"`
		Error             json.RawMessage       `json:"error"`
		Attempt           int                   `json:"attempt"`
		MaxAttempts       int                   `json:"maxAttempts"`
		WillRetry         *bool                 `json:"willRetry"`
		WillRetrySnake    *bool                 `json:"will_retry"`
		CurrentModeID     string                `json:"currentModeId"`
		ConfigOptions     []acpConfigOption     `json:"configOptions"`
		AvailableCommands []acpAvailableCommand `json:"availableCommands"`
	}
	if json.Unmarshal(envelope.Update, &update) != nil {
		return
	}

	d.mu.Lock()
	meta, ok := d.sessions[sid]
	turnID := ""
	suppressTurnUpdates := meta.turnUpdateSuppressed()
	canTryBgWakeup := false
	if ok && meta != nil {
		if meta.activeTurn {
			turnID = meta.turnID
		} else if clidesc.HasBackgroundRunState(d.opts.AgentType) &&
			(meta.cancelledTurnID == "" || meta.cancelledTurnID != meta.turnID) {
			canTryBgWakeup = true
		}
	}
	cb := d.cb
	d.mu.Unlock()

	if suppressTurnUpdates && canTryBgWakeup && cb.CheckAdapterStillRunning != nil && cb.CheckAdapterStillRunning(key) {
		suppressTurnUpdates = false
		turnID = ""
	}

	switch sessionUpdate {
	case "agent_message_chunk":
		if suppressTurnUpdates {
			return
		}
		if update.Content != nil && update.Content.Type == "text" && update.Content.Text != "" {
			if cb.OnContentDelta != nil {
				cb.OnContentDelta(key, turnID, "", update.Content.Text)
			}
		}
	case "agent_thought_chunk":
		if suppressTurnUpdates {
			return
		}
		// Strictly omit reasoning text (Content-Only Sync); emit lightweight status only.
		if cb.OnActivity != nil {
			cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking..."})
		}
	case "tool_call", "tool_call_update":
		if suppressTurnUpdates {
			return
		}
		toolCallID := strings.TrimSpace(firstNonEmpty(update.ToolCallID, update.ToolCallIDSnk))
		emitBoundary := sessionUpdate == "tool_call"
		d.mu.Lock()
		if cur, exists := d.sessions[sid]; exists && cur != nil {
			if sessionUpdate == "tool_call" {
				cur.lastToolCallID = toolCallID
			} else if toolCallID != "" && toolCallID != cur.lastToolCallID {
				emitBoundary = true
				cur.lastToolCallID = toolCallID
			}
		}
		d.mu.Unlock()
		if emitBoundary && cb.OnSegmentBoundary != nil {
			cb.OnSegmentBoundary(key, turnID, "", "tool_call")
		}
		if cb.OnActivity != nil {
			label := strings.TrimSpace(update.Title)
			if label == "" {
				label = "Running tool..."
			} else if len([]rune(label)) > 72 {
				label = string([]rune(label)[:72]) + "..."
			}
			cb.OnActivity(key, protocol.LiveActivity{Phase: "tool", Label: label})
		}
	case "retry", "retrying":
		if suppressTurnUpdates {
			return
		}
		if cb.OnActivity != nil {
			detail := protocol.ExtractSanitizedError(update.Error, update.Message, update.Reason, update.Title)
			if update.Attempt > 0 {
				attemptTag := fmt.Sprintf("attempt %d", update.Attempt)
				if update.MaxAttempts > 0 {
					attemptTag = fmt.Sprintf("attempt %d/%d", update.Attempt, update.MaxAttempts)
				}
				if detail != "" {
					detail = fmt.Sprintf("Retrying (%s): %s", attemptTag, detail)
				} else {
					detail = fmt.Sprintf("Network error, retrying (%s)...", attemptTag)
				}
			}
			cb.OnActivity(key, protocol.LiveActivity{
				Phase: "retrying",
				Label: formatRetryActivityLabel(detail),
			})
		}
	case "error", "turn_error", "agent_error", "status_update":
		if suppressTurnUpdates {
			return
		}
		if cb.OnActivity != nil {
			willRetry := false
			if update.WillRetry != nil {
				willRetry = *update.WillRetry
			} else if update.WillRetrySnake != nil {
				willRetry = *update.WillRetrySnake
			}
			statusLower := strings.ToLower(strings.TrimSpace(update.Status))
			if statusLower == "retry" || statusLower == "retrying" {
				willRetry = true
			}
			detail := protocol.ExtractSanitizedError(update.Error, update.Message, update.Reason, update.Title)
			if willRetry {
				cb.OnActivity(key, protocol.LiveActivity{
					Phase: "retrying",
					Label: formatRetryActivityLabel(detail),
				})
			} else if sessionUpdate != "status_update" || statusLower == "error" || statusLower == "failed" {
				if detail == "" {
					detail = "Agent encountered an error"
				}
				cb.OnActivity(key, protocol.LiveActivity{
					Phase: "error",
					Label: detail,
				})
			}
		}
	case "config_option_update":
		if len(update.ConfigOptions) > 0 {
			d.applyConfigOptionsUpdate(sid, update.ConfigOptions)
		}
	case "current_mode_update":
		if update.CurrentModeID != "" {
			d.mu.Lock()
			if m, exists := d.sessions[sid]; exists && m != nil {
				m.config.CurrentAgentMode = update.CurrentModeID
				cfgCopy := m.config
				d.mu.Unlock()
				d.syncLatestSessionMeta(sid)
				if cb.OnConfigChanged != nil {
					cb.OnConfigChanged(key, cfgCopy)
				}
				return
			}
			d.mu.Unlock()
		}
	case "available_commands_update":
		cmds := parseACPAvailableCommands(d.opts.AgentType, update.AvailableCommands)
		d.mu.Lock()
		if len(d.sessionCommands) >= 64 {
			for s := range d.sessionCommands {
				if _, active := d.sessions[s]; !active {
					delete(d.sessionCommands, s)
				}
			}
		}
		d.sessionCommands[sid] = cloneSlashCommands(cmds)
		shouldEmit := false
		if m, exists := d.sessions[sid]; exists && m != nil {
			m.commands = cloneSlashCommands(cmds)
			d.setProjectCommandsLocked(m.projectPath, cmds)
			shouldEmit = true
		}
		d.mu.Unlock()
		if shouldEmit {
			d.syncLatestSessionMeta(sid)
		}
		if shouldEmit && cb.OnCommandsChanged != nil {
			cb.OnCommandsChanged(key, cloneSlashCommands(cmds))
		}
	}
}

func firstPresentJSONRaw(vals ...json.RawMessage) json.RawMessage {
	for _, v := range vals {
		trimmed := bytes.TrimSpace(v)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			return trimmed
		}
	}
	return nil
}

func (d *ACPDriver) handleACPUsageUpdate(key SessionKey, rawUpdate json.RawMessage) {
	var u struct {
		Used             json.RawMessage `json:"used"`
		UsedTokens       json.RawMessage `json:"usedTokens"`
		UsedTokensSnake  json.RawMessage `json:"used_tokens"`
		Size             json.RawMessage `json:"size"`
		ContextWindow    json.RawMessage `json:"contextWindow"`
		ContextWindowSnk json.RawMessage `json:"context_window"`
		MaxTokens        json.RawMessage `json:"maxTokens"`
		MaxTokensSnake   json.RawMessage `json:"max_tokens"`
	}
	if json.Unmarshal(rawUpdate, &u) != nil {
		return
	}
	used := firstValidContextTelemetryJSONNumber(u.Used, u.UsedTokens, u.UsedTokensSnake)
	size := firstValidContextTelemetryJSONNumber(u.Size, u.ContextWindow, u.ContextWindowSnk, u.MaxTokens, u.MaxTokensSnake)
	if used == 0 && size == 0 {
		return
	}
	d.mu.Lock()
	cb := d.cb
	d.mu.Unlock()
	if cb.OnContextTelemetry != nil {
		cb.OnContextTelemetry(key, ContextTelemetry{
			InputTokens:   used,
			ContextWindow: size,
		})
	}
}

func (d *ACPDriver) handleACPCompactionUpdate(key SessionKey, rawUpdate json.RawMessage) {
	var cu struct {
		CompactionID      json.RawMessage `json:"compactionId"`
		CompactionIDSnake json.RawMessage `json:"compaction_id"`
		Status            json.RawMessage `json:"status"`
	}
	if json.Unmarshal(rawUpdate, &cu) != nil {
		return
	}
	var statusStr string
	if len(cu.Status) > 0 && json.Unmarshal(cu.Status, &statusStr) != nil {
		return
	}
	status := strings.ToLower(strings.TrimSpace(statusStr))
	if status == "" {
		return
	}
	var compID string
	if rawID := firstPresentJSONRaw(cu.CompactionID, cu.CompactionIDSnake); len(rawID) > 0 {
		if json.Unmarshal(rawID, &compID) != nil {
			return
		}
		compID = strings.TrimSpace(compID)
		if len(compID) > maxACPCompactionIDBytes {
			return
		}
	}

	switch status {
	case "in_progress":
		d.mu.Lock()
		meta := d.sessions[key.SessionID]
		suppress := meta.turnUpdateSuppressed()
		canTryBgWakeup := false
		if meta != nil && !meta.activeTurn && clidesc.HasBackgroundRunState(d.opts.AgentType) &&
			(meta.cancelledTurnID == "" || meta.cancelledTurnID != meta.turnID) {
			canTryBgWakeup = true
		}
		cb := d.cb
		d.mu.Unlock()
		if suppress && canTryBgWakeup && cb.CheckAdapterStillRunning != nil && cb.CheckAdapterStillRunning(key) {
			suppress = false
		}
		if !suppress && cb.OnActivity != nil {
			cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Compacting context..."})
		}
	case "completed":
		d.mu.Lock()
		cb := d.cb
		if cur, exists := d.sessions[key.SessionID]; exists && cur != nil {
			if !cur.recordCompactionIDLocked(compID) {
				d.mu.Unlock()
				return
			}
		}
		d.mu.Unlock()
		if cb.OnContextTelemetry != nil {
			cb.OnContextTelemetry(key, ContextTelemetry{Compacted: true})
		}
	}
}

func (d *ACPDriver) handleServerRequest(ctx context.Context, method string, params json.RawMessage) (any, error) {
	switch method {
	case "session/request_permission":
		return d.handlePermissionRequest(ctx, params)
	case "elicitation/create":
		return d.handleElicitationRequest(ctx, params)
	default:
		return nil, ErrRPCMethodNotFound
	}
}
