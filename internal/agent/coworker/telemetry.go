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

	defaultAutoRotateIdleDelay = 60 * time.Second
	imagePromptByteEstimate    = 8 * 1024
)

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
func ComputeContextHealth(tel MemberSessionTelemetry, th ContextHealthThresholds) *protocol.WorkroomMemberContextHealth {
	if strings.TrimSpace(tel.SessionID) == "" {
		return nil
	}
	th = normalizeContextHealthThresholds(th)
	totalBytes := tel.PromptBytes + tel.AssistantBytes
	tokenRatio := 0.0
	if tel.ContextWindowTokens > 0 && tel.LastInputTokens > 0 {
		tokenRatio = float64(tel.LastInputTokens) / float64(tel.ContextWindowTokens)
	}

	level := ContextHealthFresh
	switch {
	case (tel.ContextWindowTokens > 0 && tokenRatio >= th.HeavyTokenRatio) ||
		tel.TurnCount >= th.HeavyTurns ||
		totalBytes >= th.HeavyBytes ||
		tel.CompactionCount >= th.HeavyCompactions:
		level = ContextHealthHeavy
	case (tel.ContextWindowTokens > 0 && tokenRatio >= th.WarmTokenRatio) ||
		tel.TurnCount >= th.WarmTurns ||
		totalBytes >= th.WarmBytes ||
		tel.CompactionCount >= th.WarmCompactions:
		level = ContextHealthWarm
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
	label := "Heavy"
	if health.Level == ContextHealthWarm {
		label = "Warm"
	}
	tokenPart := ""
	if health.ContextWindowTokens > 0 && health.LastInputTokens > 0 {
		pct := int(float64(health.LastInputTokens)*100/float64(health.ContextWindowTokens) + 0.5)
		tokenPart = fmt.Sprintf(", %d%% context window", pct)
	}
	return fmt.Sprintf(
		"[Context Health: %s (%d turns, ~%d KB, %d CLI compaction(s)%s). Consider persisting durable lessons to ROOM_MEMORY.md / memory and running 'hydra coworker refresh --summary-file -' at your next clean milestone.]",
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

// RecordSessionRuntimeTelemetry applies Layer 2 driver telemetry (compaction / token usage).
func (s *Store) RecordSessionRuntimeTelemetry(roomID, coworkerID, sessionID string, compacted bool, inputTokens, contextWindow int, now int64) error {
	if strings.TrimSpace(sessionID) == "" {
		return nil
	}
	if now <= 0 {
		now = time.Now().Unix()
	}
	addCompact := 0
	compactTs := int64(0)
	if compacted {
		addCompact = 1
		compactTs = now
	}
	_, err := s.db.Exec(
		`UPDATE workroom_member_sessions
		 SET compaction_count = compaction_count + ?,
		     last_compacted_at = CASE WHEN ? > 0 THEN ? ELSE last_compacted_at END,
		     last_input_tokens = CASE WHEN ? > 0 THEN ? ELSE last_input_tokens END,
		     context_window_tokens = CASE WHEN ? > 0 THEN ? ELSE context_window_tokens END
		 WHERE room_id = ? AND coworker_id = ? AND session_id = ? AND ended_at = 0`,
		addCompact, compactTs, compactTs,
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

// onRuntimeContextTelemetry handles Layer 2 driver telemetry (e.g. Codex contextCompaction
// or tokenUsage updates) without ever holding m.mu across SQLite calls.
func (m *Manager) onRuntimeContextTelemetry(key runtime.SessionKey, ev runtime.ContextTelemetry) {
	if !ev.Compacted && ev.InputTokens <= 0 && ev.ContextWindow <= 0 {
		return
	}
	m.mu.Lock()
	mk, known := m.sessionIndex[key]
	m.mu.Unlock()
	if !known {
		return
	}
	now := m.nowTime().Unix()
	if err := m.store.RecordSessionRuntimeTelemetry(mk.roomID, mk.coworkerID, key.SessionID, ev.Compacted, ev.InputTokens, ev.ContextWindow, now); err != nil {
		return
	}
	if updated, err := m.store.GetWorkroomMember(mk.roomID, mk.coworkerID); err == nil {
		m.emitMemberStatus(mk.roomID, updated)
	}
}

// maybeScheduleIdleAutoRotate schedules a debounced idle graceful refresh for a member
// when the workroom opted into AutoRotateOnIdle and the active session is Heavy.
func (m *Manager) maybeScheduleIdleAutoRotate(roomID, coworkerID string) {
	if m.isReadOnly() || m.rt == nil {
		return
	}
	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status != WorkroomStatusActive || !room.AutoRotateOnIdle {
		return
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil || member.Status != MemberStatusIdle || strings.TrimSpace(member.SessionID) == "" {
		return
	}
	if member.ContextHealth == nil || (member.ContextHealth.Level != ContextHealthHeavy && member.ContextHealth.CompactionCount < defaultHeavyCompactions) {
		return
	}
	if unread, uerr := m.unreadAddressedMessages(room, coworkerID, 1); uerr != nil || len(unread) > 0 {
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
	m.stopAutoRotateTimerLocked(st)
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
	if member.ContextHealth == nil || (member.ContextHealth.Level != ContextHealthHeavy && member.ContextHealth.CompactionCount < defaultHeavyCompactions) {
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
