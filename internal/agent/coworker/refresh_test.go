package coworker

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func bootstrapIdleMember(t *testing.T, h *testHarness, roomID, coworkerID string) runtime.SessionKey {
	t.Helper()
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     roomID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{coworkerID},
		BodyMD:     "Bootstrap " + coworkerID,
	}); err != nil {
		t.Fatalf("PostMessage(%s): %v", coworkerID, err)
	}
	call := h.rt.WaitForCall(t, 10*time.Second)
	key := runtime.SessionKey{AgentType: call.AgentType, SessionID: call.SessionID}
	if err := h.mgr.MarkCoworkerIdle(roomID, coworkerID); err != nil {
		t.Fatalf("MarkCoworkerIdle(%s): %v", coworkerID, err)
	}
	h.rt.EmitTurnFinished(key, nil)
	waitUntil(t, 10*time.Second, coworkerID+" idle after bootstrap", func() bool {
		m, _ := h.store.GetWorkroomMember(roomID, coworkerID)
		return m.Status == MemberStatusIdle && m.SessionID == call.SessionID
	})
	return key
}

func TestGracefulRefreshIdleWrapupMemoryAndNextSessionInjection(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
	h.createCoworker(t, "bob", "agy", PermissionWorkspaceWrite)
	room := h.createRoom(t, "Graceful Room", "", []string{"alice", "bob"}, 20, 10, nil)

	oldKey := bootstrapIdleMember(t, h, room.ID, "alice")

	// Trigger graceful refresh on idle alice.
	resp, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "alice",
		Mode:       RefreshModeGraceful,
		Note:       "Checkpoint before phase 2",
	})
	if err != nil {
		t.Fatalf("RefreshWorkroomMember: %v", err)
	}
	if resp.Mode != RefreshModeGraceful || resp.Status != RefreshStatusWrappingUp {
		t.Fatalf("expected graceful/wrapping_up, got mode=%q status=%q", resp.Mode, resp.Status)
	}

	// Idempotent duplicate trigger while wrapping up must NOT send a second wrap-up prompt.
	dupResp, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "alice",
		Mode:       RefreshModeGraceful,
	})
	if err != nil || dupResp.Status != RefreshStatusWrappingUp {
		t.Fatalf("duplicate graceful refresh expected idempotent wrapping_up, got resp=%+v err=%v", dupResp, err)
	}

	// Phase 1 wrap-up turn is sent to the EXISTING session.
	wrapCall := h.rt.WaitForCall(t, 3*time.Second)
	if wrapCall.Kind != "send" || wrapCall.SessionID != oldKey.SessionID {
		t.Fatalf("expected wrap-up send on old session %s, got %+v", oldKey.SessionID, wrapCall)
	}
	if !strings.Contains(wrapCall.Prompt, "[System Context Refresh — Graceful Wrap-up") || !strings.Contains(wrapCall.Prompt, "Checkpoint before phase 2") {
		t.Fatalf("unexpected wrap-up prompt:\n%s", wrapCall.Prompt)
	}

	// During wrap-up, alice persists durable memory AND calls `hydra coworker refresh --summary ...`.
	if _, err := h.mgr.CoworkerMemoryOp(room.ID, "alice", CoworkerMemoryInput{
		Action: "append",
		Entry:  "- LEARNED_DURING_WRAPUP: always verify per-member tokens.",
	}); err != nil {
		t.Fatalf("CoworkerMemoryOp during wrap-up: %v", err)
	}
	if err := h.mgr.RequestRefresh(context.Background(), room.ID, "alice", "Handoff: phase 1 API verified, ready for phase 2.", ""); err != nil {
		t.Fatalf("RequestRefresh during wrap-up: %v", err)
	}

	// Complete wrap-up turn -> Phase 2 closes old session, archives with real handoff summary, stays idle (lazy start).
	h.rt.EmitTurnFinished(oldKey, nil)
	waitUntil(t, 3*time.Second, "alice rotated and idle", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		return m.Status == MemberStatusIdle && m.SessionID == "" && len(m.Sessions) == 1 && m.Sessions[0].EndedAt > 0
	})

	rotatedMember, _ := h.store.GetWorkroomMember(room.ID, "alice")
	if rotatedMember.Sessions[0].HandoffSummary != "Handoff: phase 1 API verified, ready for phase 2." {
		t.Fatalf("unexpected archived handoff summary: %q", rotatedMember.Sessions[0].HandoffSummary)
	}
	// Verify autonomous_turns_since_owner was NOT charged by the system wrap-up turn.
	freshRoom, _ := h.store.GetWorkroom(room.ID)
	if freshRoom.AutonomousTurnsSinceOwner != 0 {
		t.Fatalf("graceful wrap-up must not charge autonomous_turns_since_owner, got %d", freshRoom.AutonomousTurnsSinceOwner)
	}

	// Next wakeup starts a brand-new session containing BOTH the newly learned MEMORY.md AND the real handoff summary!
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		BodyMD:     "Start phase 2 now",
	}); err != nil {
		t.Fatalf("PostMessage wakeup: %v", err)
	}
	nextCall := h.rt.WaitForCall(t, 3*time.Second)
	if nextCall.Kind != "create" || nextCall.SessionID == oldKey.SessionID {
		t.Fatalf("expected fresh create session after rotation, got %+v", nextCall)
	}
	if !strings.Contains(nextCall.Prompt, "LEARNED_DURING_WRAPUP: always verify per-member tokens.") {
		t.Fatalf("new session missing memory persisted during wrap-up:\n%s", nextCall.Prompt)
	}
	if !strings.Contains(nextCall.Prompt, "Handoff: phase 1 API verified, ready for phase 2.") {
		t.Fatalf("new session missing real handoff summary:\n%s", nextCall.Prompt)
	}
}

func TestGracefulRefreshRunningQueuedFallbackNoNudgeAndTimeout(t *testing.T) {
	t.Run("queued while running -> runs wrapup after turn -> extracts final assistant text without nudge", func(t *testing.T) {
		h := newTestHarness(t)
		h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
		h.createCoworker(t, "bob", "agy", PermissionWorkspaceWrite)
		room := h.createRoom(t, "Queued Room", "", []string{"alice", "bob"}, 20, 10, nil)

		oldKey := bootstrapIdleMember(t, h, room.ID, "alice")

		// Start a running business turn on alice.
		if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
			RoomID:     room.ID,
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Recipients: []string{"alice"},
			BodyMD:     "Work on task A",
		}); err != nil {
			t.Fatal(err)
		}
		_ = h.rt.WaitForCall(t, 3*time.Second)

		// Request graceful refresh while alice is running -> queued, does NOT interrupt running turn.
		resp, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
			RoomID:     room.ID,
			CoworkerID: "alice",
			Mode:       RefreshModeGraceful,
		})
		if err != nil || resp.Status != RefreshStatusQueued {
			t.Fatalf("expected queued while running, got resp=%+v err=%v", resp, err)
		}

		// Finish business turn -> dispatcher transitions straight into Phase 1 wrap-up turn.
		_ = h.mgr.MarkCoworkerIdle(room.ID, "alice")
		h.rt.EmitTurnFinished(oldKey, nil)

		wrapCall := h.rt.WaitForCall(t, 3*time.Second)
		if wrapCall.Kind != "send" || !strings.Contains(wrapCall.Prompt, "[System Context Refresh — Graceful Wrap-up") {
			t.Fatalf("expected queued wrap-up prompt right after turn finished, got %+v", wrapCall)
		}

		// Alice forgets to call `hydra coworker refresh`, only emits plain assistant markdown.
		h.rt.mu.Lock()
		h.rt.completedMarkdown[oldKey] = "Extracted wrap-up summary from final assistant reply."
		h.rt.mu.Unlock()
		h.rt.EmitTurnFinished(oldKey, nil)

		waitUntil(t, 3*time.Second, "alice rotated with extracted fallback summary", func() bool {
			m, _ := h.store.GetWorkroomMember(room.ID, "alice")
			return m.Status == MemberStatusIdle && m.SessionID == "" && len(m.Sessions) == 1
		})

		// Verify NO silent-turn nudge was ever sent (only 3 total calls: create, business send, wrapup send).
		if got := h.rt.CallCount(); got != 3 {
			t.Fatalf("expected exactly 3 runtime calls (zero silent-turn nudge during wrap-up), got %d", got)
		}
		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		if m.Sessions[0].HandoffSummary != "Extracted wrap-up summary from final assistant reply." {
			t.Fatalf("unexpected fallback summary: %q", m.Sessions[0].HandoffSummary)
		}
	})

	t.Run("wrapup timeout degrades cleanly without deadlocking member", func(t *testing.T) {
		h := newTestHarness(t)
		h.mgr.wrapupTimeout = 120 * time.Millisecond
		h.createCoworker(t, "alice", "agy", PermissionWorkspaceWrite)
		room := h.createRoom(t, "Timeout Room", "", []string{"alice"}, 20, 10, nil)

		oldKey := bootstrapIdleMember(t, h, room.ID, "alice")

		resp, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
			RoomID:     room.ID,
			CoworkerID: "alice",
			Mode:       RefreshModeGraceful,
		})
		if err != nil || resp.Status != RefreshStatusWrappingUp {
			t.Fatalf("expected wrapping_up, got resp=%+v err=%v", resp, err)
		}
		_ = h.rt.WaitForCall(t, 3*time.Second)

		// Do NOT emit TurnFinished -> wrapupTimeout fires and cleanly rotates session!
		waitUntil(t, 3*time.Second, "alice rotated cleanly after wrapup timeout", func() bool {
			m, _ := h.store.GetWorkroomMember(room.ID, "alice")
			return m.Status == MemberStatusIdle && m.SessionID == "" && len(m.Sessions) == 1
		})

		m, _ := h.store.GetWorkroomMember(room.ID, "alice")
		if !strings.Contains(m.Sessions[0].HandoffSummary, "timed out") {
			t.Fatalf("expected timeout fallback summary, got %q", m.Sessions[0].HandoffSummary)
		}
		// Late TurnFinished from the cancelled wrap-up must be ignored cleanly.
		h.rt.EmitTurnFinished(oldKey, nil)
		time.Sleep(40 * time.Millisecond)
		m2, _ := h.store.GetWorkroomMember(room.ID, "alice")
		if m2.Status != MemberStatusIdle {
			t.Fatalf("late cancelled turn finish must keep member idle, got %s", m2.Status)
		}
	})
}

func TestRefreshWorkroomAllMixedStatesAndForceReset(t *testing.T) {
	h := newTestHarness(t)
	for _, id := range []string{"idle-dev", "busy-dev", "err-dev", "unstarted-dev"} {
		h.createCoworker(t, id, "agy", PermissionWorkspaceWrite)
	}
	room := h.createRoom(t, "Refresh All Room", "", []string{"idle-dev", "busy-dev", "err-dev", "unstarted-dev"}, 20, 10, nil)

	idleKey := bootstrapIdleMember(t, h, room.ID, "idle-dev")
	busyKey := bootstrapIdleMember(t, h, room.ID, "busy-dev")
	errKey := bootstrapIdleMember(t, h, room.ID, "err-dev")

	// Make busy-dev running.
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"busy-dev"},
		BodyMD:     "Stay busy",
	}); err != nil {
		t.Fatal(err)
	}
	_ = h.rt.WaitForCall(t, 3*time.Second)

	// Mark err-dev in error state.
	errStatus := MemberStatusError
	errMsg := "broken cli process"
	if _, err := h.store.UpdateWorkroomMember(room.ID, "err-dev", MemberPatch{
		Status:    &errStatus,
		LastError: &errMsg,
	}); err != nil {
		t.Fatal(err)
	}

	// RefreshAll in graceful mode categorizes all 4 states accurately.
	allResp, err := h.mgr.RefreshWorkroomAll(context.Background(), protocol.RefreshWorkroomAllRequest{
		RoomID: room.ID,
		Mode:   RefreshModeGraceful,
		Note:   "Sprint end rotation",
	})
	if err != nil {
		t.Fatalf("RefreshWorkroomAll: %v", err)
	}
	if len(allResp.WrappingUp) != 1 || allResp.WrappingUp[0] != "idle-dev" {
		t.Fatalf("expected WrappingUp=[idle-dev], got %+v", allResp.WrappingUp)
	}
	if len(allResp.Queued) != 1 || allResp.Queued[0] != "busy-dev" {
		t.Fatalf("expected Queued=[busy-dev], got %+v", allResp.Queued)
	}
	if len(allResp.Reset) != 1 || allResp.Reset[0] != "err-dev" {
		t.Fatalf("expected Reset=[err-dev], got %+v", allResp.Reset)
	}
	if len(allResp.Skipped) != 1 || allResp.Skipped[0] != "unstarted-dev" {
		t.Fatalf("expected Skipped=[unstarted-dev], got %+v", allResp.Skipped)
	}

	// Repeating RefreshAll while idle-dev is wrapping up and busy-dev is queued is strictly idempotent.
	dupAll, err := h.mgr.RefreshWorkroomAll(context.Background(), protocol.RefreshWorkroomAllRequest{
		RoomID: room.ID,
		Mode:   RefreshModeGraceful,
	})
	if err != nil {
		t.Fatalf("duplicate RefreshWorkroomAll: %v", err)
	}
	if len(dupAll.WrappingUp) != 1 || dupAll.WrappingUp[0] != "idle-dev" || len(dupAll.Queued) != 1 || dupAll.Queued[0] != "busy-dev" {
		t.Fatalf("expected idempotent RefreshAll statuses, got %+v", dupAll)
	}

	// err-dev was immediately reset to idle with cleared error and archived session.
	errMember, _ := h.store.GetWorkroomMember(room.ID, "err-dev")
	if errMember.Status != MemberStatusIdle || errMember.LastError != "" || errMember.SessionID != "" || len(errMember.Sessions) != 1 {
		t.Fatalf("expected err-dev cleanly reset, got %+v", errMember)
	}
	_ = errKey

	// Force Reset on running busy-dev immediately cancels & archives without waiting for wrap-up.
	forceResp, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "busy-dev",
		Mode:       RefreshModeForce,
		Note:       "Force unstick",
	})
	if err != nil || forceResp.Mode != RefreshModeForce || forceResp.Status != RefreshStatusReset {
		t.Fatalf("Force Reset failed: resp=%+v err=%v", forceResp, err)
	}
	if forceResp.Member.Status != MemberStatusIdle || forceResp.Member.SessionID != "" {
		t.Fatalf("expected busy-dev immediately idle with empty SessionID after force reset, got %+v", forceResp.Member)
	}

	// Cleanly finish idle-dev wrap-up so harness shuts down fast.
	_ = h.rt.WaitForCall(t, 3*time.Second)
	h.rt.EmitTurnFinished(idleKey, nil)
	h.rt.EmitTurnFinished(busyKey, nil)
	waitUntil(t, 3*time.Second, "idle-dev rotated", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "idle-dev")
		return m.Status == MemberStatusIdle && m.SessionID == ""
	})
}

func TestWrapupTimeoutAndTurnFinishedConcurrentPhotoFinishSingleMarker(t *testing.T) {
	h := newTestHarness(t)
	h.mgr.wrapupTimeout = 40 * time.Millisecond
	h.createCoworker(t, "dev", "agy", PermissionWorkspaceWrite)
	room := h.createRoom(t, "Photo Finish Room", "", []string{"dev"}, 20, 10, nil)

	// Wake dev so it has a live idle session.
	sessKey := bootstrapIdleMember(t, h, room.ID, "dev")

	// Trigger graceful wrap-up with a 40ms timeout and concurrently fire EmitTurnFinished
	// right around the timeout boundary to stress single-winner mutual exclusion under -race.
	if _, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "dev",
		Mode:       RefreshModeGraceful,
	}); err != nil {
		t.Fatalf("RefreshWorkroomMember: %v", err)
	}
	_ = h.rt.WaitForCall(t, 3*time.Second)

	time.Sleep(35 * time.Millisecond)
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.rt.EmitTurnFinished(sessKey, nil)
	}()
	<-done

	waitUntil(t, 3*time.Second, "dev rotated after photo-finish", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "dev")
		return m.Status == MemberStatusIdle && m.SessionID == ""
	})

	// Allow any losing goroutine to finish cleanly, then assert strict invariants.
	time.Sleep(50 * time.Millisecond)
	msgs, _, err := h.store.ListMessages(room.ID, 0, 0, 50)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	refreshMarkers := 0
	for _, msg := range msgs {
		if msg.Kind == MessageKindContextRefresh {
			refreshMarkers++
		}
	}
	if refreshMarkers != 1 {
		t.Fatalf("expected strictly 1 context_refresh marker on concurrent photo-finish, got %d", refreshMarkers)
	}

	h.mgr.mu.Lock()
	st := h.mgr.members[memberKey{roomID: room.ID, coworkerID: "dev"}]
	delivering := st != nil && st.delivering
	phase := refreshPhaseNone
	if st != nil {
		phase = st.refreshPhase
	}
	h.mgr.mu.Unlock()
	if delivering || phase != refreshPhaseNone {
		t.Fatalf("expected clean state after rotation (delivering=%v, phase=%v)", delivering, phase)
	}
}

func TestGracefulRefreshPassesRoomMemoryBytesForLeadVsNonLeadBranching(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "lead", "agy", PermissionWorkspaceWrite)
	h.createCoworker(t, "worker", "agy", PermissionWorkspaceWrite)
	room := h.createRoom(t, "RoomMem Compact Room", "lead", []string{"lead", "worker"}, 20, 10, nil)

	// Start both members before finishing either turn so maybeTriggerIdleWatchdog cannot
	// race with lead's bootstrap idle transition while worker is still unstarted/idle.
	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"lead"},
		BodyMD:     "Bootstrap lead",
	}); err != nil {
		t.Fatalf("PostMessage(lead): %v", err)
	}
	leadBoot := h.rt.WaitForCall(t, 10*time.Second)
	leadKey := runtime.SessionKey{AgentType: leadBoot.AgentType, SessionID: leadBoot.SessionID}

	if _, _, err := h.mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"worker"},
		BodyMD:     "Bootstrap worker",
	}); err != nil {
		t.Fatalf("PostMessage(worker): %v", err)
	}
	workerBoot := h.rt.WaitForCall(t, 10*time.Second)
	workerKey := runtime.SessionKey{AgentType: workerBoot.AgentType, SessionID: workerBoot.SessionID}

	// Finish lead while worker is still running -> watchdog must not fire yet.
	if err := h.mgr.MarkCoworkerIdle(room.ID, "lead"); err != nil {
		t.Fatalf("MarkCoworkerIdle(lead): %v", err)
	}
	h.rt.EmitTurnFinished(leadKey, nil)
	waitUntil(t, 10*time.Second, "lead idle after bootstrap", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "lead")
		return m.Status == MemberStatusIdle && m.SessionID == leadKey.SessionID
	})

	// Finish worker -> both members are now idle, deterministically firing the one-shot watchdog on lead.
	if err := h.mgr.MarkCoworkerIdle(room.ID, "worker"); err != nil {
		t.Fatalf("MarkCoworkerIdle(worker): %v", err)
	}
	h.rt.EmitTurnFinished(workerKey, nil)
	waitUntil(t, 10*time.Second, "worker idle after bootstrap", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "worker")
		return m.Status == MemberStatusIdle && m.SessionID == workerKey.SessionID
	})

	// Drain the one-shot idle-room watchdog turn sent to Lead after all members settle idle.
	wdCall := h.rt.WaitForCall(t, 10*time.Second)
	if !strings.Contains(wdCall.Prompt, "[Idle Room Watchdog") {
		t.Fatalf("expected idle-room watchdog turn on lead, got:\n%s", wdCall.Prompt)
	}
	_ = h.mgr.MarkCoworkerIdle(room.ID, "lead")
	h.rt.EmitTurnFinished(leadKey, nil)
	waitUntil(t, 10*time.Second, "lead idle after watchdog", func() bool {
		m, _ := h.store.GetWorkroomMember(room.ID, "lead")
		return m.Status == MemberStatusIdle
	})

	// Fill ROOM_MEMORY.md above 75% soft compact threshold.
	overBudget := "# Shared Consensus\n" + strings.Repeat("- baseline entry padding 0123456789\n", 150)
	if len(overBudget) <= SoftRoomMemoryCompactThresholdBytes {
		t.Fatalf("test setup error: expected room memory > %d bytes, got %d", SoftRoomMemoryCompactThresholdBytes, len(overBudget))
	}
	if _, err := h.mgr.UpdateWorkroomMemory(context.Background(), protocol.UpdateWorkroomMemoryRequest{
		RoomID:    room.ID,
		ContentMD: overBudget,
	}); err != nil {
		t.Fatalf("UpdateWorkroomMemory: %v", err)
	}

	// Trigger graceful refresh on Lead -> receives ROOM_MEMORY.md compaction prompt.
	if _, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "lead",
		Mode:       RefreshModeGraceful,
	}); err != nil {
		t.Fatalf("RefreshWorkroomMember lead: %v", err)
	}
	leadCall := h.rt.WaitForCall(t, 10*time.Second)
	if leadCall.SessionID != leadKey.SessionID || !strings.Contains(leadCall.Prompt, "Compact Shared Workroom Memory (`ROOM_MEMORY.md`") || !strings.Contains(leadCall.Prompt, "room-memory edit") {
		t.Fatalf("expected Lead wrap-up prompt to include ROOM_MEMORY.md compaction, got:\n%s", leadCall.Prompt)
	}

	// Trigger graceful refresh on non-lead worker -> skips ROOM_MEMORY.md compaction to avoid CAS conflicts.
	if _, err := h.mgr.RefreshWorkroomMember(context.Background(), protocol.RefreshWorkroomMemberRequest{
		RoomID:     room.ID,
		CoworkerID: "worker",
		Mode:       RefreshModeGraceful,
	}); err != nil {
		t.Fatalf("RefreshWorkroomMember worker: %v", err)
	}
	workerCall := h.rt.WaitForCall(t, 10*time.Second)
	if workerCall.SessionID != workerKey.SessionID || !strings.Contains(workerCall.Prompt, "**Skip** updating `ROOM_MEMORY.md`") || strings.Contains(workerCall.Prompt, "room-memory edit") || strings.Contains(workerCall.Prompt, "room-memory replace") {
		t.Fatalf("expected non-lead worker wrap-up prompt to skip ROOM_MEMORY.md compaction, got:\n%s", workerCall.Prompt)
	}
}

func TestRefreshWorkroomAllEmitsWorkroomUpdatedBeforeWrapupRotation(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "gr-dev", "agy", PermissionWorkspaceWrite)
	room := h.createRoom(t, "Event Ordering Room", "", []string{"gr-dev"}, 20, 10, nil)

	// Register onEvent BEFORE spawning any member goroutine to avoid racing with
	// async emitMemberStatus calls during bootstrap.
	var (
		recordEvents   atomic.Bool
		bootIdleOnce   sync.Once
		bootIdleSignal = make(chan struct{})
		evMu           sync.Mutex
		events         []string
	)
	h.mgr.onEvent = func(action string, payload any) {
		if !recordEvents.Load() {
			if action == protocol.EventWorkroomMemberStatus {
				if ev, ok := payload.(protocol.WorkroomMemberStatusEvent); ok &&
					ev.Member.CoworkerID == "gr-dev" &&
					ev.Member.Status == MemberStatusIdle {
					bootIdleOnce.Do(func() { close(bootIdleSignal) })
				}
			}
			return
		}
		evMu.Lock()
		defer evMu.Unlock()
		switch action {
		case protocol.EventWorkroomUpdated:
			if ev, ok := payload.(protocol.WorkroomUpdatedEvent); ok {
				for _, m := range ev.Workroom.Members {
					if m.CoworkerID == "gr-dev" {
						events = append(events, "workroom.updated:"+m.Status)
					}
				}
			}
		case protocol.EventWorkroomMemberStatus:
			if ev, ok := payload.(protocol.WorkroomMemberStatusEvent); ok && ev.Member.CoworkerID == "gr-dev" {
				events = append(events, "member_status:"+ev.Member.Status)
			}
		}
	}

	oldKey := bootstrapIdleMember(t, h, room.ID, "gr-dev")
	select {
	case <-bootIdleSignal:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for bootstrap idle status event")
	}
	recordEvents.Store(true)

	allResp, err := h.mgr.RefreshWorkroomAll(context.Background(), protocol.RefreshWorkroomAllRequest{
		RoomID: room.ID,
		Mode:   RefreshModeGraceful,
	})
	if err != nil {
		t.Fatalf("RefreshWorkroomAll: %v", err)
	}
	if len(allResp.WrappingUp) != 1 || allResp.WrappingUp[0] != "gr-dev" {
		t.Fatalf("expected WrappingUp=[gr-dev], got %+v", allResp.WrappingUp)
	}

	// Wait for wrap-up prompt to dispatch, then simulate instant completion.
	call := h.rt.WaitForCall(t, 10*time.Second)
	if call.SessionID != oldKey.SessionID {
		t.Fatalf("expected wrap-up on %s, got %s", oldKey.SessionID, call.SessionID)
	}
	if err := h.mgr.RequestRefresh(context.Background(), room.ID, "gr-dev", "Graceful handoff from @gr-dev", ""); err != nil {
		t.Fatalf("RequestRefresh: %v", err)
	}
	h.rt.EmitTurnFinished(oldKey, nil)

	waitUntil(t, 10*time.Second, "gr-dev rotated to idle", func() bool {
		m, err := h.store.GetWorkroomMember(room.ID, "gr-dev")
		return err == nil && m.Status == MemberStatusIdle && m.SessionID == ""
	})

	evMu.Lock()
	got := append([]string(nil), events...)
	evMu.Unlock()

	updatedIdx := -1
	idleIdx := -1
	for i, ev := range got {
		if ev == "workroom.updated:running" && updatedIdx == -1 {
			updatedIdx = i
		}
		if ev == "member_status:idle" {
			idleIdx = i
		}
	}
	if updatedIdx == -1 || idleIdx == -1 || updatedIdx > idleIdx {
		t.Fatalf("expected workroom.updated:running before member_status:idle, got event sequence: %v", got)
	}
}
