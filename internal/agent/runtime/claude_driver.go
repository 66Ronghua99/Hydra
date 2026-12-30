package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	claudeMaxLineBytes          = 16 * 1024 * 1024
	claudeDefaultRequestTimeout = 30 * time.Second
	claudeDefaultCancelGrace    = 3 * time.Second
	claudeMaxHeadlessDenyStreak = 5
	claudeMaxStderrTailBytes    = 4096
)

var (
	_ Driver                   = (*ClaudeDriver)(nil)
	_ BrokerAttachableDriver   = (*ClaudeDriver)(nil)
	_ BotBrokerAwareDriver     = (*ClaudeDriver)(nil)
	_ ActiveTurnSnapshotSyncer = (*ClaudeDriver)(nil)
	_ IdleRecyclableDriver     = (*ClaudeDriver)(nil)
	_ ResidentProcessManager   = (*ClaudeDriver)(nil)
	_ ImageCapabilityReporter  = (*ClaudeDriver)(nil)
)

// ClaudeDriverOptions configures the native official Claude Code bidirectional
// NDJSON stream-json driver (`claude -p --input-format stream-json --output-format stream-json ...`).
type ClaudeDriverOptions struct {
	DefaultBinary  string
	ExtraEnv       []string
	EnvProvider    func() []string
	RequestTimeout time.Duration
	CancelGrace    time.Duration
}

type claudePendingInteraction struct {
	interactionID string
	requestID     string
	toolName      string
	isQuestion    bool
	rawInput      json.RawMessage
	ch            chan InteractionResponse
}

type claudeSession struct {
	sessionID        string
	projectPath      string
	useBotBroker     bool
	hasStartedOnDisk bool // true when resuming an existing session or after first spawn
	permissionMode   string
	allowFull        bool
	autoApproveTools bool
	toolApprovalMode string
	model            string
	effort           string
	agentMode        string
	additionalDirs   []string
	config           protocol.SessionConfigState
	commands         []protocol.SlashCommand
	policy           config.CLIPolicy

	proc                *claudeProcess
	lastUsedAt          time.Time
	turnActive          bool
	turnID              string
	turnSeq             int
	sawStreamText       bool
	inTextBlock         bool
	currentSegmentID    string
	cancelRequested     bool
	circuitBrokenReason string
	denyStreak          int
	pending             map[string]*claudePendingInteraction
	sessionAllowedTools map[string]bool
	activeTurnSnapshot   *ActiveTurnSnapshot
	lastSnapshotLiveRev  uint64
	lastBrokerClient     *broker.Client
	lastBrokerInstanceID uint64
}

// ClaudeDriver implements Hydra's native bidirectional runtime Driver for the
// official `claude` CLI using stream-json NDJSON over stdio (zero third-party bridges).
type ClaudeDriver struct {
	opts       ClaudeDriverOptions
	baseCtx    context.Context
	baseCancel context.CancelFunc

	detachMu sync.RWMutex
	upsertMu sync.Mutex

	mu                    sync.Mutex
	cb                    DriverCallbacks
	sessions              map[string]*claudeSession
	brokerEnsureFn        func(ctx context.Context) (*broker.Client, error)
	brokerBotEnsureFn     func(ctx context.Context) (*broker.Client, error)
	brokerRegisterFn      func(procID string, conn brokerProcConn)
	brokerUnregisterFn    func(procID string, conn brokerProcConn)
	brokerBotRegisterFn   func(procID string, conn brokerProcConn)
	brokerBotUnregisterFn func(procID string, conn brokerProcConn)
	attachedByClient      map[*broker.Client]attachedBrokerState
	detached              bool
	wg                    sync.WaitGroup
}

// NewClaudeDriver constructs a native ClaudeDriver.
func NewClaudeDriver(opts ClaudeDriverOptions) *ClaudeDriver {
	if strings.TrimSpace(opts.DefaultBinary) == "" {
		opts.DefaultBinary = "claude"
	}
	if opts.RequestTimeout <= 0 {
		opts.RequestTimeout = claudeDefaultRequestTimeout
	}
	if opts.CancelGrace <= 0 {
		opts.CancelGrace = claudeDefaultCancelGrace
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	return &ClaudeDriver{
		opts:       opts,
		baseCtx:    baseCtx,
		baseCancel: baseCancel,
		sessions:   make(map[string]*claudeSession),
	}
}

func (d *ClaudeDriver) AgentType() string { return "claude" }

func (d *ClaudeDriver) CachedImageSupport() (bool, bool) { return true, true }

func (d *ClaudeDriver) resolveBinary(policy config.CLIPolicy) string {
	if p := strings.TrimSpace(policy.BinaryPath); p != "" {
		return p
	}
	return d.opts.DefaultBinary
}

func (d *ClaudeDriver) Available(policy config.CLIPolicy) bool {
	return binaryAvailableForAgent("claude", d.resolveBinary(policy))
}

func (d *ClaudeDriver) SetCallbacks(cb DriverCallbacks) {
	d.mu.Lock()
	d.cb = cb
	d.mu.Unlock()
}

func (d *ClaudeDriver) callbacks() DriverCallbacks {
	d.mu.Lock()
	cb := d.cb
	d.mu.Unlock()
	return cb
}

func (d *ClaudeDriver) spawnEnv() []string {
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

func defaultClaudeModels() []protocol.ModelOption {
	efforts := []string{"low", "medium", "high", "max"}
	return []protocol.ModelOption{
		{ID: "claude-sonnet-4-6", Name: "Claude Sonnet 4.6", SupportedEfforts: efforts, DefaultEffort: "medium", IsDefault: true},
		{ID: "claude-opus-4-6", Name: "Claude Opus 4.6", SupportedEfforts: efforts, DefaultEffort: "high"},
		{ID: "claude-haiku-4-5", Name: "Claude Haiku 4.5", SupportedEfforts: []string{"low", "medium", "high"}, DefaultEffort: "medium"},
	}
}

func defaultClaudeModes() []protocol.ModeOption {
	return []protocol.ModeOption{
		{ID: "default", Name: "Default", Description: "Normal coding mode"},
		{ID: "plan", Name: "Plan", Description: "Read-only planning mode"},
	}
}

func defaultClaudeEfforts() []string {
	return []string{"low", "medium", "high", "xhigh", "max"}
}

func (d *ClaudeDriver) ListCatalog(_ context.Context, policy config.CLIPolicy, _ string) (*protocol.CLICatalog, error) {
	defPerm := strings.TrimSpace(policy.DefaultPermission)
	if defPerm == "" {
		defPerm = protocol.PermissionModeDefault
	}
	models := defaultClaudeModels()
	if len(policy.AllowedModels) > 0 {
		allowed := make(map[string]struct{}, len(policy.AllowedModels))
		for _, m := range policy.AllowedModels {
			allowed[strings.TrimSpace(m)] = struct{}{}
		}
		filtered := make([]protocol.ModelOption, 0, len(models))
		for _, m := range models {
			if _, ok := allowed[m.ID]; ok {
				filtered = append(filtered, m)
			}
		}
		if len(filtered) > 0 {
			models = filtered
		}
	}
	return &protocol.CLICatalog{
		AgentType:         "claude",
		NativeSupported:   !policy.DisableNativeRuntime && d.Available(policy),
		AllowFullAccess:   policy.AllowFullAccess,
		DefaultPermission: defPerm,
		DefaultEffort:     "medium",
		Models:            models,
		Efforts:           defaultClaudeEfforts(),
		Modes:             defaultClaudeModes(),
		PromptCapabilities: &protocol.PromptCapabilities{
			Image:           true,
			EmbeddedContext: true,
		},
	}, nil
}

func validateClaudeSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("claude: invalid session id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("claude: invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '/' || r == '\\' || r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return fmt.Errorf("claude: invalid session id %q", id)
		}
	}
	return nil
}

func resolveClaudePermissionFlag(permMode, agentMode string, allowFull bool) (string, error) {
	normPerm := strings.ToLower(strings.TrimSpace(permMode))
	if normPerm == "" {
		normPerm = protocol.PermissionModeDefault
	}
	if normPerm == protocol.PermissionModeFullAccess && !allowFull {
		return "", &protocol.RPCError{
			Code:    protocol.ErrPathForbidden,
			Message: "claude: full-access permission mode is disabled by local machine policy",
		}
	}
	if strings.EqualFold(strings.TrimSpace(agentMode), "plan") {
		return "plan", nil
	}
	switch normPerm {
	case protocol.PermissionModeReadOnly:
		return "plan", nil
	case protocol.PermissionModeDefault:
		return "default", nil
	case protocol.PermissionModeWorkspaceWrite:
		return "acceptEdits", nil
	case protocol.PermissionModeFullAccess:
		return "bypassPermissions", nil
	default:
		return "", &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("claude: unsupported permission mode %q", permMode),
		}
	}
}

func buildClaudeLaunchArgs(sess *claudeSession) ([]string, error) {
	permFlag, err := resolveClaudePermissionFlag(sess.permissionMode, sess.agentMode, sess.allowFull)
	if err != nil {
		return nil, err
	}
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
		"--include-partial-messages",
		"--permission-prompt-tool", "stdio",
		"--permission-mode=" + permFlag,
	}
	if sess.hasStartedOnDisk {
		args = append(args, "--resume="+sess.sessionID)
	} else {
		args = append(args, "--session-id="+sess.sessionID)
	}
	if m := strings.TrimSpace(sess.model); m != "" {
		if err := clidesc.ValidateClaudeModelName(m); err != nil {
			return nil, fmt.Errorf("claude: %w", err)
		}
		args = append(args, "--model="+m)
	}
	if eff := strings.ToLower(strings.TrimSpace(sess.effort)); eff != "" {
		switch eff {
		case "low", "medium", "high", "xhigh", "max":
			args = append(args, "--effort="+eff)
		}
	}
	for _, dir := range sess.additionalDirs {
		trimmed := strings.TrimSpace(dir)
		if trimmed != "" && filepath.IsAbs(trimmed) && !strings.ContainsRune(trimmed, 0) {
			args = append(args, "--add-dir", filepath.Clean(trimmed))
		}
	}
	return args, nil
}

func (d *ClaudeDriver) OpenSession(_ context.Context, req OpenSessionRequest) (*ActiveSessionSnapshot, error) {
	projPath := strings.TrimSpace(req.ProjectPath)
	if projPath == "" || !filepath.IsAbs(projPath) || strings.ContainsRune(projPath, 0) {
		return nil, fmt.Errorf("claude: absolute project_path is required")
	}
	projPath = filepath.Clean(projPath)

	permMode := strings.TrimSpace(req.Policy.DefaultPermission)
	if permMode == "" {
		permMode = protocol.PermissionModeDefault
	}
	if req.Patch.PermissionMode != nil && strings.TrimSpace(*req.Patch.PermissionMode) != "" {
		permMode = strings.TrimSpace(*req.Patch.PermissionMode)
	}
	agentMode := ""
	if req.Patch.AgentMode != nil {
		agentMode = strings.TrimSpace(*req.Patch.AgentMode)
	}
	if _, err := resolveClaudePermissionFlag(permMode, agentMode, req.Policy.AllowFullAccess); err != nil {
		return nil, err
	}

	model := ""
	if req.Patch.Model != nil {
		model = strings.TrimSpace(*req.Patch.Model)
	}
	effort := ""
	if req.Patch.Effort != nil {
		effort = strings.TrimSpace(*req.Patch.Effort)
	}

	sessionID := strings.TrimSpace(req.SessionID)
	if req.CreateNew || sessionID == "" {
		sessionID = uuid.NewString()
	} else if err := validateClaudeSessionID(sessionID); err != nil {
		return nil, err
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	if existing, ok := d.sessions[sessionID]; ok && existing != nil {
		if req.Patch.PermissionMode != nil {
			existing.permissionMode = permMode
		}
		if req.Patch.Model != nil {
			existing.model = model
		}
		if req.Patch.Effort != nil {
			existing.effort = effort
		}
		if req.Patch.AgentMode != nil {
			existing.agentMode = agentMode
		}
		existing.allowFull = req.Policy.AllowFullAccess
		existing.policy = req.Policy
		if req.UseBotBroker || req.Patch.UseBotBroker {
			existing.useBotBroker = true
		}
		existing.autoApproveTools = req.Patch.AutoApproveTools
		existing.toolApprovalMode = req.Patch.EffectiveToolApprovalMode()
		if len(req.Patch.AdditionalDirs) > 0 {
			existing.additionalDirs = append([]string(nil), req.Patch.AdditionalDirs...)
		}
		existing.config = buildClaudeConfigState(existing)
		return &ActiveSessionSnapshot{
			SessionID: existing.sessionID,
			Config:    existing.config,
			Commands:  append([]protocol.SlashCommand(nil), existing.commands...),
			Running:   existing.turnActive,
		}, nil
	}

	sess := &claudeSession{
		sessionID:           sessionID,
		projectPath:         projPath,
		useBotBroker:        req.UseBotBroker || req.Patch.UseBotBroker,
		hasStartedOnDisk:    !req.CreateNew && strings.TrimSpace(req.SessionID) != "",
		permissionMode:      permMode,
		allowFull:           req.Policy.AllowFullAccess,
		autoApproveTools:    req.Patch.AutoApproveTools,
		toolApprovalMode:    req.Patch.EffectiveToolApprovalMode(),
		model:               model,
		effort:              effort,
		agentMode:           agentMode,
		additionalDirs:      append([]string(nil), req.Patch.AdditionalDirs...),
		policy:              req.Policy,
		lastUsedAt:          time.Now(),
		pending:             make(map[string]*claudePendingInteraction),
		sessionAllowedTools: make(map[string]bool),
	}
	sess.config = buildClaudeConfigState(sess)
	d.sessions[sessionID] = sess

	return &ActiveSessionSnapshot{
		SessionID: sess.sessionID,
		Config:    sess.config,
		Commands:  nil,
		Running:   false,
	}, nil
}

func buildClaudeConfigState(sess *claudeSession) protocol.SessionConfigState {
	return protocol.SessionConfigState{
		PermissionMode:      sess.permissionMode,
		AllowFullAccess:     sess.allowFull,
		CurrentModel:        sess.model,
		AvailableModels:     defaultClaudeModels(),
		CurrentEffort:       sess.effort,
		AvailableEfforts:    defaultClaudeEfforts(),
		CurrentAgentMode:    sess.agentMode,
		AvailableAgentModes: defaultClaudeModes(),
		PromptCapabilities: &protocol.PromptCapabilities{
			Image:           true,
			EmbeddedContext: true,
		},
		RuntimeActive: sess.proc != nil,
	}
}

func (d *ClaudeDriver) UpdateConfig(ctx context.Context, sessionID string, patch ConfigPatch, policy config.CLIPolicy) (*protocol.SessionConfigState, error) {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if !ok || sess == nil {
		d.mu.Unlock()
		return nil, fmt.Errorf("claude: session %q not open", sessionID)
	}

	nextPerm := sess.permissionMode
	if patch.PermissionMode != nil && strings.TrimSpace(*patch.PermissionMode) != "" {
		nextPerm = strings.TrimSpace(*patch.PermissionMode)
	}
	nextAgentMode := sess.agentMode
	if patch.AgentMode != nil {
		nextAgentMode = strings.TrimSpace(*patch.AgentMode)
	}
	if _, err := resolveClaudePermissionFlag(nextPerm, nextAgentMode, policy.AllowFullAccess); err != nil {
		d.mu.Unlock()
		return nil, err
	}

	needRespawn := false
	if nextPerm != sess.permissionMode {
		sess.permissionMode = nextPerm
		needRespawn = true
	}
	if nextAgentMode != sess.agentMode {
		sess.agentMode = nextAgentMode
		needRespawn = true
	}
	if patch.Model != nil {
		m := strings.TrimSpace(*patch.Model)
		if m != "" {
			if err := clidesc.ValidateClaudeModelName(m); err != nil {
				d.mu.Unlock()
				return nil, fmt.Errorf("claude: %w", err)
			}
		}
		if m != sess.model {
			sess.model = m
			needRespawn = true
		}
	}
	if patch.Effort != nil {
		e := strings.TrimSpace(*patch.Effort)
		if e != sess.effort {
			sess.effort = e
			needRespawn = true
		}
	}
	sess.allowFull = policy.AllowFullAccess
	sess.policy = policy
	if patch.AutoApproveTools || patch.ToolApprovalMode != "" {
		sess.autoApproveTools = patch.AutoApproveTools
		sess.toolApprovalMode = patch.EffectiveToolApprovalMode()
	}

	var idleProc *claudeProcess
	if needRespawn && sess.proc != nil && !sess.turnActive && len(sess.pending) == 0 {
		idleProc = sess.proc
		sess.proc = nil
	}
	syncBrokerMeta := idleProc == nil && sess.proc != nil && sess.proc.isBrokerBacked()
	sess.config = buildClaudeConfigState(sess)
	cfgCopy := sess.config
	d.mu.Unlock()

	if idleProc != nil {
		d.terminateProc(ctx, idleProc, time.Second)
	} else if syncBrokerMeta {
		d.syncLatestSessionMeta(sessionID)
	}
	return &cfgCopy, nil
}

func (d *ClaudeDriver) SendPrompt(ctx context.Context, sessionID string, input PromptInput, patch *ConfigPatch, policy config.CLIPolicy) error {
	if !input.HasContent() {
		return fmt.Errorf("claude: prompt input is empty")
	}

	d.detachMu.RLock()
	defer d.detachMu.RUnlock()

	d.mu.Lock()
	if d.detached || d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return fmt.Errorf("claude driver is shutting down")
	}
	sess, ok := d.sessions[sessionID]
	if !ok || sess == nil {
		d.mu.Unlock()
		return fmt.Errorf("claude: session %q not open", sessionID)
	}
	if sess.turnActive {
		d.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "claude session already has an active turn"}
	}

	sess.policy = policy
	sess.allowFull = policy.AllowFullAccess
	needRespawn := false
	if patch != nil {
		if patch.PermissionMode != nil && strings.TrimSpace(*patch.PermissionMode) != "" {
			nextPerm := strings.TrimSpace(*patch.PermissionMode)
			if nextPerm != sess.permissionMode {
				sess.permissionMode = nextPerm
				needRespawn = true
			}
		}
		if patch.AgentMode != nil {
			nextMode := strings.TrimSpace(*patch.AgentMode)
			if nextMode != sess.agentMode {
				sess.agentMode = nextMode
				needRespawn = true
			}
		}
		if patch.Model != nil {
			nextModel := strings.TrimSpace(*patch.Model)
			if nextModel != sess.model {
				sess.model = nextModel
				needRespawn = true
			}
		}
		if patch.Effort != nil {
			nextEff := strings.TrimSpace(*patch.Effort)
			if nextEff != sess.effort {
				sess.effort = nextEff
				needRespawn = true
			}
		}
		if patch.AutoApproveTools || patch.ToolApprovalMode != "" {
			sess.autoApproveTools = patch.AutoApproveTools
			sess.toolApprovalMode = patch.EffectiveToolApprovalMode()
		}
		if len(patch.AdditionalDirs) > 0 {
			sess.additionalDirs = append([]string(nil), patch.AdditionalDirs...)
			needRespawn = true
		}
	}

	if _, err := resolveClaudePermissionFlag(sess.permissionMode, sess.agentMode, sess.allowFull); err != nil {
		d.mu.Unlock()
		return err
	}

	var staleProc *claudeProcess
	if needRespawn && sess.proc != nil {
		staleProc = sess.proc
		sess.proc = nil
	}

	proc := sess.proc
	spawnedNew := false
	var spawnArgs []string
	var spawnBin, spawnDir string
	var brokerReq broker.EnsureProcRequest
	useBotBroker := sess.useBotBroker
	if proc == nil {
		var err error
		spawnArgs, err = buildClaudeLaunchArgs(sess)
		if err != nil {
			d.mu.Unlock()
			return err
		}
		spawnBin = d.resolveBinary(sess.policy)
		spawnDir = sess.projectPath
		brokerReq = broker.EnsureProcRequest{
			ProcID:         broker.ProcIDForSession("claude", sess.sessionID),
			AgentType:      "claude",
			EnvOverrides:   d.spawnEnv(),
			SessionID:      sess.sessionID,
			ProjectPath:    sess.projectPath,
			Resume:         sess.hasStartedOnDisk,
			PermissionMode: sess.permissionMode,
			AgentMode:      sess.agentMode,
			Model:          sess.model,
			Effort:         sess.effort,
			AdditionalDirs: append([]string(nil), sess.additionalDirs...),
		}
	}

	// Atomically claim the active turn slot under d.mu BEFORE unlocking so
	// concurrent SendPrompt calls immediately fail with ERR_SESSION_BUSY and
	// never spawn duplicate claude child processes.
	sess.turnActive = true
	sess.turnSeq++
	turnID := fmt.Sprintf("claude-%s-%d", sess.sessionID, sess.turnSeq)
	sess.turnID = turnID
	sess.sawStreamText = false
	sess.inTextBlock = false
	sess.currentSegmentID = fmt.Sprintf("%s-seg-0", turnID)
	sess.cancelRequested = false
	sess.circuitBrokenReason = ""
	sess.denyStreak = 0
	sess.activeTurnSnapshot = nil
	sess.lastSnapshotLiveRev = 0
	sess.lastUsedAt = time.Now()
	d.mu.Unlock()

	if staleProc != nil {
		d.terminateProc(ctx, staleProc, time.Second)
	}

	if proc == nil {
		brokerProc, usedBroker, err := d.spawnBrokerSessionProcess(ctx, sess, useBotBroker, brokerReq)
		if err != nil {
			d.mu.Lock()
			sess.turnActive = false
			d.mu.Unlock()
			return err
		}
		if usedBroker {
			proc = brokerProc
			spawnedNew = true
		} else {
			proc, err = d.spawnSessionProcess(sess, spawnBin, spawnArgs, spawnDir)
			if err != nil {
				d.mu.Lock()
				sess.turnActive = false
				d.mu.Unlock()
				return err
			}
			spawnedNew = true
		}
	}

	d.mu.Lock()
	if d.sessions[sessionID] != sess || d.detached || d.baseCtx.Err() != nil || sess.cancelRequested {
		wasCancelled := sess.cancelRequested
		sess.turnActive = false
		sess.cancelRequested = false
		d.mu.Unlock()
		if spawnedNew && proc != nil {
			d.terminateProc(context.Background(), proc, 500*time.Millisecond)
		}
		if wasCancelled {
			return context.Canceled
		}
		return fmt.Errorf("claude: session %q closed while starting turn", sessionID)
	}
	if proc.brokerConn != nil && proc.brokerConn.isDone() {
		sess.turnActive = false
		sess.cancelRequested = false
		sess.activeTurnSnapshot = nil
		humanUnreg := d.brokerUnregisterFn
		botUnreg := d.brokerBotUnregisterFn
		d.mu.Unlock()
		unregisterBrokerProcConn(proc.brokerConn, humanUnreg, botUnreg)
		exitErr := proc.brokerConn.ExitErr()
		tail := proc.stderrTail()
		switch {
		case exitErr != nil && tail != "":
			return fmt.Errorf("claude process exited during startup: %w: %s", exitErr, tail)
		case exitErr != nil:
			return fmt.Errorf("claude process exited during startup: %w", exitErr)
		case tail != "":
			return fmt.Errorf("claude process exited during startup: %s", tail)
		default:
			return fmt.Errorf("claude process exited during startup")
		}
	}
	sess.proc = proc
	sess.hasStartedOnDisk = true
	sess.config = buildClaudeConfigState(sess)
	cb := d.cb
	d.mu.Unlock()

	if proc.isBrokerBacked() {
		d.syncLatestSessionMeta(sessionID)
	}

	key := SessionKey{AgentType: "claude", SessionID: sessionID}
	if cb.OnTurnStarted != nil {
		cb.OnTurnStarted(key, turnID)
	}

	frame := buildClaudeUserMessageFrame(input)
	if err := proc.writeJSONLine(frame); err != nil {
		d.mu.Lock()
		sess.turnActive = false
		sess.activeTurnSnapshot = nil
		if sess.proc == proc {
			sess.proc = nil
		}
		d.mu.Unlock()
		d.terminateProc(context.Background(), proc, 500*time.Millisecond)
		if cb.OnTurnFinished != nil {
			cb.OnTurnFinished(key, TurnOutcomeFromError(turnID, err))
		}
		return err
	}
	return nil
}

func buildClaudeUserMessageFrame(input PromptInput) map[string]any {
	blocks := make([]any, 0, 1+len(input.Files)+len(input.Images))
	var textParts []string
	for _, f := range input.Files {
		if strings.TrimSpace(f.Content) != "" {
			textParts = append(textParts, fmt.Sprintf("File `%s`:\n```\n%s\n```", f.RelPath, f.Content))
		} else if strings.TrimSpace(f.RelPath) != "" {
			textParts = append(textParts, fmt.Sprintf("Referenced file: `%s`", f.RelPath))
		}
	}
	if trimmed := strings.TrimSpace(input.Text); trimmed != "" {
		textParts = append(textParts, trimmed)
	}
	if len(textParts) > 0 {
		blocks = append(blocks, map[string]any{
			"type": "text",
			"text": strings.Join(textParts, "\n\n"),
		})
	}
	for _, img := range input.Images {
		if strings.TrimSpace(img.DataBase64) == "" {
			continue
		}
		mime := strings.TrimSpace(img.MIMEType)
		if mime == "" {
			mime = "image/png"
		}
		blocks = append(blocks, map[string]any{
			"type": "image",
			"source": map[string]any{
				"type":       "base64",
				"media_type": mime,
				"data":       img.DataBase64,
			},
		})
	}
	return map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": blocks,
		},
	}
}
