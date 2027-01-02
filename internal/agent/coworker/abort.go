package coworker

import (
	"context"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// AbortMember cancels an in-flight turn for a Workroom member. If the underlying
// runtime session is unresponsive to cooperative cancellation (e.g. a wedged background
// subprocess), it closes and archives the wedged session so the member gets a clean session.
// When the room is active and unread messages are waiting in the member's mailbox,
// they are automatically drained after abort settlement.
func (m *Manager) AbortMember(ctx context.Context, roomID, coworkerID string) (protocol.WorkroomMember, error) {
	return m.abortMemberInternal(ctx, roomID, coworkerID, true)
}

func (m *Manager) abortMemberInternal(ctx context.Context, roomID, coworkerID string, drainUnread bool) (protocol.WorkroomMember, error) {
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		return protocol.WorkroomMember{}, err
	}
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	m.stopTurnStallWatchLocked(st)
	m.stopWrapupWatchLocked(st)
	m.stopAutoRotateTimerLocked(st)
	st.delivering = false
	st.deferredTurnFinished = false
	st.deferredTurnErr = nil
	st.refreshPhase = refreshPhaseNone
	st.pendingRefreshNote = ""
	wasActive := st.inFlight || member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput
	var abortedMaxClaimedID int64
	if wasActive {
		st.aborted = true
		if drainUnread {
			for msgID := range st.claimedMsgIDs {
				if msgID > abortedMaxClaimedID {
					abortedMaxClaimedID = msgID
				}
			}
		}
	}
	if member.SessionID != "" && member.SessionAgentType != "" {
		key := runtime.SessionKey{AgentType: member.SessionAgentType, SessionID: member.SessionID}
		m.sessionIndex[key] = mk
		st.sessionKey = key
	}
	st.aborting = true
	st.turnDispatched = false
	st.turnGen++
	// Keep inFlight=true while CancelTurn settles so concurrent scheduleDelivery calls
	// cannot race into SendPrompt and hit SESSION_BUSY.
	st.inFlight = true
	abortGen := st.turnGen
	preAbortCallbackSeq := st.turnFinishedSeq
	m.mu.Unlock()

	var (
		forceClosed   bool
		rtSeqProvider runtimeTurnSeqProvider
		rtSeqBefore   uint64
	)
	if m.rt != nil && member.SessionID != "" && member.SessionAgentType != "" {
		key := runtime.SessionKey{AgentType: member.SessionAgentType, SessionID: member.SessionID}
		if tp, ok := m.rt.(runtimeTurnSeqProvider); ok {
			rtSeqProvider = tp
			rtSeqBefore = tp.TurnFinishedSeq(key.AgentType, key.SessionID)
		}
		cancelErr := m.rt.CancelTurn(ctx, key.AgentType, key.SessionID)

		// Wait briefly for cooperative cancel to settle in runtime.Manager.
		settleTimeout := m.abortSettleTimeout
		if settleTimeout <= 0 {
			settleTimeout = defaultAbortSettleTimeout
		}
		if cancelErr == nil && m.rt.IsSessionBusy(key.AgentType, key.SessionID) {
			deadline := time.Now().Add(settleTimeout)
			for m.rt.IsSessionBusy(key.AgentType, key.SessionID) && time.Now().Before(deadline) {
				if ctx != nil && ctx.Err() != nil {
					break
				}
				time.Sleep(25 * time.Millisecond)
			}
		}

		// If the runtime session is STILL busy (CLI ignored session/cancel, e.g. hung
		// background child process), force-close and archive the wedged session so
		// future turns start clean instead of hanging or failing on the wedged session.
		if cancelErr != nil || m.rt.IsSessionBusy(key.AgentType, key.SessionID) {
			forceClosed = true
			m.mu.Lock()
			if cur, ok := m.sessionIndex[key]; ok && cur == mk {
				delete(m.sessionIndex, key)
			}
			m.mu.Unlock()
			m.rt.CloseSession(context.Background(), key.AgentType, key.SessionID)
			_ = m.store.ArchiveActiveMemberSession(roomID, coworkerID, "Previous session was aborted after becoming unresponsive and was reset.")
		} else if rtSeqProvider != nil {
			// runtime.Manager clears busy and bumps TurnFinishedSeq under runtime.mu
			// BEFORE invoking turnFinishedListeners. Wait briefly for those in-flight
			// aborted-turn callback(s) to arrive while aborting/inFlight is still held.
			rtSeqAfter := rtSeqProvider.TurnFinishedSeq(key.AgentType, key.SessionID)
			if rtSeqAfter > rtSeqBefore {
				expected := rtSeqAfter - rtSeqBefore
				waitCap := settleTimeout
				if waitCap > 250*time.Millisecond {
					waitCap = 250 * time.Millisecond
				}
				cbDeadline := time.Now().Add(waitCap)
				for {
					m.mu.Lock()
					received := st.turnFinishedSeq - preAbortCallbackSeq
					m.mu.Unlock()
					if received >= expected || time.Now().After(cbDeadline) {
						break
					}
					if ctx != nil && ctx.Err() != nil {
						break
					}
					time.Sleep(5 * time.Millisecond)
				}
			}
		}
	}

	// When Owner explicitly aborts an active in-flight turn (e.g. during cold-start CreateSession
	// before finishBatchWatermarkAdvance runs), advance the watermark past the aborted turn's
	// already-claimed messages so drainUnread below only drains truly newer messages rather than
	// immediately re-dispatching the exact turn the Owner just aborted.
	if drainUnread && abortedMaxClaimedID > 0 {
		_, _ = m.store.AdvanceMemberWatermark(roomID, coworkerID, abortedMaxClaimedID)
	}

	idle := MemberStatusIdle
	emptyErr := ""
	updated, err := m.store.UpdateWorkroomMember(roomID, coworkerID, MemberPatch{
		Status:    &idle,
		LastError: &emptyErr,
	})
	// Snapshot runtime TurnFinishedSeq BEFORE acquiring m.mu (st.aborting && st.inFlight
	// still guard the member slot, avoiding coworker.mu -> runtime.mu lock nesting).
	var rtSeqAfter uint64
	if !forceClosed && rtSeqProvider != nil && member.SessionID != "" && member.SessionAgentType != "" {
		rtSeqAfter = rtSeqProvider.TurnFinishedSeq(member.SessionAgentType, member.SessionID)
	}
	m.mu.Lock()
	if cur, ok := m.members[mk]; ok && cur.turnGen == abortGen {
		if forceClosed {
			cur.staleTurnFinishesToIgnore = 0
		} else if rtSeqAfter > rtSeqBefore {
			expected := rtSeqAfter - rtSeqBefore
			received := cur.turnFinishedSeq - preAbortCallbackSeq
			if expected > received {
				cur.staleTurnFinishesToIgnore += int(expected - received)
			}
		}
		cur.aborting = false
		cur.aborted = false
		cur.inFlight = false
		cur.turnDispatched = false
		cur.claimedMsgIDs = nil
		cur.nudgeAttempted = false
		cur.explicitIdle = false
	}
	m.mu.Unlock()
	if err != nil {
		return protocol.WorkroomMember{}, err
	}
	m.emitMemberStatus(roomID, updated)
	m.drainPendingRoomDeliveries(roomID)

	if drainUnread && !m.isReadOnly() {
		if freshRoom, rerr := m.store.GetWorkroom(roomID); rerr == nil && freshRoom.Status == WorkroomStatusActive {
			if unread, uerr := m.unreadAddressedMessages(freshRoom, coworkerID, MaxMessagePageLimit); uerr == nil && len(unread) > 0 {
				// Owner explicitly triggered recovery abort; drain queued unread messages immediately.
				m.scheduleDelivery(roomID, coworkerID, false)
			}
		}
	}
	return updated, nil
}
