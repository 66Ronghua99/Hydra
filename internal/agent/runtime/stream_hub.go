package runtime

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) handleAutoApproved(key SessionKey, title, optionID string) {
	if m.callbacks.Audit != nil {
		m.callbacks.Audit("runtime_auto_approve", "ok", fmt.Sprintf("agent=%s session=%s option=%s tool=%q", key.AgentType, key.SessionID, optionID, title))
	}
}

func (m *Manager) handlePermissionDecision(key SessionKey, dec PermissionDecision) {
	if m.callbacks.Audit != nil {
		m.callbacks.Audit("runtime_permission_decision", dec.Verdict, fmt.Sprintf("agent=%s session=%s tool=%q kind=%s option=%s reason=%q", key.AgentType, key.SessionID, dec.ToolTitle, dec.ToolKind, dec.OptionID, dec.Reason))
	}
	m.listenersMu.RLock()
	listeners := make([]func(SessionKey, PermissionDecision), len(m.permissionDecisionListeners))
	copy(listeners, m.permissionDecisionListeners)
	m.listenersMu.RUnlock()
	for _, fn := range listeners {
		fn(key, dec)
	}
}

// --- Driver callbacks ---

func (m *Manager) handleConfigChanged(key SessionKey, cfg protocol.SessionConfigState) {
	policy := m.policyFor(key.AgentType)
	norm := m.normalizeSessionConfig(key.AgentType, cfg, policy)
	norm.RuntimeActive = true
	m.mu.Lock()
	if ms, ok := m.sessions[key]; ok {
		ms.config = norm
		ms.lastActiveAt = m.now()
	}
	m.mu.Unlock()
	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
	}
}

func (m *Manager) handleCommandsChanged(key SessionKey, commands []protocol.SlashCommand) {
	copied := cloneSlashCommands(commands)
	var emit bool
	var rev uint64
	var status string
	m.mu.Lock()
	sessProj := ""
	if ms, ok := m.sessions[key]; ok {
		ms.commands = copied
		ms.lastActiveAt = m.now()
		if p := strings.TrimSpace(ms.projectPath); p != "" {
			sessProj = filepath.Clean(p)
		}
		rev = ms.bumpRevision()
		status = ms.liveEventStatusLocked()
		emit = true
	}
	// Refresh matching catalog cache entries (global or same project) without cross-contaminating other projects.
	for ck, entry := range m.catalogCache {
		if ck.agentType == key.AgentType && (ck.projectPath == "" || ck.projectPath == sessProj) && entry.catalog != nil && len(copied) > 0 {
			updated := cloneCLICatalog(entry.catalog)
			updated.Commands = cloneSlashCommands(copied)
			m.catalogCache[ck] = catalogCacheEntry{catalog: updated, fetchedAt: entry.fetchedAt}
		}
	}
	m.mu.Unlock()

	if emit && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, protocol.SessionLiveUpdateEvent{
			MachineID:         m.cfg.MachineID,
			AgentType:         key.AgentType,
			SessionID:         key.SessionID,
			AvailableCommands: cloneSlashCommands(copied),
			LiveRevision:      rev,
			Status:            status,
		})
	}
}

func (ms *managedSession) suppressLiveUpdates() bool {
	return ms == nil || ms.cancelling || ms.status == "idle" || ms.status == "" || ms.status == "error"
}

func (m *Manager) handleActivity(key SessionKey, act protocol.LiveActivity) {
	now := m.now()
	if act.UpdatedAt == 0 {
		act.UpdatedAt = now.Unix()
	}
	var emit bool
	var promoted bool
	var ev protocol.SessionLiveUpdateEvent

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	if ms.suppressLiveUpdates() {
		canTryWakeup := !ms.cancelling && (ms.status == "idle" || ms.status == "") && clidesc.HasBackgroundRunState(key.AgentType)
		m.mu.Unlock()
		if !canTryWakeup || !m.checkAdapterStillRunning(key) {
			return
		}
		baseSeq, _ := m.lookupSessionSeqWatermark(key)
		m.mu.Lock()
		ms, ok = m.sessions[key]
		if !ok || ms.cancelling {
			m.mu.Unlock()
			return
		}
		if ms.suppressLiveUpdates() {
			if ms.status != "idle" && ms.status != "" {
				m.mu.Unlock()
				return
			}
			ms.status = "running"
			ms.hasExecutedTurn = true
			if ms.activeTurn == nil {
				ms.startTurnLocked(fmt.Sprintf("wakeup-%d", m.now().UnixNano()), baseSeq)
			}
			promoted = true
		}
	}
	now = m.now()
	prevAct := ms.activity
	sameActivity := !promoted && prevAct != nil &&
		prevAct.Phase == act.Phase && prevAct.Label == act.Label
	cp := act
	ms.activity = &cp
	ms.lastActiveAt = now
	actThrottle := m.activityThrottle
	if actThrottle <= 0 {
		actThrottle = defaultActivityThrottle
	}
	// Deduplicate/throttle high-frequency identical thinking/reasoning activity tokens so
	// clients are not flooded with 10-60+ identical session.live_update frames/sec while still
	// emitting immediately on any (Phase, Label) transition or periodic heartbeat.
	if !sameActivity || ms.lastActivityEmit.IsZero() || now.Sub(ms.lastActivityEmit) >= actThrottle {
		ms.lastActivityEmit = now
		ms.bumpRevision()
		ev = m.buildLiveUpdateEventLocked(ms, false, nil)
		emit = true
	}
	m.mu.Unlock()

	if emit && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, ev)
	}
	if promoted && m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
	}

	m.listenersMu.RLock()
	listeners := make([]func(SessionKey, protocol.LiveActivity), len(m.activityListeners))
	copy(listeners, m.activityListeners)
	m.listenersMu.RUnlock()
	for _, fn := range listeners {
		fn(key, act)
	}

	if promoted && !m.checkAdapterStillRunning(key) {
		m.FinishBackgroundWakeup(key.AgentType, key.SessionID)
	}
}

// AddActivityListener registers a callback invoked on every driver LiveActivity event.
func (m *Manager) AddActivityListener(fn func(key SessionKey, act protocol.LiveActivity)) {
	if fn == nil {
		return
	}
	m.listenersMu.Lock()
	m.activityListeners = append(m.activityListeners, fn)
	m.listenersMu.Unlock()
}

// AddTurnFinishedListener registers a callback invoked whenever a native session turn completes.
func (m *Manager) AddTurnFinishedListener(fn func(key SessionKey, err error)) {
	if fn == nil {
		return
	}
	m.listenersMu.Lock()
	m.turnFinishedListeners = append(m.turnFinishedListeners, fn)
	m.listenersMu.Unlock()
}

// AddContextTelemetryListener registers a callback invoked on driver-level context
// compaction or token-usage telemetry events.
func (m *Manager) AddContextTelemetryListener(fn func(key SessionKey, ev ContextTelemetry)) {
	if fn == nil {
		return
	}
	m.listenersMu.Lock()
	m.contextTelemetryListeners = append(m.contextTelemetryListeners, fn)
	m.listenersMu.Unlock()
}

func (m *Manager) handleContextTelemetry(key SessionKey, ev ContextTelemetry) {
	m.listenersMu.RLock()
	listeners := make([]func(SessionKey, ContextTelemetry), len(m.contextTelemetryListeners))
	copy(listeners, m.contextTelemetryListeners)
	m.listenersMu.RUnlock()
	for _, fn := range listeners {
		fn(key, ev)
	}
}

// AddInteractionRequestedListener registers a callback invoked whenever a native session pauses for human approval/input.
func (m *Manager) AddInteractionRequestedListener(fn func(key SessionKey, item protocol.PendingInteraction)) {
	if fn == nil {
		return
	}
	m.listenersMu.Lock()
	m.interactionListeners = append(m.interactionListeners, fn)
	m.listenersMu.Unlock()
}

// AddInteractionResolvedListener registers a callback invoked whenever a pending runtime interaction is resolved or cleared.
func (m *Manager) AddInteractionResolvedListener(fn func(key SessionKey, interactionID string)) {
	if fn == nil {
		return
	}
	m.listenersMu.Lock()
	m.interactionResolvedListeners = append(m.interactionResolvedListeners, fn)
	m.listenersMu.Unlock()
}

func (m *Manager) notifyInteractionResolvedListeners(key SessionKey, interactionID string) {
	m.listenersMu.RLock()
	listeners := make([]func(SessionKey, string), len(m.interactionResolvedListeners))
	copy(listeners, m.interactionResolvedListeners)
	m.listenersMu.RUnlock()
	for _, fn := range listeners {
		fn(key, interactionID)
	}
}

// AddPermissionDecisionListener registers a callback invoked whenever a driver makes a permission decision
// (auto_approved, escalated, or cancelled).
func (m *Manager) AddPermissionDecisionListener(fn func(key SessionKey, dec PermissionDecision)) {
	if fn == nil {
		return
	}
	m.listenersMu.Lock()
	m.permissionDecisionListeners = append(m.permissionDecisionListeners, fn)
	m.listenersMu.Unlock()
}

func (m *Manager) handleTurnStarted(key SessionKey, turnID string) {
	baseSeq, _ := m.lookupSessionSeqWatermark(key)
	var emit bool
	var ev protocol.SessionLiveUpdateEvent
	var snap *ActiveTurnSnapshot

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok || ms.cancelling {
		m.mu.Unlock()
		return
	}
	newTurn := false
	if ms.activeTurn == nil {
		ms.startTurnLocked(turnID, baseSeq)
		newTurn = true
	} else if turnID != "" && ms.activeTurn.turnID == "" {
		ms.activeTurn.turnID = turnID
	} else if turnID != "" && ms.activeTurn.turnID != turnID {
		ms.startTurnLocked(turnID, baseSeq)
		newTurn = true
	}
	if ms.status != "waiting_input" {
		ms.status = "running"
	}
	now := m.now()
	ms.backgroundRunning = false
	ms.hasExecutedTurn = true
	if newTurn || ms.lastTurnStartedAt == 0 {
		ms.lastTurnStartedAt = now.Unix()
	}
	ms.lastActiveAt = now
	ms.bumpRevision()
	ev = m.buildLiveUpdateEventLocked(ms, false, nil)
	snap = buildActiveTurnSnapshotLocked(ms)
	ms.lastSnapshotSync = now
	emit = true
	m.mu.Unlock()

	if snap != nil {
		m.syncSessionActiveTurnSnapshot(key, snap)
	}
	if emit && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, ev)
	}
}

func (m *Manager) handleContentDelta(key SessionKey, turnID, segmentID, delta string) {
	if delta == "" {
		return
	}
	dispatchSeq := m.currentDispatchBrokerSeq(key)
	var emitNow bool
	var promoted bool
	var ev protocol.SessionLiveUpdateEvent
	var snap *ActiveTurnSnapshot

	// Look up watermark lazily only if activeTurn needs to be initialized.
	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	suppressed := ms.suppressLiveUpdates()
	canTryWakeup := suppressed && !ms.cancelling && (ms.status == "idle" || ms.status == "") && clidesc.HasBackgroundRunState(key.AgentType)
	needWatermark := canTryWakeup || ms.activeTurn == nil || (turnID != "" && ms.activeTurn.turnID != "" && ms.activeTurn.turnID != turnID)
	m.mu.Unlock()

	if suppressed {
		if !canTryWakeup || !m.checkAdapterStillRunning(key) {
			return
		}
	}

	var baseSeq int64
	if needWatermark {
		baseSeq, _ = m.lookupSessionSeqWatermark(key)
	}

	m.mu.Lock()
	ms, ok = m.sessions[key]
	if !ok || ms.cancelling {
		m.mu.Unlock()
		return
	}
	if ms.suppressLiveUpdates() {
		if !canTryWakeup || (ms.status != "idle" && ms.status != "") {
			m.mu.Unlock()
			return
		}
		ms.status = "running"
		ms.hasExecutedTurn = true
		turnID = fmt.Sprintf("wakeup-%d", m.now().UnixNano())
		ms.startTurnLocked(turnID, baseSeq)
		promoted = true
	} else if ms.activeTurn == nil {
		ms.startTurnLocked(turnID, baseSeq)
	} else if turnID != "" && ms.activeTurn.turnID != "" && ms.activeTurn.turnID != turnID {
		ms.startTurnLocked(turnID, baseSeq)
	} else if turnID != "" && ms.activeTurn.turnID == "" {
		ms.activeTurn.turnID = turnID
	}

	now := m.now()
	nowUnix := now.Unix()
	if dispatchSeq > ms.activeTurn.lastBrokerSeq {
		ms.activeTurn.lastBrokerSeq = dispatchSeq
	}
	changed := ms.activeTurn.appendDelta(segmentID, delta, nowUnix)
	if !changed {
		m.mu.Unlock()
		if promoted {
			if m.callbacks.OnSessionUpdated != nil {
				m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
			}
			if !m.checkAdapterStillRunning(key) {
				m.FinishBackgroundWakeup(key.AgentType, key.SessionID)
			}
		}
		return
	}
	ms.lastActiveAt = now
	ms.activity = &protocol.LiveActivity{
		Phase:     "streaming",
		Label:     "Responding...",
		UpdatedAt: nowUnix,
	}
	throttle := m.streamThrottle
	if throttle <= 0 {
		throttle = defaultStreamThrottle
	}
	if now.Sub(ms.lastStreamEmit) >= throttle || ms.activeTurn.truncated {
		ms.lastStreamEmit = now
		ms.streamDirty = false
		if ms.streamTimer != nil {
			ms.streamTimer.Stop()
			ms.streamTimer = nil
		}
		ms.bumpRevision()
		ev = m.buildLiveUpdateEventLocked(ms, false, nil)
		emitNow = true
	} else {
		ms.streamDirty = true
		if ms.streamTimer == nil && !m.stopping {
			wait := throttle - now.Sub(ms.lastStreamEmit)
			ms.streamTimer = time.AfterFunc(wait, func() {
				m.flushStreamingDelta(key)
			})
		}
	}
	if !ms.useBotBroker && !m.stopping && now.Sub(ms.lastSnapshotSync) >= defaultSnapshotSyncInterval {
		snap = buildActiveTurnSnapshotLocked(ms)
		ms.lastSnapshotSync = now
	}
	m.mu.Unlock()

	if snap != nil {
		m.syncSessionActiveTurnSnapshot(key, snap)
	}
	if emitNow && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, ev)
	}
	if promoted {
		if m.callbacks.OnSessionUpdated != nil {
			m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
		}
		if !m.checkAdapterStillRunning(key) {
			m.FinishBackgroundWakeup(key.AgentType, key.SessionID)
		}
	}
}

func (m *Manager) handleSegmentBoundary(key SessionKey, turnID, segmentID, _ string) {
	dispatchSeq := m.currentDispatchBrokerSeq(key)
	var emitNow bool
	var ev protocol.SessionLiveUpdateEvent
	var snap *ActiveTurnSnapshot

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok || ms.suppressLiveUpdates() || ms.activeTurn == nil {
		m.mu.Unlock()
		return
	}
	if turnID != "" && ms.activeTurn.turnID != "" && ms.activeTurn.turnID != turnID {
		m.mu.Unlock()
		return
	}
	now := m.now()
	if dispatchSeq > ms.activeTurn.lastBrokerSeq {
		ms.activeTurn.lastBrokerSeq = dispatchSeq
	}
	sealed := ms.activeTurn.sealActiveSegment(segmentID, now.Unix())
	if sealed || ms.streamDirty {
		if ms.streamTimer != nil {
			ms.streamTimer.Stop()
			ms.streamTimer = nil
		}
		ms.streamDirty = false
		ms.lastStreamEmit = now
		ms.lastActiveAt = now
		ms.bumpRevision()
		ev = m.buildLiveUpdateEventLocked(ms, false, nil)
		emitNow = true
	}
	if sealed && !m.stopping {
		snap = buildActiveTurnSnapshotLocked(ms)
		ms.lastSnapshotSync = now
	}
	m.mu.Unlock()

	if snap != nil {
		m.syncSessionActiveTurnSnapshot(key, snap)
	}
	if emitNow && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, ev)
	}
}

func (m *Manager) handleReplayDegraded(key SessionKey, droppedFrames uint64, reason string) {
	var emitNow bool
	var ev protocol.SessionLiveUpdateEvent

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok || m.stopping {
		m.mu.Unlock()
		return
	}
	if ms.activeTurn == nil && (ms.status == "running" || ms.status == "waiting_input") {
		ms.activeTurn = newActiveTurnState("", 0)
	}
	if ms.activeTurn != nil {
		ms.activeTurn.degraded = true
		if strings.TrimSpace(reason) == "" {
			reason = fmt.Sprintf("replay degraded (%d dropped frames)", droppedFrames)
		}
		ms.activeTurn.degradedReason = reason
		ms.lastActiveAt = m.now()
		ms.bumpRevision()
		ev = m.buildLiveUpdateEventLocked(ms, false, nil)
		emitNow = true
	}
	scanSessionNow := m.callbacks.ScanSessionNow
	m.mu.Unlock()

	if emitNow && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, ev)
	}
	if emitNow && scanSessionNow != nil {
		scanCtx, cancel := context.WithTimeout(m.baseCtx, time.Second)
		scanSessionNow(scanCtx, key.AgentType, key.SessionID)
		cancel()
	}
}

func (m *Manager) flushStreamingDelta(key SessionKey) {
	var emitNow bool
	var ev protocol.SessionLiveUpdateEvent

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if ok {
		ms.streamTimer = nil
		if ms.streamDirty && !m.stopping && !ms.suppressLiveUpdates() {
			ms.streamDirty = false
			ms.lastStreamEmit = m.now()
			ms.bumpRevision()
			ev = m.buildLiveUpdateEventLocked(ms, false, nil)
			emitNow = true
		} else {
			ms.streamDirty = false
		}
	}
	m.mu.Unlock()

	if emitNow && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, ev)
	}
}

func (m *Manager) handleInteractionRequested(key SessionKey, item protocol.PendingInteraction) {
	now := m.now()
	nowUnix := now.Unix()
	item.MachineID = m.cfg.MachineID
	item.AgentType = key.AgentType
	item.SessionID = key.SessionID
	if item.CreatedAt == 0 {
		item.CreatedAt = nowUnix
	}

	var liveEv protocol.SessionLiveUpdateEvent
	var rev uint64
	var snap *ActiveTurnSnapshot

	m.mu.Lock()
	ms, ok := m.sessions[key]
	if !ok || ms.cancelling {
		m.mu.Unlock()
		return
	}
	// Flush any pending throttled deltas and seal the active streaming segment before pausing.
	if ms.streamTimer != nil {
		ms.streamTimer.Stop()
		ms.streamTimer = nil
	}
	ms.streamDirty = false
	ms.lastStreamEmit = now
	if ms.activeTurn != nil {
		ms.activeTurn.sealAllSegments(nowUnix)
	}
	if _, dup := ms.pending[item.InteractionID]; !dup {
		ms.pendingOrder = append(ms.pendingOrder, item.InteractionID)
	}
	ms.pending[item.InteractionID] = item
	ms.status = "waiting_input"
	ms.lastActiveAt = now
	ms.activity = &protocol.LiveActivity{
		Phase:     "waiting_input",
		Label:     "Waiting for your response",
		UpdatedAt: nowUnix,
	}
	rev = ms.bumpRevision()
	liveEv = m.buildLiveUpdateEventLocked(ms, false, nil)
	if !m.stopping {
		snap = buildActiveTurnSnapshotLocked(ms)
		if snap != nil {
			ms.lastSnapshotSync = now
		}
	}
	m.mu.Unlock()

	if snap != nil {
		m.syncSessionActiveTurnSnapshot(key, snap)
	}
	if m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, liveEv)
	}

	var projName, sessTitle string
	if m.callbacks.LookupSessionMeta != nil {
		projName, sessTitle = m.callbacks.LookupSessionMeta(key.AgentType, key.SessionID)
	}
	if m.callbacks.OnInteractionRequested != nil {
		m.callbacks.OnInteractionRequested(m.baseCtx, protocol.InteractionRequestedEvent{
			PendingInteraction: item,
			MachineName:        m.currentConfig().MachineName,
			ProjectName:        projName,
			SessionTitle:       sessTitle,
			Notify:             true,
			LiveRevision:       rev,
			Status:             "waiting_input",
		})
	}
	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
	}

	m.listenersMu.RLock()
	listeners := make([]func(SessionKey, protocol.PendingInteraction), len(m.interactionListeners))
	copy(listeners, m.interactionListeners)
	m.listenersMu.RUnlock()
	for _, fn := range listeners {
		fn(key, item)
	}
}

func (m *Manager) handleInteractionResolved(key SessionKey, interactionID string) {
	m.markInteractionResolved(m.baseCtx, key, interactionID)
}

func (m *Manager) markInteractionResolved(ctx context.Context, key SessionKey, interactionID string) {
	var existed bool
	var emitLive bool
	var liveEv protocol.SessionLiveUpdateEvent
	var rev uint64
	var nextStatus string
	var snap *ActiveTurnSnapshot
	m.mu.Lock()
	if ms, ok := m.sessions[key]; ok {
		if _, found := ms.pending[interactionID]; found {
			delete(ms.pending, interactionID)
			delete(ms.resolving, interactionID)
			kept := ms.pendingOrder[:0]
			for _, id := range ms.pendingOrder {
				if id != interactionID {
					kept = append(kept, id)
				}
			}
			ms.pendingOrder = kept
			existed = true
		}
		if len(ms.pending) == 0 && ms.status == "waiting_input" {
			ms.status = "running"
			act := protocol.LiveActivity{
				Phase:     "thinking",
				Label:     "Continuing...",
				UpdatedAt: m.now().Unix(),
			}
			ms.activity = &act
			emitLive = true
		}
		now := m.now()
		ms.lastActiveAt = now
		if existed {
			rev = ms.bumpRevision()
			nextStatus = ms.liveEventStatusLocked()
			if emitLive {
				liveEv = m.buildLiveUpdateEventLocked(ms, false, nil)
			}
			if !m.stopping {
				snap = buildActiveTurnSnapshotLocked(ms)
				if snap != nil {
					ms.lastSnapshotSync = now
				}
			}
		}
	}
	m.mu.Unlock()

	if snap != nil {
		m.syncSessionActiveTurnSnapshot(key, snap)
	}
	if existed {
		if m.callbacks.OnInteractionResolved != nil {
			m.callbacks.OnInteractionResolved(ctx, protocol.InteractionResolvedEvent{
				MachineID:     m.cfg.MachineID,
				AgentType:     key.AgentType,
				SessionID:     key.SessionID,
				InteractionID: interactionID,
				LiveRevision:  rev,
				Status:        nextStatus,
			})
		}
		m.notifyInteractionResolvedListeners(key, interactionID)
		if emitLive && m.callbacks.OnLiveUpdate != nil {
			m.callbacks.OnLiveUpdate(ctx, liveEv)
		}
		if m.callbacks.OnSessionUpdated != nil {
			m.callbacks.OnSessionUpdated(ctx, key.AgentType, key.SessionID)
		}
	}
}
