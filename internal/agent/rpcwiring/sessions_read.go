package rpcwiring

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const maxSessionCustomTitleRunes = 200

type sessionSummaryGetter interface {
	GetSessionSummary(agentType, sessionID string) (protocol.SessionSummary, bool)
}

func normalizeSessionCustomTitle(raw string) (string, error) {
	var b strings.Builder
	b.Grow(len(raw))
	lastSpace := false
	for _, r := range raw {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	cleaned := strings.TrimSpace(b.String())
	if utf8.RuneCountInString(cleaned) > maxSessionCustomTitleRunes {
		return "", fmt.Errorf("title exceeds maximum length of %d characters", maxSessionCustomTitleRunes)
	}
	return cleaned, nil
}

func (d *Dispatcher) dispatchSessionRead(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionListSessions:
		mode := config.ModeControl
		if d.guard != nil {
			mode = d.guard.Mode()
		}
		tmuxAvailable := d.tmux != nil && d.tmux.Available()
		var list []protocol.SessionSummary
		if sp := d.sessionProvider(); sp != nil {
			var err error
			list, err = sp.ListSessions(ctx)
			if err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
			}
		}
		if list == nil {
			list = []protocol.SessionSummary{}
		}
		resp := map[string]any{
			"mode":           mode,
			"sessions":       list,
			"tmux_available": tmuxAvailable,
		}
		if th := d.taskHub(); th != nil {
			if tasksNeedsYou, err := th.CountNeedsYou(ctx); err == nil {
				resp["tasks_needs_you"] = tasksNeedsYou
			}
		}
		return resp, nil, true

	case protocol.ActionGetCLICatalog:
		if d.guard == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "control guard not configured"}, true
		}
		var p struct {
			Agent       string `json:"agent"`
			ProjectPath string `json:"project_path"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid get_cli_catalog"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.Agent == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent is required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, p.ProjectPath); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.GetCLICatalog(ctx, p.Agent, p.ProjectPath)
		return res, rpcErr, true

	case protocol.ActionGetSessionLiveState:
		if d.guard == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "control guard not configured"}, true
		}
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid get_session_live_state"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if rpcErr := d.guard.ValidateCLIAndPath(p.Agent, ""); rpcErr != nil {
			return nil, rpcErr, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.GetSessionLiveState(ctx, p.Agent, p.SessionID)
		return res, rpcErr, true

	case protocol.ActionReadMessages:
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
			BeforeSeq int64  `json:"before_seq"`
			Limit     int    `json:"limit"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid read_messages request"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		msgs, err := sp.ReadMessages(ctx, p.Agent, p.SessionID, p.BeforeSeq, p.Limit)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		if msgs == nil {
			msgs = []protocol.ContentMessage{}
		}
		return map[string]any{"messages": msgs}, nil, true

	case protocol.ActionMarkRead:
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
			Seq       int64  `json:"seq"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid mark_read"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if d.state == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}, true
		}
		if err := d.state.MarkRead(p.Agent, p.SessionID, p.Seq); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		if notifier, ok := d.sessionProvider().(stateChangeNotifier); ok {
			notifier.NotifySessionStateChanged(ctx, p.Agent, p.SessionID)
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionSetWatch:
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
			Watched   bool   `json:"watched"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid set_watch"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if d.state == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}, true
		}
		if err := d.state.SetWatched(p.Agent, p.SessionID, p.Watched); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		if notifier, ok := d.sessionProvider().(stateChangeNotifier); ok {
			notifier.NotifySessionStateChanged(ctx, p.Agent, p.SessionID)
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionSetPin:
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
			Pinned    bool   `json:"pinned"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid set_pin"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if d.state == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}, true
		}
		if err := d.state.SetPinned(p.Agent, p.SessionID, p.Pinned); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		emitted := false
		if notifier, ok := d.sessionProvider().(stateChangeNotifier); ok {
			emitted = notifier.NotifySessionStateChanged(ctx, p.Agent, p.SessionID)
		}
		if !emitted {
			_ = d.EmitEvent(ctx, "session.updated", map[string]any{
				"agent_type": p.Agent,
				"session_id": p.SessionID,
				"pinned":     p.Pinned,
			})
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionDismissError:
		var p struct {
			Agent     string `json:"agent"`
			SessionID string `json:"session_id"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid dismiss_error"}, true
		}
		p.Agent = strings.TrimSpace(p.Agent)
		p.SessionID = strings.TrimSpace(p.SessionID)
		if p.Agent == "" || p.SessionID == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}, true
		}
		if d.state == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}, true
		}
		sp := d.sessionProvider()
		if dismisser, ok := sp.(errorDismisser); ok {
			if err := dismisser.DismissSessionError(ctx, p.Agent, p.SessionID); err != nil {
				return nil, toRPCError(err), true
			}
			return map[string]any{"ok": true}, nil, true
		}
		if err := d.state.DismissError(p.Agent, p.SessionID, time.Now().Unix()); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		if notifier, ok := sp.(stateChangeNotifier); ok {
			notifier.NotifySessionStateChanged(ctx, p.Agent, p.SessionID)
		}
		return map[string]any{"ok": true}, nil, true

	case protocol.ActionFileTree:
		var p struct {
			ProjectPath    string `json:"project_path"`
			RelDir         string `json:"rel_dir"`
			IncludeIgnored bool   `json:"include_ignored"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_tree"}, true
		}
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.ProjectPath == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project_path is required"}, true
		}
		if d.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"}, true
		}
		entries, rpcErr := d.files.ListTree(p.ProjectPath, p.RelDir, p.IncludeIgnored)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		if entries == nil {
			entries = []protocol.FileTreeEntry{}
		}
		return map[string]any{"entries": entries}, nil, true

	case protocol.ActionFileRead:
		var p struct {
			ProjectPath string `json:"project_path"`
			Path        string `json:"path"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_read"}, true
		}
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.ProjectPath == "" || strings.TrimSpace(p.Path) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project_path and path are required"}, true
		}
		if d.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"}, true
		}
		res, rpcErr := d.files.ReadFile(p.ProjectPath, p.Path)
		return res, rpcErr, true

	case protocol.ActionFileSearch:
		var p struct {
			ProjectPath string `json:"project_path"`
			Query       string `json:"query"`
			Limit       int    `json:"limit"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid file_search"}, true
		}
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.ProjectPath == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project_path is required"}, true
		}
		if d.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"}, true
		}
		res, rpcErr := d.files.SearchFiles(p.ProjectPath, p.Query, p.Limit)
		return res, rpcErr, true

	case protocol.ActionListDirs:
		var p struct {
			Path       string `json:"path"`
			ShowHidden bool   `json:"show_hidden"`
		}
		if len(bytes.TrimSpace(rawPayload)) > 0 {
			if err := json.Unmarshal(rawPayload, &p); err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid list_dirs"}, true
			}
		}
		if d.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"}, true
		}
		res, rpcErr := d.files.ListDirs(p.Path, p.ShowHidden)
		return res, rpcErr, true

	case protocol.ActionGitDiff:
		var p struct {
			ProjectPath string `json:"project_path"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid git_diff"}, true
		}
		p.ProjectPath = strings.TrimSpace(p.ProjectPath)
		if p.ProjectPath == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project_path is required"}, true
		}
		if d.files == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"}, true
		}
		res, rpcErr := d.files.GitDiff(ctx, p.ProjectPath)
		return res, rpcErr, true

	case protocol.ActionCheckpointDiff:
		var p struct {
			Agent     string `json:"agent"`
			AgentType string `json:"agent_type"`
			SessionID string `json:"session_id"`
			TargetSeq int64  `json:"target_seq"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid checkpoint_diff"}, true
		}
		agent := strings.TrimSpace(p.AgentType)
		if agent == "" {
			agent = strings.TrimSpace(p.Agent)
		}
		p.SessionID = strings.TrimSpace(p.SessionID)
		if agent == "" || p.SessionID == "" || p.TargetSeq <= 0 {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent_type, session_id, and target_seq are required"}, true
		}
		sp := d.sessionProvider()
		if sp == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}, true
		}
		res, rpcErr := sp.CheckpointDiff(ctx, agent, p.SessionID, p.TargetSeq)
		return res, rpcErr, true

	case protocol.ActionTmuxTail:
		var p struct {
			PaneID string `json:"pane_id"`
			Lines  int    `json:"lines"`
		}
		if err := json.Unmarshal(rawPayload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid tmux_tail"}, true
		}
		p.PaneID = strings.TrimSpace(p.PaneID)
		if err := tmux.ValidatePaneID(p.PaneID); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}, true
		}
		if rpcErr := d.verifyTmuxPaneAllowed(ctx, p.PaneID); rpcErr != nil {
			return nil, rpcErr, true
		}
		txt, err := d.tmux.CaptureTail(ctx, p.PaneID, p.Lines)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		return map[string]any{"output": txt}, nil, true

	default:
		return nil, nil, false
	}
}

func (d *Dispatcher) verifyTmuxPaneAllowed(ctx context.Context, paneID string) *protocol.RPCError {
	if d.tmux == nil {
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "tmux bridge not configured"}
	}
	if d.guard == nil {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "control guard not configured"}
	}
	var (
		panes []tmux.PaneInfo
		err   error
	)
	if fb, ok := d.tmux.(interface {
		ListPanesFresh(context.Context) ([]tmux.PaneInfo, error)
	}); ok {
		panes, err = fb.ListPanesFresh(ctx)
	} else {
		panes, err = d.tmux.ListPanes(ctx)
	}
	if err != nil {
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	for _, pane := range panes {
		if pane.PaneID == paneID {
			if strings.TrimSpace(pane.CurrentPath) == "" || !d.guard.IsPathAllowed(pane.CurrentPath) {
				return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "tmux pane working directory outside allowed_roots"}
			}
			return nil
		}
	}
	return &protocol.RPCError{Code: protocol.ErrNotFound, Message: "tmux pane not found"}
}

func (d *Dispatcher) validateSessionConfigPatch(agent string, permissionMode, model, effort, agentMode *string) *protocol.RPCError {
	if d.guard == nil {
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "control guard not configured"}
	}
	effectivePM := ""
	if permissionMode != nil {
		pm := strings.ToLower(strings.TrimSpace(*permissionMode))
		if pm != "" && !protocol.IsValidPermissionMode(pm) {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid permission_mode: " + pm}
		}
		if pm == protocol.PermissionModeFullAccess && !d.guard.AllowFullAccess(agent) {
			return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "full-access permission mode is disabled by local machine policy"}
		}
		effectivePM = pm
	}
	if model != nil {
		if rpcErr := d.guard.ValidateModel(agent, *model); rpcErr != nil {
			return rpcErr
		}
	}
	if effort != nil {
		if rpcErr := d.guard.ValidateEffort(*effort); rpcErr != nil {
			return rpcErr
		}
	}
	if agentMode != nil {
		if rpcErr := d.guard.ValidateAgentMode(agent, *agentMode); rpcErr != nil {
			return rpcErr
		}
		if effectivePM == protocol.PermissionModeReadOnly && clidesc.IsPrivilegedAgentMode(agent, strings.TrimSpace(*agentMode)) {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "privileged agent_mode is not allowed with read-only permission_mode"}
		}
	}
	return nil
}

