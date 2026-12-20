package coworker

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	ContextHealthFresh = "fresh"
	ContextHealthWarm  = "warm"
	ContextHealthHeavy = "heavy"

	defaultWarmTurns       = 12
	defaultHeavyTurns      = 20
	defaultWarmBytes       = 120 * 1024
	defaultHeavyBytes      = 240 * 1024
	defaultWarmTokenRatio  = 0.65
	defaultHeavyTokenRatio = 0.80
	defaultWarmCompactions = 1
	defaultHeavyCompactions = 2

	defaultAutoRotateIdleDelay      = 60 * time.Second
	imagePromptByteEstimate         = 8 * 1024
	maxEarlyContextTelemetryEntries = 64
)

type earlyTelemetryAcc struct {
	CompactionDelta int
	LastCompactedAt int64
	InputTokens     int
	ContextWindow   int
}

// ContextHealthThresholds controls Fresh / Warm / Heavy classification for active
// coworker sessions. Zero fields fall back to production defaults.
type ContextHealthThresholds struct {
	WarmTurns       int
	HeavyTurns      int
	WarmBytes       int
	HeavyBytes      int
	WarmTokenRatio  float64
	HeavyTokenRatio float64
	WarmCompactions int
	HeavyCompactions int
}

func normalizeContextHealthThresholds(th ContextHealthThresholds) ContextHealthThresholds {
	if th.WarmTurns <= 0 {
		th.WarmTurns = defaultWarmTurns
	}
	if th.HeavyTurns <= 0 {
		th.HeavyTurns = defaultHeavyTurns
	}
	if th.WarmBytes <= 0 {
		th.WarmBytes = defaultWarmBytes
	}
	if th.HeavyBytes <= 0 {
		th.HeavyBytes = defaultHeavyBytes
	}
	if th.WarmTokenRatio <= 0 {
		th.WarmTokenRatio = defaultWarmTokenRatio
	}
	if th.HeavyTokenRatio <= 0 {
		th.HeavyTokenRatio = defaultHeavyTokenRatio
	}
	if th.WarmCompactions <= 0 {
		th.WarmCompactions = defaultWarmCompactions
	}
	if th.HeavyCompactions <= 0 {
		th.HeavyCompactions = defaultHeavyCompactions
	}
	return th
}

// MemberSessionTelemetry holds Layer 1 (cross-CLI) and optional Layer 2 (driver)
// context window telemetry for an active workroom_member_sessions row.
type MemberSessionTelemetry struct {
	SessionID           string
	TurnCount           int
	PromptBytes         int
	AssistantBytes      int
	CompactionCount     int
	LastInputTokens     int
	ContextWindowTokens int
	LastCompactedAt     int64
	HeavyRemindedAt     int64
}

// ComputeContextHealth computes Fresh / Warm / Heavy context health for an active session.
// When valid driver-reported token telemetry (LastInputTokens > 0 && ContextWindowTokens > 0)
// is present, classification relies strictly on tokenRatio + CompactionCount and isolates
// Layer 1 TurnCount / TotalBytes to prevent false warm/heavy alerts on large-window models.
// Layer 1 TurnCount / TotalBytes act only as a fallback when driver token telemetry is absent.
func ComputeContextHealth(tel MemberSessionTelemetry, th ContextHealthThresholds) *protocol.WorkroomMemberContextHealth {
	if strings.TrimSpace(tel.SessionID) == "" {
		return nil
	}
	th = normalizeContextHealthThresholds(th)
	totalBytes := tel.PromptBytes + tel.AssistantBytes
	hasTokenTelemetry := tel.ContextWindowTokens > 0 && tel.LastInputTokens > 0

	level := ContextHealthFresh
	if hasTokenTelemetry {
		tokenRatio := float64(tel.LastInputTokens) / float64(tel.ContextWindowTokens)
		switch {
		case tokenRatio >= th.HeavyTokenRatio || tel.CompactionCount >= th.HeavyCompactions:
			level = ContextHealthHeavy
		case tokenRatio >= th.WarmTokenRatio || tel.CompactionCount >= th.WarmCompactions:
			level = ContextHealthWarm
		}
	} else {
		switch {
		case tel.TurnCount >= th.HeavyTurns ||
			totalBytes >= th.HeavyBytes ||
			tel.CompactionCount >= th.HeavyCompactions:
			level = ContextHealthHeavy
		case tel.TurnCount >= th.WarmTurns ||
			totalBytes >= th.WarmBytes ||
			tel.CompactionCount >= th.WarmCompactions:
			level = ContextHealthWarm
		}
	}

	return &protocol.WorkroomMemberContextHealth{
		Level:               level,
		TurnCount:           tel.TurnCount,
		TotalBytes:          totalBytes,
		CompactionCount:     tel.CompactionCount,
		LastInputTokens:     tel.LastInputTokens,
		ContextWindowTokens: tel.ContextWindowTokens,
	}
}

// ShouldEmitHeavyReminder returns true at most once when a session reaches Heavy or
// experiences a CLI compaction, and re-arms only after a subsequent CLI compaction.
func ShouldEmitHeavyReminder(tel MemberSessionTelemetry, health *protocol.WorkroomMemberContextHealth) bool {
	if health == nil || strings.TrimSpace(tel.SessionID) == "" {
		return false
	}
	if health.Level != ContextHealthHeavy && tel.CompactionCount < 1 {
		return false
	}
	return tel.HeavyRemindedAt == 0 || tel.LastCompactedAt > tel.HeavyRemindedAt
}

// FormatContextHealthReminder builds the one-shot soft reminder appended to a coworker's inbox.
func FormatContextHealthReminder(tel MemberSessionTelemetry, health *protocol.WorkroomMemberContextHealth) string {
	if health == nil {
		return ""
	}
	kb := (health.TotalBytes + 512) / 1024
	if kb < 1 && health.TotalBytes > 0 {
		kb = 1
	}
	label := "Fresh"
	switch health.Level {
	case ContextHealthHeavy:
		label = "Heavy"
	case ContextHealthWarm:
		label = "Warm"
	}
	tokenPart := ""
	if health.ContextWindowTokens > 0 && health.LastInputTokens > 0 {
		pct := int(float64(health.LastInputTokens)*100/float64(health.ContextWindowTokens) + 0.5)
		tokenPart = fmt.Sprintf(", %d%% context window", pct)
	}
	return fmt.Sprintf(
		"[Context Health: %s (%d turns, ~%d KB, %d CLI compaction(s)%s). At your next clean milestone, rotate cleanly with 'hydra coworker refresh --summary-file -' (working-state handoff only; skip ROOM_MEMORY.md / personal memory unless room decisions or Owner preferences genuinely changed).]",
		label, health.TurnCount, kb, health.CompactionCount, tokenPart,
	)
}

// --- Store Telemetry Methods ---

// GetActiveMemberSessionTelemetry loads telemetry for the member's currently open session.
func (s *Store) GetActiveMemberSessionTelemetry(roomID, coworkerID, sessionID string) (MemberSessionTelemetry, bool, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return MemberSessionTelemetry{}, false, nil
	}
	var tel MemberSessionTelemetry
	err := s.db.QueryRow(
		`SELECT session_id, turn_count, prompt_bytes, assistant_bytes,
		        compaction_count, last_input_tokens, context_window_tokens,
		        last_compacted_at, heavy_reminded_at
		 FROM workroom_member_sessions
		 WHERE room_id = ? AND coworker_id = ? AND session_id = ? AND ended_at = 0
		 ORDER BY started_at DESC, rowid DESC
		 LIMIT 1`,
		roomID, coworkerID, sessionID,
	).Scan(
		&tel.SessionID, &tel.TurnCount, &tel.PromptBytes, &tel.AssistantBytes,
		&tel.CompactionCount, &tel.LastInputTokens, &tel.ContextWindowTokens,
		&tel.LastCompactedAt, &tel.HeavyRemindedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return MemberSessionTelemetry{}, false, nil
	}
	if err != nil {
		return MemberSessionTelemetry{}, false, fmt.Errorf("get active session telemetry: %w", err)
	}
	return tel, true, nil
}

// RecordSessionPromptTelemetry increments Layer 1 turn_count & prompt_bytes for an active session.
func (s *Store) RecordSessionPromptTelemetry(roomID, coworkerID, sessionID string, addTurns, addPromptBytes int) error {
	if strings.TrimSpace(sessionID) == "" {
		return nil
	}
	if addTurns < 0 {
		addTurns = 0
	}
	if addPromptBytes < 0 {
		addPromptBytes = 0
	}
	_, err := s.db.Exec(
		`UPDATE workroom_member_sessions
		 SET turn_count = turn_count + ?, prompt_bytes = prompt_bytes + ?
		 WHERE room_id = ? AND coworker_id = ? AND session_id = ? AND ended_at = 0`,
		addTurns, addPromptBytes, roomID, coworkerID, sessionID,
	)
	if err != nil {
		return fmt.Errorf("record prompt telemetry: %w", err)
	}
	return nil
}

// RecordSessionAssistantTelemetry increments Layer 1 assistant_bytes for an active session.
func (s *Store) RecordSessionAssistantTelemetry(roomID, coworkerID, sessionID string, addAssistantBytes int) error {
	if strings.TrimSpace(sessionID) == "" || addAssistantBytes <= 0 {
		return nil
	}
	_, err := s.db.Exec(
		`UPDATE workroom_member_sessions
		 SET assistant_bytes = assistant_bytes + ?
		 WHERE room_id = ? AND coworker_id = ? AND session_id = ? AND ended_at = 0`,
		addAssistantBytes, roomID, coworkerID, sessionID,
	)
	if err != nil {
		return fmt.Errorf("record assistant telemetry: %w", err)
	}
	return nil
}

// RecordSessionRuntimeTelemetry applies a single Layer 2 driver telemetry event
// (compaction / token usage) with upper-bound input sanitization.
func (s *Store) RecordSessionRuntimeTelemetry(roomID, coworkerID, sessionID string, compacted bool, inputTokens, contextWindow int, now int64) error {
	compactionDelta := 0
	if compacted {
		compactionDelta = 1
	}
	return s.RecordSessionRuntimeTelemetryDelta(roomID, coworkerID, sessionID, compactionDelta, inputTokens, contextWindow, now)
}

// RecordSessionRuntimeTelemetryDelta applies Layer 2 driver telemetry with an arbitrary
// non-negative compaction delta (used for both live events and merged early-create replay).
// Out-of-range or negative token counts are sanitized to 0 so they never overwrite valid rows.
func (s *Store) RecordSessionRuntimeTelemetryDelta(roomID, coworkerID, sessionID string, compactionDelta, inputTokens, contextWindow int, now int64) error {
	if strings.TrimSpace(sessionID) == "" {
		return nil
	}
	if compactionDelta < 0 {
		compactionDelta = 0
	}
	inputTokens = runtime.SanitizeContextTelemetryInt(inputTokens)
	contextWindow = runtime.SanitizeContextTelemetryInt(contextWindow)
	if compactionDelta == 0 && inputTokens == 0 && contextWindow == 0 {
		return nil
	}
	if now <= 0 {
		now = time.Now().Unix()
	}
	compactTs := int64(0)
	if compactionDelta > 0 {
		compactTs = now
	}
	_, err := s.db.Exec(
		`UPDATE workroom_member_sessions
		 SET compaction_count = compaction_count + ?,
		     last_compacted_at = CASE WHEN ? > 0 THEN ? ELSE last_compacted_at END,
		     last_input_tokens = CASE WHEN ? > 0 THEN ? ELSE last_input_tokens END,
		     context_window_tokens = CASE WHEN ? > 0 THEN ? ELSE context_window_tokens END
		 WHERE room_id = ? AND coworker_id = ? AND session_id = ? AND ended_at = 0`,
		compactionDelta, compactTs, compactTs,
		inputTokens, inputTokens,
		contextWindow, contextWindow,
		roomID, coworkerID, sessionID,
	)
	if err != nil {
		return fmt.Errorf("record runtime telemetry: %w", err)
	}
	return nil
}

// MarkSessionHeavyReminded records heavy_reminded_at so the one-shot soft reminder does not spam.
func (s *Store) MarkSessionHeavyReminded(roomID, coworkerID, sessionID string, now int64) error {
	if strings.TrimSpace(sessionID) == "" {
		return nil
	}
	if now <= 0 {
		now = time.Now().Unix()
	}
	_, err := s.db.Exec(
		`UPDATE workroom_member_sessions
		 SET heavy_reminded_at = ?
		 WHERE room_id = ? AND coworker_id = ? AND session_id = ? AND ended_at = 0`,
		now, roomID, coworkerID, sessionID,
	)
	if err != nil {
		return fmt.Errorf("mark session heavy reminded: %w", err)
	}
	return nil
}

func (s *Store) populateMemberContextHealth(member *protocol.WorkroomMember) {
	if member == nil || strings.TrimSpace(member.SessionID) == "" {
		if member != nil {
			member.ContextHealth = nil
		}
		return
	}
	tel, ok, err := s.GetActiveMemberSessionTelemetry(member.RoomID, member.CoworkerID, member.SessionID)
	if err != nil || !ok {
		member.ContextHealth = nil
		return
	}
	member.ContextHealth = ComputeContextHealth(tel, s.getContextHealthThresholds())
}

// --- Manager Telemetry & Optional Idle Auto-Rotation ---

func (m *Manager) effectiveAutoRotateIdleDelay() time.Duration {
	if m.autoRotateIdleDelay > 0 {
		return m.autoRotateIdleDelay
	}
	return defaultAutoRotateIdleDelay
}

func (m *Manager) stopAutoRotateTimerLocked(st *memberTurnState) {
	if st == nil {
		return
	}
	st.autoRotateGen++
	if st.autoRotateTimer != nil {
		st.autoRotateTimer.Stop()
		st.autoRotateTimer = nil
	}
}

func (m *Manager) cancelAutoRotateForMember(roomID, coworkerID string) {
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	if st, ok := m.members[mk]; ok {
		m.stopAutoRotateTimerLocked(st)
	}
	m.mu.Unlock()
}

func (m *Manager) cancelAutoRotateForRoom(roomID string) {
	m.mu.Lock()
	for mk, st := range m.members {
		if mk.roomID == roomID {
			m.stopAutoRotateTimerLocked(st)
		}
	}
	m.mu.Unlock()
}

// onRuntimeContextTelemetry handles Layer 2 driver telemetry (e.g. ACP usage_update,
// Codex contextCompaction or tokenUsage updates) without ever holding m.mu across SQLite calls.
func (m *Manager) onRuntimeContextTelemetry(key runtime.SessionKey, ev runtime.ContextTelemetry) {
	inputTokens := runtime.SanitizeContextTelemetryInt(ev.InputTokens)
	contextWindow := runtime.SanitizeContextTelemetryInt(ev.ContextWindow)
	if !ev.Compacted && inputTokens == 0 && contextWindow == 0 {
		return
	}
	now := m.nowTime().Unix()

	m.mu.Lock()
	mk, known := m.sessionIndex[key]
	if !known {
		if m.pendingCreates > 0 {
			acc, exists := m.earlyContextTelemetry[key]
			if !exists && len(m.earlyContextTelemetry) < maxEarlyContextTelemetryEntries {
				acc = &earlyTelemetryAcc{}
				m.earlyContextTelemetry[key] = acc
			}
			if acc != nil {
				if ev.Compacted {
					acc.CompactionDelta++
					acc.LastCompactedAt = now
				}
				if inputTokens > 0 {
					acc.InputTokens = inputTokens
				}
				if contextWindow > 0 {
					acc.ContextWindow = contextWindow
				}
			}
		}
		m.mu.Unlock()
		return
	}
	m.mu.Unlock()

	if err := m.store.RecordSessionRuntimeTelemetry(mk.roomID, mk.coworkerID, key.SessionID, ev.Compacted, inputTokens, contextWindow, now); err != nil {
		return
	}
	if updated, err := m.store.GetWorkroomMember(mk.roomID, mk.coworkerID); err == nil {
		m.emitMemberStatus(mk.roomID, updated)
		if updated.Status == MemberStatusIdle {
			m.maybeScheduleIdleAutoRotate(mk.roomID, mk.coworkerID)
		}
	}
}

// maybeScheduleIdleAutoRotate schedules a debounced idle graceful refresh for a member
// when the workroom opted into AutoRotateOnIdle and the active session is Heavy.
func (m *Manager) maybeScheduleIdleAutoRotate(roomID, coworkerID string) {
	if m.isReadOnly() || m.rt == nil {
		m.cancelAutoRotateForMember(roomID, coworkerID)
		return
	}
	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status != WorkroomStatusActive || !room.AutoRotateOnIdle {
		m.cancelAutoRotateForMember(roomID, coworkerID)
		return
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil || member.Status != MemberStatusIdle || strings.TrimSpace(member.SessionID) == "" {
		return
	}
	if member.ContextHealth == nil || member.ContextHealth.Level != ContextHealthHeavy {
		m.cancelAutoRotateForMember(roomID, coworkerID)
		return
	}
	if unread, uerr := m.unreadAddressedMessages(room, coworkerID, 1); uerr != nil || len(unread) > 0 {
		m.cancelAutoRotateForMember(roomID, coworkerID)
		return
	}

	delay := m.effectiveAutoRotateIdleDelay()
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}

	m.mu.Lock()
	if m.shuttingDown || m.ctx.Err() != nil || m.readOnly {
		m.mu.Unlock()
		return
	}
	st := m.ensureMemberStateLocked(mk)
	if st.inFlight || st.refreshPhase != refreshPhaseNone {
		m.mu.Unlock()
		return
	}
	// Preserve an already-armed countdown while still Heavy to prevent timer starvation
	// when repeated telemetry notifications arrive during idle.
	if st.autoRotateTimer != nil {
		m.mu.Unlock()
		return
	}
	st.autoRotateGen++
	expectedGen := st.autoRotateGen
	st.autoRotateTimer = time.AfterFunc(delay, func() {
		m.onIdleAutoRotateTimerFired(roomID, coworkerID, expectedGen)
	})
	m.mu.Unlock()
}

func (m *Manager) onIdleAutoRotateTimerFired(roomID, coworkerID string, expectedGen uint64) {
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}

	m.mu.Lock()
	if m.shuttingDown || m.ctx.Err() != nil || m.readOnly {
		m.mu.Unlock()
		return
	}
	st, ok := m.members[mk]
	if !ok || st.autoRotateGen != expectedGen || st.inFlight || st.refreshPhase != refreshPhaseNone {
		m.mu.Unlock()
		return
	}
	st.autoRotateTimer = nil
	m.wg.Add(1)
	m.mu.Unlock()
	defer m.wg.Done()

	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status != WorkroomStatusActive || !room.AutoRotateOnIdle || m.isReadOnly() {
		return
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil || member.Status != MemberStatusIdle || strings.TrimSpace(member.SessionID) == "" {
		return
	}
	if member.ContextHealth == nil || member.ContextHealth.Level != ContextHealthHeavy {
		return
	}
	if unread, uerr := m.unreadAddressedMessages(room, coworkerID, 1); uerr != nil || len(unread) > 0 {
		return
	}

	// Re-verify generation before initiating graceful wrap-up so a concurrent message
	// or manual refresh cannot race.
	m.mu.Lock()
	cur, exists := m.members[mk]
	if m.shuttingDown || m.ctx.Err() != nil || m.readOnly || !exists || cur.autoRotateGen != expectedGen || cur.inFlight || cur.refreshPhase != refreshPhaseNone {
		m.mu.Unlock()
		return
	}
	m.mu.Unlock()

	_, _, _ = m.refreshSingleMember(m.baseCtx(), room, member, RefreshModeGraceful, "Automatic idle context rotation", "")
}
