package coworker

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestFeedEpochRefreshAllAtomicityIdempotencyAndIsolation(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
	h.createCoworker(t, "bob", "agy", PermissionWorkspaceWrite)
	room := h.createRoom(t, "Epoch Room", "", []string{"alice", "bob"}, 20, 10, nil)

	// Record emitted events to verify [E3]: no separate workroom.message for system epoch marker.
	var eventMu sync.Mutex
	var emittedEvents []string
	var emittedSystemMarker bool
	origOnEvent := h.mgr.onEvent
	h.mgr.onEvent = func(action string, payload any) {
		if origOnEvent != nil {
			origOnEvent(action, payload)
		}
		eventMu.Lock()
		emittedEvents = append(emittedEvents, action)
		if action == protocol.EventWorkroomMessage {
			if ev, ok := payload.(protocol.WorkroomMessageEvent); ok {
				if ev.Message.SenderType == SenderTypeSystem && ev.Message.Kind == MessageKindContextRefresh {
					emittedSystemMarker = true
				}
			}
		}
		eventMu.Unlock()
	}

	// Bootstrap idle alice so RefreshAll force mode produces a member context_refresh marker too.
	bootstrapIdleMember(t, h, room.ID, "alice")

	// Empty-room / note-too-long validation [E1].
	if _, err := h.mgr.RefreshWorkroomAll(context.Background(), protocol.RefreshWorkroomAllRequest{
		RoomID: room.ID,
		Mode:   RefreshModeForce,
		Note:   strings.Repeat("x", MaxRefreshNoteBytes+1),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for oversized note, got %v", err)
	}

	// Single-member refresh MUST NOT advance feed_epoch_msg_id.
	if _, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "alice",
		Mode:       RefreshModeForce,
		Note:       "single member rotate",
	}); err != nil {
		t.Fatalf("RefreshWorkroomMember: %v", err)
	}
	afterSingle, err := h.store.GetWorkroom(room.ID)
	if err != nil {
		t.Fatalf("GetWorkroom after single refresh: %v", err)
	}
	if afterSingle.FeedEpochMsgID != 0 || afterSingle.FeedEpochCount != 0 {
		t.Fatalf("single-member refresh must not change feed epoch, got id=%d count=%d", afterSingle.FeedEpochMsgID, afterSingle.FeedEpochCount)
	}

	// Post another business message with an attachment & long body to test cross-epoch referenced_messages later.
	longBody := strings.Repeat("这是一个超长的中文讨论正文内容用于验证截断边界", 40) // > 1000 UTF-8 bytes
	refTarget, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		BodyMD:     longBody,
		Attachments: []protocol.PromptAttachment{
			{Type: "image", Name: "secret.png", MIMEType: "image/png", DataBase64: "QUJD"},
		},
	})
	if err != nil {
		t.Fatalf("AppendMessage refTarget: %v", err)
	}

	// Re-bootstrap alice so RefreshAll force creates a member context_refresh row after the system marker.
	bootstrapIdleMember(t, h, room.ID, "alice")

	// Reset event tracker and call RefreshWorkroomAll (force).
	eventMu.Lock()
	emittedEvents = nil
	emittedSystemMarker = false
	eventMu.Unlock()
	refAllResp, err := h.mgr.RefreshWorkroomAll(context.Background(), protocol.RefreshWorkroomAllRequest{
		RoomID: room.ID,
		Mode:   RefreshModeForce,
		Note:   "  Sprint 2 boundary  ",
	})
	if err != nil {
		t.Fatalf("RefreshWorkroomAll: %v", err)
	}
	if refAllResp.EpochMarkerMsgID <= 0 {
		t.Fatalf("expected non-zero EpochMarkerMsgID, got %d", refAllResp.EpochMarkerMsgID)
	}
	if refAllResp.Workroom.FeedEpochMsgID != refAllResp.EpochMarkerMsgID {
		t.Fatalf("expected Workroom.FeedEpochMsgID=%d, got %d", refAllResp.EpochMarkerMsgID, refAllResp.Workroom.FeedEpochMsgID)
	}
	if refAllResp.Workroom.FeedEpochCount != 1 {
		t.Fatalf("expected FeedEpochCount=1, got %d", refAllResp.Workroom.FeedEpochCount)
	}
	if refAllResp.Workroom.EarlierMessageCount != 3 { // 2 bootstrap + 1 refTarget (excludes context_refresh)
		t.Fatalf("expected EarlierMessageCount=3, got %d", refAllResp.Workroom.EarlierMessageCount)
	}
	eventMu.Lock()
	gotSystemMarker := emittedSystemMarker
	eventsSnap := append([]string(nil), emittedEvents...)
	eventMu.Unlock()
	if gotSystemMarker {
		t.Fatalf("must NOT emit separate workroom.message event for system epoch marker [E3]")
	}
	foundUpdated := false
	for _, ev := range eventsSnap {
		if ev == protocol.EventWorkroomUpdated {
			foundUpdated = true
			break
		}
	}
	if !foundUpdated {
		t.Fatalf("expected workroom.updated event on RefreshWorkroomAll")
	}

	// Verify ordering [E1]: member context_refresh marker landed strictly AFTER epoch marker.
	epochMsgs, hasMoreEpoch, err := h.store.ListMessagesInEpoch(room.ID, refAllResp.EpochMarkerMsgID, 50)
	if err != nil {
		t.Fatalf("ListMessagesInEpoch: %v", err)
	}
	if hasMoreEpoch {
		t.Fatalf("expected hasMoreEpoch=false")
	}
	if len(epochMsgs) != 1 || epochMsgs[0].SenderType != SenderTypeCoworker || epochMsgs[0].Kind != MessageKindContextRefresh {
		t.Fatalf("expected 1 coworker context_refresh marker inside new epoch, got %+v", epochMsgs)
	}

	// [E1] Idempotency: calling RefreshWorkroomAll again when ONLY coworker context_refresh exists
	// after feed_epoch_msg_id MUST NOT insert an empty epoch marker or increment feed_epoch_count!
	dupResp, err := h.mgr.RefreshWorkroomAll(context.Background(), protocol.RefreshWorkroomAllRequest{
		RoomID: room.ID,
		Mode:   RefreshModeForce,
		Note:   "duplicate click",
	})
	if err != nil {
		t.Fatalf("duplicate RefreshWorkroomAll: %v", err)
	}
	if dupResp.EpochMarkerMsgID != 0 {
		t.Fatalf("expected idempotent EpochMarkerMsgID=0 on empty epoch, got %d", dupResp.EpochMarkerMsgID)
	}
	if dupResp.Workroom.FeedEpochMsgID != refAllResp.EpochMarkerMsgID || dupResp.Workroom.FeedEpochCount != 1 {
		t.Fatalf("idempotent RefreshAll mutated epoch state: id=%d count=%d", dupResp.Workroom.FeedEpochMsgID, dupResp.Workroom.FeedEpochCount)
	}

	// Verify coworker history / GetMessageForRoom / unread counts exclude system epoch marker.
	hist, _, err := h.store.ListHistoryForCoworker(room.ID, 0, "", 50)
	if err != nil {
		t.Fatalf("ListHistoryForCoworker: %v", err)
	}
	for _, m := range hist {
		if m.ID == refAllResp.EpochMarkerMsgID || m.Kind == MessageKindContextRefresh {
			t.Fatalf("history leaked context_refresh marker: %+v", m)
		}
	}
	if _, err := h.store.GetMessageForRoom(room.ID, refAllResp.EpochMarkerMsgID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetMessageForRoom must return ErrNotFound for system epoch marker, got %v", err)
	}

	// Create a second room with a message to verify cross-room referenced_messages isolation [E2].
	otherRoom := h.createRoom(t, "Other Room", "", []string{"bob"}, 20, 10, nil)
	otherMsg, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     otherRoom.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"bob"},
		Kind:       MessageKindMessage,
		BodyMD:     "TOP_SECRET_OTHER_ROOM_MESSAGE",
	})
	if err != nil {
		t.Fatalf("AppendMessage otherRoom: %v", err)
	}

	// In Epoch Room's new cycle, post a message referencing:
	// (a) refTarget from previous epoch, (b) epoch marker (context_refresh), (c) otherMsg from otherRoom.
	if _, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		RefMsgID:   refTarget.ID,
		BodyMD:     "Following up on earlier cycle message",
	}); err != nil {
		t.Fatalf("AppendMessage cross-epoch ref: %v", err)
	}
	if _, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		RefMsgID:   refAllResp.EpochMarkerMsgID,
		BodyMD:     "Ref to context_refresh marker must be excluded",
	}); err != nil {
		t.Fatalf("AppendMessage ref to marker: %v", err)
	}
	if _, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		RefMsgID:   otherMsg.ID,
		BodyMD:     "Cross-room ref must never leak",
	}); err != nil {
		t.Fatalf("AppendMessage cross-room ref: %v", err)
	}

	// [E2] Fail-closed input validation on GetWorkroom.
	if _, err := h.mgr.GetWorkroom(context.Background(), protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Scope:  "invalid_scope",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid scope, got %v", err)
	}
	if _, err := h.mgr.GetWorkroom(context.Background(), protocol.GetWorkroomRequest{
		RoomID:      room.ID,
		BeforeMsgID: -1,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for negative before_msg_id, got %v", err)
	}
	if _, err := h.mgr.GetWorkroom(context.Background(), protocol.GetWorkroomRequest{
		RoomID:     room.ID,
		AfterMsgID: -1,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for negative after_msg_id, got %v", err)
	}

	// Default GetWorkroom (current_epoch): returns ONLY id > feed_epoch_msg_id + safe truncated referenced_messages.
	curResp, err := h.mgr.GetWorkroom(context.Background(), protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Limit:  50,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(current_epoch): %v", err)
	}
	if curResp.HasMore {
		t.Fatalf("expected HasMore=false within current epoch")
	}
	for _, m := range curResp.Messages {
		if m.ID <= refAllResp.EpochMarkerMsgID {
			t.Fatalf("current_epoch leaked earlier msg id=%d (epoch=%d)", m.ID, refAllResp.EpochMarkerMsgID)
		}
	}
	if len(curResp.ReferencedMessages) != 1 || curResp.ReferencedMessages[0].ID != refTarget.ID {
		t.Fatalf("expected strictly 1 same-room non-context_refresh referenced message (id=%d), got %+v", refTarget.ID, curResp.ReferencedMessages)
	}
	refPreview := curResp.ReferencedMessages[0]
	if len(refPreview.BodyMD) > MaxReferencedPreviewBytes {
		t.Fatalf("expected referenced preview <= %d bytes, got %d", MaxReferencedPreviewBytes, len(refPreview.BodyMD))
	}
	if len(refPreview.Attachments) != 0 {
		t.Fatalf("expected referenced preview attachments stripped, got %+v", refPreview.Attachments)
	}

	// Expanding earlier history via before_msg_id = feed_epoch_msg_id returns previous cycle messages.
	prevResp, err := h.mgr.GetWorkroom(context.Background(), protocol.GetWorkroomRequest{
		RoomID:      room.ID,
		BeforeMsgID: refAllResp.EpochMarkerMsgID + 1,
		Limit:       50,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(before_msg_id): %v", err)
	}
	foundMarker := false
	foundTarget := false
	for _, m := range prevResp.Messages {
		if m.ID == refAllResp.EpochMarkerMsgID && m.SenderType == SenderTypeSystem && m.BodyMD == "Sprint 2 boundary" {
			foundMarker = true
		}
		if m.ID == refTarget.ID {
			foundTarget = true
		}
	}
	if !foundMarker || !foundTarget {
		t.Fatalf("expected before_msg_id expansion to include epoch marker and earlier messages; foundMarker=%v foundTarget=%v", foundMarker, foundTarget)
	}

	// scope="all" preserves full-room latest page behavior.
	allResp, err := h.mgr.GetWorkroom(context.Background(), protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Scope:  "all",
		Limit:  50,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(all): %v", err)
	}
	if len(allResp.Messages) <= len(curResp.Messages) {
		t.Fatalf("expected scope=all (%d) to return more messages than current_epoch (%d)", len(allResp.Messages), len(curResp.Messages))
	}
}
