package coworker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func waitForRecordedCalls(t *testing.T, rt *mockRuntimeBridge, want int) []recordedPromptCall {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rt.mu.Lock()
		n := len(rt.calls)
		if n >= want {
			out := make([]recordedPromptCall, n)
			copy(out, rt.calls)
			rt.mu.Unlock()
			return out
		}
		rt.mu.Unlock()
		time.Sleep(15 * time.Millisecond)
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	t.Fatalf("timed out waiting for %d runtime calls; got %d", want, len(rt.calls))
	return nil
}

func waitForSettingsMemberStatus(t *testing.T, st *Store, roomID, coworkerID, want string) protocol.WorkroomMember {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mem, err := st.GetWorkroomMember(roomID, coworkerID)
		if err == nil && mem.Status == want {
			return mem
		}
		time.Sleep(15 * time.Millisecond)
	}
	mem, err := st.GetWorkroomMember(roomID, coworkerID)
	t.Fatalf("timed out waiting for member %s status=%s (got status=%q err=%v)", coworkerID, want, mem.Status, err)
	return protocol.WorkroomMember{}
}

func setTestManagerReadOnly(mgr *Manager, ro bool) {
	mgr.mu.Lock()
	mgr.readOnly = ro
	mgr.mu.Unlock()
}

func TestUpdateWorkroom_ZeroPathBindWorkspaceResetsSessionAndGetsNewCWDAndPreamble(t *testing.T) {
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	repoDir := filepath.Join(env.wsDir, "app-repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repoDir: %v", err)
	}

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "dev",
		Name:        "Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Dev\nFull-stack engineer.",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:      "Scratch To Bound",
		Workspaces: []protocol.WorkroomWorkspaceMount{},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := created.Workroom.ID

	// Turn 1 in 0-workspace scratch room.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Hello in scratch mode",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage 1: %v", err)
	}
	calls := waitForRecordedCalls(t, env.rt.mockRuntimeBridge, 1)
	if calls[0].Kind != "create" {
		t.Fatalf("expected turn 1 to create session, got %q", calls[0].Kind)
	}
	expectedScratch := filepath.Join(env.tmp, "workrooms", roomID, "scratch")
	if !samePathFold(calls[0].ProjectPath, expectedScratch) {
		t.Fatalf("expected turn 1 cwd=%q, got %q", expectedScratch, calls[0].ProjectPath)
	}
	// Complete turn 1 so dev sits idle with an active SessionID.
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: "codex", SessionID: calls[0].SessionID}, nil)
	memAfterTurn1 := waitForSettingsMemberStatus(t, env.store, roomID, "dev", MemberStatusIdle)
	if memAfterTurn1.SessionID == "" {
		t.Fatalf("expected active SessionID after turn 1")
	}

	// Bind a real workspace via UpdateWorkroom (omitting IsPrimary -> index 0 auto-becomes primary).
	mounts := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-app", Path: repoDir, Label: "App", Access: WorkspaceAccessRW, IsPrimary: false},
	}
	upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &mounts,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom bind workspace: %v", err)
	}
	if len(upd.Workroom.Workspaces) != 1 || !upd.Workroom.Workspaces[0].IsPrimary {
		t.Fatalf("expected index 0 auto-promoted to primary, got %+v", upd.Workroom.Workspaces)
	}
	if len(upd.ResetMembers) != 1 || upd.ResetMembers[0] != "dev" {
		t.Fatalf("expected ResetMembers=[dev], got %+v", upd.ResetMembers)
	}
	if upd.Workroom.Members[0].SessionID != "" {
		t.Fatalf("expected dev SessionID cleared after reset, got %q", upd.Workroom.Members[0].SessionID)
	}

	// Verify structured system_notice with RosterEventKindWorkspacesUpdated was appended.
	roomDetail, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomID, Scope: "all"})
	if err != nil {
		t.Fatalf("GetWorkroom: %v", err)
	}
	foundNotice := false
	for _, msg := range roomDetail.Messages {
		if msg.Kind == MessageKindSystemNotice && msg.Meta != nil && msg.Meta.RosterEventKind == RosterEventKindWorkspacesUpdated {
			foundNotice = true
			break
		}
	}
	if !foundNotice {
		t.Fatalf("expected system_notice with roster_event_kind=%q, got messages=%+v", RosterEventKindWorkspacesUpdated, roomDetail.Messages)
	}

	// Turn 2 must cold-start a fresh CLI session with the new repoDir cwd and updated preamble.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Now inspect the bound repo",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage 2: %v", err)
	}
	calls2 := waitForRecordedCalls(t, env.rt.mockRuntimeBridge, 2)
	if calls2[1].Kind != "create" {
		t.Fatalf("expected turn 2 to cold-start a new session after reset, got %q", calls2[1].Kind)
	}
	if !sameResolvedPath(calls2[1].ProjectPath, repoDir) {
		t.Fatalf("expected turn 2 cwd=%q, got %q", repoDir, calls2[1].ProjectPath)
	}
	resolvedRepoDir := repoDir
	if r, rerr := filepath.EvalSymlinks(repoDir); rerr == nil {
		resolvedRepoDir = filepath.Clean(r)
	}
	if !strings.Contains(calls2[1].Prompt, "## Mounted Workspaces") || !strings.Contains(calls2[1].Prompt, resolvedRepoDir) {
		t.Fatalf("expected turn 2 preamble to include updated Mounted Workspaces with %q; prompt:\n%s", resolvedRepoDir, calls2[1].Prompt)
	}
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: "codex", SessionID: calls2[1].SessionID}, nil)
	waitForSettingsMemberStatus(t, env.store, roomID, "dev", MemberStatusIdle)
}

func TestUpdateWorkroom_UnbindPrunesOrphanAccessTightensRWToROAndCleansOnlyManagedWorktree(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available in PATH")
	}
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	nativeRepo := filepath.Join(env.wsDir, "native-repo")
	wtRepo := filepath.Join(env.wsDir, "wt-repo")
	initTestGitRepo(t, nativeRepo)
	initTestGitRepo(t, wtRepo)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "dev",
		Name:        "Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Dev",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Multi Workspace",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-native", Path: nativeRepo, Access: WorkspaceAccessRW, IsPrimary: true},
			{
				ID:     "ws-wt",
				Path:   wtRepo,
				Access: WorkspaceAccessRW,
				GitWorktree: &protocol.WorkroomGitWorktree{
					Enabled: true,
				},
			},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{
				CoworkerID: "dev",
				WorkspaceAccess: map[string]string{
					"ws-native": WorkspaceAccessRW,
					"ws-wt":     WorkspaceAccessRW,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := created.Workroom.ID
	managedWTPath := created.Workroom.Workspaces[1].GitWorktree.WorktreePath
	if managedWTPath == "" {
		t.Fatalf("expected managed worktree path to be populated")
	}
	if _, err := os.Stat(managedWTPath); err != nil {
		t.Fatalf("expected managed worktree dir to exist: %v", err)
	}

	// Start a session so dev has an active SessionID.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Start session",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage: %v", err)
	}
	calls := waitForRecordedCalls(t, env.rt.mockRuntimeBridge, 1)
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: "codex", SessionID: calls[0].SessionID}, nil)
	waitForSettingsMemberStatus(t, env.store, roomID, "dev", MemberStatusIdle)

	// Attempting to swap the repo path, branch, or base_ref of an active managed git worktree mount in place must fail closed with ErrInvalidInput (C2).
	swapMounts := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-native", Path: nativeRepo, Access: WorkspaceAccessRW, IsPrimary: true},
		{ID: "ws-wt", Path: nativeRepo, Access: WorkspaceAccessRW, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &swapMounts,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when swapping repo path of active worktree mount in place, got %v", err)
	}
	swapBranch := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-native", Path: nativeRepo, Access: WorkspaceAccessRW, IsPrimary: true},
		{ID: "ws-wt", Path: wtRepo, Access: WorkspaceAccessRW, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true, Branch: "other/branch"}},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &swapBranch,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when changing branch of active worktree mount in place, got %v", err)
	}

	// Unbind ws-wt (with RemoveRemovedWorktrees=true) AND tighten ws-native from rw -> ro.
	nextMounts := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-native", Path: nativeRepo, Access: WorkspaceAccessRO, IsPrimary: true},
	}
	upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:                 roomID,
		Workspaces:             &nextMounts,
		RemoveRemovedWorktrees: true,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom unbind + tighten: %v", err)
	}
	if len(upd.ResetMembers) != 1 || upd.ResetMembers[0] != "dev" {
		t.Fatalf("expected ResetMembers=[dev], got %+v", upd.ResetMembers)
	}
	if len(upd.RemovedWorktrees) != 1 || !samePathFold(upd.RemovedWorktrees[0], managedWTPath) {
		t.Fatalf("expected RemovedWorktrees=[%q], got %+v", managedWTPath, upd.RemovedWorktrees)
	}
	if _, err := os.Stat(managedWTPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected managed worktree %q to be deleted, stat err=%v", managedWTPath, err)
	}
	// Verify native repo AND source repo of wt are completely untouched.
	if _, err := os.Stat(filepath.Join(nativeRepo, "README.md")); err != nil {
		t.Fatalf("nativeRepo must never be deleted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wtRepo, "README.md")); err != nil {
		t.Fatalf("source wtRepo must never be deleted: %v", err)
	}

	// Verify dev's workspace_access pruned orphan ws-wt and tightened ws-native rw -> ro.
	devMem := upd.Workroom.Members[0]
	if _, hasOrphan := devMem.WorkspaceAccess["ws-wt"]; hasOrphan {
		t.Fatalf("expected orphan mount ws-wt to be pruned, got %+v", devMem.WorkspaceAccess)
	}
	if devMem.WorkspaceAccess["ws-native"] != WorkspaceAccessRO {
		t.Fatalf("expected ws-native tightened to ro, got %+v", devMem.WorkspaceAccess)
	}

	// Now unbind ws-native too with RemoveRemovedWorktrees=true: nativeRepo MUST NEVER be deleted.
	emptyMounts := []protocol.WorkroomWorkspaceMount{}
	upd2, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:                 roomID,
		Workspaces:             &emptyMounts,
		RemoveRemovedWorktrees: true,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom unbind native: %v", err)
	}
	if len(upd2.RemovedWorktrees) != 0 {
		t.Fatalf("expected zero RemovedWorktrees for native mount, got %+v", upd2.RemovedWorktrees)
	}
	if _, err := os.Stat(filepath.Join(nativeRepo, "README.md")); err != nil {
		t.Fatalf("nativeRepo MUST NEVER be deleted on unbind: %v", err)
	}
	if len(upd2.Workroom.Members[0].WorkspaceAccess) != 0 {
		t.Fatalf("expected empty member workspace_access after unbinding all mounts, got %+v", upd2.Workroom.Members[0].WorkspaceAccess)
	}
}

func TestUpdateWorkroom_ValidationCharterTurnBoundsPrimariesAndFailClosed(t *testing.T) {
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	dirA := filepath.Join(env.wsDir, "a")
	dirB := filepath.Join(env.wsDir, "b")
	_ = os.MkdirAll(dirA, 0o755)
	_ = os.MkdirAll(dirB, 0o755)

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:              "Validation Room",
		MaxAutonomousTurns: 20,
		SoftEscalateTurns:  5,
		Workspaces:         []protocol.WorkroomWorkspaceMount{},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := created.Workroom.ID

	// Charter valid update & oversized rejection.
	validCharter := "Follow TDD strictly."
	if upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:  roomID,
		Charter: &validCharter,
	}); err != nil || upd.Workroom.Charter != validCharter {
		t.Fatalf("expected charter update to succeed, got upd=%+v err=%v", upd, err)
	}
	hugeCharter := strings.Repeat("x", MaxGroupCharterBytes+10)
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:  roomID,
		Charter: &hugeCharter,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for oversized charter, got %v", err)
	}

	// Turn bounds (H3): negative rejected; 0 preserves unlimited/disabled sentinel; soft > max rejected when max > 0; soft == max allowed.
	neg := -1
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             roomID,
		MaxAutonomousTurns: &neg,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for max=-1, got %v", err)
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:            roomID,
		SoftEscalateTurns: &neg,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for soft=-1, got %v", err)
	}
	zero := 0
	if upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:            roomID,
		SoftEscalateTurns: &zero,
	}); err != nil || upd.Workroom.SoftEscalateTurns != 0 {
		t.Fatalf("expected soft=0 (disabled) to succeed, got upd=%+v err=%v", upd, err)
	}
	if upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             roomID,
		MaxAutonomousTurns: &zero,
	}); err != nil || upd.Workroom.MaxAutonomousTurns != 0 {
		t.Fatalf("expected max=0 (unlimited) to succeed, got upd=%+v err=%v", upd, err)
	}
	// Restore non-zero bounds to verify merged soft > max rejection.
	initMax, initSoft := 20, 5
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             roomID,
		MaxAutonomousTurns: &initMax,
		SoftEscalateTurns:  &initSoft,
	}); err != nil {
		t.Fatalf("restore bounds: %v", err)
	}
	tooHighSoft := 25 // existing max is 20
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:            roomID,
		SoftEscalateTurns: &tooHighSoft,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for soft(25) > existing max(20), got %v", err)
	}
	tooLowMax := 3 // existing soft is 5
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             roomID,
		MaxAutonomousTurns: &tooLowMax,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for new max(3) < existing soft(5), got %v", err)
	}
	eq := 12
	if upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             roomID,
		MaxAutonomousTurns: &eq,
		SoftEscalateTurns:  &eq,
	}); err != nil || upd.Workroom.MaxAutonomousTurns != 12 || upd.Workroom.SoftEscalateTurns != 12 {
		t.Fatalf("expected soft==max==12 to succeed, got upd=%+v err=%v", upd, err)
	}

	// [H2] Path & mount-limit hardening: non-existent dir, regular file, internal workrooms dir, and >MaxWorkspacesPerWorkroom.
	missingDir := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-miss", Path: filepath.Join(env.wsDir, "does-not-exist"), Access: WorkspaceAccessRW, IsPrimary: true},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &missingDir,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-existent path, got %v", err)
	}
	regularFile := filepath.Join(env.wsDir, "plain.txt")
	_ = os.WriteFile(regularFile, []byte("hi"), 0o644)
	fileMount := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-file", Path: regularFile, Access: WorkspaceAccessRW, IsPrimary: true},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &fileMount,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-directory file path, got %v", err)
	}
	tooMany := make([]protocol.WorkroomWorkspaceMount, MaxWorkspacesPerWorkroom+1)
	for i := range tooMany {
		tooMany[i] = protocol.WorkroomWorkspaceMount{
			ID:     "ws-" + string(rune('a'+i)),
			Path:   dirA,
			Access: WorkspaceAccessRW,
		}
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &tooMany,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >MaxWorkspacesPerWorkroom mounts, got %v", err)
	}

	// Multiple primary mounts rejected.
	twoPrimaries := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-a", Path: dirA, Access: WorkspaceAccessRW, IsPrimary: true},
		{ID: "ws-b", Path: dirB, Access: WorkspaceAccessRW, IsPrimary: true},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &twoPrimaries,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >1 primary mounts, got %v", err)
	}

	// Read-only mode rejected.
	setTestManagerReadOnly(env.mgr, true)
	newTitle := "Blocked"
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID: roomID,
		Title:  &newTitle,
	}); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly in readonly mode, got %v", err)
	}
	setTestManagerReadOnly(env.mgr, false)

	// Archived room rejected.
	if _, err := env.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: roomID}); err != nil {
		t.Fatalf("ArchiveWorkroom: %v", err)
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID: roomID,
		Title:  &newTitle,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for archived room, got %v", err)
	}
}

func TestDeleteWorkroomRPC_ActiveAndArchivedWithManagedWorktreeSafetyAndEvents(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available in PATH")
	}
	ctx := context.Background()

	var (
		evMu          sync.Mutex
		deletedEvents []protocol.WorkroomDeletedEvent
		rosterEvents  int
	)
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		origOnEvent := mcfg.OnEvent
		mcfg.OnEvent = func(eventType string, payload any) {
			if origOnEvent != nil {
				origOnEvent(eventType, payload)
			}
			evMu.Lock()
			defer evMu.Unlock()
			switch eventType {
			case protocol.EventWorkroomDeleted:
				if ev, ok := payload.(protocol.WorkroomDeletedEvent); ok {
					deletedEvents = append(deletedEvents, ev)
				}
			case protocol.EventCoworkerRosterUpdated:
				rosterEvents++
			}
		}
	})

	nativeRepo := filepath.Join(env.wsDir, "del-native")
	wtRepo := filepath.Join(env.wsDir, "del-wt")
	initTestGitRepo(t, nativeRepo)
	initTestGitRepo(t, wtRepo)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "lead",
		Name:        "Lead",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionFullAccess},
		SoulMD:      "# Lead",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	// 1. Active room with native mount + managed worktree + needs_owner_attention + pending memory candidate.
	activeCreated, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Active Delete Me",
		LeadCoworkerID: "lead",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-native", Path: nativeRepo, Access: WorkspaceAccessRW, IsPrimary: true},
			{ID: "ws-wt", Path: wtRepo, Access: WorkspaceAccessRW, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom active: %v", err)
	}
	activeID := activeCreated.Workroom.ID
	activeWT := activeCreated.Workroom.Workspaces[1].GitWorktree.WorktreePath

	needsAttn := true
	if _, err := env.store.UpdateWorkroom(activeID, WorkroomPatch{NeedsOwnerAttention: &needsAttn}); err != nil {
		t.Fatalf("set needs_owner_attention: %v", err)
	}
	if _, err := env.store.CreateMemoryCandidate(protocol.MemoryCandidate{
		CoworkerID: "lead",
		ScopeRoot:  "",
		RoomID:     activeID,
		RoomTitle:  "Active Delete Me",
		EntryMD:    "- remember this",
		Status:     MemoryCandidateStatusPending,
	}); err != nil {
		t.Fatalf("CreateMemoryCandidate: %v", err)
	}
	if _, err := env.mgr.UpdateWorkroomMemory(ctx, protocol.UpdateWorkroomMemoryRequest{
		RoomID:    activeID,
		ContentMD: "# Room Memory\n",
	}); err != nil {
		t.Fatalf("UpdateWorkroomMemory: %v", err)
	}
	evMu.Lock()
	rosterEventsBefore := rosterEvents
	evMu.Unlock()

	// Read-only mode must block DeleteWorkroomRPC.
	setTestManagerReadOnly(env.mgr, true)
	if _, err := env.mgr.DeleteWorkroomRPC(ctx, protocol.DeleteWorkroomRequest{RoomID: activeID}); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly in readonly mode, got %v", err)
	}
	setTestManagerReadOnly(env.mgr, false)

	// Delete active room with RemoveWorktrees=true.
	delResp, err := env.mgr.DeleteWorkroomRPC(ctx, protocol.DeleteWorkroomRequest{
		RoomID:          activeID,
		RemoveWorktrees: true,
	})
	if err != nil {
		t.Fatalf("DeleteWorkroomRPC active: %v", err)
	}
	if !delResp.OK || delResp.RoomID != activeID {
		t.Fatalf("unexpected DeleteWorkroomRPC resp: %+v", delResp)
	}
	if len(delResp.RemovedWorktrees) != 1 || !samePathFold(delResp.RemovedWorktrees[0], activeWT) {
		t.Fatalf("expected RemovedWorktrees=[%q], got %+v", activeWT, delResp.RemovedWorktrees)
	}
	if _, err := os.Stat(activeWT); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected managed worktree %q removed, stat err=%v", activeWT, err)
	}
	if _, err := os.Stat(filepath.Join(nativeRepo, "README.md")); err != nil {
		t.Fatalf("nativeRepo MUST NEVER be deleted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wtRepo, "README.md")); err != nil {
		t.Fatalf("wtRepo source MUST NEVER be deleted: %v", err)
	}
	if _, err := env.store.GetWorkroom(activeID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected deleted room to return ErrNotFound, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(env.tmp, "workrooms", activeID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected room dir cleaned up, stat err=%v", err)
	}

	evMu.Lock()
	if len(deletedEvents) != 1 || deletedEvents[0].RoomID != activeID || deletedEvents[0].NeedsBossCount != 0 {
		t.Fatalf("expected EventWorkroomDeleted(room=%s, needs_boss=0), got %+v", activeID, deletedEvents)
	}
	if rosterEvents <= rosterEventsBefore {
		t.Fatalf("expected EventCoworkerRosterUpdated when pending candidates cascade-deleted")
	}
	evMu.Unlock()

	// Deleting again returns ErrNotFound.
	if _, err := env.mgr.DeleteWorkroomRPC(ctx, protocol.DeleteWorkroomRequest{RoomID: activeID}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}

	// 2. Archived room with RemoveWorktrees=false preserves managed worktree.
	archCreated, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Archived Delete Me",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-arch", Path: wtRepo, Access: WorkspaceAccessRW, IsPrimary: true, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom archived: %v", err)
	}
	archID := archCreated.Workroom.ID
	archWT := archCreated.Workroom.Workspaces[0].GitWorktree.WorktreePath
	if _, err := env.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: archID, RemoveWorktrees: false}); err != nil {
		t.Fatalf("ArchiveWorkroom: %v", err)
	}
	delArchResp, err := env.mgr.DeleteWorkroomRPC(ctx, protocol.DeleteWorkroomRequest{
		RoomID:          archID,
		RemoveWorktrees: false,
	})
	if err != nil {
		t.Fatalf("DeleteWorkroomRPC archived: %v", err)
	}
	if len(delArchResp.RemovedWorktrees) != 0 {
		t.Fatalf("expected zero RemovedWorktrees when RemoveWorktrees=false, got %+v", delArchResp.RemovedWorktrees)
	}
	if _, err := os.Stat(archWT); err != nil {
		t.Fatalf("expected managed worktree preserved when RemoveWorktrees=false, err=%v", err)
	}
	evMu.Lock()
	if len(deletedEvents) != 2 || deletedEvents[1].RoomID != archID {
		t.Fatalf("expected second EventWorkroomDeleted for archived room, got %+v", deletedEvents)
	}
	evMu.Unlock()
}

func TestDeleteWorkroomRPC_ConcurrentWithPostMessageSpawnAndUpdate_NoRaceOrDeadlock(t *testing.T) {
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "lead",
		Name:        "Lead",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionFullAccess},
		SoulMD:      "# Lead",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	const iterations = 20
	for iter := 0; iter < iterations; iter++ {
		allow := true
		created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
			Title:             "Race Room",
			LeadCoworkerID:    "lead",
			AllowLeadStaffing: &allow,
			Workspaces: []protocol.WorkroomWorkspaceMount{
				{ID: "ws-main", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true},
			},
			Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
		})
		if err != nil {
			t.Fatalf("iter %d CreateWorkroom: %v", iter, err)
		}
		roomID := created.Workroom.ID

		startCh := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(5)

		go func() {
			defer wg.Done()
			<-startCh
			_, _ = env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
				RoomID:     roomID,
				Recipients: []string{"lead"},
				BodyMD:     "concurrent post",
			})
		}()
		go func() {
			defer wg.Done()
			<-startCh
			_, _ = env.mgr.CoworkerMemberOp(ctx, roomID, "lead", CoworkerMemberActionInput{
				Action: "spawn",
				ID:     "helper-temp",
				Name:   "Temp Helper",
				Runtime: &protocol.CoworkerRuntimeSpec{
					CLI:   "codex",
					Model: "gpt-5",
				},
				CLIPermission: PermissionWorkspaceWrite,
				SoulMD:        "# Helper",
			})
		}()
		go func() {
			defer wg.Done()
			<-startCh
			title := "Updated Title"
			_, _ = env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
				RoomID: roomID,
				Title:  &title,
			})
		}()
		go func() {
			defer wg.Done()
			<-startCh
			_, _ = env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
				RoomID:          roomID,
				CoworkerID:      "lead",
				WorkspaceAccess: map[string]string{"ws-main": WorkspaceAccessRO},
			})
		}()
		var delErr error
		go func() {
			defer wg.Done()
			<-startCh
			_, delErr = env.mgr.DeleteWorkroomRPC(ctx, protocol.DeleteWorkroomRequest{
				RoomID: roomID,
			})
		}()

		close(startCh)
		wg.Wait()

		if delErr != nil {
			t.Fatalf("iter %d DeleteWorkroomRPC failed: %v", iter, delErr)
		}
		if _, err := env.store.GetWorkroom(roomID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("iter %d expected room gone after delete, got %v", iter, err)
		}
		if _, err := os.Stat(filepath.Join(env.tmp, "workrooms", roomID)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("iter %d expected no orphan room dir, stat err=%v", iter, err)
		}
		if _, err := os.Stat(filepath.Join(env.tmp, "workrooms", "_tokens", roomID+"__lead.tok")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("iter %d expected no orphan token file, stat err=%v", iter, err)
		}

		// [C1] Verify zero dead references leaked in in-memory maps after concurrent delete + spawn/post.
		env.mgr.mu.Lock()
		for mk := range env.mgr.members {
			if mk.roomID == roomID {
				env.mgr.mu.Unlock()
				t.Fatalf("iter %d leaked m.members entry for deleted room %s: %+v", iter, roomID, mk)
			}
		}
		if times, exists := env.mgr.roomSpawnTimes[roomID]; exists {
			env.mgr.mu.Unlock()
			t.Fatalf("iter %d leaked m.roomSpawnTimes entry for deleted room %s (len=%d)", iter, roomID, len(times))
		}
		for key, mk := range env.mgr.sessionIndex {
			if mk.roomID == roomID {
				env.mgr.mu.Unlock()
				t.Fatalf("iter %d leaked m.sessionIndex entry for deleted room %s: %+v", iter, roomID, key)
			}
		}
		if _, exists := env.mgr.activeRoomLead[roomID]; exists {
			env.mgr.mu.Unlock()
			t.Fatalf("iter %d leaked m.activeRoomLead entry for deleted room %s", iter, roomID)
		}
		if _, exists := env.mgr.pendingDeliveries[roomID]; exists {
			env.mgr.mu.Unlock()
			t.Fatalf("iter %d leaked m.pendingDeliveries entry for deleted room %s", iter, roomID)
		}
		env.mgr.mu.Unlock()
	}
}

func TestUpdateWorkroomMemberAccess_PositiveNegativeAndSessionReset(t *testing.T) {
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	dirRW := filepath.Join(env.wsDir, "rw-repo")
	dirRO := filepath.Join(env.wsDir, "ro-repo")
	_ = os.MkdirAll(dirRW, 0o755)
	_ = os.MkdirAll(dirRO, 0o755)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "dev",
		Name:        "Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Dev",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Member Access Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-rw", Path: dirRW, Access: WorkspaceAccessRW, IsPrimary: true},
			{ID: "ws-ro", Path: dirRO, Access: WorkspaceAccessRO},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := created.Workroom.ID

	// Fail-closed negative checks.
	if _, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-unknown": WorkspaceAccessRO},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unknown mount_id, got %v", err)
	}
	if _, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-rw": "admin"},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid access mode, got %v", err)
	}
	if _, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-ro": WorkspaceAccessRW},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden when granting rw on ro room mount, got %v", err)
	}
	if _, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "ghost",
		WorkspaceAccess: map[string]string{"ws-rw": WorkspaceAccessRO},
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing member, got %v", err)
	}
	setTestManagerReadOnly(env.mgr, true)
	if _, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-rw": WorkspaceAccessRO},
	}); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly in readonly mode, got %v", err)
	}
	setTestManagerReadOnly(env.mgr, false)

	// Start an active session for dev (initially ws-rw=rw, ws-ro=ro).
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Initial turn",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage 1: %v", err)
	}
	calls := waitForRecordedCalls(t, env.rt.mockRuntimeBridge, 1)
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: "codex", SessionID: calls[0].SessionID}, nil)
	memTurn1 := waitForSettingsMemberStatus(t, env.store, roomID, "dev", MemberStatusIdle)
	if memTurn1.SessionID == "" {
		t.Fatalf("expected active SessionID")
	}

	// No-op effective access update MUST NOT reset active session.
	noopResp, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-rw": WorkspaceAccessRW, "ws-ro": WorkspaceAccessRO},
	})
	if err != nil {
		t.Fatalf("UpdateWorkroomMemberAccess noop: %v", err)
	}
	if noopResp.SessionReset {
		t.Fatalf("expected SessionReset=false on no-op effective access update")
	}
	if noopResp.Member.SessionID != memTurn1.SessionID {
		t.Fatalf("expected active SessionID preserved on no-op, got %q want %q", noopResp.Member.SessionID, memTurn1.SessionID)
	}

	// Tighten ws-rw -> ro MUST reset active session.
	tightResp, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-rw": WorkspaceAccessRO, "ws-ro": WorkspaceAccessRO},
	})
	if err != nil {
		t.Fatalf("UpdateWorkroomMemberAccess tighten: %v", err)
	}
	if !tightResp.SessionReset {
		t.Fatalf("expected SessionReset=true when effective access changes on active session")
	}
	if tightResp.Member.SessionID != "" {
		t.Fatalf("expected SessionID cleared after reset, got %q", tightResp.Member.SessionID)
	}
	if tightResp.Member.WorkspaceAccess["ws-rw"] != WorkspaceAccessRO {
		t.Fatalf("expected ws-rw=ro persisted, got %+v", tightResp.Member.WorkspaceAccess)
	}

	// Next turn must cold-start with read-only permission forced because all mounts are now ro.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Turn after ro tighten",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage 2: %v", err)
	}
	calls2 := waitForRecordedCalls(t, env.rt.mockRuntimeBridge, 2)
	if calls2[1].Kind != "create" {
		t.Fatalf("expected fresh session create after reset, got %q", calls2[1].Kind)
	}
	if calls2[1].Patch.PermissionMode == nil || *calls2[1].Patch.PermissionMode != PermissionReadOnly {
		gotMode := "<nil>"
		if calls2[1].Patch.PermissionMode != nil {
			gotMode = *calls2[1].Patch.PermissionMode
		}
		t.Fatalf("expected forced read-only permission mode, got %q", gotMode)
	}
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: "codex", SessionID: calls2[1].SessionID}, nil)
	waitForSettingsMemberStatus(t, env.store, roomID, "dev", MemberStatusIdle)

	// Archived room must reject UpdateWorkroomMemberAccess.
	if _, err := env.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: roomID}); err != nil {
		t.Fatalf("ArchiveWorkroom: %v", err)
	}
	if _, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
		RoomID:          roomID,
		CoworkerID:      "dev",
		WorkspaceAccess: map[string]string{"ws-rw": WorkspaceAccessRW},
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for archived room, got %v", err)
	}
}

func TestSecurity_C2_CrossRoomWorktreeOwnershipAndForbiddenInternalMount(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available in PATH")
	}
	ctx := context.Background()
	env := newStaffingTestEnv(t, func(_ *ManagerConfig, cfg *config.Config) {
		// Allow tmp root in guard so we explicitly exercise isForbiddenInternalWorkroomPath defense-in-depth.
		cfg.AllowedRoots = append(cfg.AllowedRoots, filepath.Dir(cfg.AllowedRoots[0]))
	})

	repo := filepath.Join(env.wsDir, "cross-room-repo")
	initTestGitRepo(t, repo)

	roomA, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Room A",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-a", Path: repo, Access: WorkspaceAccessRW, IsPrimary: true, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom A: %v", err)
	}
	roomB, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Room B",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-b", Path: repo, Access: WorkspaceAccessRW, IsPrimary: true, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom B: %v", err)
	}
	wtB := roomB.Workroom.Workspaces[0].GitWorktree.WorktreePath

	// [C2] IsManagedWorkroomWorktreeForRoom must reject Room B's worktree when checked for Room A.
	if ok, err := IsManagedWorkroomWorktreeForRoom(ctx, env.tmp, roomA.Workroom.ID, wtB, env.mgr.fsPolicy()); ok || !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for cross-room worktree ownership check, got ok=%v err=%v", ok, err)
	}
	// [C2] RemoveWorkroomWorktree must reject cross-room RoomID mismatch and keep Room B's worktree intact.
	if err := RemoveWorkroomWorktree(ctx, RemoveWorktreeOptions{
		GlobalDir:    env.tmp,
		RoomID:       roomA.Workroom.ID,
		MountID:      "ws-b",
		RepoPath:     repo,
		WorktreePath: wtB,
		Force:        true,
		Policy:       env.mgr.fsPolicy(),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for cross-room RemoveWorkroomWorktree, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(wtB, "README.md")); err != nil {
		t.Fatalf("Room B worktree must stay intact after rejected cross-room remove: %v", err)
	}

	// [C2] Client-supplied forged WorktreePath pointing to Room B must be ignored by UpdateWorkroom.
	forgedMounts := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-a", Path: repo, Access: WorkspaceAccessRW, IsPrimary: true, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
		{ID: "ws-forged", Path: repo, Access: WorkspaceAccessRW, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true, WorktreePath: wtB}},
	}
	upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomA.Workroom.ID,
		Workspaces: &forgedMounts,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom with forged client WorktreePath: %v", err)
	}
	gotWT := upd.Workroom.Workspaces[1].GitWorktree.WorktreePath
	if samePathFold(gotWT, wtB) || !strings.Contains(gotWT, roomA.Workroom.ID) {
		t.Fatalf("expected server-derived worktree under roomA (%s), got %q (forged wtB=%q)", roomA.Workroom.ID, gotWT, wtB)
	}

	// [H2] Mounting internal <globalDir>/workrooms or <globalDir>/workroom-worktrees must be rejected.
	internalWorkrooms := filepath.Join(env.tmp, "workrooms")
	_ = os.MkdirAll(internalWorkrooms, 0o755)
	internalMount := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-bad", Path: internalWorkrooms, Access: WorkspaceAccessRW, IsPrimary: true},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomA.Workroom.ID,
		Workspaces: &internalMount,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when mounting internal workrooms dir, got %v", err)
	}
}

func TestSecurity_C3_EmptyMountIDNeverReusesRemovedExistingMountID(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available in PATH")
	}
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	repoA := filepath.Join(env.wsDir, "c3-repo-a")
	repoB := filepath.Join(env.wsDir, "c3-repo-b")
	repoC := filepath.Join(env.wsDir, "c3-repo-c")
	initTestGitRepo(t, repoA)
	initTestGitRepo(t, repoB)
	initTestGitRepo(t, repoC)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "dev",
		Name:        "Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Dev",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "C3 Mount ID Reuse Guard",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-1", Path: repoA, Access: WorkspaceAccessRO, IsPrimary: true, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
			{ID: "ws-2", Path: repoB, Access: WorkspaceAccessRW},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "dev", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRO, "ws-2": WorkspaceAccessRW}},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	oldWT1 := created.Workroom.Workspaces[0].GitWorktree.WorktreePath

	// Remove ws-1 and add a brand-new mount with empty ID at index 0.
	nextMounts := []protocol.WorkroomWorkspaceMount{
		{ID: "", Path: repoC, Access: WorkspaceAccessRW, IsPrimary: true, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
		{ID: "ws-2", Path: repoB, Access: WorkspaceAccessRW},
	}
	upd, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:                 created.Workroom.ID,
		Workspaces:             &nextMounts,
		RemoveRemovedWorktrees: true,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom C3: %v", err)
	}
	newID := upd.Workroom.Workspaces[0].ID
	if newID == "ws-1" || newID == "ws-2" {
		t.Fatalf("empty mount ID must NOT reuse existing/removed mount IDs (ws-1/ws-2), got %q", newID)
	}
	if samePathFold(upd.Workroom.Workspaces[0].GitWorktree.WorktreePath, oldWT1) {
		t.Fatalf("new mount must NOT reuse removed ws-1 worktree %q", oldWT1)
	}
	// Old ws-1 override must have been pruned from dev's WorkspaceAccess (not inherited by new mount).
	if _, hasOld := upd.Workroom.Members[0].WorkspaceAccess["ws-1"]; hasOld {
		t.Fatalf("expected removed ws-1 pruned from dev WorkspaceAccess, got %+v", upd.Workroom.Members[0].WorkspaceAccess)
	}
}

func TestSecurity_C1AndC4_InFlightCreateSessionDestroyedOnDeleteOrPolicyTighten(t *testing.T) {
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	repoDir := filepath.Join(env.wsDir, "inflight-repo")
	_ = os.MkdirAll(repoDir, 0o755)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "dev",
		Name:        "Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Dev",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	// Sub-test 1 [C4]: Cold-starting member (SessionID == "" while blocked in CreateSession)
	// gets torn down when UpdateWorkroomMemberAccess tightens rw -> ro.
	t.Run("C4_ColdStartPolicyTightenDestroysStaleCreateSession", func(t *testing.T) {
		created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
			Title: "C4 Room",
			Workspaces: []protocol.WorkroomWorkspaceMount{
				{ID: "ws-rw", Path: repoDir, Access: WorkspaceAccessRW, IsPrimary: true},
			},
			Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "dev"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}
		roomID := created.Workroom.ID

		enteredCreate := make(chan runtime.SessionKey, 1)
		releaseCreate := make(chan struct{})
		env.rt.mu.Lock()
		env.rt.onCreateSession = func(key runtime.SessionKey) {
			select {
			case enteredCreate <- key:
			default:
			}
			<-releaseCreate
		}
		env.rt.mu.Unlock()
		defer func() {
			env.rt.mu.Lock()
			env.rt.onCreateSession = nil
			env.rt.mu.Unlock()
		}()

		if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
			RoomID:     roomID,
			Recipients: []string{"dev"},
			BodyMD:     "Start cold turn",
		}); err != nil {
			t.Fatalf("PostWorkroomMessage: %v", err)
		}

		var createdKey runtime.SessionKey
		select {
		case createdKey = <-enteredCreate:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for CreateSession to enter")
		}

		// While CreateSession is blocked (DB SessionID is still empty!), tighten dev to ro.
		resp, err := env.mgr.UpdateWorkroomMemberAccess(ctx, protocol.UpdateWorkroomMemberAccessRequest{
			RoomID:          roomID,
			CoworkerID:      "dev",
			WorkspaceAccess: map[string]string{"ws-rw": WorkspaceAccessRO},
		})
		if err != nil {
			t.Fatalf("UpdateWorkroomMemberAccess during cold start: %v", err)
		}
		if !resp.SessionReset {
			t.Fatalf("expected SessionReset=true for in-flight cold-starting member (C4)")
		}

		// Unblock CreateSession and verify the stale-privilege session is immediately closed and NOT saved.
		close(releaseCreate)
		deadline := time.Now().Add(3 * time.Second)
		closedFound := false
		for time.Now().Before(deadline) {
			env.rt.mu.Lock()
			for _, c := range env.rt.closed {
				if c == createdKey {
					closedFound = true
					break
				}
			}
			env.rt.mu.Unlock()
			if closedFound {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if !closedFound {
			t.Fatalf("expected stale CreateSession %+v to be closed immediately after C4 reset", createdKey)
		}
		mem, err := env.store.GetWorkroomMember(roomID, "dev")
		if err != nil {
			t.Fatalf("GetWorkroomMember: %v", err)
		}
		if mem.SessionID != "" {
			t.Fatalf("expected stale cold-start SessionID never persisted after reset, got %q", mem.SessionID)
		}
	})

	// Sub-test 2 [C1]: Deleting room while CreateSession is blocked in flight destroys the returned
	// session immediately (zero zombie process and zero stale m.sessionIndex/m.members entries).
	t.Run("C1_DeleteDuringInFlightCreateSessionDestroysZombieSession", func(t *testing.T) {
		created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
			Title: "C1 Room",
			Workspaces: []protocol.WorkroomWorkspaceMount{
				{ID: "ws-rw", Path: repoDir, Access: WorkspaceAccessRW, IsPrimary: true},
			},
			Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "dev"}},
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}
		roomID := created.Workroom.ID

		enteredCreate := make(chan runtime.SessionKey, 1)
		releaseCreate := make(chan struct{})
		env.rt.mu.Lock()
		env.rt.onCreateSession = func(key runtime.SessionKey) {
			select {
			case enteredCreate <- key:
			default:
			}
			<-releaseCreate
		}
		env.rt.mu.Unlock()
		defer func() {
			env.rt.mu.Lock()
			env.rt.onCreateSession = nil
			env.rt.mu.Unlock()
		}()

		if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
			RoomID:     roomID,
			Recipients: []string{"dev"},
			BodyMD:     "Start cold turn before delete",
		}); err != nil {
			t.Fatalf("PostWorkroomMessage: %v", err)
		}

		var createdKey runtime.SessionKey
		select {
		case createdKey = <-enteredCreate:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for CreateSession to enter")
		}

		// Delete workroom while CreateSession is blocked in flight.
		if _, err := env.mgr.DeleteWorkroomRPC(ctx, protocol.DeleteWorkroomRequest{RoomID: roomID}); err != nil {
			t.Fatalf("DeleteWorkroomRPC: %v", err)
		}

		// Unblock CreateSession and confirm the zombie session is immediately destroyed.
		close(releaseCreate)
		deadline := time.Now().Add(3 * time.Second)
		closedFound := false
		for time.Now().Before(deadline) {
			env.rt.mu.Lock()
			for _, c := range env.rt.closed {
				if c == createdKey {
					closedFound = true
					break
				}
			}
			env.rt.mu.Unlock()
			if closedFound {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if !closedFound {
			t.Fatalf("expected zombie CreateSession %+v to be closed immediately after C1 delete", createdKey)
		}

		// Verify zero stale entries remain in m.members or m.sessionIndex for roomID.
		env.mgr.mu.Lock()
		for mk := range env.mgr.members {
			if mk.roomID == roomID {
				env.mgr.mu.Unlock()
				t.Fatalf("stale member state remained in m.members for deleted room %s", roomID)
			}
		}
		for _, mk := range env.mgr.sessionIndex {
			if mk.roomID == roomID {
				env.mgr.mu.Unlock()
				t.Fatalf("stale sessionIndex entry remained for deleted room %s", roomID)
			}
		}
		env.mgr.mu.Unlock()
	})
}

func TestScheduleDelivery_SingleMemberRemovedPreservesActiveRoomLeadAndPendingQueue(t *testing.T) {
	ctx := context.Background()
	var (
		removeOnce sync.Once
		targetRoom string
		envRef     *staffingTestEnv
	)
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		origOnEvent := mcfg.OnEvent
		mcfg.OnEvent = func(eventType string, payload any) {
			if origOnEvent != nil {
				origOnEvent(eventType, payload)
			}
			// Fires deterministically inside checkAndAdvanceFuse (between claimDeliverySlot
			// and store.UpdateWorkroomMember) when soft escalation notice is emitted.
			if eventType == protocol.EventWorkroomMessage && targetRoom != "" && envRef != nil {
				if ev, ok := payload.(protocol.WorkroomMessageEvent); ok && ev.RoomID == targetRoom && ev.Message.Kind == MessageKindSystemNotice {
					removeOnce.Do(func() {
						_ = envRef.store.RemoveWorkroomMember(targetRoom, "dev-1")
					})
				}
			}
		}
	})
	envRef = env

	for _, id := range []string{"lead-a", "dev-1", "dev-2"} {
		if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID:          id,
			Name:        id,
			Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
			Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
			SoulMD:      "# " + id,
			AutoTrust:   true,
		}); err != nil {
			t.Fatalf("CreateCoworker(%s): %v", id, err)
		}
	}

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:              "Single Member Remove Race",
		LeadCoworkerID:     "lead-a",
		MaxAutonomousTurns: 10,
		SoftEscalateTurns:  1,
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-main", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead-a"},
			{CoworkerID: "dev-1"},
			{CoworkerID: "dev-2"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := created.Workroom.ID

	// Seed unread messages for dev-1 and dev-2 without triggering delivery yet.
	if _, err := env.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeCoworker,
		SenderID:   "lead-a",
		Recipients: []string{"dev-1", "dev-2"},
		Kind:       MessageKindMessage,
		BodyMD:     "Queued work for dev-1 and dev-2",
	}); err != nil {
		t.Fatalf("AppendMessage: %v", err)
	}

	// Pre-populate activeRoomLead and a pending queued delivery for dev-2 (simulating concurrency cap).
	// Also keep lead-a inFlight so soft escalation doesn't launch lead-a during the test.
	env.mgr.mu.Lock()
	env.mgr.activeRoomLead[roomID] = "lead-a"
	env.mgr.ensureMemberStateLocked(memberKey{roomID: roomID, coworkerID: "lead-a"}).inFlight = true
	env.mgr.enqueuePendingDeliveryLocked(&queuedDelivery{
		roomID:            roomID,
		coworkerID:        "dev-2",
		priority:          3,
		coworkerTriggered: false,
	})
	env.mgr.mu.Unlock()

	targetRoom = roomID
	// Trigger scheduleDelivery for dev-1: soft escalation hook removes ONLY dev-1 from the still-active
	// room right before store.UpdateWorkroomMember returns ErrNotFound.
	env.mgr.scheduleDelivery(roomID, "dev-1", true)

	// 1. activeRoomLead MUST still be "lead-a".
	env.mgr.mu.Lock()
	gotLead := env.mgr.activeRoomLead[roomID]
	_, dev1StillInMembers := env.mgr.members[memberKey{roomID: roomID, coworkerID: "dev-1"}]
	env.mgr.mu.Unlock()
	if gotLead != "lead-a" {
		t.Fatalf("removing single member dev-1 wiped activeRoomLead=%q, want %q", gotLead, "lead-a")
	}
	if dev1StillInMembers {
		t.Fatalf("removed member dev-1 leaked in m.members")
	}

	// 2. Queued dev-2 MUST have been drained and delivered cleanly!
	calls := waitForRecordedCalls(t, env.rt.mockRuntimeBridge, 1)
	if !strings.Contains(calls[0].Prompt, "You are**: dev-2") {
		t.Fatalf("expected queued dev-2 to be drained and delivered, got prompt:\n%s", calls[0].Prompt)
	}
	waitUntil(t, 2*time.Second, "dev-2 session recorded", func() bool {
		m, gerr := env.store.GetWorkroomMember(roomID, "dev-2")
		return gerr == nil && m.SessionID == calls[0].SessionID
	})
	_ = env.mgr.MarkCoworkerIdle(roomID, "dev-2")
	env.rt.EmitTurnFinished(runtime.SessionKey{AgentType: "codex", SessionID: calls[0].SessionID}, nil)
	waitForSettingsMemberStatus(t, env.store, roomID, "dev-2", MemberStatusIdle)
}

func TestAbortMember_DuringColdStartCreateSessionDoesNotReDispatchAbortedMessage(t *testing.T) {
	ctx := context.Background()
	env := newStaffingTestEnv(t)

	if _, err := env.mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "dev",
		Name:        "Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex", Model: "gpt-5"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Dev",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	created, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Cold Start Abort Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-main", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "dev"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := created.Workroom.ID

	// Block CreateSession to deterministically trigger AbortMember BEFORE finishBatchWatermarkAdvance.
	enteredCreate := make(chan runtime.SessionKey, 1)
	releaseCreate := make(chan struct{})
	env.rt.mu.Lock()
	env.rt.onCreateSession = func(key runtime.SessionKey) {
		select {
		case enteredCreate <- key:
		default:
		}
		<-releaseCreate
	}
	env.rt.mu.Unlock()
	defer func() {
		env.rt.mu.Lock()
		env.rt.onCreateSession = nil
		env.rt.mu.Unlock()
	}()

	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Aborted cold start task 1",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage: %v", err)
	}

	var key1 runtime.SessionKey
	select {
	case key1 = <-enteredCreate:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for CreateSession to enter")
	}

	// Owner explicitly aborts during cold-start CreateSession: must stay idle and NOT re-dispatch msg #1.
	updated, err := env.mgr.AbortMember(ctx, roomID, "dev")
	if err != nil {
		t.Fatalf("AbortMember: %v", err)
	}
	if updated.Status != MemberStatusIdle {
		t.Fatalf("expected dev idle immediately after AbortMember, got %q", updated.Status)
	}

	// Unblock CreateSession and emit cancel error; staleAfterCreate must close key1 and dev must stay idle.
	close(releaseCreate)
	env.rt.EmitTurnFinished(key1, errors.New("turn cancelled"))

	waitUntil(t, 2*time.Second, "aborted cold-start session closed", func() bool {
		env.rt.mu.Lock()
		defer env.rt.mu.Unlock()
		for _, c := range env.rt.closed {
			if c == key1 {
				return true
			}
		}
		return false
	})
	time.Sleep(50 * time.Millisecond)

	mem, err := env.store.GetWorkroomMember(roomID, "dev")
	if err != nil {
		t.Fatalf("GetWorkroomMember: %v", err)
	}
	if mem.Status != MemberStatusIdle || mem.ConsecutiveFailures != 0 {
		t.Fatalf("expected dev to remain idle with 0 failures after cold-start abort, got status=%s fails=%d", mem.Status, mem.ConsecutiveFailures)
	}
	if env.rt.CallCount() != 1 {
		t.Fatalf("expected aborted message #1 NOT to be re-dispatched, got runtime CallCount=%d (want 1)", env.rt.CallCount())
	}
}
