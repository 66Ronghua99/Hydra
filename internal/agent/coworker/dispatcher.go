package coworker

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/promptinput"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// RuntimeBridge abstracts internal/agent/runtime.Manager for clean wiring and unit testing.
type RuntimeBridge interface {
	CreateSession(ctx context.Context, agentType, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError)
	SendPrompt(ctx context.Context, agentType, sessionID, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) *protocol.RPCError
	CancelTurn(ctx context.Context, agentType, sessionID string) *protocol.RPCError
	CloseSession(ctx context.Context, agentType, sessionID string)
	HasLiveSession(agentType, sessionID string) bool
	IsSessionBusy(agentType, sessionID string) bool
	OverlaySummary(agentType, sessionID string) (runtime.SessionOverlay, bool)
	PendingInteractions(agentType, sessionID string) []protocol.PendingInteraction
	RespondInteraction(ctx context.Context, agentType, sessionID string, resp runtime.InteractionResponse) *protocol.RPCError
	GetSessionLiveState(ctx context.Context, agentType, sessionID, projectPath string, openIfInactive bool) (*protocol.SessionLiveState, *protocol.RPCError)
	LastCompletedMarkdown(agentType, sessionID string) string
	CachedImageSupport(agentType string) (supported bool, known bool)
	AddTurnFinishedListener(fn func(key runtime.SessionKey, err error))
	AddContextTelemetryListener(fn func(key runtime.SessionKey, ev runtime.ContextTelemetry))
	AddInteractionRequestedListener(fn func(key runtime.SessionKey, item protocol.PendingInteraction))
	AddInteractionResolvedListener(fn func(key runtime.SessionKey, interactionID string))
}

const (
	defaultAbortSettleTimeout = 2 * time.Second
)

// Compile-time check that *runtime.Manager implements RuntimeBridge.
var _ RuntimeBridge = (*runtime.Manager)(nil)

// runtimeTurnSeqProvider is optionally implemented by *runtime.Manager (and test
// mocks) to expose the exact monotonic count of runtime handleTurnFinished
// transitions that occurred under runtime.mu before listeners were invoked.
type runtimeTurnSeqProvider interface {
	TurnFinishedSeq(agentType, sessionID string) uint64
}

// ManagerConfig configures the Coworker Workroom orchestrator.
type ManagerConfig struct {
	MachineID                string
	GlobalDir                string
	SockPath                 string
	HydraBin                 string
	DefaultTurnStallHardSec  int
	TurnStallTimeout         time.Duration
	TurnStallWarnTimeout     time.Duration
	TurnStallPollInterval    time.Duration
	AbortSettleTimeout       time.Duration
	WrapupTimeout            time.Duration
	AutoRotateIdleDelay      time.Duration
	ScheduleTickInterval     time.Duration
	SetupSessionIdleTTL      time.Duration
	SetupSessionReapInterval time.Duration
	NowFn                    func() time.Time
	ContextHealthThresholds  ContextHealthThresholds
	MaxMemoryWritesPerTurn   int
	MaxMemoryWritesPerHour   int
	MaxConcurrentMemberTurns int
	MaxSpawnsPerTurn         int
	MaxSpawnsPerHour         int
	MaxLeadGlobalCoworkers   int
	EphemeralImageTTL        time.Duration
	EphemeralImageMaxBytes   int
	Store                    *Store
	Roster                   *Roster
	Runtime                  RuntimeBridge
	Files                    promptinput.ContextFileResolver
	Guard                    *guard.Guard
	KnownProjectRoots        func() []string
	OnEvent                  func(eventType string, payload any)
	OnNotifyOwner            func(roomID, title, body string)
	SessionRegistry          *orch.SessionRegistry
}

// PostMessageInput describes a message to append to a Workroom timeline.
type PostMessageInput struct {
	RoomID      string
	SenderType  string
	SenderID    string
	Recipients  []string
	Kind        string
	RefMsgID    int64
	BodyMD      string
	Attachments []protocol.PromptAttachment
	Meta        *protocol.WorkroomMessageMeta
}

// InboxPreview is a compact summary returned as a piggyback notice on coworker send.
type InboxPreview struct {
	ID         int64  `json:"id"`
	SenderType string `json:"sender_type"`
	SenderID   string `json:"sender_id"`
	Kind       string `json:"kind"`
	Preview    string `json:"preview"`
}

// SendResult is returned to a coworker after posting a message via UDS.
type SendResult struct {
	MessageID     int64          `json:"message_id"`
	UnreadCount   int            `json:"unread_count"`
	UnreadPreview []InboxPreview `json:"unread_preview,omitempty"`
}

// InboxResult is returned to a coworker querying its unread mailbox via UDS.
type InboxResult struct {
	Messages      []protocol.WorkroomMessage `json:"messages"`
	LastReadMsgID int64                      `json:"last_read_msg_id"`
}

type memberKey struct {
	roomID     string
	coworkerID string
}

type memberTurnState struct {
	inFlight                  bool
	turnDispatched            bool
	aborting                  bool
	delivering                bool
	deferredTurnFinished      bool
	deferredTurnErr           error
	staleTurnFinishesToIgnore int
	turnFinishedSeq           uint64
	turnGen                   uint64
	turnStartedAt             time.Time
	turnWatchCancel           context.CancelFunc
	sentInCurrentTurn         int
	explicitIdle              bool
	nudgeAttempted            bool
	watchdogTurn              bool
	aborted                   bool
	claimedMsgIDs             map[int64]struct{}
	sessionKey                runtime.SessionKey
	refreshPhase              refreshPhase
	pendingRefreshNote        string
	wrapupCancel              context.CancelFunc
	autoRotateTimer           *time.Timer
	autoRotateGen             uint64
	memWritesTurnGen          uint64
	memWritesInTurn           int
	memWriteTimes             []time.Time
	spawnsTurnGen             uint64
	spawnsInTurn              int
}

type queuedDelivery struct {
	roomID            string
	coworkerID        string
	priority          int
	seq               uint64
	coworkerTriggered bool
	handoffSummary    string
	extraPrompt       string
	watchdogTurn      bool
}

// Manager orchestrates persistent Coworker sessions, Addressed Actor Mailboxes,
// and unattended Workroom safeguards.
type Manager struct {
	machineID                string
	globalDir                string
	sockPath                 string
	hydraBin                 string
	internalRoots            []string
	coworkerConfigRoots      []string
	defaultTurnStallHardSec  int
	turnStallTimeout         time.Duration
	turnStallWarnTimeout     time.Duration
	turnStallPollInterval    time.Duration
	abortSettleTimeout       time.Duration
	wrapupTimeout            time.Duration
	autoRotateIdleDelay      time.Duration
	scheduleTickInterval     time.Duration
	setupIdleTTL             time.Duration
	setupReapInterval        time.Duration
	maxMemWritesPerTurn      int
	maxMemWritesPerHour      int
	maxConcurrentMemberTurns int
	maxSpawnsPerTurn         int
	maxSpawnsPerHour         int
	maxLeadGlobalCoworkers   int
	ephemeralImageTTL        time.Duration
	ephemeralImageMaxBytes   int
	nowFn                    func() time.Time
	store                    *Store
	roster                   *Roster
	rt                       RuntimeBridge
	files                    promptinput.ContextFileResolver
	guard                    *guard.Guard
	knownProjectRoots        func() []string
	onEvent                  func(eventType string, payload any)
	onNotifyOwner            func(roomID, title, body string)

	mu        sync.Mutex
	roomMemMu sync.Mutex
	// mailboxMu serializes unread snapshot/claim, inbox watermark advancement,
	// and queued Owner message edit/withdraw operations.
	// Lock ordering invariant: mailboxMu -> m.mu (never acquire mailboxMu while holding m.mu).
	mailboxMu sync.Mutex
	// groupSyncMu serializes Workroom <-> Group sync evaluations & mutations.
	// Lock ordering invariant: groupSyncMu -> m.mu (never acquire groupSyncMu while holding m.mu).
	groupSyncMu sync.Mutex
	// authFileMu serializes per-member .tok/.ctx writes against removal/room cleanup so
	// concurrent deliveries or refreshes can never resurrect credentials for a removed member.
	// Leaf lock: never acquire groupSyncMu, roster.mu, or m.mu while holding authFileMu.
	authFileMu                  sync.Mutex
	ctx                         context.Context
	cancel                      context.CancelFunc
	wg                          sync.WaitGroup
	listenersAttached           bool
	scheduleLoopStarted         bool
	shuttingDown                bool
	readOnly                    bool
	members                     map[memberKey]*memberTurnState
	sessionIndex                map[runtime.SessionKey]memberKey
	activeRoomLead              map[string]string // roomID -> leadCoworkerID for active rooms (O(1) Lead LRU protection)
	pendingDeliveries           map[string]map[string]*queuedDelivery
	pendingDeliverySeq          uint64
	roomSpawnTimes              map[string][]time.Time
	knownSessions               map[runtime.SessionKey]struct{}
	knownSessionsHydrated       bool
	pendingCreates              int
	earlyTurnFinished           map[runtime.SessionKey]error
	earlyInteractions           map[runtime.SessionKey][]protocol.PendingInteraction
	earlyContextTelemetry       map[runtime.SessionKey]*earlyTelemetryAcc
	draftRunner                 *orch.HeadlessDraftRunner
	draftJobs                   map[string]*draftJobRecord
	setupSessions               map[setupKey]*setupSessionRecord
	setupBySessionKey           map[runtime.SessionKey]setupKey
	ephemeralImages             map[int64]*ephemeralImageEntry
	ephemeralImageTotalBytes    int
	ephemeralImageReservedBytes int
}

// NewManager creates a Coworker Workroom orchestration Manager.
func NewManager(cfg ManagerConfig) (*Manager, error) {
	if cfg.Store == nil {
		return nil, fmt.Errorf("%w: store is required", ErrInvalidInput)
	}
	if cfg.Roster == nil {
		return nil, fmt.Errorf("%w: roster is required", ErrInvalidInput)
	}
	globalDir := strings.TrimSpace(cfg.GlobalDir)
	if globalDir == "" {
		globalDir = cfg.Roster.GlobalDir()
	}
	sockPath := strings.TrimSpace(cfg.SockPath)
	if sockPath == "" {
		sockPath = filepath.Join(globalDir, "coworker.sock")
	}
	defaultHardSec := cfg.DefaultTurnStallHardSec
	if defaultHardSec <= 0 {
		if cfg.TurnStallTimeout >= time.Minute {
			secs := int(cfg.TurnStallTimeout / time.Second)
			if secs > MaxTurnStallHardSec {
				secs = MaxTurnStallHardSec
			}
			defaultHardSec = secs
		} else {
			defaultHardSec = DefaultTurnStallHardSec
		}
	}
	if defaultHardSec < MinTurnStallHardSec {
		defaultHardSec = MinTurnStallHardSec
	} else if defaultHardSec > MaxTurnStallHardSec {
		defaultHardSec = MaxTurnStallHardSec
	}

	stallTimeout := cfg.TurnStallTimeout
	if stallTimeout <= 0 {
		stallTimeout = time.Duration(defaultHardSec) * time.Second
	}
	stallWarnTimeout := cfg.TurnStallWarnTimeout
	stallPoll := cfg.TurnStallPollInterval
	if stallPoll <= 0 {
		stallPoll = stallTimeout / 4
		if stallPoll > 15*time.Second {
			stallPoll = 15 * time.Second
		}
		if stallPoll < 50*time.Millisecond {
			stallPoll = 50 * time.Millisecond
		}
	}
	abortSettle := cfg.AbortSettleTimeout
	if abortSettle <= 0 {
		abortSettle = defaultAbortSettleTimeout
	}
	scheduleTick := cfg.ScheduleTickInterval
	if scheduleTick <= 0 {
		scheduleTick = DefaultScheduleTickInterval
	}
	maxConcurrent := cfg.MaxConcurrentMemberTurns
	if maxConcurrent <= 0 {
		maxConcurrent = DefaultMaxConcurrentMemberTurns
	} else if maxConcurrent > MaxConcurrentMemberTurnsLimit {
		maxConcurrent = MaxConcurrentMemberTurnsLimit
	}
	baseCtx, cancel := context.WithCancel(context.Background())
	readOnly := cfg.Guard != nil && cfg.Guard.Mode() == config.ModeReadOnly
	cleanGlobal := filepath.Clean(globalDir)
	mgr := &Manager{
		machineID:                strings.TrimSpace(cfg.MachineID),
		globalDir:                cleanGlobal,
		sockPath:                 filepath.Clean(sockPath),
		hydraBin:                 resolveHydraBinary(cfg.HydraBin),
		internalRoots:            computeInternalRoots(cleanGlobal),
		coworkerConfigRoots:      computeCoworkerConfigRoots(cleanGlobal),
		defaultTurnStallHardSec:  defaultHardSec,
		turnStallTimeout:         stallTimeout,
		turnStallWarnTimeout:     stallWarnTimeout,
		turnStallPollInterval:    stallPoll,
		abortSettleTimeout:       abortSettle,
		wrapupTimeout:            cfg.WrapupTimeout,
		autoRotateIdleDelay:      cfg.AutoRotateIdleDelay,
		scheduleTickInterval:     scheduleTick,
		setupIdleTTL:             cfg.SetupSessionIdleTTL,
		setupReapInterval:        cfg.SetupSessionReapInterval,
		nowFn:                    cfg.NowFn,
		maxMemWritesPerTurn:      cfg.MaxMemoryWritesPerTurn,
		maxMemWritesPerHour:      cfg.MaxMemoryWritesPerHour,
		maxConcurrentMemberTurns: maxConcurrent,
		maxSpawnsPerTurn:         cfg.MaxSpawnsPerTurn,
		maxSpawnsPerHour:         cfg.MaxSpawnsPerHour,
		maxLeadGlobalCoworkers:   cfg.MaxLeadGlobalCoworkers,
		ephemeralImageTTL:        cfg.EphemeralImageTTL,
		ephemeralImageMaxBytes:   cfg.EphemeralImageMaxBytes,
		store:                    cfg.Store,
		roster:                   cfg.Roster,
		rt:                       cfg.Runtime,
		files:                    cfg.Files,
		guard:                    cfg.Guard,
		knownProjectRoots:        cfg.KnownProjectRoots,
		onEvent:                  cfg.OnEvent,
		onNotifyOwner:            cfg.OnNotifyOwner,
		ctx:                      baseCtx,
		cancel:                   cancel,
		readOnly:                 readOnly,
		members:                  make(map[memberKey]*memberTurnState),
		sessionIndex:             make(map[runtime.SessionKey]memberKey),
		activeRoomLead:           make(map[string]string),
		pendingDeliveries:        make(map[string]map[string]*queuedDelivery),
		roomSpawnTimes:           make(map[string][]time.Time),
		knownSessions:            make(map[runtime.SessionKey]struct{}),
		earlyTurnFinished:        make(map[runtime.SessionKey]error),
		earlyInteractions:        make(map[runtime.SessionKey][]protocol.PendingInteraction),
		earlyContextTelemetry:    make(map[runtime.SessionKey]*earlyTelemetryAcc),
		draftJobs:                make(map[string]*draftJobRecord),
		setupSessions:            make(map[setupKey]*setupSessionRecord),
		setupBySessionKey:        make(map[runtime.SessionKey]setupKey),
		ephemeralImages:          make(map[int64]*ephemeralImageEntry),
	}
	var draftAudit func(action, status, detail string)
	if cfg.Guard != nil {
		draftAudit = cfg.Guard.RecordAudit
	}
	mgr.draftRunner = orch.NewHeadlessDraftRunner(orch.HeadlessDraftOptions{
		Runtime:     cfg.Runtime,
		AuditAction: "coworker_draft_interaction",
		AuditFn:     draftAudit,
		MaxDenies:   maxDraftAutoDenies,
	})
	if cfg.SessionRegistry != nil {
		cfg.SessionRegistry.RegisterWorktreeDirs(mgr.ManagedWorkspaceDirs()...)
		cfg.SessionRegistry.AddFallbackLookup(mgr.IsCoworkerSession)
		cfg.SessionRegistry.AddFallbackResolver(mgr.LookupCoworkerSession)
		cfg.SessionRegistry.AddInternalPathMatcher(mgr.IsInternalPath)
		cfg.SessionRegistry.AddProtectedMatcher(mgr.IsActiveLeadSession)
	}
	if cfg.ContextHealthThresholds != (ContextHealthThresholds{}) {
		cfg.Store.SetContextHealthThresholds(cfg.ContextHealthThresholds)
	}
	mgr.hydrateKnownSessions()
	return mgr, nil
}

// Store returns the underlying Coworker SQLite store.
func (m *Manager) Store() *Store { return m.store }

// Roster returns the underlying Coworker blueprint roster.
func (m *Manager) Roster() *Roster { return m.roster }

// SockPath returns the local coworker UDS socket path.
func (m *Manager) SockPath() string { return m.sockPath }

// Start attaches runtime listeners, rehydrates active workrooms, reattaches live
// broker sessions, and marks dead previously-running members as error.
func (m *Manager) Start(ctx context.Context) error {
	m.mu.Lock()
	if ctx != nil {
		if m.cancel != nil {
			m.cancel()
		}
		m.ctx, m.cancel = context.WithCancel(ctx)
	}
	if m.rt != nil && !m.listenersAttached {
		m.listenersAttached = true
		m.rt.AddTurnFinishedListener(m.onRuntimeTurnFinished)
		m.rt.AddContextTelemetryListener(m.onRuntimeContextTelemetry)
		m.rt.AddInteractionRequestedListener(m.onRuntimeInteractionRequested)
		m.rt.AddInteractionResolvedListener(m.onRuntimeInteractionResolved)
		if pl, ok := m.rt.(interface {
			AddPermissionDecisionListener(fn func(key runtime.SessionKey, dec runtime.PermissionDecision))
		}); ok {
			pl.AddPermissionDecisionListener(m.onRuntimePermissionDecision)
		}
	}
	if m.guard != nil {
		m.readOnly = m.guard.Mode() == config.ModeReadOnly
	}
	startScheduler := !m.scheduleLoopStarted && !m.shuttingDown
	if startScheduler {
		m.scheduleLoopStarted = true
		m.wg.Add(2)
	}
	m.mu.Unlock()

	if startScheduler {
		go func() {
			defer m.wg.Done()
			m.scheduleLoop()
		}()
		go func() {
			defer m.wg.Done()
			m.setupIdleReaperLoop()
		}()
	}

	m.hydrateKnownSessions()

	rooms, _, err := m.store.ListWorkrooms("", false)
	if err != nil {
		return fmt.Errorf("rehydrate workrooms: %w", err)
	}
	m.mu.Lock()
	clear(m.activeRoomLead)
	for _, r := range rooms {
		if r.Status == WorkroomStatusActive && strings.TrimSpace(r.LeadCoworkerID) != "" {
			m.activeRoomLead[r.ID] = strings.TrimSpace(r.LeadCoworkerID)
		}
	}
	m.mu.Unlock()

	type pendingFailure struct {
		roomID string
		member protocol.WorkroomMember
		err    error
	}
	type pendingInteractionItem struct {
		key  runtime.SessionKey
		item protocol.PendingInteraction
	}
	type pendingDrain struct {
		roomID     string
		coworkerID string
	}

	keepRoomIDs := make(map[string]bool)
	var (
		failures     []pendingFailure
		interactions []pendingInteractionItem
		drains       []pendingDrain
	)

	// Pass 1: reattach live sessions, reconcile already-finished live turns, and mark
	// dead/orphaned running members as error before emitting any cross-member notifications.
	for _, room := range rooms {
		// Retain token files for all non-archived rooms (active, paused, completed)
		// so resumed rooms never lose their UDS token file across daemon restarts.
		keepRoomIDs[room.ID] = true
		if room.Status != WorkroomStatusActive {
			continue
		}
		for _, member := range room.Members {
			wasActive := member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput
			if member.SessionID == "" || member.SessionAgentType == "" {
				if wasActive {
					errStatus := MemberStatusError
					lastErr := "session process lost after daemon restart"
					fails := member.ConsecutiveFailures + 1
					updated, uerr := m.store.UpdateWorkroomMember(room.ID, member.CoworkerID, MemberPatch{
						Status:              &errStatus,
						LastError:           &lastErr,
						ConsecutiveFailures: &fails,
					})
					if uerr == nil {
						m.emitMemberStatus(room.ID, updated)
						failures = append(failures, pendingFailure{roomID: room.ID, member: updated, err: errors.New(lastErr)})
					}
				}
				continue
			}

			key := runtime.SessionKey{
				AgentType: member.SessionAgentType,
				SessionID: member.SessionID,
			}
			mk := memberKey{roomID: room.ID, coworkerID: member.CoworkerID}

			if m.rt != nil && m.rt.HasLiveSession(member.SessionAgentType, member.SessionID) {
				m.mu.Lock()
				m.sessionIndex[key] = mk
				st := m.ensureMemberStateLocked(mk)
				st.sessionKey = key
				var rehydratedGen uint64
				if wasActive {
					st.inFlight = true
					st.turnDispatched = true
					st.turnGen++
					st.turnStartedAt = m.nowTime()
					rehydratedGen = st.turnGen
				}
				startTurnSeq := st.turnFinishedSeq
				m.mu.Unlock()

				if wasActive {
					primaryDir := primaryWorkspaceDir(room)
					live, liveErr := m.rt.GetSessionLiveState(m.baseCtx(), member.SessionAgentType, member.SessionID, primaryDir, false)
					if liveErr == nil && live != nil && live.Status == "idle" {
						m.mu.Lock()
						shouldReconcile := st.inFlight && st.turnFinishedSeq == startTurnSeq
						if shouldReconcile {
							st.inFlight = false
							st.turnDispatched = false
						}
						m.mu.Unlock()
						if !shouldReconcile {
							continue
						}
						idle := MemberStatusIdle
						zero := 0
						emptyErr := ""
						now := time.Now().Unix()
						if updated, uerr := m.store.UpdateWorkroomMember(room.ID, member.CoworkerID, MemberPatch{
							Status:              &idle,
							LastError:           &emptyErr,
							ConsecutiveFailures: &zero,
							LastActiveAt:        &now,
						}); uerr == nil {
							m.emitMemberStatus(room.ID, updated)
						}
						drains = append(drains, pendingDrain{roomID: room.ID, coworkerID: member.CoworkerID})
						continue
					}
					if liveErr == nil && live != nil && live.Status == "error" {
						m.mu.Lock()
						shouldReconcile := st.inFlight && st.turnFinishedSeq == startTurnSeq
						if shouldReconcile {
							st.inFlight = false
							st.turnDispatched = false
						}
						m.mu.Unlock()
						if !shouldReconcile {
							continue
						}
						errStatus := MemberStatusError
						lastErr := strings.TrimSpace(live.LastError)
						if lastErr == "" {
							lastErr = "session turn failed during daemon restart"
						}
						fails := member.ConsecutiveFailures + 1
						if updated, uerr := m.store.UpdateWorkroomMember(room.ID, member.CoworkerID, MemberPatch{
							Status:              &errStatus,
							LastError:           &lastErr,
							ConsecutiveFailures: &fails,
						}); uerr == nil {
							m.emitMemberStatus(room.ID, updated)
							failures = append(failures, pendingFailure{roomID: room.ID, member: updated, err: errors.New(lastErr)})
						}
						continue
					}
					// Still active after rehydration: protect with stall watchdog too.
					m.startTurnStallWatch(mk, key, rehydratedGen)
				}

				if pending := m.rt.PendingInteractions(member.SessionAgentType, member.SessionID); len(pending) > 0 {
					interactions = append(interactions, pendingInteractionItem{key: key, item: pending[0]})
				}
				continue
			}

			// Broker session is gone: if member was running or waiting_input, mark error and notify Lead/Owner.
			if wasActive {
				errStatus := MemberStatusError
				lastErr := "session process lost after daemon restart"
				fails := member.ConsecutiveFailures + 1
				updated, uerr := m.store.UpdateWorkroomMember(room.ID, member.CoworkerID, MemberPatch{
					Status:              &errStatus,
					LastError:           &lastErr,
					ConsecutiveFailures: &fails,
				})
				if uerr == nil {
					m.emitMemberStatus(room.ID, updated)
					failures = append(failures, pendingFailure{roomID: room.ID, member: updated, err: errors.New(lastErr)})
				}
			}
		}
	}

	m.cleanupStaleRoomTokenFiles(keepRoomIDs)

	// Pass 2: emit pending interaction alerts, failure notifications, and unread drains
	// after all member states are reconciled so notification order is independent of slice order.
	for _, pi := range interactions {
		m.handleInteractionRequested(pi.key, pi.item)
	}
	for _, f := range failures {
		if freshRoom, rerr := m.store.GetWorkroom(f.roomID); rerr == nil {
			m.notifyMemberFailure(freshRoom, f.member, f.err)
		}
	}
	for _, d := range drains {
		if !m.isReadOnly() {
			if freshRoom, rerr := m.store.GetWorkroom(d.roomID); rerr == nil && freshRoom.Status == WorkroomStatusActive {
				if unread, uerr := m.unreadAddressedMessages(freshRoom, d.coworkerID, MaxMessagePageLimit); uerr == nil && len(unread) > 0 {
					m.scheduleDelivery(d.roomID, d.coworkerID, isCoworkerTriggeredBatch(unread))
				}
			}
		}
	}
	return nil
}

// Shutdown cancels internal background work, destroys ephemeral setup sessions,
// and waits for in-flight dispatches to exit.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.shuttingDown = true
	for _, st := range m.members {
		m.stopAutoRotateTimerLocked(st)
		m.stopTurnStallWatchLocked(st)
		m.stopWrapupWatchLocked(st)
	}
	cancel := m.cancel
	m.mu.Unlock()
	m.closeAllSetupSessions()
	if m.draftRunner != nil {
		m.draftRunner.Shutdown()
	}
	if cancel != nil {
		cancel()
	}
	m.wg.Wait()
	m.clearAllEphemeralImages()
}

// DetachShutdown stops local orchestration while immediately closing ephemeral setup sessions.
func (m *Manager) DetachShutdown() {
	m.Shutdown()
}

// OnModeChange reacts immediately to machine control-mode changes ("readonly" vs "control").
// When entering "readonly", all autonomous wakeups freeze immediately and active setup sessions are destroyed.
func (m *Manager) OnModeChange(mode string) {
	isRO := strings.EqualFold(strings.TrimSpace(mode), config.ModeReadOnly)
	m.mu.Lock()
	prev := m.readOnly
	m.readOnly = isRO
	if isRO {
		for _, st := range m.members {
			m.stopAutoRotateTimerLocked(st)
		}
		clear(m.pendingDeliveries)
	}
	m.mu.Unlock()

	if isRO {
		m.closeAllSetupSessions()
	}

	if prev && !isRO {
		// Resuming from readonly -> drain pending deliveries for active rooms.
		rooms, _, err := m.store.ListWorkrooms(WorkroomStatusActive, false)
		if err != nil {
			return
		}
		for _, room := range rooms {
			for _, member := range room.Members {
				if member.Status == MemberStatusIdle {
					m.scheduleDelivery(room.ID, member.CoworkerID, false)
				}
			}
		}
	}
}

func (m *Manager) isReadOnlyLocked() bool {
	if m.readOnly {
		return true
	}
	return m.guard != nil && m.guard.Mode() == config.ModeReadOnly
}

func (m *Manager) isReadOnly() bool {
	m.mu.Lock()
	ro := m.readOnly
	m.mu.Unlock()
	if ro {
		return true
	}
	return m.guard != nil && m.guard.Mode() == config.ModeReadOnly
}

func (m *Manager) ensureMemberStateLocked(mk memberKey) *memberTurnState {
	st, ok := m.members[mk]
	if !ok {
		st = &memberTurnState{}
		m.members[mk] = st
	}
	return st
}
