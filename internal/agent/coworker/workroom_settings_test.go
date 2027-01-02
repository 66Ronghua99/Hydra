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
	if !samePathFold(calls2[1].ProjectPath, repoDir) {
		t.Fatalf("expected turn 2 cwd=%q, got %q", repoDir, calls2[1].ProjectPath)
	}
	if !strings.Contains(calls2[1].Prompt, "## Mounted Workspaces") || !strings.Contains(calls2[1].Prompt, repoDir) {
		t.Fatalf("expected turn 2 preamble to include updated Mounted Workspaces with %q; prompt:\n%s", repoDir, calls2[1].Prompt)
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

	// Attempting to swap the repo path of an active managed git worktree mount in place must fail closed.
	swapMounts := []protocol.WorkroomWorkspaceMount{
		{ID: "ws-native", Path: nativeRepo, Access: WorkspaceAccessRW, IsPrimary: true},
		{ID: "ws-wt", Path: nativeRepo, Access: WorkspaceAccessRW, GitWorktree: &protocol.WorkroomGitWorktree{Enabled: true}},
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:     roomID,
		Workspaces: &swapMounts,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict when swapping repo path of active worktree mount in place, got %v", err)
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

	// Turn bounds: <=0 rejected; soft > max (merged with existing) rejected; soft == max allowed.
	zero := 0
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             roomID,
		MaxAutonomousTurns: &zero,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for max=0, got %v", err)
	}
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:            roomID,
		SoftEscalateTurns: &zero,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for soft=0, got %v", err)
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

	const iterations = 6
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
