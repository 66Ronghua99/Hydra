package coworker

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func sameResolvedPath(a, b string) bool {
	ra := filepath.Clean(strings.TrimSpace(a))
	rb := filepath.Clean(strings.TrimSpace(b))
	if evalA, err := filepath.EvalSymlinks(ra); err == nil {
		ra = filepath.Clean(evalA)
	}
	if evalB, err := filepath.EvalSymlinks(rb); err == nil {
		rb = filepath.Clean(evalB)
	}
	return samePathFold(ra, rb)
}

func (m *Manager) isForbiddenInternalWorkroomPath(cleanPath string) bool {
	if strings.TrimSpace(m.globalDir) == "" || strings.TrimSpace(cleanPath) == "" {
		return false
	}
	globalResolved := filepath.Clean(m.globalDir)
	if eval, err := filepath.EvalSymlinks(m.globalDir); err == nil {
		globalResolved = filepath.Clean(eval)
	}
	targetResolved := filepath.Clean(cleanPath)
	if eval, err := filepath.EvalSymlinks(targetResolved); err == nil {
		targetResolved = filepath.Clean(eval)
	}
	workroomsDir := filepath.Join(globalResolved, "workrooms")
	wtDir := filepath.Join(globalResolved, workroomWorktreesDirName)
	return isPathWithinFold(workroomsDir, targetResolved) ||
		isPathWithinFold(wtDir, targetResolved) ||
		samePathFold(workroomsDir, targetResolved) ||
		samePathFold(wtDir, targetResolved)
}

func (m *Manager) prepareWorkroomMounts(ctx context.Context, roomID string, mounts []protocol.WorkroomWorkspaceMount, existing []protocol.WorkroomWorkspaceMount) ([]protocol.WorkroomWorkspaceMount, []RemoveWorktreeOptions, error) {
	if len(mounts) > MaxWorkspacesPerWorkroom {
		return nil, nil, fmt.Errorf("%w: too many workspace mounts (%d > %d)", ErrInvalidInput, len(mounts), MaxWorkspacesPerWorkroom)
	}
	existingByID := make(map[string]protocol.WorkroomWorkspaceMount, len(existing))
	for _, ws := range existing {
		existingByID[ws.ID] = ws
	}

	seenIDs := make(map[string]struct{}, len(mounts))
	prepared := make([]protocol.WorkroomWorkspaceMount, 0, len(mounts))
	var createdWorktrees []RemoveWorktreeOptions

	cleanupCreated := func() {
		for _, opt := range createdWorktrees {
			_ = RemoveWorkroomWorktree(context.Background(), opt)
		}
	}

	policy := m.fsPolicy()
	nextAutoIdx := 1
	for _, ws := range mounts {
		ws.ID = strings.TrimSpace(ws.ID)
		explicitID := ws.ID != ""
		if !explicitID {
			for {
				cand := fmt.Sprintf("ws-%d", nextAutoIdx)
				nextAutoIdx++
				if _, inExisting := existingByID[cand]; inExisting {
					continue
				}
				if _, inSeen := seenIDs[cand]; inSeen {
					continue
				}
				ws.ID = cand
				break
			}
		}
		if err := ValidateMountID(ws.ID); err != nil {
			cleanupCreated()
			return nil, nil, err
		}
		if _, dup := seenIDs[ws.ID]; dup {
			cleanupCreated()
			return nil, nil, fmt.Errorf("%w: duplicate workspace mount id %q", ErrInvalidInput, ws.ID)
		}
		seenIDs[ws.ID] = struct{}{}

		ws.Path = strings.TrimSpace(ws.Path)
		if ws.Path == "" || !filepath.IsAbs(ws.Path) {
			cleanupCreated()
			return nil, nil, fmt.Errorf("%w: workspace mount %q path must be absolute", ErrInvalidInput, ws.ID)
		}
		cleanPath, rerr := validateRepoPath(ws.Path, policy)
		if rerr != nil {
			cleanupCreated()
			return nil, nil, rerr
		}
		if m.guard != nil {
			if rpcErr := m.guard.ValidateCLIAndPath("", cleanPath); rpcErr != nil {
				cleanupCreated()
				return nil, nil, rpcErr
			}
		}
		if m.isForbiddenInternalWorkroomPath(cleanPath) {
			cleanupCreated()
			return nil, nil, fmt.Errorf("%w: workspace mount %q cannot target internal workroom directories", ErrInvalidInput, ws.ID)
		}
		info, statErr := os.Stat(cleanPath)
		if statErr != nil {
			cleanupCreated()
			return nil, nil, fmt.Errorf("%w: workspace mount %q path does not exist: %v", ErrInvalidInput, ws.ID, statErr)
		}
		if !info.IsDir() {
			cleanupCreated()
			return nil, nil, fmt.Errorf("%w: workspace mount %q path must be a directory", ErrInvalidInput, ws.ID)
		}
		ws.Path = cleanPath
		ws.Access = strings.TrimSpace(ws.Access)
		if ws.Access == "" {
			ws.Access = WorkspaceAccessRW
		}
		if err := ValidateWorkspaceAccess(ws.Access); err != nil {
			cleanupCreated()
			return nil, nil, err
		}
		ws.Label = strings.TrimSpace(ws.Label)

		if ws.GitWorktree != nil && ws.GitWorktree.Enabled {
			// Unconditionally ignore any client-supplied WorktreePath; only server-derived
			// or verified existing worktree paths are trusted.
			reqBranch := strings.TrimSpace(ws.GitWorktree.Branch)
			reqBaseRef := strings.TrimSpace(ws.GitWorktree.BaseRef)
			prev, hasPrev := existingByID[ws.ID]
			if explicitID && hasPrev && prev.GitWorktree != nil && prev.GitWorktree.Enabled && strings.TrimSpace(prev.GitWorktree.WorktreePath) != "" {
				if !sameResolvedPath(prev.Path, ws.Path) {
					cleanupCreated()
					return nil, nil, fmt.Errorf("%w: cannot change repo path of active git worktree mount %q in place; remove and add a new mount instead", ErrInvalidInput, ws.ID)
				}
				if reqBranch != "" && reqBranch != strings.TrimSpace(prev.GitWorktree.Branch) {
					cleanupCreated()
					return nil, nil, fmt.Errorf("%w: cannot change branch of active git worktree mount %q in place", ErrInvalidInput, ws.ID)
				}
				if reqBaseRef != "" && reqBaseRef != strings.TrimSpace(prev.GitWorktree.BaseRef) {
					cleanupCreated()
					return nil, nil, fmt.Errorf("%w: cannot change base_ref of active git worktree mount %q in place", ErrInvalidInput, ws.ID)
				}
				ws.GitWorktree = &protocol.WorkroomGitWorktree{
					Enabled:      true,
					Branch:       prev.GitWorktree.Branch,
					BaseRef:      prev.GitWorktree.BaseRef,
					WorktreePath: prev.GitWorktree.WorktreePath,
				}
			} else {
				res, err := CreateWorkroomWorktree(ctx, CreateWorktreeOptions{
					GlobalDir: m.globalDir,
					RoomID:    roomID,
					MountID:   ws.ID,
					RepoPath:  ws.Path,
					Branch:    reqBranch,
					BaseRef:   reqBaseRef,
					Policy:    policy,
				})
				if err != nil {
					cleanupCreated()
					return nil, nil, err
				}
				ws.GitWorktree = &protocol.WorkroomGitWorktree{
					Enabled:      true,
					Branch:       res.Branch,
					BaseRef:      res.BaseRef,
					WorktreePath: res.WorktreePath,
				}
				createdWorktrees = append(createdWorktrees, RemoveWorktreeOptions{
					GlobalDir:    m.globalDir,
					RoomID:       roomID,
					MountID:      ws.ID,
					RepoPath:     ws.Path,
					WorktreePath: res.WorktreePath,
					Force:        true,
					Policy:       policy,
				})
			}
		} else if ws.GitWorktree != nil {
			// Normalize disabled GitWorktree to nil so stale client paths never persist.
			ws.GitWorktree = nil
		}
		prepared = append(prepared, ws)
	}
	return prepared, createdWorktrees, nil
}

func (m *Manager) validateWorkroomWorkspacesForUnarchive(ctx context.Context, room protocol.WorkroomSummary) error {
	policy := m.fsPolicy()
	for _, ws := range room.Workspaces {
		wsPath := strings.TrimSpace(ws.Path)
		cleanWSPath, err := validateRepoPath(wsPath, policy)
		if err != nil {
			return fmt.Errorf("%w: workspace %q path is invalid or outside allowed roots: %v", ErrConflict, ws.ID, err)
		}
		if m.guard != nil {
			if rpcErr := m.guard.ValidateCLIAndPath("", cleanWSPath); rpcErr != nil {
				return rpcErr
			}
		}
		info, err := os.Stat(cleanWSPath)
		if err != nil || !info.IsDir() {
			return fmt.Errorf("%w: workspace %q directory no longer exists; cannot unarchive", ErrConflict, ws.ID)
		}

		if ws.GitWorktree != nil && ws.GitWorktree.Enabled {
			isRepo, repoErr := IsGitRepo(ctx, cleanWSPath, policy)
			if repoErr != nil || !isRepo {
				return fmt.Errorf("%w: workspace %q git repository is unavailable; cannot unarchive", ErrConflict, ws.ID)
			}
			wtPath := strings.TrimSpace(ws.GitWorktree.WorktreePath)
			if wtPath == "" {
				return fmt.Errorf("%w: managed worktree path for workspace %q is missing; cannot unarchive", ErrConflict, ws.ID)
			}
			validWT, wtErr := IsManagedWorkroomWorktreeForRoom(ctx, m.globalDir, room.ID, wtPath, policy)
			if wtErr != nil {
				return fmt.Errorf("%w: managed worktree for workspace %q failed validation (%v); cannot unarchive", ErrConflict, ws.ID, wtErr)
			}
			if !validWT {
				return fmt.Errorf("%w: managed worktree for workspace %q was removed or is no longer a valid git worktree; cannot unarchive", ErrConflict, ws.ID)
			}
		}
	}
	return nil
}

// ResolveAllowedRoot reports whether resolvedPath (already symlink-resolved)
// lies within an existing managed Workroom worktree (<globalDir>/workroom-worktrees/<roomID>/<mountID>)
// or Workroom scratch directory (<globalDir>/workrooms/<roomID>/scratch), returning
// that workroom root directory for read-only file browsing. Implements files.MountPolicy.
func (m *Manager) ResolveAllowedRoot(resolvedPath string) (string, bool) {
	if m == nil || m.store == nil || strings.TrimSpace(resolvedPath) == "" {
		return "", false
	}
	cleanTarget := filepath.Clean(resolvedPath)

	globalResolved := m.globalDir
	if eval, err := filepath.EvalSymlinks(m.globalDir); err == nil {
		globalResolved = filepath.Clean(eval)
	}

	// 1. Check <globalDir>/workroom-worktrees/<roomID>/<mountID>
	wtRoot := filepath.Join(globalResolved, workroomWorktreesDirName)
	if isPathWithin(wtRoot, cleanTarget) && cleanTarget != wtRoot {
		rel, err := filepath.Rel(wtRoot, cleanTarget)
		if err == nil {
			parts := strings.Split(filepath.ToSlash(rel), "/")
			if len(parts) >= 2 && ValidateRoomID(parts[0]) == nil && ValidateMountID(parts[1]) == nil {
				roomID := parts[0]
				mountID := parts[1]
				if _, err := m.store.GetWorkroom(roomID); err == nil {
					mountRoot := filepath.Join(wtRoot, roomID, mountID)
					if info, statErr := os.Stat(mountRoot); statErr == nil && info.IsDir() {
						return mountRoot, true
					}
				}
			}
		}
	}

	// 2. Check <globalDir>/workrooms/<roomID>/scratch
	roomsRoot := filepath.Join(globalResolved, "workrooms")
	if isPathWithin(roomsRoot, cleanTarget) && cleanTarget != roomsRoot {
		rel, err := filepath.Rel(roomsRoot, cleanTarget)
		if err == nil {
			parts := strings.Split(filepath.ToSlash(rel), "/")
			if len(parts) >= 2 && parts[1] == "scratch" && ValidateRoomID(parts[0]) == nil {
				roomID := parts[0]
				if _, err := m.store.GetWorkroom(roomID); err == nil {
					scratchRoot := filepath.Join(roomsRoot, roomID, "scratch")
					if info, statErr := os.Stat(scratchRoot); statErr == nil && info.IsDir() {
						return scratchRoot, true
					}
				}
			}
		}
	}

	return "", false
}

func isPathWithinFold(base, target string) bool {
	b := filepath.Clean(base)
	t := filepath.Clean(target)
	if goruntime.GOOS == "darwin" || goruntime.GOOS == "windows" {
		b = strings.ToLower(b)
		t = strings.ToLower(t)
	}
	return isPathWithin(b, t)
}

func samePathFold(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if goruntime.GOOS == "darwin" || goruntime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// CheckPathWritable enforces backend write denial for Workroom workspaces
// mounted read-only ("ro") or archived workrooms. Implements files.MountPolicy. It checks:
//  1. Managed workroom worktree paths (<globalDir>/workroom-worktrees/<roomID>/<mountID>)
//     unconditionally (even when workroomID is omitted by a forged RPC).
//  2. Managed workroom scratch/root paths (<globalDir>/workrooms/<roomID>/...)
//     unconditionally (blocks unknown or archived workrooms even without workroomID).
//  3. Explicit workroomID mounts matching targetReal (including ancestor protection on
//     Rename/Delete when blockAncestorOfRO is true).
func (m *Manager) CheckPathWritable(targetReal, workroomID string, blockAncestorOfRO bool) *protocol.RPCError {
	if m == nil || m.store == nil || strings.TrimSpace(targetReal) == "" {
		return nil
	}
	cleanTarget := filepath.Clean(targetReal)
	globalResolved := filepath.Clean(m.globalDir)
	if eval, err := filepath.EvalSymlinks(m.globalDir); err == nil {
		globalResolved = filepath.Clean(eval)
	}

	// 1. Unconditional check for managed workroom worktrees.
	wtRoot := filepath.Join(globalResolved, workroomWorktreesDirName)
	if blockAncestorOfRO && isPathWithinFold(cleanTarget, wtRoot) {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "mutating parent of managed workroom worktrees is forbidden"}
	}
	if isPathWithinFold(wtRoot, cleanTarget) && !samePathFold(cleanTarget, wtRoot) {
		rel, err := filepath.Rel(wtRoot, cleanTarget)
		if err != nil && (goruntime.GOOS == "darwin" || goruntime.GOOS == "windows") {
			rel, err = filepath.Rel(strings.ToLower(wtRoot), strings.ToLower(cleanTarget))
		}
		if err == nil {
			parts := strings.Split(filepath.ToSlash(rel), "/")
			if len(parts) == 1 && blockAncestorOfRO {
				return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "mutating workroom worktree container is forbidden"}
			}
			if len(parts) >= 2 {
				roomID := parts[0]
				mountID := parts[1]
				if ValidateRoomID(roomID) != nil || ValidateMountID(mountID) != nil {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom workspace is not writable"}
				}
				room, getErr := m.store.GetWorkroom(roomID)
				if getErr != nil {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom workspace is not writable"}
				}
				if room.Status == WorkroomStatusArchived {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "archived workroom workspace is read-only"}
				}
				foundMount := false
				for _, ws := range room.Workspaces {
					if ws.ID == mountID {
						foundMount = true
						if strings.EqualFold(strings.TrimSpace(ws.Access), WorkspaceAccessRO) {
							return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom workspace is mounted read-only"}
						}
						break
					}
				}
				if !foundMount {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom workspace mount not found"}
				}
			}
		}
	}

	// 2. Unconditional check for managed workroom scratch/root directories (<globalDir>/workrooms/<roomID>/...).
	roomsRoot := filepath.Join(globalResolved, "workrooms")
	if blockAncestorOfRO && isPathWithinFold(cleanTarget, roomsRoot) {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "mutating parent of managed workrooms directory is forbidden"}
	}
	if isPathWithinFold(roomsRoot, cleanTarget) && !samePathFold(cleanTarget, roomsRoot) {
		rel, err := filepath.Rel(roomsRoot, cleanTarget)
		if err != nil && (goruntime.GOOS == "darwin" || goruntime.GOOS == "windows") {
			rel, err = filepath.Rel(strings.ToLower(roomsRoot), strings.ToLower(cleanTarget))
		}
		if err == nil {
			parts := strings.Split(filepath.ToSlash(rel), "/")
			if len(parts) >= 1 && parts[0] != "" {
				roomID := parts[0]
				if ValidateRoomID(roomID) != nil {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom internal directory is not writable"}
				}
				room, getErr := m.store.GetWorkroom(roomID)
				if getErr != nil {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom directory is not writable"}
				}
				if room.Status == WorkroomStatusArchived {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "archived workroom workspace is read-only"}
				}
				// Block mutating the room root container itself (only scratch contents are writable).
				if len(parts) == 1 || (len(parts) >= 2 && !strings.EqualFold(parts[1], "scratch")) {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom metadata directory is read-only"}
				}
			}
		}
	}

	// 3. Explicit workroomID mount check (blocks writing inside or mutating an ancestor of
	// any read-only mount in that Workroom context, or writing in an archived workroom).
	trimmedRoomID := strings.TrimSpace(workroomID)
	if trimmedRoomID != "" {
		if err := ValidateRoomID(trimmedRoomID); err != nil {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid workroom_id"}
		}
		room, getErr := m.store.GetWorkroom(trimmedRoomID)
		if getErr != nil {
			return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom not found for write check"}
		}
		if room.Status == WorkroomStatusArchived {
			return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "archived workroom workspace is read-only"}
		}
		for _, ws := range room.Workspaces {
			if !strings.EqualFold(strings.TrimSpace(ws.Access), WorkspaceAccessRO) {
				continue
			}
			candidates := []string{strings.TrimSpace(ws.Path)}
			if ws.GitWorktree != nil && ws.GitWorktree.Enabled && strings.TrimSpace(ws.GitWorktree.WorktreePath) != "" {
				candidates = append(candidates, strings.TrimSpace(ws.GitWorktree.WorktreePath))
			}
			for _, rawMount := range candidates {
				if rawMount == "" {
					continue
				}
				mountResolved := filepath.Clean(rawMount)
				if eval, err := filepath.EvalSymlinks(mountResolved); err == nil {
					mountResolved = filepath.Clean(eval)
				}
				if isPathWithinFold(mountResolved, cleanTarget) {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom workspace is mounted read-only"}
				}
				if blockAncestorOfRO && isPathWithinFold(cleanTarget, mountResolved) {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "cannot mutate directory containing a read-only workroom workspace"}
				}
			}
		}
	}

	return nil
}
