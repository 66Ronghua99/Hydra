package coworker

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type claimedDeliverySlot struct {
	room    protocol.WorkroomSummary
	member  protocol.WorkroomMember
	unread  []protocol.WorkroomMessage
	turnGen uint64
}

func makeClaimedMsgIDSet(msgs []protocol.WorkroomMessage) map[int64]struct{} {
	if len(msgs) == 0 {
		return nil
	}
	set := make(map[int64]struct{}, len(msgs))
	for _, msg := range msgs {
		if msg.ID > 0 {
			set[msg.ID] = struct{}{}
		}
	}
	if len(set) == 0 {
		return nil
	}
	return set
}

// claimDeliverySlot atomically snapshots unread addressed messages and claims
// the member's execution slot under mailboxMu -> m.mu so concurrent Edit/Withdraw
// calls cannot race between reading unread messages and starting delivery.
func (m *Manager) claimDeliverySlot(
	roomID, coworkerID string,
	coworkerTriggered bool,
	handoffSummary, extraPrompt string,
	watchdogTurn bool,
) (claimedDeliverySlot, bool) {
	m.mailboxMu.Lock()
	defer m.mailboxMu.Unlock()

	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status != WorkroomStatusActive {
		return claimedDeliverySlot{}, false
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		return claimedDeliverySlot{}, false
	}

	var unread []protocol.WorkroomMessage
	if extraPrompt == "" {
		unread, err = m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
		if err != nil || len(unread) == 0 {
			return claimedDeliverySlot{}, false
		}
	} else if !watchdogTurn {
		unread, _ = m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
	}

	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	priority := RoleDispatchPriority(coworkerID, room.LeadCoworkerID, member.RoleTag)

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil || m.readOnly {
		return claimedDeliverySlot{}, false
	}
	if room.Status == WorkroomStatusActive && strings.TrimSpace(room.LeadCoworkerID) != "" {
		m.activeRoomLead[room.ID] = strings.TrimSpace(room.LeadCoworkerID)
	} else {
		delete(m.activeRoomLead, room.ID)
	}
	st := m.ensureMemberStateLocked(mk)
	if st.inFlight || member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput {
		return claimedDeliverySlot{}, false
	}

	// Enforce per-room concurrent turn gate (default 6, or room.MaxConcurrentTurns override,
	// priority: lead > sub_lead > assistant > member > FIFO).
	maxConc := m.effectiveMaxConcurrentTurns(room)
	activeInRoom := m.activeRoomTurnsLocked(roomID)
	if maxConc > 0 && activeInRoom >= maxConc {
		m.enqueuePendingDeliveryLocked(&queuedDelivery{
			roomID:            roomID,
			coworkerID:        coworkerID,
			priority:          priority,
			coworkerTriggered: coworkerTriggered,
			handoffSummary:    handoffSummary,
			extraPrompt:       extraPrompt,
			watchdogTurn:      watchdogTurn,
		})
		return claimedDeliverySlot{}, false
	}

	if roomQ, ok := m.pendingDeliveries[roomID]; ok {
		delete(roomQ, coworkerID)
		if len(roomQ) == 0 {
			delete(m.pendingDeliveries, roomID)
		}
	}

	// Reserve execution slot and claim snapshotted message IDs before releasing locks.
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
	st.claimedMsgIDs = makeClaimedMsgIDSet(unread)
	return claimedDeliverySlot{
		room:    room,
		member:  member,
		unread:  unread,
		turnGen: st.turnGen,
	}, true
}

func (m *Manager) refreshClaimedUnreadForGen(room protocol.WorkroomSummary, coworkerID string, turnGen uint64) []protocol.WorkroomMessage {
	m.mailboxMu.Lock()
	defer m.mailboxMu.Unlock()

	refreshed, err := m.unreadAddressedMessages(room, coworkerID, MaxMessagePageLimit)
	if err != nil || len(refreshed) == 0 {
		return nil
	}
	mk := memberKey{roomID: room.ID, coworkerID: coworkerID}
	m.mu.Lock()
	if st, ok := m.members[mk]; ok && st.turnGen == turnGen && st.inFlight {
		st.claimedMsgIDs = makeClaimedMsgIDSet(refreshed)
	}
	m.mu.Unlock()
	return refreshed
}

func (m *Manager) narrowClaimedMsgIDsForGen(roomID, coworkerID string, turnGen uint64, batchUnread []protocol.WorkroomMessage) {
	m.mailboxMu.Lock()
	defer m.mailboxMu.Unlock()

	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	m.mu.Lock()
	if st, ok := m.members[mk]; ok && st.turnGen == turnGen && st.inFlight {
		st.claimedMsgIDs = makeClaimedMsgIDSet(batchUnread)
	}
	m.mu.Unlock()
}

func (m *Manager) finishBatchWatermarkAdvance(roomID, coworkerID string, turnGen uint64, batchUnread []protocol.WorkroomMessage) {
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	if len(batchUnread) == 0 {
		m.mu.Lock()
		if st, ok := m.members[mk]; ok && st.turnGen == turnGen {
			st.claimedMsgIDs = nil
		}
		m.mu.Unlock()
		return
	}

	m.mailboxMu.Lock()
	_, advErr := m.store.AdvanceMemberWatermark(roomID, coworkerID, batchUnread[len(batchUnread)-1].ID)
	if advErr == nil {
		m.mu.Lock()
		if st, ok := m.members[mk]; ok && st.turnGen == turnGen {
			st.claimedMsgIDs = nil
		}
		m.mu.Unlock()
	}
	m.mailboxMu.Unlock()

	if advErr == nil {
		m.releaseEphemeralImagesForTarget(batchUnread, coworkerID)
	}
}

// --- Store atomic queued-message mutations ---

// HasReferencingMessages reports whether any message in roomID references msgID via ref_msg_id.
func (s *Store) HasReferencingMessages(roomID string, msgID int64) (bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return false, err
	}
	if msgID <= 0 {
		return false, nil
	}
	var exists int
	if err := s.db.QueryRow(
		`SELECT EXISTS(SELECT 1 FROM workroom_messages WHERE room_id = ? AND ref_msg_id = ?)`,
		roomID, msgID,
	).Scan(&exists); err != nil {
		return false, fmt.Errorf("check referencing messages: %w", err)
	}
	return exists != 0, nil
}

// UpdateWorkroomMessage atomically updates body_md, recipients_json, and meta_json
// for an existing message in roomID and bumps workrooms.updated_at.
func (s *Store) UpdateWorkroomMessage(
	roomID string,
	msgID int64,
	bodyMD string,
	recipients []string,
	meta *protocol.WorkroomMessageMeta,
	updatedAt int64,
) (protocol.WorkroomMessage, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomMessage{}, err
	}
	if msgID <= 0 {
		return protocol.WorkroomMessage{}, fmt.Errorf("%w: message #%d", ErrNotFound, msgID)
	}
	if recipients == nil {
		recipients = []string{}
	}
	recipJSON, err := json.Marshal(recipients)
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("marshal recipients: %w", err)
	}
	metaJSON := ""
	if meta != nil {
		b, merr := json.Marshal(meta)
		if merr != nil {
			return protocol.WorkroomMessage{}, fmt.Errorf("marshal message meta: %w", merr)
		}
		metaJSON = string(b)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return protocol.WorkroomMessage{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`UPDATE workroom_messages
		 SET body_md = ?, recipients_json = ?, meta_json = ?
		 WHERE id = ? AND room_id = ?`,
		bodyMD, string(recipJSON), metaJSON, msgID, roomID,
	)
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("update workroom message: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return protocol.WorkroomMessage{}, fmt.Errorf("%w: message #%d", ErrNotFound, msgID)
	}
	if _, err := tx.Exec(`UPDATE workrooms SET updated_at = ? WHERE id = ?`, updatedAt, roomID); err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("touch workroom updated_at: %w", err)
	}
	row := tx.QueryRow(
		`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		 FROM workroom_messages
		 WHERE id = ? AND room_id = ?`,
		msgID, roomID,
	)
	updated, err := scanWorkroomMessage(row)
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("read updated workroom message: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return protocol.WorkroomMessage{}, err
	}
	for i := range updated.Attachments {
		updated.Attachments[i].DataBase64 = ""
	}
	return updated, nil
}

// DeleteWorkroomMessage atomically deletes a message in roomID (guarding against
// dangling ref_msg_id references inside the transaction) and bumps workrooms.updated_at.
func (s *Store) DeleteWorkroomMessage(roomID string, msgID int64, updatedAt int64) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if msgID <= 0 {
		return fmt.Errorf("%w: message #%d", ErrNotFound, msgID)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var hasRefs int
	if err := tx.QueryRow(
		`SELECT EXISTS(SELECT 1 FROM workroom_messages WHERE room_id = ? AND ref_msg_id = ?)`,
		roomID, msgID,
	).Scan(&hasRefs); err != nil {
		return fmt.Errorf("check referencing messages: %w", err)
	}
	if hasRefs != 0 {
		return fmt.Errorf("%w: message #%d is referenced by another message", ErrAlreadyDelivered, msgID)
	}

	res, err := tx.Exec(`DELETE FROM workroom_messages WHERE id = ? AND room_id = ?`, msgID, roomID)
	if err != nil {
		return fmt.Errorf("delete workroom message: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: message #%d", ErrNotFound, msgID)
	}
	if _, err := tx.Exec(`UPDATE workrooms SET updated_at = ? WHERE id = ?`, updatedAt, roomID); err != nil {
		return fmt.Errorf("touch workroom updated_at: %w", err)
	}
	return tx.Commit()
}

// --- Manager Queued Owner Message Edit / Withdraw ---

// validateQueuedOwnerMessageLocked verifies all eligibility invariants for editing
// or withdrawing a queued Owner message. Caller MUST hold m.mailboxMu (and NOT m.mu).
func (m *Manager) validateQueuedOwnerMessageLocked(roomID string, msgID int64) (protocol.WorkroomSummary, protocol.WorkroomMessage, []string, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, room.ID)
	}

	msg, err := m.store.GetMessageForRoom(room.ID, msgID)
	if err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, err
	}
	if msg.SenderType != SenderTypeOwner {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: only Owner messages can be modified", ErrInvalidInput)
	}
	if msg.Kind != MessageKindMessage {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: only standard messages can be modified", ErrInvalidInput)
	}
	if room.FeedEpochMsgID > 0 && msg.ID <= room.FeedEpochMsgID {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: message #%d belongs to an earlier feed cycle", ErrAlreadyDelivered, msg.ID)
	}

	targets := resolveDeliveryTargets(room, msg)
	if len(targets) == 0 {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: message #%d has no active target members", ErrAlreadyDelivered, msg.ID)
	}

	if err := m.assertTargetsUnreadAndUnclaimed(room, msg.ID, targets); err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, err
	}
	return room, msg, targets, nil
}

// assertTargetsUnreadAndUnclaimed verifies that EVERY target member has
// last_read_msg_id < msgID AND has not claimed msgID in an active delivery snapshot.
// Caller MUST hold m.mailboxMu (and NOT m.mu).
func (m *Manager) assertTargetsUnreadAndUnclaimed(room protocol.WorkroomSummary, msgID int64, targets []string) error {
	memberByID := make(map[string]protocol.WorkroomMember, len(room.Members))
	for _, mem := range room.Members {
		memberByID[mem.CoworkerID] = mem
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	for _, targetID := range targets {
		mem, ok := memberByID[targetID]
		if !ok {
			continue
		}
		if mem.LastReadMsgID >= msgID {
			return fmt.Errorf("%w: message #%d has already been delivered to @%s", ErrAlreadyDelivered, msgID, targetID)
		}
		if st, exists := m.members[memberKey{roomID: room.ID, coworkerID: targetID}]; exists && st.claimedMsgIDs != nil {
			if _, claimed := st.claimedMsgIDs[msgID]; claimed {
				return fmt.Errorf("%w: message #%d is already being delivered to @%s", ErrAlreadyDelivered, msgID, targetID)
			}
		}
	}
	return nil
}

// prepareQueuedOwnerMessageOp validates common preconditions for queued Owner
// message mutations, acquires m.mailboxMu, and verifies message eligibility.
// On success (err == nil), the caller holds m.mailboxMu and MUST unlock it.
func (m *Manager) prepareQueuedOwnerMessageOp(rawRoomID string, msgID int64) (protocol.WorkroomSummary, protocol.WorkroomMessage, []string, error) {
	if m.isReadOnly() {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(rawRoomID)
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, err
	}
	if msgID <= 0 {
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, fmt.Errorf("%w: message_id must be > 0", ErrInvalidInput)
	}
	m.mailboxMu.Lock()
	room, msg, targets, err := m.validateQueuedOwnerMessageLocked(roomID, msgID)
	if err != nil {
		m.mailboxMu.Unlock()
		return protocol.WorkroomSummary{}, protocol.WorkroomMessage{}, nil, err
	}
	return room, msg, targets, nil
}

// EditWorkroomMessage atomically edits an undelivered queued Owner message in place.
func (m *Manager) EditWorkroomMessage(_ context.Context, req protocol.EditWorkroomMessageRequest) (*protocol.EditWorkroomMessageResponse, error) {
	room, msg, oldTargets, err := m.prepareQueuedOwnerMessageOp(req.RoomID, req.MessageID)
	if err != nil {
		return nil, err
	}

	body := strings.TrimSpace(req.BodyMD)
	if body == "" && len(msg.Attachments) == 0 {
		m.mailboxMu.Unlock()
		return nil, fmt.Errorf("%w: message body is required", ErrInvalidInput)
	}

	nextRecipients := msg.Recipients
	nextTargets := oldTargets
	recipientsChanged := req.Recipients != nil
	var newlyAddedTargets []string

	if recipientsChanged {
		validatedRecips, rerr := normalizeAndValidateRecipients(room, SenderTypeOwner, "owner", req.Recipients)
		if rerr != nil {
			m.mailboxMu.Unlock()
			return nil, rerr
		}
		candidateMsg := msg
		candidateMsg.Recipients = validatedRecips
		candidateTargets := resolveDeliveryTargets(room, candidateMsg)
		if len(candidateTargets) == 0 {
			m.mailboxMu.Unlock()
			return nil, fmt.Errorf("%w: edited message must address at least one active member", ErrInvalidInput)
		}
		if cerr := m.assertTargetsUnreadAndUnclaimed(room, msg.ID, candidateTargets); cerr != nil {
			m.mailboxMu.Unlock()
			return nil, cerr
		}

		// If the message carries image attachments, verify newly added targets support images.
		hasImageAtt := false
		for _, att := range msg.Attachments {
			if strings.EqualFold(strings.TrimSpace(att.Type), "image") {
				hasImageAtt = true
				break
			}
		}
		oldTargetSet := make(map[string]struct{}, len(oldTargets))
		for _, id := range oldTargets {
			oldTargetSet[id] = struct{}{}
		}
		for _, id := range candidateTargets {
			if _, existed := oldTargetSet[id]; !existed {
				if hasImageAtt && m.rt != nil {
					cli := m.effectiveMemberCLI(room, id)
					if supported, known := m.rt.CachedImageSupport(cli); known && !supported {
						m.mailboxMu.Unlock()
						return nil, &protocol.RPCError{
							Code:    protocol.ErrBadRequest,
							Message: fmt.Sprintf("coworker @%s (%s) does not support image attachments", id, cli),
						}
					}
				}
				newlyAddedTargets = append(newlyAddedTargets, id)
			}
		}
		nextRecipients = validatedRecips
		nextTargets = candidateTargets
	}

	now := m.nowTime().Unix()
	var nextMeta protocol.WorkroomMessageMeta
	if msg.Meta != nil {
		nextMeta = *msg.Meta
	}
	nextMeta.EditedAt = now

	updatedMsg, err := m.store.UpdateWorkroomMessage(room.ID, msg.ID, body, nextRecipients, &nextMeta, now)
	if err != nil {
		m.mailboxMu.Unlock()
		return nil, err
	}
	if recipientsChanged {
		m.updateEphemeralImageTargets(msg.ID, nextTargets)
	}
	updatedRoom, rerr := m.store.GetWorkroom(room.ID)
	if rerr != nil {
		updatedRoom = room
	}
	m.mailboxMu.Unlock()

	if updatedRoom.Status == WorkroomStatusActive && !m.isReadOnly() && len(newlyAddedTargets) > 0 {
		for _, targetID := range newlyAddedTargets {
			m.scheduleDelivery(updatedRoom.ID, targetID, false)
		}
		if freshRoom, ferr := m.store.GetWorkroom(updatedRoom.ID); ferr == nil {
			updatedRoom = freshRoom
		}
	}

	m.emitWorkroomMessageUpdated(updatedRoom.ID, updatedMsg)
	m.emitWorkroomUpdated(updatedRoom)
	return &protocol.EditWorkroomMessageResponse{
		OK:       true,
		Message:  updatedMsg,
		Workroom: &updatedRoom,
	}, nil
}

// WithdrawWorkroomMessage atomically deletes an undelivered queued Owner message.
func (m *Manager) WithdrawWorkroomMessage(_ context.Context, req protocol.WithdrawWorkroomMessageRequest) (*protocol.WithdrawWorkroomMessageResponse, error) {
	room, msg, _, err := m.prepareQueuedOwnerMessageOp(req.RoomID, req.MessageID)
	if err != nil {
		return nil, err
	}

	hasRefs, err := m.store.HasReferencingMessages(room.ID, msg.ID)
	if err != nil {
		m.mailboxMu.Unlock()
		return nil, err
	}
	if hasRefs {
		m.mailboxMu.Unlock()
		return nil, fmt.Errorf("%w: message #%d is referenced by another message", ErrAlreadyDelivered, msg.ID)
	}

	now := m.nowTime().Unix()
	if err := m.store.DeleteWorkroomMessage(room.ID, msg.ID, now); err != nil {
		m.mailboxMu.Unlock()
		return nil, err
	}
	m.deleteEphemeralImagesForMessage(msg.ID)

	updatedRoom, rerr := m.store.GetWorkroom(room.ID)
	if rerr != nil {
		updatedRoom = room
	}
	m.mailboxMu.Unlock()

	m.emitWorkroomMessageDeleted(updatedRoom.ID, msg.ID)
	m.emitWorkroomUpdated(updatedRoom)
	return &protocol.WithdrawWorkroomMessageResponse{
		OK:        true,
		RoomID:    updatedRoom.ID,
		MessageID: msg.ID,
		Workroom:  &updatedRoom,
	}, nil
}

func (m *Manager) emitWorkroomMessageUpdated(roomID string, msg protocol.WorkroomMessage) {
	if m.onEvent == nil {
		return
	}
	m.onEvent(protocol.EventWorkroomMessageUpdated, protocol.WorkroomMessageUpdatedEvent{
		MachineID: m.machineID,
		RoomID:    roomID,
		Message:   msg,
	})
}

func (m *Manager) emitWorkroomMessageDeleted(roomID string, messageID int64) {
	if m.onEvent == nil {
		return
	}
	m.onEvent(protocol.EventWorkroomMessageDeleted, protocol.WorkroomMessageDeletedEvent{
		MachineID: m.machineID,
		RoomID:    roomID,
		MessageID: messageID,
	})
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
	maxConc := m.effectiveMaxConcurrentTurnsForRoom(roomID)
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
		if maxConc > 0 && m.activeRoomTurnsLocked(roomID) >= maxConc {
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
