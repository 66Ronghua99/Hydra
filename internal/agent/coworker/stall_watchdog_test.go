package coworker

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func intPtr(v int) *int { return &v }

func TestTurnStallConfigValidationAndStoreTransaction(t *testing.T) {
	// 1. ValidateTurnStallConfig boundary table.
	validCases := [][2]int{
		{0, 60},
		{0, 3600},
		{60, 120},
		{600, 3600},
		{3540, 3600},
	}
	for _, tc := range validCases {
		if err := ValidateTurnStallConfig(tc[0], tc[1]); err != nil {
			t.Fatalf("expected valid (%d, %d), got %v", tc[0], tc[1], err)
		}
	}

	invalidCases := [][2]int{
		{600, 3601},
		{0, 3601},
		{0, 59},
		{0, 0},
		{0, -60},
		{600, 600},
		{700, 600},
		{59, 600},
		{1, 600},
		{-1, 600},
	}
	for _, tc := range invalidCases {
		if err := ValidateTurnStallConfig(tc[0], tc[1]); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for (%d, %d), got %v", tc[0], tc[1], err)
		}
	}

	// 2. Store create defaults, partial UpdateWorkroom atomic cross-field validation, and GetWorkroomStallConfig.
	st, err := OpenStore(filepath.Join(t.TempDir(), "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer st.Close()

	room, err := st.CreateWorkroom(CreateWorkroomInput{Title: "Default Stall Room"})
	if err != nil {
		t.Fatalf("CreateWorkroom default: %v", err)
	}
	if room.TurnStallWarnSec != DefaultTurnStallWarnSec || room.TurnStallHardSec != DefaultTurnStallHardSec {
		t.Fatalf("expected defaults (600, 3600), got (%d, %d)", room.TurnStallWarnSec, room.TurnStallHardSec)
	}
	wSec, hSec, err := st.GetWorkroomStallConfig(room.ID)
	if err != nil || wSec != 600 || hSec != 3600 {
		t.Fatalf("GetWorkroomStallConfig = (%d, %d, %v), want (600, 3600, nil)", wSec, hSec, err)
	}

	// Partial update: lowering hard to 300 while current warn is 600 MUST fail cleanly with ErrInvalidInput.
	if _, err := st.UpdateWorkroom(room.ID, WorkroomPatch{TurnStallHardSec: intPtr(300)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when lowering hard below current warn, got %v", err)
	}
	// Verify DB unchanged after rejected transaction.
	wSec, hSec, _ = st.GetWorkroomStallConfig(room.ID)
	if wSec != 600 || hSec != 3600 {
		t.Fatalf("DB mutated on rejected update: got (%d, %d)", wSec, hSec)
	}

	// Disabling warn (0) and lowering hard to 60 in one update succeeds.
	updated, err := st.UpdateWorkroom(room.ID, WorkroomPatch{
		TurnStallWarnSec: intPtr(0),
		TurnStallHardSec: intPtr(60),
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom(0, 60): %v", err)
	}
	if updated.TurnStallWarnSec != 0 || updated.TurnStallHardSec != 60 {
		t.Fatalf("updated stall config = (%d, %d), want (0, 60)", updated.TurnStallWarnSec, updated.TurnStallHardSec)
	}

	// Creating room with hard=300 and nil warn must cleanly default warn=0 (not error because 600 >= 300).
	shortRoom, err := st.CreateWorkroom(CreateWorkroomInput{
		Title:            "Short Hard Room",
		TurnStallHardSec: intPtr(300),
	})
	if err != nil {
		t.Fatalf("CreateWorkroom(nil, 300): %v", err)
	}
	if shortRoom.TurnStallWarnSec != 0 || shortRoom.TurnStallHardSec != 300 {
		t.Fatalf("shortRoom stall config = (%d, %d), want (0, 300)", shortRoom.TurnStallWarnSec, shortRoom.TurnStallHardSec)
	}
}

func TestStoreLegacyWorkroomStallColumnsMigration(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy-coworkers.db")
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	// Create a legacy workrooms table WITHOUT turn_stall_warn_sec / turn_stall_hard_sec.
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
		INSERT INTO workrooms (id, title, goal, room_token, created_at, updated_at)
		VALUES ('rm-legacy1', 'Legacy Room', 'Preserve me', 'tok123', 1700000000, 1700000000);
	`)
	if err != nil {
		t.Fatalf("seed legacy schema: %v", err)
	}
	_ = rawDB.Close()

	st, err := OpenStore(dbPath)
	if err != nil {
		t.Fatalf("OpenStore migration: %v", err)
	}
	defer st.Close()

	rm, err := st.GetWorkroom("rm-legacy1")
	if err != nil {
		t.Fatalf("GetWorkroom migrated: %v", err)
	}
	if rm.Title != "Legacy Room" || rm.Goal != "Preserve me" {
		t.Fatalf("legacy room data altered: %+v", rm)
	}
	if rm.TurnStallWarnSec != DefaultTurnStallWarnSec || rm.TurnStallHardSec != DefaultTurnStallHardSec {
		t.Fatalf("migrated stall defaults = (%d, %d), want (600, 3600)", rm.TurnStallWarnSec, rm.TurnStallHardSec)
	}
}

func TestWorkroomStallSoftWarningNonDisruptiveAndActivityRecovery(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenStore(filepath.Join(dir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	roster := NewRoster(dir, st, nil)
	rt := newMockRuntimeBridge()
	var cancelCount int
	var cancelMu sync.Mutex
	rt.onCancelTurn = func(key runtime.SessionKey) {
		cancelMu.Lock()
		cancelCount++
		cancelMu.Unlock()
	}

	var notifMu sync.Mutex
	var notifs []string
	mgr, err := NewManager(ManagerConfig{
		MachineID:             "m-soft",
		GlobalDir:             dir,
		SockPath:              filepath.Join(dir, "coworker.sock"),
		Store:                 st,
		Roster:                roster,
		Runtime:               rt,
		TurnStallWarnTimeout:  70 * time.Millisecond,
		TurnStallTimeout:      1200 * time.Millisecond,
		TurnStallPollInterval: 20 * time.Millisecond,
		OnNotifyOwner: func(roomID, title, body string) {
			notifMu.Lock()
			notifs = append(notifs, title+" | "+body)
			notifMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { mgr.Shutdown() })

	for _, c := range []protocol.CreateCoworkerRequest{
		{
			ID:          "professor",
			Name:        "Professor",
			Runtime:     protocol.CoworkerRuntimeSpec{CLI: "agy"},
			Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
			SoulMD:      "# Professor",
		},
		{
			ID:          "danny",
			Name:        "Danny",
			Runtime:     protocol.CoworkerRuntimeSpec{CLI: "agy"},
			Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
			SoulMD:      "# Danny",
		},
	} {
		if _, err := roster.Create(c); err != nil {
			t.Fatalf("Create coworker %s: %v", c.ID, err)
		}
	}

	room, err := st.CreateWorkroom(CreateWorkroomInput{
		Title:          "Long Build Room",
		LeadCoworkerID: "professor",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "professor", DisplayName: "Professor", Status: MemberStatusIdle},
			{CoworkerID: "danny", DisplayName: "Danny", Status: MemberStatusIdle},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	if _, _, err := mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"professor"},
		BodyMD:     "Run long build",
	}); err != nil {
		t.Fatalf("PostMessage: %v", err)
	}
	call1 := rt.WaitForCall(t, 2*time.Second)
	sessKey := runtime.SessionKey{AgentType: "agy", SessionID: call1.SessionID}

	countSoftNotices := func() int {
		msgs, _, _ := st.ListMessages(room.ID, 0, 0, 50)
		cnt := 0
		for _, m := range msgs {
			if m.SenderType == SenderTypeSystem && m.Kind == MessageKindSystemNotice && strings.Contains(m.BodyMD, "has had no runtime output") {
				cnt++
			}
		}
		return cnt
	}

	// 1. Wait for exactly 1 soft warning.
	waitUntil(t, 2*time.Second, "first soft warning fires", func() bool {
		return countSoftNotices() == 1
	})

	// Wait across several more poll ticks (still well below 1200ms hard timeout) to verify zero spam.
	time.Sleep(140 * time.Millisecond)

	if cnt := countSoftNotices(); cnt != 1 {
		t.Fatalf("expected exactly 1 soft warning during single silence window, got %d", cnt)
	}
	notifMu.Lock()
	if len(notifs) != 1 {
		notifMu.Unlock()
		t.Fatalf("expected exactly 1 OnNotifyOwner call, got %d (%v)", len(notifs), notifs)
	}
	notifMu.Unlock()

	// Verify ZERO destructive or disruptive side effects.
	mem, _ := st.GetWorkroomMember(room.ID, "professor")
	if mem.Status != MemberStatusRunning || mem.SessionID != call1.SessionID {
		t.Fatalf("soft warning must keep member running with same session; got status=%s sid=%q", mem.Status, mem.SessionID)
	}
	freshRoom, _ := st.GetWorkroom(room.ID)
	if freshRoom.NeedsOwnerAttention {
		t.Fatalf("soft warning must NOT flag needs_owner_attention")
	}
	if freshRoom.AutonomousTurnsSinceOwner != 0 {
		t.Fatalf("soft warning must NOT increment autonomous_turns_since_owner, got %d", freshRoom.AutonomousTurnsSinceOwner)
	}
	dannyMem, _ := st.GetWorkroomMember(room.ID, "danny")
	if dannyMem.Status != MemberStatusIdle || dannyMem.SessionID != "" {
		t.Fatalf("soft warning must NOT wake idle members; danny status=%s sid=%q", dannyMem.Status, dannyMem.SessionID)
	}
	rt.mu.Lock()
	closes := len(rt.closed)
	rt.mu.Unlock()
	cancelMu.Lock()
	cancels := cancelCount
	cancelMu.Unlock()
	if cancels != 0 || closes != 0 {
		t.Fatalf("soft warning must NOT cancel or close session: cancels=%d closes=%d", cancels, closes)
	}

	// Verify message metadata.
	msgs, _, _ := st.ListMessages(room.ID, 0, 0, 50)
	var notice protocol.WorkroomMessage
	for _, m := range msgs {
		if m.Kind == MessageKindSystemNotice {
			notice = m
		}
	}
	if len(notice.Recipients) != 1 || notice.Recipients[0] != "@owner" {
		t.Fatalf("soft warning recipients = %v, want [@owner]", notice.Recipients)
	}

	// 2. Simulate activity recovery via waiting_input -> clears softWarned -> next silence fires a 2nd warning!
	rt.mu.Lock()
	ov := rt.overlays[sessKey]
	ov.Status = "waiting_input"
	rt.overlays[sessKey] = ov
	rt.mu.Unlock()
	time.Sleep(50 * time.Millisecond)

	rt.mu.Lock()
	ov = rt.overlays[sessKey]
	ov.Status = "running"
	rt.overlays[sessKey] = ov
	rt.mu.Unlock()

	waitUntil(t, 2*time.Second, "second soft warning fires after activity recovery", func() bool {
		return countSoftNotices() == 2
	})
}

func TestWorkroomStallHardPrecedenceAndDynamicUpdateMidFlight(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenStore(filepath.Join(dir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	roster := NewRoster(dir, st, nil)
	rt := newMockRuntimeBridge()

	var clockMu sync.Mutex
	virtualNow := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return virtualNow
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		virtualNow = virtualNow.Add(d)
		clockMu.Unlock()
	}

	mgr, err := NewManager(ManagerConfig{
		MachineID:               "m-dyn",
		GlobalDir:               dir,
		SockPath:                filepath.Join(dir, "coworker.sock"),
		Store:                   st,
		Roster:                  roster,
		Runtime:                 rt,
		DefaultTurnStallHardSec: 3600,
		TurnStallPollInterval:   20 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	mgr.nowFn = getNow
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { mgr.Shutdown() })

	if _, err := roster.Create(protocol.CreateCoworkerRequest{
		ID:          "professor",
		Name:        "Professor",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "agy"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Professor",
	}); err != nil {
		t.Fatalf("Create coworker: %v", err)
	}

	// 1. Dynamic mid-flight UpdateWorkroom takes effect on next watchdog tick.
	createResp, err := mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
		Title:          "Dynamic Stall Room",
		LeadCoworkerID: "professor",
		Members:        []protocol.WorkroomMemberInviteSpec{{CoworkerID: "professor"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	room := createResp.Workroom
	if room.TurnStallWarnSec != 600 || room.TurnStallHardSec != 3600 {
		t.Fatalf("unexpected defaults: (%d, %d)", room.TurnStallWarnSec, room.TurnStallHardSec)
	}

	if _, _, err := mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"professor"},
		BodyMD:     "Start task",
	}); err != nil {
		t.Fatalf("PostMessage: %v", err)
	}
	_ = rt.WaitForCall(t, 2*time.Second)

	// Advance 5m20s (< 10m default warn): must NOT warn or timeout.
	advanceClock(320 * time.Second)
	time.Sleep(60 * time.Millisecond)

	countSoft := func(rid string) int {
		msgs, _, _ := st.ListMessages(rid, 0, 0, 50)
		n := 0
		for _, m := range msgs {
			if m.SenderType == SenderTypeSystem && m.Kind == MessageKindSystemNotice && strings.Contains(m.BodyMD, "has had no runtime output") {
				n++
			}
		}
		return n
	}
	if n := countSoft(room.ID); n != 0 {
		t.Fatalf("expected 0 soft warnings at 320s < 600s, got %d", n)
	}

	// Dynamically lower warn to 5m (300s) and hard to 20m (1200s) while running -> next tick fires soft warning!
	if _, err := mgr.UpdateWorkroom(context.Background(), protocol.UpdateWorkroomRequest{
		RoomID:           room.ID,
		TurnStallWarnSec: intPtr(300),
		TurnStallHardSec: intPtr(1200),
	}); err != nil {
		t.Fatalf("UpdateWorkroom(300, 1200): %v", err)
	}
	waitUntil(t, 2*time.Second, "dynamic warn=300s triggers soft warning", func() bool {
		return countSoft(room.ID) == 1
	})

	// Dynamically lower hard to 5m (300s) with warn=0 -> next tick immediately triggers hard timeout!
	if _, err := mgr.UpdateWorkroom(context.Background(), protocol.UpdateWorkroomRequest{
		RoomID:           room.ID,
		TurnStallWarnSec: intPtr(0),
		TurnStallHardSec: intPtr(300),
	}); err != nil {
		t.Fatalf("UpdateWorkroom(0, 300): %v", err)
	}
	waitUntil(t, 2*time.Second, "dynamic hard=300s triggers hard timeout", func() bool {
		mem, merr := st.GetWorkroomMember(room.ID, "professor")
		return merr == nil && mem.Status == MemberStatusError
	})
	mem, _ := st.GetWorkroomMember(room.ID, "professor")
	if !strings.Contains(mem.LastError, "5m0s") {
		t.Fatalf("expected hard timeout error to include actual 5m0s duration, got %q", mem.LastError)
	}

	// 2. Hard timeout precedence: crossing hard on first tick MUST NOT emit a spurious soft warning first.
	room2Resp, err := mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
		Title:            "Hard Precedence Room",
		LeadCoworkerID:   "professor",
		Members:          []protocol.WorkroomMemberInviteSpec{{CoworkerID: "professor"}},
		TurnStallWarnSec: intPtr(60),
		TurnStallHardSec: intPtr(180),
	})
	if err != nil {
		t.Fatalf("CreateWorkroom room2: %v", err)
	}
	room2 := room2Resp.Workroom
	if _, _, err := mgr.PostMessage(context.Background(), PostMessageInput{
		RoomID:     room2.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"professor"},
		BodyMD:     "Jump past hard",
	}); err != nil {
		t.Fatalf("PostMessage room2: %v", err)
	}
	_ = rt.WaitForCall(t, 2*time.Second)

	// Jump 5 minutes (> both warn=60s and hard=180s) in one step.
	advanceClock(300 * time.Second)
	waitUntil(t, 2*time.Second, "room2 hits hard timeout directly", func() bool {
		m2, merr := st.GetWorkroomMember(room2.ID, "professor")
		return merr == nil && m2.Status == MemberStatusError
	})
	if n := countSoft(room2.ID); n != 0 {
		t.Fatalf("hard timeout precedence violated: expected 0 soft warnings when tick crossed hard, got %d", n)
	}
}
