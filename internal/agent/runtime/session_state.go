package runtime

import (
	"context"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// HasLiveSession reports whether agentType/sessionID is currently tracked as an active runtime session.
func (m *Manager) HasLiveSession(agentType, sessionID string) bool {
	if m == nil {
		return false
	}
	key := SessionKey{AgentType: strings.TrimSpace(agentType), SessionID: strings.TrimSpace(sessionID)}
	if key.AgentType == "" || key.SessionID == "" {
		return false
	}
	m.mu.Lock()
	_, ok := m.sessions[key]
	m.mu.Unlock()
	return ok
}

// GetSessionLiveState returns the live config, status, activity, streaming buffer,
// and pending interactions for warm re-attach. If openIfInactive is true and a native
// driver is available, it opens/resumes the session to discover live model/mode options.
func (m *Manager) GetSessionLiveState(ctx context.Context, agentType, sessionID, projectPath string, openIfInactive bool) (*protocol.SessionLiveState, *protocol.RPCError) {
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	policy := m.policyFor(agentType)

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if ok {
		state := m.snapshotLiveStateLocked(ms)
		m.mu.Unlock()
		return state, nil
	}
	m.mu.Unlock()

	if openIfInactive && projectPath != "" && m.HasNativeDriver(agentType) {
		opened, _, rpcErr := m.ensureOpenSession(ctx, agentType, sessionID, projectPath, ConfigPatch{})
		if rpcErr == nil && opened != nil {
			m.mu.Lock()
			state := m.snapshotLiveStateLocked(opened)
			m.mu.Unlock()
			return state, nil
		}
	}

	// Fallback: return persisted config + catalog models (if available) with runtime_active=false.
	persisted := m.persistedPatch(agentType, sessionID)
	perm := normalizePermissionMode("", policy)
	if persisted.PermissionMode != nil {
		perm = normalizePermissionMode(*persisted.PermissionMode, policy)
	}
	cfg := protocol.SessionConfigState{
		PermissionMode:  perm,
		AllowFullAccess: policy.AllowFullAccess,
		AvailableModels: []protocol.ModelOption{},
		RuntimeActive:   false,
	}
	if persisted.Model != nil {
		cfg.CurrentModel = *persisted.Model
	}
	if persisted.Effort != nil {
		cfg.CurrentEffort = *persisted.Effort
	}
	if persisted.AgentMode != nil {
		cfg.CurrentAgentMode = *persisted.AgentMode
	}
	var fallbackCmds []protocol.SlashCommand
	if m.HasNativeDriver(agentType) {
		if cat, _ := m.ListCatalog(ctx, agentType, projectPath); cat != nil {
			cfg.AvailableModels = cat.Models
			cfg.AvailableEfforts = cat.Efforts
			cfg.AvailableAgentModes = cat.Modes
			if cfg.CurrentModel == "" {
				cfg.CurrentModel = cat.DefaultModel
			}
			if cfg.CurrentEffort == "" {
				cfg.CurrentEffort = cat.DefaultEffort
			}
			if cat.PromptCapabilities != nil {
				cp := *cat.PromptCapabilities
				cfg.PromptCapabilities = &cp
			}
			fallbackCmds = cloneSlashCommands(cat.Commands)
		}
	}
	return &protocol.SessionLiveState{
		AgentType:           agentType,
		SessionID:           sessionID,
		Status:              "idle",
		Config:              cfg,
		PendingInteractions: []protocol.PendingInteraction{},
		AvailableCommands:   fallbackCmds,
	}, nil
}

// HasPendingInteraction reports whether the given runtime session currently holds
// an open pending interaction with interactionID.
func (m *Manager) HasPendingInteraction(agentType, sessionID, interactionID string) bool {
	if m == nil {
		return false
	}
	interactionID = strings.TrimSpace(interactionID)
	if interactionID == "" {
		return false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok || ms == nil {
		return false
	}
	_, exists := ms.pending[interactionID]
	return exists
}

// PendingInteractions returns a snapshot of all currently open pending interactions
// for the given runtime session, preserving their arrival order.
func (m *Manager) PendingInteractions(agentType, sessionID string) []protocol.PendingInteraction {
	if m == nil {
		return nil
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok || ms == nil || len(ms.pendingOrder) == 0 {
		return nil
	}
	out := make([]protocol.PendingInteraction, 0, len(ms.pendingOrder))
	for _, id := range ms.pendingOrder {
		if item, exists := ms.pending[id]; exists {
			out = append(out, item)
		}
	}
	return out
}

// LastTurnOutcome returns the most recent completed TurnOutcome recorded for a runtime session.
func (m *Manager) LastTurnOutcome(agentType, sessionID string) (protocol.TurnOutcome, bool) {
	if m == nil {
		return protocol.TurnOutcome{}, false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok || ms == nil || ms.lastOutcome == nil {
		return protocol.TurnOutcome{}, false
	}
	return *ms.lastOutcome, true
}

// LastCompletedMarkdown returns the sealed assistant Markdown captured from the
// most recent turn of a managed session (or the in-flight active turn if still running).
// Kept strictly in agent-server memory.
func (m *Manager) LastCompletedMarkdown(agentType, sessionID string) string {
	if m == nil {
		return ""
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok || ms == nil {
		return ""
	}
	if ms.activeTurn != nil {
		if md := strings.TrimSpace(ms.activeTurn.joinedMarkdown()); md != "" {
			return md
		}
	}
	return strings.TrimSpace(ms.lastCompletedMarkdown)
}

// FinishBackgroundWakeup seals and completes a synthetic reactive-wakeup turn
// ("wakeup-*") or settles a silent "background_running" projection back to "idle"
// once the underlying adapter leaves its background running state.
func (m *Manager) FinishBackgroundWakeup(agentType, sessionID string) {
	if m == nil {
		return
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	var turnID string
	var emitIdle bool
	var idleEv protocol.SessionLiveUpdateEvent

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok || m.stopping || ms == nil || ms.cancelling || len(ms.pending) > 0 {
		m.mu.Unlock()
		return
	}
	if ms.activeTurn != nil && strings.HasPrefix(ms.activeTurn.turnID, "wakeup-") {
		turnID = ms.activeTurn.turnID
	} else if ms.activeTurn == nil && ms.backgroundRunning && (ms.status == "idle" || ms.status == "") {
		now := m.now()
		ms.backgroundRunning = false
		ms.lastActiveAt = now
		ms.bumpRevision()
		idleEv = m.buildLiveUpdateEventLocked(ms, false, nil)
		idleEv.Activity = &protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: now.Unix()}
		emitIdle = true
	} else {
		m.mu.Unlock()
		return
	}
	m.mu.Unlock()

	if turnID != "" {
		m.handleTurnFinished(key, protocol.TurnOutcome{
			TurnID:     turnID,
			State:      "completed",
			OccurredAt: m.now().Unix(),
		})
		return
	}
	if emitIdle {
		if m.callbacks.OnLiveUpdate != nil {
			m.callbacks.OnLiveUpdate(m.baseCtx, idleEv)
		}
		if m.callbacks.OnSessionUpdated != nil {
			m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
		}
	}
}

func (m *Manager) buildLiveUpdateEventLocked(ms *managedSession, resetStream bool, outcome *protocol.TurnOutcome) protocol.SessionLiveUpdateEvent {
	var act *protocol.LiveActivity
	if ms.activity != nil {
		cp := *ms.activity
		act = &cp
	}
	ev := protocol.SessionLiveUpdateEvent{
		MachineID:                  m.cfg.MachineID,
		AgentType:                  ms.key.AgentType,
		SessionID:                  ms.key.SessionID,
		Activity:                   act,
		ResetStream:                resetStream,
		LiveRevision:               ms.liveRevision,
		Status:                     ms.liveEventStatusLocked(),
		UnpersistedPartialSegments: cloneLiveSegments(ms.unpersistedPartialSegments),
	}
	if ms.activeTurn != nil {
		ev.TurnID = ms.activeTurn.turnID
		ev.TurnBaseSeq = ms.activeTurn.turnBaseSeq
		ev.LiveSegments = ms.activeTurn.cloneSegments()
		ev.StreamTruncated = ms.activeTurn.truncated
		ev.StreamDegraded = ms.activeTurn.degraded
		ev.StreamDegradedReason = ms.activeTurn.degradedReason
	}
	if outcome != nil {
		cp := *outcome
		ev.Outcome = &cp
	}
	return ev
}

func (m *Manager) snapshotLiveStateLocked(ms *managedSession) *protocol.SessionLiveState {
	pending := make([]protocol.PendingInteraction, 0, len(ms.pendingOrder))
	for _, id := range ms.pendingOrder {
		if item, ok := ms.pending[id]; ok {
			pending = append(pending, item)
		}
	}
	var act *protocol.LiveActivity
	if ms.activity != nil {
		cp := *ms.activity
		act = &cp
	}
	state := &protocol.SessionLiveState{
		AgentType:                  ms.key.AgentType,
		SessionID:                  ms.key.SessionID,
		Status:                     ms.liveEventStatusLocked(),
		Config:                     ms.config,
		Activity:                   act,
		PendingInteractions:        pending,
		AvailableCommands:          cloneSlashCommands(ms.commands),
		LastError:                  ms.lastError,
		LastErrorAt:                ms.lastErrorAt,
		LiveRevision:               ms.liveRevision,
		UnpersistedPartialSegments: cloneLiveSegments(ms.unpersistedPartialSegments),
	}
	if ms.activeTurn != nil {
		state.TurnID = ms.activeTurn.turnID
		state.TurnBaseSeq = ms.activeTurn.turnBaseSeq
		state.LiveSegments = ms.activeTurn.cloneSegments()
		state.StreamTruncated = ms.activeTurn.truncated
		state.StreamDegraded = ms.activeTurn.degraded
		state.StreamDegradedReason = ms.activeTurn.degradedReason
	}
	if ms.lastOutcome != nil {
		cp := *ms.lastOutcome
		state.LastOutcome = &cp
	}
	return state
}

// OverlaySummary returns live runtime status, config, and pending interaction counts for a session.
func (m *Manager) OverlaySummary(agentType, sessionID string) (SessionOverlay, bool) {
	if m == nil {
		return SessionOverlay{}, false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok {
		return SessionOverlay{}, false
	}
	status := ms.status
	if len(ms.pending) > 0 {
		status = "waiting_input"
	} else if status == "" {
		status = "idle"
	}
	var lastActivityAt int64
	if ms.activity != nil && ms.activity.UpdatedAt > 0 {
		lastActivityAt = ms.activity.UpdatedAt
	} else if !ms.lastActiveAt.IsZero() {
		lastActivityAt = ms.lastActiveAt.Unix()
	}
	return SessionOverlay{
		RuntimeActive:           true,
		Status:                  status,
		HasExecutedTurn:         ms.hasExecutedTurn,
		PermissionMode:          ms.config.PermissionMode,
		Model:                   ms.config.CurrentModel,
		Effort:                  ms.config.CurrentEffort,
		AgentMode:               ms.config.CurrentAgentMode,
		PendingInteractionCount: len(ms.pending),
		LastActivityAt:          lastActivityAt,
		LastTurnStartedAt:       ms.lastTurnStartedAt,
		LastError:               ms.lastError,
		LastErrorAt:             ms.lastErrorAt,
	}, true
}

// IsSessionWaitingInput reports whether a session currently has unanswered blocking interactions.
func (m *Manager) IsSessionWaitingInput(agentType, sessionID string) bool {
	if m == nil {
		return false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok {
		return false
	}
	return ms.status == "waiting_input" || len(ms.pending) > 0
}

// ActiveTurnOwnership reports whether the native runtime currently owns live assistant
// streaming output for (agentType, sessionID). When active && suppressMidTurnAssistant
// (true whenever the active turn is healthy: not degraded and not truncated), watcher's
// ReadMessages suppresses uncommitted mid-turn assistant messages with seq > turnBaseSeq.
func (m *Manager) ActiveTurnOwnership(agentType, sessionID string) (active bool, turnBaseSeq int64, suppressMidTurnAssistant bool) {
	if m == nil {
		return false, 0, false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok || ms == nil || ms.activeTurn == nil {
		return false, 0, false
	}
	if ms.cancelling || (ms.status != "running" && ms.status != "waiting_input") {
		return false, 0, false
	}
	healthy := !ms.activeTurn.degraded && !ms.activeTurn.truncated
	return true, ms.activeTurn.turnBaseSeq, healthy
}

// IsSessionBusy reports whether a session has an active turn or pending interaction in the native runtime.
func (m *Manager) IsSessionBusy(agentType, sessionID string) bool {
	if m == nil {
		return false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok {
		return false
	}
	return ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0
}

// SessionProjectPath returns the recorded projectPath (working directory) for a
// managed session, or "" if the session is unknown. CreateSession registers
// ms.projectPath before starting the first turn, allowing callers to identify
// internal sessions even during the CreateSession startup window.
func (m *Manager) SessionProjectPath(agentType, sessionID string) string {
	if m == nil {
		return ""
	}
	key := SessionKey{
		AgentType: strings.TrimSpace(agentType),
		SessionID: strings.TrimSpace(sessionID),
	}
	if key.AgentType == "" || key.SessionID == "" {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok || ms == nil {
		return ""
	}
	return ms.projectPath
}

// TurnFinishedSeq returns a monotonic counter incremented under m.mu each time a
// session transitions out of busy in handleTurnFinished before listeners run.
func (m *Manager) TurnFinishedSeq(agentType, sessionID string) uint64 {
	if m == nil {
		return 0
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	m.mu.Lock()
	defer m.mu.Unlock()
	ms, ok := m.sessions[key]
	if !ok {
		return 0
	}
	return ms.turnFinishedSeq
}

// RunningProjectPaths returns the project paths of all sessions currently running
// or awaiting input in the native runtime.
func (m *Manager) RunningProjectPaths() []string {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var paths []string
	seen := make(map[string]struct{})
	for _, ms := range m.sessions {
		if ms == nil || ms.projectPath == "" {
			continue
		}
		if ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0 {
			clean := filepath.Clean(ms.projectPath)
			if _, ok := seen[clean]; !ok {
				seen[clean] = struct{}{}
				paths = append(paths, clean)
			}
		}
	}
	return paths
}

// ClearSessionError clears terminal error state on an open runtime session,
// transitioning status from "error" to "idle" and clearing lastError, lastErrorAt,
// and any error LiveActivity. Active "running" or "waiting_input" sessions are
// never interrupted or modified. Returns the previous lastErrorAt (if any) and
// whether error state was cleared.
func (m *Manager) ClearSessionError(ctx context.Context, agentType, sessionID string) (int64, bool) {
	if m == nil {
		return 0, false
	}
	key := SessionKey{AgentType: agentType, SessionID: sessionID}
	var prevErrAt int64
	var cleared bool
	var emitLive bool
	var liveEv protocol.SessionLiveUpdateEvent
	nowUnix := m.now().Unix()

	m.mu.Lock()
	if ms, ok := m.sessions[key]; ok && ms != nil {
		if ms.status != "running" && ms.status != "waiting_input" && len(ms.pending) == 0 {
			hadErrActivity := ms.activity != nil && ms.activity.Phase == "error"
			hadPartial := len(ms.unpersistedPartialSegments) > 0
			if ms.status == "error" || ms.lastError != "" || ms.lastErrorAt > 0 || hadErrActivity || hadPartial {
				prevErrAt = ms.lastErrorAt
				if ms.status == "error" {
					ms.status = "idle"
				}
				ms.lastError = ""
				ms.lastErrorAt = 0
				ms.unpersistedPartialSegments = nil
				if hadErrActivity {
					ms.activity = nil
				}
				emitLive = hadErrActivity || hadPartial
				ms.bumpRevision()
				if emitLive {
					liveEv = m.buildLiveUpdateEventLocked(ms, false, ms.lastOutcome)
					liveEv.Activity = &protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: nowUnix}
				}
				cleared = true
			}
		}
	}
	stopping := m.stopping
	m.mu.Unlock()

	if emitLive && !stopping && m.callbacks.OnLiveUpdate != nil {
		evCtx := ctx
		if evCtx == nil {
			evCtx = m.baseCtx
		}
		m.callbacks.OnLiveUpdate(evCtx, liveEv)
	}
	return prevErrAt, cleared
}
