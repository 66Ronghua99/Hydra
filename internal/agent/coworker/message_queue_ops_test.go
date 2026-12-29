package coworker

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func waitForRuntimeCalls(t *testing.T, rt *mockRuntimeBridge, want int) []recordedPromptCall {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		rt.mu.Lock()
		n := len(rt.calls)
		if n >= want {
			out := append([]recordedPromptCall(nil), rt.calls...)
			rt.mu.Unlock()
			return out
		}
		rt.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	t.Fatalf("timed out waiting for %d runtime calls; got %d", want, len(rt.calls))
	return nil
}

func waitForMemberDispatched(t *testing.T, mgr *Manager, st *Store, roomID, coworkerID string, wantReadID int64) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	for time.Now().Before(deadline) {
		m, err := st.GetWorkroomMember(roomID, coworkerID)
		mgr.mu.Lock()
		stMem := mgr.members[mk]
		dispatched := stMem != nil && stMem.inFlight && stMem.turnDispatched
		mgr.mu.Unlock()
		if err == nil && m.Status == MemberStatusRunning && m.LastReadMsgID >= wantReadID && dispatched {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	m, _ := st.GetWorkroomMember(roomID, coworkerID)
	mgr.mu.Lock()
	stMem := mgr.members[mk]
	var inF, disp bool
	if stMem != nil {
		inF, disp = stMem.inFlight, stMem.turnDispatched
	}
	mgr.mu.Unlock()
	t.Fatalf("timed out waiting for %s dispatched (status=%q read=%d wantRead=%d inFlight=%v dispatched=%v)", coworkerID, m.Status, m.LastReadMsgID, wantReadID, inF, disp)
}

func waitForMemberStatus(t *testing.T, st *Store, roomID, coworkerID, want string) protocol.WorkroomMember {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		m, err := st.GetWorkroomMember(roomID, coworkerID)
		if err == nil && m.Status == want {
			return m
		}
		time.Sleep(10 * time.Millisecond)
	}
	m, _ := st.GetWorkroomMember(roomID, coworkerID)
	t.Fatalf("timed out waiting for %s status=%q, got %q", coworkerID, want, m.Status)
	return m
}

func minimalValidPNGBase64() string {
	// 1x1 transparent PNG
	raw := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
		0x42, 0x60, 0x82,
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func TestQueuedOwnerMessage_EditWhileBusyDeliversUpdatedBody(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "dev", "codex", PermissionWorkspaceWrite)
	ws := []protocol.WorkroomWorkspaceMount{{ID: "main", Path: h.tmp, Access: WorkspaceAccessRW, IsPrimary: true}}
	room := h.createRoom(t, "Queue Edit Room", "dev", []string{"dev"}, 40, 10, ws)

	ctx := context.Background()
	// 1. First message starts a running turn on @dev.
	firstResp, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     room.ID,
		Recipients: []string{"dev"},
		BodyMD:     "First task",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage #1: %v", err)
	}
	calls := waitForRuntimeCalls(t, h.rt, 1)
	sessKey := runtime.SessionKey{AgentType: calls[0].AgentType, SessionID: calls[0].SessionID}
	waitForMemberStatus(t, h.store, room.ID, "dev", MemberStatusRunning)

	// Editing the already-delivered first message MUST fail with ErrAlreadyDelivered.
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID:    room.ID,
		MessageID: firstResp.Message.ID,
		BodyMD:    "Illegal late edit",
	}); !errors.Is(err, ErrAlreadyDelivered) {
		t.Fatalf("expected ErrAlreadyDelivered on delivered message, got %v", err)
	}

	// 2. Second message is queued while @dev is running.
	queuedResp, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     room.ID,
		Recipients: []string{"dev"},
		BodyMD:     "Original queued body",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage #2: %v", err)
	}

	// Edit queued message in place.
	editResp, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID:    room.ID,
		MessageID: queuedResp.Message.ID,
		BodyMD:    "Edited queued body v2",
	})
	if err != nil {
		t.Fatalf("EditWorkroomMessage: %v", err)
	}
	if !editResp.OK || editResp.Message.BodyMD != "Edited queued body v2" {
		t.Fatalf("unexpected edit response: %+v", editResp)
	}
	if editResp.Message.Meta == nil || editResp.Message.Meta.EditedAt == 0 {
		t.Fatalf("expected meta.edited_at to be populated, got %+v", editResp.Message.Meta)
	}

	// Verify live event broadcast.
	h.mu.Lock()
	sawUpdated := false
	for _, ev := range h.events {
		if ev == protocol.EventWorkroomMessageUpdated {
			sawUpdated = true
			break
		}
	}
	h.mu.Unlock()
	if !sawUpdated {
		t.Fatalf("expected %s event to be emitted", protocol.EventWorkroomMessageUpdated)
	}

	// Complete first turn -> second turn must receive the EDITED body!
	_ = h.mgr.MarkCoworkerIdle(room.ID, "dev")
	h.rt.EmitTurnFinished(sessKey, nil)

	calls = waitForRuntimeCalls(t, h.rt, 2)
	if !strings.Contains(calls[1].Prompt, "Edited queued body v2") {
		t.Fatalf("expected second turn prompt to contain edited text, got:\n%s", calls[1].Prompt)
	}
	if strings.Contains(calls[1].Prompt, "Original queued body") {
		t.Fatalf("second turn prompt leaked stale original text:\n%s", calls[1].Prompt)
	}

	// After delivery, editing MUST be rejected.
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID:    room.ID,
		MessageID: queuedResp.Message.ID,
		BodyMD:    "Edit after drain",
	}); !errors.Is(err, ErrAlreadyDelivered) {
		t.Fatalf("expected ErrAlreadyDelivered after drain, got %v", err)
	}
}

func TestQueuedOwnerMessage_WithdrawCleansStoreAndEphemeralImages(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "dev", "codex", PermissionWorkspaceWrite)
	ws := []protocol.WorkroomWorkspaceMount{{ID: "main", Path: h.tmp, Access: WorkspaceAccessRW, IsPrimary: true}}
	room := h.createRoom(t, "Queue Withdraw Room", "dev", []string{"dev"}, 40, 10, ws)
	ctx := context.Background()

	// Start turn 1 so @dev is busy.
	firstResp, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     room.ID,
		Recipients: []string{"dev"},
		BodyMD:     "Busy turn",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage #1: %v", err)
	}
	calls := waitForRuntimeCalls(t, h.rt, 1)
	sessKey := runtime.SessionKey{AgentType: calls[0].AgentType, SessionID: calls[0].SessionID}
	waitForMemberDispatched(t, h.mgr, h.store, room.ID, "dev", firstResp.Message.ID)

	// Queue a message with an ephemeral image attachment.
	queuedResp, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     room.ID,
		Recipients: []string{"dev"},
		BodyMD:     "Will be withdrawn",
		Attachments: []protocol.PromptAttachment{{
			Type:       "image",
			MIMEType:   "image/png",
			Name:       "shot.png",
			DataBase64: minimalValidPNGBase64(),
		}},
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage #2: %v", err)
	}

	h.mgr.mu.Lock()
	_, hasImgBefore := h.mgr.ephemeralImages[queuedResp.Message.ID]
	bytesBefore := h.mgr.ephemeralImageTotalBytes
	h.mgr.mu.Unlock()
	if !hasImgBefore || bytesBefore <= 0 {
		t.Fatalf("expected ephemeral image entry before withdraw (exists=%v bytes=%d)", hasImgBefore, bytesBefore)
	}

	// Withdraw the queued message.
	wResp, err := h.mgr.WithdrawWorkroomMessage(ctx, protocol.WithdrawWorkroomMessageRequest{
		RoomID:    room.ID,
		MessageID: queuedResp.Message.ID,
	})
	if err != nil {
		t.Fatalf("WithdrawWorkroomMessage: %v", err)
	}
	if !wResp.OK || wResp.MessageID != queuedResp.Message.ID || wResp.Workroom == nil {
		t.Fatalf("unexpected withdraw response: %+v", wResp)
	}
	if wResp.Workroom.MessageCount != 1 {
		t.Fatalf("expected message_count=1 after withdraw, got %d", wResp.Workroom.MessageCount)
	}

	// Verify message deleted in SQLite and ephemeral image freed.
	if _, err := h.store.GetMessageForRoom(room.ID, queuedResp.Message.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for withdrawn message, got %v", err)
	}
	h.mgr.mu.Lock()
	_, hasImgAfter := h.mgr.ephemeralImages[queuedResp.Message.ID]
	bytesAfter := h.mgr.ephemeralImageTotalBytes
	h.mgr.mu.Unlock()
	if hasImgAfter || bytesAfter != 0 {
		t.Fatalf("expected ephemeral image cleaned up (exists=%v bytes=%d)", hasImgAfter, bytesAfter)
	}

	// Verify EventWorkroomMessageDeleted emitted.
	h.mu.Lock()
	sawDeleted := false
	for _, ev := range h.events {
		if ev == protocol.EventWorkroomMessageDeleted {
			sawDeleted = true
			break
		}
	}
	h.mu.Unlock()
	if !sawDeleted {
		t.Fatalf("expected %s event to be emitted", protocol.EventWorkroomMessageDeleted)
	}

	// Finish turn 1 by reporting to @owner -> @dev must go idle and NOT receive a second turn!
	if _, err := h.mgr.SendFromCoworker(ctx, room.ID, "dev", []string{"@owner"}, MessageKindMessage, "Done with turn 1", 0); err != nil {
		t.Fatalf("SendFromCoworker: %v", err)
	}
	h.rt.EmitTurnFinished(sessKey, nil)
	waitForMemberStatus(t, h.store, room.ID, "dev", MemberStatusIdle)

	time.Sleep(50 * time.Millisecond)
	h.rt.mu.Lock()
	totalCalls := len(h.rt.calls)
	h.rt.mu.Unlock()
	if totalCalls != 1 {
		t.Fatalf("expected 1 total runtime call after withdrawing queued msg, got %d", totalCalls)
	}
}

func TestQueuedOwnerMessage_ZeroTOCTOUClaimedInFlightRejection(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "dev", "codex", PermissionWorkspaceWrite)
	ws := []protocol.WorkroomWorkspaceMount{{ID: "main", Path: h.tmp, Access: WorkspaceAccessRW, IsPrimary: true}}
	room := h.createRoom(t, "TOCTOU Guard Room", "dev", []string{"dev"}, 40, 10, ws)
	ctx := context.Background()

	// Pause inside CreateSession BEFORE AdvanceMemberWatermark has executed!
	inCreate := make(chan struct{})
	releaseCreate := make(chan struct{})
	h.rt.mu.Lock()
	h.rt.onCreateSession = func(_ runtime.SessionKey) {
		close(inCreate)
		<-releaseCreate
	}
	h.rt.mu.Unlock()

	postDone := make(chan protocol.WorkroomMessage, 1)
	go func() {
		resp, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
			RoomID:     room.ID,
			Recipients: []string{"dev"},
			BodyMD:     "Snapshot in-flight body",
		})
		if err == nil {
			postDone <- resp.Message
		}
	}()

	<-inCreate
	msg := <-postDone

	// At this exact moment: mem.LastReadMsgID is STILL 0 (watermark not yet advanced!),
	// but the message ID is in st.claimedMsgIDs. Both Edit and Withdraw MUST fail!
	mem, err := h.store.GetWorkroomMember(room.ID, "dev")
	if err != nil {
		t.Fatalf("GetWorkroomMember: %v", err)
	}
	if mem.LastReadMsgID >= msg.ID {
		t.Fatalf("expected watermark not yet advanced while paused in CreateSession, got %d >= %d", mem.LastReadMsgID, msg.ID)
	}

	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID:    room.ID,
		MessageID: msg.ID,
		BodyMD:    "Race edit attempt",
	}); !errors.Is(err, ErrAlreadyDelivered) {
		t.Fatalf("expected ErrAlreadyDelivered while claimed in-flight, got %v", err)
	}

	if _, err := h.mgr.WithdrawWorkroomMessage(ctx, protocol.WithdrawWorkroomMessageRequest{
		RoomID:    room.ID,
		MessageID: msg.ID,
	}); !errors.Is(err, ErrAlreadyDelivered) {
		t.Fatalf("expected ErrAlreadyDelivered on withdraw while claimed in-flight, got %v", err)
	}

	close(releaseCreate)
}

func TestQueuedOwnerMessage_EligibilityMatrixAndRecipientUpdate(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "alice", "codex", PermissionWorkspaceWrite)
	h.createCoworker(t, "bob", "codex", PermissionWorkspaceWrite)
	ws := []protocol.WorkroomWorkspaceMount{{ID: "main", Path: h.tmp, Access: WorkspaceAccessRW, IsPrimary: true}}
	room := h.createRoom(t, "Eligibility Room", "alice", []string{"alice", "bob"}, 40, 10, ws)
	ctx := context.Background()

	// Pause room so posted messages remain unread/unclaimed for deterministic eligibility checks.
	if _, err := h.mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: room.ID}); err != nil {
		t.Fatalf("PauseWorkroom: %v", err)
	}

	// Insert an Owner message directly while paused.
	ownerMsg, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		BodyMD:     "Paused queued msg",
	})
	if err != nil {
		t.Fatalf("AppendMessage owner: %v", err)
	}

	// 1. Non-Owner message rejected.
	cwMsg, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "alice",
		Recipients: []string{"bob"},
		Kind:       MessageKindMessage,
		BodyMD:     "Coworker msg",
	})
	if err != nil {
		t.Fatalf("AppendMessage coworker: %v", err)
	}
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID: room.ID, MessageID: cwMsg.ID, BodyMD: "Nope",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for coworker message, got %v", err)
	}

	// 2. Non-standard kind (handoff) rejected.
	handoffMsg, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindHandoff,
		BodyMD:     "Owner handoff",
	})
	if err != nil {
		t.Fatalf("AppendMessage handoff: %v", err)
	}
	if _, err := h.mgr.WithdrawWorkroomMessage(ctx, protocol.WithdrawWorkroomMessageRequest{
		RoomID: room.ID, MessageID: handoffMsg.ID,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for handoff kind, got %v", err)
	}

	// 3. Empty body without attachments rejected.
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID: room.ID, MessageID: ownerMsg.ID, BodyMD: "   ",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty body, got %v", err)
	}

	// 4. Message with attachment allows empty body on edit.
	attMsg, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		BodyMD:     "See file",
		Attachments: []protocol.PromptAttachment{
			{Type: "project_file", Path: "README.md"},
		},
	})
	if err != nil {
		t.Fatalf("AppendMessage attachment: %v", err)
	}
	if editAtt, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID: room.ID, MessageID: attMsg.ID, BodyMD: "",
	}); err != nil || editAtt.Message.BodyMD != "" {
		t.Fatalf("expected attachment-only edit to succeed, got resp=%+v err=%v", editAtt, err)
	}

	// 5. Withdraw rejected if another message references it via ref_msg_id.
	if _, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		RefMsgID:   ownerMsg.ID,
		BodyMD:     "Reply referencing ownerMsg",
	}); err != nil {
		t.Fatalf("AppendMessage ref: %v", err)
	}
	if _, err := h.mgr.WithdrawWorkroomMessage(ctx, protocol.WithdrawWorkroomMessageRequest{
		RoomID: room.ID, MessageID: ownerMsg.ID,
	}); !errors.Is(err, ErrAlreadyDelivered) {
		t.Fatalf("expected ErrAlreadyDelivered when referenced by ref_msg_id, got %v", err)
	}

	// 6. Edit recipients cannot sneak in a member who already read past msg.ID.
	if _, err := h.store.AdvanceMemberWatermark(room.ID, "bob", ownerMsg.ID); err != nil {
		t.Fatalf("AdvanceMemberWatermark bob: %v", err)
	}
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID:     room.ID,
		MessageID:  ownerMsg.ID,
		BodyMD:     "Try adding already-read bob",
		Recipients: []string{"alice", "bob"},
	}); !errors.Is(err, ErrAlreadyDelivered) {
		t.Fatalf("expected ErrAlreadyDelivered when adding already-read recipient, got %v", err)
	}

	// 7. Read-only mode blocks both Edit and Withdraw.
	h.mgr.OnModeChange(config.ModeReadOnly)
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID: room.ID, MessageID: ownerMsg.ID, BodyMD: "RO edit",
	}); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly on edit in readonly mode, got %v", err)
	}
	if _, err := h.mgr.WithdrawWorkroomMessage(ctx, protocol.WithdrawWorkroomMessageRequest{
		RoomID: room.ID, MessageID: attMsg.ID,
	}); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly on withdraw in readonly mode, got %v", err)
	}
	h.mgr.OnModeChange(config.ModeControl)

	// 8. Archived workroom blocks Edit and Withdraw.
	if _, err := h.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: room.ID}); err != nil {
		t.Fatalf("ArchiveWorkroom: %v", err)
	}
	if _, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID: room.ID, MessageID: ownerMsg.ID, BodyMD: "Archived edit",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on archived room edit, got %v", err)
	}
}

func TestQueuedOwnerMessage_EditAddingIdleRecipientWakesMember(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "alice", "codex", PermissionWorkspaceWrite)
	h.createCoworker(t, "bob", "codex", PermissionWorkspaceWrite)
	ws := []protocol.WorkroomWorkspaceMount{{ID: "main", Path: h.tmp, Access: WorkspaceAccessRW, IsPrimary: true}}
	room := h.createRoom(t, "Wake Added Target Room", "alice", []string{"alice", "bob"}, 40, 10, ws)
	ctx := context.Background()

	// Make @alice busy while @bob remains idle.
	if _, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     room.ID,
		Recipients: []string{"alice"},
		BodyMD:     "Keep alice busy",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage #1: %v", err)
	}
	waitForRuntimeCalls(t, h.rt, 1)
	waitForMemberStatus(t, h.store, room.ID, "alice", MemberStatusRunning)

	// Queue message addressed only to busy @alice.
	queued, err := h.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     room.ID,
		Recipients: []string{"alice"},
		BodyMD:     "Queued for alice",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage #2: %v", err)
	}

	// Edit recipients to add idle @bob -> must wake @bob immediately!
	editResp, err := h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
		RoomID:     room.ID,
		MessageID:  queued.Message.ID,
		BodyMD:     "Updated for alice and bob",
		Recipients: []string{"alice", "bob"},
	})
	if err != nil {
		t.Fatalf("EditWorkroomMessage adding bob: %v", err)
	}
	if editResp.Workroom == nil {
		t.Fatalf("expected workroom snapshot in response")
	}

	calls := waitForRuntimeCalls(t, h.rt, 2)
	if !strings.Contains(calls[1].Prompt, "Updated for alice and bob") {
		t.Fatalf("expected woken @bob to receive edited text, got:\n%s", calls[1].Prompt)
	}
}

func TestQueuedOwnerMessage_ConcurrentEditWithdrawInboxRace(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "dev", "codex", PermissionWorkspaceWrite)
	ws := []protocol.WorkroomWorkspaceMount{{ID: "main", Path: h.tmp, Access: WorkspaceAccessRW, IsPrimary: true}}
	room := h.createRoom(t, "Race Room", "dev", []string{"dev"}, 40, 10, ws)
	ctx := context.Background()

	// Keep room paused so we directly race InboxForCoworker(!peek), Edit, and Withdraw.
	if _, err := h.mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: room.ID}); err != nil {
		t.Fatalf("PauseWorkroom: %v", err)
	}

	for round := 0; round < 20; round++ {
		msg, err := h.store.AppendMessage(protocol.WorkroomMessage{
			RoomID:     room.ID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Recipients: []string{"dev"},
			Kind:       MessageKindMessage,
			BodyMD:     fmt.Sprintf("Round %d initial", round),
		})
		if err != nil {
			t.Fatalf("round %d AppendMessage: %v", round, err)
		}

		var (
			wg        sync.WaitGroup
			inboxRes  InboxResult
			inboxErr  error
			withdrawn bool
		)
		start := make(chan struct{})
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			inboxRes, inboxErr = h.mgr.InboxForCoworker(room.ID, "dev", false, 20)
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _ = h.mgr.EditWorkroomMessage(ctx, protocol.EditWorkroomMessageRequest{
				RoomID:    room.ID,
				MessageID: msg.ID,
				BodyMD:    fmt.Sprintf("Round %d edited", round),
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			if _, werr := h.mgr.WithdrawWorkroomMessage(ctx, protocol.WithdrawWorkroomMessageRequest{
				RoomID:    room.ID,
				MessageID: msg.ID,
			}); werr == nil {
				withdrawn = true
			}
		}()

		close(start)
		wg.Wait()

		if inboxErr != nil {
			t.Fatalf("round %d InboxForCoworker err: %v", round, inboxErr)
		}
		// Invariant: if InboxForCoworker observed msg.ID, Withdraw MUST NOT have succeeded!
		inboxSawMsg := false
		for _, m := range inboxRes.Messages {
			if m.ID == msg.ID {
				inboxSawMsg = true
				break
			}
		}
		if inboxSawMsg && withdrawn {
			t.Fatalf("round %d RACE VIOLATION: msg #%d was BOTH read by inbox AND withdrawn!", round, msg.ID)
		}
	}
}
