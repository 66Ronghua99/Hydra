package coworker

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	_ "time/tzdata"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestStoreWorkroomMessagesMetaMigration(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_coworkers.db")
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	// Simulate pre-schedule schema without meta_json column or workroom_schedules table.
	_, err = rawDB.Exec(`
		CREATE TABLE workrooms (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			goal TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'active',
			pause_reason TEXT NOT NULL DEFAULT '',
			lead_coworker_id TEXT NOT NULL DEFAULT '',
			workspaces_json TEXT NOT NULL DEFAULT '[]',
			max_autonomous_turns INTEGER NOT NULL DEFAULT 40,
			soft_escalate_turns INTEGER NOT NULL DEFAULT 10,
			autonomous_turns_since_owner INTEGER NOT NULL DEFAULT 0,
			needs_owner_attention INTEGER NOT NULL DEFAULT 0,
			completion_summary TEXT NOT NULL DEFAULT '',
			room_token TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			archived_at INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE workroom_messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
			sender_type TEXT NOT NULL,
			sender_id TEXT NOT NULL,
			recipients_json TEXT NOT NULL DEFAULT '[]',
			kind TEXT NOT NULL DEFAULT 'message',
			ref_msg_id INTEGER NOT NULL DEFAULT 0,
			body_md TEXT NOT NULL,
			attachments_json TEXT NOT NULL DEFAULT '[]',
			created_at INTEGER NOT NULL
		);
	`)
	if err != nil {
		t.Fatalf("seed legacy schema: %v", err)
	}
	_ = rawDB.Close()

	st, err := OpenStore(dbPath)
	if err != nil {
		t.Fatalf("OpenStore migration failed: %v", err)
	}
	defer st.Close()

	room, err := st.CreateWorkroom(CreateWorkroomInput{Title: "Migrated Room"})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	msg, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeSchedule,
		SenderID:   "sch-112233445566",
		Recipients: []string{"@all"},
		Kind:       MessageKindMessage,
		BodyMD:     "Daily sync",
		Meta: &protocol.WorkroomMessageMeta{
			ScheduleID:    "sch-112233445566",
			ScheduleName:  "Daily Standup",
			CronExpr:      "0 9 * * 1-5",
			Timezone:      "Asia/Shanghai",
			ManualTrigger: true,
		},
	})
	if err != nil {
		t.Fatalf("AppendMessage with Meta: %v", err)
	}
	msgs, _, err := st.ListMessages(room.ID, 0, 0, 10)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("ListMessages: err=%v len=%d", err, len(msgs))
	}
	if msgs[0].ID != msg.ID || msgs[0].Meta == nil || msgs[0].Meta.ScheduleName != "Daily Standup" || !msgs[0].Meta.ManualTrigger {
		t.Fatalf("unexpected migrated message meta: %+v", msgs[0].Meta)
	}
}

func TestWorkroomScheduleCRUDAndValidation(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "xqc", "codex", PermissionDefault)
	h.createCoworker(t, "swarm", "codex", PermissionDefault)
	room := h.createRoom(t, "Schedule Room", "xqc", []string{"xqc", "swarm"}, 40, 10, nil)
	roomNoLead := h.createRoom(t, "No Lead Room", "", []string{"swarm"}, 40, 10, nil)

	fixedNow := time.Date(2026, time.June, 15, 0, 30, 0, 0, time.UTC) // 08:30 Asia/Shanghai
	h.mgr.nowFn = func() time.Time { return fixedNow }

	ctx := context.Background()

	// Validation failures.
	badReqs := []struct {
		name string
		req  protocol.CreateWorkroomScheduleRequest
	}{
		{
			"empty_name",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "   ", CronExpr: "0 9 * * *", Recipients: []string{"all"}, PromptMD: "hi"},
		},
		{
			"name_too_long",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: strings.Repeat("a", MaxScheduleNameRunes+1), CronExpr: "0 9 * * *", Recipients: []string{"all"}, PromptMD: "hi"},
		},
		{
			"empty_prompt",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "Ok", CronExpr: "0 9 * * *", Recipients: []string{"all"}, PromptMD: "  "},
		},
		{
			"prompt_too_large",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "Ok", CronExpr: "0 9 * * *", Recipients: []string{"all"}, PromptMD: strings.Repeat("x", MaxSchedulePromptBytes+1)},
		},
		{
			"cron_too_frequent_1m",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "Spam", CronExpr: "* * * * *", Recipients: []string{"all"}, PromptMD: "hi"},
		},
		{
			"cron_too_frequent_wrap",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "WrapSpam", CronExpr: "59,0 * * * *", Recipients: []string{"all"}, PromptMD: "hi"},
		},
		{
			"cron_impossible_date",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "Feb31", CronExpr: "0 0 31 2 *", Recipients: []string{"all"}, PromptMD: "hi"},
		},
		{
			"invalid_timezone",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "BadTZ", CronExpr: "0 9 * * *", Timezone: "Mars/Base", Recipients: []string{"all"}, PromptMD: "hi"},
		},
		{
			"owner_recipient_forbidden",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "NoOwner", CronExpr: "0 9 * * *", Recipients: []string{"@owner"}, PromptMD: "hi"},
		},
		{
			"unknown_member",
			protocol.CreateWorkroomScheduleRequest{RoomID: room.ID, Name: "Ghost", CronExpr: "0 9 * * *", Recipients: []string{"@ghost"}, PromptMD: "hi"},
		},
		{
			"lead_without_room_lead",
			protocol.CreateWorkroomScheduleRequest{RoomID: roomNoLead.ID, Name: "NeedLead", CronExpr: "0 9 * * *", Recipients: []string{"@lead"}, PromptMD: "hi"},
		},
	}
	for _, tc := range badReqs {
		if _, err := h.mgr.CreateWorkroomSchedule(ctx, tc.req); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("%s: expected ErrInvalidInput, got %v", tc.name, err)
		}
	}

	// Valid create normalizes recipients (@lead -> lead, dedup, lowercase) and computes NextRunAt.
	created, err := h.mgr.CreateWorkroomSchedule(ctx, protocol.CreateWorkroomScheduleRequest{
		RoomID:     room.ID,
		Name:       "Daily Standup",
		CronExpr:   "0 9 * * 1-5",
		Timezone:   "Asia/Shanghai",
		Recipients: []string{"@LEAD", "lead", "@swarm"},
		PromptMD:   "Post standup check.",
	})
	if err != nil {
		t.Fatalf("CreateWorkroomSchedule: %v", err)
	}
	if !strings.HasPrefix(created.Schedule.ID, "sch-") {
		t.Fatalf("unexpected schedule id: %q", created.Schedule.ID)
	}
	if len(created.Schedule.Recipients) != 2 || created.Schedule.Recipients[0] != "lead" || created.Schedule.Recipients[1] != "swarm" {
		t.Fatalf("unexpected normalized recipients: %+v", created.Schedule.Recipients)
	}
	if !created.Schedule.Enabled || !created.Schedule.SkipIfBusy {
		t.Fatalf("expected enabled=true and skip_if_busy=true by default: %+v", created.Schedule)
	}
	wantNext := time.Date(2026, time.June, 15, 1, 0, 0, 0, time.UTC).Unix() // 09:00 Asia/Shanghai
	if created.Schedule.NextRunAt != wantNext {
		t.Fatalf("NextRunAt = %d, want %d", created.Schedule.NextRunAt, wantNext)
	}

	// ActiveScheduleCount is hydrated on GetWorkroom and ListWorkrooms.
	freshRoom, err := h.store.GetWorkroom(room.ID)
	if err != nil || freshRoom.ActiveScheduleCount != 1 {
		t.Fatalf("expected ActiveScheduleCount=1, got %d (err=%v)", freshRoom.ActiveScheduleCount, err)
	}

	// Disable schedule -> NextRunAt becomes 0 and ActiveScheduleCount drops to 0.
	disabled := false
	updated, err := h.mgr.UpdateWorkroomSchedule(ctx, protocol.UpdateWorkroomScheduleRequest{
		RoomID:     room.ID,
		ScheduleID: created.Schedule.ID,
		Enabled:    &disabled,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroomSchedule: %v", err)
	}
	if updated.Schedule.Enabled || updated.Schedule.NextRunAt != 0 {
		t.Fatalf("expected disabled schedule with NextRunAt=0, got %+v", updated.Schedule)
	}
	freshRoom, _ = h.store.GetWorkroom(room.ID)
	if freshRoom.ActiveScheduleCount != 0 {
		t.Fatalf("expected ActiveScheduleCount=0 after disable, got %d", freshRoom.ActiveScheduleCount)
	}

	// Cap enforcement: max 20 schedules per room.
	for i := 1; i < MaxSchedulesPerWorkroom; i++ {
		if _, err := h.mgr.CreateWorkroomSchedule(ctx, protocol.CreateWorkroomScheduleRequest{
			RoomID:     room.ID,
			Name:       fmt.Sprintf("Job %d", i),
			CronExpr:   "*/5 * * * *",
			Timezone:   "UTC",
			Recipients: []string{"@all"},
			PromptMD:   "Ping",
		}); err != nil {
			t.Fatalf("create schedule #%d failed: %v", i+1, err)
		}
	}
	if _, err := h.mgr.CreateWorkroomSchedule(ctx, protocol.CreateWorkroomScheduleRequest{
		RoomID:     room.ID,
		Name:       "Job 21",
		CronExpr:   "*/5 * * * *",
		Timezone:   "UTC",
		Recipients: []string{"@all"},
		PromptMD:   "Overflow",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on 21st schedule, got %v", err)
	}

	// Archived room rejects create, update, trigger, but allows list and delete.
	archived := WorkroomStatusArchived
	if _, err := h.store.UpdateWorkroom(room.ID, WorkroomPatch{Status: &archived}); err != nil {
		t.Fatalf("archive room: %v", err)
	}
	if _, err := h.mgr.CreateWorkroomSchedule(ctx, protocol.CreateWorkroomScheduleRequest{
		RoomID: room.ID, Name: "Blocked", CronExpr: "0 9 * * *", Recipients: []string{"all"}, PromptMD: "x",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict creating in archived room, got %v", err)
	}
	newName := "BlockedUpdate"
	if _, err := h.mgr.UpdateWorkroomSchedule(ctx, protocol.UpdateWorkroomScheduleRequest{
		RoomID: room.ID, ScheduleID: created.Schedule.ID, Name: &newName,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict updating in archived room, got %v", err)
	}
	if _, err := h.mgr.TriggerWorkroomSchedule(ctx, protocol.TriggerWorkroomScheduleRequest{
		RoomID: room.ID, ScheduleID: created.Schedule.ID,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict triggering in archived room, got %v", err)
	}
	listed, err := h.mgr.ListWorkroomSchedules(ctx, protocol.ListWorkroomSchedulesRequest{RoomID: room.ID})
	if err != nil || len(listed.Schedules) != MaxSchedulesPerWorkroom {
		t.Fatalf("expected list to succeed on archived room with 20 schedules, got len=%d err=%v", len(listed.Schedules), err)
	}
	if _, err := h.mgr.DeleteWorkroomSchedule(ctx, protocol.DeleteWorkroomScheduleRequest{
		RoomID: room.ID, ScheduleID: created.Schedule.ID,
	}); err != nil {
		t.Fatalf("expected delete to succeed on archived room, got %v", err)
	}
}

func TestWorkroomSchedulerExecutionDedupAndGuards(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "xqc", "codex", PermissionDefault)
	h.createCoworker(t, "swarm", "codex", PermissionDefault)
	room := h.createRoom(t, "Sched Exec Room", "xqc", []string{"xqc", "swarm"}, 40, 10, nil)

	// Set autonomous turns high to verify schedule fire resets it to 0.
	highTurns := 35
	if _, err := h.store.UpdateWorkroom(room.ID, WorkroomPatch{AutonomousTurnsSinceOwner: &highTurns}); err != nil {
		t.Fatalf("seed autonomous turns: %v", err)
	}

	ctx := context.Background()
	fireTime := time.Date(2026, time.June, 15, 1, 0, 15, 0, time.UTC) // 09:00:15 Asia/Shanghai (Monday)
	h.mgr.nowFn = func() time.Time { return fireTime }

	created, err := h.mgr.CreateWorkroomSchedule(ctx, protocol.CreateWorkroomScheduleRequest{
		RoomID:     room.ID,
		Name:       "Morning Standup",
		CronExpr:   "0 9 * * 1-5",
		Timezone:   "Asia/Shanghai",
		Recipients: []string{"@lead"},
		PromptMD:   "Time for standup review.",
	})
	if err != nil {
		t.Fatalf("CreateWorkroomSchedule: %v", err)
	}

	// 1. Evaluate at due minute -> fires once, posts schedule message, wakes xqc with `from schedule:Morning Standup`.
	h.mgr.evaluateSchedulesOnce(fireTime)
	// Same minute second evaluation -> atomic SQLite claim deduplicates!
	h.mgr.evaluateSchedulesOnce(fireTime.Add(20 * time.Second))

	getCreateCalls := func(rt *mockRuntimeBridge) []recordedPromptCall {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		var out []recordedPromptCall
		for _, c := range rt.calls {
			if c.Kind == "create" {
				out = append(out, c)
			}
		}
		return out
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(getCreateCalls(h.rt)) >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	creates := getCreateCalls(h.rt)
	if len(creates) != 1 {
		t.Fatalf("expected exactly 1 runtime CreateSession wakeup, got %d", len(creates))
	}
	if !strings.Contains(creates[0].Prompt, "from schedule:Morning Standup -> [xqc]") {
		t.Fatalf("expected inbox prompt to contain 'from schedule:Morning Standup -> [xqc]', got:\n%s", creates[0].Prompt)
	}

	// Verify autonomous_turns_since_owner was reset to 0 and schedule metadata persisted.
	freshRoom, err := h.store.GetWorkroom(room.ID)
	if err != nil {
		t.Fatalf("GetWorkroom: %v", err)
	}
	if freshRoom.AutonomousTurnsSinceOwner != 0 {
		t.Fatalf("expected autonomous_turns_since_owner reset to 0, got %d", freshRoom.AutonomousTurnsSinceOwner)
	}
	rec, err := h.store.GetWorkroomSchedule(room.ID, created.Schedule.ID)
	if err != nil {
		t.Fatalf("GetWorkroomSchedule: %v", err)
	}
	if rec.Schedule.RunCount != 1 || rec.Schedule.LastStatus != ScheduleStatusFired || rec.Schedule.LastError != "" {
		t.Fatalf("unexpected schedule state after fire: %+v", rec.Schedule)
	}
	msgs, _, err := h.store.ListMessages(room.ID, 0, 0, 10)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("expected 1 message in room, got %d (err=%v)", len(msgs), err)
	}
	if msgs[0].SenderType != SenderTypeSchedule || msgs[0].SenderID != created.Schedule.ID || msgs[0].Meta == nil || msgs[0].Meta.ManualTrigger {
		t.Fatalf("unexpected scheduled message: %+v", msgs[0])
	}

	// 2. Skip-if-busy on next day's due minute while xqc is still busy (running/inFlight).
	day2 := fireTime.AddDate(0, 0, 1) // Tuesday 09:00 Asia/Shanghai
	h.mgr.evaluateSchedulesOnce(day2)
	rec, _ = h.store.GetWorkroomSchedule(room.ID, created.Schedule.ID)
	if rec.Schedule.LastStatus != ScheduleStatusSkippedBusy || rec.Schedule.RunCount != 1 {
		t.Fatalf("expected skipped_busy with run_count=1, got status=%q runs=%d", rec.Schedule.LastStatus, rec.Schedule.RunCount)
	}

	// 3. Run Now (TriggerWorkroomSchedule) ignores skip_if_busy, does NOT change last_fired_minute, sets ManualTrigger=true.
	lastMinBefore := rec.LastFiredMinute
	trigResp, err := h.mgr.TriggerWorkroomSchedule(ctx, protocol.TriggerWorkroomScheduleRequest{
		RoomID:     room.ID,
		ScheduleID: created.Schedule.ID,
	})
	if err != nil {
		t.Fatalf("TriggerWorkroomSchedule: %v", err)
	}
	if !trigResp.OK || trigResp.Message.Meta == nil || !trigResp.Message.Meta.ManualTrigger || trigResp.Schedule.RunCount != 2 {
		t.Fatalf("unexpected TriggerWorkroomSchedule response: %+v", trigResp)
	}
	recAfterTrig, _ := h.store.GetWorkroomSchedule(room.ID, created.Schedule.ID)
	if recAfterTrig.LastFiredMinute != lastMinBefore {
		t.Fatalf("Run Now must not modify last_fired_minute: before=%d after=%d", lastMinBefore, recAfterTrig.LastFiredMinute)
	}

	// 4. ModeReadOnly -> skipped_readonly on next day's due minute (and Run Now returns ErrReadOnly).
	h.mgr.OnModeChange(config.ModeReadOnly)
	if _, err := h.mgr.TriggerWorkroomSchedule(ctx, protocol.TriggerWorkroomScheduleRequest{
		RoomID: room.ID, ScheduleID: created.Schedule.ID,
	}); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly on Run Now in readonly mode, got %v", err)
	}
	day3 := day2.AddDate(0, 0, 1) // Wednesday 09:00 Asia/Shanghai
	h.mgr.evaluateSchedulesOnce(day3)
	rec, _ = h.store.GetWorkroomSchedule(room.ID, created.Schedule.ID)
	if rec.Schedule.LastStatus != ScheduleStatusSkippedReadOnly {
		t.Fatalf("expected skipped_readonly, got %q", rec.Schedule.LastStatus)
	}
	h.mgr.OnModeChange(config.ModeControl)

	// 5. Inactive (paused) room -> skipped_inactive.
	paused := WorkroomStatusPaused
	if _, err := h.store.UpdateWorkroom(room.ID, WorkroomPatch{Status: &paused}); err != nil {
		t.Fatalf("pause room: %v", err)
	}
	day4 := day3.AddDate(0, 0, 1) // Thursday 09:00 Asia/Shanghai
	h.mgr.evaluateSchedulesOnce(day4)
	rec, _ = h.store.GetWorkroomSchedule(room.ID, created.Schedule.ID)
	if rec.Schedule.LastStatus != ScheduleStatusSkippedInactive {
		t.Fatalf("expected skipped_inactive, got %q", rec.Schedule.LastStatus)
	}

	// 6. Active room with lead cleared -> no valid target members -> error.
	active := WorkroomStatusActive
	emptyLead := ""
	if _, err := h.store.UpdateWorkroom(room.ID, WorkroomPatch{Status: &active, LeadCoworkerID: &emptyLead}); err != nil {
		t.Fatalf("resume & clear lead: %v", err)
	}
	day5 := day4.AddDate(0, 0, 1) // Friday 09:00 Asia/Shanghai
	h.mgr.evaluateSchedulesOnce(day5)
	rec, _ = h.store.GetWorkroomSchedule(room.ID, created.Schedule.ID)
	if rec.Schedule.LastStatus != ScheduleStatusError || !strings.Contains(rec.Schedule.LastError, "no valid target members") {
		t.Fatalf("expected error status for empty targets, got status=%q err=%q", rec.Schedule.LastStatus, rec.Schedule.LastError)
	}

	// Verify schedules_updated event was emitted.
	h.mu.Lock()
	foundEvent := false
	for _, ev := range h.events {
		if ev == protocol.EventWorkroomSchedulesUpdated {
			foundEvent = true
			break
		}
	}
	h.mu.Unlock()
	if !foundEvent {
		t.Fatalf("expected %s event to be emitted", protocol.EventWorkroomSchedulesUpdated)
	}
}

func TestCoworkerUDSSchedulesAndPreamble(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "cw-sched-uds-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	st, err := OpenStore(filepath.Join(dir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer st.Close()

	var (
		evMu          sync.Mutex
		scheduleEvCnt int
	)
	rt := newMockRuntimeBridge()
	mgr, err := NewManager(ManagerConfig{
		MachineID: "m1",
		GlobalDir: dir,
		SockPath:  filepath.Join(dir, "coworker.sock"),
		Store:     st,
		Roster:    NewRoster(dir, st, nil),
		Runtime:   rt,
		OnEvent: func(eventType string, payload any) {
			if eventType == protocol.EventWorkroomSchedulesUpdated {
				evMu.Lock()
				scheduleEvCnt++
				evMu.Unlock()
			}
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer mgr.Shutdown()

	roomA, err := st.CreateWorkroom(CreateWorkroomInput{
		Title:          "Room A",
		LeadCoworkerID: "xqc",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "xqc", DisplayName: "XQC"},
			{CoworkerID: "swarm", DisplayName: "Swarm"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom A: %v", err)
	}
	roomB, err := st.CreateWorkroom(CreateWorkroomInput{
		Title:   "Room B",
		Members: []protocol.WorkroomMember{{CoworkerID: "outsider", DisplayName: "Outsider"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom B: %v", err)
	}

	tokA, _ := st.GetWorkroomToken(roomA.ID)
	tokB, _ := st.GetWorkroomToken(roomB.ID)
	xqcHeaders := map[string]string{
		HeaderRoomToken:  DeriveMemberToken(tokA, "xqc"),
		HeaderRoomID:     roomA.ID,
		HeaderCoworkerID: "xqc",
	}
	outsiderHeaders := map[string]string{
		HeaderRoomToken:  DeriveMemberToken(tokB, "outsider"),
		HeaderRoomID:     roomB.ID,
		HeaderCoworkerID: "outsider",
	}

	udsSrv := NewUDSServer(mgr.SockPath(), mgr)
	if err := udsSrv.Start(ctx); err != nil {
		t.Fatalf("UDSServer.Start: %v", err)
	}
	defer udsSrv.Close()
	cli := newUDSHTTPClient(mgr.SockPath())

	// 1. Create schedule via UDS -> 200 + system_notice (does NOT wake teammates) + event broadcast.
	code, resp := doUDSPost(t, cli, "/v1/coworker/schedules", xqcHeaders, map[string]any{
		"action":     "create",
		"name":       "Daily Standup",
		"cron_expr":  "0 9 * * 1-5",
		"timezone":   "Asia/Shanghai",
		"recipients": []string{"@all"},
		"prompt_md":  "Report blockers",
	})
	if code != http.StatusOK {
		t.Fatalf("UDS create schedule failed: %d %+v", code, resp)
	}
	schObj, _ := resp["schedule"].(map[string]any)
	schID, _ := schObj["id"].(string)
	if schID == "" {
		t.Fatalf("missing schedule id in response: %+v", resp)
	}

	// Verify system_notice posted and NO coworker runtime wakeup occurred.
	msgs, _, err := st.ListMessages(roomA.ID, 0, 0, 10)
	if err != nil || len(msgs) != 1 {
		t.Fatalf("expected 1 system_notice message, got len=%d err=%v", len(msgs), err)
	}
	if msgs[0].SenderType != SenderTypeSystem || msgs[0].Kind != MessageKindSystemNotice || !strings.Contains(msgs[0].BodyMD, "@xqc created schedule") {
		t.Fatalf("unexpected system_notice: %+v", msgs[0])
	}
	rt.mu.Lock()
	createCnt := len(rt.calls)
	rt.mu.Unlock()
	if createCnt != 0 {
		t.Fatalf("CLI schedule mutation system_notice must not wake coworkers")
	}

	// 2. Cross-room delete/pause attempt by Room B member must fail with 404 (strictly scoped to auth.roomID).
	code, _ = doUDSPost(t, cli, "/v1/coworker/schedules", outsiderHeaders, map[string]any{
		"action":      "delete",
		"schedule_id": schID,
	})
	if code != http.StatusNotFound {
		t.Fatalf("expected 404 for cross-room delete, got %d", code)
	}

	// 3. Reject @owner and <5m cron over UDS.
	code, _ = doUDSPost(t, cli, "/v1/coworker/schedules", xqcHeaders, map[string]any{
		"action":     "create",
		"name":       "BadOwner",
		"cron_expr":  "0 9 * * *",
		"recipients": []string{"@owner"},
		"prompt_md":  "hi",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for @owner recipient, got %d", code)
	}
	code, _ = doUDSPost(t, cli, "/v1/coworker/schedules", xqcHeaders, map[string]any{
		"action":     "create",
		"name":       "TooFast",
		"cron_expr":  "*/2 * * * *",
		"recipients": []string{"@all"},
		"prompt_md":  "hi",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("expected 400 for <5m cron, got %d", code)
	}

	// 4. Readonly mode rejects UDS write mutations (403) while allowing list (200).
	mgr.OnModeChange(config.ModeReadOnly)
	code, _ = doUDSPost(t, cli, "/v1/coworker/schedules", xqcHeaders, map[string]any{
		"action":      "pause",
		"schedule_id": schID,
	})
	if code != http.StatusForbidden {
		t.Fatalf("expected 403 for pause in readonly mode, got %d", code)
	}
	code, listResp := doUDSPost(t, cli, "/v1/coworker/schedules", xqcHeaders, map[string]any{
		"action": "list",
	})
	if code != http.StatusOK {
		t.Fatalf("expected 200 for list in readonly mode, got %d %+v", code, listResp)
	}
	mgr.OnModeChange(config.ModeControl)

	// 5. Pause -> Resume -> Delete all succeed and emit system_notice + schedules_updated.
	for _, act := range []string{"pause", "resume", "delete"} {
		code, r := doUDSPost(t, cli, "/v1/coworker/schedules", xqcHeaders, map[string]any{
			"action":      act,
			"schedule_id": schID,
		})
		if code != http.StatusOK {
			t.Fatalf("UDS %s failed: %d %+v", act, code, r)
		}
	}
	msgs, _, _ = st.ListMessages(roomA.ID, 0, 0, 10)
	if len(msgs) != 4 {
		t.Fatalf("expected 4 system notices (create/pause/resume/delete), got %d", len(msgs))
	}
	evMu.Lock()
	gotEvCnt := scheduleEvCnt
	evMu.Unlock()
	if gotEvCnt < 4 {
		t.Fatalf("expected >= 4 schedules_updated events, got %d", gotEvCnt)
	}

	// 6. Bootstrap preamble documents `<cw> schedule`.
	preamble := BuildBootstrapPreamble(BootstrapPreambleInput{
		Room:   roomA,
		Member: roomA.Members[0],
		Blueprint: protocol.CoworkerDetail{
			Summary: protocol.CoworkerSummary{ID: "xqc", Name: "XQC"},
			SoulMD:  "# XQC",
		},
		ContextFilePath: "/tmp/xqc.ctx",
	})
	if !strings.Contains(preamble, "<cw> schedule list|create|update|pause|resume|delete") {
		t.Fatalf("expected bootstrap preamble to document schedule CLI command")
	}
}
