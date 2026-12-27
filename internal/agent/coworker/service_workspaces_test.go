package coworker

import (
	"os"
	"path/filepath"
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

	roDir := t.TempDir()
	rwDir := t.TempDir()
	wtRO := filepath.Join(globalDir, workroomWorktreesDirName, "rm-111111111111", "ws-ro01")
	wtRW := filepath.Join(globalDir, workroomWorktreesDirName, "rm-111111111111", "ws-rw01")
	wtArch := filepath.Join(globalDir, workroomWorktreesDirName, "rm-222222222222", "ws-arch")
	for _, d := range []string{wtRO, wtRW, wtArch} {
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
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(wtRO), ""); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for ro worktree, got %+v", rpcErr)
	}

	// 2. Managed worktree with rw access in active room is allowed.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(wtRW), ""); rpcErr != nil {
		t.Fatalf("expected rw worktree to be writable, got %+v", rpcErr)
	}

	// 3. Archived room worktree must be blocked even if mount access is rw.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(wtArch), ""); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for archived worktree, got %+v", rpcErr)
	}

	// 4. External ro mount directory must be blocked when workroomID is supplied.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(roDir), "rm-111111111111"); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for explicit ro workroom mount, got %+v", rpcErr)
	}

	// 5. External rw mount directory is writable when workroomID is supplied.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(rwDir), "rm-111111111111"); rpcErr != nil {
		t.Fatalf("expected explicit rw workroom mount to be writable, got %+v", rpcErr)
	}

	// 6. Invalid workroomID fails closed with ERR_BAD_REQUEST.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(rwDir), "../evil"); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for invalid workroom_id, got %+v", rpcErr)
	}

	// 7. Regular project directory outside workroom worktrees with empty workroomID is allowed.
	if rpcErr := mgr.CheckWorkroomPathWritable(resolve(roDir), ""); rpcErr != nil {
		t.Fatalf("expected standalone project dir without workroomID to be writable, got %+v", rpcErr)
	}
}
