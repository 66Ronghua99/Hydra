package coworker

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// scheduleDelivery coalesces all unread addressed messages for a member and wakes
// its persistent CLI session if the member is idle and autonomy guards permit.
func (m *Manager) scheduleDelivery(roomID, coworkerID string, coworkerTriggered bool) {
	m.scheduleDeliveryWithOptions(roomID, coworkerID, coworkerTriggered, "", "", false)
}

func (m *Manager) scheduleDeliveryWithOptions(roomID, coworkerID string, coworkerTriggered bool, handoffSummary, extraPrompt string, watchdogTurn bool) {
	if m.rt == nil || m.isReadOnly() {
		return
	}
	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status != WorkroomStatusActive {
		return
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		return
	}

	var unread []protocol.WorkroomMessage
	if extraPrompt == "" {
		unread, err = m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
		if err != nil || len(unread) == 0 {
			return
		}
	} else {
		// Also include any unread addressed messages alongside continuation/watchdog prompt when not watchdog.
		if !watchdogTurn {
			unread, _ = m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
		}
	}

	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	priority := RoleDispatchPriority(coworkerID, room.LeadCoworkerID, member.RoleTag)
	m.mu.Lock()
	if m.ctx.Err() != nil || m.readOnly {
		m.mu.Unlock()
		return
	}
	if room.Status == WorkroomStatusActive && strings.TrimSpace(room.LeadCoworkerID) != "" {
		m.activeRoomLead[room.ID] = strings.TrimSpace(room.LeadCoworkerID)
	} else {
		delete(m.activeRoomLead, room.ID)
	}
	st := m.ensureMemberStateLocked(mk)
	if st.inFlight || member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput {
		m.mu.Unlock()
		return
	}

	// Enforce per-room concurrent turn gate (default 6, priority: lead > sub_lead > assistant > member > FIFO).
	activeInRoom := m.activeRoomTurnsLocked(roomID)
	if m.maxConcurrentMemberTurns > 0 && activeInRoom >= m.maxConcurrentMemberTurns {
		m.enqueuePendingDeliveryLocked(&queuedDelivery{
			roomID:            roomID,
			coworkerID:        coworkerID,
			priority:          priority,
			coworkerTriggered: coworkerTriggered,
			handoffSummary:    handoffSummary,
			extraPrompt:       extraPrompt,
			watchdogTurn:      watchdogTurn,
		})
		m.mu.Unlock()
		return
	}

	// Remove any stale queued entry for this member now that it claimed a slot.
	if roomQ, ok := m.pendingDeliveries[roomID]; ok {
		delete(roomQ, coworkerID)
		if len(roomQ) == 0 {
			delete(m.pendingDeliveries, roomID)
		}
	}

	// Reserve execution slot before releasing lock.
	m.stopAutoRotateTimerLocked(st)
	st.inFlight = true
	st.turnDispatched = false
	st.turnGen++
	st.turnStartedAt = m.nowTime()
	st.sentInCurrentTurn = 0
	st.explicitIdle = false
	st.nudgeAttempted = false
	st.watchdogTurn = watchdogTurn
	st.aborted = false
	turnGen := st.turnGen
	m.mu.Unlock()

	// Two-Level Autonomy Fuse check for coworker-triggered automatic wakeups.
	if coworkerTriggered && !watchdogTurn {
		blocked, softNoticeForTarget := m.checkAndAdvanceFuse(room, coworkerID)
		if blocked {
			m.mu.Lock()
			if cur, ok := m.members[mk]; ok && cur.turnGen == turnGen {
				cur.inFlight = false
				cur.turnDispatched = false
			}
			delete(m.pendingDeliveries, roomID)
			delete(m.activeRoomLead, roomID)
			m.mu.Unlock()
			return
		}
		if softNoticeForTarget {
			// Re-query unread so the Room Lead receives the soft-escalation notice on this turn.
			if refreshed, rerr := m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit); rerr == nil && len(refreshed) > 0 {
				unread = refreshed
			}
		}
	}

	running := MemberStatusRunning
	emptyErr := ""
	now := time.Now().Unix()
	updatedMember, uerr := m.store.UpdateWorkroomMember(roomID, coworkerID, MemberPatch{
		Status:       &running,
		LastError:    &emptyErr,
		LastActiveAt: &now,
	})
	if uerr != nil {
		m.mu.Lock()
		if cur, ok := m.members[mk]; ok && cur.turnGen == turnGen {
			cur.inFlight = false
			cur.turnDispatched = false
		}
		m.mu.Unlock()
		m.drainPendingRoomDeliveries(roomID)
		return
	}
	m.emitMemberStatus(roomID, updatedMember)

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		m.deliverTurn(room, updatedMember, unread, handoffSummary, extraPrompt, turnGen)
	}()
}

// checkAndAdvanceFuse increments autonomous_turns_since_owner and enforces
// Soft Escalation (default 10) and Hard Fuse (default 40, 0 = unlimited).
// Returns (blocked, softNoticeForTarget):
//   - blocked is true if the Hard Fuse paused the room and delivery must be aborted.
//   - softNoticeForTarget is true if a soft-escalation system_notice was just appended
//     addressed to targetCoworkerID (so the caller should re-query unread messages).
func (m *Manager) checkAndAdvanceFuse(room protocol.WorkroomSummary, targetCoworkerID string) (bool, bool) {
	turns, err := m.store.IncrementAutonomousTurns(room.ID)
	if err != nil {
		return false, false
	}

	// Hard Fuse: 0 means unlimited.
	if room.MaxAutonomousTurns > 0 && turns >= room.MaxAutonomousTurns {
		updated, transitioned, uerr := m.store.TransitionRoomToHardFuse(room.ID)
		if uerr == nil && transitioned {
			m.emitWorkroomUpdated(updated)
			notice, nerr := m.store.AppendMessage(protocol.WorkroomMessage{
				RoomID:     room.ID,
				SenderType: SenderTypeSystem,
				SenderID:   "system",
				Recipients: []string{"@owner"},
				Kind:       MessageKindSystemNotice,
				BodyMD:     fmt.Sprintf("Autonomous hard fuse reached (%d/%d turns since last Owner message). Workroom paused awaiting Owner review.", turns, room.MaxAutonomousTurns),
			})
			if nerr == nil {
				m.emitWorkroomMessage(room.ID, notice)
			}
			m.notifyOwner(room.ID, fmt.Sprintf("[%s] Hard fuse paused room", room.Title),
				fmt.Sprintf("Reached %d autonomous turns without Owner input.", turns))
		}
		return true, false
	}

	// Soft Escalation at multiples of soft_escalate_turns.
	if room.SoftEscalateTurns > 0 && turns%room.SoftEscalateTurns == 0 {
		marked, merr := m.store.TryMarkSoftEscalated(room.ID, turns)
		if merr == nil && marked {
			if room.LeadCoworkerID != "" {
				notice, nerr := m.store.AppendMessage(protocol.WorkroomMessage{
					RoomID:     room.ID,
					SenderType: SenderTypeSystem,
					SenderID:   "system",
					Recipients: []string{room.LeadCoworkerID},
					Kind:       MessageKindSystemNotice,
					BodyMD: fmt.Sprintf(
						"Soft escalation check (%d autonomous turns since last Owner message). As ★ Lead, please review progress, mediate any loops, or escalate to `@owner` if a decision is needed.",
						turns,
					),
				})
				if nerr == nil {
					m.emitWorkroomMessage(room.ID, notice)
					if room.LeadCoworkerID != targetCoworkerID {
						m.scheduleDelivery(room.ID, room.LeadCoworkerID, false)
						return false, false
					}
					return false, true
				}
			} else {
				needsOwner := true
				if updated, uerr := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
					NeedsOwnerAttention: &needsOwner,
				}); uerr == nil {
					m.emitWorkroomUpdated(updated)
				}
				notice, nerr := m.store.AppendMessage(protocol.WorkroomMessage{
					RoomID:     room.ID,
					SenderType: SenderTypeSystem,
					SenderID:   "system",
					Recipients: []string{"@owner"},
					Kind:       MessageKindEscalation,
					BodyMD:     fmt.Sprintf("Soft escalation check (%d autonomous turns since last Owner message; no Room Lead assigned).", turns),
				})
				if nerr == nil {
					m.emitWorkroomMessage(room.ID, notice)
				}
				m.notifyOwner(room.ID, fmt.Sprintf("[%s] Soft escalation (%d turns)", room.Title, turns),
					"Workroom reached soft escalation threshold without a Room Lead.")
			}
		}
	}

	return false, false
}

func (m *Manager) deliverTurn(room protocol.WorkroomSummary, member protocol.WorkroomMember, unread []protocol.WorkroomMessage, handoffSummary, extraPrompt string, turnGen uint64) {
	ctx := m.baseCtx()
	if ctx.Err() != nil {
		m.revertMemberIdle(room.ID, member.CoworkerID)
		return
	}

	detail, err := m.roster.Get(member.ScopeRoot, member.CoworkerID)
	if err != nil {
		m.handleDeliveryError(room, member, fmt.Errorf("load coworker blueprint: %w", err))
		return
	}
	if detail.Summary.ScopeRoot != "" && detail.Summary.TrustStatus != TrustStatusTrusted {
		m.handleDeliveryError(room, member, fmt.Errorf("%w: repo-local coworker %q is %s", ErrUntrusted, member.CoworkerID, detail.Summary.TrustStatus))
		return
	}

	roomToken, err := m.store.GetWorkroomToken(room.ID)
	if err != nil {
		m.handleDeliveryError(room, member, fmt.Errorf("load workroom token: %w", err))
		return
	}

	memberRT, err := m.store.GetMemberRuntimeState(room.ID, member.CoworkerID)
	if err != nil {
		m.handleDeliveryError(room, member, fmt.Errorf("load member runtime state: %w", err))
		return
	}

	cli := strings.TrimSpace(detail.Summary.Runtime.CLI)
	if member.SessionID != "" && strings.TrimSpace(member.SessionAgentType) != "" {
		cli = strings.TrimSpace(member.SessionAgentType)
	}
	if cli == "" {
		cli = "codex"
	}

	primaryDir, additionalDirs, isMemberRO, scratchDir, err := m.resolveRuntimeWorkspaces(room, member, cli)
	if err != nil {
		m.handleDeliveryError(room, member, err)
		return
	}

	patch := m.buildRuntimePatch(detail, cli, isMemberRO, additionalDirs)

	// Always ensure the 0600 per-member derived token & context files exist before launching/resuming a turn,
	// even when needsBootstrap is false, so resumed sessions self-heal if either file was removed.
	tokenFilePath, ctxFilePath, err := m.writeMemberAuthFiles(room.ID, member.CoworkerID, roomToken)
	if err != nil {
		m.handleDeliveryError(room, member, fmt.Errorf("write workroom auth files: %w", err))
		return
	}

	// Collect in-memory images (truncating unread at message boundaries to stay within
	// per-turn caps) and resolve project_file references fresh from disk.
	var (
		batchUnread = unread
		batchImages []runtime.ResolvedImage
		batchFiles  []runtime.ResolvedFile
		formatOpts  InboxFormatOptions
	)
	if len(unread) > 0 {
		batchUnread, batchImages, batchFiles, formatOpts = m.collectBatchAttachments(room, unread, member.CoworkerID)
	}

	// Build prompt: one-time bootstrap preamble + unread batch, or incremental [Roster Delta] + unread batch.
	var promptParts []string
	targetRosterRev := room.RosterRev
	needsBootstrap := !memberRT.BootstrapSent || member.SessionID == ""
	if needsBootstrap && strings.TrimSpace(handoffSummary) == "" && strings.TrimSpace(memberRT.PendingRefreshSummary) != "" {
		handoffSummary = strings.TrimSpace(memberRT.PendingRefreshSummary)
	}
	if needsBootstrap {
		_, cowDir, _ := m.roster.CoworkerDir(member.ScopeRoot, member.CoworkerID)
		memPath := ""
		if cowDir != "" {
			memPath = filepath.Join(cowDir, coworkerMemoryFile)
		}
		roomMem, _ := m.ReadRoomMemory(room.ID)
		rawPendingCands, _ := m.store.ListPendingCandidatesForRoom(member.ScopeRoot, member.CoworkerID, room.ID)
		var pendingCands []protocol.MemoryCandidate
		for _, cand := range rawPendingCands {
			// Never inject quarantined high-risk prompt-injection candidates back into any session preamble.
			if strings.TrimSpace(cand.FlaggedReason) != "" {
				continue
			}
			pendingCands = append(pendingCands, cand)
		}
		_, privSkillsDir, privSkills, _ := m.roster.ListSkills(member.ScopeRoot, member.CoworkerID)
		preamble := BuildBootstrapPreamble(BootstrapPreambleInput{
			Room:              room,
			Member:            member,
			Blueprint:         detail,
			MemoryPath:        memPath,
			RoomMemoryMD:      roomMem,
			PendingCandidates: pendingCands,
			PrivateSkills:     privSkills,
			PrivateSkillsDir:  privSkillsDir,
			ScratchDir:        scratchDir,
			HandoffSummary:    handoffSummary,
			CoworkerSockPath:  m.sockPath,
			TokenFilePath:     tokenFilePath,
			ContextFilePath:   ctxFilePath,
			HydraBin:          m.hydraBin,
			EffectiveCLI:      cli,
		})
		promptParts = append(promptParts, preamble)
	}
	if strings.TrimSpace(extraPrompt) != "" {
		promptParts = append(promptParts, strings.TrimSpace(extraPrompt))
	}
	if !needsBootstrap && targetRosterRev > 0 && member.SeenRosterRev < targetRosterRev {
		if delta := m.BuildRosterDeltaPrompt(room, member.SeenRosterRev, targetRosterRev); delta != "" {
			promptParts = append(promptParts, delta)
		}
	}
	if len(batchUnread) > 0 {
		promptParts = append(promptParts, FormatInboxBatchWithOptions(batchUnread, formatOpts))
	}
	emittedHeavyReminder := false
	if member.SessionID != "" {
		if tel, ok, terr := m.store.GetActiveMemberSessionTelemetry(room.ID, member.CoworkerID, member.SessionID); terr == nil && ok {
			health := ComputeContextHealth(tel, m.store.getContextHealthThresholds())
			if ShouldEmitHeavyReminder(tel, health) {
				if reminder := FormatContextHealthReminder(tel, health); reminder != "" {
					promptParts = append(promptParts, reminder)
					emittedHeavyReminder = true
				}
			}
		}
	}
	promptText := strings.Join(promptParts, "\n\n")
	promptInput := runtime.PromptInput{
		Text:   promptText,
		Images: batchImages,
		Files:  batchFiles,
	}
	if !promptInput.HasContent() {
		m.revertMemberIdle(room.ID, member.CoworkerID)
		return
	}

	var (
		sessionID       string
		rpcErr          *protocol.RPCError
		creatingSession bool
	)
	defer func() {
		if creatingSession {
			m.endPendingCreate()
		}
	}()

	mk := memberKey{roomID: room.ID, coworkerID: member.CoworkerID}
	if member.SessionID == "" {
		m.mu.Lock()
		stCur, ok := m.members[mk]
		stale := !ok || stCur.turnGen != turnGen || !stCur.inFlight || stCur.aborting
		if !stale {
			stCur.staleTurnFinishesToIgnore = 0
		}
		m.mu.Unlock()
		if stale {
			return
		}
		m.beginPendingCreate()
		creatingSession = true
		sessionID, _, rpcErr = m.rt.CreateSession(ctx, cli, primaryDir, promptInput, patch)
		if rpcErr != nil {
			// Layer 2 cold-start guard: if the CLI handshake revealed image attachments are unsupported,
			// drop this member from the batch's pending image targets so subsequent plain-text recovery
			// turns are not stuck retrying the rejected image in an infinite loop.
			if len(batchImages) > 0 && isUnsupportedImageError(rpcErr) {
				m.releaseEphemeralImagesForTarget(batchUnread, member.CoworkerID)
			}
			// Watermark is intentionally NOT advanced on CreateSession failure.
			m.handleDeliveryErrorForGen(room, member, errors.New(rpcErr.Message), turnGen)
			return
		}
		if _, err := m.store.RecordMemberSession(room.ID, member.CoworkerID, cli, sessionID, handoffSummary); err != nil {
			m.rt.CloseSession(context.Background(), cli, sessionID)
			m.handleDeliveryErrorForGen(room, member, fmt.Errorf("record member session: %w", err), turnGen)
			return
		}
		m.recordKnownSession(cli, sessionID)
	} else {
		sessionID = member.SessionID
		key := runtime.SessionKey{AgentType: cli, SessionID: sessionID}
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

		rpcErr = m.rt.SendPrompt(ctx, cli, sessionID, primaryDir, promptInput, patch)
		if rpcErr != nil && rpcErr.Code == protocol.ErrSessionBusy {
			// Runtime session is busy with an active turn. Keep cur.delivering=true
			// while checking IsSessionBusy so any OnTurnFinished arriving during this
			// window lands safely in deferredTurnFinished instead of racing concurrently
			// into handleTurnFinished while we decide whether to retry.
			var (
				staleGen    bool
				shouldRetry bool
			)
			m.mu.Lock()
			if cur, exists := m.members[mk]; !exists || !cur.inFlight || cur.turnGen != turnGen || cur.aborting {
				staleGen = true
			} else if cur.deferredTurnFinished {
				cur.deferredTurnFinished = false
				cur.deferredTurnErr = nil
				shouldRetry = true
			}
			m.mu.Unlock()
			if staleGen {
				return
			}
			if !shouldRetry && !m.rt.IsSessionBusy(cli, sessionID) {
				m.mu.Lock()
				if cur, exists := m.members[mk]; !exists || !cur.inFlight || cur.turnGen != turnGen || cur.aborting {
					staleGen = true
				} else {
					cur.delivering = true
					cur.turnDispatched = true
					cur.deferredTurnFinished = false
					cur.deferredTurnErr = nil
					shouldRetry = true
				}
				m.mu.Unlock()
				if staleGen {
					return
				}
			}
			if shouldRetry {
				rpcErr = m.rt.SendPrompt(ctx, cli, sessionID, primaryDir, promptInput, patch)
			}
		}
		if rpcErr != nil {
			if rpcErr.Code == protocol.ErrSessionBusy {
				var (
					active      bool
					deferredErr error
					seqBefore   uint64
				)
				m.mu.Lock()
				if cur, exists := m.members[mk]; exists && cur.inFlight && cur.turnGen == turnGen && !cur.aborting {
					m.sessionIndex[key] = mk
					cur.sessionKey = key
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
				// Watermark is intentionally NOT advanced; unread messages will drain when
				// the real active runtime turn completes. If the active turn already finished
				// before delivering was cleared, finalize strictly for (turnGen, seqBefore).
				if !m.rt.IsSessionBusy(cli, sessionID) {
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
			if len(batchImages) > 0 && isUnsupportedImageError(rpcErr) {
				m.releaseEphemeralImagesForTarget(batchUnread, member.CoworkerID)
			}
			// Watermark is intentionally NOT advanced on SendPrompt failure.
			m.handleDeliveryErrorForGen(room, member, errors.New(rpcErr.Message), turnGen)
			return
		}
	}

	// Mark bootstrap_sent = true (clearing consumed handoff summary) and advance
	// seen_roster_rev & last_read_msg_id ONLY after CreateSession/SendPrompt succeeds!
	if needsBootstrap {
		bootTrue := true
		emptySummary := ""
		_ = m.store.UpdateMemberRuntimeState(room.ID, member.CoworkerID, &bootTrue, &emptySummary, nil)
	}
	if targetRosterRev > 0 && member.SeenRosterRev < targetRosterRev {
		_ = m.store.AdvanceMemberSeenRosterRev(room.ID, member.CoworkerID, targetRosterRev)
	}
	// Record Layer 1 cross-CLI prompt telemetry & mark one-shot heavy reminder sent.
	embeddedFileBytes := 0
	for _, rf := range batchFiles {
		if rf.Mode == "embedded" {
			embeddedFileBytes += len(rf.Content)
		}
	}
	promptBytes := len(promptText) + embeddedFileBytes + len(batchImages)*imagePromptByteEstimate
	_ = m.store.RecordSessionPromptTelemetry(room.ID, member.CoworkerID, sessionID, 1, promptBytes)
	if emittedHeavyReminder {
		_ = m.store.MarkSessionHeavyReminded(room.ID, member.CoworkerID, sessionID, m.nowTime().Unix())
	}

	if len(batchUnread) > 0 {
		if _, advErr := m.store.AdvanceMemberWatermark(room.ID, member.CoworkerID, batchUnread[len(batchUnread)-1].ID); advErr == nil {
			m.releaseEphemeralImagesForTarget(batchUnread, member.CoworkerID)
		}
	}
	if updatedMember, gerr := m.store.GetWorkroomMember(room.ID, member.CoworkerID); gerr == nil {
		m.emitMemberStatus(room.ID, updatedMember)
	}

	key := runtime.SessionKey{AgentType: cli, SessionID: sessionID}
	var (
		earlyFinished bool
		earlyErr      error
		earlyInteract []protocol.PendingInteraction
		earlyTel      *earlyTelemetryAcc
		seqBefore     uint64
	)
	m.mu.Lock()
	m.sessionIndex[key] = mk
	st := m.ensureMemberStateLocked(mk)
	sameGen := st.inFlight && st.turnGen == turnGen && !st.aborting
	if sameGen {
		st.sessionKey = key
		st.turnDispatched = true
		if st.delivering {
			st.delivering = false
			if st.deferredTurnFinished {
				earlyFinished = true
				earlyErr = st.deferredTurnErr
				st.deferredTurnFinished = false
				st.deferredTurnErr = nil
			}
		}
		seqBefore = st.turnFinishedSeq
	}
	if eErr, ok := m.earlyTurnFinished[key]; ok {
		if sameGen {
			earlyFinished = true
			earlyErr = eErr
		}
		delete(m.earlyTurnFinished, key)
	}
	if items, ok := m.earlyInteractions[key]; ok {
		if sameGen {
			earlyInteract = items
		}
		delete(m.earlyInteractions, key)
	}
	if telAcc, ok := m.earlyContextTelemetry[key]; ok {
		earlyTel = telAcc
		delete(m.earlyContextTelemetry, key)
	}
	if creatingSession {
		creatingSession = false
		m.endPendingCreateLocked()
	}
	m.mu.Unlock()

	if !sameGen {
		return
	}

	// Replay any context telemetry emitted during CreateSession strictly before
	// reconciling earlyFinished so handleTurnFinished & maybeScheduleIdleAutoRotate
	// observe persisted Layer 2 telemetry.
	if earlyTel != nil && (earlyTel.CompactionDelta > 0 || earlyTel.InputTokens > 0 || earlyTel.ContextWindow > 0) {
		ts := earlyTel.LastCompactedAt
		if ts <= 0 {
			ts = m.nowTime().Unix()
		}
		if err := m.store.RecordSessionRuntimeTelemetryDelta(
			room.ID, member.CoworkerID, sessionID,
			earlyTel.CompactionDelta, earlyTel.InputTokens, earlyTel.ContextWindow, ts,
		); err == nil {
			if refreshed, gerr := m.store.GetWorkroomMember(room.ID, member.CoworkerID); gerr == nil {
				m.emitMemberStatus(room.ID, refreshed)
			}
		}
	}

	// Reconcile any interactions emitted before CreateSession returned.
	if len(earlyInteract) > 0 {
		m.handleInteractionRequested(key, earlyInteract[len(earlyInteract)-1])
	} else if pending := m.rt.PendingInteractions(cli, sessionID); len(pending) > 0 {
		m.handleInteractionRequested(key, pending[0])
	}

	// Reconcile if turn already finished synchronously during CreateSession/SendPrompt.
	// Guard with !IsSessionBusy so a delayed callback from an earlier turn that arrived
	// while st.delivering=true cannot prematurely terminate the newly started active turn.
	if earlyFinished && (m.rt == nil || !m.rt.IsSessionBusy(key.AgentType, key.SessionID)) {
		m.handleTurnFinishedForGen(key, earlyErr, turnGen, seqBefore)
		return
	}

	// Guard against hung/stalled turns where the runtime never returns session/prompt.
	m.startTurnStallWatch(mk, key, turnGen)
}

func (m *Manager) handleDeliveryError(room protocol.WorkroomSummary, member protocol.WorkroomMember, err error) {
	m.handleDeliveryErrorForGen(room, member, err, 0)
}

func (m *Manager) handleDeliveryErrorForGen(room protocol.WorkroomSummary, member protocol.WorkroomMember, err error, expectedGen uint64) {
	if expectedGen > 0 {
		mk := memberKey{roomID: room.ID, coworkerID: member.CoworkerID}
		m.mu.Lock()
		st, ok := m.members[mk]
		stale := !ok || st.turnGen != expectedGen || st.aborting
		m.mu.Unlock()
		if stale {
			return
		}
	}
	errStatus := MemberStatusError
	errMsg := err.Error()
	fails := member.ConsecutiveFailures + 1
	updated, uerr := m.store.UpdateWorkroomMember(room.ID, member.CoworkerID, MemberPatch{
		Status:              &errStatus,
		LastError:           &errMsg,
		ConsecutiveFailures: &fails,
	})
	m.clearInFlight(room.ID, member.CoworkerID)
	if uerr == nil {
		m.emitMemberStatus(room.ID, updated)
		m.notifyMemberFailure(room, updated, err)
	}
}

func (m *Manager) clearInFlight(roomID, coworkerID string) {
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	if st, ok := m.members[mk]; ok {
		m.stopTurnStallWatchLocked(st)
		m.stopWrapupWatchLocked(st)
		st.inFlight = false
		st.turnDispatched = false
	}
	m.mu.Unlock()
	m.drainPendingRoomDeliveries(roomID)
}

func (m *Manager) activeRoomTurnsLocked(roomID string) int {
	count := 0
	for mk, st := range m.members {
		if mk.roomID == roomID && st.inFlight {
			count++
		}
	}
	return count
}

func (m *Manager) enqueuePendingDeliveryLocked(item *queuedDelivery) {
	roomQ := m.pendingDeliveries[item.roomID]
	if roomQ == nil {
		roomQ = make(map[string]*queuedDelivery)
		m.pendingDeliveries[item.roomID] = roomQ
	}
	if existing, ok := roomQ[item.coworkerID]; ok {
		if item.priority < existing.priority {
			existing.priority = item.priority
		}
		if !item.coworkerTriggered {
			existing.coworkerTriggered = false
		}
		if strings.TrimSpace(item.handoffSummary) != "" {
			existing.handoffSummary = item.handoffSummary
		}
		if strings.TrimSpace(item.extraPrompt) != "" {
			existing.extraPrompt = item.extraPrompt
		}
		existing.watchdogTurn = existing.watchdogTurn && item.watchdogTurn
		return
	}
	m.pendingDeliverySeq++
	item.seq = m.pendingDeliverySeq
	roomQ[item.coworkerID] = item
}

func (m *Manager) clearPendingRoomDeliveries(roomID string) {
	m.mu.Lock()
	delete(m.pendingDeliveries, roomID)
	m.mu.Unlock()
}

func (m *Manager) drainPendingRoomDeliveries(roomID string) {
	for {
		m.mu.Lock()
		if m.shuttingDown || m.readOnly || (m.ctx != nil && m.ctx.Err() != nil) {
			delete(m.pendingDeliveries, roomID)
			m.mu.Unlock()
			return
		}
		roomQ := m.pendingDeliveries[roomID]
		if len(roomQ) == 0 {
			m.mu.Unlock()
			return
		}
		if m.maxConcurrentMemberTurns > 0 && m.activeRoomTurnsLocked(roomID) >= m.maxConcurrentMemberTurns {
			m.mu.Unlock()
			return
		}
		var best *queuedDelivery
		for _, cand := range roomQ {
			if best == nil || cand.priority < best.priority || (cand.priority == best.priority && cand.seq < best.seq) {
				best = cand
			}
		}
		if best == nil {
			m.mu.Unlock()
			return
		}
		delete(roomQ, best.coworkerID)
		if len(roomQ) == 0 {
			delete(m.pendingDeliveries, roomID)
		}
		m.mu.Unlock()

		m.scheduleDeliveryWithOptions(
			best.roomID,
			best.coworkerID,
			best.coworkerTriggered,
			best.handoffSummary,
			best.extraPrompt,
			best.watchdogTurn,
		)
	}
}
