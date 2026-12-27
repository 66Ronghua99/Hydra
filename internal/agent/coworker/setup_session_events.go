package coworker

import (
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) handleSetupTurnFinished(key runtime.SessionKey, turnErr error) {
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists {
		m.mu.Unlock()
		return
	}
	if rec.delivering {
		rec.deferredTurnFinished = true
		rec.deferredTurnErr = turnErr
		m.mu.Unlock()
		return
	}
	workDir := rec.workDir
	streamFallback := strings.TrimSpace(rec.streamingMarkdown)
	m.mu.Unlock()

	var assistantMD string
	if turnErr == nil && m.rt != nil {
		assistantMD = strings.TrimSpace(m.rt.LastCompletedMarkdown(key.AgentType, key.SessionID))
		if assistantMD == "" {
			if live, rpcErr := m.rt.GetSessionLiveState(m.baseCtx(), key.AgentType, key.SessionID, workDir, false); rpcErr == nil && live != nil {
				assistantMD = extractLiveStateText(live)
			}
		}
		if assistantMD == "" {
			assistantMD = streamFallback
		}
	}

	var (
		snap   protocol.CoworkerSetupSessionState
		active bool
	)
	now := m.nowTime()
	nowUnix := now.Unix()
	m.mu.Lock()
	if cur, ok := m.setupSessions[sk]; ok && cur == rec {
		active = true
		cur.stopThrottleTimerLocked()
		cur.inFlight = false
		cur.activity = nil
		cur.streamingMarkdown = ""
		cur.pendingInteractions = nil
		cur.updatedAt = nowUnix
		cur.lastActivityAt = now
		if turnErr != nil {
			cur.status = SetupStatusError
			cur.lastError = turnErr.Error()
		} else {
			cur.status = SetupStatusIdle
			cur.lastError = ""
			if assistantMD != "" {
				cur.appendMessageLocked("assistant", assistantMD, nowUnix)
			}
		}
		cur.revision++
		snap = cur.snapshotLocked(m.machineID)
	}
	m.mu.Unlock()

	if !active {
		return
	}
	m.emitSetupSessionUpdated(sk, false, &snap)
	// Always refresh roster after each turn so newly installed skills / SOUL.md edits
	// and updated Project-Local trust_status ("modified") appear immediately.
	m.emitRosterUpdated(sk.scopeRoot)
}

func (m *Manager) handleSetupInteractionRequested(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists {
		m.mu.Unlock()
		return
	}
	replaced := false
	for i := range rec.pendingInteractions {
		if rec.pendingInteractions[i].InteractionID == item.InteractionID {
			rec.pendingInteractions[i] = item
			replaced = true
			break
		}
	}
	if !replaced {
		rec.pendingInteractions = append(rec.pendingInteractions, item)
	}
	rec.status = SetupStatusWaitingInput
	now := m.nowTime()
	rec.updatedAt = now.Unix()
	rec.lastActivityAt = now
	rec.revision++
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
}

func (m *Manager) handleSetupInteractionResolved(key runtime.SessionKey, interactionID string) {
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists {
		m.mu.Unlock()
		return
	}
	filtered := rec.pendingInteractions[:0]
	for _, item := range rec.pendingInteractions {
		if item.InteractionID != interactionID {
			filtered = append(filtered, item)
		}
	}
	rec.pendingInteractions = filtered
	if len(rec.pendingInteractions) == 0 {
		if rec.inFlight {
			rec.status = SetupStatusRunning
		} else {
			rec.status = SetupStatusIdle
		}
	}
	now := m.nowTime()
	rec.updatedAt = now.Unix()
	rec.lastActivityAt = now
	rec.revision++
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
}

// OnRuntimeLiveUpdate routes streaming activity and markdown deltas for active
// ephemeral Setup Sessions with 150ms throttling (never leaking to session.live_update).
func (m *Manager) OnRuntimeLiveUpdate(ev protocol.SessionLiveUpdateEvent) {
	if m == nil {
		return
	}
	key := runtime.SessionKey{
		AgentType: strings.TrimSpace(ev.AgentType),
		SessionID: strings.TrimSpace(ev.SessionID),
	}
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists || m.shuttingDown {
		m.mu.Unlock()
		return
	}
	if ev.Activity != nil {
		cp := *ev.Activity
		rec.activity = &cp
	}
	if ev.ResetStream {
		rec.streamingMarkdown = ""
	}
	if len(ev.LiveSegments) > 0 {
		var parts []string
		for _, seg := range ev.LiveSegments {
			if t := strings.TrimSpace(seg.Markdown); t != "" {
				parts = append(parts, t)
			}
		}
		if len(parts) > 0 {
			rec.streamingMarkdown = strings.Join(parts, "\n\n")
		}
	} else if ev.StreamingMarkdown != "" {
		rec.streamingMarkdown = ev.StreamingMarkdown
	}
	now := m.nowTime()
	rec.updatedAt = now.Unix()
	rec.lastActivityAt = now
	rec.revision++

	elapsed := now.Sub(rec.lastLiveEmit)
	if rec.lastLiveEmit.IsZero() || elapsed >= setupLiveUpdateThrottle {
		rec.stopThrottleTimerLocked()
		rec.lastLiveEmit = now
		snap := rec.snapshotLocked(m.machineID)
		m.mu.Unlock()
		m.emitSetupSessionUpdated(sk, false, &snap)
		return
	}
	if !rec.liveEmitPending {
		rec.liveEmitPending = true
		delay := setupLiveUpdateThrottle - elapsed
		if delay < 10*time.Millisecond {
			delay = 10 * time.Millisecond
		}
		rec.liveEmitTimer = time.AfterFunc(delay, func() {
			m.flushSetupLiveUpdate(sk, rec)
		})
	}
	m.mu.Unlock()
}

func (m *Manager) flushSetupLiveUpdate(sk setupKey, rec *setupSessionRecord) {
	m.mu.Lock()
	if cur, ok := m.setupSessions[sk]; !ok || cur != rec || m.shuttingDown {
		m.mu.Unlock()
		return
	}
	rec.liveEmitPending = false
	rec.liveEmitTimer = nil
	rec.lastLiveEmit = m.nowTime()
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()
	m.emitSetupSessionUpdated(sk, false, &snap)
}

// --- Background Idle Reaper ---

func (m *Manager) setupIdleReaperLoop() {
	ctx := m.baseCtx()
	interval := m.setupReapInterval
	if interval <= 0 {
		interval = defaultSetupSessionReapInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.reapIdleSetupSessions(m.nowTime())
		}
	}
}

func (m *Manager) reapIdleSetupSessions(now time.Time) {
	ttl := m.setupIdleTTL
	if ttl <= 0 {
		ttl = defaultSetupSessionIdleTTL
	}
	var expired []setupKey
	m.mu.Lock()
	for sk, rec := range m.setupSessions {
		if !rec.inFlight && rec.status != SetupStatusRunning && rec.status != SetupStatusWaitingInput && now.Sub(rec.lastActivityAt) >= ttl {
			expired = append(expired, sk)
		}
	}
	m.mu.Unlock()

	for _, sk := range expired {
		m.destroySetupSession(sk, true)
	}
}
