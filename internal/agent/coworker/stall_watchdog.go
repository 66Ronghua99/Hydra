package coworker

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) stopTurnStallWatchLocked(st *memberTurnState) {
	if st != nil && st.turnWatchCancel != nil {
		st.turnWatchCancel()
		st.turnWatchCancel = nil
	}
}

func (m *Manager) resolveEffectiveTurnStallThresholds(roomID string) (warnDur, hardDur time.Duration) {
	// Sub-minute override mode preserves deterministic fast unit tests.
	if m.turnStallTimeout > 0 && m.turnStallTimeout < time.Minute {
		hardDur = m.turnStallTimeout
		if m.turnStallWarnTimeout > 0 && m.turnStallWarnTimeout < hardDur {
			warnDur = m.turnStallWarnTimeout
		}
		return warnDur, hardDur
	}

	warnSec := DefaultTurnStallWarnSec
	hardSec := m.defaultTurnStallHardSec
	if hardSec < MinTurnStallHardSec || hardSec > MaxTurnStallHardSec {
		hardSec = DefaultTurnStallHardSec
	}
	if m.store != nil {
		if dbWarn, dbHard, err := m.store.GetWorkroomStallConfig(roomID); err == nil {
			warnSec = dbWarn
			hardSec = dbHard
		}
	}

	// Fail-safe runtime clamp in case SQLite values were manually altered.
	if hardSec < MinTurnStallHardSec {
		hardSec = MinTurnStallHardSec
	} else if hardSec > MaxTurnStallHardSec {
		hardSec = MaxTurnStallHardSec
	}
	if warnSec < 0 || warnSec >= hardSec || (warnSec > 0 && warnSec < MinTurnStallWarnSec) {
		warnSec = 0
	}

	return time.Duration(warnSec) * time.Second, time.Duration(hardSec) * time.Second
}

func formatCompactDuration(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	if d < time.Second {
		return d.Round(time.Millisecond).String()
	}
	totalSec := int64(d.Round(time.Second) / time.Second)
	hours := totalSec / 3600
	mins := (totalSec % 3600) / 60
	secs := totalSec % 60
	var b strings.Builder
	if hours > 0 {
		fmt.Fprintf(&b, "%dh", hours)
	}
	if mins > 0 {
		fmt.Fprintf(&b, "%dm", mins)
	}
	if secs > 0 || b.Len() == 0 {
		fmt.Fprintf(&b, "%ds", secs)
	}
	return b.String()
}

func (m *Manager) startTurnStallWatch(mk memberKey, key runtime.SessionKey, expectedGen uint64) {
	if m.turnStallTimeout <= 0 || m.rt == nil {
		return
	}
	watchCtx, watchCancel := context.WithCancel(m.baseCtx())
	m.mu.Lock()
	st, ok := m.members[mk]
	if !ok || !st.inFlight || st.turnGen != expectedGen {
		m.mu.Unlock()
		watchCancel()
		return
	}
	m.stopTurnStallWatchLocked(st)
	st.turnWatchCancel = watchCancel
	startedAt := st.turnStartedAt
	if startedAt.IsZero() {
		startedAt = m.nowTime()
	}
	m.mu.Unlock()

	poll := m.turnStallPollInterval
	if poll <= 0 {
		poll = 15 * time.Second
	}

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer watchCancel()

		ticker := time.NewTicker(poll)
		defer ticker.Stop()

		lastActivity := startedAt
		softWarned := false
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-ticker.C:
				now := m.nowTime()

				m.mu.Lock()
				cur, exists := m.members[mk]
				active := exists && cur.inFlight && cur.turnGen == expectedGen
				m.mu.Unlock()
				if !active {
					return
				}

				if len(m.rt.PendingInteractions(key.AgentType, key.SessionID)) > 0 {
					lastActivity = now
					softWarned = false
					continue
				}
				if ov, hasOv := m.rt.OverlaySummary(key.AgentType, key.SessionID); hasOv {
					if ov.Status == "waiting_input" || ov.PendingInteractionCount > 0 {
						lastActivity = now
						softWarned = false
						continue
					}
					if ov.LastActivityAt > 0 {
						if act := time.Unix(ov.LastActivityAt, 0); act.After(lastActivity) {
							lastActivity = act
							softWarned = false
						}
					}
				}

				warnDur, hardDur := m.resolveEffectiveTurnStallThresholds(mk.roomID)
				idleFor := now.Sub(lastActivity)

				// Hard timeout strictly takes precedence over soft warning so a tick that
				// crosses hardDur never emits a spurious "still running" soft notice first.
				if idleFor >= hardDur {
					m.handleTurnStallTimeout(mk, key, expectedGen, hardDur)
					return
				}

				if warnDur > 0 && idleFor >= warnDur && !softWarned {
					softWarned = true
					m.emitTurnStallSoftWarning(mk, expectedGen, idleFor, hardDur)
				}
			}
		}
	}()
}

// emitTurnStallSoftWarning posts a single non-disruptive system_notice to @owner and
// sends one owner notification without cancelling the turn, altering member status,
// flagging needs_owner_attention, incrementing autonomous_turns_since_owner, or waking
// any coworker. Never calls store or notify while holding m.mu.
func (m *Manager) emitTurnStallSoftWarning(mk memberKey, expectedGen uint64, idleFor, hardDur time.Duration) {
	m.mu.Lock()
	cur, ok := m.members[mk]
	active := ok && cur.inFlight && cur.turnGen == expectedGen
	m.mu.Unlock()
	if !active || m.store == nil {
		return
	}

	room, err := m.store.GetWorkroom(mk.roomID)
	if err != nil || room.Status == WorkroomStatusArchived {
		return
	}

	remaining := hardDur - idleFor
	if remaining < 0 {
		remaining = 0
	}
	elapsedStr := formatCompactDuration(idleFor)
	remainingStr := formatCompactDuration(remaining)
	hardStr := formatCompactDuration(hardDur)
	bodyMD := fmt.Sprintf(
		"Coworker `@%s` has had no runtime output for %s (still running — possibly waiting on a long build/test or background command). Hard reset will trigger in %s (at %s) if silence continues. You can inspect `@%s` or manually Abort / Force Reset if it looks stuck.",
		mk.coworkerID,
		elapsedStr,
		remainingStr,
		hardStr,
		mk.coworkerID,
	)

	msg, merr := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeSystem,
		SenderID:   "system",
		Recipients: []string{"@owner"},
		Kind:       MessageKindSystemNotice,
		BodyMD:     bodyMD,
	})
	if merr == nil {
		m.emitWorkroomMessage(room.ID, msg)
	}
	m.notifyOwner(
		room.ID,
		fmt.Sprintf("[%s] @%s silent for %s", room.Title, mk.coworkerID, elapsedStr),
		singleLinePreview(bodyMD, 200),
	)
}

func (m *Manager) handleTurnStallTimeout(mk memberKey, key runtime.SessionKey, expectedGen uint64, stallTimeout time.Duration) {
	m.mu.Lock()
	st, ok := m.members[mk]
	if !ok || !st.inFlight || st.turnGen != expectedGen {
		m.mu.Unlock()
		return
	}
	st.turnGen++
	st.aborted = true
	st.inFlight = false
	st.turnDispatched = false
	st.staleTurnFinishesToIgnore = 0
	st.turnWatchCancel = nil
	if curMK, exists := m.sessionIndex[key]; exists && curMK == mk {
		delete(m.sessionIndex, key)
	}
	m.mu.Unlock()
	defer m.drainPendingRoomDeliveries(mk.roomID)

	if m.rt != nil && key.SessionID != "" && key.AgentType != "" {
		_ = m.rt.CancelTurn(context.Background(), key.AgentType, key.SessionID)
		m.rt.CloseSession(context.Background(), key.AgentType, key.SessionID)
	}
	_ = m.store.ArchiveActiveMemberSession(
		mk.roomID,
		mk.coworkerID,
		fmt.Sprintf("Previous session stalled without runtime activity for %s and was automatically reset.", stallTimeout.Round(time.Second)),
	)

	room, rerr := m.store.GetWorkroom(mk.roomID)
	member, merr := m.store.GetWorkroomMember(mk.roomID, mk.coworkerID)
	if rerr != nil || merr != nil {
		return
	}

	stallErr := fmt.Errorf("turn timed out after %s without runtime activity (possible hung background command); session was reset", stallTimeout.Round(time.Second))
	errStatus := MemberStatusError
	errMsg := stallErr.Error()
	fails := member.ConsecutiveFailures + 1
	updated, uerr := m.store.UpdateWorkroomMember(mk.roomID, mk.coworkerID, MemberPatch{
		Status:              &errStatus,
		LastError:           &errMsg,
		ConsecutiveFailures: &fails,
	})
	if uerr == nil {
		m.emitMemberStatus(mk.roomID, updated)
		m.notifyMemberFailure(room, updated, stallErr)
	}
}

func (m *Manager) maybeTriggerIdleWatchdog(roomID string) {
	if m.isReadOnly() {
		return
	}
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return
	}
	if room.Status != WorkroomStatusActive || room.NeedsOwnerAttention || room.LeadCoworkerID == "" {
		return
	}
	rtState, err := m.store.GetWorkroomRuntimeState(roomID)
	if err != nil || rtState.WatchdogNudged {
		return
	}

	// Verify ALL members are idle (both in DB and in-memory) and all addressed inboxes are empty.
	m.mu.Lock()
	for _, mem := range room.Members {
		if mem.Status != MemberStatusIdle {
			m.mu.Unlock()
			return
		}
		if st, ok := m.members[memberKey{roomID: roomID, coworkerID: mem.CoworkerID}]; ok && st.inFlight {
			m.mu.Unlock()
			return
		}
	}
	m.mu.Unlock()

	for _, mem := range room.Members {
		unread, err := m.unreadAddressedMessages(room, mem.CoworkerID, 1)
		if err != nil || len(unread) > 0 {
			return
		}
	}

	nudged := true
	if err := m.store.UpdateWorkroomRuntimeState(roomID, &nudged, nil); err != nil {
		return
	}

	recent, _, _ := m.store.ListMessages(roomID, 0, 0, 10)
	cliPrefix := m.buildMemberCLIPrefix(roomID, room.LeadCoworkerID)
	digest := FormatWatchdogDigest(room, recent, cliPrefix)
	m.scheduleDeliveryWithOptions(roomID, room.LeadCoworkerID, false, "", digest, true)
}

func (m *Manager) notifyMemberFailure(room protocol.WorkroomSummary, member protocol.WorkroomMember, err error) {
	lowerErr := strings.ToLower(err.Error())
	escalateToOwner := room.LeadCoworkerID == "" ||
		room.LeadCoworkerID == member.CoworkerID ||
		len(room.Members) <= 1 ||
		member.ConsecutiveFailures >= 2 ||
		strings.Contains(lowerErr, "does not support image") ||
		strings.Contains(lowerErr, "image attachments are not supported")

	if escalateToOwner {
		needsOwner := true
		if updated, uerr := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
			NeedsOwnerAttention: &needsOwner,
		}); uerr == nil {
			m.emitWorkroomUpdated(updated)
		}
		msg, merr := m.store.AppendMessage(protocol.WorkroomMessage{
			RoomID:     room.ID,
			SenderType: SenderTypeSystem,
			SenderID:   "system",
			Recipients: []string{"@owner"},
			Kind:       MessageKindEscalation,
			BodyMD:     fmt.Sprintf("Coworker `@%s` failed (consecutive failures: %d): %s", member.CoworkerID, member.ConsecutiveFailures, err.Error()),
		})
		if merr == nil {
			m.emitWorkroomMessage(room.ID, msg)
		}
		m.notifyOwner(room.ID, fmt.Sprintf("[%s] %s error", room.Title, member.CoworkerID), singleLinePreview(err.Error(), 200))
		return
	}

	// Notify Room Lead first on a non-lead member's first failure.
	msg, merr := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeSystem,
		SenderID:   "system",
		Recipients: []string{room.LeadCoworkerID},
		Kind:       MessageKindSystemNotice,
		BodyMD:     fmt.Sprintf("Coworker `@%s` encountered a runtime error: %s. As ★ Lead, please advise or reassign.", member.CoworkerID, err.Error()),
	})
	if merr == nil {
		m.emitWorkroomMessage(room.ID, msg)
		if room.Status == WorkroomStatusActive && !m.isReadOnly() {
			m.scheduleDelivery(room.ID, room.LeadCoworkerID, false)
		}
	}
}
