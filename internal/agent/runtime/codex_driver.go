package runtime

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CodexDriverOptions configures the native `codex app-server --stdio` driver.
type CodexDriverOptions struct {
	DefaultBinary  string
	Args           []string // defaults to []string{"app-server", "--stdio"}
	ExtraEnv       []string
	EnvProvider    func() []string
	InitTimeout    time.Duration
	RequestTimeout time.Duration
}

type codexPendingReq struct {
	threadID string
	ch       chan InteractionResponse
}

type codexPersistedThread struct {
	ThreadID           string                      `json:"thread_id"`
	ProjectPath        string                      `json:"project_path"`
	PermissionMode     string                      `json:"permission_mode,omitempty"`
	AllowFull          bool                        `json:"allow_full,omitempty"`
	AutoApproveTools   bool                        `json:"auto_approve_tools,omitempty"`
	ToolApprovalMode   string                      `json:"tool_approval_mode,omitempty"`
	Config             protocol.SessionConfigState `json:"config"`
	Commands           []protocol.SlashCommand     `json:"commands,omitempty"`
	ActiveTurn         bool                        `json:"active_turn"`
	ActiveTurnID       string                      `json:"active_turn_id,omitempty"`
	TurnActive         bool                        `json:"turn_active"`
	TurnStartRPCID     int64                       `json:"turn_start_rpc_id,omitempty"`
	PendingCancel      bool                        `json:"pending_cancel,omitempty"`
	CancelledTurnID    string                      `json:"cancelled_turn_id,omitempty"`
	ActiveTurnSnapshot *ActiveTurnSnapshot         `json:"active_turn_snapshot,omitempty"`
}

type codexThreadMeta struct {
	threadID            string
	projectPath         string
	botBroker           bool
	conn                *jsonrpcConn
	permissionMode      string
	allowFull           bool
	autoApproveTools    bool
	toolApprovalMode    string
	config              protocol.SessionConfigState
	commands            []protocol.SlashCommand
	activeTurnID        string
	turnActive          bool
	turnStartRPCID      int64
	turnStartCancel     context.CancelFunc
	pendingCancel       bool
	cancelledTurnID     string
	lastRetryEmit       time.Time
	lastRetryLabel      string
	activeTurnSnapshot  *ActiveTurnSnapshot
	lastSnapshotLiveRev uint64
}

type codexSkillEntry struct {
	Name        string
	Description string
	Path        string
}

type codexSkillCacheEntry struct {
	byName    map[string]codexSkillEntry
	commands  []protocol.SlashCommand
	fetchedAt time.Time
}

const (
	codexCatalogTTL           = 5 * time.Minute
	codexSkillCacheTTL        = 2 * time.Minute
	codexSkillCacheMaxEntries = 64
)

// CodexDriver implements Driver using Codex's official `codex app-server --stdio` JSON-RPC protocol.
type CodexDriver struct {
	opts CodexDriverOptions

	connStartMu           sync.Mutex
	detachMu              sync.RWMutex
	upsertMu              sync.Mutex
	mu                    sync.Mutex
	cb                    DriverCallbacks
	conn                  *jsonrpcConn
	botConn               *jsonrpcConn
	connInUse             int
	botConnInUse          int
	lastUsedAt            time.Time
	botLastUsedAt         time.Time
	threads               map[string]*codexThreadMeta
	pending               map[string]*codexPendingReq
	catalog               *protocol.CLICatalog
	catalogFetchedAt      time.Time
	skillCache            map[string]codexSkillCacheEntry
	brokerEnsureFn        func(ctx context.Context) (*broker.Client, error)
	brokerBotEnsureFn     func(ctx context.Context) (*broker.Client, error)
	brokerRegisterFn      func(procID string, conn brokerProcConn)
	brokerUnregisterFn    func(procID string, conn brokerProcConn)
	brokerBotRegisterFn   func(procID string, conn brokerProcConn)
	brokerBotUnregisterFn func(procID string, conn brokerProcConn)
	attachedByClient      map[*broker.Client]attachedBrokerState
	detached              bool
	baseCtx               context.Context
	cancel                context.CancelFunc
}

func NewCodexDriver(opts CodexDriverOptions) *CodexDriver {
	if strings.TrimSpace(opts.DefaultBinary) == "" {
		opts.DefaultBinary = "codex"
	}
	if len(opts.Args) == 0 {
		opts.Args = []string{"app-server", "--stdio"}
	}
	if opts.InitTimeout <= 0 {
		opts.InitTimeout = 10 * time.Second
	}
	if opts.RequestTimeout <= 0 {
		opts.RequestTimeout = 30 * time.Second
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &CodexDriver{
		opts:             opts,
		threads:          make(map[string]*codexThreadMeta),
		pending:          make(map[string]*codexPendingReq),
		skillCache:       make(map[string]codexSkillCacheEntry),
		attachedByClient: make(map[*broker.Client]attachedBrokerState),
		baseCtx:          ctx,
		cancel:           cancel,
	}
}

func (d *CodexDriver) AgentType() string { return "codex" }

// CachedImageSupport reports Codex app-server image capability without spawning any process.
func (d *CodexDriver) CachedImageSupport() (bool, bool) { return true, true }

func (d *CodexDriver) spawnEnv() []string {
	var extra []string
	if len(d.opts.ExtraEnv) > 0 {
		extra = append(extra, d.opts.ExtraEnv...)
	}
	if d.opts.EnvProvider != nil {
		if dyn := d.opts.EnvProvider(); len(dyn) > 0 {
			extra = append(extra, dyn...)
		}
	}
	return extra
}

func (d *CodexDriver) resolveBinary(policy config.CLIPolicy) string {
	if p := strings.TrimSpace(policy.BinaryPath); p != "" {
		return p
	}
	return d.opts.DefaultBinary
}

func (d *CodexDriver) Available(policy config.CLIPolicy) bool {
	return binaryAvailableForAgent("codex", d.resolveBinary(policy))
}

func (d *CodexDriver) SetCallbacks(cb DriverCallbacks) {
	d.mu.Lock()
	d.cb = cb
	d.mu.Unlock()
}

func (d *CodexDriver) OpenSession(ctx context.Context, req OpenSessionRequest) (*ActiveSessionSnapshot, error) {
	conn, releaseConn, err := d.acquireConnFor(ctx, req.Policy, req.UseBotBroker)
	if err != nil {
		return nil, err
	}
	defer releaseConn()
	d.mu.Lock()
	var cat *protocol.CLICatalog
	if d.catalog != nil && len(d.catalog.Models) > 0 && time.Since(d.catalogFetchedAt) < codexCatalogTTL {
		cat = cloneCLICatalog(d.catalog)
	}
	d.mu.Unlock()
	if cat == nil || len(cat.Models) == 0 {
		cat, _ = d.listCatalogOnConn(ctx, conn, req.ProjectPath)
	}
	var models []protocol.ModelOption
	if cat != nil && len(cat.Models) > 0 {
		models = append([]protocol.ModelOption(nil), cat.Models...)
	}

	permMode := normalizePermissionMode("", req.Policy)
	if req.Patch.PermissionMode != nil {
		permMode = normalizePermissionMode(*req.Patch.PermissionMode, req.Policy)
	}
	autoApproveTools := req.Patch.AutoApproveTools
	toolApprovalMode := req.Patch.EffectiveToolApprovalMode()
	if toolApprovalMode == ToolApprovalDeny {
		autoApproveTools = false
	} else if permMode == protocol.PermissionModeReadOnly {
		autoApproveTools = false
		toolApprovalMode = ToolApprovalNone
	}
	approvalPolicy, sandboxMode, _ := codexPolicyArgsForMode(permMode, req.Policy.AllowFullAccess, toolApprovalMode)

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	var res struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
	}

	if req.CreateNew || strings.TrimSpace(req.SessionID) == "" {
		params := map[string]any{
			"cwd":            req.ProjectPath,
			"approvalPolicy": approvalPolicy,
			"sandbox":        sandboxMode,
		}
		if req.Patch.Model != nil && strings.TrimSpace(*req.Patch.Model) != "" {
			params["model"] = strings.TrimSpace(*req.Patch.Model)
		}
		if err := conn.Call(callCtx, "thread/start", params, &res); err != nil {
			return nil, fmt.Errorf("codex thread/start: %w", err)
		}
	} else {
		params := map[string]any{
			"threadId":       req.SessionID,
			"cwd":            req.ProjectPath,
			"approvalPolicy": approvalPolicy,
			"sandbox":        sandboxMode,
		}
		if req.Patch.Model != nil && strings.TrimSpace(*req.Patch.Model) != "" {
			params["model"] = strings.TrimSpace(*req.Patch.Model)
		}
		if err := conn.Call(callCtx, "thread/resume", params, &res); err != nil {
			return nil, fmt.Errorf("codex thread/resume: %w", err)
		}
		if res.Thread.ID == "" {
			res.Thread.ID = req.SessionID
		}
	}

	tid := strings.TrimSpace(res.Thread.ID)
	if tid == "" {
		return nil, fmt.Errorf("codex app-server returned empty thread id")
	}

	curModel := strings.TrimSpace(res.Model)
	if req.Patch.Model != nil && strings.TrimSpace(*req.Patch.Model) != "" {
		curModel = strings.TrimSpace(*req.Patch.Model)
	}
	if curModel == "" && cat != nil {
		curModel = cat.DefaultModel
	}
	curEffort := strings.TrimSpace(res.ReasoningEffort)
	if req.Patch.Effort != nil && strings.TrimSpace(*req.Patch.Effort) != "" {
		curEffort = strings.TrimSpace(*req.Patch.Effort)
	}
	if curEffort == "" && cat != nil {
		curEffort = cat.DefaultEffort
	}

	cfg := protocol.SessionConfigState{
		PermissionMode:     permMode,
		AllowFullAccess:    req.Policy.AllowFullAccess,
		CurrentModel:       curModel,
		AvailableModels:    models,
		CurrentEffort:      curEffort,
		AvailableEfforts:   effortsForCodexModel(models, curModel),
		PromptCapabilities: &protocol.PromptCapabilities{Image: true, EmbeddedContext: true},
		RuntimeActive:      true,
	}

	d.mu.Lock()
	meta := &codexThreadMeta{
		threadID:         tid,
		projectPath:      req.ProjectPath,
		botBroker:        req.UseBotBroker,
		conn:             conn,
		permissionMode:   permMode,
		allowFull:        req.Policy.AllowFullAccess,
		autoApproveTools: autoApproveTools,
		toolApprovalMode: toolApprovalMode,
		config:           cfg,
	}
	d.threads[tid] = meta
	d.mu.Unlock()
	d.syncLatestThreadMeta(tid)

	if req.Patch.Effort != nil && strings.TrimSpace(*req.Patch.Effort) != "" {
		_, _ = d.UpdateConfig(ctx, tid, ConfigPatch{Effort: req.Patch.Effort}, req.Policy)
	}

	_, skillCmds, _ := d.getProjectSkills(ctx, conn, req.ProjectPath)
	cmds := combineCodexCommands(skillCmds)
	d.mu.Lock()
	updatedCmds := false
	if cur, exists := d.threads[tid]; exists && cur == meta {
		cur.commands = cloneSlashCommands(cmds)
		updatedCmds = true
	}
	d.mu.Unlock()
	if updatedCmds {
		d.syncLatestThreadMeta(tid)
	}

	return &ActiveSessionSnapshot{
		SessionID: tid,
		Config:    cfg,
		Commands:  cmds,
		Running:   false,
	}, nil
}

func (d *CodexDriver) UpdateConfig(ctx context.Context, sessionID string, patch ConfigPatch, policy config.CLIPolicy) (*protocol.SessionConfigState, error) {
	conn, releaseConn, err := d.acquireConnForThread(ctx, sessionID, policy)
	if err != nil {
		return nil, err
	}
	defer releaseConn()

	d.mu.Lock()
	meta, ok := d.threads[sessionID]
	if !ok {
		d.mu.Unlock()
		return nil, fmt.Errorf("codex thread %q not open", sessionID)
	}
	nextPerm := meta.permissionMode
	if patch.PermissionMode != nil {
		nextPerm = normalizePermissionMode(*patch.PermissionMode, policy)
	}
	nextAutoApprove := meta.autoApproveTools
	nextToolMode := meta.toolApprovalMode
	switch {
	case nextPerm == protocol.PermissionModeReadOnly:
		nextAutoApprove = false
		if m := patch.EffectiveToolApprovalMode(); m == ToolApprovalDeny {
			nextToolMode = ToolApprovalDeny
		} else if nextToolMode != ToolApprovalDeny {
			nextToolMode = ToolApprovalNone
		}
	case patch.PermissionMode != nil && nextPerm == protocol.PermissionModeDefault && !patch.AutoApproveTools && patch.EffectiveToolApprovalMode() == ToolApprovalNone:
		nextAutoApprove = false
		if nextToolMode != ToolApprovalDeny {
			nextToolMode = ToolApprovalNone
		}
	default:
		if m := patch.EffectiveToolApprovalMode(); m == ToolApprovalDeny {
			nextAutoApprove = false
			nextToolMode = ToolApprovalDeny
		} else {
			if patch.AutoApproveTools {
				nextAutoApprove = true
			}
			if m != ToolApprovalNone {
				nextToolMode = m
			} else if nextAutoApprove {
				nextToolMode = ToolApprovalAll
			}
		}
	}
	nextModel := meta.config.CurrentModel
	if patch.Model != nil && strings.TrimSpace(*patch.Model) != "" {
		nextModel = strings.TrimSpace(*patch.Model)
	}
	models := meta.config.AvailableModels
	nextEffort := meta.config.CurrentEffort
	if patch.Effort != nil && strings.TrimSpace(*patch.Effort) != "" {
		nextEffort = strings.TrimSpace(*patch.Effort)
	} else if patch.Model != nil && nextModel != meta.config.CurrentModel {
		// Reset effort if the newly selected model does not support the previous effort.
		nextEffort = reconcileCodexEffort(models, nextModel, nextEffort)
	}
	d.mu.Unlock()

	approvalPolicy, _, sandboxPolicy := codexPolicyArgsForMode(nextPerm, policy.AllowFullAccess, nextToolMode)
	params := map[string]any{
		"threadId": sessionID,
	}
	if patch.Model != nil && nextModel != "" {
		params["model"] = nextModel
	}
	if nextEffort != "" && (patch.Effort != nil || patch.Model != nil) {
		params["effort"] = nextEffort
	}
	if patch.PermissionMode != nil || patch.AutoApproveTools || patch.ToolApprovalMode != "" {
		params["approvalPolicy"] = approvalPolicy
		params["sandboxPolicy"] = sandboxPolicy
	}

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()
	if len(params) > 1 {
		if err := conn.Call(callCtx, "thread/settings/update", params, nil); err != nil {
			// Stable codex app-server versions may not implement experimental thread/settings/update;
			// turn/start carries model, effort, approvalPolicy, and sandboxPolicy on every turn.
			var rpcErr *JSONRPCError
			if !errors.As(err, &rpcErr) || rpcErr.Code != -32601 {
				return nil, fmt.Errorf("codex thread/settings/update: %w", err)
			}
		}
	}

	d.mu.Lock()
	meta, ok = d.threads[sessionID]
	if !ok {
		d.mu.Unlock()
		return nil, fmt.Errorf("codex thread %q closed", sessionID)
	}
	meta.permissionMode = nextPerm
	meta.allowFull = policy.AllowFullAccess
	meta.autoApproveTools = nextAutoApprove
	meta.toolApprovalMode = nextToolMode
	meta.config.PermissionMode = nextPerm
	meta.config.AllowFullAccess = policy.AllowFullAccess
	meta.config.CurrentModel = nextModel
	meta.config.CurrentEffort = nextEffort
	meta.config.AvailableEfforts = effortsForCodexModel(models, nextModel)
	out := meta.config
	d.mu.Unlock()
	d.syncLatestThreadMeta(sessionID)
	return &out, nil
}

func (d *CodexDriver) RespondInteraction(_ context.Context, _ string, resp InteractionResponse) error {
	d.mu.Lock()
	pr, ok := d.pending[resp.InteractionID]
	if ok {
		delete(d.pending, resp.InteractionID)
	}
	d.mu.Unlock()
	if !ok {
		return fmt.Errorf("interaction %q not pending", resp.InteractionID)
	}
	select {
	case pr.ch <- resp:
		return nil
	default:
		return fmt.Errorf("interaction %q already answered", resp.InteractionID)
	}
}

func (d *CodexDriver) CancelTurn(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	var conn *jsonrpcConn
	turnID := ""
	pendingStartCancel := false
	hasThread := false
	var turnStartCancelFn context.CancelFunc
	if meta, ok := d.threads[sessionID]; ok {
		hasThread = true
		conn = d.connForMetaLocked(meta)
		turnID = meta.activeTurnID
		if turnID == "" && meta.turnActive && conn != nil {
			meta.pendingCancel = true
			pendingStartCancel = true
		} else {
			meta.turnStartRPCID = 0
			turnStartCancelFn = meta.turnStartCancel
			meta.turnStartCancel = nil
		}
		meta.activeTurnID = ""
		meta.turnActive = false
		meta.activeTurnSnapshot = nil
		if turnID != "" {
			meta.cancelledTurnID = turnID
		}
	} else {
		conn = d.conn
	}
	for id, pr := range d.pending {
		if pr.threadID == sessionID {
			delete(d.pending, id)
			close(pr.ch)
		}
	}
	cb := d.cb
	d.mu.Unlock()
	if turnStartCancelFn != nil {
		turnStartCancelFn()
	}
	if hasThread {
		d.syncLatestThreadMeta(sessionID)
	}
	if conn == nil || (turnID == "" && !pendingStartCancel) {
		if cb.OnTurnFinished != nil {
			cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: sessionID}, protocol.TurnOutcome{
				State:      "cancelled",
				StopReason: "cancelled",
			})
		}
		return nil
	}
	if pendingStartCancel {
		// turn/start (or review/start) is still in flight; turn/interrupt will be issued
		// as soon as setActiveTurnID or turn/started receives the turn ID.
		return nil
	}
	cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Call(cCtx, "turn/interrupt", map[string]any{
		"threadId": sessionID,
		"turnId":   turnID,
	}, nil)
}

func (d *CodexDriver) CloseSession(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	meta := d.threads[sessionID]
	conn := d.connForMetaLocked(meta)
	var turnStartCancelFn context.CancelFunc
	if meta != nil && meta.turnStartCancel != nil {
		turnStartCancelFn = meta.turnStartCancel
		meta.turnStartCancel = nil
	}
	delete(d.threads, sessionID)
	for id, pr := range d.pending {
		if pr.threadID == sessionID {
			delete(d.pending, id)
			close(pr.ch)
		}
	}
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	if turnStartCancelFn != nil {
		turnStartCancelFn()
	}

	if conn != nil {
		if conn.IsBrokerBacked() {
			if bc := conn.BrokerClient(); bc != nil {
				_ = bc.DeleteSession(conn.BrokerProcID(), sessionID)
			}
		}
		cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_ = conn.Call(cCtx, "thread/unsubscribe", map[string]any{"threadId": sessionID}, nil)
		cancel()

		d.mu.Lock()
		shouldClose := false
		if d.conn == conn && d.connInUse == 0 && d.countThreadsForConnLocked(conn) == 0 {
			d.conn = nil
			d.connInUse = 0
			shouldClose = true
		} else if d.botConn == conn && d.botConnInUse == 0 && d.countThreadsForConnLocked(conn) == 0 {
			d.botConn = nil
			d.botConnInUse = 0
			shouldClose = true
		}
		d.mu.Unlock()
		if shouldClose {
			unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
			_ = conn.Close(ctx)
		}
	}
	return nil
}

func (d *CodexDriver) Shutdown(ctx context.Context) error {
	d.cancel()
	d.mu.Lock()
	var conns []*jsonrpcConn
	if d.conn != nil {
		conns = append(conns, d.conn)
		d.conn = nil
		d.connInUse = 0
	}
	if d.botConn != nil {
		conns = append(conns, d.botConn)
		d.botConn = nil
		d.botConnInUse = 0
	}
	for id, pr := range d.pending {
		delete(d.pending, id)
		close(pr.ch)
	}
	d.threads = make(map[string]*codexThreadMeta)
	d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	var firstErr error
	for _, conn := range conns {
		unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
		if err := conn.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
