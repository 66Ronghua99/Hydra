package coworker

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestTeardownMemberRuntimeCleansMapsAndClosesSession(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	mgr, _, rt, _, _ := newScopedTestManager(t, []string{allowedBase}, nil)

	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "cw-1",
		Name:        "Coworker 1",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# CW1",
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	roomResp, err := mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Teardown Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "main", Path: allowedBase, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "cw-1"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomResp.Workroom.ID

	sessKey := runtime.SessionKey{AgentType: "codex", SessionID: "sess-teardown-1"}
	mk := memberKey{roomID: roomID, coworkerID: "cw-1"}

	rt.mu.Lock()
	rt.liveSessions[sessKey] = true
	rt.mu.Unlock()

	mgr.mu.Lock()
	mgr.members[mk] = &memberTurnState{sessionKey: sessKey}
	mgr.sessionIndex[sessKey] = mk
	mgr.mu.Unlock()

	member := protocol.WorkroomMember{
		RoomID:           roomID,
		CoworkerID:       "cw-1",
		SessionAgentType: sessKey.AgentType,
		SessionID:        sessKey.SessionID,
	}

	// Run concurrently under -race to verify lock discipline and idempotency.
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mgr.teardownMemberRuntime(ctx, roomID, member)
		}()
	}
	wg.Wait()

	mgr.mu.Lock()
	_, hasMember := mgr.members[mk]
	_, hasSession := mgr.sessionIndex[sessKey]
	mgr.mu.Unlock()
	if hasMember || hasSession {
		t.Fatalf("expected member and sessionIndex entries removed, got hasMember=%v hasSession=%v", hasMember, hasSession)
	}
	if rt.HasLiveSession(sessKey.AgentType, sessKey.SessionID) {
		t.Fatalf("expected runtime session %v to be closed", sessKey)
	}

	// Calling teardownMemberRuntime with empty session fields must not panic or close anything.
	rt.mu.Lock()
	closedBefore := len(rt.closed)
	rt.mu.Unlock()
	mgr.teardownMemberRuntime(ctx, roomID, protocol.WorkroomMember{
		RoomID:     roomID,
		CoworkerID: "cw-1",
	})
	rt.mu.Lock()
	closedAfter := len(rt.closed)
	rt.mu.Unlock()
	if closedAfter != closedBefore {
		t.Fatalf("expected no CloseSession call when SessionID is empty, got %d -> %d", closedBefore, closedAfter)
	}
}

func findRoomMember(t *testing.T, room protocol.WorkroomSummary, coworkerID string) protocol.WorkroomMember {
	t.Helper()
	for _, m := range room.Members {
		if m.CoworkerID == coworkerID {
			return m
		}
	}
	t.Fatalf("member %q not found in room %s", coworkerID, room.ID)
	return protocol.WorkroomMember{}
}

func TestStoreAddWorkroomMemberInitializesWatermark(t *testing.T) {
	st, err := OpenStore(":memory:")
	if err != nil {
		t.Fatalf("OpenStore(:memory:): %v", err)
	}
	defer st.Close()

	room, err := st.CreateWorkroom(CreateWorkroomInput{
		ID:    "rm-wm-init",
		Title: "Watermark Init Room",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "alice", DisplayName: "Alice"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	// Adding a member to an empty room initializes watermark to 0.
	bob, err := st.AddWorkroomMember(protocol.WorkroomMember{
		RoomID:      room.ID,
		CoworkerID:  "bob",
		DisplayName: "Bob",
	})
	if err != nil {
		t.Fatalf("AddWorkroomMember(bob on empty room): %v", err)
	}
	if bob.LastReadMsgID != 0 {
		t.Fatalf("expected bob.LastReadMsgID=0 in empty room, got %d", bob.LastReadMsgID)
	}

	// Append 3 historical messages.
	var msgIDs []int64
	for i := 0; i < 3; i++ {
		m, err := st.AppendMessage(protocol.WorkroomMessage{
			RoomID:     room.ID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Recipients: []string{"@all"},
			Kind:       MessageKindMessage,
			BodyMD:     "history",
		})
		if err != nil {
			t.Fatalf("AppendMessage %d: %v", i, err)
		}
		msgIDs = append(msgIDs, m.ID)
	}

	// Adding a member with default (0) or negative LastReadMsgID starts at MAX(id).
	carol, err := st.AddWorkroomMember(protocol.WorkroomMember{
		RoomID:      room.ID,
		CoworkerID:  "carol",
		DisplayName: "Carol",
	})
	if err != nil {
		t.Fatalf("AddWorkroomMember(carol): %v", err)
	}
	if carol.LastReadMsgID != msgIDs[2] {
		t.Fatalf("expected carol.LastReadMsgID=%d, got %d", msgIDs[2], carol.LastReadMsgID)
	}
	if unread := st.CountUnreadForMember(room.ID, "", "carol", carol.LastReadMsgID); unread != 0 {
		t.Fatalf("expected carol unread=0, got %d", unread)
	}

	dave, err := st.AddWorkroomMember(protocol.WorkroomMember{
		RoomID:        room.ID,
		CoworkerID:    "dave",
		DisplayName:   "Dave",
		LastReadMsgID: -1,
	})
	if err != nil {
		t.Fatalf("AddWorkroomMember(dave): %v", err)
	}
	if dave.LastReadMsgID != msgIDs[2] {
		t.Fatalf("expected dave.LastReadMsgID=%d for negative input, got %d", msgIDs[2], dave.LastReadMsgID)
	}

	// Explicit positive LastReadMsgID is preserved.
	erin, err := st.AddWorkroomMember(protocol.WorkroomMember{
		RoomID:        room.ID,
		CoworkerID:    "erin",
		DisplayName:   "Erin",
		LastReadMsgID: msgIDs[0],
	})
	if err != nil {
		t.Fatalf("AddWorkroomMember(erin): %v", err)
	}
	if erin.LastReadMsgID != msgIDs[0] {
		t.Fatalf("expected explicit erin.LastReadMsgID=%d preserved, got %d", msgIDs[0], erin.LastReadMsgID)
	}

	// Message appended after joining is counted as unread for carol.
	afterMsg, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"carol"},
		Kind:       MessageKindMessage,
		BodyMD:     "new message after join",
	})
	if err != nil {
		t.Fatalf("AppendMessage(after): %v", err)
	}
	curRoom, err := st.GetWorkroom(room.ID)
	if err != nil {
		t.Fatalf("GetWorkroom: %v", err)
	}
	var carolWM int64
	for _, mb := range curRoom.Members {
		if mb.CoworkerID == "carol" {
			carolWM = mb.LastReadMsgID
		}
	}
	unreadMsgs, err := st.MessagesAfterID(room.ID, carolWM, 10)
	if err != nil {
		t.Fatalf("MessagesAfterID(carol): %v", err)
	}
	if len(unreadMsgs) != 1 || unreadMsgs[0].ID != afterMsg.ID {
		t.Fatalf("expected only afterMsg #%d for carol, got %+v", afterMsg.ID, unreadMsgs)
	}
}

func TestReinviteMemberStartsWithZeroHistoricalUnreadAndCleanInbox(t *testing.T) {
	ctx := context.Background()
	env := newGroupTestEnv(t)
	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "dev", "Dev", true)

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Reinvite Watermark Room",
		LeadCoworkerID: "lead",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Seed diverse historical messages directly into the room:
	// @dev direct, @all broadcast, unaddressed Owner message, and coworker->@dev message.
	seedHistory := []protocol.WorkroomMessage{
		{RoomID: roomID, SenderType: SenderTypeOwner, SenderID: "owner", Recipients: []string{"dev"}, Kind: MessageKindMessage, BodyMD: "OLD_DIRECT_TO_DEV"},
		{RoomID: roomID, SenderType: SenderTypeOwner, SenderID: "owner", Recipients: []string{"@all"}, Kind: MessageKindMessage, BodyMD: "OLD_BROADCAST_ALL"},
		{RoomID: roomID, SenderType: SenderTypeOwner, SenderID: "owner", Recipients: []string{}, Kind: MessageKindMessage, BodyMD: "OLD_UNADDRESSED_OWNER"},
		{RoomID: roomID, SenderType: SenderTypeCoworker, SenderID: "lead", Recipients: []string{"dev"}, Kind: MessageKindMessage, BodyMD: "OLD_FROM_LEAD"},
	}
	for i, m := range seedHistory {
		if _, err := env.store.AppendMessage(m); err != nil {
			t.Fatalf("AppendMessage seed %d: %v", i, err)
		}
	}

	// Remove dev without waking lead.
	notifyFalse := false
	if _, err := env.mgr.RemoveWorkroomMember(ctx, protocol.RemoveWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "dev",
		NotifyLead: &notifyFalse,
	}); err != nil {
		t.Fatalf("RemoveWorkroomMember(dev): %v", err)
	}

	msgsBeforeReinvite, _, err := env.store.ListMessages(roomID, 0, 0, 100)
	if err != nil || len(msgsBeforeReinvite) == 0 {
		t.Fatalf("ListMessages before reinvite: len=%d err=%v", len(msgsBeforeReinvite), err)
	}
	maxBeforeReinvite := msgsBeforeReinvite[len(msgsBeforeReinvite)-1].ID

	// --- Case 1: Re-invite dev as a normal member ---
	reinvRes, err := env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "dev",
		NotifyLead: &notifyFalse,
	})
	if err != nil {
		t.Fatalf("InviteWorkroomMember(dev normal): %v", err)
	}
	if reinvRes.Member.LastReadMsgID != maxBeforeReinvite {
		t.Fatalf("expected reinvited dev LastReadMsgID=%d, got %d", maxBeforeReinvite, reinvRes.Member.LastReadMsgID)
	}

	// Verify UnreadCount == 0 in InviteWorkroomMember response, GetWorkroom, ListWorkrooms, and unreadAddressedMessages.
	gotRoom, err := env.store.GetWorkroom(roomID)
	if err != nil {
		t.Fatalf("GetWorkroom after normal reinvite: %v", err)
	}
	devInGet := findRoomMember(t, gotRoom, "dev")
	if devInGet.LastReadMsgID != maxBeforeReinvite || devInGet.UnreadCount != 0 {
		t.Fatalf("GetWorkroom dev: want LastReadMsgID=%d UnreadCount=0, got %+v", maxBeforeReinvite, devInGet)
	}
	rooms, _, err := env.store.ListWorkrooms("", false)
	if err != nil || len(rooms) != 1 {
		t.Fatalf("ListWorkrooms: len=%d err=%v", len(rooms), err)
	}
	devInList := findRoomMember(t, rooms[0], "dev")
	if devInList.LastReadMsgID != maxBeforeReinvite || devInList.UnreadCount != 0 {
		t.Fatalf("ListWorkrooms dev: want LastReadMsgID=%d UnreadCount=0, got %+v", maxBeforeReinvite, devInList)
	}
	unreadNow, err := env.mgr.unreadAddressedMessages(gotRoom, "dev", MaxMessagePageLimit)
	if err != nil || len(unreadNow) != 0 {
		t.Fatalf("expected 0 unreadAddressedMessages right after reinvite, got %d (err=%v)", len(unreadNow), err)
	}

	// Send a NEW message to dev after reinvite -> first turn inbox must ONLY include the new message
	// and must NOT include historical messages or an old [Workroom Org Update] delta.
	postRes, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "NEW_TASK_AFTER_REINVITE",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage(new task): %v", err)
	}
	devCall := env.rt.WaitForCall(t, 3*time.Second)
	if devCall.Kind != "create" {
		t.Fatalf("expected cold-start create for reinvited dev, got %+v", devCall)
	}
	if !strings.Contains(devCall.Prompt, "NEW_TASK_AFTER_REINVITE") {
		t.Fatalf("expected first-turn prompt to contain NEW_TASK_AFTER_REINVITE:\n%s", devCall.Prompt)
	}
	for _, forbidden := range []string{
		"OLD_DIRECT_TO_DEV",
		"OLD_BROADCAST_ALL",
		"OLD_UNADDRESSED_OWNER",
		"OLD_FROM_LEAD",
		"[Workroom Org Update",
	} {
		if strings.Contains(devCall.Prompt, forbidden) {
			t.Fatalf("reinvited dev first-turn prompt unexpectedly contained %q:\n%s", forbidden, devCall.Prompt)
		}
	}
	devKey := runtime.SessionKey{AgentType: devCall.AgentType, SessionID: devCall.SessionID}
	waitUntil(t, 2*time.Second, "dev watermark and seen_roster_rev advanced", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "dev")
		return gerr == nil && m.SessionID == devCall.SessionID && m.LastReadMsgID == postRes.Message.ID && m.SeenRosterRev == gotRoom.RosterRev
	})
	if err := env.mgr.MarkCoworkerIdle(roomID, "dev"); err != nil {
		t.Fatalf("MarkCoworkerIdle(dev): %v", err)
	}
	env.rt.EmitTurnFinished(devKey, nil)
	waitUntil(t, 2*time.Second, "dev idle after first turn", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "dev")
		return gerr == nil && m.Status == MemberStatusIdle
	})

	// --- Case 2: Remove & re-invite dev with SetAsLead=true (default NotifyLead=true) ---
	if _, err := env.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{},
		Kind:       MessageKindMessage,
		BodyMD:     "OLD_OWNER_UNADDRESSED_BEFORE_LEAD_REINVITE",
	}); err != nil {
		t.Fatalf("AppendMessage(unaddressed before lead reinvite): %v", err)
	}
	if _, err := env.mgr.RemoveWorkroomMember(ctx, protocol.RemoveWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "dev",
		NotifyLead: &notifyFalse,
	}); err != nil {
		t.Fatalf("RemoveWorkroomMember(dev 2): %v", err)
	}

	msgsBeforeLead, _, err := env.store.ListMessages(roomID, 0, 0, 100)
	if err != nil || len(msgsBeforeLead) == 0 {
		t.Fatalf("ListMessages before lead reinvite: len=%d err=%v", len(msgsBeforeLead), err)
	}
	maxBeforeLead := msgsBeforeLead[len(msgsBeforeLead)-1].ID
	callsBeforeLead := env.rt.CallCount()

	leadReinvRes, err := env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "dev",
		SetAsLead:  true,
		// Leave NotifyLead nil (defaults to true) to verify recordRosterChangeAndNotify does not self-wake or add unread.
	})
	if err != nil {
		t.Fatalf("InviteWorkroomMember(dev SetAsLead=true): %v", err)
	}
	if leadReinvRes.Member.LastReadMsgID != maxBeforeLead {
		t.Fatalf("expected SetAsLead reinvite LastReadMsgID=%d, got %d", maxBeforeLead, leadReinvRes.Member.LastReadMsgID)
	}
	if leadReinvRes.Workroom.LeadCoworkerID != "dev" {
		t.Fatalf("expected LeadCoworkerID=dev, got %q", leadReinvRes.Workroom.LeadCoworkerID)
	}

	devLeadInResp := findRoomMember(t, leadReinvRes.Workroom, "dev")
	if devLeadInResp.UnreadCount != 0 || devLeadInResp.LastReadMsgID != maxBeforeLead {
		t.Fatalf("SetAsLead reinvite response dev: want LastReadMsgID=%d UnreadCount=0, got %+v", maxBeforeLead, devLeadInResp)
	}
	roomsAfterLead, _, err := env.store.ListWorkrooms("", false)
	if err != nil || len(roomsAfterLead) != 1 {
		t.Fatalf("ListWorkrooms after SetAsLead: len=%d err=%v", len(roomsAfterLead), err)
	}
	devLeadInList := findRoomMember(t, roomsAfterLead[0], "dev")
	if devLeadInList.UnreadCount != 0 {
		t.Fatalf("expected 0 unread for SetAsLead reinvited dev in ListWorkrooms, got %d", devLeadInList.UnreadCount)
	}
	time.Sleep(80 * time.Millisecond)
	if env.rt.CallCount() != callsBeforeLead {
		t.Fatalf("SetAsLead reinvite must not self-wake newly added Lead, calls %d -> %d", callsBeforeLead, env.rt.CallCount())
	}

	// Post a NEW unaddressed Owner message -> routes to new Lead (`dev`) with ONLY the new message.
	leadMsgRes, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{},
		BodyMD:     "NEW_UNADDRESSED_OWNER_FOR_NEW_LEAD",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage(unaddressed for new lead): %v", err)
	}
	leadCall := env.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(leadCall.Prompt, "NEW_UNADDRESSED_OWNER_FOR_NEW_LEAD") {
		t.Fatalf("expected new Lead prompt to contain NEW_UNADDRESSED_OWNER_FOR_NEW_LEAD:\n%s", leadCall.Prompt)
	}
	for _, forbidden := range []string{
		"OLD_DIRECT_TO_DEV",
		"OLD_BROADCAST_ALL",
		"OLD_UNADDRESSED_OWNER",
		"OLD_OWNER_UNADDRESSED_BEFORE_LEAD_REINVITE",
		"NEW_TASK_AFTER_REINVITE",
		"[Workroom Org Update",
	} {
		if strings.Contains(leadCall.Prompt, forbidden) {
			t.Fatalf("SetAsLead reinvited dev prompt unexpectedly contained %q:\n%s", forbidden, leadCall.Prompt)
		}
	}
	leadKey := runtime.SessionKey{AgentType: leadCall.AgentType, SessionID: leadCall.SessionID}
	waitUntil(t, 2*time.Second, "new lead watermark advanced", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "dev")
		return gerr == nil && m.LastReadMsgID == leadMsgRes.Message.ID
	})
	_ = env.mgr.MarkCoworkerIdle(roomID, "dev")
	env.rt.EmitTurnFinished(leadKey, nil)
	waitUntil(t, 2*time.Second, "new lead idle after turn", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "dev")
		return gerr == nil && m.Status == MemberStatusIdle
	})

	// --- Case 3: Invite a new non-Lead member with NotifyLead=true (existing Lead is dev) ---
	// recordRosterChangeAndNotify posts a system_notice addressed to Lead (`dev`) and wakes Lead;
	// the newly invited member (`qa`) must still have UnreadCount=0 and must NOT be woken.
	env.createCoworker(t, "", "qa", "QA", true)
	msgsBeforeQA, _, err := env.store.ListMessages(roomID, 0, 0, 100)
	if err != nil || len(msgsBeforeQA) == 0 {
		t.Fatalf("ListMessages before qa invite: len=%d err=%v", len(msgsBeforeQA), err)
	}
	maxBeforeQA := msgsBeforeQA[len(msgsBeforeQA)-1].ID
	notifyTrue := true
	qaRes, err := env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "qa",
		NotifyLead: &notifyTrue,
	})
	if err != nil {
		t.Fatalf("InviteWorkroomMember(qa NotifyLead=true): %v", err)
	}
	if qaRes.Member.LastReadMsgID != maxBeforeQA {
		t.Fatalf("expected qa.LastReadMsgID=%d, got %d", maxBeforeQA, qaRes.Member.LastReadMsgID)
	}
	qaInResp := findRoomMember(t, qaRes.Workroom, "qa")
	if qaInResp.UnreadCount != 0 {
		t.Fatalf("expected qa UnreadCount=0 even after NotifyLead=true system_notice, got %d", qaInResp.UnreadCount)
	}
	// Lead (`dev`) receives the gentle wakeup; drain it and confirm `qa` is NOT woken.
	leadNoticeCall := env.rt.WaitForCall(t, 3*time.Second)
	if leadNoticeCall.SessionID != leadKey.SessionID {
		t.Fatalf("expected NotifyLead=true wakeup only for Lead (%s), got %+v", leadKey.SessionID, leadNoticeCall)
	}
	_ = env.mgr.MarkCoworkerIdle(roomID, "dev")
	env.rt.EmitTurnFinished(leadKey, nil)
	qaUnread, err := env.mgr.unreadAddressedMessages(qaRes.Workroom, "qa", MaxMessagePageLimit)
	if err != nil || len(qaUnread) != 0 {
		t.Fatalf("expected 0 unread addressed messages for qa after NotifyLead=true, got %d (err=%v)", len(qaUnread), err)
	}
}

func TestGroupImportAndSyncMembersStartWithZeroHistoricalUnread(t *testing.T) {
	ctx := context.Background()
	env := newGroupTestEnv(t)
	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "grp-1", "Group Member 1", true)
	env.createCoworker(t, "", "grp-2", "Group Member 2", true)
	env.createCoworker(t, "", "grp-3", "Group Member 3", true)

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Group Watermark Room",
		LeadCoworkerID: "lead",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Seed historical messages before group import.
	for _, body := range []string{"OLD_HISTORY_ALL_1", "OLD_HISTORY_ALL_2"} {
		if _, err := env.store.AppendMessage(protocol.WorkroomMessage{
			RoomID:     roomID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Recipients: []string{"@all"},
			Kind:       MessageKindMessage,
			BodyMD:     body,
		}); err != nil {
			t.Fatalf("AppendMessage(%s): %v", body, err)
		}
	}
	if _, err := env.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"grp-1"},
		Kind:       MessageKindMessage,
		BodyMD:     "OLD_DIRECT_TO_GRP1",
	}); err != nil {
		t.Fatalf("AppendMessage(old direct to grp-1): %v", err)
	}

	msgsBeforeImport, _, err := env.store.ListMessages(roomID, 0, 0, 100)
	if err != nil || len(msgsBeforeImport) == 0 {
		t.Fatalf("ListMessages before import: len=%d err=%v", len(msgsBeforeImport), err)
	}
	maxBeforeImport := msgsBeforeImport[len(msgsBeforeImport)-1].ID

	grpRes, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Alpha Squad",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "grp-1"},
			{CoworkerID: "grp-2"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}

	notifyFalse := false
	impRes, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     roomID,
		GroupID:    grpRes.Group.ID,
		SyncMode:   GroupSyncModeManual,
		NotifyLead: &notifyFalse,
	})
	if err != nil {
		t.Fatalf("ImportGroupToWorkroom: %v", err)
	}
	for _, cid := range []string{"grp-1", "grp-2"} {
		mem := findRoomMember(t, impRes.Workroom, cid)
		if mem.LastReadMsgID != maxBeforeImport || mem.UnreadCount != 0 {
			t.Fatalf("imported member %s: want LastReadMsgID=%d UnreadCount=0, got %+v", cid, maxBeforeImport, mem)
		}
	}

	// Add grp-3 to the group and sync into the room (which now also has the import system_notice + new history).
	if _, err := env.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"@all"},
		Kind:       MessageKindMessage,
		BodyMD:     "OLD_HISTORY_BEFORE_SYNC",
	}); err != nil {
		t.Fatalf("AppendMessage(before sync): %v", err)
	}
	msgsBeforeSync, _, err := env.store.ListMessages(roomID, 0, 0, 100)
	if err != nil || len(msgsBeforeSync) == 0 {
		t.Fatalf("ListMessages before sync: len=%d err=%v", len(msgsBeforeSync), err)
	}
	maxBeforeSync := msgsBeforeSync[len(msgsBeforeSync)-1].ID

	if _, err := env.mgr.UpdateCoworkerGroup(ctx, protocol.UpdateCoworkerGroupRequest{
		GroupID: grpRes.Group.ID,
		Members: &[]protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "grp-1"},
			{CoworkerID: "grp-2"},
			{CoworkerID: "grp-3"},
		},
	}); err != nil {
		t.Fatalf("UpdateCoworkerGroup: %v", err)
	}
	syncRes, err := env.mgr.SyncWorkroomGroup(ctx, protocol.SyncWorkroomGroupRequest{
		RoomID:     roomID,
		GroupID:    grpRes.Group.ID,
		NotifyLead: &notifyFalse,
	})
	if err != nil {
		t.Fatalf("SyncWorkroomGroup: %v", err)
	}
	grp3 := findRoomMember(t, syncRes.Workroom, "grp-3")
	if grp3.LastReadMsgID != maxBeforeSync || grp3.UnreadCount != 0 {
		t.Fatalf("synced member grp-3: want LastReadMsgID=%d UnreadCount=0, got %+v", maxBeforeSync, grp3)
	}

	// Verify ListWorkrooms also reports 0 unread for grp-3.
	rooms, _, err := env.store.ListWorkrooms("", false)
	if err != nil || len(rooms) != 1 {
		t.Fatalf("ListWorkrooms after sync: len=%d err=%v", len(rooms), err)
	}
	if listGrp3 := findRoomMember(t, rooms[0], "grp-3"); listGrp3.UnreadCount != 0 {
		t.Fatalf("ListWorkrooms grp-3 unread: want 0, got %d", listGrp3.UnreadCount)
	}

	// Send a fresh direct message to grp-3 -> must receive ONLY the fresh message.
	postRes, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"grp-3"},
		BodyMD:     "FRESH_MSG_FOR_GRP3",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage(grp-3): %v", err)
	}
	call := env.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(call.Prompt, "FRESH_MSG_FOR_GRP3") {
		t.Fatalf("expected grp-3 prompt to contain FRESH_MSG_FOR_GRP3:\n%s", call.Prompt)
	}
	for _, forbidden := range []string{"OLD_HISTORY_ALL_1", "OLD_HISTORY_ALL_2", "OLD_HISTORY_BEFORE_SYNC"} {
		if strings.Contains(call.Prompt, forbidden) {
			t.Fatalf("grp-3 prompt unexpectedly contained historical %q:\n%s", forbidden, call.Prompt)
		}
	}
	grp3Key := runtime.SessionKey{AgentType: call.AgentType, SessionID: call.SessionID}
	waitUntil(t, 2*time.Second, "grp-3 watermark advanced", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "grp-3")
		return gerr == nil && m.LastReadMsgID == postRes.Message.ID
	})
	_ = env.mgr.MarkCoworkerIdle(roomID, "grp-3")
	env.rt.EmitTurnFinished(grp3Key, nil)
}

func TestCreateWorkroomEmptyRoomReceivesFirstMessage(t *testing.T) {
	ctx := context.Background()
	env := newGroupTestEnv(t)
	env.createCoworker(t, "", "dev", "Dev", true)

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Fresh Empty Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "dev"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID
	dev := findRoomMember(t, roomRes.Workroom, "dev")
	if dev.LastReadMsgID != 0 || dev.UnreadCount != 0 {
		t.Fatalf("expected new empty room member LastReadMsgID=0 UnreadCount=0, got %+v", dev)
	}

	firstMsg, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "FIRST_MESSAGE_IN_EMPTY_ROOM",
	})
	if err != nil {
		t.Fatalf("PostWorkroomMessage(first): %v", err)
	}
	call := env.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(call.Prompt, "FIRST_MESSAGE_IN_EMPTY_ROOM") {
		t.Fatalf("expected dev to receive FIRST_MESSAGE_IN_EMPTY_ROOM, got:\n%s", call.Prompt)
	}
	devKey := runtime.SessionKey{AgentType: call.AgentType, SessionID: call.SessionID}
	waitUntil(t, 2*time.Second, "dev watermark advanced on first message", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "dev")
		return gerr == nil && m.LastReadMsgID == firstMsg.Message.ID
	})
	_ = env.mgr.MarkCoworkerIdle(roomID, "dev")
	env.rt.EmitTurnFinished(devKey, nil)
}
