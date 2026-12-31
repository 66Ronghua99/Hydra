package rpcwiring

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/client"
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

func (d *Dispatcher) requireSessionProvider() (client.SessionProvider, *protocol.RPCError) {
	sp := d.sessionProvider()
	if sp == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session provider not configured"}
	}
	return sp, nil
}

func (d *Dispatcher) requireStateStore() *protocol.RPCError {
	if d.state == nil {
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}
	}
	return nil
}

func (d *Dispatcher) requireFilesService() *protocol.RPCError {
	if d.files == nil {
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "files service not configured"}
	}
	return nil
}

func requireAgentAndSession(agent, sessionID string) (string, string, *protocol.RPCError) {
	agent = strings.TrimSpace(agent)
	sessionID = strings.TrimSpace(sessionID)
	if agent == "" || sessionID == "" {
		return "", "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent and session_id are required"}
	}
	return agent, sessionID, nil
}

func registerGuardedSessionRead[Req, Resp any](
	d *Dispatcher,
	r client.ReadRegistrar,
	action string,
	fn func(ctx context.Context, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterRead(action, 0, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		if d.guard == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "control guard not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](action, raw, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

func (d *Dispatcher) registerSessionReadHandlers(r client.ReadRegistrar) {
	client.RegisterEmptyRead(r, protocol.ActionListSessions, 0, func(ctx context.Context) (map[string]any, *protocol.RPCError) {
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
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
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
		return resp, nil
	})

	registerGuardedSessionRead(d, r, protocol.ActionGetCLICatalog, func(ctx context.Context, p struct {
		Agent       string `json:"agent"`
		ProjectPath string `json:"project_path"`
	}) (*protocol.CLICatalog, *protocol.RPCError) {
		agent := strings.TrimSpace(p.Agent)
		projectPath := strings.TrimSpace(p.ProjectPath)
		if agent == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent is required"}
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, projectPath); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.GetCLICatalog(ctx, agent, projectPath)
	})

	registerGuardedSessionRead(d, r, protocol.ActionGetSessionLiveState, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
	}) (*protocol.SessionLiveState, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.guard.ValidateCLIAndPath(agent, ""); rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.GetSessionLiveState(ctx, agent, sid)
	})

	client.RegisterTypedRead(r, protocol.ActionReadMessages, 0, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
		BeforeSeq int64  `json:"before_seq"`
		Limit     int    `json:"limit"`
	}) (map[string]any, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		msgs, err := sp.ReadMessages(ctx, agent, sid, p.BeforeSeq, p.Limit)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		if msgs == nil {
			msgs = []protocol.ContentMessage{}
		}
		return map[string]any{"messages": msgs}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionMarkRead, 0, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
		Seq       int64  `json:"seq"`
	}) (map[string]any, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireStateStore(); rpcErr != nil {
			return nil, rpcErr
		}
		if err := d.state.MarkRead(agent, sid, p.Seq); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		if notifier, ok := d.sessionProvider().(stateChangeNotifier); ok {
			notifier.NotifySessionStateChanged(ctx, agent, sid)
		}
		return map[string]any{"ok": true}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionSetWatch, 0, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
		Watched   bool   `json:"watched"`
	}) (map[string]any, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireStateStore(); rpcErr != nil {
			return nil, rpcErr
		}
		if err := d.state.SetWatched(agent, sid, p.Watched); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		if notifier, ok := d.sessionProvider().(stateChangeNotifier); ok {
			notifier.NotifySessionStateChanged(ctx, agent, sid)
		}
		return map[string]any{"ok": true}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionSetPin, 0, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
		Pinned    bool   `json:"pinned"`
	}) (map[string]any, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireStateStore(); rpcErr != nil {
			return nil, rpcErr
		}
		if err := d.state.SetPinned(agent, sid, p.Pinned); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		emitted := false
		if notifier, ok := d.sessionProvider().(stateChangeNotifier); ok {
			emitted = notifier.NotifySessionStateChanged(ctx, agent, sid)
		}
		if !emitted {
			_ = d.EmitEvent(ctx, "session.updated", map[string]any{
				"agent_type": agent,
				"session_id": sid,
				"pinned":     p.Pinned,
			})
		}
		return map[string]any{"ok": true}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionDismissError, 0, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		SessionID string `json:"session_id"`
	}) (map[string]any, *protocol.RPCError) {
		agent, sid, rpcErr := requireAgentAndSession(p.Agent, p.SessionID)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireStateStore(); rpcErr != nil {
			return nil, rpcErr
		}
		sp := d.sessionProvider()
		if dismisser, ok := sp.(errorDismisser); ok {
			if err := dismisser.DismissSessionError(ctx, agent, sid); err != nil {
				return nil, toRPCError(err)
			}
			return map[string]any{"ok": true}, nil
		}
		if err := d.state.DismissError(agent, sid, time.Now().Unix()); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		if notifier, ok := sp.(stateChangeNotifier); ok {
			notifier.NotifySessionStateChanged(ctx, agent, sid)
		}
		return map[string]any{"ok": true}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionFileTree, fileTreeTimeout, func(_ context.Context, p struct {
		ProjectPath    string `json:"project_path"`
		RelDir         string `json:"rel_dir"`
		IncludeIgnored bool   `json:"include_ignored"`
	}) (map[string]any, *protocol.RPCError) {
		projectPath, rpcErr := requireField(p.ProjectPath, "project_path")
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireFilesService(); rpcErr != nil {
			return nil, rpcErr
		}
		entries, rpcErr := d.files.ListTree(projectPath, p.RelDir, p.IncludeIgnored)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if entries == nil {
			entries = []protocol.FileTreeEntry{}
		}
		return map[string]any{"entries": entries}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionFileRead, fileReadTimeout, func(_ context.Context, p struct {
		ProjectPath string `json:"project_path"`
		Path        string `json:"path"`
	}) (any, *protocol.RPCError) {
		projectPath := strings.TrimSpace(p.ProjectPath)
		if projectPath == "" || strings.TrimSpace(p.Path) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project_path and path are required"}
		}
		if rpcErr := d.requireFilesService(); rpcErr != nil {
			return nil, rpcErr
		}
		resp, isSymlink, rpcErr := d.files.ReadFileWithMeta(projectPath, p.Path)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if !isSymlink {
			return resp, nil
		}
		return struct {
			*protocol.FileContentResponse
			IsSymlink bool `json:"is_symlink,omitempty"`
		}{
			FileContentResponse: resp,
			IsSymlink:           true,
		}, nil
	})

	client.RegisterTypedRead(r, protocol.ActionFileSearch, 0, func(_ context.Context, p struct {
		ProjectPath string `json:"project_path"`
		Query       string `json:"query"`
		Limit       int    `json:"limit"`
	}) (*protocol.FileSearchResponse, *protocol.RPCError) {
		projectPath, rpcErr := requireField(p.ProjectPath, "project_path")
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireFilesService(); rpcErr != nil {
			return nil, rpcErr
		}
		return d.files.SearchFiles(projectPath, p.Query, p.Limit)
	})

	client.RegisterOptionalRead(r, protocol.ActionListDirs, 0, func(_ context.Context, p struct {
		Path       string `json:"path"`
		ShowHidden bool   `json:"show_hidden"`
	}) (*protocol.DirListResponse, *protocol.RPCError) {
		if rpcErr := d.requireFilesService(); rpcErr != nil {
			return nil, rpcErr
		}
		return d.files.ListDirs(p.Path, p.ShowHidden)
	})

	client.RegisterTypedRead(r, protocol.ActionGitDiff, 0, func(ctx context.Context, p struct {
		ProjectPath string `json:"project_path"`
		Path        string `json:"path"`
	}) (*protocol.GitDiffResponse, *protocol.RPCError) {
		projectPath, rpcErr := requireField(p.ProjectPath, "project_path")
		if rpcErr != nil {
			return nil, rpcErr
		}
		if rpcErr := d.requireFilesService(); rpcErr != nil {
			return nil, rpcErr
		}
		return d.files.GitDiffPath(ctx, projectPath, p.Path)
	})

	client.RegisterTypedRead(r, protocol.ActionCheckpointDiff, 0, func(ctx context.Context, p struct {
		Agent     string `json:"agent"`
		AgentType string `json:"agent_type"`
		SessionID string `json:"session_id"`
		TargetSeq int64  `json:"target_seq"`
	}) (*protocol.CheckpointDiffResponse, *protocol.RPCError) {
		agent := strings.TrimSpace(p.AgentType)
		if agent == "" {
			agent = strings.TrimSpace(p.Agent)
		}
		sid := strings.TrimSpace(p.SessionID)
		if agent == "" || sid == "" || p.TargetSeq <= 0 {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent_type, session_id, and target_seq are required"}
		}
		sp, rpcErr := d.requireSessionProvider()
		if rpcErr != nil {
			return nil, rpcErr
		}
		return sp.CheckpointDiff(ctx, agent, sid, p.TargetSeq)
	})

	client.RegisterTypedRead(r, protocol.ActionTmuxTail, 0, func(ctx context.Context, p struct {
		PaneID string `json:"pane_id"`
		Lines  int    `json:"lines"`
	}) (map[string]any, *protocol.RPCError) {
		paneID := strings.TrimSpace(p.PaneID)
		if err := tmux.ValidatePaneID(paneID); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		if rpcErr := d.verifyTmuxPaneAllowed(ctx, paneID); rpcErr != nil {
			return nil, rpcErr
		}
		txt, err := d.tmux.CaptureTail(ctx, paneID, p.Lines)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		return map[string]any{"output": txt}, nil
	})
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
