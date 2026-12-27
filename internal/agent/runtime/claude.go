package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	claudeMaxLineBytes           = 16 * 1024 * 1024
	claudeDefaultRequestTimeout  = 30 * time.Second
	claudeDefaultCancelGrace     = 3 * time.Second
	claudeMaxHeadlessDenyStreak  = 5
	claudeMaxStderrTailBytes     = 4096
)

var (
	_ Driver                  = (*ClaudeDriver)(nil)
	_ IdleRecyclableDriver    = (*ClaudeDriver)(nil)
	_ ResidentProcessManager  = (*ClaudeDriver)(nil)
	_ ImageCapabilityReporter = (*ClaudeDriver)(nil)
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

type claudeProcess struct {
	cmd       *exec.Cmd
	pg        *procutil.ProcessGroup
	stdin     io.WriteCloser
	writeMu   sync.Mutex
	cancel    context.CancelFunc
	done      chan struct{}
	stderrMu  sync.Mutex
	stderrBuf bytes.Buffer
}

func (p *claudeProcess) writeJSONLine(v any) error {
	if p == nil {
		return fmt.Errorf("claude process is not running")
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if p.stdin == nil {
		return fmt.Errorf("claude stdin closed")
	}
	_, err = p.stdin.Write(b)
	return err
}

func (p *claudeProcess) appendStderr(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	p.stderrMu.Lock()
	if p.stderrBuf.Len()+len(chunk) > claudeMaxStderrTailBytes {
		combined := append(p.stderrBuf.Bytes(), chunk...)
		if len(combined) > claudeMaxStderrTailBytes {
			combined = combined[len(combined)-claudeMaxStderrTailBytes:]
		}
		p.stderrBuf.Reset()
		_, _ = p.stderrBuf.Write(combined)
	} else {
		_, _ = p.stderrBuf.Write(chunk)
	}
	p.stderrMu.Unlock()
}

func (p *claudeProcess) stderrTail() string {
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	return strings.TrimSpace(p.stderrBuf.String())
}

type claudeSession struct {
	sessionID           string
	projectPath         string
	hasStartedOnDisk    bool // true when resuming an existing session or after first spawn
	permissionMode      string
	allowFull           bool
	autoApproveTools    bool
	toolApprovalMode    string
	model               string
	effort              string
	agentMode           string
	additionalDirs      []string
	config              protocol.SessionConfigState
	commands            []protocol.SlashCommand
	policy              config.CLIPolicy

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
}

// ClaudeDriver implements Hydra's native bidirectional runtime Driver for the
// official `claude` CLI using stream-json NDJSON over stdio (zero third-party bridges).
type ClaudeDriver struct {
	opts       ClaudeDriverOptions
	baseCtx    context.Context
	baseCancel context.CancelFunc

	mu       sync.Mutex
	cb       DriverCallbacks
	sessions map[string]*claudeSession
	wg       sync.WaitGroup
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

func (d *ClaudeDriver) UpdateConfig(_ context.Context, sessionID string, patch ConfigPatch, policy config.CLIPolicy) (*protocol.SessionConfigState, error) {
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
	sess.config = buildClaudeConfigState(sess)
	cfgCopy := sess.config
	d.mu.Unlock()

	if idleProc != nil {
		stopClaudeProcessGracefully(idleProc, time.Second)
	}
	return &cfgCopy, nil
}

func (d *ClaudeDriver) SendPrompt(ctx context.Context, sessionID string, input PromptInput, patch *ConfigPatch, policy config.CLIPolicy) error {
	if !input.HasContent() {
		return fmt.Errorf("claude: prompt input is empty")
	}

	d.mu.Lock()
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
	if d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return fmt.Errorf("claude driver is shutting down")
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
	if proc == nil {
		var err error
		spawnArgs, err = buildClaudeLaunchArgs(sess)
		if err != nil {
			d.mu.Unlock()
			return err
		}
		spawnBin = d.resolveBinary(sess.policy)
		spawnDir = sess.projectPath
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
	sess.lastUsedAt = time.Now()
	d.mu.Unlock()

	if staleProc != nil {
		stopClaudeProcessGracefully(staleProc, time.Second)
	}

	if proc == nil {
		var err error
		proc, err = d.spawnSessionProcess(sess, spawnBin, spawnArgs, spawnDir)
		if err != nil {
			d.mu.Lock()
			sess.turnActive = false
			d.mu.Unlock()
			return err
		}
		spawnedNew = true
	}

	d.mu.Lock()
	if d.sessions[sessionID] != sess || d.baseCtx.Err() != nil || sess.cancelRequested {
		wasCancelled := sess.cancelRequested
		sess.turnActive = false
		sess.cancelRequested = false
		d.mu.Unlock()
		if spawnedNew && proc != nil {
			stopClaudeProcessGracefully(proc, 500*time.Millisecond)
		}
		if wasCancelled {
			return context.Canceled
		}
		return fmt.Errorf("claude: session %q closed while starting turn", sessionID)
	}
	sess.proc = proc
	sess.hasStartedOnDisk = true
	sess.config = buildClaudeConfigState(sess)
	cb := d.cb
	d.mu.Unlock()

	key := SessionKey{AgentType: "claude", SessionID: sessionID}
	if cb.OnTurnStarted != nil {
		cb.OnTurnStarted(key, turnID)
	}

	frame := buildClaudeUserMessageFrame(input)
	if err := proc.writeJSONLine(frame); err != nil {
		d.mu.Lock()
		sess.turnActive = false
		if sess.proc == proc {
			sess.proc = nil
		}
		d.mu.Unlock()
		stopClaudeProcessGracefully(proc, 500*time.Millisecond)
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

func (d *ClaudeDriver) spawnSessionProcess(sess *claudeSession, bin string, args []string, dir string) (*claudeProcess, error) {
	procCtx, cancel := context.WithCancel(d.baseCtx)
	cmd, err := procutil.PrepareCommandContext(procCtx, bin, args, procutil.LaunchOptions{
		AgentType:        "claude",
		AllowCmdFallback: false,
	})
	if err != nil {
		cancel()
		return nil, err
	}
	cmd.Dir = dir
	cmd.Env = buildClaudeChildEnv(os.Environ(), d.spawnEnv())
	procutil.ConfigureProcessGroup(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("claude stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("claude stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("claude stderr pipe: %w", err)
	}

	pg, err := procutil.StartProcessGroup(cmd)
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("start claude: %w", err)
	}

	proc := &claudeProcess{
		cmd:    cmd,
		pg:     pg,
		stdin:  stdin,
		cancel: cancel,
		done:   make(chan struct{}),
	}

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		var stderrWG sync.WaitGroup
		stderrWG.Add(1)
		go func() {
			defer stderrWG.Done()
			buf := make([]byte, 2048)
			for {
				n, rErr := stderr.Read(buf)
				if n > 0 {
					proc.appendStderr(buf[:n])
				}
				if rErr != nil {
					return
				}
			}
		}()

		d.readStdoutLoop(sess, proc, stdout)
		stderrWG.Wait()
		waitErr := cmd.Wait()
		_ = pg.Close()
		close(proc.done)
		d.onProcessStopped(sess, proc, waitErr)
	}()

	return proc, nil
}

func (d *ClaudeDriver) readStdoutLoop(sess *claudeSession, proc *claudeProcess, stdout io.Reader) {
	reader := bufio.NewReaderSize(stdout, 64*1024)
	for {
		line, err := readLineCapped(reader, claudeMaxLineBytes)
		if len(line) > 0 {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 {
				d.handleInboundLine(sess, proc, trimmed)
			}
		}
		if err != nil {
			return
		}
	}
}

func readLineCapped(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	oversized := false
	for {
		chunk, err := r.ReadSlice('\n')
		if !oversized {
			if len(buf)+len(chunk) > maxBytes {
				oversized = true
				buf = nil
			} else if len(chunk) > 0 {
				buf = append(buf, chunk...)
			}
		}
		if err == nil {
			if oversized {
				return nil, nil
			}
			return buf, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if oversized {
			return nil, err
		}
		return buf, err
	}
}

func (d *ClaudeDriver) handleInboundLine(sess *claudeSession, proc *claudeProcess, raw []byte) {
	var envelope struct {
		Type          string          `json:"type"`
		Subtype       string          `json:"subtype"`
		SessionID     string          `json:"session_id"`
		Model         string          `json:"model"`
		SlashCommands []string        `json:"slash_commands"`
		Event         json.RawMessage `json:"event"`
		Message       json.RawMessage `json:"message"`
		Result        string          `json:"result"`
		IsError       bool            `json:"is_error"`
		StopReason    string          `json:"stop_reason"`
		Errors        []string        `json:"errors"`
		Usage         json.RawMessage `json:"usage"`
		RequestID     string          `json:"request_id"`
		Request       json.RawMessage `json:"request"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return
	}

	key := SessionKey{AgentType: "claude", SessionID: sess.sessionID}
	cb := d.callbacks()

	switch strings.ToLower(strings.TrimSpace(envelope.Type)) {
	case "system":
		if strings.EqualFold(envelope.Subtype, "init") {
			d.mu.Lock()
			if m := strings.TrimSpace(envelope.Model); m != "" {
				sess.model = m
			}
			if len(envelope.SlashCommands) > 0 {
				cmds := make([]protocol.SlashCommand, 0, len(envelope.SlashCommands))
				for _, name := range envelope.SlashCommands {
					n := strings.TrimPrefix(strings.TrimSpace(name), "/")
					if n != "" {
						cmds = append(cmds, protocol.SlashCommand{Name: n, Kind: "command"})
					}
				}
				sess.commands = cmds
			}
			sess.config = buildClaudeConfigState(sess)
			cfgCopy := sess.config
			cmdsCopy := append([]protocol.SlashCommand(nil), sess.commands...)
			d.mu.Unlock()
			if cb.OnConfigChanged != nil {
				cb.OnConfigChanged(key, cfgCopy)
			}
			if len(cmdsCopy) > 0 && cb.OnCommandsChanged != nil {
				cb.OnCommandsChanged(key, cmdsCopy)
			}
		}

	case "stream_event":
		d.handleStreamEvent(sess, key, cb, envelope.Event)

	case "assistant":
		d.handleAssistantEvent(sess, key, cb, envelope.Message)

	case "result":
		d.emitUsageTelemetry(key, cb, envelope.Usage)
		d.mu.Lock()
		turnID := sess.turnID
		sawText := sess.sawStreamText
		segID := sess.currentSegmentID
		wasCancelled := sess.cancelRequested
		circuitReason := sess.circuitBrokenReason
		sess.turnActive = false
		sess.lastUsedAt = time.Now()
		sess.cancelRequested = false
		d.mu.Unlock()

		if !sawText && !envelope.IsError && strings.TrimSpace(envelope.Result) != "" && cb.OnContentDelta != nil {
			cb.OnContentDelta(key, turnID, segID, envelope.Result)
		}

		outcome := protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "completed",
			StopReason: strings.TrimSpace(envelope.StopReason),
			OccurredAt: time.Now().Unix(),
		}
		switch {
		case circuitReason != "":
			outcome.State = "error"
			outcome.Error = circuitReason
		case wasCancelled:
			outcome.State = "cancelled"
			outcome.StopReason = "cancelled"
		case envelope.IsError || strings.HasPrefix(strings.ToLower(envelope.Subtype), "error"):
			outcome.State = "error"
			errText := strings.TrimSpace(envelope.Result)
			if errText == "" && len(envelope.Errors) > 0 {
				errText = strings.Join(envelope.Errors, "; ")
			}
			if errText == "" {
				errText = "claude turn failed"
			}
			outcome.Error = errText
		}
		if cb.OnActivity != nil {
			cb.OnActivity(key, protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: time.Now().Unix()})
		}
		if cb.OnTurnFinished != nil {
			cb.OnTurnFinished(key, outcome)
		}

	case "control_request":
		d.handleControlRequest(sess, proc, key, cb, envelope.RequestID, envelope.Request)
	}
}

func (d *ClaudeDriver) handleStreamEvent(sess *claudeSession, key SessionKey, cb DriverCallbacks, raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	var ev struct {
		Type         string `json:"type"`
		ContentBlock struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"content_block"`
		Delta struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Thinking string `json:"thinking"`
		} `json:"delta"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil {
		return
	}

	now := time.Now().Unix()
	switch ev.Type {
	case "content_block_start":
		switch ev.ContentBlock.Type {
		case "thinking":
			if cb.OnActivity != nil {
				cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking...", UpdatedAt: now})
			}
		case "tool_use":
			label := "Using tool"
			if n := strings.TrimSpace(ev.ContentBlock.Name); n != "" {
				label = "Using " + n
			}
			if cb.OnActivity != nil {
				cb.OnActivity(key, protocol.LiveActivity{Phase: "tool", Label: label, UpdatedAt: now})
			}
		case "text":
			d.mu.Lock()
			sess.inTextBlock = true
			d.mu.Unlock()
		}

	case "content_block_delta":
		switch ev.Delta.Type {
		case "text_delta":
			if ev.Delta.Text != "" {
				d.mu.Lock()
				sess.sawStreamText = true
				turnID := sess.turnID
				segID := sess.currentSegmentID
				d.mu.Unlock()
				if cb.OnContentDelta != nil {
					cb.OnContentDelta(key, turnID, segID, ev.Delta.Text)
				}
				if cb.OnActivity != nil {
					cb.OnActivity(key, protocol.LiveActivity{Phase: "streaming", Label: "Responding...", UpdatedAt: now})
				}
			}
		case "thinking_delta":
			// Strictly keep thinking out of assistant Markdown; surface only as LiveActivity.
			if cb.OnActivity != nil {
				cb.OnActivity(key, protocol.LiveActivity{Phase: "thinking", Label: "Thinking...", UpdatedAt: now})
			}
		}

	case "content_block_stop":
		d.mu.Lock()
		wasText := sess.inTextBlock
		sess.inTextBlock = false
		turnID := sess.turnID
		segID := sess.currentSegmentID
		d.mu.Unlock()
		if wasText && cb.OnSegmentBoundary != nil {
			cb.OnSegmentBoundary(key, turnID, segID, "block_stop")
		}
	}
}

func (d *ClaudeDriver) handleAssistantEvent(sess *claudeSession, key SessionKey, cb DriverCallbacks, raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	var msg struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage json.RawMessage `json:"usage"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}
	d.emitUsageTelemetry(key, cb, msg.Usage)

	d.mu.Lock()
	sawText := sess.sawStreamText
	turnID := sess.turnID
	segID := sess.currentSegmentID
	d.mu.Unlock()

	if !sawText {
		var parts []string
		for _, b := range msg.Content {
			if strings.EqualFold(strings.TrimSpace(b.Type), "text") && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, b.Text)
			}
		}
		if len(parts) > 0 {
			d.mu.Lock()
			sess.sawStreamText = true
			d.mu.Unlock()
			if cb.OnContentDelta != nil {
				cb.OnContentDelta(key, turnID, segID, strings.Join(parts, "\n\n"))
			}
		}
	}
}

func (d *ClaudeDriver) emitUsageTelemetry(key SessionKey, cb DriverCallbacks, rawUsage json.RawMessage) {
	if len(rawUsage) == 0 || cb.OnContextTelemetry == nil {
		return
	}
	var u struct {
		InputTokens              json.RawMessage `json:"input_tokens"`
		CacheReadInputTokens     json.RawMessage `json:"cache_read_input_tokens"`
		CacheCreationInputTokens json.RawMessage `json:"cache_creation_input_tokens"`
	}
	if err := json.Unmarshal(rawUsage, &u); err != nil {
		return
	}
	totalInput := SanitizeContextTelemetryJSONNumber(u.InputTokens) +
		SanitizeContextTelemetryJSONNumber(u.CacheReadInputTokens) +
		SanitizeContextTelemetryJSONNumber(u.CacheCreationInputTokens)
	if totalInput > 0 {
		cb.OnContextTelemetry(key, ContextTelemetry{
			InputTokens: SanitizeContextTelemetryInt(totalInput),
		})
	}
}

func isClaudeReadOnlySafeTool(toolName string) bool {
	switch strings.ToLower(strings.TrimSpace(toolName)) {
	case "read", "glob", "grep", "ls", "webfetch", "websearch":
		return true
	default:
		return false
	}
}

func isClaudeQuestionTool(toolName string, input json.RawMessage) bool {
	if strings.EqualFold(strings.TrimSpace(toolName), "AskUserQuestion") {
		return true
	}
	return clidesc.IsInteractiveQuestion("claude", toolName, toolName, input)
}

func (d *ClaudeDriver) handleControlRequest(sess *claudeSession, proc *claudeProcess, key SessionKey, cb DriverCallbacks, reqID string, rawReq json.RawMessage) {
	var req struct {
		Subtype  string          `json:"subtype"`
		ToolName string          `json:"tool_name"`
		Input    json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(rawReq, &req); err != nil {
		return
	}
	if !strings.EqualFold(strings.TrimSpace(req.Subtype), "can_use_tool") {
		return
	}
	toolName := strings.TrimSpace(req.ToolName)
	if toolName == "" {
		toolName = "Tool"
	}
	isQuestion := isClaudeQuestionTool(toolName, req.Input)

	d.mu.Lock()
	approvalMode := sess.toolApprovalMode
	permMode := sess.permissionMode
	alreadyAllowed := !isQuestion && sess.sessionAllowedTools[toolName]
	d.mu.Unlock()

	// 1. Headless deny mode (e.g. autonomous AI drafts) -> immediate deny + 5-deny circuit breaker.
	if approvalMode == ToolApprovalDeny {
		_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Tool approval denied in non-interactive headless session")
		d.mu.Lock()
		sess.denyStreak++
		streak := sess.denyStreak
		if streak >= claudeMaxHeadlessDenyStreak {
			sess.circuitBrokenReason = fmt.Sprintf("headless tool approval deny circuit breaker triggered after %d consecutive denials", streak)
		}
		d.mu.Unlock()
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(key, PermissionDecision{
				ToolTitle: toolName,
				ToolKind:  "tool",
				Verdict:   "cancelled",
				Reason:    "headless_deny",
			})
		}
		if streak >= claudeMaxHeadlessDenyStreak {
			go d.abortProcessHard(sess, proc)
		}
		return
	}

	// 2. Read-only mode denies non-read-only tools fail-closed.
	if permMode == protocol.PermissionModeReadOnly && !isQuestion && !isClaudeReadOnlySafeTool(toolName) {
		_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Tool blocked by read-only permission mode")
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(key, PermissionDecision{
				ToolTitle: toolName,
				ToolKind:  "tool",
				Verdict:   "cancelled",
				Reason:    "read_only_mode",
			})
		}
		return
	}

	// 3. Auto-approve (only non-question tools) or previously session-allowed tool.
	if (approvalMode == ToolApprovalAll && !isQuestion) || alreadyAllowed {
		_ = writeClaudeControlResponse(proc, reqID, "allow", req.Input, "")
		if cb.OnAutoApproved != nil {
			cb.OnAutoApproved(key, toolName, "allow_session")
		}
		if cb.OnPermissionDecision != nil {
			cb.OnPermissionDecision(key, PermissionDecision{
				ToolTitle: toolName,
				ToolKind:  "tool",
				Verdict:   "auto_approved",
				OptionID:  "allow_session",
			})
		}
		return
	}

	// 4. Escalate to interactive PendingInteraction (Owner Approval / AskUserQuestion).
	rawIDBytes, _ := json.Marshal(reqID)
	interactionID := DeterministicInteractionID("claude", sess.sessionID, rawIDBytes)
	item := buildClaudePendingInteraction(interactionID, sess.sessionID, toolName, isQuestion, req.Input)

	pend := &claudePendingInteraction{
		interactionID: interactionID,
		requestID:     reqID,
		toolName:      toolName,
		isQuestion:    isQuestion,
		rawInput:      append(json.RawMessage(nil), req.Input...),
		ch:            make(chan InteractionResponse, 1),
	}
	d.mu.Lock()
	sess.pending[interactionID] = pend
	d.mu.Unlock()

	if cb.OnPermissionDecision != nil {
		cb.OnPermissionDecision(key, PermissionDecision{
			ToolTitle: toolName,
			ToolKind:  item.Kind,
			Verdict:   "escalated",
		})
	}
	if cb.OnInteractionRequested != nil {
		cb.OnInteractionRequested(key, item)
	}
	if cb.OnActivity != nil {
		cb.OnActivity(key, protocol.LiveActivity{Phase: "waiting_input", Label: "Waiting for approval", UpdatedAt: time.Now().Unix()})
	}

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		select {
		case resp, ok := <-pend.ch:
			if !ok {
				_ = writeClaudeControlResponse(proc, reqID, "deny", nil, "Session closed")
				return
			}
			d.applyInteractionResponse(sess, proc, pend, resp)
		case <-proc.done:
		case <-d.baseCtx.Done():
		}
		d.mu.Lock()
		delete(sess.pending, interactionID)
		d.mu.Unlock()
		if cb.OnInteractionResolved != nil {
			cb.OnInteractionResolved(key, interactionID)
		}
	}()
}

func buildClaudePendingInteraction(interactionID, sessionID, toolName string, isQuestion bool, rawInput json.RawMessage) protocol.PendingInteraction {
	item := protocol.PendingInteraction{
		InteractionID: interactionID,
		AgentType:     "claude",
		SessionID:     sessionID,
		Kind:          "approval",
		Title:         toolName,
		CreatedAt:     time.Now().Unix(),
	}
	if isQuestion {
		item.Kind = "question"
		item.Title = "Question from Claude Code"
		var parsed struct {
			Questions []struct {
				Question    string `json:"question"`
				Header      string `json:"header"`
				MultiSelect bool   `json:"multiSelect"`
				Options     []struct {
					Label       string `json:"label"`
					Description string `json:"description"`
				} `json:"options"`
			} `json:"questions"`
		}
		if json.Unmarshal(rawInput, &parsed) == nil && len(parsed.Questions) > 0 {
			for i, q := range parsed.Questions {
				opts := make([]protocol.InteractionOption, 0, len(q.Options))
				for j, o := range q.Options {
					opts = append(opts, protocol.InteractionOption{
						ID:          fmt.Sprintf("opt-%d-%d", i, j),
						Label:       o.Label,
						Description: o.Description,
					})
				}
				item.Questions = append(item.Questions, protocol.InteractionQuestion{
					ID:              fmt.Sprintf("q-%d", i),
					Header:          q.Header,
					Prompt:          q.Question,
					MultiSelect:     q.MultiSelect,
					AllowCustomText: true,
					Options:         opts,
				})
			}
		}
		return item
	}

	item.Summary = summarizeClaudeToolInput(toolName, rawInput)
	item.Detail = strings.TrimSpace(string(rawInput))
	item.Options = []protocol.InteractionOption{
		{ID: "allow_once", Label: "Allow once", Style: "primary", Scope: clidesc.OptionScopeOnce},
		{ID: "allow_session", Label: "Allow for session", Style: "secondary", Scope: clidesc.OptionScopeSession},
		{ID: "reject", Label: "Reject", Style: "danger", Scope: clidesc.OptionScopeReject},
	}
	return item
}

func summarizeClaudeToolInput(toolName string, raw json.RawMessage) string {
	var m map[string]any
	if json.Unmarshal(raw, &m) == nil && m != nil {
		for _, field := range []string{"command", "file_path", "path", "pattern", "url", "description"} {
			if s, ok := m[field].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return toolName
}

func (d *ClaudeDriver) applyInteractionResponse(sess *claudeSession, proc *claudeProcess, pend *claudePendingInteraction, resp InteractionResponse) {
	if pend.isQuestion {
		if strings.EqualFold(strings.TrimSpace(resp.Decision), "reject") || strings.EqualFold(strings.TrimSpace(resp.Decision), "cancel") {
			_ = writeClaudeControlResponse(proc, pend.requestID, "deny", nil, "User cancelled question")
			return
		}
		merged := make(map[string]any)
		_ = json.Unmarshal(pend.rawInput, &merged)
		answers := make(map[string]string)
		for k, vals := range resp.Answers {
			if len(vals) > 0 {
				answers[k] = strings.Join(vals, ", ")
			}
		}
		for k, txt := range resp.CustomTexts {
			if strings.TrimSpace(txt) != "" {
				answers[k] = strings.TrimSpace(txt)
			}
		}
		merged["answers"] = answers
		updatedRaw, _ := json.Marshal(merged)
		_ = writeClaudeControlResponse(proc, pend.requestID, "allow", updatedRaw, "")
		return
	}

	switch strings.ToLower(strings.TrimSpace(resp.Decision)) {
	case "allow_once", "allow", "approve", "accept":
		_ = writeClaudeControlResponse(proc, pend.requestID, "allow", pend.rawInput, "")
	case "allow_session", "allow_always", "session":
		d.mu.Lock()
		sess.sessionAllowedTools[pend.toolName] = true
		d.mu.Unlock()
		_ = writeClaudeControlResponse(proc, pend.requestID, "allow", pend.rawInput, "")
	default:
		_ = writeClaudeControlResponse(proc, pend.requestID, "deny", nil, "User rejected tool execution")
	}
}

func writeClaudeControlResponse(proc *claudeProcess, requestID, behavior string, updatedInput json.RawMessage, message string) error {
	inner := map[string]any{
		"behavior": behavior,
	}
	if behavior == "allow" {
		if len(bytes.TrimSpace(updatedInput)) > 0 {
			var parsed any
			if json.Unmarshal(updatedInput, &parsed) == nil {
				inner["updatedInput"] = parsed
			} else {
				inner["updatedInput"] = map[string]any{}
			}
		} else {
			inner["updatedInput"] = map[string]any{}
		}
	} else if strings.TrimSpace(message) != "" {
		inner["message"] = message
	}
	return proc.writeJSONLine(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype":    "success",
			"request_id": requestID,
			"response":   inner,
		},
	})
}

func (d *ClaudeDriver) RespondInteraction(_ context.Context, sessionID string, resp InteractionResponse) error {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if !ok || sess == nil {
		d.mu.Unlock()
		return fmt.Errorf("claude: session %q not open", sessionID)
	}
	pend, exists := sess.pending[resp.InteractionID]
	d.mu.Unlock()
	if !exists || pend == nil {
		return fmt.Errorf("claude: interaction %q not found", resp.InteractionID)
	}
	select {
	case pend.ch <- resp:
		return nil
	default:
		return fmt.Errorf("claude: interaction %q already resolved", resp.InteractionID)
	}
}

func (d *ClaudeDriver) CancelTurn(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if !ok || sess == nil {
		d.mu.Unlock()
		return nil
	}
	sess.cancelRequested = true
	proc := sess.proc
	// Unblock any pending interactions immediately as rejected.
	for id, pend := range sess.pending {
		select {
		case pend.ch <- InteractionResponse{InteractionID: id, Decision: "reject"}:
		default:
		}
	}
	d.mu.Unlock()

	if proc == nil {
		return nil
	}

	// Step 1: send official stream-json interrupt control_request.
	_ = proc.writeJSONLine(map[string]any{
		"type":       "control_request",
		"request_id": "int-" + uuid.NewString()[:8],
		"request": map[string]any{
			"subtype": "interrupt",
		},
	})

	// Wait up to CancelGrace for turn to settle gracefully before signaling process group.
	grace := d.opts.CancelGrace
	if grace <= 0 {
		grace = claudeDefaultCancelGrace
	}
	deadline := time.Now().Add(grace)
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
waitLoop:
	for time.Now().Before(deadline) {
		d.mu.Lock()
		active := sess.turnActive
		d.mu.Unlock()
		if !active {
			return nil
		}
		select {
		case <-proc.done:
			return nil
		case <-ctx.Done():
			break waitLoop
		case <-ticker.C:
		}
	}

	// Step 2: graceful SIGINT -> SIGTERM fallback so session stays resumable via --resume.
	stopClaudeProcessGracefully(proc, time.Second)
	return nil
}

func (d *ClaudeDriver) abortProcessHard(sess *claudeSession, proc *claudeProcess) {
	if proc == nil {
		return
	}
	stopClaudeProcessGracefully(proc, 500*time.Millisecond)
}

func stopClaudeProcessGracefully(proc *claudeProcess, grace time.Duration) {
	if proc == nil {
		return
	}
	proc.writeMu.Lock()
	if proc.stdin != nil {
		_ = proc.stdin.Close()
		proc.stdin = nil
	}
	proc.writeMu.Unlock()

	select {
	case <-proc.done:
		return
	default:
	}
	_ = proc.pg.Interrupt()
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-proc.done:
		return
	case <-timer.C:
	}
	_ = proc.pg.Terminate()
	killTimer := time.NewTimer(500 * time.Millisecond)
	defer killTimer.Stop()
	select {
	case <-proc.done:
		return
	case <-killTimer.C:
	}
	_ = proc.pg.Kill()
	proc.cancel()
	<-proc.done
}

func (d *ClaudeDriver) onProcessStopped(sess *claudeSession, proc *claudeProcess, waitErr error) {
	d.mu.Lock()
	wasCurrent := sess.proc == proc
	if wasCurrent {
		sess.proc = nil
	}
	wasTurnActive := sess.turnActive
	turnID := sess.turnID
	wasCancelled := sess.cancelRequested
	circuitReason := sess.circuitBrokenReason
	if wasCurrent {
		sess.turnActive = false
		sess.cancelRequested = false
	}
	cb := d.cb
	d.mu.Unlock()

	key := SessionKey{AgentType: "claude", SessionID: sess.sessionID}
	if wasCurrent && wasTurnActive && cb.OnTurnFinished != nil {
		outcome := protocol.TurnOutcome{
			TurnID:     turnID,
			OccurredAt: time.Now().Unix(),
		}
		switch {
		case circuitReason != "":
			outcome.State = "error"
			outcome.Error = circuitReason
		case wasCancelled:
			outcome.State = "cancelled"
			outcome.StopReason = "cancelled"
		case waitErr != nil:
			msg := waitErr.Error()
			if tail := proc.stderrTail(); tail != "" {
				msg = msg + ": " + tail
			}
			outcome.State = "error"
			outcome.Error = msg
		default:
			outcome.State = "completed"
		}
		cb.OnTurnFinished(key, outcome)
	}
	if wasCurrent && cb.OnProcessExited != nil {
		cb.OnProcessExited("claude", []string{sess.sessionID}, waitErr)
	}
}

func (d *ClaudeDriver) CloseSession(_ context.Context, sessionID string) error {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if ok {
		delete(d.sessions, sessionID)
	}
	var proc *claudeProcess
	if sess != nil {
		proc = sess.proc
		sess.proc = nil
		for id, pend := range sess.pending {
			select {
			case pend.ch <- InteractionResponse{InteractionID: id, Decision: "reject"}:
			default:
			}
		}
		sess.pending = nil
	}
	d.mu.Unlock()
	if proc != nil {
		stopClaudeProcessGracefully(proc, time.Second)
	}
	return nil
}

// RecycleIdle closes all idle claude processes so updated Provider Profile env vars
// take effect immediately on the next prompt, without ever interrupting active turns.
func (d *ClaudeDriver) RecycleIdle(_ context.Context) (bool, int) {
	d.mu.Lock()
	var idleProcs []*claudeProcess
	activeTurns := 0
	for _, sess := range d.sessions {
		if sess == nil {
			continue
		}
		if sess.turnActive || len(sess.pending) > 0 {
			activeTurns++
			continue
		}
		if sess.proc != nil {
			idleProcs = append(idleProcs, sess.proc)
			sess.proc = nil
		}
	}
	d.mu.Unlock()

	for _, proc := range idleProcs {
		stopClaudeProcessGracefully(proc, time.Second)
	}
	return len(idleProcs) > 0 || activeTurns == 0, activeTurns
}

func (d *ClaudeDriver) EvictIdleProcess(_ context.Context, idleTTL time.Duration) {
	if idleTTL <= 0 {
		return
	}
	cutoff := time.Now().Add(-idleTTL)
	d.mu.Lock()
	var evict []*claudeProcess
	for _, sess := range d.sessions {
		if sess == nil || sess.proc == nil || sess.turnActive || len(sess.pending) > 0 {
			continue
		}
		if sess.lastUsedAt.Before(cutoff) {
			evict = append(evict, sess.proc)
			sess.proc = nil
		}
	}
	d.mu.Unlock()
	for _, proc := range evict {
		stopClaudeProcessGracefully(proc, time.Second)
	}
}

func (d *ClaudeDriver) ResidentProcesses() []ResidentProcessInfo {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]ResidentProcessInfo, 0, len(d.sessions))
	for id, sess := range d.sessions {
		if sess == nil || sess.proc == nil {
			continue
		}
		busy := sess.turnActive || len(sess.pending) > 0
		inUse := 0
		if busy {
			inUse = 1
		}
		out = append(out, ResidentProcessInfo{
			ProcKey:    "claude:" + id,
			AgentType:  "claude",
			LastUsedAt: sess.lastUsedAt,
			InUse:      inUse,
			Busy:       busy,
			SessionIDs: []string{id},
		})
	}
	return out
}

func (d *ClaudeDriver) EvictIdleProcessByKey(_ context.Context, procKey string, expectedSessionIDs []string) (bool, []string) {
	id := strings.TrimPrefix(procKey, "claude:")
	if id == procKey || id == "" {
		return false, nil
	}
	expected := make(map[string]struct{}, len(expectedSessionIDs))
	for _, sid := range expectedSessionIDs {
		expected[sid] = struct{}{}
	}
	if _, ok := expected[id]; len(expected) > 0 && !ok {
		return false, nil
	}

	d.mu.Lock()
	sess, ok := d.sessions[id]
	if !ok || sess == nil || sess.proc == nil || sess.turnActive || len(sess.pending) > 0 {
		d.mu.Unlock()
		return false, nil
	}
	proc := sess.proc
	sess.proc = nil
	d.mu.Unlock()

	stopClaudeProcessGracefully(proc, time.Second)
	return true, []string{id}
}

func (d *ClaudeDriver) Shutdown(_ context.Context) error {
	d.mu.Lock()
	procs := make([]*claudeProcess, 0, len(d.sessions))
	for _, sess := range d.sessions {
		if sess == nil {
			continue
		}
		if sess.proc != nil {
			procs = append(procs, sess.proc)
			sess.proc = nil
		}
		for id, pend := range sess.pending {
			select {
			case pend.ch <- InteractionResponse{InteractionID: id, Decision: "reject"}:
			default:
			}
		}
		sess.pending = nil
	}
	d.sessions = make(map[string]*claudeSession)
	d.mu.Unlock()

	for _, proc := range procs {
		stopClaudeProcessGracefully(proc, time.Second)
	}
	d.baseCancel()
	d.wg.Wait()
	return nil
}

var claudeProfileEnvKeys = map[string]struct{}{
	"ANTHROPIC_BASE_URL":                       {},
	"ANTHROPIC_AUTH_TOKEN":                     {},
	"ANTHROPIC_API_KEY":                        {},
	"ANTHROPIC_MODEL":                          {},
	"ANTHROPIC_DEFAULT_SONNET_MODEL":           {},
	"ANTHROPIC_DEFAULT_OPUS_MODEL":             {},
	"ANTHROPIC_DEFAULT_HAIKU_MODEL":            {},
	"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": {},
}

// buildClaudeChildEnv constructs the environment for a spawned claude child process.
// Whenever a non-official provider profile is active (signaled by ANTHROPIC_BASE_URL in extraEnv),
// all 8 Anthropic/Claude credential and model variables are stripped from the inherited host
// environment before merging extraEnv so host ANTHROPIC_API_KEY can never leak to third-party endpoints.
func buildClaudeChildEnv(hostEnv, extraEnv []string) []string {
	hasCustomBaseURL := false
	for _, kv := range extraEnv {
		if idx := strings.IndexByte(kv, '='); idx > 0 {
			if strings.EqualFold(kv[:idx], "ANTHROPIC_BASE_URL") && strings.TrimSpace(kv[idx+1:]) != "" {
				hasCustomBaseURL = true
				break
			}
		}
	}
	baseEnv := hostEnv
	if hasCustomBaseURL {
		filtered := make([]string, 0, len(hostEnv))
		for _, kv := range hostEnv {
			if idx := strings.IndexByte(kv, '='); idx > 0 {
				if _, strip := claudeProfileEnvKeys[strings.ToUpper(kv[:idx])]; strip {
					continue
				}
			}
			filtered = append(filtered, kv)
		}
		baseEnv = filtered
	}
	return procutil.MergeEnv(baseEnv, extraEnv)
}
