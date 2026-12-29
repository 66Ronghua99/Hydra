package coworker

import (
	"context"
	"encoding/base64"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestUDSHistoryAndShowIsolationPaginationUTF8AndZeroSideEffects(t *testing.T) {
	tmp := t.TempDir()
	st, err := OpenStore(filepath.Join(tmp, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer st.Close()
	roster := NewRoster(tmp, st, nil)

	for _, id := range []string{"lead", "dev", "outsider"} {
		if _, err := roster.Create(protocol.CreateCoworkerRequest{
			ID:      id,
			Name:    strings.ToUpper(id),
			Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
			SoulMD:  "# " + id,
		}); err != nil {
			t.Fatalf("roster.Create(%s): %v", id, err)
		}
	}

	mgr, err := NewManager(ManagerConfig{
		MachineID: "mac-hist",
		GlobalDir: tmp,
		Store:     st,
		Roster:    roster,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Shutdown()

	roomA, err := st.CreateWorkroom(CreateWorkroomInput{
		ID:             "rm-hist-a",
		Title:          "Room A",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "lead", DisplayName: "Lead"},
			{CoworkerID: "dev", DisplayName: "Dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom A: %v", err)
	}
	roomB, err := st.CreateWorkroom(CreateWorkroomInput{
		ID:    "rm-hist-b",
		Title: "Room B",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "outsider", DisplayName: "Outsider"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom B: %v", err)
	}

	tokA, _ := st.GetWorkroomToken(roomA.ID)
	leadHeaders := map[string]string{
		HeaderRoomToken:  DeriveMemberToken(tokA, "lead"),
		HeaderRoomID:     roomA.ID,
		HeaderCoworkerID: "lead",
	}
	devHeaders := map[string]string{
		HeaderRoomToken:  DeriveMemberToken(tokA, "dev"),
		HeaderRoomID:     roomA.ID,
		HeaderCoworkerID: "dev",
	}

	sockBase, err := os.MkdirTemp("/tmp", "hcw-hist-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockBase) })
	sockPath := filepath.Join(sockBase, "cw.sock")
	srv := NewUDSServer(sockPath, mgr)
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("UDSServer.Start: %v", err)
	}
	defer srv.Close()
	client := newUDSHTTPClient(sockPath)

	// 1. Empty room returns [] (not null), has_more=false, oldest_id=0, newest_id=0.
	code, emptyHist := doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("empty history status=%d body=%+v", code, emptyHist)
	}
	if msgs, ok := emptyHist["messages"].([]any); !ok || len(msgs) != 0 {
		t.Fatalf("expected non-null empty messages slice, got %#v", emptyHist["messages"])
	}
	if emptyHist["has_more"] != false || emptyHist["oldest_id"].(float64) != 0 || emptyHist["newest_id"].(float64) != 0 {
		t.Fatalf("unexpected empty history metadata: %+v", emptyHist)
	}

	// 2. Populate Room A with owner, lead, system, context_refresh, and attachment-only messages,
	//    plus Room B with a secret message for cross-room isolation testing.
	msg1, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomA.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"lead"},
		Kind:       MessageKindMessage,
		BodyMD:     "Owner kickoff message",
	})
	if err != nil {
		t.Fatalf("AppendMessage 1: %v", err)
	}
	refreshMsg, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomA.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "lead",
		Recipients: []string{},
		Kind:       MessageKindContextRefresh,
		BodyMD:     "Internal refresh handoff marker",
	})
	if err != nil {
		t.Fatalf("AppendMessage refresh: %v", err)
	}
	longUTF8Body := "SPEC_HEAD:" + strings.Repeat("中文架构规范段落-", 40) + ":SPEC_TAIL"
	msg2, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomA.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "lead",
		Recipients: []string{"dev"},
		Kind:       MessageKindHandoff,
		RefMsgID:   msg1.ID,
		BodyMD:     longUTF8Body,
		Attachments: []protocol.PromptAttachment{
			{
				Type:       "image",
				Name:       "arch.png",
				MIMEType:   "image/png",
				SizeBytes:  128,
				DataBase64: base64.StdEncoding.EncodeToString([]byte("fake-png-bytes")),
			},
			{
				Type:      "project_file",
				Path:      "internal/agent/coworker/preamble.go",
				StartLine: 10,
				EndLine:   25,
			},
		},
	})
	if err != nil {
		t.Fatalf("AppendMessage 2: %v", err)
	}
	// Put an ephemeral image in memory for msg2 addressed to dev so we can verify history/show never consume it.
	mgr.mu.Lock()
	mgr.ephemeralImages[msg2.ID] = &ephemeralImageEntry{
		roomID: roomA.ID,
		msgID:  msg2.ID,
		pendingTargets: map[string]struct{}{
			"dev": {},
		},
	}
	mgr.mu.Unlock()

	msg3, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomA.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"dev"},
		Kind:       MessageKindMessage,
		BodyMD:     "",
		Attachments: []protocol.PromptAttachment{
			{Type: "image", Name: "screenshot.png", MIMEType: "image/png", SizeBytes: 2048},
		},
	})
	if err != nil {
		t.Fatalf("AppendMessage 3: %v", err)
	}
	msg4, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomA.ID,
		SenderType: SenderTypeSystem,
		SenderID:   "system",
		Recipients: []string{"lead"},
		Kind:       MessageKindSystemNotice,
		BodyMD:     "System checkpoint notice",
	})
	if err != nil {
		t.Fatalf("AppendMessage 4: %v", err)
	}
	roomBSecretMsg, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomB.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"outsider"},
		Kind:       MessageKindMessage,
		BodyMD:     "TOP SECRET ROOM B PAYLOAD",
	})
	if err != nil {
		t.Fatalf("AppendMessage Room B: %v", err)
	}

	// 3. History excludes context_refresh, paginates cleanly with before_msg_id, and returns chronological ascending order.
	code, page1 := doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{"limit": 2})
	if code != http.StatusOK {
		t.Fatalf("history page1 failed: %d %+v", code, page1)
	}
	if page1["has_more"] != true {
		t.Fatalf("expected has_more=true on page1, got %+v", page1)
	}
	p1Msgs := page1["messages"].([]any)
	if len(p1Msgs) != 2 {
		t.Fatalf("expected 2 messages on page1, got %d", len(p1Msgs))
	}
	idA := int64(p1Msgs[0].(map[string]any)["id"].(float64))
	idB := int64(p1Msgs[1].(map[string]any)["id"].(float64))
	if idA != msg3.ID || idB != msg4.ID {
		t.Fatalf("expected page1 IDs [%d, %d], got [%d, %d]", msg3.ID, msg4.ID, idA, idB)
	}
	if p1Msgs[0].(map[string]any)["preview"] != "(attachment-only message)" {
		t.Fatalf("expected attachment-only preview, got %#v", p1Msgs[0].(map[string]any)["preview"])
	}
	if int(p1Msgs[0].(map[string]any)["attachment_count"].(float64)) != 1 {
		t.Fatalf("expected attachment_count=1 for msg3, got %#v", p1Msgs[0].(map[string]any)["attachment_count"])
	}

	code, page2 := doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{
		"limit":         2,
		"before_msg_id": int64(page1["oldest_id"].(float64)),
	})
	if code != http.StatusOK {
		t.Fatalf("history page2 failed: %d %+v", code, page2)
	}
	if page2["has_more"] != false {
		t.Fatalf("expected has_more=false on page2, got %+v", page2)
	}
	p2Msgs := page2["messages"].([]any)
	if len(p2Msgs) != 2 {
		t.Fatalf("expected 2 messages on page2 (context_refresh excluded), got %d", len(p2Msgs))
	}
	if int64(p2Msgs[0].(map[string]any)["id"].(float64)) != msg1.ID || int64(p2Msgs[1].(map[string]any)["id"].(float64)) != msg2.ID {
		t.Fatalf("expected page2 IDs [%d, %d], got %+v", msg1.ID, msg2.ID, p2Msgs)
	}

	// 4. Sender filter (with/without @, owner, system, coworker) & invalid inputs -> 400.
	code, ownerHist := doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{"sender": "@owner"})
	if code != http.StatusOK || len(ownerHist["messages"].([]any)) != 2 {
		t.Fatalf("expected 2 owner messages, got status=%d body=%+v", code, ownerHist)
	}
	code, sysHist := doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{"sender": "system"})
	if code != http.StatusOK || len(sysHist["messages"].([]any)) != 1 {
		t.Fatalf("expected 1 system message, got status=%d body=%+v", code, sysHist)
	}
	code, leadHist := doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{"sender": "@lead"})
	if code != http.StatusOK || len(leadHist["messages"].([]any)) != 1 {
		t.Fatalf("expected 1 non-refresh lead message, got status=%d body=%+v", code, leadHist)
	}
	for _, badReq := range []map[string]any{
		{"limit": -1},
		{"before_msg_id": -5},
		{"sender": "@"},
		{"sender": "@   "},
		{"sender": "../etc/passwd"},
		{"sender": "BAD UPPER"},
	} {
		code, _ = doUDSPost(t, client, "/v1/coworker/history", devHeaders, badReq)
		if code != http.StatusBadRequest {
			t.Fatalf("expected 400 for bad history request %+v, got %d", badReq, code)
		}
	}
	// Limit > 50 is clamped cleanly without error.
	code, _ = doUDSPost(t, client, "/v1/coworker/history", devHeaders, map[string]any{"limit": 999})
	if code != http.StatusOK {
		t.Fatalf("expected 200 when clamping limit > 50, got %d", code)
	}

	// 5. Show: UTF-8 safe max_bytes truncation, stripped attachment data_base64, max_bytes clamping & validation.
	code, showTrunc := doUDSPost(t, client, "/v1/coworker/show", devHeaders, map[string]any{
		"message_id": msg2.ID,
		"max_bytes":  65, // cuts inside multibyte Chinese characters
	})
	if code != http.StatusOK {
		t.Fatalf("show truncated failed: %d %+v", code, showTrunc)
	}
	if showTrunc["truncated"] != true {
		t.Fatalf("expected truncated=true, got %+v", showTrunc)
	}
	msgObj := showTrunc["message"].(map[string]any)
	bodyStr := msgObj["body_md"].(string)
	if !utf8.ValidString(bodyStr) {
		t.Fatalf("truncated body_md is not valid UTF-8: %q", bodyStr)
	}
	if len(bodyStr) > 65 || int(showTrunc["returned_bytes"].(float64)) != len(bodyStr) || int(showTrunc["total_bytes"].(float64)) != len(longUTF8Body) {
		t.Fatalf("unexpected truncation counts: bodyLen=%d resp=%+v", len(bodyStr), showTrunc)
	}
	atts := msgObj["attachments"].([]any)
	if len(atts) != 2 {
		t.Fatalf("expected 2 attachment metadata entries, got %+v", atts)
	}
	if _, hasBase64 := atts[0].(map[string]any)["data_base64"]; hasBase64 {
		t.Fatalf("show must NEVER leak attachment data_base64: %+v", atts[0])
	}

	// max_bytes > 64 KiB clamps to 65536; negative/missing message_id -> 400.
	code, showClamped := doUDSPost(t, client, "/v1/coworker/show", devHeaders, map[string]any{
		"message_id": msg2.ID,
		"max_bytes":  1024 * 1024,
	})
	if code != http.StatusOK || int(showClamped["max_bytes"].(float64)) != MaxShowMaxBytes {
		t.Fatalf("expected max_bytes clamped to %d, got status=%d resp=%+v", MaxShowMaxBytes, code, showClamped)
	}
	for _, badShow := range []map[string]any{
		{"message_id": 0},
		{"message_id": -3},
		{"message_id": msg2.ID, "max_bytes": -1},
	} {
		code, _ = doUDSPost(t, client, "/v1/coworker/show", devHeaders, badShow)
		if code != http.StatusBadRequest {
			t.Fatalf("expected 400 for bad show request %+v, got %d", badShow, code)
		}
	}

	// 6. Strict zero-IDOR 404 isolation: cross-room ID, context_refresh ID, and non-existent ID all return 404 NOT_FOUND.
	for _, blockedID := range []int64{roomBSecretMsg.ID, refreshMsg.ID, 999999} {
		code, resp := doUDSPost(t, client, "/v1/coworker/show", devHeaders, map[string]any{
			"message_id": blockedID,
		})
		if code != http.StatusNotFound || resp["code"] != string(protocol.ErrNotFound) {
			t.Fatalf("expected 404 NOT_FOUND for msg #%d, got status=%d resp=%+v", blockedID, code, resp)
		}
	}

	// 7. Pure read-only zero side effects: watermark unchanged, turn state unchanged, ephemeral image untouched, readable in readonly mode!
	devMem, err := st.GetWorkroomMember(roomA.ID, "dev")
	if err != nil {
		t.Fatalf("GetWorkroomMember: %v", err)
	}
	if devMem.LastReadMsgID != 0 {
		t.Fatalf("history/show must not advance dev watermark, got %d", devMem.LastReadMsgID)
	}
	mgr.mu.Lock()
	stDev := mgr.members[memberKey{roomID: roomA.ID, coworkerID: "dev"}]
	_, imgStillPresent := mgr.ephemeralImages[msg2.ID]
	mgr.mu.Unlock()
	if stDev != nil && (stDev.sentInCurrentTurn != 0 || stDev.explicitIdle) {
		t.Fatalf("history/show must not mutate turn state: %+v", stDev)
	}
	if !imgStillPresent {
		t.Fatalf("history/show must not consume ephemeral images")
	}

	// Machine in readonly mode still allows history & show!
	mgr.OnModeChange("readonly")
	code, _ = doUDSPost(t, client, "/v1/coworker/history", leadHeaders, map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("expected history to succeed in readonly mode, got %d", code)
	}
	code, _ = doUDSPost(t, client, "/v1/coworker/show", leadHeaders, map[string]any{"message_id": msg1.ID})
	if code != http.StatusOK {
		t.Fatalf("expected show to succeed in readonly mode, got %d", code)
	}
	mgr.OnModeChange("control")

	// 8. Refresh summary > 16 KiB returns 400 Bad Request; <= 16 KiB succeeds.
	tooBigSummary := strings.Repeat("x", MaxRefreshSummaryBytes+1)
	code, _ = doUDSPost(t, client, "/v1/coworker/refresh", leadHeaders, map[string]any{
		"summary": tooBigSummary,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 when refresh summary exceeds %d bytes, got %d", MaxRefreshSummaryBytes, code)
	}
	okSummary := strings.Repeat("y", MaxRefreshSummaryBytes)
	code, _ = doUDSPost(t, client, "/v1/coworker/refresh", leadHeaders, map[string]any{
		"summary": okSummary,
	})
	if code != http.StatusOK {
		t.Fatalf("expected 200 when refresh summary equals %d bytes, got %d", MaxRefreshSummaryBytes, code)
	}
}
