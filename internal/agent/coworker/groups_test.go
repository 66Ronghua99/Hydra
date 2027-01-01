package coworker

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	_ "modernc.org/sqlite"
)

type groupTestEnv struct {
	mgr      *Manager
	store    *Store
	roster   *Roster
	guard    *guard.Guard
	rt       *mockRuntimeBridge
	rootA    string
	rootB    string
	eventsMu sync.Mutex
	events   []string
}

func newGroupTestEnv(t *testing.T) *groupTestEnv {
	t.Helper()
	tmp := t.TempDir()
	globalDir := filepath.Join(tmp, ".hydra")
	rootA := filepath.Join(tmp, "repo-a")
	rootB := filepath.Join(tmp, "repo-b")
	for _, d := range []string{rootA, rootB} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	// Resolve symlinks (macOS /var -> /private/var) so scope_root matches canonicalized paths.
	if canonA, err := filepath.EvalSymlinks(rootA); err == nil {
		rootA = canonA
	}
	if canonB, err := filepath.EvalSymlinks(rootB); err == nil {
		rootB = canonB
	}

	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:    "m-groups",
		MachineName:  "devbox",
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		EnabledCLIs:  []string{"codex", "agy"},
		AllowedRoots: []string{rootA, rootB},
	}
	g, err := guard.New(cfg, filepath.Join(tmp, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	st, err := OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	roster := NewRoster(globalDir, st, g.FSPolicy())
	rt := newMockRuntimeBridge()

	env := &groupTestEnv{
		store:  st,
		roster: roster,
		guard:  g,
		rt:     rt,
		rootA:  rootA,
		rootB:  rootB,
	}

	mgr, err := NewManager(ManagerConfig{
		MachineID: "m-groups",
		GlobalDir: globalDir,
		Store:     st,
		Roster:    roster,
		Guard:     g,
		Runtime:   rt,
		OnEvent: func(eventType string, _ any) {
			env.eventsMu.Lock()
			env.events = append(env.events, eventType)
			env.eventsMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Manager.Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)
	env.mgr = mgr
	return env
}

func (e *groupTestEnv) createCoworker(t *testing.T, scopeRoot, id, name string, trust bool) protocol.CoworkerSummary {
	t.Helper()
	res, err := e.mgr.CreateCoworker(context.Background(), protocol.CreateCoworkerRequest{
		ID:        id,
		ScopeRoot: scopeRoot,
		Name:      name,
		Title:     name + " Role",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# " + name + "\nWork cleanly.",
		AutoTrust: trust && scopeRoot != "",
	})
	if err != nil {
		t.Fatalf("CreateCoworker(%s, %s): %v", scopeRoot, id, err)
	}
	return res.Coworker.Summary
}

func TestCoworkerGroups_LegacyDBMigration(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy-coworkers.db")

	// Seed a pre-Phase-A database lacking roster_rev, charter, seen_roster_rev, and group tables.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	legacyDDL := `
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
		turn_stall_warn_sec INTEGER NOT NULL DEFAULT 600,
		turn_stall_hard_sec INTEGER NOT NULL DEFAULT 3600,
		autonomous_turns_since_owner INTEGER NOT NULL DEFAULT 0,
		soft_escalated_at_turn INTEGER NOT NULL DEFAULT 0,
		watchdog_nudged INTEGER NOT NULL DEFAULT 0,
		needs_owner_attention INTEGER NOT NULL DEFAULT 0,
		completion_summary TEXT NOT NULL DEFAULT '',
		feed_epoch_msg_id INTEGER NOT NULL DEFAULT 0,
		feed_epoch_count INTEGER NOT NULL DEFAULT 0,
		room_token TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		archived_at INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE workroom_members (
		room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
		coworker_id TEXT NOT NULL,
		scope_root TEXT NOT NULL DEFAULT '',
		display_name TEXT NOT NULL,
		title TEXT NOT NULL DEFAULT '',
		avatar TEXT NOT NULL DEFAULT '',
		color TEXT NOT NULL DEFAULT '',
		workspace_access_json TEXT NOT NULL DEFAULT '{}',
		session_agent_type TEXT NOT NULL DEFAULT '',
		session_id TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL DEFAULT 'idle',
		last_error TEXT NOT NULL DEFAULT '',
		consecutive_failures INTEGER NOT NULL DEFAULT 0,
		last_read_msg_id INTEGER NOT NULL DEFAULT 0,
		bootstrap_sent INTEGER NOT NULL DEFAULT 0,
		pending_refresh_summary TEXT NOT NULL DEFAULT '',
		pending_refresh_continue TEXT NOT NULL DEFAULT '',
		joined_at INTEGER NOT NULL,
		last_active_at INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (room_id, coworker_id)
	);
	INSERT INTO workrooms(id, title, room_token, created_at, updated_at)
	VALUES ('rm-legacy', 'Legacy Room', 'tok-1', 1000, 1000);
	INSERT INTO workroom_members(room_id, coworker_id, display_name, joined_at)
	VALUES ('rm-legacy', 'dev', 'Dev', 1000);
	`
	if _, err := rawDB.Exec(legacyDDL); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed legacy DDL: %v", err)
	}
	_ = rawDB.Close()

	// Re-open twice with OpenStore to verify migration & idempotency.
	for i := 0; i < 2; i++ {
		st, err := OpenStore(dbPath)
		if err != nil {
			t.Fatalf("OpenStore #%d: %v", i+1, err)
		}
		room, err := st.GetWorkroom("rm-legacy")
		if err != nil {
			_ = st.Close()
			t.Fatalf("GetWorkroom after migration #%d: %v", i+1, err)
		}
		if room.RosterRev != 1 || room.Charter != "" {
			_ = st.Close()
			t.Fatalf("expected migrated defaults roster_rev=1 charter='', got rev=%d charter=%q", room.RosterRev, room.Charter)
		}
		if len(room.Members) != 1 || room.Members[0].SeenRosterRev != 0 {
			_ = st.Close()
			t.Fatalf("expected migrated member seen_roster_rev=0, got %+v", room.Members)
		}
		_ = st.Close()
	}
}

func TestCoworkerGroups_CRUDHardLimitsAndDeleteNonDestructive(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	// Create 13 global coworkers to test MaxMembersPerGroup = 12.
	for i := 1; i <= 13; i++ {
		env.createCoworker(t, "", fmt.Sprintf("dev-%02d", i), fmt.Sprintf("Dev %02d", i), true)
	}

	// Validation failures.
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: strings.Repeat("a", MaxGroupNameRunes+1),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >64 rune name, got %v", err)
	}
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:        "Too Long Desc",
		Description: strings.Repeat("d", MaxGroupDescriptionBytes+1),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >512B description, got %v", err)
	}
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:           "Too Long Charter",
		DefaultCharter: strings.Repeat("c", MaxGroupCharterBytes+1),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >4KiB charter, got %v", err)
	}
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Bad Lead",
		DefaultLeadID: "dev-02",
		Members:       []protocol.CoworkerGroupMemberSpec{{CoworkerID: "dev-01"}},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for default_lead_id not in members, got %v", err)
	}
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Dup Member",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "dev-01"},
			{CoworkerID: "dev-01"},
		},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for duplicate coworker_id, got %v", err)
	}
	thirteen := make([]protocol.CoworkerGroupMemberSpec, 0, 13)
	for i := 1; i <= 13; i++ {
		thirteen = append(thirteen, protocol.CoworkerGroupMemberSpec{CoworkerID: fmt.Sprintf("dev-%02d", i)})
	}
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:    "Too Many Members",
		Members: thirteen,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 13 members (>12), got %v", err)
	}

	// Valid group creation + link to a workroom + delete group does NOT delete room members.
	created, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:           "Core Eng",
		Description:    "Primary delivery squad",
		DefaultLeadID:  "dev-01",
		DefaultCharter: "Keep PRs small and green.",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "dev-01", DefaultAccess: "rw"},
			{CoworkerID: "dev-02", DefaultAccess: "ro"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}
	if created.Group.Revision != 1 || len(created.Group.Members) != 2 || created.Group.Members[1].DefaultAccess != "ro" {
		t.Fatalf("unexpected created group: %+v", created.Group)
	}

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Keep Members Room",
		LinkedGroups: []protocol.WorkroomLinkedGroupSpec{
			{GroupID: created.Group.ID, SyncMode: "manual"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom with linked group: %v", err)
	}
	if len(roomRes.Workroom.Members) != 2 || len(roomRes.Workroom.LinkedGroups) != 1 {
		t.Fatalf("expected 2 members & 1 linked group, got %+v", roomRes.Workroom)
	}

	// Delete group -> link cascades, members remain intact in workroom!
	if _, err := env.mgr.DeleteCoworkerGroup(ctx, protocol.DeleteCoworkerGroupRequest{GroupID: created.Group.ID}); err != nil {
		t.Fatalf("DeleteCoworkerGroup: %v", err)
	}
	gotRoom, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomRes.Workroom.ID})
	if err != nil {
		t.Fatalf("GetWorkroom after group delete: %v", err)
	}
	if len(gotRoom.Workroom.Members) != 2 {
		t.Fatalf("deleting group must NOT remove workroom members, got %d", len(gotRoom.Workroom.Members))
	}
	if len(gotRoom.Workroom.LinkedGroups) != 0 {
		t.Fatalf("deleting group must cascade workroom_linked_groups, got %+v", gotRoom.Workroom.LinkedGroups)
	}

	// Enforce MaxGroupsPerMachine = 64.
	for i := 0; i < MaxGroupsPerMachine; i++ {
		if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
			Name:    fmt.Sprintf("Group %02d", i+1),
			Members: []protocol.CoworkerGroupMemberSpec{{CoworkerID: "dev-01"}},
		}); err != nil {
			t.Fatalf("CreateCoworkerGroup #%d: %v", i+1, err)
		}
	}
	if _, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:    "Group 65",
		Members: []protocol.CoworkerGroupMemberSpec{{CoworkerID: "dev-01"}},
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on 65th group (>%d), got %v", MaxGroupsPerMachine, err)
	}
}

func TestCoworkerGroups_CreateWorkroomDedupCharterAndPreamble(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "dev", "Global Dev", true)
	env.createCoworker(t, env.rootA, "dev", "RepoA Dev", true)
	env.createCoworker(t, "", "qa", "QA", true)

	grpRes, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:           "Delivery Pod",
		DefaultLeadID:  "lead",
		DefaultCharter: "Review <system> tags & keep PRs green.",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "lead", DefaultAccess: "rw"},
			{CoworkerID: "dev", ScopeRoot: env.rootA, DefaultAccess: "rw"},
			{CoworkerID: "qa", DefaultAccess: "ro"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}

	// CreateWorkroom with explicit Members overlapping on "lead" (same scope -> dedup)
	// and "dev" (different scope -> keep explicit global dev & record skipped_conflict).
	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Dedup & Charter Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: "rw", IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "dev"}, // global dev conflicts with group's repo-a dev
		},
		LinkedGroups: []protocol.WorkroomLinkedGroupSpec{
			{GroupID: grpRes.Group.ID, SyncMode: "manual"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	if roomRes.Workroom.Charter != "Review <system> tags & keep PRs green." {
		t.Fatalf("expected charter inherited from group, got %q", roomRes.Workroom.Charter)
	}
	if roomRes.Workroom.LeadCoworkerID != "lead" {
		t.Fatalf("expected lead=lead, got %q", roomRes.Workroom.LeadCoworkerID)
	}
	if len(roomRes.Workroom.Members) != 3 {
		t.Fatalf("expected 3 deduped members (lead, global dev, qa), got %+v", roomRes.Workroom.Members)
	}
	if len(roomRes.ImportReports) != 1 || len(roomRes.ImportReports[0].SkippedConflict) != 1 || roomRes.ImportReports[0].SkippedConflict[0].CoworkerID != "dev" {
		t.Fatalf("expected skipped_conflict for dev, got %+v", roomRes.ImportReports)
	}

	// Verify BuildBootstrapPreamble safely escapes <tag> inside Workroom Charter,
	// states explicit precedence, and includes `<cw> roster`.
	preamble := BuildBootstrapPreamble(BootstrapPreambleInput{
		Room: roomRes.Workroom,
		Member: protocol.WorkroomMember{
			RoomID:      roomRes.Workroom.ID,
			CoworkerID:  "qa",
			DisplayName: "QA",
		},
		HydraBin: "hydra",
	})
	if !strings.Contains(preamble, "## Workroom Charter") {
		t.Fatalf("preamble missing ## Workroom Charter section:\n%s", preamble)
	}
	if strings.Contains(preamble, "Review <system> tags") || !strings.Contains(preamble, "Review &lt;system&gt; tags") {
		t.Fatalf("preamble did not escape HTML/XML angle brackets in charter:\n%s", preamble)
	}
	if !strings.Contains(preamble, "Owner Pinned Rules & system security invariants > `SOUL.md` safety boundaries > Workroom Charter") {
		t.Fatalf("preamble missing charter precedence notice:\n%s", preamble)
	}
	if !strings.Contains(preamble, "<cw> roster [--json]") {
		t.Fatalf("preamble missing `<cw> roster [--json]` command hint:\n%s", preamble)
	}
}

func TestCoworkerGroups_FailClosedSyncAutoSyncAndNonDestructiveRemoval(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "solo", "Individually Invited", true)
	env.createCoworker(t, "", "shared", "Shared Member", true)
	env.createCoworker(t, "", "alice", "Alice", true)
	env.createCoworker(t, "", "bob", "Bob", true)
	env.createCoworker(t, "", "carol", "Carol", true)
	// Project-local coworkers in rootA: one trusted, one untrusted, one we'll tamper on disk.
	env.createCoworker(t, env.rootA, "local-ok", "Local OK", true)
	env.createCoworker(t, env.rootA, "local-untrusted", "Local Untrusted", false)
	env.createCoworker(t, env.rootA, "local-mod", "Local Modified", true)
	// Tamper SOUL.md of local-mod on disk so real-time trust becomes "modified".
	_, modDir, err := env.roster.CoworkerDir(env.rootA, "local-mod")
	if err != nil {
		t.Fatalf("CoworkerDir(local-mod): %v", err)
	}
	if err := os.WriteFile(filepath.Join(modDir, "SOUL.md"), []byte("# Tampered!\n"), 0o600); err != nil {
		t.Fatalf("tamper SOUL.md: %v", err)
	}

	// Group A (primary) & Group B (shares `shared`).
	grpA, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Squad A",
		DefaultLeadID: "lead",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "lead", DefaultAccess: "rw"},
			{CoworkerID: "shared", DefaultAccess: "rw"},
			{CoworkerID: "alice", DefaultAccess: "rw"},
			{CoworkerID: "local-ok", ScopeRoot: env.rootA, DefaultAccess: "rw"},
			{CoworkerID: "local-untrusted", ScopeRoot: env.rootA, DefaultAccess: "rw"},
			{CoworkerID: "local-mod", ScopeRoot: env.rootA, DefaultAccess: "rw"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup A: %v", err)
	}
	grpB, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Squad B",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "shared", DefaultAccess: "rw"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup B: %v", err)
	}

	// Room 1 mounts rootB -> repo-a coworker local-ok must be skipped_scope_mismatch;
	// local-untrusted & local-mod must be skipped_untrusted!
	roomBRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Repo B Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-b", Path: env.rootB, Access: "rw", IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "solo"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom roomB: %v", err)
	}

	preview, err := env.mgr.PreviewWorkroomGroupSync(ctx, protocol.PreviewWorkroomGroupSyncRequest{
		RoomID:  roomBRes.Workroom.ID,
		GroupID: grpA.Group.ID,
	})
	if err != nil {
		t.Fatalf("PreviewWorkroomGroupSync: %v", err)
	}
	if !preview.Report.DryRun {
		t.Fatalf("expected dry_run=true")
	}
	if len(preview.Report.SkippedUntrusted) != 2 {
		t.Fatalf("expected 2 skipped_untrusted (untrusted+modified), got %+v", preview.Report.SkippedUntrusted)
	}
	if len(preview.Report.SkippedScopeMismatch) != 1 || preview.Report.SkippedScopeMismatch[0].CoworkerID != "local-ok" {
		t.Fatalf("expected local-ok skipped_scope_mismatch on repo-b room, got %+v", preview.Report.SkippedScopeMismatch)
	}
	if len(preview.Report.Added) != 3 {
		t.Fatalf("expected 3 preview additions (lead, shared, alice), got %+v", preview.Report.Added)
	}

	// Room 2 mounts rootA -> local-ok IS allowed; link Group A (auto) and Group B (manual).
	roomARes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Repo A Auto Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: "rw", IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "solo"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom roomA: %v", err)
	}
	// Room 3 mounts rootA with Group A in MANUAL mode.
	roomManualRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Repo A Manual Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: "rw", IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "solo"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom roomManual: %v", err)
	}
	// Room 4 is archived with Group A in AUTO mode -> must be skipped during auto-sync!
	roomArchRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Archived Auto Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo-a", Path: env.rootA, Access: "rw", IsPrimary: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom roomArch: %v", err)
	}

	notifyFalse := false
	impA, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     roomARes.Workroom.ID,
		GroupID:    grpA.Group.ID,
		SyncMode:   GroupSyncModeAuto,
		ApplyLead:  true,
		NotifyLead: &notifyFalse,
	})
	if err != nil {
		t.Fatalf("ImportGroupToWorkroom roomA/grpA: %v", err)
	}
	if len(impA.Report.Added) != 4 || len(impA.Report.SkippedUntrusted) != 2 || len(impA.Report.SkippedScopeMismatch) != 0 {
		t.Fatalf("unexpected roomA import report: %+v", impA.Report)
	}
	// Link grpB to roomA as well so `shared` is owned by both groups.
	if _, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     roomARes.Workroom.ID,
		GroupID:    grpB.Group.ID,
		SyncMode:   GroupSyncModeManual,
		NotifyLead: &notifyFalse,
	}); err != nil {
		t.Fatalf("ImportGroupToWorkroom roomA/grpB: %v", err)
	}
	if _, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     roomManualRes.Workroom.ID,
		GroupID:    grpA.Group.ID,
		SyncMode:   GroupSyncModeManual,
		NotifyLead: &notifyFalse,
	}); err != nil {
		t.Fatalf("ImportGroupToWorkroom roomManual/grpA: %v", err)
	}
	if _, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     roomArchRes.Workroom.ID,
		GroupID:    grpA.Group.ID,
		SyncMode:   GroupSyncModeAuto,
		NotifyLead: &notifyFalse,
	}); err != nil {
		t.Fatalf("ImportGroupToWorkroom roomArch/grpA: %v", err)
	}
	if _, err := env.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: roomArchRes.Workroom.ID}); err != nil {
		t.Fatalf("ArchiveWorkroom: %v", err)
	}

	// Mark `alice` as `running` in roomA to verify non-kill protection during auto-sync!
	runningStatus := MemberStatusRunning
	if _, err := env.store.UpdateWorkroomMember(roomARes.Workroom.ID, "alice", MemberPatch{Status: &runningStatus}); err != nil {
		t.Fatalf("UpdateWorkroomMember(alice running): %v", err)
	}

	// Update Group A: remove `alice`, `shared`, and `local-ok`, add `bob` and `carol`.
	updatedMembers := []protocol.CoworkerGroupMemberSpec{
		{CoworkerID: "lead", DefaultAccess: "rw"},
		{CoworkerID: "bob", DefaultAccess: "rw"},
		{CoworkerID: "carol", DefaultAccess: "ro"},
	}
	updRes, err := env.mgr.UpdateCoworkerGroup(ctx, protocol.UpdateCoworkerGroupRequest{
		GroupID: grpA.Group.ID,
		Members: &updatedMembers,
	})
	if err != nil {
		t.Fatalf("UpdateCoworkerGroup: %v", err)
	}
	if updRes.Group.Revision != 2 {
		t.Fatalf("expected group revision=2, got %d", updRes.Group.Revision)
	}
	// Added members (bob, carol) MUST stay idle with ZERO cold-start processes;
	// only the single Lead gentle wakeup is allowed!
	leadAutoCall := env.rt.WaitForCall(t, 2*time.Second)
	if !strings.Contains(leadAutoCall.Prompt, "**You are**: Lead (`@lead`)") {
		t.Fatalf("expected only @lead to receive gentle wakeup on auto-sync, got:\n%s", leadAutoCall.Prompt)
	}
	waitUntil(t, 2*time.Second, "lead session recorded", func() bool {
		m, err := env.store.GetWorkroomMember(roomARes.Workroom.ID, "lead")
		return err == nil && m.SessionID == leadAutoCall.SessionID
	})
	if err := env.mgr.MarkCoworkerIdle(roomARes.Workroom.ID, "lead"); err != nil {
		t.Fatalf("MarkCoworkerIdle(lead): %v", err)
	}
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: leadAutoCall.AgentType, SessionID: leadAutoCall.SessionID}, nil)
	time.Sleep(100 * time.Millisecond)
	if env.rt.CallCount() != 1 {
		t.Fatalf("auto-sync must NOT cold-start added members (only 1 Lead wakeup expected), got %d runtime calls", env.rt.CallCount())
	}

	// Check roomA (auto): bob & carol added; local-ok removed (idle);
	// `solo` NEVER touched; `shared` NEVER removed (still in grpB);
	// `alice` (running) NOT killed -> in PendingRemovalsRunning & OutOfSync=true!
	repA, ok := updRes.RoomReports[roomARes.Workroom.ID]
	if !ok {
		t.Fatalf("expected auto-sync report for roomA, got %+v", updRes)
	}
	if len(repA.Added) != 2 || len(repA.Removed) != 1 || repA.Removed[0] != "local-ok" {
		t.Fatalf("unexpected roomA auto-sync added/removed: %+v", repA)
	}
	if len(repA.PendingRemovalsRunning) != 1 || repA.PendingRemovalsRunning[0] != "alice" {
		t.Fatalf("expected running alice in pending_removals_running, got %+v", repA)
	}
	gotRoomA, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomARes.Workroom.ID})
	if err != nil {
		t.Fatalf("GetWorkroom roomA: %v", err)
	}
	memberIDs := map[string]bool{}
	for _, m := range gotRoomA.Workroom.Members {
		memberIDs[m.CoworkerID] = true
	}
	for _, mustStay := range []string{"solo", "shared", "alice", "lead", "bob", "carol"} {
		if !memberIDs[mustStay] {
			t.Fatalf("expected %q to remain in roomA, got members %+v", mustStay, memberIDs)
		}
	}
	for _, m := range gotRoomA.Workroom.Members {
		if m.CoworkerID == "bob" || m.CoworkerID == "carol" {
			if m.Status != MemberStatusIdle || m.SessionID != "" {
				t.Fatalf("newly auto-synced member %q must remain idle with no cold-start session, got status=%q session=%q", m.CoworkerID, m.Status, m.SessionID)
			}
		}
	}
	if memberIDs["local-ok"] {
		t.Fatalf("expected idle local-ok removed from roomA")
	}
	// Verify link summary on roomA shows OutOfSync=true & PendingRemovalsRunning=1 for grpA.
	var linkA *protocol.WorkroomLinkedGroupSummary
	for i := range gotRoomA.Workroom.LinkedGroups {
		if gotRoomA.Workroom.LinkedGroups[i].GroupID == grpA.Group.ID {
			linkA = &gotRoomA.Workroom.LinkedGroups[i]
		}
	}
	if linkA == nil || !linkA.OutOfSync || linkA.PendingRemovalsRunning != 1 || linkA.PendingRemovals != 0 {
		t.Fatalf("expected roomA grpA link out_of_sync with 1 pending running removal and 0 idle removals, got %+v", linkA)
	}

	// Explicit SyncWorkroomGroup with ForceRemoveRunning=true removes running `alice` and clears OutOfSync!
	forceRes, err := env.mgr.SyncWorkroomGroup(ctx, protocol.SyncWorkroomGroupRequest{
		RoomID:             roomARes.Workroom.ID,
		GroupID:            grpA.Group.ID,
		ApplyRemovals:      true,
		ForceRemoveRunning: true,
		NotifyLead:         &notifyFalse,
	})
	if err != nil {
		t.Fatalf("SyncWorkroomGroup(force): %v", err)
	}
	if len(forceRes.Report.Removed) != 1 || forceRes.Report.Removed[0] != "alice" {
		t.Fatalf("expected alice removed with force_remove_running=true, got %+v", forceRes.Report)
	}
	for _, lg := range forceRes.Workroom.LinkedGroups {
		if lg.GroupID == grpA.Group.ID && lg.OutOfSync {
			t.Fatalf("expected grpA link to be in sync after force removal, got %+v", lg)
		}
	}

	// Check roomManual (manual): zero mutation, OutOfSync=true, PendingAdditions=2 (bob, carol),
	// PendingRemovals=3 (shared, alice, local-ok; NOT solo!).
	gotManual, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomManualRes.Workroom.ID})
	if err != nil {
		t.Fatalf("GetWorkroom roomManual: %v", err)
	}
	if len(gotManual.Workroom.LinkedGroups) != 1 {
		t.Fatalf("expected 1 linked group on manual room, got %+v", gotManual.Workroom.LinkedGroups)
	}
	lgM := gotManual.Workroom.LinkedGroups[0]
	if !lgM.OutOfSync || lgM.PendingAdditions != 2 || lgM.PendingRemovals != 3 {
		t.Fatalf("expected manual room out_of_sync=true add=2 rem=3 (excluding solo!), got %+v", lgM)
	}

	// Check roomArch (archived): NOT auto-synced!
	if _, syncedArch := updRes.RoomReports[roomArchRes.Workroom.ID]; syncedArch {
		t.Fatalf("archived room must NOT be auto-synced")
	}

	// Capacity limit test: fill a room to MaxMembersPerWorkroom (16) and verify overflow -> skipped_capacity.
	for i := 1; i <= 18; i++ {
		env.createCoworker(t, "", fmt.Sprintf("cap-%02d", i), fmt.Sprintf("Cap %02d", i), true)
	}
	capMembers := make([]protocol.WorkroomMemberInviteSpec, 0, 15)
	for i := 1; i <= 15; i++ {
		capMembers = append(capMembers, protocol.WorkroomMemberInviteSpec{CoworkerID: fmt.Sprintf("cap-%02d", i)})
	}
	capRoom, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:   "Cap Room",
		Members: capMembers,
	})
	if err != nil {
		t.Fatalf("CreateWorkroom capRoom: %v", err)
	}
	capGrp, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Overflow Group",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "cap-16"},
			{CoworkerID: "cap-17"},
			{CoworkerID: "cap-18"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup capGrp: %v", err)
	}
	capImp, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     capRoom.Workroom.ID,
		GroupID:    capGrp.Group.ID,
		NotifyLead: &notifyFalse,
	})
	if err != nil {
		t.Fatalf("ImportGroupToWorkroom capRoom: %v", err)
	}
	if len(capImp.Report.Added) != 1 || capImp.Report.Added[0] != "cap-16" || len(capImp.Report.SkippedCapacity) != 2 {
		t.Fatalf("expected 1 added + 2 skipped_capacity at limit 16, got %+v", capImp.Report)
	}
}

func TestCoworkerGroups_ZeroStormLeadWakeupAndRosterDelta(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "dev", "Dev", true)
	for i := 1; i <= 5; i++ {
		env.createCoworker(t, "", fmt.Sprintf("new-%d", i), fmt.Sprintf("New %d", i), true)
	}

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Delta Room",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Bootstrap `dev` via an initial owner message so dev has an active session and seen_roster_rev = 1.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Bootstrap dev",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage bootstrap dev: %v", err)
	}
	firstCall := env.rt.WaitForCall(t, 3*time.Second)
	if firstCall.Kind != "create" {
		t.Fatalf("expected initial create call for dev, got %+v", firstCall)
	}
	devKey := runtime.SessionKey{AgentType: firstCall.AgentType, SessionID: firstCall.SessionID}
	waitUntil(t, 2*time.Second, "dev session recorded", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SessionID == firstCall.SessionID && m.SeenRosterRev == 1
	})
	if _, err := env.mgr.SendFromCoworker(ctx, roomID, "dev", []string{"owner"}, MessageKindMessage, "Ready!", 0); err != nil {
		t.Fatalf("SendFromCoworker(dev->owner): %v", err)
	}
	env.rt.EmitTurnFinished(devKey, nil)
	waitUntil(t, 2*time.Second, "dev idle after bootstrap", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SessionID != "" && m.Status == MemberStatusIdle && m.SeenRosterRev == 1
	})

	// Test NotifyLead=false first (single invite -> 0 wakeups!).
	env.createCoworker(t, "", "quiet-dev", "Quiet Dev", true)
	notifyFalse := false
	if _, err := env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "quiet-dev",
		NotifyLead: &notifyFalse,
	}); err != nil {
		t.Fatalf("InviteWorkroomMember(notify_lead=false): %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	if env.rt.CallCount() != 1 {
		t.Fatalf("notify_lead=false must wake 0 members, got %d total calls", env.rt.CallCount())
	}

	// Create a 5-member group and import into room with NotifyLead=true ->
	// must emit 1 merged system_notice, bump roster_rev once, wake ONLY Lead (NOT dev, NOT new-1..5),
	// and NOT increment autonomous_turns_since_owner!
	grpRes, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Five Pack",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "new-1"},
			{CoworkerID: "new-2"},
			{CoworkerID: "new-3"},
			{CoworkerID: "new-4"},
			{CoworkerID: "new-5"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}
	notifyTrue := true
	if _, err := env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
		RoomID:     roomID,
		GroupID:    grpRes.Group.ID,
		NotifyLead: &notifyTrue,
	}); err != nil {
		t.Fatalf("ImportGroupToWorkroom: %v", err)
	}

	// Lead should receive exactly 1 gentle wakeup call!
	leadCall := env.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(leadCall.Prompt, "new-1") || !strings.Contains(leadCall.Prompt, "Five Pack") {
		t.Fatalf("expected Lead wakeup prompt to mention Five Pack and new-1, got:\n%s", leadCall.Prompt)
	}
	leadKey := runtime.SessionKey{AgentType: leadCall.AgentType, SessionID: leadCall.SessionID}
	waitUntil(t, 2*time.Second, "lead session recorded", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "lead")
		return err == nil && m.SessionID == leadCall.SessionID
	})
	if err := env.mgr.MarkCoworkerIdle(roomID, "lead"); err != nil {
		t.Fatalf("MarkCoworkerIdle(lead): %v", err)
	}
	env.rt.EmitTurnFinished(leadKey, nil)

	// Give dispatcher a brief moment and verify NO other member was woken!
	time.Sleep(120 * time.Millisecond)
	if env.rt.CallCount() != 2 {
		t.Fatalf("expected exactly 2 runtime calls (bootstrap dev + 1 Lead wakeup), got %d", env.rt.CallCount())
	}

	gotRoom, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomID})
	if err != nil {
		t.Fatalf("GetWorkroom: %v", err)
	}
	if gotRoom.Workroom.RosterRev != 3 {
		t.Fatalf("expected roster_rev=3 after quiet invite + batch import, got %d", gotRoom.Workroom.RosterRev)
	}
	if gotRoom.Workroom.AutonomousTurnsSinceOwner != 0 {
		t.Fatalf("Lead gentle wakeup must NOT consume autonomous_turns_since_owner, got %d", gotRoom.Workroom.AutonomousTurnsSinceOwner)
	}
	// Verify exactly 1 merged system_notice with structured Meta for group import!
	noticeCount := 0
	for _, msg := range gotRoom.Messages {
		if msg.Kind == MessageKindSystemNotice && msg.Meta != nil && msg.Meta.RosterEventKind == RosterEventKindGroupImported {
			noticeCount++
			if msg.Meta.RosterRev != 3 || msg.Meta.GroupID != grpRes.Group.ID || len(msg.Meta.AddedMembers) != 5 {
				t.Fatalf("unexpected roster system_notice meta: %+v", msg.Meta)
			}
		}
	}
	if noticeCount != 1 {
		t.Fatalf("expected exactly 1 merged group_imported system_notice, got %d", noticeCount)
	}

	// Now test `[Workroom Org Update (rev 1 -> 2)]` piggybacking on `dev`'s next turn:
	// First simulate SendPrompt FAILURE -> seen_roster_rev MUST NOT advance!
	env.rt.mu.Lock()
	env.rt.failNextSend = &protocol.RPCError{Code: protocol.ErrInternal, Message: "transient send failure"}
	env.rt.mu.Unlock()

	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "First attempt (will fail send)",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage fail-send: %v", err)
	}
	waitUntil(t, 2*time.Second, "dev error after failed send", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.Status == MemberStatusError
	})
	// Drain Lead's error-escalation notification caused by dev's transient failure.
	errNotifyLeadCall := env.rt.WaitForCall(t, 2*time.Second)
	if errNotifyLeadCall.SessionID != leadKey.SessionID {
		t.Fatalf("expected error notification call for lead (%s), got %+v", leadKey.SessionID, errNotifyLeadCall)
	}
	_ = env.mgr.MarkCoworkerIdle(roomID, "lead")
	env.rt.EmitTurnFinished(leadKey, nil)
	devAfterFail, err := env.store.GetWorkroomMember(roomID, "dev")
	if err != nil {
		t.Fatalf("GetWorkroomMember dev after fail: %v", err)
	}
	if devAfterFail.SeenRosterRev != 1 {
		t.Fatalf("seen_roster_rev must NOT advance when SendPrompt fails, got %d", devAfterFail.SeenRosterRev)
	}

	// Next message to dev succeeds -> MUST include `[Workroom Org Update (rev 1 -> 2)]` BEFORE `[Workroom Inbox]`,
	// be <= 1024B, AND advance seen_roster_rev to 2!
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Second attempt (succeeds)",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage succeed-send: %v", err)
	}
	deltaCall := env.rt.WaitForCall(t, 3*time.Second)
	deltaIdx := strings.Index(deltaCall.Prompt, "[Workroom Org Update (rev 1 -> 3)]")
	inboxIdx := strings.Index(deltaCall.Prompt, "[Workroom Inbox")
	if deltaIdx < 0 || inboxIdx < 0 || deltaIdx >= inboxIdx {
		t.Fatalf("expected [Workroom Org Update (rev 1 -> 3)] before [Workroom Inbox], got:\n%s", deltaCall.Prompt)
	}
	deltaBlock := deltaCall.Prompt[deltaIdx:inboxIdx]
	if len(deltaBlock) > MaxRosterDeltaBytes+16 {
		t.Fatalf("roster delta block exceeded cap (%d bytes):\n%s", len(deltaBlock), deltaBlock)
	}
	waitUntil(t, 2*time.Second, "dev seen_roster_rev advanced to 3", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SeenRosterRev == 3
	})
	if _, err := env.mgr.SendFromCoworker(ctx, roomID, "dev", []string{"owner"}, MessageKindMessage, "Got org update", 0); err != nil {
		t.Fatalf("SendFromCoworker(dev 2): %v", err)
	}
	env.rt.EmitTurnFinished(devKey, nil)
	waitUntil(t, 2*time.Second, "dev idle after delta turn", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SeenRosterRev == 3 && m.Status == MemberStatusIdle
	})

	// Third message to dev -> no further org changes, so prompt MUST NOT repeat `[Workroom Org Update]`.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Third message (no delta)",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage third: %v", err)
	}
	noDeltaCall := env.rt.WaitForCall(t, 3*time.Second)
	if strings.Contains(noDeltaCall.Prompt, "[Workroom Org Update") {
		t.Fatalf("expected no repeated [Workroom Org Update] after seen_roster_rev caught up:\n%s", noDeltaCall.Prompt)
	}
	_ = env.mgr.MarkCoworkerIdle(roomID, "dev")
	env.rt.EmitTurnFinished(devKey, nil)

	// Verify workroom_roster_events pruning to <= 32 rows across 40 events.
	var lastRev int64
	for i := 0; i < 40; i++ {
		rev, err := env.store.RecordRosterEvent(roomID, RosterEventKindMemberJoined, RosterEventPayload{
			AddedMembers: []string{fmt.Sprintf("u%d", i)},
		})
		if err != nil {
			t.Fatalf("RecordRosterEvent #%d: %v", i, err)
		}
		lastRev = rev
	}
	events, truncated, err := env.store.ListRosterEventsAfter(roomID, 1, lastRev)
	if err != nil {
		t.Fatalf("ListRosterEventsAfter: %v", err)
	}
	if len(events) != MaxRosterEventsPerWorkroom || !truncated {
		t.Fatalf("expected pruned count=%d truncated=true, got count=%d truncated=%v", MaxRosterEventsPerWorkroom, len(events), truncated)
	}
}

func TestCoworkerGroups_UDSRosterReadOnlyOnly(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "dev", "Dev", true)

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "UDS Roster Room",
		Charter:        "Read-only roster check",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomToken, err := env.store.GetWorkroomToken(roomRes.Workroom.ID)
	if err != nil {
		t.Fatalf("GetWorkroomToken: %v", err)
	}
	devToken := DeriveMemberToken(roomToken, "dev")

	srv := NewUDSServer(filepath.Join(t.TempDir(), "cw.sock"), env.mgr)
	handler := srv.Handler()

	// 1. Unauthenticated POST request rejected with 401.
	reqUnauth := httptest.NewRequest(http.MethodPost, "/v1/coworker/roster", strings.NewReader(`{}`))
	recUnauth := httptest.NewRecorder()
	handler.ServeHTTP(recUnauth, reqUnauth)
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated roster, got %d", recUnauth.Code)
	}

	// 2. Non-POST methods rejected with 405 Method Not Allowed (consistent with UDS auth contract).
	reqGet := httptest.NewRequest(http.MethodGet, "/v1/coworker/roster", nil)
	reqGet.Header.Set(HeaderRoomID, roomRes.Workroom.ID)
	reqGet.Header.Set(HeaderCoworkerID, "dev")
	reqGet.Header.Set(HeaderRoomToken, devToken)
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET /v1/coworker/roster, got %d", recGet.Code)
	}

	// 3. Authenticated POST returns strictly read-only room_id, roster_rev, lead_coworker_id, charter, members.
	reqPost := httptest.NewRequest(http.MethodPost, "/v1/coworker/roster", strings.NewReader(`{}`))
	reqPost.Header.Set(HeaderRoomID, roomRes.Workroom.ID)
	reqPost.Header.Set(HeaderCoworkerID, "dev")
	reqPost.Header.Set(HeaderRoomToken, devToken)
	recPost := httptest.NewRecorder()
	handler.ServeHTTP(recPost, reqPost)
	if recPost.Code != http.StatusOK {
		t.Fatalf("expected 200 for POST /v1/coworker/roster, got %d (%s)", recPost.Code, recPost.Body.String())
	}
	var payload struct {
		OK             bool                      `json:"ok"`
		RoomID         string                    `json:"room_id"`
		RosterRev      int64                     `json:"roster_rev"`
		LeadCoworkerID string                    `json:"lead_coworker_id"`
		Charter        string                    `json:"charter"`
		Members        []protocol.WorkroomMember `json:"members"`
	}
	if err := json.Unmarshal(recPost.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal roster response: %v", err)
	}
	if !payload.OK || payload.RoomID != roomRes.Workroom.ID || payload.RosterRev != 1 || payload.LeadCoworkerID != "lead" || payload.Charter != "Read-only roster check" || len(payload.Members) != 2 {
		t.Fatalf("unexpected UDS roster response: %+v", payload)
	}

	// 4. Zero Group/Lead-transfer write endpoints exist on UDS; /v1/coworker/members
	// is strictly Lead-only (403 for non-Lead members).
	for _, forbiddenPath := range []string{"/v1/coworker/groups", "/v1/coworker/lead"} {
		req := httptest.NewRequest(http.MethodPost, forbiddenPath, strings.NewReader(`{}`))
		req.Header.Set(HeaderRoomID, roomRes.Workroom.ID)
		req.Header.Set(HeaderCoworkerID, "lead")
		req.Header.Set(HeaderRoomToken, DeriveMemberToken(roomToken, "lead"))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("forbidden UDS path %s should return 404, got %d", forbiddenPath, rec.Code)
		}
	}
	nonLeadMembersReq := httptest.NewRequest(http.MethodPost, "/v1/coworker/members", strings.NewReader(`{"action":"spawn","id":"tmp"}`))
	nonLeadMembersReq.Header.Set(HeaderRoomID, roomRes.Workroom.ID)
	nonLeadMembersReq.Header.Set(HeaderCoworkerID, "dev")
	nonLeadMembersReq.Header.Set(HeaderRoomToken, devToken)
	nonLeadMembersRec := httptest.NewRecorder()
	handler.ServeHTTP(nonLeadMembersRec, nonLeadMembersReq)
	if nonLeadMembersRec.Code != http.StatusForbidden {
		t.Fatalf("non-lead POST /v1/coworker/members should return 403, got %d (%s)", nonLeadMembersRec.Code, nonLeadMembersRec.Body.String())
	}
}

func TestCoworkerGroups_WaitingInputAndInFlightProtectedFromRemoval(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	env.createCoworker(t, "", "lead", "Lead", true)
	env.createCoworker(t, "", "waiter", "Waiter", true)
	env.createCoworker(t, "", "inflight", "InFlight", true)

	grp, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Active Guard Squad",
		DefaultLeadID: "lead",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "lead", DefaultAccess: "rw"},
			{CoworkerID: "waiter", DefaultAccess: "rw"},
			{CoworkerID: "inflight", DefaultAccess: "rw"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Active Guard Room",
		LinkedGroups: []protocol.WorkroomLinkedGroupSpec{
			{GroupID: grp.Group.ID, SyncMode: GroupSyncModeAuto},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Put `waiter` into DB `waiting_input` status, and leave `inflight` as DB `idle`
	// while setting its in-memory turn state `inFlight=true` (microsecond pre-DB window).
	waitingStatus := MemberStatusWaitingInput
	if _, err := env.store.UpdateWorkroomMember(roomID, "waiter", MemberPatch{Status: &waitingStatus}); err != nil {
		t.Fatalf("UpdateWorkroomMember(waiter waiting_input): %v", err)
	}
	env.mgr.mu.Lock()
	env.mgr.ensureMemberStateLocked(memberKey{roomID: roomID, coworkerID: "inflight"}).inFlight = true
	env.mgr.mu.Unlock()

	// Remove both `waiter` and `inflight` from the group -> auto-sync MUST protect BOTH!
	leadOnly := []protocol.CoworkerGroupMemberSpec{{CoworkerID: "lead", DefaultAccess: "rw"}}
	updRes, err := env.mgr.UpdateCoworkerGroup(ctx, protocol.UpdateCoworkerGroupRequest{
		GroupID: grp.Group.ID,
		Members: &leadOnly,
	})
	if err != nil {
		t.Fatalf("UpdateCoworkerGroup: %v", err)
	}
	rep, ok := updRes.RoomReports[roomID]
	if !ok {
		t.Fatalf("expected auto-sync report for room %s", roomID)
	}
	if len(rep.Removed) != 0 {
		t.Fatalf("auto-sync must NOT kill waiting_input or inFlight members, got removed=%v", rep.Removed)
	}
	if len(rep.PendingRemovalsRunning) != 2 {
		t.Fatalf("expected both waiter and inflight in PendingRemovalsRunning, got %+v", rep.PendingRemovalsRunning)
	}

	// Verify hydrateLinkedGroupsBatch counts DB `waiting_input` in PendingRemovalsRunning (NOT idle PendingRemovals).
	gotRoom, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomID})
	if err != nil {
		t.Fatalf("GetWorkroom: %v", err)
	}
	if len(gotRoom.Workroom.LinkedGroups) != 1 {
		t.Fatalf("expected 1 linked group, got %+v", gotRoom.Workroom.LinkedGroups)
	}
	lg := gotRoom.Workroom.LinkedGroups[0]
	if !lg.OutOfSync || lg.PendingRemovalsRunning != 1 {
		t.Fatalf("expected OutOfSync=true and PendingRemovalsRunning=1 for waiting_input member, got %+v", lg)
	}

	// Clear inFlight on `inflight` while keeping `waiter` in `waiting_input`.
	// SyncWorkroomGroup with ForceRemoveRunning=false removes idle `inflight` but STILL protects `waiter`!
	env.mgr.mu.Lock()
	env.mgr.ensureMemberStateLocked(memberKey{roomID: roomID, coworkerID: "inflight"}).inFlight = false
	env.mgr.mu.Unlock()

	notifyFalse := false
	syncNoForce, err := env.mgr.SyncWorkroomGroup(ctx, protocol.SyncWorkroomGroupRequest{
		RoomID:             roomID,
		GroupID:            grp.Group.ID,
		ApplyRemovals:      true,
		ForceRemoveRunning: false,
		NotifyLead:         &notifyFalse,
	})
	if err != nil {
		t.Fatalf("SyncWorkroomGroup(force=false): %v", err)
	}
	if len(syncNoForce.Report.Removed) != 1 || syncNoForce.Report.Removed[0] != "inflight" {
		t.Fatalf("expected only idle inflight removed, got %+v", syncNoForce.Report)
	}
	if len(syncNoForce.Report.PendingRemovalsRunning) != 1 || syncNoForce.Report.PendingRemovalsRunning[0] != "waiter" {
		t.Fatalf("expected waiting_input waiter still protected in PendingRemovalsRunning, got %+v", syncNoForce.Report)
	}

	// Only explicit ForceRemoveRunning=true removes the waiting_input member and clears OutOfSync!
	syncForce, err := env.mgr.SyncWorkroomGroup(ctx, protocol.SyncWorkroomGroupRequest{
		RoomID:             roomID,
		GroupID:            grp.Group.ID,
		ApplyRemovals:      true,
		ForceRemoveRunning: true,
		NotifyLead:         &notifyFalse,
	})
	if err != nil {
		t.Fatalf("SyncWorkroomGroup(force=true): %v", err)
	}
	if len(syncForce.Report.Removed) != 1 || syncForce.Report.Removed[0] != "waiter" {
		t.Fatalf("expected waiter removed with force_remove_running=true, got %+v", syncForce.Report)
	}
	if len(syncForce.Workroom.LinkedGroups) != 1 || syncForce.Workroom.LinkedGroups[0].OutOfSync {
		t.Fatalf("expected link in sync after forced removal, got %+v", syncForce.Workroom.LinkedGroups)
	}
}

func TestCoworkerGroups_ConcurrentSyncAndInviteCapAndRace(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Create 26 global coworkers (> MaxMembersPerWorkroom=16).
	for i := 1; i <= 26; i++ {
		env.createCoworker(t, "", fmt.Sprintf("cc-%02d", i), fmt.Sprintf("CC %02d", i), true)
	}

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Concurrency Stress Room",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "cc-01"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Build two overlapping groups of 10 members each + 6 direct invites -> 25 concurrent additions competing for 15 free slots.
	grp1Members := make([]protocol.CoworkerGroupMemberSpec, 0, 10)
	for i := 2; i <= 11; i++ {
		grp1Members = append(grp1Members, protocol.CoworkerGroupMemberSpec{CoworkerID: fmt.Sprintf("cc-%02d", i)})
	}
	grp2Members := make([]protocol.CoworkerGroupMemberSpec, 0, 10)
	for i := 10; i <= 19; i++ {
		grp2Members = append(grp2Members, protocol.CoworkerGroupMemberSpec{CoworkerID: fmt.Sprintf("cc-%02d", i)})
	}

	grp1, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:    "Concurrent Group 1",
		Members: grp1Members,
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup 1: %v", err)
	}
	grp2, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:    "Concurrent Group 2",
		Members: grp2Members,
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup 2: %v", err)
	}

	notifyFalse := false
	var wg sync.WaitGroup
	// Goroutine 1 & 2: concurrent ImportGroupToWorkroom + SyncWorkroomGroup on grp1 & grp2.
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
			RoomID:     roomID,
			GroupID:    grp1.Group.ID,
			SyncMode:   GroupSyncModeAuto,
			NotifyLead: &notifyFalse,
		})
		_, _ = env.mgr.SyncWorkroomGroup(ctx, protocol.SyncWorkroomGroupRequest{
			RoomID:        roomID,
			GroupID:       grp1.Group.ID,
			ApplyRemovals: false,
			NotifyLead:    &notifyFalse,
		})
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = env.mgr.ImportGroupToWorkroom(ctx, protocol.ImportGroupToWorkroomRequest{
			RoomID:     roomID,
			GroupID:    grp2.Group.ID,
			SyncMode:   GroupSyncModeAuto,
			NotifyLead: &notifyFalse,
		})
		_, _ = env.mgr.SyncWorkroomGroup(ctx, protocol.SyncWorkroomGroupRequest{
			RoomID:        roomID,
			GroupID:       grp2.Group.ID,
			ApplyRemovals: false,
			NotifyLead:    &notifyFalse,
		})
	}()
	// Goroutine 3: concurrent UpdateCoworkerGroup (auto-sync propagation).
	wg.Add(1)
	go func() {
		defer wg.Done()
		updated := append([]protocol.CoworkerGroupMemberSpec{}, grp1Members...)
		updated = append(updated, protocol.CoworkerGroupMemberSpec{CoworkerID: "cc-20"})
		_, _ = env.mgr.UpdateCoworkerGroup(ctx, protocol.UpdateCoworkerGroupRequest{
			GroupID: grp1.Group.ID,
			Members: &updated,
		})
	}()
	// Goroutines 4..9: concurrent InviteWorkroomMember for cc-21..cc-26.
	for i := 21; i <= 26; i++ {
		cid := fmt.Sprintf("cc-%02d", i)
		wg.Add(1)
		go func(coworkerID string) {
			defer wg.Done()
			_, _ = env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
				RoomID:     roomID,
				CoworkerID: coworkerID,
				NotifyLead: &notifyFalse,
			})
		}(cid)
	}

	doneCh := make(chan struct{})
	go func() {
		wg.Wait()
		close(doneCh)
	}()
	select {
	case <-doneCh:
	case <-ctx.Done():
		t.Fatalf("concurrent group sync + invite deadlocked: %v", ctx.Err())
	}

	got, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomID})
	if err != nil {
		t.Fatalf("GetWorkroom after stress: %v", err)
	}
	if len(got.Workroom.Members) > MaxMembersPerWorkroom {
		t.Fatalf("workroom exceeded MaxMembersPerWorkroom (%d): got %d members", MaxMembersPerWorkroom, len(got.Workroom.Members))
	}
	if len(got.Workroom.Members) != MaxMembersPerWorkroom {
		t.Fatalf("expected room to fill exactly to %d under 26 concurrent candidates, got %d", MaxMembersPerWorkroom, len(got.Workroom.Members))
	}

	// Direct Store.AddWorkroomMember on a full (16-member) room must fail atomically with ErrInvalidInput.
	env.createCoworker(t, "", "cc-overflow", "Overflow", true)
	if _, err := env.store.AddWorkroomMember(protocol.WorkroomMember{
		RoomID:      roomID,
		CoworkerID:  "cc-overflow",
		DisplayName: "Overflow",
		Status:      MemberStatusIdle,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected Store.AddWorkroomMember to enforce MaxMembersPerWorkroom with ErrInvalidInput, got %v", err)
	}
}
