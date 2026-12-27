package runtime

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// EnsureSession opens or resumes a native session and returns an error if the driver fails.
func (m *Manager) EnsureSession(ctx context.Context, agentType, sessionID, projectPath string) (*protocol.SessionConfigState, *protocol.RPCError) {
	ms, _, rpcErr := m.ensureOpenSession(ctx, agentType, sessionID, projectPath, ConfigPatch{})
	if rpcErr != nil {
		return nil, rpcErr
	}
	m.mu.Lock()
	cfg := ms.config
	m.mu.Unlock()
	return &cfg, nil
}

func (m *Manager) ensureOpenSession(ctx context.Context, agentType, sessionID, projectPath string, patch ConfigPatch) (*managedSession, Driver, *protocol.RPCError) {
	if !m.HasNativeDriver(agentType) {
		return nil, nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "native interactive runtime unavailable for " + agentType}
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	policy := m.policyFor(agentType)

	// Single-flight open per SessionKey to prevent duplicate resume RPCs/leaks.
	for {
		m.mu.Lock()
		if existing, ok := m.sessions[key]; ok {
			existing.lastActiveAt = m.now()
			d := m.drivers[agentType]
			m.mu.Unlock()
			return existing, d, nil
		}
		if waitCh, inFlight := m.opening[key]; inFlight {
			m.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return nil, nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: ctx.Err().Error()}
			}
		}
		waitCh := make(chan struct{})
		m.opening[key] = waitCh
		d := m.drivers[agentType]
		m.mu.Unlock()

		defer func() {
			m.mu.Lock()
			if ch, ok := m.opening[key]; ok && ch == waitCh {
				delete(m.opening, key)
				close(waitCh)
			}
			m.mu.Unlock()
		}()

		merged := mergePatches(m.persistedPatch(agentType, sessionID), patch)
		if merged.PermissionMode != nil && strings.EqualFold(strings.TrimSpace(*merged.PermissionMode), protocol.PermissionModeFullAccess) && !policy.AllowFullAccess {
			def := protocol.PermissionModeDefault
			merged.PermissionMode = &def
		}
		// Re-validate persisted model and agent_mode against current local policy (in case admin tightened rules).
		if merged.Model != nil && m.validatePatch(agentType, ConfigPatch{Model: merged.Model}) != nil {
			merged.Model = nil
		}
		if merged.Effort != nil && m.validatePatch(agentType, ConfigPatch{Effort: merged.Effort}) != nil {
			merged.Effort = nil
		}
		if merged.AgentMode != nil && m.validatePatch(agentType, ConfigPatch{PermissionMode: merged.PermissionMode, AgentMode: merged.AgentMode}) != nil {
			merged.AgentMode = nil
		}

		appDataDir := m.lookupSessionAppDataDir(agentType, sessionID)
		snap, err := d.OpenSession(ctx, OpenSessionRequest{
			AgentType:    agentType,
			SessionID:    sessionID,
			ProjectPath:  projectPath,
			AppDataDir:   appDataDir,
			CreateNew:    false,
			UseBotBroker: merged.UseBotBroker,
			Patch:        merged,
			Policy:       policy,
		})
		if err != nil {
			return nil, nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}

		cfg := m.normalizeSessionConfig(agentType, snap.Config, policy)
		cfg.RuntimeActive = true

		m.mu.Lock()
		status := "idle"
		if snap.Running {
			status = "running"
		}
		ms := &managedSession{
			key:          key,
			projectPath:  projectPath,
			appDataDir:   appDataDir,
			useBotBroker: merged.UseBotBroker,
			config:       cfg,
			commands:     cloneSlashCommands(snap.Commands),
			status:       status,
			pending:      make(map[string]protocol.PendingInteraction),
			resolving:    make(map[string]bool),
			lastActiveAt: m.now(),
		}
		m.sessions[key] = ms
		m.mu.Unlock()
		m.evictLRUProcesses(ctx, &key)
		return ms, d, nil
	}
}

// CreateSession opens a brand-new native interactive session and sends its initial prompt.
func (m *Manager) CreateSession(ctx context.Context, agentType, projectPath string, input PromptInput, patch ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError) {
	if !input.HasContent() {
		return "", nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "prompt text or attachments required"}
	}
	if rpcErr := m.validatePatch(agentType, patch); rpcErr != nil {
		return "", nil, rpcErr
	}
	if !m.HasNativeDriver(agentType) {
		return "", nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "native interactive runtime unavailable for " + agentType}
	}
	policy := m.policyFor(agentType)
	m.mu.Lock()
	d := m.drivers[agentType]
	m.mu.Unlock()

	snap, err := d.OpenSession(ctx, OpenSessionRequest{
		AgentType:    agentType,
		ProjectPath:  projectPath,
		CreateNew:    true,
		UseBotBroker: patch.UseBotBroker,
		Patch:        patch,
		Policy:       policy,
	})
	if err != nil {
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	sessionID := strings.TrimSpace(snap.SessionID)
	if sessionID == "" {
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "driver returned empty session_id"}
	}

	cfg := m.normalizeSessionConfig(agentType, snap.Config, policy)
	cfg.RuntimeActive = true
	key := SessionKey{AgentType: agentType, SessionID: sessionID}

	baseSeq, _ := m.lookupSessionSeqWatermark(key)
	createNow := m.now()
	m.mu.Lock()
	ms := &managedSession{
		key:               key,
		projectPath:       projectPath,
		useBotBroker:      patch.UseBotBroker,
		config:            cfg,
		commands:          cloneSlashCommands(snap.Commands),
		status:            "running",
		hasExecutedTurn:   true,
		lastTurnStartedAt: createNow.Unix(),
		liveRevision:      1,
		activeTurn:        newActiveTurnState("", baseSeq),
		pending:           make(map[string]protocol.PendingInteraction),
		resolving:         make(map[string]bool),
		lastActiveAt:      createNow,
		activity: &protocol.LiveActivity{
			Phase:     "thinking",
			Label:     "Starting...",
			UpdatedAt: createNow.Unix(),
		},
	}
	m.sessions[key] = ms
	m.mu.Unlock()

	effectivePersist := normalizedPersistPatch(patch, cfg, true)
	m.persistConfig(agentType, sessionID, effectivePersist)
	m.evictLRUProcesses(ctx, &key)

	if err := d.SendPrompt(ctx, sessionID, input, &patch, policy); err != nil {
		m.mu.Lock()
		if cur, ok := m.sessions[key]; ok {
			cur.stopTimersLocked()
			delete(m.sessions, key)
		}
		m.mu.Unlock()
		closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = d.CloseSession(closeCtx, sessionID)
		cancel()
		var rpcErr *protocol.RPCError
		if errors.As(err, &rpcErr) && rpcErr != nil {
			return "", nil, rpcErr
		}
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
	}
	return sessionID, &cfg, nil
}

// CloseSession cleanly closes an open native session and removes it from the runtime pool.
func (m *Manager) CloseSession(ctx context.Context, agentType, sessionID string) {
	d, ok := m.drivers[agentType]
	if !ok {
		return
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	if ms, exists := m.sessions[key]; exists {
		ms.stopTimersLocked()
		delete(m.sessions, key)
	}
	m.mu.Unlock()
	closeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_ = d.CloseSession(closeCtx, sessionID)
}

// OpenNewEmptySession opens a fresh interactive session without immediately sending a prompt.
// Used by ACP lazy in-place rebind and mid-history seeded forks.
func (m *Manager) OpenNewEmptySession(ctx context.Context, agentType, projectPath string, patch ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError) {
	if rpcErr := m.validatePatch(agentType, patch); rpcErr != nil {
		return "", nil, rpcErr
	}
	d, ok := m.drivers[agentType]
	if !ok {
		return "", nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "native runtime not registered for " + agentType}
	}
	policy := m.policyFor(agentType)
	if !d.Available(policy) {
		return "", nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "cli binary not available for " + agentType}
	}
	if patch.PermissionMode == nil {
		defPerm := normalizePermissionMode("", policy)
		patch.PermissionMode = &defPerm
	}
	snap, err := d.OpenSession(ctx, OpenSessionRequest{
		AgentType:    agentType,
		ProjectPath:  projectPath,
		CreateNew:    true,
		UseBotBroker: patch.UseBotBroker,
		Patch:        patch,
		Policy:       policy,
	})
	if err != nil {
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	sessionID := strings.TrimSpace(snap.SessionID)
	if sessionID == "" {
		return "", nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "driver returned empty session id"}
	}
	cfg := m.normalizeSessionConfig(agentType, snap.Config, policy)
	cfg.RuntimeActive = true

	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	m.sessions[key] = &managedSession{
		key:          key,
		projectPath:  projectPath,
		useBotBroker: patch.UseBotBroker,
		config:       cfg,
		commands:     cloneSlashCommands(snap.Commands),
		status:       "idle",
		pending:      make(map[string]protocol.PendingInteraction),
		resolving:    make(map[string]bool),
		lastActiveAt: m.now(),
	}
	m.mu.Unlock()

	m.persistConfig(agentType, sessionID, normalizedPersistPatch(patch, cfg, false))
	m.evictLRUProcesses(ctx, &key)
	return sessionID, &cfg, nil
}

// RevertSession invokes native in-place history truncation on drivers implementing RevertableDriver.
func (m *Manager) RevertSession(ctx context.Context, agentType, sessionID, projectPath, beforeTurnID string, userTurnIndex int) *protocol.RPCError {
	d, ok := m.drivers[agentType]
	if !ok {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "native runtime not registered for " + agentType}
	}
	rd, ok := d.(RevertableDriver)
	if !ok {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: agentType + " does not support native session revert"}
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	if cur, exists := m.sessions[key]; exists {
		if cur.status == "running" || cur.status == "waiting_input" || len(cur.pending) > 0 {
			m.mu.Unlock()
			return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "cannot revert while session is running or awaiting input"}
		}
	}
	m.mu.Unlock()

	policy := m.policyFor(agentType)
	if err := rd.RevertSession(ctx, sessionID, projectPath, beforeTurnID, userTurnIndex, policy); err != nil {
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	m.mu.Lock()
	if cur, exists := m.sessions[key]; exists {
		cur.stopTimersLocked()
		cur.status = "idle"
		cur.cancelling = false
		cur.backgroundRunning = false
		cur.activity = nil
		cur.lastError = ""
		cur.lastErrorAt = 0
		cur.activeTurn = nil
		cur.lastOutcome = nil
		cur.unpersistedPartialSegments = nil
		cur.bumpRevision()
		cur.lastActiveAt = m.now()
	}
	m.mu.Unlock()
	return nil
}

// ForkSession invokes native ForkableDriver (`thread/fork` or ACP `session/fork`).
// When midHistory is true and the driver does not support mid-history native forking,
// it returns ("", false, nil) so the caller can fall back to a context-seeded fork.
func (m *Manager) ForkSession(ctx context.Context, agentType, sessionID, projectPath, lastTurnID string, userTurnIndex int, midHistory bool) (string, bool, *protocol.RPCError) {
	d, ok := m.drivers[agentType]
	if !ok {
		return "", false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "native runtime not registered for " + agentType}
	}
	fd, ok := d.(ForkableDriver)
	if !ok {
		return "", false, nil
	}
	if midHistory && !fd.SupportsMidHistoryFork() {
		return "", false, nil
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	if cur, exists := m.sessions[key]; exists {
		if cur.status == "running" || cur.status == "waiting_input" || len(cur.pending) > 0 {
			m.mu.Unlock()
			return "", false, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "cannot fork while session is running or awaiting input"}
		}
	}
	m.mu.Unlock()

	policy := m.policyFor(agentType)
	newID, err := fd.ForkSession(ctx, sessionID, projectPath, lastTurnID, userTurnIndex, policy)
	if err != nil {
		return "", false, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	return newID, true, nil
}

// SendPrompt dispatches a user prompt to an existing session via its native driver.
func (m *Manager) SendPrompt(ctx context.Context, agentType, sessionID, projectPath string, input PromptInput, patch ConfigPatch) *protocol.RPCError {
	if !input.HasContent() {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "prompt text or attachments required"}
	}
	if rpcErr := m.validatePatch(agentType, patch); rpcErr != nil {
		return rpcErr
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}

	m.mu.Lock()
	if cur, ok := m.sessions[key]; ok {
		if cur.status == "waiting_input" || len(cur.pending) > 0 {
			m.mu.Unlock()
			return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is waiting for interaction response; answer or abort first"}
		}
		if cur.status == "running" {
			m.mu.Unlock()
			return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is currently running"}
		}
	}
	m.mu.Unlock()

	policy := m.policyFor(agentType)
	var (
		ms                    *managedSession
		d                     Driver
		prevTurnStartedAt     int64
		prevBackgroundRunning bool
		startEv               protocol.SessionLiveUpdateEvent
	)
	for attempt := 0; attempt < 5; attempt++ {
		var rpcErr *protocol.RPCError
		ms, d, rpcErr = m.ensureOpenSession(ctx, agentType, sessionID, projectPath, patch)
		if rpcErr != nil {
			return rpcErr
		}

		if !patch.IsEmpty() {
			updatedCfg, err := d.UpdateConfig(ctx, sessionID, patch, policy)
			if err != nil {
				m.mu.Lock()
				evicted := m.sessions[key] != ms
				m.mu.Unlock()
				if evicted && attempt < 4 {
					continue
				}
				return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
			}
			effectivePersist := patch
			if updatedCfg != nil {
				norm := m.normalizeSessionConfig(agentType, *updatedCfg, policy)
				norm.RuntimeActive = true
				m.mu.Lock()
				if m.sessions[key] == ms {
					ms.config = norm
				}
				m.mu.Unlock()
				effectivePersist = normalizedPersistPatch(patch, norm, false)
			}
			m.persistConfig(agentType, sessionID, effectivePersist)
		}

		baseSeq, _ := m.lookupSessionSeqWatermark(key)
		m.mu.Lock()
		if cur, ok := m.sessions[key]; !ok || cur != ms {
			// Session was concurrently evicted (e.g. LRU or idle eviction) between
			// ensureOpenSession and turn start; retry so ensureOpenSession waits on
			// any eviction barrier and transparently cold-reopens with full policy checks.
			m.mu.Unlock()
			if attempt < 4 {
				continue
			}
			return &protocol.RPCError{Code: protocol.ErrInternal, Message: "session was evicted before prompt dispatch"}
		}
		if ms.status == "waiting_input" || len(ms.pending) > 0 {
			m.mu.Unlock()
			return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is waiting for interaction response; answer or abort first"}
		}
		if ms.status == "running" {
			m.mu.Unlock()
			return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is currently running"}
		}
		sendNow := m.now()
		prevTurnStartedAt = ms.lastTurnStartedAt
		prevBackgroundRunning = ms.backgroundRunning
		ms.status = "running"
		ms.cancelling = false
		ms.hasExecutedTurn = true
		ms.lastTurnStartedAt = sendNow.Unix()
		ms.lastError = ""
		ms.lastErrorAt = 0
		ms.startTurnLocked("", baseSeq)
		ms.lastActiveAt = sendNow
		ms.activity = &protocol.LiveActivity{
			Phase:     "thinking",
			Label:     "Thinking...",
			UpdatedAt: sendNow.Unix(),
		}
		ms.bumpRevision()
		startEv = m.buildLiveUpdateEventLocked(ms, true, nil)
		m.mu.Unlock()
		break
	}

	if err := d.SendPrompt(ctx, sessionID, input, &patch, policy); err != nil {
		var rpcErr *protocol.RPCError
		isBadReq := errors.As(err, &rpcErr) && rpcErr != nil && rpcErr.Code == protocol.ErrBadRequest
		var errMsg string
		var errAt int64
		var errEv protocol.SessionLiveUpdateEvent
		m.mu.Lock()
		ms.stopTimersLocked()
		ms.activeTurn = nil
		if isBadReq {
			ms.status = "idle"
			ms.lastTurnStartedAt = prevTurnStartedAt
			ms.backgroundRunning = prevBackgroundRunning
			ms.lastError = ""
			ms.lastErrorAt = 0
		} else {
			ms.status = "error"
			errMsg = protocol.SanitizeErrorSummary(err.Error())
			if errMsg == "" {
				errMsg = "Failed to send prompt"
			}
			errAt = m.now().Unix()
			ms.lastError = errMsg
			ms.lastErrorAt = errAt
			oc := protocol.TurnOutcome{
				State:      "error",
				Error:      errMsg,
				OccurredAt: errAt,
			}
			ms.lastOutcome = &oc
		}
		ms.cancelling = false
		ms.activity = nil
		ms.bumpRevision()
		if !isBadReq {
			errEv = m.buildLiveUpdateEventLocked(ms, true, ms.lastOutcome)
			errEv.Activity = &protocol.LiveActivity{Phase: "error", Label: errMsg, UpdatedAt: errAt}
		}
		m.mu.Unlock()
		if !isBadReq {
			if m.callbacks.OnLiveUpdate != nil {
				m.callbacks.OnLiveUpdate(ctx, errEv)
			}
			if m.callbacks.OnSessionUpdated != nil {
				m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
			}
		}
		if errors.As(err, &rpcErr) && rpcErr != nil {
			return rpcErr
		}
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
	}
	if m.callbacks.OnLiveUpdate != nil {
		emitStart := false
		m.mu.Lock()
		if !m.stopping {
			if cur, ok := m.sessions[key]; ok && cur == ms && cur.liveRevision == startEv.LiveRevision {
				emitStart = true
			}
		}
		m.mu.Unlock()
		if emitStart {
			m.callbacks.OnLiveUpdate(ctx, startEv)
		}
	}
	return nil
}

// SetSessionConfig updates a session's permission_mode, model, effort, or agent_mode live without restart.
func (m *Manager) SetSessionConfig(ctx context.Context, agentType, sessionID, projectPath string, patch ConfigPatch) (*protocol.SessionConfigState, *protocol.RPCError) {
	if rpcErr := m.validatePatch(agentType, patch); rpcErr != nil {
		return nil, rpcErr
	}
	policy := m.policyFor(agentType)

	if !m.HasNativeDriver(agentType) {
		m.persistConfig(agentType, sessionID, patch)
		state, rpcErr := m.GetSessionLiveState(ctx, agentType, sessionID, projectPath, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if m.callbacks.OnSessionUpdated != nil {
			m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
		}
		return &state.Config, nil
	}

	ms, d, rpcErr := m.ensureOpenSession(ctx, agentType, sessionID, projectPath, patch)
	if rpcErr != nil {
		return nil, rpcErr
	}

	updatedCfg, err := d.UpdateConfig(ctx, sessionID, patch, policy)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	var norm protocol.SessionConfigState
	m.mu.Lock()
	if updatedCfg != nil {
		norm = m.normalizeSessionConfig(agentType, *updatedCfg, policy)
	} else {
		norm = m.normalizeSessionConfig(agentType, ms.config, policy)
	}
	norm.RuntimeActive = true
	ms.config = norm
	ms.lastActiveAt = m.now()
	m.mu.Unlock()

	m.persistConfig(agentType, sessionID, normalizedPersistPatch(patch, norm, false))
	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
	}
	return &norm, nil
}

// RespondInteraction resolves a pending approval or ask_user_question interaction atomically.
func (m *Manager) RespondInteraction(ctx context.Context, agentType, sessionID string, resp InteractionResponse) *protocol.RPCError {
	resp.InteractionID = strings.TrimSpace(resp.InteractionID)
	if resp.InteractionID == "" {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "interaction_id is required"}
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok {
		m.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: "no active runtime session"}
	}
	if _, exists := ms.pending[resp.InteractionID]; !exists || ms.resolving[resp.InteractionID] {
		m.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: "interaction already resolved or expired"}
	}
	ms.resolving[resp.InteractionID] = true
	d := m.drivers[agentType]
	m.mu.Unlock()

	if err := d.RespondInteraction(ctx, sessionID, resp); err != nil {
		m.mu.Lock()
		delete(ms.resolving, resp.InteractionID)
		m.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	m.markInteractionResolved(ctx, key, resp.InteractionID)
	return nil
}

// CancelTurn aborts an active turn and clears any pending interactions on that session.
func (m *Manager) CancelTurn(ctx context.Context, agentType, sessionID string) *protocol.RPCError {
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	now := m.now()
	nowUnix := now.Unix()
	var d Driver
	var pendingIDs []string
	var liveEv protocol.SessionLiveUpdateEvent
	var rev uint64
	var liveStatus string

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok {
		m.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: "no active runtime session"}
	}
	d = m.drivers[agentType]
	pendingIDs = append([]string(nil), ms.pendingOrder...)
	ms.pendingOrder = nil
	ms.pending = make(map[string]protocol.PendingInteraction)
	ms.resolving = make(map[string]bool)
	ms.activity = nil
	ms.lastError = ""
	ms.lastErrorAt = 0
	ms.unpersistedPartialSegments = nil
	ms.backgroundRunning = false
	ms.stopTimersLocked()
	ms.streamDirty = false
	var activeTurnID string
	if ms.activeTurn != nil {
		activeTurnID = ms.activeTurn.turnID
		ms.activeTurn.sealAllSegments(nowUnix)
		ms.activeTurn = nil
	}
	var startWatchdog bool
	var cancelGen uint64
	if ms.status == "waiting_input" {
		ms.status = "idle"
		ms.cancelling = false
		oc := protocol.TurnOutcome{
			TurnID:     activeTurnID,
			State:      "cancelled",
			StopReason: "cancelled",
			OccurredAt: nowUnix,
		}
		ms.lastOutcome = &oc
	} else if ms.status == "running" {
		ms.cancelling = true
		ms.cancelGen++
		cancelGen = ms.cancelGen
		startWatchdog = true
	}
	rev = ms.bumpRevision()
	liveStatus = ms.liveEventStatusLocked()
	ms.lastActiveAt = now
	liveEv = m.buildLiveUpdateEventLocked(ms, true, ms.lastOutcome)
	liveEv.Activity = &protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: nowUnix}
	if startWatchdog && !m.stopping {
		timeout := m.cancelGraceTimeout
		if timeout <= 0 {
			timeout = defaultCancelGraceTimeout
		}
		ms.cancelTimer = time.AfterFunc(timeout, func() {
			m.onCancelWatchdogFired(key, activeTurnID, cancelGen)
		})
	}
	m.mu.Unlock()

	for _, id := range pendingIDs {
		if m.callbacks.OnInteractionResolved != nil {
			m.callbacks.OnInteractionResolved(ctx, protocol.InteractionResolvedEvent{
				MachineID:     m.cfg.MachineID,
				AgentType:     agentType,
				SessionID:     sessionID,
				InteractionID: id,
				LiveRevision:  rev,
				Status:        liveStatus,
			})
		}
		m.notifyInteractionResolvedListeners(key, id)
	}
	if m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(ctx, liveEv)
	}

	if err := d.CancelTurn(ctx, sessionID); err != nil {
		var emitErrReset bool
		var errResetEv protocol.SessionLiveUpdateEvent
		m.mu.Lock()
		if cur, exists := m.sessions[key]; exists {
			if cur.cancelTimer != nil {
				cur.cancelTimer.Stop()
				cur.cancelTimer = nil
			}
			cur.status = "idle"
			cur.cancelling = false
			cur.backgroundRunning = false
			cur.bumpRevision()
			errResetEv = m.buildLiveUpdateEventLocked(cur, true, cur.lastOutcome)
			errResetEv.Activity = &protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: m.now().Unix()}
			emitErrReset = true
		}
		m.mu.Unlock()
		if emitErrReset && m.callbacks.OnLiveUpdate != nil {
			m.callbacks.OnLiveUpdate(ctx, errResetEv)
		}
		if m.callbacks.OnSessionUpdated != nil {
			m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
		}
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(ctx, agentType, sessionID)
	}
	return nil
}

func (m *Manager) onCancelWatchdogFired(key SessionKey, turnID string, expectedGen uint64) {
	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok || m.stopping || !ms.cancelling || ms.cancelGen != expectedGen {
		m.mu.Unlock()
		return
	}
	ms.cancelTimer = nil
	m.mu.Unlock()

	m.handleTurnFinished(key, protocol.TurnOutcome{
		TurnID:     turnID,
		State:      "cancelled",
		StopReason: "cancel_timeout",
		OccurredAt: m.now().Unix(),
	})
}
