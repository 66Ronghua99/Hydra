package runtime

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	defaultStreamThrottle       = 100 * time.Millisecond
	defaultActivityThrottle     = 2 * time.Second
	defaultSnapshotSyncInterval = 2 * time.Second
	defaultIdleCheckPeriod      = 60 * time.Second
	defaultCatalogCacheTTL      = 5 * time.Minute
	defaultCancelGraceTimeout   = 10 * time.Second
	isolatedAppDataMaxIdleTTL   = 3 * time.Minute
	maxStreamingBytes           = 512 * 1024
	maxBrokerHoldQueueBytes     = 8 * 1024 * 1024
	maxBrokerHoldQueueEvents    = 4096
)

// ManagerCallbacks bridges runtime events into watcher.Manager and TunnelClient.
type ManagerCallbacks struct {
	OnSessionUpdated          func(ctx context.Context, agentType, sessionID string)
	OnInteractionRequested    func(ctx context.Context, ev protocol.InteractionRequestedEvent)
	OnInteractionResolved     func(ctx context.Context, ev protocol.InteractionResolvedEvent)
	OnLiveUpdate              func(ctx context.Context, ev protocol.SessionLiveUpdateEvent)
	OnTurnFinished            func(ctx context.Context, agentType, sessionID string, err error)
	Audit                     func(action, status, detail string)
	LookupSessionMeta         func(agentType, sessionID string) (projectName, title string)
	LookupSessionAppDataDir   func(agentType, sessionID string) string
	LookupSessionSeqWatermark func(agentType, sessionID string) (assistantSeq int64, userSeq int64)
	ScanSessionNow            func(ctx context.Context, agentType, sessionID string)
	CheckAdapterStillRunning  func(agentType, sessionID string) bool
}

// SessionOverlay supplies live runtime state to SessionSummary construction.
type SessionOverlay struct {
	RuntimeActive           bool
	Status                  string // authoritative status ("idle" | "running" | "waiting_input" | "error")
	HasExecutedTurn         bool   // true once a turn has started/completed in this runtime session
	PermissionMode          string
	Model                   string
	Effort                  string
	AgentMode               string
	PendingInteractionCount int
	LastActivityAt          int64
	LastTurnStartedAt       int64
	LastError               string
	LastErrorAt             int64
}

type managedSession struct {
	key                        SessionKey
	projectPath                string
	appDataDir                 string
	useBotBroker               bool
	config                     protocol.SessionConfigState
	commands                   []protocol.SlashCommand
	status                     string // "idle" | "running" | "waiting_input" | "error"
	cancelling                 bool
	backgroundRunning          bool
	hasExecutedTurn            bool
	lastTurnStartedAt          int64
	activity                   *protocol.LiveActivity
	lastError                  string
	lastErrorAt                int64
	liveRevision               uint64
	turnFinishedSeq            uint64
	activeTurn                 *activeTurnState
	lastOutcome                *protocol.TurnOutcome
	lastCompletedMarkdown      string
	unpersistedPartialSegments []protocol.LiveSegment
	pendingOrder               []string
	pending                    map[string]protocol.PendingInteraction
	resolving                  map[string]bool
	lastActiveAt               time.Time
	lastActivityEmit           time.Time
	lastStreamEmit             time.Time
	lastSnapshotSync           time.Time
	streamTimer                *time.Timer
	streamDirty                bool
	cancelTimer                *time.Timer
	cancelGen                  uint64
}

func (ms *managedSession) bumpRevision() uint64 {
	ms.liveRevision++
	return ms.liveRevision
}

func (ms *managedSession) stopTimersLocked() {
	if ms.streamTimer != nil {
		ms.streamTimer.Stop()
		ms.streamTimer = nil
	}
	if ms.cancelTimer != nil {
		ms.cancelTimer.Stop()
		ms.cancelTimer = nil
	}
}

func (ms *managedSession) startTurnLocked(turnID string, baseSeq int64) {
	ms.stopTimersLocked()
	ms.backgroundRunning = false
	ms.streamDirty = false
	ms.lastActivityEmit = time.Time{}
	ms.unpersistedPartialSegments = nil
	ms.lastOutcome = nil
	ms.lastCompletedMarkdown = ""
	ms.activeTurn = newActiveTurnState(turnID, baseSeq)
}

func (ms *managedSession) liveEventStatusLocked() string {
	if ms.cancelling {
		return "cancelling"
	}
	if len(ms.pending) > 0 {
		return "waiting_input"
	}
	if ms.status == "" || ms.status == "idle" {
		if ms.backgroundRunning {
			return "background_running"
		}
		return "idle"
	}
	return ms.status
}

// Manager coordinates native interactive Drivers, session pools, idle eviction,
// pending human interactions, streaming coalescing, and policy enforcement.
type Manager struct {
	cfg       *config.Config
	cfgAtomic atomic.Pointer[config.Config]
	state     *store.StateStore
	drivers   map[string]Driver
	callbacks ManagerCallbacks

	nowFunc            func() time.Time
	streamThrottle     time.Duration
	activityThrottle   time.Duration
	idleCheckPeriod    time.Duration
	catalogCacheTTL    time.Duration
	cancelGraceTimeout time.Duration

	mu           sync.Mutex
	sessions     map[SessionKey]*managedSession
	opening      map[SessionKey]chan struct{}
	catalogCache map[catalogCacheKey]catalogCacheEntry
	stopping     bool

	brokerDialMu          sync.Mutex
	brokerMu              sync.Mutex
	brokerStopping        bool
	brokerDispatchWG      sync.WaitGroup
	brokerEnabled         bool
	brokerOpts            broker.SpawnOptions
	brokerClient          *broker.Client
	brokerAttachingClient *broker.Client
	brokerGen             atomic.Uint64
	brokerClientGen       uint64
	brokerConns           map[string]brokerProcConn
	brokerDialHolding     bool
	brokerHoldingProcs    map[string]struct{}
	brokerQueuedByProc    map[string]*procHoldQueue
	botBroker             botBrokerState

	listenersMu                  sync.RWMutex
	activityListeners            []func(key SessionKey, act protocol.LiveActivity)
	turnFinishedListeners        []func(key SessionKey, err error)
	contextTelemetryListeners    []func(key SessionKey, ev ContextTelemetry)
	interactionListeners         []func(key SessionKey, item protocol.PendingInteraction)
	interactionResolvedListeners []func(key SessionKey, interactionID string)
	permissionDecisionListeners  []func(key SessionKey, dec PermissionDecision)

	protectedLookupMu      sync.RWMutex
	protectedSessionLookup func(agentType, sessionID string) bool

	baseCtx    context.Context
	baseCancel context.CancelFunc
	bgWG       sync.WaitGroup
}

func NewManager(
	cfg *config.Config,
	st *store.StateStore,
	driverList []Driver,
	cb ManagerCallbacks,
) *Manager {
	if cfg == nil {
		cfg = &config.Config{}
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	m := &Manager{
		cfg:                cfg,
		state:              st,
		drivers:            make(map[string]Driver),
		callbacks:          cb,
		nowFunc:            time.Now,
		streamThrottle:     defaultStreamThrottle,
		activityThrottle:   defaultActivityThrottle,
		idleCheckPeriod:    defaultIdleCheckPeriod,
		catalogCacheTTL:    defaultCatalogCacheTTL,
		cancelGraceTimeout: defaultCancelGraceTimeout,
		sessions:           make(map[SessionKey]*managedSession),
		opening:            make(map[SessionKey]chan struct{}),
		catalogCache:       make(map[catalogCacheKey]catalogCacheEntry),
		brokerConns:        make(map[string]brokerProcConn),
		botBroker: botBrokerState{
			conns: make(map[string]brokerProcConn),
		},
		baseCtx:    baseCtx,
		baseCancel: baseCancel,
	}
	for _, d := range driverList {
		if d == nil {
			continue
		}
		name := strings.TrimSpace(d.AgentType())
		if name == "" {
			continue
		}
		d.SetCallbacks(DriverCallbacks{
			OnConfigChanged:          m.handleConfigChanged,
			OnCommandsChanged:        m.handleCommandsChanged,
			OnActivity:               m.handleActivity,
			OnTurnStarted:            m.handleTurnStarted,
			OnContentDelta:           m.handleContentDelta,
			OnSegmentBoundary:        m.handleSegmentBoundary,
			OnInteractionRequested:   m.handleInteractionRequested,
			OnInteractionResolved:    m.handleInteractionResolved,
			OnTurnFinished:           m.handleTurnFinished,
			OnContextTelemetry:       m.handleContextTelemetry,
			OnReplayDegraded:         m.handleReplayDegraded,
			OnProcessExited:          m.handleProcessExited,
			OnAutoApproved:           m.handleAutoApproved,
			OnPermissionDecision:     m.handlePermissionDecision,
			CheckAdapterStillRunning: m.checkAdapterStillRunning,
		})
		m.drivers[name] = d
	}
	return m
}

func (m *Manager) now() time.Time {
	if m.nowFunc != nil {
		return m.nowFunc()
	}
	return time.Now()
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

// UpdateConfig atomically hot-reloads CLI policies and machine display metadata
// without interrupting any active session or turn. For CLIs whose binary_path or
// disable_native_runtime changed, it recycles idle drivers only; if active turns
// are running for that CLI, a non-blocking warning is returned.
func (m *Manager) UpdateConfig(ctx context.Context, next *config.Config) []string {
	if m == nil || next == nil {
		return nil
	}
	prev := m.currentConfig()
	cloned := config.Clone(next)
	m.cfgAtomic.Store(cloned)

	var warnings []string
	seen := make(map[string]struct{})
	checkCLI := func(cli string) {
		if _, dup := seen[cli]; dup {
			return
		}
		seen[cli] = struct{}{}
		var prevPol, nextPol config.CLIPolicy
		if prev != nil && prev.CLIPolicies != nil {
			prevPol = prev.CLIPolicies[cli]
		}
		if cloned.CLIPolicies != nil {
			nextPol = cloned.CLIPolicies[cli]
		}
		if strings.TrimSpace(prevPol.BinaryPath) == strings.TrimSpace(nextPol.BinaryPath) &&
			prevPol.DisableNativeRuntime == nextPol.DisableNativeRuntime {
			return
		}
		recycled, activeTurns := m.RecycleIdleDriver(ctx, cli)
		if !recycled && activeTurns > 0 {
			warnings = append(warnings, fmt.Sprintf(
				"CLI %s has %d active session(s); updated binary/runtime policy will take effect once idle or on next new session",
				cli, activeTurns,
			))
		}
	}
	for _, cli := range config.SupportedCLIs {
		checkCLI(cli)
	}
	return warnings
}

// Start runs the background idle eviction loop until ctx is canceled or Shutdown is called.
func (m *Manager) Start(ctx context.Context) {
	period := m.idleCheckPeriod
	if period <= 0 {
		period = defaultIdleCheckPeriod
	}
	m.bgWG.Add(1)
	go func() {
		defer m.bgWG.Done()
		ticker := time.NewTicker(period)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-m.baseCtx.Done():
				return
			case <-ticker.C:
				m.EvictIdleSessions(ctx)
			}
		}
	}()
}

// Shutdown stops background loops, cancels pending stream timers, and shuts down all drivers.
func (m *Manager) Shutdown(ctx context.Context) {
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return
	}
	m.stopping = true
	for _, ms := range m.sessions {
		ms.stopTimersLocked()
	}
	drivers := make([]Driver, 0, len(m.drivers))
	for _, d := range m.drivers {
		drivers = append(drivers, d)
	}
	m.mu.Unlock()

	m.brokerMu.Lock()
	m.brokerStopping = true
	m.brokerMu.Unlock()
	m.brokerDispatchWG.Wait()

	m.baseCancel()
	m.bgWG.Wait()

	shutCtx := ctx
	if shutCtx == nil {
		var cancel context.CancelFunc
		shutCtx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
	}
	for _, d := range drivers {
		_ = d.Shutdown(shutCtx)
	}

	m.brokerMu.Lock()
	m.brokerClientGen = m.brokerGen.Add(1)
	client := m.brokerClient
	m.brokerClient = nil
	m.brokerAttachingClient = nil
	m.brokerConns = make(map[string]brokerProcConn)
	m.brokerDialHolding = false
	m.brokerHoldingProcs = nil
	m.brokerQueuedByProc = nil
	m.botBroker.clientGen = m.brokerGen.Add(1)
	botClient := m.botBroker.client
	m.botBroker.client = nil
	m.botBroker.attachingClient = nil
	m.botBroker.conns = make(map[string]brokerProcConn)
	m.botBroker.dialHolding = false
	m.botBroker.holdingProcs = nil
	m.botBroker.queuedByProc = nil
	m.brokerMu.Unlock()

	if client != nil {
		_ = client.Close()
	}
	if botClient != nil {
		_ = botClient.Close()
	}
}

// HasNativeDriver reports whether agentType has an available, policy-enabled native runtime driver.
func (m *Manager) HasNativeDriver(agentType string) bool {
	if m == nil {
		return false
	}
	policy := m.currentConfig().CLIPolicies[agentType]
	if policy.DisableNativeRuntime {
		return false
	}
	d, ok := m.drivers[agentType]
	return ok && d.Available(policy)
}

// CachedImageSupport inspects in-memory driver/catalog capabilities for agentType
// without spawning any subprocesses. Returns (supported, known).
func (m *Manager) CachedImageSupport(agentType string) (bool, bool) {
	if m == nil {
		return false, false
	}
	agentType = strings.TrimSpace(agentType)
	if agentType == "" {
		return false, false
	}
	m.mu.Lock()
	d := m.drivers[agentType]
	var cachedCap *protocol.PromptCapabilities
	for k, entry := range m.catalogCache {
		if k.agentType == agentType && entry.catalog != nil && entry.catalog.PromptCapabilities != nil {
			cp := *entry.catalog.PromptCapabilities
			cachedCap = &cp
			break
		}
	}
	m.mu.Unlock()

	if rep, ok := d.(ImageCapabilityReporter); ok {
		if supported, known := rep.CachedImageSupport(); known {
			return supported, true
		}
	}
	if cachedCap != nil {
		return cachedCap.Image, true
	}
	if strings.EqualFold(agentType, "codex") {
		return true, true
	}
	return false, false
}

func (m *Manager) lookupSessionSeqWatermark(key SessionKey) (assistantSeq int64, userSeq int64) {
	m.mu.Lock()
	fn := m.callbacks.LookupSessionSeqWatermark
	m.mu.Unlock()
	if fn != nil {
		return fn(key.AgentType, key.SessionID)
	}
	return 0, 0
}

// SetTurnStateHooks wires fallback watcher callbacks (LookupSessionSeqWatermark,
// ScanSessionNow, IsAdapterBackgroundRunning) when not already supplied via
// ManagerCallbacks. Invoked automatically by watcher.Manager.SetRuntime.
func (m *Manager) SetTurnStateHooks(h TurnStateHooks) {
	if m == nil || h == nil {
		return
	}
	m.mu.Lock()
	if m.callbacks.LookupSessionSeqWatermark == nil {
		m.callbacks.LookupSessionSeqWatermark = h.LookupSessionSeqWatermark
	}
	if m.callbacks.ScanSessionNow == nil {
		m.callbacks.ScanSessionNow = h.ScanSessionNow
	}
	if m.callbacks.CheckAdapterStillRunning == nil {
		m.callbacks.CheckAdapterStillRunning = h.IsAdapterBackgroundRunning
	}
	m.mu.Unlock()
}

func (m *Manager) checkAdapterStillRunning(key SessionKey) bool {
	if !clidesc.HasBackgroundRunState(key.AgentType) {
		return false
	}
	m.mu.Lock()
	fn := m.callbacks.CheckAdapterStillRunning
	m.mu.Unlock()
	if fn == nil {
		return false
	}
	return fn(key.AgentType, key.SessionID)
}

// SupportsNativeRevert reports whether agentType's driver supports native in-place conversation truncation.
func (m *Manager) SupportsNativeRevert(agentType string) bool {
	d, ok := m.drivers[agentType]
	if !ok {
		return false
	}
	_, ok = d.(RevertableDriver)
	return ok
}

// SetProtectedSessionLookup registers an optional thread-safe predicate indicating
// sessions that should be kept resident in preference to ordinary idle processes during
// LRU eviction (e.g. active Workroom Lead sessions). Protected processes are still
// subject to maxProcs when all resident idle processes are protected (preventing OOM).
func (m *Manager) SetProtectedSessionLookup(fn func(agentType, sessionID string) bool) {
	m.protectedLookupMu.Lock()
	m.protectedSessionLookup = fn
	m.protectedLookupMu.Unlock()
}

// HasActiveTurns reports whether agentType currently has any running/waiting
// managed sessions or in-flight session open handoffs.
func (m *Manager) HasActiveTurns(agentType string) bool {
	agentType = strings.TrimSpace(agentType)
	if agentType == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for key, ms := range m.sessions {
		if key.AgentType != agentType || ms == nil {
			continue
		}
		if ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0 {
			return true
		}
	}
	for key := range m.opening {
		if key.AgentType == agentType {
			return true
		}
	}
	return false
}

// ActiveSessionCount returns the total number of distinct managed runtime sessions
// currently running, waiting for user input, running in the background, or opening.
func (m *Manager) ActiveSessionCount() int {
	if m == nil {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	seen := make(map[SessionKey]struct{}, len(m.sessions)+len(m.opening))
	for key, ms := range m.sessions {
		if ms == nil {
			continue
		}
		if ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0 || ms.backgroundRunning {
			seen[key] = struct{}{}
		}
	}
	for key := range m.opening {
		seen[key] = struct{}{}
	}
	return len(seen)
}
