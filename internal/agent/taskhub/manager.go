package taskhub

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	defaultSchedTickInterval   = 5 * time.Second
	defaultCronTickInterval    = 30 * time.Second
	defaultJanitorInterval     = 10 * time.Minute
	defaultSessionDrainTimeout = 15 * time.Second
	defaultHumanWaitTimeout    = 24 * time.Hour
	defaultBackgroundPoll      = 2 * time.Second
	defaultBackgroundWaitCap   = 30 * time.Minute
	defaultMaxHops             = 16
	hopLimitGrantIncrement     = 6
	maxStageEmitPerRun         = 32

	runStateActive     = "active"
	runStateCompleting = "completing"
	runStateClosed     = "closed"
)

// RuntimeExecutor abstracts internal/agent/runtime.Manager for clean testing and wiring.
type RuntimeExecutor interface {
	CreateSession(ctx context.Context, agentType, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError)
	SendPrompt(ctx context.Context, agentType, sessionID, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) *protocol.RPCError
	RespondInteraction(ctx context.Context, agentType, sessionID string, resp runtime.InteractionResponse) *protocol.RPCError
	HasPendingInteraction(agentType, sessionID, interactionID string) bool
	CancelTurn(ctx context.Context, agentType, sessionID string) *protocol.RPCError
	CloseSession(ctx context.Context, agentType, sessionID string)
	AddActivityListener(fn func(key runtime.SessionKey, act protocol.LiveActivity))
	AddTurnFinishedListener(fn func(key runtime.SessionKey, err error))
}

// LiveSessionChecker is an optional interface implemented by RuntimeExecutor
// backends (such as broker-backed runtime.Manager) that can report whether a
// CLI session survived an agent-server restart.
type LiveSessionChecker interface {
	HasLiveSession(agentType, sessionID string) bool
}

// PendingInteractionLister is an optional interface implemented by RuntimeExecutor
// backends that can return currently open pending interactions for a session.
// Used immediately after CreateSession binds runsBySession to reconcile any
// interactions emitted by the CLI before CreateSession returned.
type PendingInteractionLister interface {
	PendingInteractions(agentType, sessionID string) []protocol.PendingInteraction
}

var _ PendingInteractionLister = (*runtime.Manager)(nil)

// DraftOutputReader is an optional interface implemented by RuntimeExecutor
// backends (such as *runtime.Manager) to read completed assistant output from
// ephemeral headless AI draft sessions without widening RuntimeExecutor.
type DraftOutputReader interface {
	LastCompletedMarkdown(agentType, sessionID string) string
	GetSessionLiveState(ctx context.Context, agentType, sessionID, projectPath string, includeCommands bool) (*protocol.SessionLiveState, *protocol.RPCError)
}

var _ DraftOutputReader = (*runtime.Manager)(nil)

// RunTokenContext binds an in-memory short-lived HYDRA_RUN_TOKEN to a live Bot execution.
// Mutable fields (State, CompleteSeq, SessionID, MaxHops, ReminderSent, ReminderInFlight, ReminderRetryPending, LastActivityKey, GateCancel)
// are strictly guarded by Manager.mu.
type RunTokenContext struct {
	Token                string
	TokenFile            string
	EphemeralDir         string
	RunID                string
	TaskID               string
	BotID                string
	ScopeRoot            string
	RootID               string
	HopCount             int
	MaxHops              int
	CanEmit              bool
	AllowedEmits         map[string]bool
	AllowZeroEmit        bool
	SilentCompletion     bool
	CanNotify            bool
	WorkDir              string
	WorkspaceMode        string
	WorktreeInherited    bool
	VerifyCleanTree      bool
	BaselineGitHEAD      string
	BaselineGitStatus    string
	ProjectRoot          string
	BranchName           string
	BaseRef              string
	BaseCommit           string
	CLI                  string
	SessionID            string
	State                string // active | completing | closed
	CompleteSeq          uint64
	GateCommands         []CommandGateSpec
	ApprovalOnComplete   bool
	MaxRetries           int
	Attempt              int
	ReminderSent         bool
	ReminderInFlight     bool
	ReminderRetryPending bool
	DeadlineUnix         int64
	TimeoutSec           int
	WatchdogTask         Task
	WatchdogRun          TaskRun
	WatchdogBot          BotSpec
	WatchdogPaused       bool
	WatchdogRemaining    time.Duration
	WatchdogGen          uint64
	BackgroundWaiting    bool
	BackgroundWaitGen    uint64
	LastActivityKey      string
	CancelTimeout        context.CancelFunc
	GateCancel           context.CancelFunc
	checkpointMu         sync.Mutex
}

type ManagerOptions struct {
	GlobalDir                string // e.g. ~/.hydra
	WorktreeDir              string // e.g. ~/.hydra/worktrees
	SockPath                 string // e.g. ~/.hydra/run/control.sock
	RunSockPath              string // e.g. ~/.hydra/run/run.sock (bot-only restricted socket)
	TokenDir                 string // e.g. ~/.hydra/run/tokens (0700 dir for per-run 0600 token files)
	SchedTick                time.Duration
	CronTick                 time.Duration
	JanitorTick              time.Duration
	SessionDrainTimeout      time.Duration // graceful drain window after task completion; 0 uses default, <0 closes immediately
	HumanWaitTimeout         time.Duration // generous watchdog bound while awaiting Owner interaction response; 0 uses 24h
	BackgroundPollInterval   time.Duration // poll interval while deferring premature-idle reminders for agy background tasks
	BackgroundWaitCap        time.Duration // safety cap for deferring premature-idle reminders
	CheckAdapterStillRunning func(agentType, sessionID string) bool
	OnEvent                  func(action string, payload any)
	NowFunc                  func() time.Time
	LookPath                 func(file string) (string, error)
	CLISearchDirs            []string // optional non-PATH fallback dirs (defaults to ~/.local/bin and executable dir)
	SessionRegistry          *orch.SessionRegistry
}

type drainingSession struct {
	doneCh    chan struct{}
	sigOnce   sync.Once
	closeOnce sync.Once
	ephDir    string
}

type groupLockEntry struct {
	mu   sync.Mutex
	refs int
}

func (d *drainingSession) signal() {
	d.sigOnce.Do(func() { close(d.doneCh) })
}

type Manager struct {
	cfg       *config.Config
	cfgAtomic atomic.Pointer[config.Config]
	guard     *guard.Guard
	store     *Store
	rt        RuntimeExecutor
	wt        *WorktreeManager
	opts      ManagerOptions
	nowFunc   func() time.Time

	wakeCh chan struct{}

	mu                   sync.Mutex
	tokens               map[string]*RunTokenContext
	runsByID             map[string]*RunTokenContext
	runsBySession        map[runtime.SessionKey]*RunTokenContext
	activeWorktrees      map[string]string // canonical worktreePath -> runID (prevents concurrent inherit/retry/cleanup TOCTOU)
	releasingWorktrees   map[string]bool   // canonical worktreePath -> in-flight clean branch_worktree release
	groupLocks           map[string]*groupLockEntry
	askLocks             map[string]*groupLockEntry
	resolvingRuntimeAsks map[string]bool
	bgIdleWaiters        map[runtime.SessionKey]chan struct{}
	drainingSessions     map[runtime.SessionKey]*drainingSession
	resumingTasks        map[string]bool   // serializes concurrent ResumeTask calls on the same taskID
	untrustedAlert       map[string]string // scope|botID -> alerted hash
	knownProjects        map[string]bool
	internalRoots        []string
	draftJobs          map[string]*taskHubDraftJobRecord
	draftQueue         []string
	draftActiveCount   int
	draftRunner        *orch.HeadlessDraftRunner
	regCacheMu         sync.Mutex
	regCache             map[string]*cachedScopeRegistry
	started              bool
	shuttingDown         bool

	baseCtx    context.Context
	baseCancel context.CancelFunc
	wg         sync.WaitGroup

	// testCompleteRunHook is an optional test-only synchronization point inside CompleteRun.
	testCompleteRunHook func(stage, runID string, completeSeq uint64)
	// testDraftTimeoutFunc optionally overrides timeout_sec duration in unit tests.
	testDraftTimeoutFunc func(timeoutSec int) time.Duration
	// testDraftApplyHook is an optional test-only failure injection point inside ApplyTaskHubDraft.
	testDraftApplyHook func(stage, id string) error
}

func (m *Manager) currentConfig() *config.Config {
	if m == nil {
		return nil
	}
	if p := m.cfgAtomic.Load(); p != nil {
		return p
	}
	return m.cfg
}

// UpdateConfig hot-reloads enabled_clis, cli_policies, allowed_roots, and machine_name
// and invalidates cached scope registries so policy validation uses the new config immediately.
func (m *Manager) UpdateConfig(next *config.Config) {
	if m == nil || next == nil {
		return
	}
	m.cfgAtomic.Store(config.Clone(next))
	m.invalidateRegCache("")
}

func NewManager(
	cfg *config.Config,
	g *guard.Guard,
	st *Store,
	rt RuntimeExecutor,
	opts ManagerOptions,
) *Manager {
	if cfg == nil {
		cfg = &config.Config{}
	}
	if opts.WorktreeDir == "" && opts.GlobalDir != "" {
		opts.WorktreeDir = filepath.Join(opts.GlobalDir, "worktrees")
	}
	if opts.TokenDir == "" && opts.GlobalDir != "" {
		opts.TokenDir = filepath.Join(opts.GlobalDir, "run", "tokens")
	}
	if opts.RunSockPath == "" {
		opts.RunSockPath = opts.SockPath
	}
	if opts.SchedTick <= 0 {
		opts.SchedTick = defaultSchedTickInterval
	}
	if opts.CronTick <= 0 {
		opts.CronTick = defaultCronTickInterval
	}
	if opts.JanitorTick <= 0 {
		opts.JanitorTick = defaultJanitorInterval
	}
	if opts.SessionDrainTimeout == 0 {
		opts.SessionDrainTimeout = defaultSessionDrainTimeout
	}
	if opts.HumanWaitTimeout <= 0 {
		opts.HumanWaitTimeout = defaultHumanWaitTimeout
	}
	if opts.BackgroundPollInterval <= 0 {
		opts.BackgroundPollInterval = defaultBackgroundPoll
	}
	if opts.BackgroundWaitCap <= 0 {
		opts.BackgroundWaitCap = defaultBackgroundWaitCap
	}
	nowFn := opts.NowFunc
	if nowFn == nil {
		nowFn = time.Now
	}

	baseCtx, baseCancel := context.WithCancel(context.Background())
	m := &Manager{
		cfg:                  cfg,
		guard:                g,
		store:                st,
		rt:                   rt,
		opts:                 opts,
		nowFunc:              nowFn,
		wakeCh:               make(chan struct{}, 1),
		tokens:               make(map[string]*RunTokenContext),
		runsByID:             make(map[string]*RunTokenContext),
		runsBySession:        make(map[runtime.SessionKey]*RunTokenContext),
		activeWorktrees:      make(map[string]string),
		releasingWorktrees:   make(map[string]bool),
		groupLocks:           make(map[string]*groupLockEntry),
		askLocks:             make(map[string]*groupLockEntry),
		resolvingRuntimeAsks: make(map[string]bool),
		bgIdleWaiters:        make(map[runtime.SessionKey]chan struct{}),
		drainingSessions:     make(map[runtime.SessionKey]*drainingSession),
		resumingTasks:        make(map[string]bool),
		untrustedAlert:       make(map[string]string),
		knownProjects:        make(map[string]bool),
		internalRoots:        buildTaskHubInternalRoots(opts.GlobalDir),
		draftJobs:            make(map[string]*taskHubDraftJobRecord),
		regCache:             make(map[string]*cachedScopeRegistry),
		baseCtx:              baseCtx,
		baseCancel:           baseCancel,
	}
	m.wt = NewWorktreeManager(opts.WorktreeDir, m.isPathAllowed)
	var draftAudit func(action, status, detail string)
	if g != nil {
		draftAudit = g.RecordAudit
	}
	m.draftRunner = orch.NewHeadlessDraftRunner(orch.HeadlessDraftOptions{
		Runtime:     rt,
		AuditAction: "taskhub_draft_interaction",
		AuditFn:     draftAudit,
		MaxDenies:   maxDraftAutoDenies,
	})
	if opts.SessionRegistry != nil {
		opts.SessionRegistry.RegisterWorktreeDirs(m.WorktreeDir())
		opts.SessionRegistry.AddFallbackLookup(m.IsBotSession)
		opts.SessionRegistry.AddFallbackResolver(m.LookupBotSession)
		opts.SessionRegistry.AddInternalPathMatcher(m.IsInternalPath)
	}

	if rt != nil {
		rt.AddActivityListener(m.onRuntimeActivity)
		rt.AddTurnFinishedListener(m.onRuntimeTurnFinished)
		if il, ok := rt.(interface {
			AddInteractionRequestedListener(fn func(key runtime.SessionKey, item protocol.PendingInteraction))
		}); ok {
			il.AddInteractionRequestedListener(m.onRuntimeInteractionRequested)
		}
		if rl, ok := rt.(interface {
			AddInteractionResolvedListener(fn func(key runtime.SessionKey, interactionID string))
		}); ok {
			rl.AddInteractionResolvedListener(m.onRuntimeInteractionResolved)
		}
		if pl, ok := rt.(interface {
			AddPermissionDecisionListener(fn func(key runtime.SessionKey, dec runtime.PermissionDecision))
		}); ok {
			pl.AddPermissionDecisionListener(m.onRuntimePermissionDecision)
		}
	}
	return m
}

func (m *Manager) isPathAllowed(path string) bool {
	if m.guard != nil {
		return m.guard.IsPathAllowed(path)
	}
	// Fail closed if no ControlGuard is attached.
	return false
}

func (m *Manager) isReadOnly() bool {
	return m.guard != nil && m.guard.Mode() == config.ModeReadOnly
}

func (m *Manager) isShuttingDown() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.shuttingDown
}

func (m *Manager) checkWritable() error {
	if m.isReadOnly() {
		return &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only mode"}
	}
	return nil
}

func (m *Manager) emitEvent(action string, payload any) {
	if m.opts.OnEvent != nil {
		m.opts.OnEvent(action, payload)
	}
}

func (m *Manager) triggerSchedule() {
	select {
	case m.wakeCh <- struct{}{}:
	default:
	}
}

// lockTaskGroup serializes mutating TaskGroup lifecycle operations and group-attached CreateTask
// calls per groupID without blocking unrelated groups or tasks.
func (m *Manager) lockTaskGroup(groupID string) func() {
	groupID = strings.TrimSpace(groupID)
	if groupID == "" {
		return func() {}
	}
	m.mu.Lock()
	entry := m.groupLocks[groupID]
	if entry == nil {
		entry = &groupLockEntry{}
		m.groupLocks[groupID] = entry
	}
	entry.refs++
	m.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		m.mu.Lock()
		entry.refs--
		if entry.refs == 0 && m.groupLocks[groupID] == entry {
			delete(m.groupLocks, groupID)
		}
		m.mu.Unlock()
	}
}

// lockAsk serializes concurrent ResolveAsk / cross-resolution calls on the same askID.
func (m *Manager) lockAsk(askID string) func() {
	askID = strings.TrimSpace(askID)
	if askID == "" {
		return func() {}
	}
	m.mu.Lock()
	entry := m.askLocks[askID]
	if entry == nil {
		entry = &groupLockEntry{}
		m.askLocks[askID] = entry
	}
	entry.refs++
	m.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		m.mu.Lock()
		entry.refs--
		if entry.refs == 0 && m.askLocks[askID] == entry {
			delete(m.askLocks, askID)
		}
		m.mu.Unlock()
	}
}

// RegisterProject remembers an allowed project root so ListBots and Cron discover its `.hydra/bots/`.
func (m *Manager) RegisterProject(projectPath string) {
	canon, _, err := CanonicalProjectRoot(projectPath)
	if err != nil || canon == "" || !m.isPathAllowed(canon) {
		return
	}
	m.mu.Lock()
	m.knownProjects[canon] = true
	m.mu.Unlock()
}

// IsBotSession reports whether (agentType, sessionID) belongs to an autonomous Task Hub Bot run
// or an internal headless Task Hub AI draft session.
// Used by watcher.Manager to keep Bot and draft sessions isolated from the human Inbox and turn notifications.
func (m *Manager) IsBotSession(agentType, sessionID string) bool {
	if m == nil {
		return false
	}
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return false
	}
	key := runtime.SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	_, activeRun := m.runsBySession[key]
	m.mu.Unlock()
	if activeRun || (m.draftRunner != nil && m.draftRunner.IsKnownSession(key)) {
		return true
	}
	if m.store == nil {
		return false
	}
	if ok, err := m.store.HasRunWithSession(context.Background(), agentType, sessionID); err == nil && ok {
		return true
	}
	ok, err := m.store.HasDraftSession(context.Background(), agentType, sessionID)
	return err == nil && ok
}

// CountNeedsYou returns the total number of items awaiting Owner attention across all scopes:
// open asks on non-archived tasks plus pending_approval task groups.
func (m *Manager) CountNeedsYou(ctx context.Context) (int, error) {
	if m == nil || m.store == nil {
		return 0, nil
	}
	return m.store.CountNeedsYou(ctx)
}

// WorktreeDir returns the canonical managed worktree base directory.
func (m *Manager) WorktreeDir() string {
	if m == nil || m.wt == nil {
		return ""
	}
	return m.wt.BaseDir()
}

// LookupBotSession returns the managed workDir and owning projectRoot for an active or historical
// Bot session so watcher.Manager can safely expose managed worktree sessions without widening allowed_roots.
func (m *Manager) LookupBotSession(agentType, sessionID string) (workDir, projectRoot string, ok bool) {
	if m == nil {
		return "", "", false
	}
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	if agentType == "" || sessionID == "" {
		return "", "", false
	}
	m.mu.Lock()
	rc, active := m.runsBySession[runtime.SessionKey{AgentType: agentType, SessionID: sessionID}]
	if active && rc != nil {
		wd := rc.WorkDir
		pr := rc.ProjectRoot
		m.mu.Unlock()
		return wd, pr, true
	}
	m.mu.Unlock()
	if m.store == nil {
		return "", "", false
	}
	wd, pr, found, err := m.store.GetRunSessionMeta(context.Background(), agentType, sessionID)
	if err != nil || !found {
		return "", "", false
	}
	return wd, pr, true
}

func (m *Manager) Start(ctx context.Context) {
	m.mu.Lock()
	if m.started {
		m.mu.Unlock()
		return
	}
	m.started = true
	m.mu.Unlock()

	keepRunIDs, keepTaskIDs, keepTokenFiles, rehydratedWatchdogs := m.rehydrateSurvivingRuns(ctx)
	m.cleanupStaleTokenFilesExcept(keepTokenFiles)

	if stale, err := m.store.RecoverInterruptedRunsExcept(ctx, keepRunIDs); err == nil {
		for _, r := range stale {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  r.TaskID,
				RunID:   r.ID,
				Kind:    "error",
				Summary: "Run interrupted by agent-server restart",
			})
			if keepTaskIDs[r.TaskID] {
				continue
			}
			_ = m.store.CancelStagedChildren(ctx, r.TaskID)
			if !m.isReadOnly() {
				if task, tErr := m.store.GetTask(ctx, r.TaskID); tErr == nil && task != nil && task.Status == TaskStatusFailed {
					if _, bot, _, bErr := m.resolveBotForTask(ctx, task.ProjectRoot, task.Type, r.BotID); bErr == nil && bot != nil {
						trustStatus, enabled := m.trustStateForBot(ctx, *bot)
						if trustStatus == TrustStatusTrusted && enabled && r.Attempt <= bot.Budget.MaxRetries {
							if ok, qErr := m.store.QueueTaskForRetry(ctx, task.ID, TaskStatusFailed, ""); qErr == nil && ok {
								_, _ = m.store.AppendEvent(ctx, TaskEvent{
									TaskID:  task.ID,
									RunID:   r.ID,
									Kind:    "lifecycle",
									Summary: fmt.Sprintf("Auto-retrying task (attempt %d/%d, strategy=%s) after agent-server restart", r.Attempt+1, bot.Budget.MaxRetries+1, bot.Budget.EffectiveRetryStrategy()),
								})
								if updated, uErr := m.store.GetTask(ctx, task.ID); uErr == nil {
									m.emitTaskUpdated(*updated)
								}
							}
						}
					}
				}
			}
		}
	}

	for _, w := range rehydratedWatchdogs {
		m.startRunTimeoutWatchdog(w.runCtx, w.task, w.run, w.bot, w.rc, w.timeoutSec)
	}

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(m.opts.SchedTick)
		defer ticker.Stop()
		m.scheduleOnce(m.baseCtx)
		for {
			select {
			case <-ctx.Done():
				return
			case <-m.baseCtx.Done():
				return
			case <-m.wakeCh:
				m.scheduleOnce(m.baseCtx)
			case <-ticker.C:
				m.scheduleOnce(m.baseCtx)
			}
		}
	}()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(m.opts.CronTick)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-m.baseCtx.Done():
				return
			case <-ticker.C:
				m.EvaluateCronTriggers(m.baseCtx, m.nowFunc())
			}
		}
	}()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(m.opts.JanitorTick)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-m.baseCtx.Done():
				return
			case <-ticker.C:
				m.RunWorktreeJanitor(m.baseCtx)
			}
		}
	}()
}

// AbortAllActiveRuns immediately terminates all in-flight autonomous Bot runs
// (invoked when the Owner trips the emergency ModeReadOnly kill switch).
func (m *Manager) AbortAllActiveRuns(ctx context.Context, reason string) {
	m.mu.Lock()
	runIDs := make([]string, 0, len(m.runsByID))
	for id := range m.runsByID {
		runIDs = append(runIDs, id)
	}
	draining := make(map[runtime.SessionKey]*drainingSession, len(m.drainingSessions))
	for k, ds := range m.drainingSessions {
		draining[k] = ds
		delete(m.drainingSessions, k)
	}
	m.mu.Unlock()

	for k, ds := range draining {
		ds.signal()
		m.finishDrainingSession(ctx, k, ds, true)
	}

	for _, runID := range runIDs {
		m.mu.Lock()
		rc := m.runsByID[runID]
		taskID := ""
		if rc != nil {
			taskID = rc.TaskID
		}
		m.mu.Unlock()

		m.abortActiveRun(ctx, runID, RunStatusCancelled, reason)
		if taskID != "" {
			_ = m.store.CancelStagedChildren(ctx, taskID)
			_ = m.store.ExpireOpenAsksForTask(ctx, taskID)
			_ = m.store.UpdateTaskStatus(ctx, taskID, TaskStatusCancelled)
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  taskID,
				RunID:   runID,
				Kind:    "lifecycle",
				Summary: "Aborted: " + reason,
			})
			if updated, err := m.store.GetTask(ctx, taskID); err == nil {
				m.emitTaskUpdated(*updated)
			}
		}
	}
}

func (m *Manager) Shutdown() {
	m.cancelAllActiveDrafts("agent-server shutting down")
	m.mu.Lock()
	m.shuttingDown = true
	ids := make([]string, 0, len(m.runsByID))
	for id := range m.runsByID {
		ids = append(ids, id)
	}
	draining := make(map[runtime.SessionKey]*drainingSession, len(m.drainingSessions))
	for k, ds := range m.drainingSessions {
		draining[k] = ds
		delete(m.drainingSessions, k)
	}
	m.mu.Unlock()

	m.baseCancel()
	for _, id := range ids {
		m.revokeRun(id, true)
	}
	for k, ds := range draining {
		ds.signal()
		m.finishDrainingSession(context.Background(), k, ds, false)
	}
	if m.draftRunner != nil {
		m.draftRunner.Shutdown()
	}
	m.wg.Wait()
}

// DetachShutdown performs a graceful restart shutdown: it stops background loops,
// cancels in-memory timeout watchdogs and in-flight gate contexts, cleans up
// ephemeral AI draft sessions, and finishes already-draining sessions WITHOUT
// revoking active runs, deleting active .tok files, releasing DB resource locks,
// or closing live Bot runtime sessions.
func (m *Manager) DetachShutdown() {
	m.cancelAllActiveDrafts("agent-server restarting")
	m.mu.Lock()
	m.shuttingDown = true
	cancels := make([]context.CancelFunc, 0, len(m.runsByID)*2)
	for _, rc := range m.runsByID {
		if rc.CancelTimeout != nil {
			cancels = append(cancels, rc.CancelTimeout)
		}
		if rc.GateCancel != nil {
			cancels = append(cancels, rc.GateCancel)
		}
	}
	draining := make(map[runtime.SessionKey]*drainingSession, len(m.drainingSessions))
	for k, ds := range m.drainingSessions {
		if m.runsBySession[k] == nil {
			draining[k] = ds
		}
		delete(m.drainingSessions, k)
	}
	m.mu.Unlock()

	m.baseCancel()
	for _, cancel := range cancels {
		cancel()
	}
	for k, ds := range draining {
		ds.signal()
		m.finishDrainingSession(context.Background(), k, ds, false)
	}
	if m.draftRunner != nil {
		m.draftRunner.Shutdown()
	}
	m.wg.Wait()
}
