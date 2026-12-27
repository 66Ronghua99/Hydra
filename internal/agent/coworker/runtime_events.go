package coworker

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) onRuntimeTurnFinished(key runtime.SessionKey, turnErr error) {
	m.mu.Lock()
	if ds, isDraft := m.draftSessions[key]; isDraft {
		delete(m.draftSessions, key)
		m.mu.Unlock()
		select {
		case ds.doneCh <- draftTurnResult{err: turnErr}:
		default:
		}
		return
	}
	if _, isSetup := m.setupBySessionKey[key]; isSetup {
		m.mu.Unlock()
		m.handleSetupTurnFinished(key, turnErr)
		return
	}
	mk, known := m.sessionIndex[key]
	if !known {
		// Buffer only while a CreateSession call is actively in flight so unrelated
		// human/bot sessions can never permanently saturate or leak earlyTurnFinished.
		if m.pendingCreates > 0 && len(m.earlyTurnFinished) < 128 {
			m.earlyTurnFinished[key] = turnErr
		}
		m.mu.Unlock()
		return
	}
	st := m.ensureMemberStateLocked(mk)
	// Absorb callbacks arriving while AbortMember is settling CancelTurn without
	// clearing inFlight (abortMemberInternal owns the inFlight slot until settled).
	if st.aborting {
		st.turnFinishedSeq++
		st.aborted = false
		m.mu.Unlock()
		return
	}
	// Absorb delayed callbacks from a previously aborted turn on the same SessionKey
	// before they can defer onto or prematurely end a newly started turn.
	if st.staleTurnFinishesToIgnore > 0 {
		st.staleTurnFinishesToIgnore--
		st.turnFinishedSeq++
		m.mu.Unlock()
		return
	}
	// If a new turn reserved inFlight in scheduleDeliveryWithOptions but has not yet
	// dispatched CreateSession/SendPrompt to the runtime, any callback is strictly stale.
	if st.inFlight && !st.turnDispatched {
		st.turnFinishedSeq++
		m.mu.Unlock()
		return
	}
	if st.delivering {
		st.deferredTurnFinished = true
		st.deferredTurnErr = turnErr
		m.mu.Unlock()
		return
	}
	inFlight := st.inFlight
	gen := st.turnGen
	m.mu.Unlock()

	// Defense-in-depth (outside m.mu to avoid lock nesting): runtime.Manager always
	// clears busy state BEFORE firing turnFinishedListeners. If the runtime session
	// is currently busy on an active turn, this callback must be a delayed stale
	// notification from an earlier turn and must NOT terminate the active turn.
	if inFlight && m.rt != nil && m.rt.IsSessionBusy(key.AgentType, key.SessionID) {
		m.mu.Lock()
		if cur, ok := m.members[mk]; ok && cur.inFlight && cur.turnGen == gen {
			cur.turnFinishedSeq++
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()
	}

	m.handleTurnFinished(key, turnErr)
}

func (m *Manager) handleTurnFinished(key runtime.SessionKey, turnErr error) {
	m.handleTurnFinishedInternal(key, turnErr, false, 0, 0)
}

func (m *Manager) handleTurnFinishedForGen(key runtime.SessionKey, turnErr error, expectedGen uint64, expectedSeq uint64) {
	m.handleTurnFinishedInternal(key, turnErr, true, expectedGen, expectedSeq)
}

func (m *Manager) handleTurnFinishedInternal(key runtime.SessionKey, turnErr error, checkGen bool, expectedGen uint64, expectedSeq uint64) {
	m.mu.Lock()
	mk, ok := m.sessionIndex[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	st := m.ensureMemberStateLocked(mk)
	if checkGen {
		if !st.inFlight || st.aborting || st.turnGen != expectedGen || st.turnFinishedSeq != expectedSeq {
			m.mu.Unlock()
			return
		}
	}
	st.turnFinishedSeq++
	m.stopTurnStallWatchLocked(st)
	m.stopWrapupWatchLocked(st)
	if st.aborted {
		st.aborted = false
		releasedSlot := false
		if !st.aborting {
			st.inFlight = false
			st.turnDispatched = false
			releasedSlot = true
		}
		m.mu.Unlock()
		if releasedSlot {
			m.drainPendingRoomDeliveries(mk.roomID)
		}
		return
	}
	if !st.inFlight {
		m.mu.Unlock()
		// Self-heal: when a bound session's real turn finishes cleanly (turnErr == nil)
		// while st.inFlight was unexpectedly false, recover any member left stuck in
		// error/running/waiting_input back to idle and drain unread messages.
		if turnErr == nil && (m.rt == nil || !m.rt.IsSessionBusy(key.AgentType, key.SessionID)) {
			m.reconcileCleanTurnWithoutInFlight(mk, key)
		}
		return
	}
	sentCount := st.sentInCurrentTurn
	explicitIdle := st.explicitIdle
	nudgeAttempted := st.nudgeAttempted
	watchdogTurn := st.watchdogTurn
	wasWrappingUp := st.refreshPhase == refreshPhaseWrappingUp
	wasQueuedWrapup := st.refreshPhase == refreshPhaseQueuedForWrapup
	queuedRefreshNote := st.pendingRefreshNote
	if wasWrappingUp {
		// Atomically claim sole ownership of Phase 1 wrap-up finalization so a
		// concurrent wrapupTimeout or forceResetMember cannot also rotate.
		st.refreshPhase = refreshPhaseNone
		st.pendingRefreshNote = ""
		st.turnGen++
	}
	m.mu.Unlock()

	room, err := m.store.GetWorkroom(mk.roomID)
	if err != nil {
		m.clearInFlight(mk.roomID, mk.coworkerID)
		return
	}
	member, err := m.store.GetWorkroomMember(mk.roomID, mk.coworkerID)
	if err != nil {
		m.clearInFlight(mk.roomID, mk.coworkerID)
		return
	}
	memberRT, err := m.store.GetMemberRuntimeState(mk.roomID, mk.coworkerID)
	if err != nil {
		m.clearInFlight(mk.roomID, mk.coworkerID)
		return
	}

	// 1. Deferred Context Refresh takes highest priority on turn completion.
	if strings.TrimSpace(memberRT.PendingRefreshSummary) != "" {
		m.mu.Lock()
		if cur, exists := m.members[mk]; exists {
			cur.refreshPhase = refreshPhaseNone
			cur.pendingRefreshNote = ""
		}
		m.mu.Unlock()
		m.executeDeferredRefresh(mk.roomID, mk.coworkerID, memberRT.PendingRefreshSummary, memberRT.PendingRefreshContinue)
		return
	}

	// 1b. Graceful Refresh Phase 1 completion without explicit `hydra coworker refresh` CLI call:
	//     NEVER trigger Silent Turn Nudge; extract final assistant text (or safe fallback) and rotate cleanly.
	if wasWrappingUp {
		m.mu.Lock()
		if cur, exists := m.members[mk]; exists {
			cur.refreshPhase = refreshPhaseNone
			cur.pendingRefreshNote = ""
		}
		m.mu.Unlock()
		summary := ""
		if turnErr != nil {
			summary = gracefulRefreshTimeoutSummary
		} else if extracted := strings.TrimSpace(m.extractFinalAssistantText(key, room, member)); extracted != "" {
			if len(extracted) > 4*1024 {
				extracted = truncateUTF8Bytes(extracted, 4*1024)
			}
			summary = extracted
		} else {
			summary = gracefulRefreshFallbackSummary
		}
		m.completeRefreshWithSummary(mk.roomID, mk.coworkerID, summary, "")
		return
	}

	// 2. Turn Error handling.
	if turnErr != nil {
		if wasQueuedWrapup {
			m.mu.Lock()
			if cur, exists := m.members[mk]; exists {
				cur.refreshPhase = refreshPhaseNone
				cur.pendingRefreshNote = ""
			}
			m.mu.Unlock()
			m.completeRefreshWithSummary(mk.roomID, mk.coworkerID, "Context reset after turn error during queued refresh.", "")
			return
		}
		errStatus := MemberStatusError
		errMsg := turnErr.Error()
		fails := member.ConsecutiveFailures + 1
		updated, uerr := m.store.UpdateWorkroomMember(mk.roomID, mk.coworkerID, MemberPatch{
			Status:              &errStatus,
			LastError:           &errMsg,
			ConsecutiveFailures: &fails,
		})
		m.clearInFlight(mk.roomID, mk.coworkerID)
		if uerr == nil {
			m.emitMemberStatus(mk.roomID, updated)
			m.notifyMemberFailure(room, updated, turnErr)
		}
		return
	}

	// 2b. Queued Graceful Refresh transitions directly into Phase 1 wrap-up turn right after
	//     the in-flight business turn completes (before draining unread inbox messages).
	if wasQueuedWrapup && room.Status != WorkroomStatusArchived && !m.isReadOnly() {
		if sentCount == 0 && !explicitIdle {
			if fallbackText := m.extractFinalAssistantText(key, room, member); fallbackText != "" {
				recipient := "@owner"
				if room.LeadCoworkerID != "" && room.LeadCoworkerID != member.CoworkerID {
					recipient = room.LeadCoworkerID
				}
				_, _, _ = m.PostMessage(m.baseCtx(), PostMessageInput{
					RoomID:     room.ID,
					SenderType: SenderTypeCoworker,
					SenderID:   member.CoworkerID,
					Recipients: []string{recipient},
					Kind:       MessageKindFallbackReply,
					BodyMD:     fallbackText,
				})
			}
		}
		m.mu.Lock()
		cur := m.ensureMemberStateLocked(mk)
		cur.inFlight = true
		cur.turnDispatched = false
		cur.refreshPhase = refreshPhaseWrappingUp
		cur.pendingRefreshNote = queuedRefreshNote
		cur.sentInCurrentTurn = 0
		cur.explicitIdle = false
		cur.nudgeAttempted = false
		cur.watchdogTurn = false
		cur.aborted = false
		cur.turnGen++
		cur.turnStartedAt = m.nowTime()
		wrapGen := cur.turnGen
		m.mu.Unlock()

		m.wg.Add(1)
		go func() {
			defer m.wg.Done()
			m.runGracefulWrapupTurn(mk.roomID, mk.coworkerID, wrapGen, queuedRefreshNote)
		}()
		return
	}

	// 3. Silent Turn Safeguard (sent_in_current_turn == 0 && !explicit_idle).
	var finalAssistantText string
	extractedAssistantText := false
	getFinalAssistantText := func() string {
		if !extractedAssistantText {
			finalAssistantText = m.extractFinalAssistantText(key, room, member)
			extractedAssistantText = true
		}
		return finalAssistantText
	}

	if sentCount == 0 && !explicitIdle {
		if len(room.Members) > 1 && room.Status == WorkroomStatusActive && !nudgeAttempted && !m.isReadOnly() {
			// 1-shot auto-nudge on the same persistent session.
			m.mu.Lock()
			st.nudgeAttempted = true
			st.inFlight = true
			st.turnDispatched = false
			st.turnGen++
			st.turnStartedAt = m.nowTime()
			nudgeGen := st.turnGen
			m.mu.Unlock()

			cliPrefix := m.buildMemberCLIPrefix(room.ID, member.CoworkerID)
			nudgePrompt := FormatSilentTurnNudge(room, member, cliPrefix)
			m.wg.Add(1)
			go func() {
				defer m.wg.Done()
				m.sendSameSessionFollowup(room, member, key, nudgePrompt, nudgeGen)
			}()
			return
		}

		// Already nudged (or solo room): check final assistant text and record fallback_reply if non-empty.
		if fallbackText := getFinalAssistantText(); fallbackText != "" {
			recipient := "@owner"
			if room.LeadCoworkerID != "" && room.LeadCoworkerID != member.CoworkerID {
				recipient = room.LeadCoworkerID
			}
			_, _, _ = m.PostMessage(m.baseCtx(), PostMessageInput{
				RoomID:     room.ID,
				SenderType: SenderTypeCoworker,
				SenderID:   member.CoworkerID,
				Recipients: []string{recipient},
				Kind:       MessageKindFallbackReply,
				BodyMD:     fallbackText,
			})
		}
	}

	// Record Layer 1 assistant output bytes before marking idle so the emitted
	// WorkroomMemberStatus event carries fresh ContextHealth telemetry.
	if assistantText := getFinalAssistantText(); len(assistantText) > 0 {
		_ = m.store.RecordSessionAssistantTelemetry(mk.roomID, mk.coworkerID, key.SessionID, len(assistantText))
	}

	// 4. Mark member idle & reset consecutive_failures.
	idle := MemberStatusIdle
	zero := 0
	emptyErr := ""
	now := time.Now().Unix()
	updated, uerr := m.store.UpdateWorkroomMember(mk.roomID, mk.coworkerID, MemberPatch{
		Status:              &idle,
		LastError:           &emptyErr,
		ConsecutiveFailures: &zero,
		LastActiveAt:        &now,
	})
	m.clearInFlight(mk.roomID, mk.coworkerID)
	if uerr == nil {
		m.emitMemberStatus(mk.roomID, updated)
	}

	// Drain any newly arrived unread messages for this member.
	if freshRoom, rerr := m.store.GetWorkroom(mk.roomID); rerr == nil && freshRoom.Status == WorkroomStatusActive && !m.isReadOnly() {
		if unread, err := m.unreadAddressedMessages(freshRoom, mk.coworkerID, MaxMessagePageLimit); err == nil && len(unread) > 0 {
			m.scheduleDelivery(mk.roomID, mk.coworkerID, isCoworkerTriggeredBatch(unread))
			return
		}
	}

	// 4b. Optional opt-in idle auto-rotation when the session is Heavy and mailbox is empty.
	m.maybeScheduleIdleAutoRotate(mk.roomID, mk.coworkerID)

	// 5. Idle Room Watchdog (only if this was not already a watchdog turn).
	if !watchdogTurn {
		m.maybeTriggerIdleWatchdog(mk.roomID)
	}
}

func (m *Manager) executeDeferredRefresh(roomID, coworkerID, summary, continuePrompt string) {
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		m.clearInFlight(roomID, coworkerID)
		return
	}

	if member.SessionID != "" && member.SessionAgentType != "" {
		oldKey := runtime.SessionKey{
			AgentType: member.SessionAgentType,
			SessionID: member.SessionID,
		}
		m.mu.Lock()
		delete(m.sessionIndex, oldKey)
		if cur, ok := m.members[memberKey{roomID: roomID, coworkerID: coworkerID}]; ok {
			cur.staleTurnFinishesToIgnore = 0
		}
		m.mu.Unlock()
		if m.rt != nil {
			m.rt.CloseSession(m.baseCtx(), oldKey.AgentType, oldKey.SessionID)
		}
	}

	_ = m.store.ArchiveActiveMemberSession(roomID, coworkerID, summary)

	idle := MemberStatusIdle
	zero := 0
	emptyErr := ""
	updated, uerr := m.store.UpdateWorkroomMember(roomID, coworkerID, MemberPatch{
		Status:              &idle,
		LastError:           &emptyErr,
		ConsecutiveFailures: &zero,
	})
	m.clearInFlight(roomID, coworkerID)
	if uerr == nil {
		m.emitMemberStatus(roomID, updated)
	}

	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status != WorkroomStatusActive || m.isReadOnly() {
		return
	}

	unread, _ := m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
	if strings.TrimSpace(continuePrompt) != "" || len(unread) > 0 {
		m.scheduleDeliveryWithOptions(roomID, coworkerID, false, summary, continuePrompt, false)
	}
}

func (m *Manager) reconcileCleanTurnWithoutInFlight(mk memberKey, key runtime.SessionKey) {
	member, err := m.store.GetWorkroomMember(mk.roomID, mk.coworkerID)
	if err != nil {
		return
	}
	if member.SessionID != key.SessionID || member.SessionAgentType != key.AgentType {
		return
	}
	if member.Status != MemberStatusError &&
		member.Status != MemberStatusRunning &&
		member.Status != MemberStatusWaitingInput {
		return
	}
	room, rerr := m.store.GetWorkroom(mk.roomID)
	if rerr != nil || room.Status == WorkroomStatusArchived {
		return
	}
	m.mu.Lock()
	if cur, ok := m.members[mk]; ok && (cur.inFlight || cur.aborting || cur.delivering) {
		m.mu.Unlock()
		return
	}
	m.mu.Unlock()
	if m.rt != nil && m.rt.IsSessionBusy(key.AgentType, key.SessionID) {
		return
	}

	idle := MemberStatusIdle
	zero := 0
	emptyErr := ""
	now := m.nowTime().Unix()
	updated, uerr := m.store.UpdateWorkroomMember(mk.roomID, mk.coworkerID, MemberPatch{
		Status:              &idle,
		LastError:           &emptyErr,
		ConsecutiveFailures: &zero,
		LastActiveAt:        &now,
	})
	if uerr == nil {
		m.emitMemberStatus(mk.roomID, updated)
	}

	if room.Status == WorkroomStatusActive && !m.isReadOnly() {
		if freshRoom, ferr := m.store.GetWorkroom(mk.roomID); ferr == nil && freshRoom.Status == WorkroomStatusActive {
			if unread, uerr := m.unreadAddressedMessages(freshRoom, mk.coworkerID, MaxMessagePageLimit); uerr == nil && len(unread) > 0 {
				m.scheduleDelivery(mk.roomID, mk.coworkerID, isCoworkerTriggeredBatch(unread))
			}
		}
	}
}

func (m *Manager) sendSameSessionFollowup(room protocol.WorkroomSummary, member protocol.WorkroomMember, key runtime.SessionKey, prompt string, turnGen uint64) {
	ctx := m.baseCtx()
	if ctx.Err() != nil {
		m.revertMemberIdle(room.ID, member.CoworkerID)
		return
	}
	detail, err := m.roster.Get(member.ScopeRoot, member.CoworkerID)
	if err != nil {
		m.handleDeliveryErrorForGen(room, member, fmt.Errorf("load coworker blueprint: %w", err), turnGen)
		return
	}
	primaryDir, additionalDirs, isMemberRO, _, err := m.resolveRuntimeWorkspaces(room, member, key.AgentType)
	if err != nil {
		m.handleDeliveryErrorForGen(room, member, err, turnGen)
		return
	}
	patch := m.buildRuntimePatch(detail, key.AgentType, isMemberRO, additionalDirs)
	mk := memberKey{roomID: room.ID, coworkerID: member.CoworkerID}

	m.mu.Lock()
	st, ok := m.members[mk]
	if !ok || st.turnGen != turnGen || !st.inFlight || st.aborting {
		m.mu.Unlock()
		return
	}
	m.sessionIndex[key] = mk
	st.sessionKey = key
	st.delivering = true
	st.turnDispatched = true
	st.deferredTurnFinished = false
	st.deferredTurnErr = nil
	m.mu.Unlock()

	rpcErr := m.rt.SendPrompt(ctx, key.AgentType, key.SessionID, primaryDir, runtime.PromptInput{Text: prompt}, patch)
	if rpcErr != nil {
		if rpcErr.Code == protocol.ErrSessionBusy {
			var (
				active      bool
				deferredErr error
				seqBefore   uint64
			)
			m.mu.Lock()
			if cur, exists := m.members[mk]; exists && cur.inFlight && cur.turnGen == turnGen && !cur.aborting {
				cur.delivering = false
				deferredErr = cur.deferredTurnErr
				cur.deferredTurnFinished = false
				cur.deferredTurnErr = nil
				cur.inFlight = true
				cur.turnDispatched = true
				cur.aborted = false
				seqBefore = cur.turnFinishedSeq
				active = true
			}
			m.mu.Unlock()
			if !active {
				return
			}
			if !m.rt.IsSessionBusy(key.AgentType, key.SessionID) {
				m.handleTurnFinishedForGen(key, deferredErr, turnGen, seqBefore)
				return
			}
			m.startTurnStallWatch(mk, key, turnGen)
			return
		}
		m.mu.Lock()
		if cur, exists := m.members[mk]; exists && cur.turnGen == turnGen {
			cur.delivering = false
			cur.deferredTurnFinished = false
			cur.deferredTurnErr = nil
		}
		m.mu.Unlock()
		m.handleDeliveryErrorForGen(room, member, errors.New(rpcErr.Message), turnGen)
		return
	}

	var (
		earlyFinished bool
		earlyErr      error
		sameGen       bool
		seqBefore     uint64
	)
	m.mu.Lock()
	if cur, exists := m.members[mk]; exists && cur.inFlight && cur.turnGen == turnGen && !cur.aborting {
		sameGen = true
		cur.delivering = false
		if cur.deferredTurnFinished {
			earlyFinished = true
			earlyErr = cur.deferredTurnErr
			cur.deferredTurnFinished = false
			cur.deferredTurnErr = nil
		}
		seqBefore = cur.turnFinishedSeq
	}
	m.mu.Unlock()
	if !sameGen {
		return
	}
	if earlyFinished && (m.rt == nil || !m.rt.IsSessionBusy(key.AgentType, key.SessionID)) {
		m.handleTurnFinishedForGen(key, earlyErr, turnGen, seqBefore)
		return
	}
	m.startTurnStallWatch(mk, key, turnGen)
}

func (m *Manager) buildMemberCLIPrefix(roomID, coworkerID string) string {
	tokenFilePath := ""
	ctxFilePath := ""
	if m.store != nil {
		if tok, err := m.store.GetWorkroomToken(roomID); err == nil && tok != "" {
			if tf, cf, werr := m.writeMemberAuthFiles(roomID, coworkerID, tok); werr == nil {
				tokenFilePath = tf
				ctxFilePath = cf
			}
		}
	}
	return m.coworkerCLIPrefixForMember(roomID, coworkerID, tokenFilePath, ctxFilePath)
}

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

func (m *Manager) onRuntimeInteractionRequested(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	if ds, isDraft := m.draftSessions[key]; isDraft && ds != nil {
		shuttingDown := m.shuttingDown
		if !shuttingDown {
			m.wg.Add(1)
		}
		m.mu.Unlock()
		if !shuttingDown {
			go func() {
				defer m.wg.Done()
				m.handleDraftInteraction(key, item)
			}()
		}
		return
	}
	if _, isSetup := m.setupBySessionKey[key]; isSetup {
		m.mu.Unlock()
		m.handleSetupInteractionRequested(key, item)
		return
	}
	_, known := m.sessionIndex[key]
	if !known {
		if m.pendingCreates > 0 && len(m.earlyInteractions) < 128 {
			m.earlyInteractions[key] = append(m.earlyInteractions[key], item)
		}
		m.mu.Unlock()
		return
	}
	m.mu.Unlock()

	m.handleInteractionRequested(key, item)
}

func (m *Manager) handleInteractionRequested(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	mk, ok := m.sessionIndex[key]
	m.mu.Unlock()
	if !ok {
		return
	}

	waiting := MemberStatusWaitingInput
	if updated, err := m.store.UpdateWorkroomMember(mk.roomID, mk.coworkerID, MemberPatch{
		Status: &waiting,
	}); err == nil {
		m.emitMemberStatus(mk.roomID, updated)
	}

	needsOwner := true
	if updatedRoom, err := m.store.UpdateWorkroom(mk.roomID, WorkroomPatch{
		NeedsOwnerAttention: &needsOwner,
	}); err == nil {
		m.emitWorkroomUpdated(updatedRoom)
		title := fmt.Sprintf("[%s] %s needs approval", updatedRoom.Title, mk.coworkerID)
		body := strings.TrimSpace(item.Title)
		if body == "" {
			body = strings.TrimSpace(item.Summary)
		}
		if body == "" {
			body = strings.TrimSpace(item.Detail)
		}
		if body == "" {
			body = "Runtime session is awaiting Owner input."
		}
		m.notifyOwner(mk.roomID, title, singleLinePreview(body, 200))
	}
}

func (m *Manager) onRuntimeInteractionResolved(key runtime.SessionKey, interactionID string) {
	m.mu.Lock()
	if _, isSetup := m.setupBySessionKey[key]; isSetup {
		m.mu.Unlock()
		m.handleSetupInteractionResolved(key, interactionID)
		return
	}
	mk, ok := m.sessionIndex[key]
	var inFlight bool
	if ok {
		if st, exists := m.members[mk]; exists {
			inFlight = st.inFlight
		}
	}
	m.mu.Unlock()
	if !ok {
		return
	}

	if m.rt != nil && len(m.rt.PendingInteractions(key.AgentType, key.SessionID)) > 0 {
		return
	}

	nextStatus := MemberStatusIdle
	if inFlight {
		nextStatus = MemberStatusRunning
	}
	if updated, err := m.store.UpdateWorkroomMember(mk.roomID, mk.coworkerID, MemberPatch{
		Status: &nextStatus,
	}); err == nil {
		m.emitMemberStatus(mk.roomID, updated)
	}
}

func (m *Manager) extractFinalAssistantText(key runtime.SessionKey, room protocol.WorkroomSummary, member protocol.WorkroomMember) string {
	if m.rt == nil {
		return ""
	}
	if md := strings.TrimSpace(m.rt.LastCompletedMarkdown(key.AgentType, key.SessionID)); md != "" {
		return md
	}
	primaryDir := primaryWorkspaceDir(room)
	live, rpcErr := m.rt.GetSessionLiveState(m.baseCtx(), key.AgentType, key.SessionID, primaryDir, false)
	if rpcErr != nil || live == nil {
		return ""
	}
	return extractLiveStateText(live)
}

func extractLiveStateText(live *protocol.SessionLiveState) string {
	if live == nil {
		return ""
	}
	var parts []string
	for _, seg := range live.LiveSegments {
		if t := strings.TrimSpace(seg.Markdown); t != "" {
			parts = append(parts, t)
		}
	}
	if len(parts) > 0 {
		return strings.TrimSpace(strings.Join(parts, "\n\n"))
	}
	return strings.TrimSpace(live.StreamingMarkdown)
}
