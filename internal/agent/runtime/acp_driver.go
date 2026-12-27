package runtime

import (
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// ACPDriverOptions configures an ACPDriver for a specific CLI (agy, omp, kimi-code).
type ACPDriverOptions struct {
	AgentType      string
	DefaultBinary  string
	ACPArgs        []string // defaults to []string{"acp"}
	ExtraEnv       []string
	EnvProvider    func() []string
	GeminiDir      string // optional override for ~/.gemini base when computing relative --app-data-dir (primarily for tests)
	InitTimeout    time.Duration
	RequestTimeout time.Duration
}

type acpPendingReqKind string

const (
	acpPendingPermission  acpPendingReqKind = "permission"
	acpPendingElicitation acpPendingReqKind = "elicitation"
)

type acpPendingReq struct {
	sessionID string
	kind      acpPendingReqKind
	elicit    *acpParsedElicitation
	ch        chan InteractionResponse
	replaced  bool
}

type acpConnEntry struct {
	conn       *jsonrpcConn
	appDataDir string
	lastUsedAt time.Time
	inUse      int
}

type acpPersistedSession struct {
	SessionID          string                      `json:"session_id"`
	ProjectPath        string                      `json:"project_path"`
	AppDataDir         string                      `json:"app_data_dir,omitempty"`
	PermissionMode     string                      `json:"permission_mode,omitempty"`
	AllowFull          bool                        `json:"allow_full,omitempty"`
	AutoApproveTools   bool                        `json:"auto_approve_tools,omitempty"`
	ToolApprovalMode   string                      `json:"tool_approval_mode,omitempty"`
	Config             protocol.SessionConfigState `json:"config"`
	ConfigIDs          map[string]string           `json:"config_ids,omitempty"`
	HasConfigOpts      bool                        `json:"has_config_opts,omitempty"`
	Commands           []protocol.SlashCommand     `json:"commands,omitempty"`
	ActiveTurn         bool                        `json:"active_turn"`
	TurnID             string                      `json:"turn_id,omitempty"`
	PromptRPCID        int64                       `json:"prompt_rpc_id,omitempty"`
	CancelledTurnID    string                      `json:"cancelled_turn_id,omitempty"`
	ForkUnowned        bool                        `json:"fork_unowned,omitempty"`
	ForkedAt           int64                       `json:"forked_at,omitempty"`
	ActiveTurnSnapshot *ActiveTurnSnapshot         `json:"active_turn_snapshot,omitempty"`
}

type acpConnKey struct {
	dirKey    string
	botBroker bool
}

type acpSessionMeta struct {
	sessionID           string
	projectPath         string
	appDataDir          string
	botBroker           bool
	conn                *jsonrpcConn
	permissionMode      string
	allowFull           bool
	autoApproveTools    bool
	toolApprovalMode    string
	config              protocol.SessionConfigState
	configIDs           map[string]string // category -> configOption ID
	hasConfigOpts       bool
	commands            []protocol.SlashCommand
	activeTurn          bool
	turnID              string
	promptRPCID         int64
	turnCancel          context.CancelFunc
	cancelledTurnID     string
	lastToolCallID      string
	forkUnowned         bool
	forkedAt            time.Time
	lastRetryEmit       time.Time
	lastRetryLabel      string
	activeTurnSnapshot  *ActiveTurnSnapshot
	lastSnapshotLiveRev uint64
	seenCompactionIDs   []string // bounded FIFO of up to maxACPTrackedCompactionIDs non-empty IDs
}

const (
	acpCatalogTTL                 = 5 * time.Minute
	maxProjectCommandCacheEntries = 64
	maxACPToolContentSummaryRunes = 300
	maxACPToolContentDetailRunes  = 1200
	maxACPCompactionIDBytes       = 128
	maxACPTrackedCompactionIDs    = 16
)

func (m *acpSessionMeta) recordCompactionIDLocked(id string) bool {
	if m == nil || id == "" {
		return true
	}
	for _, seen := range m.seenCompactionIDs {
		if seen == id {
			return false
		}
	}
	if len(m.seenCompactionIDs) >= maxACPTrackedCompactionIDs {
		copy(m.seenCompactionIDs, m.seenCompactionIDs[1:])
		m.seenCompactionIDs[len(m.seenCompactionIDs)-1] = id
	} else {
		m.seenCompactionIDs = append(m.seenCompactionIDs, id)
	}
	return true
}

func (m *acpSessionMeta) turnUpdateSuppressed() bool {
	return m == nil || !m.activeTurn || (m.cancelledTurnID != "" && m.cancelledTurnID == m.turnID)
}

// ACPDriver implements Driver for any ACP v1 stdio JSON-RPC CLI (agy, omp, kimi-code).
type ACPDriver struct {
	opts ACPDriverOptions

	connStartMu              sync.Mutex
	detachMu                 sync.RWMutex
	upsertMu                 sync.Mutex
	mu                       sync.Mutex
	cb                       DriverCallbacks
	conns                    map[acpConnKey]*acpConnEntry // keyed by (clean app-data-dir, botBroker)
	connBin                  string
	sessions                 map[string]*acpSessionMeta
	sessionCommands          map[string][]protocol.SlashCommand
	projectCommands          map[string][]protocol.SlashCommand
	pending                  map[string]*acpPendingReq
	catalog                  *protocol.CLICatalog
	catalogFetchedAt         time.Time
	agyModelEfforts          map[string]agyModelEffortMeta
	agyModelEffortsFetchedAt time.Time
	promptCaps               *protocol.PromptCapabilities
	supportsFork             bool
	brokerEnsureFn           func(ctx context.Context) (*broker.Client, error)
	brokerBotEnsureFn        func(ctx context.Context) (*broker.Client, error)
	brokerRegisterFn         func(procID string, conn brokerProcConn)
	brokerUnregisterFn       func(procID string, conn brokerProcConn)
	brokerBotRegisterFn      func(procID string, conn brokerProcConn)
	brokerBotUnregisterFn    func(procID string, conn brokerProcConn)
	attachedByClient         map[*broker.Client]attachedBrokerState
	detached                 bool
	baseCtx                  context.Context
	cancel                   context.CancelFunc
}

func NewACPDriver(opts ACPDriverOptions) *ACPDriver {
	if len(opts.ACPArgs) == 0 {
		opts.ACPArgs = []string{"acp"}
	}
	if opts.InitTimeout <= 0 {
		opts.InitTimeout = 10 * time.Second
	}
	if opts.RequestTimeout <= 0 {
		opts.RequestTimeout = 30 * time.Second
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &ACPDriver{
		opts:             opts,
		conns:            make(map[acpConnKey]*acpConnEntry),
		sessions:         make(map[string]*acpSessionMeta),
		sessionCommands:  make(map[string][]protocol.SlashCommand),
		projectCommands:  make(map[string][]protocol.SlashCommand),
		pending:          make(map[string]*acpPendingReq),
		attachedByClient: make(map[*broker.Client]attachedBrokerState),
		baseCtx:          ctx,
		cancel:           cancel,
	}
}

func (d *ACPDriver) AgentType() string { return d.opts.AgentType }

func (d *ACPDriver) spawnEnv() []string {
	var extra []string
	if guardrails := agentGuardrailOverrides(d.opts.AgentType); len(guardrails) > 0 {
		extra = append(extra, guardrails...)
	}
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

func stripEnvOverrideKey(entries []string, dropKey string) ([]string, bool) {
	if len(entries) == 0 || dropKey == "" {
		return entries, false
	}
	prefix := dropKey + "="
	stripped := false
	out := make([]string, 0, len(entries))
	for _, kv := range entries {
		if strings.HasPrefix(kv, prefix) {
			stripped = true
			continue
		}
		out = append(out, kv)
	}
	if !stripped {
		return entries, false
	}
	return out, true
}

func isLegacyBrokerDisallowedSSHConnectionErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, `disallowed env_override key "SSH_CONNECTION"`)
}

func (d *ACPDriver) resolveBinary(policy config.CLIPolicy) string {
	if p := strings.TrimSpace(policy.BinaryPath); p != "" {
		return p
	}
	return d.opts.DefaultBinary
}

func binaryAvailableForAgent(agentType, bin string) bool {
	bin = strings.TrimSpace(bin)
	if bin == "" {
		return false
	}
	if goruntime.GOOS == "windows" {
		_, err := procutil.ResolveCLIBinary(agentType, bin)
		return err == nil
	}
	if filepath.IsAbs(bin) || strings.ContainsRune(bin, filepath.Separator) {
		return procutil.IsRunnableBinary(bin)
	}
	_, err := exec.LookPath(bin)
	return err == nil
}

func (d *ACPDriver) Available(policy config.CLIPolicy) bool {
	return binaryAvailableForAgent(d.opts.AgentType, d.resolveBinary(policy))
}

func (d *ACPDriver) SetCallbacks(cb DriverCallbacks) {
	d.mu.Lock()
	d.cb = cb
	d.mu.Unlock()
}

func (d *ACPDriver) OpenSession(ctx context.Context, req OpenSessionRequest) (*ActiveSessionSnapshot, error) {
	dirKey, err := normalizeAppDataDirKey(req.AppDataDir)
	if err != nil {
		return nil, err
	}
	conn, releaseConn, err := d.acquireConnForDir(ctx, req.Policy, dirKey, req.UseBotBroker)
	if err != nil {
		return nil, err
	}
	defer releaseConn()

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	var res acpSessionResponse
	if req.CreateNew || strings.TrimSpace(req.SessionID) == "" {
		if err := conn.Call(callCtx, "session/new", map[string]any{
			"cwd":        req.ProjectPath,
			"mcpServers": []any{},
		}, &res); err != nil {
			return nil, fmt.Errorf("%s session/new: %w", d.opts.AgentType, err)
		}
	} else {
		params := map[string]any{
			"sessionId":  req.SessionID,
			"cwd":        req.ProjectPath,
			"mcpServers": []any{},
		}
		if err := conn.Call(callCtx, "session/resume", params, &res); err != nil {
			// Fallback to session/load for ACP servers preferring load over resume.
			if loadErr := conn.Call(callCtx, "session/load", params, &res); loadErr != nil {
				return nil, fmt.Errorf("%s session/resume: %w (load fallback: %v)", d.opts.AgentType, err, loadErr)
			}
		}
		if res.SessionID == "" {
			res.SessionID = req.SessionID
		}
	}

	sid := strings.TrimSpace(res.SessionID)
	if sid == "" {
		return nil, fmt.Errorf("%s acp returned empty sessionId", d.opts.AgentType)
	}

	permMode := normalizePermissionMode("", req.Policy)
	if req.Patch.PermissionMode != nil {
		permMode = normalizePermissionMode(*req.Patch.PermissionMode, req.Policy)
	}
	cfg, configIDs, hasConfigOpts := parseACPSessionConfigForAgent(d.opts.AgentType, res, permMode, req.Policy.AllowFullAccess)
	cfg.PromptCapabilities = d.promptCapabilitiesCopy()

	autoApproveTools := req.Patch.AutoApproveTools
	toolApprovalMode := req.Patch.EffectiveToolApprovalMode()
	if toolApprovalMode == ToolApprovalDeny {
		autoApproveTools = false
	} else if permMode == protocol.PermissionModeReadOnly {
		autoApproveTools = false
		toolApprovalMode = ToolApprovalNone
	}

	meta := &acpSessionMeta{
		sessionID:        sid,
		projectPath:      req.ProjectPath,
		appDataDir:       dirKey,
		botBroker:        req.UseBotBroker,
		conn:             conn,
		permissionMode:   permMode,
		allowFull:        req.Policy.AllowFullAccess,
		autoApproveTools: autoApproveTools,
		toolApprovalMode: toolApprovalMode,
		config:           cfg,
		configIDs:        configIDs,
		hasConfigOpts:    hasConfigOpts,
	}

	d.mu.Lock()
	initialCmds := cloneSlashCommands(d.sessionCommands[sid])
	if len(initialCmds) == 0 {
		initialCmds = d.projectCommandsLocked(req.ProjectPath)
	} else {
		d.setProjectCommandsLocked(req.ProjectPath, initialCmds)
	}
	meta.commands = initialCmds
	d.sessions[sid] = meta
	if len(cfg.AvailableModels) > 0 {
		cat := catalogFromSessionConfig(d.opts.AgentType, cfg)
		if d.opts.AgentType == "agy" && len(d.agyModelEfforts) > 0 {
			cat = mergeAgyModelEfforts(cat, d.agyModelEfforts)
		}
		d.catalog = cat
		d.catalogFetchedAt = time.Now()
	}
	d.mu.Unlock()
	d.syncLatestSessionMeta(sid)

	openPatch := req.Patch
	hasExplicitAgentMode := openPatch.AgentMode != nil && strings.TrimSpace(*openPatch.AgentMode) != ""
	mustDowngradePrivileged := !hasExplicitAgentMode &&
		clidesc.IsPrivilegedAgentMode(d.opts.AgentType, cfg.CurrentAgentMode) &&
		(permMode != protocol.PermissionModeFullAccess || !req.Policy.AllowFullAccess)
	if mustDowngradePrivileged {
		// Downgrade any residual privileged CLI mode (e.g. "auto" on resumed session)
		// back to the safe native mode for permMode.
		pm := permMode
		openPatch.PermissionMode = &pm
	} else if !hasExplicitAgentMode &&
		!strings.EqualFold(strings.TrimSpace(cfg.CurrentAgentMode), "plan") &&
		(permMode == protocol.PermissionModeReadOnly || (permMode == protocol.PermissionModeFullAccess && req.Policy.AllowFullAccess)) {
		if wantMode := nativeAgentModeForPermission(permMode, req.Policy.AllowFullAccess, cfg.AvailableAgentModes); wantMode != "" && !strings.EqualFold(strings.TrimSpace(cfg.CurrentAgentMode), wantMode) {
			pm := permMode
			openPatch.PermissionMode = &pm
		}
	}
	if !openPatch.IsEmpty() {
		updated, updateErr := d.UpdateConfig(ctx, sid, openPatch, req.Policy)
		if updateErr == nil && updated != nil {
			cfg = *updated
		}
		if mustDowngradePrivileged && (updateErr != nil || clidesc.IsPrivilegedAgentMode(d.opts.AgentType, cfg.CurrentAgentMode)) {
			d.mu.Lock()
			if cur, exists := d.sessions[sid]; exists && cur == meta {
				delete(d.sessions, sid)
			}
			d.mu.Unlock()
			if conn.IsBrokerBacked() {
				if bc := conn.BrokerClient(); bc != nil {
					_ = bc.DeleteSession(conn.BrokerProcID(), sid)
				}
			}
			if updateErr != nil {
				return nil, fmt.Errorf("%s failed to downgrade privileged agent mode %q for permission %q: %w", d.opts.AgentType, cfg.CurrentAgentMode, permMode, updateErr)
			}
			return nil, fmt.Errorf("%s refused to open session with residual privileged agent mode %q under permission %q", d.opts.AgentType, cfg.CurrentAgentMode, permMode)
		}
	}

	d.mu.Lock()
	if cur, ok := d.sessions[sid]; ok && len(cur.commands) > 0 {
		initialCmds = cloneSlashCommands(cur.commands)
	}
	d.mu.Unlock()

	return &ActiveSessionSnapshot{
		SessionID: sid,
		Config:    cfg,
		Commands:  initialCmds,
		Running:   false,
	}, nil
}

func (d *ACPDriver) SupportsMidHistoryFork() bool { return false }

// ForkSession invokes native ACP v1 `session/fork` at the current end of sessionID.
func (d *ACPDriver) ForkSession(ctx context.Context, sessionID, projectPath, _ string, _ int, policy config.CLIPolicy) (string, error) {
	d.mu.Lock()
	var srcAppDataDir string
	var srcBotBroker bool
	if src, ok := d.sessions[sessionID]; ok && src != nil {
		srcAppDataDir = src.appDataDir
		srcBotBroker = src.botBroker
	}
	d.mu.Unlock()

	conn, releaseConn, err := d.acquireConnForDir(ctx, policy, srcAppDataDir, srcBotBroker)
	if err != nil {
		return "", err
	}
	defer releaseConn()

	d.mu.Lock()
	canFork := d.supportsFork
	srcPerm := normalizePermissionMode("", policy)
	if src, ok := d.sessions[sessionID]; ok && src != nil {
		srcPerm = src.permissionMode
	}
	d.mu.Unlock()
	if !canFork {
		return "", fmt.Errorf("%s acp server does not advertise sessionCapabilities.fork", d.opts.AgentType)
	}

	callCtx, cancel := context.WithTimeout(ctx, d.opts.RequestTimeout)
	defer cancel()

	var res acpSessionResponse
	if err := conn.Call(callCtx, "session/fork", map[string]any{
		"sessionId":  sessionID,
		"cwd":        projectPath,
		"mcpServers": []any{},
	}, &res); err != nil {
		return "", fmt.Errorf("%s session/fork: %w", d.opts.AgentType, err)
	}
	newID := strings.TrimSpace(res.SessionID)
	if newID == "" {
		return "", fmt.Errorf("%s session/fork returned empty sessionId", d.opts.AgentType)
	}

	cfg, configIDs, hasConfigOpts := parseACPSessionConfigForAgent(d.opts.AgentType, res, srcPerm, policy.AllowFullAccess)
	cfg.PromptCapabilities = d.promptCapabilitiesCopy()
	d.mu.Lock()
	forkCmds := cloneSlashCommands(d.sessionCommands[newID])
	if len(forkCmds) == 0 {
		forkCmds = d.projectCommandsLocked(projectPath)
	} else {
		d.setProjectCommandsLocked(projectPath, forkCmds)
	}
	forkMeta := &acpSessionMeta{
		sessionID:      newID,
		projectPath:    projectPath,
		appDataDir:     srcAppDataDir,
		botBroker:      srcBotBroker,
		conn:           conn,
		permissionMode: srcPerm,
		allowFull:      policy.AllowFullAccess,
		config:         cfg,
		configIDs:      configIDs,
		hasConfigOpts:  hasConfigOpts,
		commands:       forkCmds,
		forkUnowned:    true,
		forkedAt:       time.Now(),
	}
	d.sessions[newID] = forkMeta
	d.mu.Unlock()
	d.syncLatestSessionMeta(newID)
	return newID, nil
}

func (d *ACPDriver) CloseSession(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	meta := d.sessions[sessionID]
	var conn *jsonrpcConn
	var connKey acpConnKey
	var turnCancel context.CancelFunc
	if meta != nil {
		conn = meta.conn
		connKey = acpConnKey{dirKey: meta.appDataDir, botBroker: meta.botBroker}
		turnCancel = meta.turnCancel
	}
	delete(d.sessions, sessionID)
	delete(d.sessionCommands, sessionID)
	for id, pr := range d.pending {
		if pr.sessionID == sessionID {
			delete(d.pending, id)
			close(pr.ch)
		}
	}
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	if turnCancel != nil {
		turnCancel()
	}

	if conn != nil {
		if conn.IsBrokerBacked() {
			if bc := conn.BrokerClient(); bc != nil {
				_ = bc.DeleteSession(conn.BrokerProcID(), sessionID)
			}
		}
		cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_ = conn.Call(cCtx, "session/close", map[string]any{"sessionId": sessionID}, nil)
		cancel()

		d.mu.Lock()
		entry := d.conns[connKey]
		shouldClose := entry != nil && entry.conn == conn && entry.inUse == 0 && d.countSessionsForConnLocked(conn) == 0
		if shouldClose {
			delete(d.conns, connKey)
		}
		d.mu.Unlock()
		if shouldClose {
			unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
			_ = conn.Close(ctx)
		}
	}
	return nil
}

func (d *ACPDriver) Shutdown(ctx context.Context) error {
	d.cancel()
	d.mu.Lock()
	var conns []*jsonrpcConn
	for _, entry := range d.conns {
		if entry != nil && entry.conn != nil {
			conns = append(conns, entry.conn)
		}
	}
	d.conns = make(map[acpConnKey]*acpConnEntry)
	for id, pr := range d.pending {
		delete(d.pending, id)
		close(pr.ch)
	}
	var turnCancels []context.CancelFunc
	for _, meta := range d.sessions {
		if meta != nil && meta.turnCancel != nil {
			turnCancels = append(turnCancels, meta.turnCancel)
			meta.turnCancel = nil
		}
	}
	d.sessions = make(map[string]*acpSessionMeta)
	d.sessionCommands = make(map[string][]protocol.SlashCommand)
	d.projectCommands = make(map[string][]protocol.SlashCommand)
	d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	for _, cancel := range turnCancels {
		cancel()
	}
	var firstErr error
	for _, conn := range conns {
		unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
		if err := conn.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
