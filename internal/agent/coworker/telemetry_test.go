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

	// Layer 2 isolation: high TurnCount & TotalBytes MUST NOT cause false warm/heavy
	// when real token telemetry reports low context occupancy (e.g. 1M window).
	freshDespiteHighTurnsAndBytes := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		TurnCount:           30,
		PromptBytes:         300 * 1024,
		AssistantBytes:      200 * 1024,
		LastInputTokens:     40000,
		ContextWindowTokens: 1000000,
	}, th)
	if freshDespiteHighTurnsAndBytes == nil || freshDespiteHighTurnsAndBytes.Level != ContextHealthFresh {
		t.Fatalf("expected fresh when tokenRatio=4%% despite 30 turns/500KB, got %+v", freshDespiteHighTurnsAndBytes)
	}

	// Layer 2 warm at 65% token ratio.
	warmByTokens := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		TurnCount:           2,
		LastInputTokens:     650000,
		ContextWindowTokens: 1000000,
	}, th)
	if warmByTokens == nil || warmByTokens.Level != ContextHealthWarm {
		t.Fatalf("expected warm at 65%% token ratio, got %+v", warmByTokens)
	}

	// Layer 1 fallback still applies when ContextWindowTokens > 0 but LastInputTokens == 0.
	fallbackWhenNoInputTokens := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		TurnCount:           25,
		LastInputTokens:     0,
		ContextWindowTokens: 1048576,
	}, th)
	if fallbackWhenNoInputTokens == nil || fallbackWhenNoInputTokens.Level != ContextHealthHeavy {
		t.Fatalf("expected Layer 1 fallback heavy when LastInputTokens==0, got %+v", fallbackWhenNoInputTokens)
	}

	// CompactionCount state machine with real token telemetry:
	// 1 compaction + token drop to 25% -> Warm (not Fresh, not Heavy).
	compact1Dropped := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		TurnCount:           30,
		CompactionCount:     1,
		LastInputTokens:     50000,
		ContextWindowTokens: 200000,
	}, th)
	if compact1Dropped == nil || compact1Dropped.Level != ContextHealthWarm {
		t.Fatalf("expected warm after 1 compaction with 25%% tokens, got %+v", compact1Dropped)
	}
	// 1 compaction + token ratio climbs back to 85% -> Heavy.
	compact1High := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		CompactionCount:     1,
		LastInputTokens:     170000,
		ContextWindowTokens: 200000,
	}, th)
	if compact1High == nil || compact1High.Level != ContextHealthHeavy {
		t.Fatalf("expected heavy after 1 compaction with 85%% tokens, got %+v", compact1High)
	}
	// 2 compactions + token drop to 25% -> monotonically Heavy (anti-oscillation).
	compact2Dropped := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		CompactionCount:     2,
		LastInputTokens:     50000,
		ContextWindowTokens: 200000,
	}, th)
	if compact2Dropped == nil || compact2Dropped.Level != ContextHealthHeavy {
		t.Fatalf("expected sticky heavy after 2 compactions even at 25%% tokens, got %+v", compact2Dropped)
	}
	// Custom HeavyCompactions threshold respected.
	customCompact := ComputeContextHealth(MemberSessionTelemetry{
		SessionID:           "s1",
		CompactionCount:     2,
		LastInputTokens:     50000,
		ContextWindowTokens: 200000,
	}, ContextHealthThresholds{WarmCompactions: 1, HeavyCompactions: 3})
	if customCompact == nil || customCompact.Level != ContextHealthWarm {
		t.Fatalf("expected warm with CompactionCount=2 under HeavyCompactions=3, got %+v", customCompact)
	}

	// FormatContextHealthReminder 3-branch label check (Fresh / Warm / Heavy) & handoff-only wording.
	if got := FormatContextHealthReminder(MemberSessionTelemetry{SessionID: "s1"}, &protocol.WorkroomMemberContextHealth{Level: ContextHealthFresh}); !strings.Contains(got, "[Context Health: Fresh ") {
		t.Fatalf("expected Fresh label in reminder, got %q", got)
	}
	if got := FormatContextHealthReminder(MemberSessionTelemetry{SessionID: "s1"}, &protocol.WorkroomMemberContextHealth{Level: ContextHealthWarm}); !strings.Contains(got, "[Context Health: Warm ") {
		t.Fatalf("expected Warm label in reminder, got %q", got)
	}
	heavyRem := FormatContextHealthReminder(MemberSessionTelemetry{SessionID: "s1"}, &protocol.WorkroomMemberContextHealth{Level: ContextHealthHeavy})
	if !strings.Contains(heavyRem, "[Context Health: Heavy ") ||
		!strings.Contains(heavyRem, "working-state handoff only; skip ROOM_MEMORY.md / personal memory unless room decisions or Owner preferences genuinely changed") ||
		strings.Contains(heavyRem, "Consider persisting durable lessons") {
		t.Fatalf("unexpected heavy reminder copy: %q", heavyRem)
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

func TestStoreRuntimeTelemetrySanitizationAndZeroPreserve(t *testing.T) {
	h := newTelemetryHarness(t, ContextHealthThresholds{}, time.Hour)
	h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
	room := h.createRoom(t, "Sanitize Room", "", []string{"alice"}, 20, 10, nil)
	if _, err := h.store.RecordMemberSession(room.ID, "alice", "agy", "sess-san-1", ""); err != nil {
		t.Fatalf("RecordMemberSession: %v", err)
	}

	// Initial valid telemetry persisted.
	if err := h.store.RecordSessionRuntimeTelemetry(room.ID, "alice", "sess-san-1", false, 45000, 1048576, 1700000000); err != nil {
		t.Fatalf("RecordSessionRuntimeTelemetry valid: %v", err)
	}

	// Out-of-range (>100_000_000), negative, and zero values MUST NOT overwrite existing DB columns.
	if err := h.store.RecordSessionRuntimeTelemetry(room.ID, "alice", "sess-san-1", false, -100, runtime.MaxContextTelemetryTokens+1, 1700000001); err != nil {
		t.Fatalf("RecordSessionRuntimeTelemetry out-of-range: %v", err)
	}
	// agy session/new-style used=0, size=200000 updates window without clearing LastInputTokens.
	if err := h.store.RecordSessionRuntimeTelemetry(room.ID, "alice", "sess-san-1", false, 0, 200000, 1700000002); err != nil {
		t.Fatalf("RecordSessionRuntimeTelemetry zero used: %v", err)
	}

	tel, ok, err := h.store.GetActiveMemberSessionTelemetry(room.ID, "alice", "sess-san-1")
	if err != nil || !ok {
		t.Fatalf("GetActiveMemberSessionTelemetry: ok=%v err=%v", ok, err)
	}
	if tel.LastInputTokens != 45000 || tel.ContextWindowTokens != 200000 {
		t.Fatalf("expected LastInputTokens=45000 preserved & ContextWindowTokens=200000 updated, got %+v", tel)
	}
}

func TestLatePostTurnTelemetryTriggersAutoRotateWithoutStarvationAndCancelsOnDowngrade(t *testing.T) {
	t.Run("late kimi-style usage_update schedules auto-rotate and repeated updates do not starve timer", func(t *testing.T) {
		h := newTelemetryHarness(t, ContextHealthThresholds{
			WarmTurns:       100,
			HeavyTurns:      200,
			WarmBytes:       10 * 1024 * 1024,
			HeavyBytes:      20 * 1024 * 1024,
			WarmTokenRatio:  0.65,
			HeavyTokenRatio: 0.80,
		}, 120*time.Millisecond)
		h.createCoworker(t, "alice", "kimi-code", PermissionWorkspaceWrite)
		resp, err := h.mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
			Title:            "Kimi Late Telemetry Room",
			AutoRotateOnIdle: true,
			Members:          []protocol.WorkroomMemberInviteSpec{{CoworkerID: "alice"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}

		// Turn finishes while still Fresh (no token telemetry yet -> no timer armed).
		key := bootstrapIdleMember(t, h, resp.Workroom.ID, "alice")
		countAfterBoot := h.rt.CallCount()

		// Late post-turn usage_update arrives pushing session to 85% (Heavy) while already idle.
		h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{
			InputTokens:   850000,
			ContextWindow: 1000000,
		})

		// Repeated usage_update ticks every 40ms (< 120ms delay) MUST NOT reset/starve the countdown.
		for i := 0; i < 2; i++ {
			time.Sleep(40 * time.Millisecond)
			h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{
				InputTokens:   860000 + i*1000,
				ContextWindow: 1000000,
			})
		}

		wrapCall := h.rt.WaitForCall(t, 2*time.Second)
		if wrapCall.Kind != "send" || wrapCall.SessionID != key.SessionID {
			t.Fatalf("expected late telemetry to trigger auto-rotate on %s, got %+v", key.SessionID, wrapCall)
		}
		if h.rt.CallCount() <= countAfterBoot {
			t.Fatalf("expected auto-rotate call after late heavy telemetry")
		}
	})

	t.Run("downgrading health from Heavy to Warm while idle cancels stale timer", func(t *testing.T) {
		h := newTelemetryHarness(t, ContextHealthThresholds{
			WarmTurns:       100,
			HeavyTurns:      200,
			WarmBytes:       10 * 1024 * 1024,
			HeavyBytes:      20 * 1024 * 1024,
			WarmTokenRatio:  0.65,
			HeavyTokenRatio: 0.80,
		}, 150*time.Millisecond)
		h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
		resp, err := h.mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
			Title:            "Downgrade Cancel Room",
			AutoRotateOnIdle: true,
			Members:          []protocol.WorkroomMemberInviteSpec{{CoworkerID: "alice"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}

		key := bootstrapIdleMember(t, h, resp.Workroom.ID, "alice")
		countBefore := h.rt.CallCount()

		// Arm timer via Heavy telemetry (85%).
		h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{
			InputTokens:   850000,
			ContextWindow: 1000000,
		})
		time.Sleep(30 * time.Millisecond)

		// 1st compaction drops tokens to 25% -> Warm -> MUST cancel pending timer!
		h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{
			Compacted:     true,
			InputTokens:   250000,
			ContextWindow: 1000000,
		})

		time.Sleep(220 * time.Millisecond)
		if h.rt.CallCount() != countBefore {
			t.Fatalf("expected stale auto-rotate timer cancelled after downgrade to Warm, calls %d -> %d", countBefore, h.rt.CallCount())
		}
		m, _ := h.store.GetWorkroomMember(resp.Workroom.ID, "alice")
		if m.ContextHealth == nil || m.ContextHealth.Level != ContextHealthWarm || m.ContextHealth.CompactionCount != 1 {
			t.Fatalf("expected Warm with CompactionCount=1, got %+v", m.ContextHealth)
		}
	})
}

func TestEarlyContextTelemetryBufferedReplayedBeforeEarlyFinishedAndCleared(t *testing.T) {
	h := newTelemetryHarness(t, ContextHealthThresholds{
		WarmTurns:        100,
		HeavyTurns:       200,
		WarmBytes:        10 * 1024 * 1024,
		HeavyBytes:       20 * 1024 * 1024,
		WarmCompactions:  1,
		HeavyCompactions: 2,
	}, 70*time.Millisecond)
	h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)

	// Unrelated sessions while pendingCreates == 0 MUST NOT populate earlyContextTelemetry.
	for i := 0; i < 80; i++ {
		h.rt.EmitContextTelemetry(runtime.SessionKey{AgentType: "agy", SessionID: "unrelated-" + string(rune('a'+(i%26)))}, runtime.ContextTelemetry{
			InputTokens:   1000,
			ContextWindow: 100000,
		})
	}
	h.mgr.mu.Lock()
	earlyLen := len(h.mgr.earlyContextTelemetry)
	h.mgr.mu.Unlock()
	if earlyLen != 0 {
		t.Fatalf("unrelated telemetry must not populate earlyContextTelemetry when pendingCreates==0, got %d", earlyLen)
	}

	resp, err := h.mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
		Title:            "Early Telemetry Room",
		AutoRotateOnIdle: true,
		Members:          []protocol.WorkroomMemberInviteSpec{{CoworkerID: "alice"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	// Simulate agy session/new (used=0, size=1048576), 2 early compactions, heavy usage_update,
	// AND synchronous TurnFinished ALL inside CreateSession before it returns.
	var createdKey runtime.SessionKey
	h.rt.mu.Lock()
	h.rt.onCreateSession = func(key runtime.SessionKey) {
		createdKey = key
		h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{InputTokens: 0, ContextWindow: 1048576})
		h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{Compacted: true})
		h.rt.EmitContextTelemetry(key, runtime.ContextTelemetry{Compacted: true, InputTokens: 850000, ContextWindow: 1000000})
		_ = h.mgr.MarkCoworkerIdle(resp.Workroom.ID, "alice")
		h.rt.EmitTurnFinished(key, nil)
	}
	h.rt.mu.Unlock()

	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     resp.Workroom.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		BodyMD:     "Instant turn 1",
	}); err != nil {
		t.Fatalf("PostMessage: %v", err)
	}

	// Wait for the turn-1 create call.
	c1 := h.rt.WaitForCall(t, 3*time.Second)
	if c1.Kind != "create" {
		t.Fatalf("expected create call, got %+v", c1)
	}

	// Wait for early telemetry replay + earlyFinished -> idle -> Heavy -> auto-rotate wrap-up call!
	wrapCall := h.rt.WaitForCall(t, 3*time.Second)
	if wrapCall.Kind != "send" || wrapCall.SessionID != createdKey.SessionID {
		t.Fatalf("expected early telemetry replay before earlyFinished to trigger auto-rotate on %s, got %+v", createdKey.SessionID, wrapCall)
	}

	m, err := h.store.GetWorkroomMember(resp.Workroom.ID, "alice")
	if err != nil {
		t.Fatalf("GetWorkroomMember: %v", err)
	}
	if m.ContextHealth == nil || m.ContextHealth.CompactionCount != 2 || m.ContextHealth.LastInputTokens != 850000 || m.ContextHealth.ContextWindowTokens != 1000000 || m.ContextHealth.Level != ContextHealthHeavy {
		t.Fatalf("expected replayed early telemetry persisted (2 compactions, 850000/1000000, heavy), got %+v", m.ContextHealth)
	}

	h.mgr.mu.Lock()
	remainingEarly := len(h.mgr.earlyContextTelemetry)
	h.mgr.mu.Unlock()
	if remainingEarly != 0 {
		t.Fatalf("expected earlyContextTelemetry cleared when pendingCreates==0, got %d", remainingEarly)
	}
}
