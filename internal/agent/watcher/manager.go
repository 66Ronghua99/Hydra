package watcher

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/checkpoint"
	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/promptinput"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	fsDebounceInterval     = 250 * time.Millisecond
	fallbackScanInterval   = 30 * time.Second
	watchTreeSyncInterval  = 45 * time.Second
	pendingCreateExitGrace = 2 * time.Minute
)

// ContextFileResolver validates and prepares project files for prompt context injection.
type ContextFileResolver = promptinput.ContextFileResolver

var (
	_ client.SessionProvider = (*Manager)(nil)
	_ TmuxBridge             = (*tmux.Bridge)(nil)
)

// EventSink forwards real-time session events (session.updated, session.turn_completed,
// session.interaction_requested, session.interaction_resolved, session.live_update)
// to the Hub over the outbound tunnel.
type EventSink func(ctx context.Context, action string, payload any) error

// TmuxBridge abstracts local tmux inspection and bounded prompt/key injection
// (implemented by *tmux.Bridge).
type TmuxBridge interface {
	Available() bool
	ListPanes(ctx context.Context) ([]tmux.PaneInfo, error)
	SendPrompt(ctx context.Context, paneID, text string) error
	SendQuickKey(ctx context.Context, paneID, key string) error
	CaptureTail(ctx context.Context, paneID string, lines int) (string, error)
}

// FreshTmuxBridge is optionally implemented by *tmux.Bridge so write/takeover
// RPCs and presence checks can strictly bypass the short background TTL cache ([W2-3]).
type FreshTmuxBridge interface {
	ListPanesFresh(ctx context.Context) ([]tmux.PaneInfo, error)
	InvalidateCache()
}

// AgentBinaryConfigurableTmuxBridge is optionally implemented by *tmux.Bridge
// so ps inspection runs only when at least one pane matches an enabled CLI binary.
type AgentBinaryConfigurableTmuxBridge interface {
	SetAgentBinaries(binaries []string)
}

type cachedSession struct {
	rec                 adapters.SessionRecord
	rawAdapterStatus    string
	rawAdapterUpdatedAt int64
	paneID              string
	pane                *tmux.PaneInfo
	mode                string // "native" | "managed" | "local_tmux" | "local_readonly"
	hasUnread           bool
	isBot               bool
	effectiveAutomated  bool
	createdRemotely     bool
	evaluatedSeq        int64
	evaluatedHash       string
	contentHash         string
	pendingTurnEval     bool
}

type activeGrace struct {
	seq    int64
	hash   string
	cancel context.CancelFunc
}

type pendingCreate struct {
	agentType        string
	projectPath      string
	pendingID        string
	runKey           string
	createdAt        time.Time
	exitedAt         time.Time
	knownIDs         map[string]struct{}
	claimedSessionID string
}

type staleRunningSuppression struct {
	untilUnix int64
	status    string // "idle" | "error"
}

type nativeSessionError struct {
	message           string
	occurredAt        int64
	baselineUpdatedAt int64
	baselineSeq       int64
	baselineUserSeq   int64
}

type pendingUserMessage struct {
	id            string
	markdown      string
	timestamp     int64
	createdAt     time.Time
	baseUserCount int
	expectedSeq   int64
	nonNative     bool
}

// Manager discovers CLI agent sessions, watches transcript roots, correlates local tmux panes,
// tracks server-aware unread/presence state, and coordinates native interactive & fallback runs.
type Manager struct {
	cfg            *config.Config
	cfgAtomic      atomic.Pointer[config.Config]
	state          *store.StateStore
	tmux           TmuxBridge
	runs           *adapters.RunManager
	allAdapters    map[string]adapters.AgentAdapter
	adapters       map[string]adapters.AgentAdapter
	adaptersAtomic atomic.Pointer[map[string]adapters.AgentAdapter]
	rt             *runtime.Manager
	files       ContextFileResolver
	policy      PromptPolicyChecker
	checkpoints *checkpoint.Manager
	emit        EventSink

	sampleDesktopIdle      func(ctx context.Context) (int64, bool)
	auditFn                func(action, status, detail string)
	nowFunc                func() time.Time
	botSessionLookup       func(agentType, sessionID string) bool
	internalPathLookup     func(projectPath string) bool
	botSessionResolver     func(agentType, sessionID string) (workDir, projectRoot string, ok bool)
	managedWorktreeDir     string
	extraManagedWorktrees  []string
	debounceInterval       time.Duration
	fallbackInterval       time.Duration
	watchTreeSyncPeriod    time.Duration

	tmuxOpsMu     sync.Mutex
	tmuxBusy      map[string]bool
	sessionOpsMu  sync.Mutex
	sessionOpBusy map[string]bool

	scanInitOnce sync.Once
	scanSem      chan struct{}
	baselined    atomic.Bool
	baselineOnce sync.Once
	baselineDone chan struct{}

	mu                    sync.RWMutex
	sessions              map[string]cachedSession // key: agent:sessionID
	staleRunning          map[string]staleRunningSuppression
	nativeErrors          map[string]nativeSessionError
	childAutomated        map[string]bool      // key: agent:sessionID spawned under an active managed runtime turn
	recentRuntimePaths    map[string]time.Time // clean projectPath -> last time a native/managed session was running there
	pendingUserMsgs       map[string][]pendingUserMessage
	lastNativeTurnEndedAt map[string]int64 // key: agent:sessionID -> unix timestamp of last native turn completion

	pendingMu      sync.Mutex
	pendingCreates []*pendingCreate

	baseCtx    context.Context
	baseCancel context.CancelFunc

	lifeMu          sync.Mutex
	started         bool
	stopping        bool
	startCtx        context.Context
	bgIdleListeners []func(agentType, sessionID string)
	bgWG            sync.WaitGroup

	graceMu       sync.Mutex
	graceStopping bool
	graces        map[string]*activeGrace
	graceWG       sync.WaitGroup

	queueMu               sync.Mutex
	promptQueues          map[string]*sessionPromptQueue // key: agent:sessionID
	totalQueuedImageBytes int64
}

func NewManager(
	cfg *config.Config,
	st *store.StateStore,
	tb TmuxBridge,
	list []adapters.AgentAdapter,
	emit EventSink,
) *Manager {
	if cfg == nil {
		cfg = &config.Config{}
	}
	enabled := make(map[string]bool, len(cfg.EnabledCLIs))
	for _, c := range cfg.EnabledCLIs {
		c = strings.TrimSpace(c)
		if c != "" {
			enabled[c] = true
		}
	}
	allMap := make(map[string]adapters.AgentAdapter, len(list))
	amap := make(map[string]adapters.AgentAdapter)
	agentBins := make([]string, 0, len(list))
	for _, a := range list {
		if a == nil {
			continue
		}
		allMap[a.Name()] = a
		if enabled[a.Name()] {
			amap[a.Name()] = a
			if bin := strings.TrimSpace(a.BinaryName()); bin != "" {
				agentBins = append(agentBins, bin)
			}
		}
	}
	if cfgTB, ok := tb.(AgentBinaryConfigurableTmuxBridge); ok && len(agentBins) > 0 {
		cfgTB.SetAgentBinaries(agentBins)
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	return &Manager{
		cfg:                    cfg,
		state:                  st,
		tmux:                   tb,
		runs:                   adapters.NewRunManager(),
		allAdapters:            allMap,
		adapters:               amap,
		emit:                   emit,
		debounceInterval:       fsDebounceInterval,
		fallbackInterval:       fallbackScanInterval,
		watchTreeSyncPeriod:    watchTreeSyncInterval,
		tmuxBusy:              make(map[string]bool),
		sessionOpBusy:         make(map[string]bool),
		scanSem:               make(chan struct{}, 1),
		baselineDone:          make(chan struct{}),
		sessions:              make(map[string]cachedSession),
		staleRunning:          make(map[string]staleRunningSuppression),
		nativeErrors:          make(map[string]nativeSessionError),
		childAutomated:        make(map[string]bool),
		recentRuntimePaths:    make(map[string]time.Time),
		pendingUserMsgs:       make(map[string][]pendingUserMessage),
		lastNativeTurnEndedAt: make(map[string]int64),
		baseCtx:               baseCtx,
		baseCancel:            baseCancel,
		graces:                make(map[string]*activeGrace),
		promptQueues:          make(map[string]*sessionPromptQueue),
	}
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

func (m *Manager) enabledAdapters() map[string]adapters.AgentAdapter {
	if m == nil {
		return nil
	}
	if p := m.adaptersAtomic.Load(); p != nil {
		return *p
	}
	return m.adapters
}

// UpdateConfig hot-reloads allowed_roots, enabled_clis, cli_policies, and machine_name
// atomically, purges cached non-bot sessions that are no longer permitted, and triggers
// an asynchronous rescan so newly added roots/CLIs appear without restarting agent-server.
func (m *Manager) UpdateConfig(next *config.Config) {
	if m == nil || next == nil {
		return
	}
	cloned := config.Clone(next)
	enabled := make(map[string]bool, len(cloned.EnabledCLIs))
	for _, c := range cloned.EnabledCLIs {
		c = strings.TrimSpace(c)
		if c != "" {
			enabled[c] = true
		}
	}
	nextAdapters := make(map[string]adapters.AgentAdapter, len(enabled))
	agentBins := make([]string, 0, len(enabled))
	for name, a := range m.allAdapters {
		if a == nil || !enabled[name] {
			continue
		}
		nextAdapters[name] = a
		if bin := strings.TrimSpace(a.BinaryName()); bin != "" {
			agentBins = append(agentBins, bin)
		}
	}
	if cfgTB, ok := m.tmux.(AgentBinaryConfigurableTmuxBridge); ok && len(agentBins) > 0 {
		cfgTB.SetAgentBinaries(agentBins)
	}
	m.adaptersAtomic.Store(&nextAdapters)
	m.cfgAtomic.Store(cloned)

	// Purge cached sessions whose adapter was disabled or whose project root is
	// no longer permitted under the updated allowed_roots (preserving bot/coworker sessions).
	m.mu.Lock()
	for k, cs := range m.sessions {
		if _, ok := nextAdapters[cs.rec.AgentType]; !ok {
			delete(m.sessions, k)
			continue
		}
		if cs.isBot {
			continue
		}
		if strings.TrimSpace(cs.rec.ProjectPath) != "" && !adapters.IsProjectPathAllowed(cs.rec.ProjectPath, cloned.AllowedRoots) {
			delete(m.sessions, k)
		}
	}
	m.mu.Unlock()

	if m.baseCtx != nil {
		go m.TriggerScan(m.baseCtx)
	}
}

// SetRuntime attaches the native interactive runtime Manager to this watcher Manager.
func (m *Manager) SetRuntime(rt *runtime.Manager) {
	m.lifeMu.Lock()
	m.rt = rt
	m.lifeMu.Unlock()
	if rt != nil {
		rt.SetDefaultWatcherHooks(m.LookupSessionSeqWatermark, m.ScanSessionNow)
		rt.SetCheckAdapterStillRunning(m.IsAdapterBackgroundRunning)
	}
}

// AddBackgroundIdleListener registers a callback invoked whenever an adapter with
// out-of-band background execution (e.g. agy) transitions out of its background RUNNING state.
func (m *Manager) AddBackgroundIdleListener(fn func(agentType, sessionID string)) {
	if fn == nil {
		return
	}
	m.lifeMu.Lock()
	m.bgIdleListeners = append(m.bgIdleListeners, fn)
	m.lifeMu.Unlock()
}

func (m *Manager) isBackgroundRunningFreshLocked(key string, rawUpdatedAt, turnStartedAt int64) bool {
	if rawUpdatedAt == 0 {
		return true
	}
	baseline := turnStartedAt
	if baseline == 0 {
		baseline = m.lastNativeTurnEndedAt[key]
	}
	return baseline == 0 || rawUpdatedAt >= baseline-2
}

func (m *Manager) isBackgroundRunningFresh(key string, rawUpdatedAt, turnStartedAt int64) bool {
	m.mu.RLock()
	fresh := m.isBackgroundRunningFreshLocked(key, rawUpdatedAt, turnStartedAt)
	m.mu.RUnlock()
	return fresh
}

// IsAdapterBackgroundRunning reports whether agentType exposes out-of-band background
// run state (e.g. agy conversation_summaries.db CASCADE_RUN_STATUS_RUNNING) and the
// latest adapter scan shows the session is still freshly running on disk.
func (m *Manager) IsAdapterBackgroundRunning(agentType, sessionID string) bool {
	if m == nil || !clidesc.HasBackgroundRunState(agentType) {
		return false
	}
	var turnStartedAt int64
	if rt := m.runtimeMgr(); rt != nil {
		if ov, ok := rt.OverlaySummary(agentType, sessionID); ok {
			turnStartedAt = ov.LastTurnStartedAt
		}
	}
	key := m.runs.Key(agentType, sessionID)
	m.mu.RLock()
	cs, ok := m.sessions[key]
	if !ok || cs.rawAdapterStatus != "running" {
		m.mu.RUnlock()
		return false
	}
	fresh := m.isBackgroundRunningFreshLocked(key, cs.rawAdapterUpdatedAt, turnStartedAt)
	m.mu.RUnlock()
	return fresh
}

func (m *Manager) onAdapterBackgroundIdle(ctx context.Context, agentType, sessionID string) {
	if rt := m.runtimeMgr(); rt != nil {
		rt.FinishBackgroundWakeup(agentType, sessionID)
	}
	m.lifeMu.Lock()
	listeners := make([]func(string, string), len(m.bgIdleListeners))
	copy(listeners, m.bgIdleListeners)
	m.lifeMu.Unlock()
	for _, fn := range listeners {
		fn(agentType, sessionID)
	}

	key := m.runs.Key(agentType, sessionID)
	shouldDispatch := false
	m.queueMu.Lock()
	if q := m.promptQueues[key]; q != nil && q.waitingBackgroundIdle {
		q.waitingBackgroundIdle = false
		if !q.paused && !q.draining && len(q.items) > 0 {
			shouldDispatch = true
		}
	}
	m.queueMu.Unlock()
	if shouldDispatch && !m.isStopping() {
		rt := m.runtimeMgr()
		if rt == nil || !rt.IsSessionBusy(agentType, sessionID) {
			m.tryStartFIFOOrTargetDispatch(agentType, sessionID, "")
		}
	}
	_ = ctx
}

// SetFileResolver attaches the read-only ContextFileResolver used to validate project file attachments.
func (m *Manager) SetFileResolver(r ContextFileResolver) {
	m.lifeMu.Lock()
	m.files = r
	m.lifeMu.Unlock()
}

func (m *Manager) fileResolver() ContextFileResolver {
	m.lifeMu.Lock()
	r := m.files
	m.lifeMu.Unlock()
	return r
}

func (m *Manager) runtimeMgr() *runtime.Manager {
	m.lifeMu.Lock()
	rt := m.rt
	m.lifeMu.Unlock()
	return rt
}

// LookupSessionMeta returns the project name and title for a cached session.
func (m *Manager) LookupSessionMeta(agentType, sessionID string) (string, string) {
	key := m.runs.Key(agentType, sessionID)
	m.mu.RLock()
	cs, ok := m.sessions[key]
	m.mu.RUnlock()
	if !ok {
		return "", ""
	}
	return projectName(cs.rec.ProjectPath), cs.rec.Title
}

// LookupSessionAppDataDir returns any isolated CLI app-data directory associated with a session
// (e.g. Orca's ~/Library/Application Support/orca/agy-sessions/<hash>), or "" for the default dir.
func (m *Manager) LookupSessionAppDataDir(agentType, sessionID string) string {
	key := m.runs.Key(agentType, sessionID)
	m.mu.RLock()
	cs, ok := m.sessions[key]
	m.mu.RUnlock()
	if !ok {
		return ""
	}
	return cs.rec.AppDataDir
}

// LookupSessionSeqWatermark returns the latest persisted assistant and user display sequence
// watermarks known to watcher for (agentType, sessionID), including any rebind history prefix offset.
// Used by runtime.Manager to lock turnBaseSeq when a native turn starts and to verify whether
// partial output landed on disk when a turn ends.
func (m *Manager) LookupSessionSeqWatermark(agentType, sessionID string) (assistantSeq int64, userSeq int64) {
	key := m.runs.Key(agentType, sessionID)
	m.mu.RLock()
	cs, ok := m.sessions[key]
	m.mu.RUnlock()

	var prefixLen, prefixAssistantSeq, prefixUserSeq int64
	var st *store.SessionState
	if m.state != nil {
		if s, err := m.state.Get(agentType, sessionID); err == nil && s != nil {
			st = s
			if s.HistoryPrefixJSON != "" {
				prefix := parseHistoryPrefix(s.HistoryPrefixJSON)
				prefixLen = int64(len(prefix))
				for i, msg := range prefix {
					seq := msg.Seq
					if seq <= 0 {
						seq = int64(i + 1)
					}
					switch msg.Role {
					case "assistant":
						if seq > prefixAssistantSeq {
							prefixAssistantSeq = seq
						}
					case "user":
						if seq > prefixUserSeq {
							prefixUserSeq = seq
						}
					}
				}
			}
		}
	}

	addPrefix := false
	if ok {
		assistantSeq = cs.rec.LatestAssistantSeq
		userSeq = cs.rec.LatestUserSeq
		// Synthetic cached sessions (FilePath == "") already store watermarks in
		// display-seq space from HistoryPrefixJSON; only disk-backed records hold
		// raw disk seqs that require adding prefixLen.
		if strings.TrimSpace(cs.rec.FilePath) != "" {
			addPrefix = true
		}
	} else if st != nil {
		assistantSeq = st.LastContentSeq
		userSeq = st.LastUserSeq
		addPrefix = true
	}
	if addPrefix && prefixLen > 0 {
		if assistantSeq > 0 {
			assistantSeq += prefixLen
		} else {
			assistantSeq = prefixAssistantSeq
		}
		if userSeq > 0 {
			userSeq += prefixLen
		} else {
			userSeq = prefixUserSeq
		}
	}
	return assistantSeq, userSeq
}

func (m *Manager) tryAcquireSessionOp(key string) bool {
	m.sessionOpsMu.Lock()
	defer m.sessionOpsMu.Unlock()
	if m.sessionOpBusy == nil {
		m.sessionOpBusy = make(map[string]bool)
	}
	if m.sessionOpBusy[key] {
		return false
	}
	m.sessionOpBusy[key] = true
	return true
}

func (m *Manager) releaseSessionOp(key string) {
	m.sessionOpsMu.Lock()
	delete(m.sessionOpBusy, key)
	m.sessionOpsMu.Unlock()
}

func (m *Manager) tryAcquireTmuxOp(key string) bool {
	m.tmuxOpsMu.Lock()
	defer m.tmuxOpsMu.Unlock()
	if m.tmuxBusy == nil {
		m.tmuxBusy = make(map[string]bool)
	}
	if m.tmuxBusy[key] {
		return false
	}
	m.tmuxBusy[key] = true
	return true
}

func (m *Manager) releaseTmuxOp(key string) {
	m.tmuxOpsMu.Lock()
	delete(m.tmuxBusy, key)
	m.tmuxOpsMu.Unlock()
}

// SetAuditFunc registers an optional audit logger (e.g. ControlGuard.RecordAudit)
// for recording managed tmux lifecycle events (reap, LRU eviction, manual close).
func (m *Manager) SetAuditFunc(fn func(action, status, detail string)) {
	m.lifeMu.Lock()
	m.auditFn = fn
	m.lifeMu.Unlock()
}

func (m *Manager) recordAudit(action, status, detail string) {
	m.lifeMu.Lock()
	fn := m.auditFn
	m.lifeMu.Unlock()
	if fn != nil {
		fn(action, status, detail)
	}
}

func (m *Manager) now() time.Time {
	if m.nowFunc != nil {
		return m.nowFunc()
	}
	return time.Now()
}

// InitBaseline runs the initial session discovery baseline once (if not already run)
// so existing transcripts do not flood unread badges when RPCs begin arriving.
func (m *Manager) InitBaseline(ctx context.Context) {
	m.scanAllOrBaseline(ctx)
}

// Start performs the initial baseline scan (suppressing unread floods), watches adapter
// roots with fsnotify + debouncing and a 5s fallback ticker, and cleans up grace timers
// and managed runs before returning when ctx is cancelled.
func (m *Manager) Start(ctx context.Context) error {
	runCtx, runCancel := context.WithCancel(ctx)

	m.lifeMu.Lock()
	m.started = true
	m.stopping = false
	m.startCtx = runCtx
	m.lifeMu.Unlock()

	m.graceMu.Lock()
	m.graceStopping = false
	m.graceMu.Unlock()

	defer func() {
		m.lifeMu.Lock()
		m.stopping = true
		m.startCtx = nil
		m.lifeMu.Unlock()

		runCancel()
		m.clearAllPromptQueues()
		m.stopAllGraceTimers()
		// Abort all managed runs gracefully via -pgid (SIGINT -> SIGTERM -> SIGKILL)
		// BEFORE cancelling m.baseCtx so exec.CommandContext does not preempt with SIGKILL.
		m.runs.AbortAll()
		m.baseCancel()
		m.graceWG.Wait()
		m.bgWG.Wait()
	}()

	return m.runWatchLoop(runCtx, m.debounceInterval, func(scanCtx context.Context, baseline bool, dirtyPaths []string) {
		if baseline {
			m.scanAllOrBaseline(scanCtx)
		} else if len(dirtyPaths) > 0 {
			m.scanDirty(scanCtx, dirtyPaths)
		} else {
			m.scanAll(scanCtx, false)
		}
	})
}

func (m *Manager) listTmuxPanesFresh(ctx context.Context) ([]tmux.PaneInfo, error) {
	if m.tmux == nil {
		return nil, nil
	}
	if fb, ok := m.tmux.(FreshTmuxBridge); ok {
		return fb.ListPanesFresh(ctx)
	}
	return m.tmux.ListPanes(ctx)
}

func (m *Manager) invalidateTmuxCache() {
	if m == nil || m.tmux == nil {
		return
	}
	if fb, ok := m.tmux.(FreshTmuxBridge); ok {
		fb.InvalidateCache()
	}
}

func (m *Manager) invalidateAdapterCaches() {
	if m == nil {
		return
	}
	for _, a := range m.enabledAdapters() {
		if inv, ok := a.(adapters.CacheInvalidator); ok {
			inv.InvalidateCaches()
		}
	}
}

// InvalidateCaches clears both tmux and adapter in-memory caches (e.g. when
// AllowedRoots, managedWorktreeDirs, or EnabledCLIs are updated per [W2-3]).
func (m *Manager) InvalidateCaches() {
	m.invalidateTmuxCache()
	m.invalidateAdapterCaches()
}

func (m *Manager) managedRunContext() (context.Context, bool) {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()
	if m.stopping || m.baseCtx.Err() != nil {
		return nil, false
	}
	return m.baseCtx, true
}

func (m *Manager) isStopping() bool {
	m.lifeMu.Lock()
	stopping := m.stopping
	m.lifeMu.Unlock()
	return stopping
}

// Stop marks the watcher manager as stopping, drops in-memory pending prompt queues,
// aborts active managed runs, cancels background contexts, and waits for background
// goroutines to finish cleanly.
func (m *Manager) Stop() {
	m.lifeMu.Lock()
	m.stopping = true
	m.startCtx = nil
	m.lifeMu.Unlock()

	m.clearAllPromptQueues()
	m.stopAllGraceTimers()
	m.runs.AbortAll()
	if m.baseCancel != nil {
		m.baseCancel()
	}
	m.graceWG.Wait()
	m.bgWG.Wait()
}

func (m *Manager) startManagedRun(key string, cmd *exec.Cmd, onExit func(error)) *protocol.RPCError {
	m.lifeMu.Lock()
	if m.stopping || m.baseCtx.Err() != nil {
		m.lifeMu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "session watcher is shutting down"}
	}
	m.bgWG.Add(1)
	rpcErr := m.runs.Start(key, cmd, func(err error) {
		defer m.bgWG.Done()
		if onExit != nil {
			onExit(err)
		}
	})
	if rpcErr != nil {
		m.bgWG.Done()
	}
	m.lifeMu.Unlock()
	return rpcErr
}

func (m *Manager) getCachedSession(key string) (cachedSession, bool) {
	m.mu.RLock()
	cs, ok := m.sessions[key]
	m.mu.RUnlock()
	return cs, ok
}

func (m *Manager) isSessionRunning(agentType, sessionID string) bool {
	if rt := m.runtimeMgr(); rt != nil && rt.IsSessionBusy(agentType, sessionID) {
		return true
	}
	if m.runs.IsRunning(m.runs.Key(agentType, sessionID)) {
		return true
	}
	if pendingKey := m.pendingRunKeyForSession(agentType, sessionID); pendingKey != "" {
		return m.runs.IsRunning(pendingKey)
	}
	return false
}

func samePath(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if ca == cb {
		return true
	}
	ra, errA := filepath.EvalSymlinks(ca)
	rb, errB := filepath.EvalSymlinks(cb)
	return errA == nil && errB == nil && filepath.Clean(ra) == filepath.Clean(rb)
}

func sameOrSubPath(parent, child string) bool {
	if samePath(parent, child) {
		return true
	}
	cp, cc := filepath.Clean(parent), filepath.Clean(child)
	if rp, err := filepath.EvalSymlinks(cp); err == nil {
		cp = filepath.Clean(rp)
	}
	if rc, err := filepath.EvalSymlinks(cc); err == nil {
		cc = filepath.Clean(rc)
	}
	if cp == cc {
		return true
	}
	return strings.HasPrefix(cc, cp+string(filepath.Separator))
}

func projectName(projectPath string) string {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return ""
	}
	return filepath.Base(filepath.Clean(trimmed))
}

func projectID(projectPath string) string {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return ""
	}
	return adapters.ProjectID(trimmed)
}

func isGitRepo(projectPath string) bool {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(trimmed, ".git"))
	return err == nil
}
