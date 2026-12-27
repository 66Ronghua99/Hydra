package coworker

import (
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestCheckWorkroomPathWritable(t *testing.T) {
	globalDir := t.TempDir()
	store, err := OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer func() { _ = store.Close() }()

	mgr := &Manager{
		globalDir: globalDir,
		store:     store,
	}

	parentOfRO := t.TempDir()
	roDir := filepath.Join(parentOfRO, "sub", "ro-repo")
	rwDir := t.TempDir()
	wtRO := filepath.Join(globalDir, workroomWorktreesDirName, "rm-111111111111", "ws-ro01")
	wtRW := filepath.Join(globalDir, workroomWorktreesDirName, "rm-111111111111", "ws-rw01")
	wtArch := filepath.Join(globalDir, workroomWorktreesDirName, "rm-222222222222", "ws-arch")
	scratchActive := filepath.Join(globalDir, "workrooms", "rm-111111111111", "scratch")
	scratchArchived := filepath.Join(globalDir, "workrooms", "rm-222222222222", "scratch")
	for _, d := range []string{roDir, wtRO, wtRW, wtArch, scratchActive, scratchArchived} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	if _, err := store.CreateWorkroom(CreateWorkroomInput{
		ID:             "rm-111111111111",
		Title:          "Active Room",
		LeadCoworkerID: "lead",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{
				ID:     "ws-ro01",
				Path:   roDir,
				Access: WorkspaceAccessRO,
				GitWorktree: &protocol.WorkroomGitWorktree{
					Enabled:      true,
					WorktreePath: wtRO,
				},
			},
			{
				ID:     "ws-rw01",
				Path:   rwDir,
				Access: WorkspaceAccessRW,
				GitWorktree: &protocol.WorkroomGitWorktree{
					Enabled:      true,
					WorktreePath: wtRW,
				},
			},
		},
	}); err != nil {
		t.Fatalf("CreateWorkroom active: %v", err)
	}

	if _, err := store.CreateWorkroom(CreateWorkroomInput{
		ID:             "rm-222222222222",
		Title:          "Archived Room",
		LeadCoworkerID: "lead",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{
				ID:     "ws-arch",
				Path:   rwDir,
				Access: WorkspaceAccessRW,
				GitWorktree: &protocol.WorkroomGitWorktree{
					Enabled:      true,
					WorktreePath: wtArch,
				},
			},
		},
	}); err != nil {
		t.Fatalf("CreateWorkroom archived: %v", err)
	}
	archStatus := WorkroomStatusArchived
	if _, err := store.UpdateWorkroom("rm-222222222222", WorkroomPatch{Status: &archStatus}); err != nil {
		t.Fatalf("archive workroom: %v", err)
	}

	resolve := func(p string) string {
		if r, e := filepath.EvalSymlinks(p); e == nil {
			return filepath.Clean(r)
		}
		return filepath.Clean(p)
	}

	// 1. Managed worktree with ro access must be blocked even without workroomID.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(wtRO), "", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for ro worktree, got %+v", rpcErr)
	}

	// 2. Managed worktree with rw access in active room is allowed.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(wtRW), "", false); rpcErr != nil {
		t.Fatalf("expected rw worktree to be writable, got %+v", rpcErr)
	}

	// 3. Archived room worktree must be blocked even if mount access is rw.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(wtArch), "", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for archived worktree, got %+v", rpcErr)
	}

	// 4. [HIGH-1] Archived room scratch directory must be blocked unconditionally (even with empty workroomID).
	if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(resolve(scratchArchived), "note.md"), "", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for archived workroom scratch, got %+v", rpcErr)
	}
	// Active room scratch file is writable, while room metadata directory outside scratch is blocked.
	if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(resolve(scratchActive), "note.md"), "", false); rpcErr != nil {
		t.Fatalf("expected active workroom scratch to be writable, got %+v", rpcErr)
	}
	if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(resolve(globalDir), "workrooms", "rm-111111111111", "room.json"), "", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for workroom metadata path, got %+v", rpcErr)
	}

	// 5. External ro mount directory must be blocked when workroomID is supplied.
	if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(resolve(roDir), "file.txt"), "rm-111111111111", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for explicit ro workroom mount, got %+v", rpcErr)
	}

	// 6. [HIGH-1] Ancestor rename/delete targeting parent of ro mount must be blocked when blockAncestorOfRO=true.
	if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(resolve(parentOfRO), "sub"), "rm-111111111111", true); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN mutating ancestor of ro mount, got %+v", rpcErr)
	}

	// 7. [HIGH-1] macOS/Windows case-folded bypass against ro mount & archived workroom must be blocked.
	if goruntime.GOOS == "darwin" || goruntime.GOOS == "windows" {
		upperRO := strings.ToUpper(resolve(roDir))
		if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(upperRO, "file.txt"), "rm-111111111111", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN for case-folded ro mount on %s, got %+v", goruntime.GOOS, rpcErr)
		}
		upperScratch := strings.ToUpper(resolve(scratchArchived))
		if rpcErr := mgr.CheckWorkroomPathWritable(filepath.Join(upperScratch, "note.md"), "", false); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN for case-folded archived scratch on %s, got %+v", goruntime.GOOS, rpcErr)
		}
	}

	// 8. External rw mount directory is writable when workroomID is supplied.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(rwDir), "rm-111111111111", false); rpcErr != nil {
		t.Fatalf("expected explicit rw workroom mount to be writable, got %+v", rpcErr)
	}

	// 9. Invalid workroomID fails closed with ERR_BAD_REQUEST.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(rwDir), "../evil", false); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for invalid workroom_id, got %+v", rpcErr)
	}

	// 10. Regular project directory outside workroom worktrees with empty workroomID is allowed.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(roDir), "", false); rpcErr != nil {
		t.Fatalf("expected standalone project dir without workroomID to be writable, got %+v", rpcErr)
	}
}
