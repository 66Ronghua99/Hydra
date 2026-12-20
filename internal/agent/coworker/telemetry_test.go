package coworker

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newTelemetryHarness(t *testing.T, th ContextHealthThresholds, idleDelay time.Duration) *testHarness {
	t.Helper()
	tmp := t.TempDir()
	st, err := OpenStore(filepath.Join(tmp, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	roster := NewRoster(tmp, st, nil)
	rt := newMockRuntimeBridge()
	h := &testHarness{
		tmp:    tmp,
		store:  st,
		roster: roster,
		rt:     rt,
	}
	mgr, err := NewManager(ManagerConfig{
		MachineID:               "mac-tel",
		GlobalDir:               tmp,
		Store:                   st,
		Roster:                  roster,
		Runtime:                 rt,
		ContextHealthThresholds: th,
		AutoRotateIdleDelay:     idleDelay,
		OnEvent: func(eventType string, payload any) {
			h.mu.Lock()
			h.events = append(h.events, eventType)
			h.mu.Unlock()
		},
		OnNotifyOwner: func(roomID, title, body string) {
			h.mu.Lock()
			h.ownerNotf = append(h.ownerNotf, roomID+"|"+title+"|"+body)
			h.mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	h.mgr = mgr
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() {
		mgr.Shutdown()
		_ = st.Close()
	})
	return h
}

func TestComputeContextHealthThresholdsAndTokenOverride(t *testing.T) {
	if got := ComputeContextHealth(MemberSessionTelemetry{SessionID: ""}, ContextHealthThresholds{}); got != nil {
		t.Fatalf("expected nil health for empty session_id, got %+v", got)
	}

	th := ContextHealthThresholds{}
	fresh := ComputeContextHealth(MemberSessionTelemetry{SessionID: "s1", TurnCount: 3, PromptBytes: 4000, AssistantBytes: 2000}, th)
	if fresh == nil || fresh.Level != ContextHealthFresh || fresh.TotalBytes != 6000 {
		t.Fatalf("expected fresh, got %+v", fresh)
	}

	warmByTurns := ComputeContextHealth(MemberSessionTelemetry{SessionID: "s1", TurnCount: 12}, th)
	if warmByTurns == nil || warmByTurns.Level != ContextHealthWarm {
		t.Fatalf("expected warm at 12 turns, got %+v", warmByTurns)
	}

	heavyByBytes := ComputeContextHealth(MemberSessionTelemetry{SessionID: "s1", PromptBytes: 200 * 1024, AssistantBytes: 40 * 1024}, th)
	if heavyByBytes == nil || heavyByBytes.Level != ContextHealthHeavy {
		t.Fatalf("expected heavy at 240 KiB, got %+v", heavyByBytes)
	}

	warmByCompaction := ComputeContextHealth(MemberSessionTelemetry{SessionID: "s1", CompactionCount: 1}, th)
	if warmByCompaction == nil || warmByCompaction.Level != ContextHealthWarm {
		t.Fatalf("expected warm at 1 compaction, got %+v", warmByCompaction)
	}
	heavyByCompaction := ComputeContextHealth(MemberSessionTelemetry{SessionID: "s1", CompactionCount: 2}, th)
	if heavyByCompaction == nil || heavyByCompaction.Level != ContextHealthHeavy {
		t.Fatalf("expected heavy at 2 compactions, got %+v", heavyByCompaction)
	}

	// Token ratio overrides low turn count.
	heavyByTokens := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		TurnCount:           1,
		LastInputTokens:     160000,
		ContextWindowTokens: 200000,
	}, th)
	if heavyByTokens == nil || heavyByTokens.Level != ContextHealthHeavy {
		t.Fatalf("expected heavy at 80%% token ratio, got %+v", heavyByTokens)
	}
}

func TestLayer1AndLayer2TelemetryOneShotReminderAndRefreshReset(t *testing.T) {
	h := newTelemetryHarness(t, ContextHealthThresholds{
		WarmTurns:        2,
		HeavyTurns:       3,
		WarmBytes:        1024 * 1024,
		HeavyBytes:       2 * 1024 * 1024,
		WarmCompactions:  1,
		HeavyCompactions: 2,
	}, time.Hour)
	h.createCoworker(t, "alice", "codex", PermissionWorkspaceWrite)
	room := h.createRoom(t, "Telemetry Room", "", []string{"alice"}, 20, 10, nil)

	// Turn 1: fresh
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		BodyMD:     "Turn 1 payload",
	}); err != nil {
		t.Fatalf("PostMessage turn 1: %v", err)
	}
	call1 := h.rt.WaitForCall(t, 3*time.Second)
	key := runtime.SessionKey{AgentType: call1.AgentType, SessionID: call1.SessionID}
	h.rt.mu.Lock()
	h.rt.assistantText[key] = "assistant reply one"
	h.rt.mu.Unlock()
	if err := h.mgr.MarkCoworkerIdle(room.ID, "alice"); err != nil {
		t.Fatalf("MarkCoworkerIdle 1: %v", err)
	}
	h.rt.EmitTurnFinished(key, nil)
	waitUntil(t, 3*time.Second, "turn 1 idle", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		return m.Status == MemberStatusIdle
	})

	m1, err := h.store.GetWorkroomMember(room.ID, "alice")
	if err != nil {
		t.Fatalf("GetWorkroomMember 1: %v", err)
	}
	if m1.ContextHealth == nil || m1.ContextHealth.Level != ContextHealthFresh || m1.ContextHealth.TurnCount != 1 {
		t.Fatalf("expected fresh turn 1 health, got %+v", m1.ContextHealth)
	}
	if m1.ContextHealth.TotalBytes <= len("assistant reply one") {
		t.Fatalf("expected prompt + assistant bytes recorded, got %+v", m1.ContextHealth)
	}
	if strings.Contains(call1.Prompt, "[Context Health:") {
		t.Fatalf("did not expect heavy reminder on turn 1:\n%s", call1.Prompt)
	}

	// Turn 2 -> Warm, Turn 3 -> Heavy (triggers reminder on turn 4)
	for turn := 2; turn <= 3; turn++ {
		if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
			RoomID:     room.ID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Recipients: []string{"alice"},
			BodyMD:     "Turn payload",
		}); err != nil {
			t.Fatalf("PostMessage turn %d: %v", turn, err)
		}
		c := h.rt.WaitForCall(t, 3*time.Second)
		if strings.Contains(c.Prompt, "[Context Health:") {
			t.Fatalf("did not expect heavy reminder on turn %d:\n%s", turn, c.Prompt)
		}
		_ = h.mgr.MarkCoworkerIdle(room.ID, "alice")
		h.rt.EmitTurnFinished(key, nil)
		waitUntil(t, 3*time.Second, "turn idle", func() bool {
			m, _ := h.store.GetWorkroomMember(room.ID, "alice")
			return m.Status == MemberStatusIdle && m.ContextHealth != nil && m.ContextHealth.TurnCount == turn
		})
	}

	m3, _ := h.store.GetWorkroomMember(room.ID, "alice")
	if m3.ContextHealth == nil || m3.ContextHealth.Level != ContextHealthHeavy {
		t.Fatalf("expected heavy after turn 3, got %+v", m3.ContextHealth)
	}

	// Turn 4: session is Heavy -> one-shot soft reminder MUST be appended.
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		BodyMD:     "Turn 4 should see reminder",
	}); err != nil {
		t.Fatalf("PostMessage turn 4: %v", err)
	}
	call4 := h.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(call4.Prompt, "[Context Health: Heavy") {
		t.Fatalf("expected one-shot heavy reminder on turn 4, got:\n%s", call4.Prompt)
	}
	_ = h.mgr.MarkCoworkerIdle(room.ID, "alice")
	h.rt.EmitTurnFinished(key, nil)
	waitUntil(t, 3*time.Second, "turn 4 idle", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		return m.Status == MemberStatusIdle
	})

	// Turn 5: already reminded -> MUST NOT spam reminder again.
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		BodyMD:     "Turn 5 no spam",
	}); err != nil {
		t.Fatalf("PostMessage turn 5: %v", err)
	}
	call5 := h.rt.WaitForCall(t, 3*time.Second)
	if strings.Contains(call5.Prompt, "[Context Health:") {
		t.Fatalf("expected no duplicate heavy reminder on turn 5, got:\n%s", call5.Prompt)
	}
	_ = h.mgr.MarkCoworkerIdle(room.ID, "alice")
	h.rt.EmitTurnFinished(key, nil)
	waitUntil(t, 3*time.Second, "turn 5 idle", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		return m.Status == MemberStatusIdle
	})

	// Layer 2: Emit CLI compaction + token usage -> updates DB & re-arms reminder on next turn.
	time.Sleep(1100 * time.Millisecond) // ensure last_compacted_at unix seconds > heavy_reminded_at
	h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{
		Compacted:     true,
		InputTokens:   170000,
		ContextWindow: 200000,
	})
	mComp, _ := h.store.GetWorkroomMember(room.ID, "alice")
	if mComp.ContextHealth == nil || mComp.ContextHealth.CompactionCount != 1 || mComp.ContextHealth.LastInputTokens != 170000 || mComp.ContextHealth.ContextWindowTokens != 200000 {
		t.Fatalf("expected layer 2 telemetry persisted, got %+v", mComp.ContextHealth)
	}

	// Turn 6: re-armed after compaction -> reminder appears once more.
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		BodyMD:     "Turn 6 after compaction",
	}); err != nil {
		t.Fatalf("PostMessage turn 6: %v", err)
	}
	call6 := h.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(call6.Prompt, "1 CLI compaction(s), 85% context window") {
		t.Fatalf("expected re-armed reminder with compaction + token pct, got:\n%s", call6.Prompt)
	}
	_ = h.mgr.MarkCoworkerIdle(room.ID, "alice")
	h.rt.EmitTurnFinished(key, nil)
	waitUntil(t, 3*time.Second, "turn 6 idle", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		return m.Status == MemberStatusIdle
	})

	// Force refresh clears session_id -> ContextHealth becomes nil.
	if _, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "alice",
		Mode:       RefreshModeForce,
	}); err != nil {
		t.Fatalf("RefreshWorkroomMember force: %v", err)
	}
	mReset, _ := h.store.GetWorkroomMember(room.ID, "alice")
	if mReset.SessionID != "" || mReset.ContextHealth != nil {
		t.Fatalf("expected nil ContextHealth after reset, got session=%q health=%+v", mReset.SessionID, mReset.ContextHealth)
	}
}

func TestAutoRotateOnIdleFiresCancelsAndRespectsGuards(t *testing.T) {
	t.Run("fires graceful refresh after idle delay when enabled and heavy", func(t *testing.T) {
		h := newTelemetryHarness(t, ContextHealthThresholds{
			WarmTurns:  1,
			HeavyTurns: 1,
		}, 80*time.Millisecond)
		h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
		resp, err := h.mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
			Title:            "Auto Rotate Room",
			AutoRotateOnIdle: true,
			Members:          []protocol.WorkroomMemberInviteSpec{{CoworkerID: "alice"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}
		if !resp.Workroom.AutoRotateOnIdle {
			t.Fatalf("expected AutoRotateOnIdle=true persisted on create")
		}

		oldKey := bootstrapIdleMember(t, h, resp.Workroom.ID, "alice")

		// Idle delay (80ms) fires -> triggers graceful wrap-up on oldKey!
		wrapCall := h.rt.WaitForCall(t, 3*time.Second)
		if wrapCall.Kind != "send" || wrapCall.SessionID != oldKey.SessionID {
			t.Fatalf("expected auto-rotate wrap-up send on %s, got %+v", oldKey.SessionID, wrapCall)
		}
		if !strings.Contains(wrapCall.Prompt, "Automatic idle context rotation") {
			t.Fatalf("expected auto-rotate note in wrap-up prompt, got:\n%s", wrapCall.Prompt)
		}
		// Finish wrap-up cleanly.
		if err := h.mgr.RequestRefresh(context.Background(), resp.Workroom.ID, "alice", "Auto-rotated summary", ""); err != nil {
			t.Fatalf("RequestRefresh: %v", err)
		}
		h.rt.EmitTurnFinished(oldKey, nil)
		waitUntil(t, 3*time.Second, "auto-rotated to idle with empty session", func() bool {
			m, _ := h.store.GetWorkroomMember(resp.Workroom.ID, "alice")
			return m.Status == MemberStatusIdle && m.SessionID == "" && m.ContextHealth == nil
		})
	})

	t.Run("cancelled when new message arrives before idle delay expires", func(t *testing.T) {
		h := newTelemetryHarness(t, ContextHealthThresholds{
			WarmTurns:  1,
			HeavyTurns: 1,
		}, 180*time.Millisecond)
		h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
		resp, err := h.mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
			Title:            "Cancel Timer Room",
			AutoRotateOnIdle: true,
			Members:          []protocol.WorkroomMemberInviteSpec{{CoworkerID: "alice"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}

		oldKey := bootstrapIdleMember(t, h, resp.Workroom.ID, "alice")
		// Wait 40ms (< 180ms), then send a new message which MUST cancel the pending timer.
		time.Sleep(40 * time.Millisecond)
		if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
			RoomID:     resp.Workroom.ID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Recipients: []string{"alice"},
			BodyMD:     "New work cancels auto-rotate",
		}); err != nil {
			t.Fatalf("PostMessage: %v", err)
		}
		msgCall := h.rt.WaitForCall(t, 2*time.Second)
		if strings.Contains(msgCall.Prompt, "Automatic idle context rotation") {
			t.Fatalf("expected owner message delivery, not auto-rotate:\n%s", msgCall.Prompt)
		}
		// Disable auto_rotate_on_idle via UpdateWorkroom while running, then finish turn -> must NEVER fire.
		f := false
		upd, err := h.mgr.UpdateWorkroom(context.Background(), protocol.UpdateWorkroomRequest{
			RoomID:           resp.Workroom.ID,
			AutoRotateOnIdle: &f,
		})
		if err != nil || upd.Workroom.AutoRotateOnIdle {
			t.Fatalf("UpdateWorkroom disable auto_rotate_on_idle: upd=%+v err=%v", upd, err)
		}
		_ = h.mgr.MarkCoworkerIdle(resp.Workroom.ID, "alice")
		h.rt.EmitTurnFinished(oldKey, nil)
		waitUntil(t, 2*time.Second, "idle after second turn", func() bool {
			m, _ := h.store.GetWorkroomMember(resp.Workroom.ID, "alice")
			return m.Status == MemberStatusIdle
		})
		countBefore := h.rt.CallCount()
		time.Sleep(260 * time.Millisecond)
		if h.rt.CallCount() != countBefore {
			t.Fatalf("expected no auto-rotate after disabling flag, call count %d -> %d", countBefore, h.rt.CallCount())
		}
	})

	t.Run("never fires when disabled, paused, archived, or readonly", func(t *testing.T) {
		h := newTelemetryHarness(t, ContextHealthThresholds{
			WarmTurns:  1,
			HeavyTurns: 1,
		}, 60*time.Millisecond)
		h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
		resp, err := h.mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
			Title:   "Default Off Room",
			Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "alice"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}
		if resp.Workroom.AutoRotateOnIdle {
			t.Fatalf("expected AutoRotateOnIdle=false by default")
		}

		_ = bootstrapIdleMember(t, h, resp.Workroom.ID, "alice")
		count1 := h.rt.CallCount()
		time.Sleep(120 * time.Millisecond)
		if h.rt.CallCount() != count1 {
			t.Fatalf("auto-rotate fired even though AutoRotateOnIdle=false")
		}

		// Enable auto-rotate, pause room, and verify paused prevents rotation.
		tr := true
		if _, err := h.mgr.UpdateWorkroom(context.Background(), protocol.UpdateWorkroomRequest{
			RoomID:           resp.Workroom.ID,
			AutoRotateOnIdle: &tr,
		}); err != nil {
			t.Fatalf("enable auto_rotate: %v", err)
		}
		if _, err := h.mgr.PauseWorkroom(context.Background(), protocol.PauseWorkroomRequest{
			RoomID: resp.Workroom.ID,
		}); err != nil {
			t.Fatalf("PauseWorkroom: %v", err)
		}
		h.mgr.maybeScheduleIdleAutoRotate(resp.Workroom.ID, "alice")
		time.Sleep(120 * time.Millisecond)
		if h.rt.CallCount() != count1 {
			t.Fatalf("auto-rotate fired on paused room")
		}

		// Resume, switch to readonly, verify readonly prevents rotation.
		if _, err := h.mgr.ResumeWorkroom(context.Background(), protocol.ResumeWorkroomRequest{
			RoomID: resp.Workroom.ID,
		}); err != nil {
			t.Fatalf("ResumeWorkroom: %v", err)
		}
		h.mgr.OnModeChange("readonly")
		h.mgr.maybeScheduleIdleAutoRotate(resp.Workroom.ID, "alice")
		time.Sleep(120 * time.Millisecond)
		if h.rt.CallCount() != count1 {
			t.Fatalf("auto-rotate fired in readonly mode")
		}
	})
}
