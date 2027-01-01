package coworker

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// PostMessage appends a message to a Workroom, applies Owner reset/resume rules,
// emits live events, and schedules delivery to addressed members.
func (m *Manager) PostMessage(ctx context.Context, in PostMessageInput) (protocol.WorkroomMessage, protocol.WorkroomSummary, error) {
	room, err := m.store.GetWorkroom(in.RoomID)
	if err != nil {
		return protocol.WorkroomMessage{}, protocol.WorkroomSummary{}, err
	}
	if room.Status == WorkroomStatusArchived {
		return protocol.WorkroomMessage{}, protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q is archived", ErrConflict, room.ID)
	}
	body := strings.TrimSpace(in.BodyMD)
	if body == "" && len(in.Attachments) == 0 {
		return protocol.WorkroomMessage{}, protocol.WorkroomSummary{}, fmt.Errorf("%w: message body is required", ErrInvalidInput)
	}

	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = MessageKindMessage
	}

	recipients, err := normalizeAndValidateRecipients(room, in.SenderType, in.SenderID, in.Recipients)
	if err != nil {
		return protocol.WorkroomMessage{}, protocol.WorkroomSummary{}, err
	}

	preTargets := resolveDeliveryTargets(room, protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: in.SenderType,
		SenderID:   in.SenderID,
		Recipients: recipients,
		Kind:       kind,
	})

	storedAttachments, resolvedImages, imgReservation, err := m.validateAndPrepareMessageAttachments(room, preTargets, in.Attachments)
	if err != nil {
		return protocol.WorkroomMessage{}, protocol.WorkroomSummary{}, err
	}
	defer imgReservation.release()

	msg, err := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:      room.ID,
		SenderType:  in.SenderType,
		SenderID:    in.SenderID,
		Recipients:  recipients,
		Kind:        kind,
		RefMsgID:    in.RefMsgID,
		BodyMD:      body,
		Attachments: storedAttachments,
		Meta:        in.Meta,
	})
	if err != nil {
		return protocol.WorkroomMessage{}, protocol.WorkroomSummary{}, err
	}

	// Atomically promote reserved capacity into the ephemeral in-memory image pool
	// strictly BEFORE scheduling any delivery so concurrent deliverTurn goroutines
	// never observe a missing entry and concurrent PostMessage calls cannot bypass the cap.
	targets := resolveDeliveryTargets(room, msg)
	imgReservation.commit(room.ID, msg.ID, resolvedImages, targets)

	// Reset watchdog flag on any new message.
	watchdogFalse := false
	_ = m.store.UpdateWorkroomRuntimeState(room.ID, &watchdogFalse, nil)

	roomUpdated := false
	if in.SenderType == SenderTypeOwner {
		zero := 0
		needsOwner := false
		patch := WorkroomPatch{
			AutonomousTurnsSinceOwner: &zero,
			NeedsOwnerAttention:       &needsOwner,
		}
		if room.Status == WorkroomStatusPaused || room.Status == WorkroomStatusCompleted {
			active := WorkroomStatusActive
			none := PauseReasonNone
			patch.Status = &active
			patch.PauseReason = &none
		}
		if room.Status == WorkroomStatusCompleted || room.CompletionSummary != "" {
			emptySummary := ""
			patch.CompletionSummary = &emptySummary
		}
		if updated, uerr := m.store.UpdateWorkroom(room.ID, patch); uerr == nil {
			room = updated
			roomUpdated = true
		}
		_ = m.store.UpdateWorkroomRuntimeState(room.ID, &watchdogFalse, &zero)
	} else if in.SenderType == SenderTypeCoworker {
		if containsOwnerRecipient(recipients) {
			needsOwner := true
			if updated, uerr := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
				NeedsOwnerAttention: &needsOwner,
			}); uerr == nil {
				room = updated
				roomUpdated = true
			}
			title := fmt.Sprintf("[%s] %s messaged you", room.Title, in.SenderID)
			if kind == MessageKindEscalation {
				title = fmt.Sprintf("[%s] %s escalated", room.Title, in.SenderID)
			}
			m.notifyOwner(room.ID, title, singleLinePreview(body, 200))
		}
	}

	m.emitWorkroomMessage(room.ID, msg)
	// Broadcast the room-level metadata update strictly BEFORE scheduleDelivery
	// launches async deliverTurn goroutines so a fast turn's idle status event
	// can never race ahead of this workroom.updated frame on the WebSocket stream.
	// scheduleDelivery then synchronously emits running status before spawning deliverTurn.
	if roomUpdated {
		m.emitWorkroomUpdated(room)
	}

	scheduledAny := false
	if room.Status == WorkroomStatusActive && !m.isReadOnly() {
		coworkerTriggered := in.SenderType == SenderTypeCoworker
		for _, targetID := range targets {
			m.scheduleDelivery(room.ID, targetID, coworkerTriggered)
			scheduledAny = true
		}
	}

	// Re-read room after synchronous scheduleDelivery transitions so
	// PostWorkroomMessageResponse reflects the live post-wakeup member state.
	if scheduledAny {
		if freshRoom, ferr := m.store.GetWorkroom(room.ID); ferr == nil {
			room = freshRoom
		}
	}

	return msg, room, nil
}

// SendFromCoworker handles an authenticated coworker message send (from UDS),
// increments sent_in_current_turn, and returns an unread piggyback notice.
func (m *Manager) SendFromCoworker(ctx context.Context, roomID, coworkerID string, recipients []string, kind, bodyMD string, refMsgID int64) (SendResult, error) {
	if len(recipients) == 0 {
		return SendResult{}, fmt.Errorf("%w: at least one recipient is required", ErrInvalidInput)
	}
	msg, room, err := m.PostMessage(ctx, PostMessageInput{
		RoomID:     roomID,
		SenderType: SenderTypeCoworker,
		SenderID:   coworkerID,
		Recipients: recipients,
		Kind:       kind,
		RefMsgID:   refMsgID,
		BodyMD:     bodyMD,
	})
	if err != nil {
		return SendResult{}, err
	}

	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	st.sentInCurrentTurn++
	m.mu.Unlock()

	unread, err := m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
	if err != nil {
		return SendResult{MessageID: msg.ID}, nil
	}
	previews := make([]InboxPreview, 0, minInt(len(unread), 5))
	for i := 0; i < len(unread) && i < 5; i++ {
		u := unread[i]
		previews = append(previews, InboxPreview{
			ID:         u.ID,
			SenderType: u.SenderType,
			SenderID:   u.SenderID,
			Kind:       u.Kind,
			Preview:    singleLinePreview(u.BodyMD, 120),
		})
	}
	return SendResult{
		MessageID:     msg.ID,
		UnreadCount:   len(unread),
		UnreadPreview: previews,
	}, nil
}

// InboxForCoworker returns unread addressed messages for a coworker and atomically
// advances last_read_msg_id when peek is false.
func (m *Manager) InboxForCoworker(roomID, coworkerID string, peek bool, limit int) (InboxResult, error) {
	if !peek {
		m.mailboxMu.Lock()
	}
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		if !peek {
			m.mailboxMu.Unlock()
		}
		return InboxResult{}, err
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		if !peek {
			m.mailboxMu.Unlock()
		}
		return InboxResult{}, err
	}
	unread, err := m.unreadAddressedMessages(room, coworkerID, limit)
	if err != nil {
		if !peek {
			m.mailboxMu.Unlock()
		}
		return InboxResult{}, err
	}
	lastRead := member.LastReadMsgID
	var updatedMember *protocol.WorkroomMember
	if !peek && len(unread) > 0 {
		advanced, advErr := m.store.AdvanceMemberWatermark(roomID, coworkerID, unread[len(unread)-1].ID)
		if advErr != nil {
			m.mailboxMu.Unlock()
			return InboxResult{}, advErr
		}
		lastRead = advanced
		m.releaseEphemeralImagesForTarget(unread, coworkerID)
		if refreshed, gerr := m.store.GetWorkroomMember(roomID, coworkerID); gerr == nil {
			updatedMember = &refreshed
		}
	}
	if !peek {
		m.mailboxMu.Unlock()
	}
	if updatedMember != nil {
		m.emitMemberStatus(roomID, *updatedMember)
	}
	return InboxResult{
		Messages:      unread,
		LastReadMsgID: lastRead,
	}, nil
}

// MarkCoworkerIdle records that the coworker intentionally ended its current turn
// without sending a message (suppressing the silent-turn nudge and fallback reply).
func (m *Manager) MarkCoworkerIdle(roomID, coworkerID string) error {
	if _, err := m.store.GetWorkroomMember(roomID, coworkerID); err != nil {
		return err
	}
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	st.explicitIdle = true
	m.mu.Unlock()
	return nil
}

// RequestRefresh records a deferred context refresh for a coworker and posts a
// context_refresh timeline marker. If the member is currently idle, rotation runs immediately.
func (m *Manager) RequestRefresh(ctx context.Context, roomID, coworkerID, summary, continuePrompt string) error {
	summary = strings.TrimSpace(summary)
	if summary == "" {
		return fmt.Errorf("%w: refresh summary is required", ErrInvalidInput)
	}
	if len(summary) > MaxRefreshSummaryBytes {
		return fmt.Errorf("%w: refresh summary exceeds maximum size (%d > %d bytes)", ErrInvalidInput, len(summary), MaxRefreshSummaryBytes)
	}
	continuePrompt = strings.TrimSpace(continuePrompt)

	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return err
	}
	if room.Status == WorkroomStatusArchived {
		return fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}
	if _, err := m.store.GetWorkroomMember(roomID, coworkerID); err != nil {
		return err
	}

	if err := m.store.UpdateMemberRuntimeState(roomID, coworkerID, nil, &summary, &continuePrompt); err != nil {
		return err
	}

	marker, err := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeCoworker,
		SenderID:   coworkerID,
		Recipients: []string{},
		Kind:       MessageKindContextRefresh,
		BodyMD:     summary,
	})
	if err == nil {
		m.emitWorkroomMessage(roomID, marker)
	}

	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	st.sentInCurrentTurn++
	runImmediate := !st.inFlight
	if runImmediate {
		st.inFlight = true
	}
	m.mu.Unlock()

	if runImmediate {
		m.executeDeferredRefresh(roomID, coworkerID, summary, continuePrompt)
	}
	return nil
}

// CompleteWorkroom marks a Workroom completed. Authorized only for the Room Lead
// or the sole member in a 1-member room.
func (m *Manager) CompleteWorkroom(ctx context.Context, roomID, coworkerID, summary string) (protocol.WorkroomSummary, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return protocol.WorkroomSummary{}, err
	}
	if room.Status == WorkroomStatusArchived {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}
	isLead := room.LeadCoworkerID != "" && room.LeadCoworkerID == coworkerID
	isSolo := len(room.Members) == 1 && room.Members[0].CoworkerID == coworkerID
	if !isLead && !isSolo {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: only the Room Lead or sole member may complete a workroom", ErrReadOnly)
	}
	summary = strings.TrimSpace(summary)
	if summary == "" {
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: completion summary is required", ErrInvalidInput)
	}

	completed := WorkroomStatusCompleted
	none := PauseReasonNone
	needsOwner := true
	updated, err := m.store.UpdateWorkroom(roomID, WorkroomPatch{
		Status:              &completed,
		PauseReason:         &none,
		NeedsOwnerAttention: &needsOwner,
		CompletionSummary:   &summary,
	})
	if err != nil {
		return protocol.WorkroomSummary{}, err
	}

	msg, merr := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeCoworker,
		SenderID:   coworkerID,
		Recipients: []string{"@owner"},
		Kind:       MessageKindCompletion,
		BodyMD:     summary,
	})
	if merr == nil {
		m.emitWorkroomMessage(roomID, msg)
	}

	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	st.sentInCurrentTurn++
	delete(m.activeRoomLead, roomID)
	delete(m.pendingDeliveries, roomID)
	m.mu.Unlock()

	m.emitWorkroomUpdated(updated)
	m.notifyOwner(roomID, fmt.Sprintf("[%s] Workroom completed", updated.Title), singleLinePreview(summary, 200))
	return updated, nil
}

// refreshActiveRoomLeadCache updates the O(1) in-memory map of active rooms' Lead
// coworker IDs used by IsActiveLeadSession (zero SQLite IO during runtime LRU eviction).
func (m *Manager) refreshActiveRoomLeadCache(roomID string) {
	room, err := m.store.GetWorkroom(roomID)
	m.mu.Lock()
	if err != nil || room.Status != WorkroomStatusActive || strings.TrimSpace(room.LeadCoworkerID) == "" {
		delete(m.activeRoomLead, roomID)
	} else {
		m.activeRoomLead[room.ID] = strings.TrimSpace(room.LeadCoworkerID)
	}
	m.mu.Unlock()
}

// IsActiveLeadSession returns true in O(1) memory (zero SQLite IO) when (agentType, sessionID)
// is currently the session of the top Room Lead in an active Workroom. Used by runtime.Manager
// to prefer evicting non-Lead idle processes before an active Room Lead process.
func (m *Manager) IsActiveLeadSession(agentType, sessionID string) bool {
	key := runtime.SessionKey{
		AgentType: strings.TrimSpace(agentType),
		SessionID: strings.TrimSpace(sessionID),
	}
	if key.AgentType == "" || key.SessionID == "" {
		return false
	}
	m.mu.Lock()
	mk, ok := m.sessionIndex[key]
	if !ok {
		m.mu.Unlock()
		return false
	}
	leadID, active := m.activeRoomLead[mk.roomID]
	m.mu.Unlock()
	return active && leadID != "" && leadID == mk.coworkerID
}

func (m *Manager) revertMemberIdle(roomID, coworkerID string) {
	idle := MemberStatusIdle
	if updated, err := m.store.UpdateWorkroomMember(roomID, coworkerID, MemberPatch{Status: &idle}); err == nil {
		m.emitMemberStatus(roomID, updated)
	}
	m.clearInFlight(roomID, coworkerID)
}

func (m *Manager) beginPendingCreate() {
	m.mu.Lock()
	m.pendingCreates++
	m.mu.Unlock()
}

func (m *Manager) endPendingCreate() {
	m.mu.Lock()
	m.endPendingCreateLocked()
	m.mu.Unlock()
}

func (m *Manager) endPendingCreateLocked() {
	if m.pendingCreates > 0 {
		m.pendingCreates--
	}
	if m.pendingCreates == 0 {
		clear(m.earlyTurnFinished)
		clear(m.earlyInteractions)
		clear(m.earlyContextTelemetry)
	}
}

func (m *Manager) baseCtx() context.Context {
	m.mu.Lock()
	ctx := m.ctx
	m.mu.Unlock()
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

func (m *Manager) emitWorkroomMessage(roomID string, msg protocol.WorkroomMessage) {
	if m.onEvent == nil {
		return
	}
	m.onEvent(protocol.EventWorkroomMessage, protocol.WorkroomMessageEvent{
		MachineID: m.machineID,
		RoomID:    roomID,
		Message:   msg,
	})
}

func (m *Manager) emitWorkroomUpdated(room protocol.WorkroomSummary) {
	if m.onEvent == nil {
		return
	}
	_, needsBoss, _ := m.store.ListWorkrooms("", false)
	m.onEvent(protocol.EventWorkroomUpdated, protocol.WorkroomUpdatedEvent{
		MachineID:      m.machineID,
		Workroom:       room,
		NeedsBossCount: needsBoss,
	})
}

func (m *Manager) emitMemberStatus(roomID string, member protocol.WorkroomMember) {
	if m.onEvent == nil {
		return
	}
	if m.store != nil {
		leadID := ""
		if room, err := m.store.GetWorkroom(roomID); err == nil {
			leadID = room.LeadCoworkerID
		}
		member.UnreadCount = m.store.CountUnreadForMember(roomID, leadID, member.CoworkerID, member.LastReadMsgID)
	}
	m.onEvent(protocol.EventWorkroomMemberStatus, protocol.WorkroomMemberStatusEvent{
		MachineID: m.machineID,
		RoomID:    roomID,
		Member:    member,
	})
}

func (m *Manager) notifyOwner(roomID, title, body string) {
	if m.onNotifyOwner != nil {
		m.onNotifyOwner(roomID, title, body)
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// DeleteWorkroom deletes a Workroom, tears down active member runtimes, cleans up
// room-scoped disk state and spawn-quota buckets under m.groupSyncMu, and emits
// roster updates when any pending memory candidates were cascade-deleted.
func (m *Manager) DeleteWorkroom(roomID string) error {
	roomID = strings.TrimSpace(roomID)
	m.cancelAutoRotateForRoom(roomID)
	m.clearPendingRoomDeliveries(roomID)
	if m.store != nil {
		if existing, rerr := m.store.GetWorkroom(roomID); rerr == nil {
			for _, mem := range existing.Members {
				m.teardownMemberRuntime(context.Background(), roomID, mem)
			}
		}
	}

	m.groupSyncMu.Lock()
	var affectedScopes []string
	if m.store != nil {
		if pending, err := m.store.ListMemoryCandidates("", "", roomID, MemoryCandidateStatusPending); err == nil && len(pending) > 0 {
			seen := make(map[string]struct{}, len(pending))
			for _, cand := range pending {
				if _, ok := seen[cand.ScopeRoot]; !ok {
					seen[cand.ScopeRoot] = struct{}{}
					affectedScopes = append(affectedScopes, cand.ScopeRoot)
				}
			}
		}
	}
	if err := m.store.DeleteWorkroom(roomID); err != nil {
		m.groupSyncMu.Unlock()
		return err
	}
	m.CleanupRoomMemoryDir(roomID)
	m.CleanupRoomTokenFile(roomID)
	m.clearRoomSpawnTimes(roomID)
	m.groupSyncMu.Unlock()

	m.clearPendingRoomDeliveries(roomID)
	m.refreshActiveRoomLeadCache(roomID)
	for _, scopeRoot := range affectedScopes {
		m.emitRosterUpdated(scopeRoot)
	}
	return nil
}

func (m *Manager) lockNonArchivedWorkroom(roomID string) (protocol.WorkroomSummary, error) {
	m.groupSyncMu.Lock()
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return protocol.WorkroomSummary{}, err
	}
	if room.Status == WorkroomStatusArchived {
		m.groupSyncMu.Unlock()
		return protocol.WorkroomSummary{}, fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}
	return room, nil
}

func (m *Manager) AcknowledgeWorkroom(_ context.Context, req protocol.AcknowledgeWorkroomRequest) (*protocol.AcknowledgeWorkroomResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}

	// Idempotent non-mutating dismissal: ONLY clear needs_owner_attention.
	// Never alter status, pause_reason, autonomous_turns_since_owner,
	// soft_escalated_at_turn, watchdog_nudged, or schedule member deliveries.
	updated := room
	if room.NeedsOwnerAttention {
		noAttention := false
		updated, err = m.store.UpdateWorkroom(room.ID, WorkroomPatch{
			NeedsOwnerAttention: &noAttention,
		})
		if err != nil {
			return nil, err
		}
	}

	m.emitWorkroomUpdated(updated)
	return &protocol.AcknowledgeWorkroomResponse{
		OK:       true,
		Workroom: updated,
	}, nil
}
