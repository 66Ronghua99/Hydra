package client

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxProjectDirNameRunes = 128
	gitInitTimeout         = 10 * time.Second
	maxGitInitErrorBytes   = 256
)

var forbiddenProjectDirNames = map[string]struct{}{
	".git":   {},
	".ssh":   {},
	".hydra": {},
	".actrl": {},
}

// CreateProjectDir validates parent_path and single-segment name against the live
// ControlGuard FSPolicy, atomically creates a brand-new directory (returning
// ERR_CONFLICT if any file/dir/symlink already exists), and optionally initializes
// a Git repository via SafeGitCommand without rolling back the created directory
// if git init fails.
func CreateProjectDir(ctx context.Context, g *guard.Guard, req protocol.CreateProjectDirPayload) (*protocol.CreateProjectDirResponse, *protocol.RPCError) {
	if g == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "control guard not configured"}
	}
	policy := g.FSPolicy()
	if policy == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "filesystem policy not configured"}
	}

	// 1. Validate parent_path strictly.
	if hasDisallowedControlChars(req.ParentPath) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "parent_path contains control characters"}
	}
	rawParent := strings.TrimSpace(req.ParentPath)
	if rawParent == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "parent_path is required"}
	}
	if hasRawTraversalSegment(rawParent) || isUNCOrWindowsDevicePrefix(rawParent) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe parent_path"}
	}
	if err := fssec.ValidateHostPathSyntax(rawParent); err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe parent_path"}
	}
	if !filepath.IsAbs(rawParent) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "parent_path must be absolute"}
	}
	cleanParent := filepath.Clean(rawParent)
	if config.IsSensitivePath(cleanParent) || policy.IsHostHardDenied(cleanParent) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "parent_path is in a forbidden directory"}
	}

	realParent, err := filepath.EvalSymlinks(cleanParent)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "parent directory not found"}
		}
		if errors.Is(err, os.ErrPermission) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "parent directory permission denied"}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "cannot resolve parent directory"}
	}
	realParent = filepath.Clean(realParent)
	if fspolicy.IsFilesystemRoot(realParent) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "creating projects directly under filesystem root is not allowed"}
	}
	if config.IsSensitivePath(realParent) || policy.IsHostHardDenied(realParent) || !policy.IsPathAllowed(realParent) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "parent_path is outside allowed_roots or forbidden"}
	}
	parentInfo, err := os.Stat(realParent)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "parent directory not found"}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "cannot access parent directory"}
	}
	if !parentInfo.IsDir() {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "parent_path must be a directory"}
	}

	// 2. Validate single-segment project directory name.
	name, rpcErr := validateNewProjectDirName(req.Name)
	if rpcErr != nil {
		return nil, rpcErr
	}

	// 3. Anti-overwrite + symlink-safe atomic mkdir.
	target := filepath.Join(realParent, name)
	if _, lerr := os.Lstat(target); lerr == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: fmt.Sprintf("path %q already exists", name)}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "cannot inspect target path"}
	}

	if err := os.Mkdir(target, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: fmt.Sprintf("path %q already exists", name)}
		}
		if errors.Is(err, os.ErrPermission) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "permission denied creating directory"}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: fmt.Sprintf("create project directory: %v", err)}
	}

	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "created directory could not be verified"}
	}
	realTarget = filepath.Clean(realTarget)
	rel, relErr := filepath.Rel(realParent, realTarget)
	if relErr != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || !policy.IsPathAllowed(realTarget) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "created directory escaped allowed parent"}
	}

	// 4. Optional `git init` using SafeGitCommand (failure does NOT delete the created directory).
	isGitRepo := false
	gitInitError := ""
	if req.InitGit {
		gitCtx, cancel := context.WithTimeout(ctx, gitInitTimeout)
		defer cancel()
		cmd, cmdErr := policy.SafeGitCommand(gitCtx, realTarget, nil, "init")
		if cmdErr != nil {
			gitInitError = sanitizeGitInitError(cmdErr.Error())
		} else if out, runErr := cmd.CombinedOutput(); runErr != nil {
			msg := strings.TrimSpace(string(out))
			if msg == "" {
				msg = runErr.Error()
			}
			gitInitError = sanitizeGitInitError(msg)
		} else {
			isGitRepo = true
		}
	}

	return &protocol.CreateProjectDirResponse{
		Path:         realTarget,
		Name:         name,
		ParentPath:   realParent,
		IsGitRepo:    isGitRepo,
		GitInitError: gitInitError,
	}, nil
}

func validateNewProjectDirName(raw string) (string, *protocol.RPCError) {
	if hasDisallowedControlChars(raw) {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project name must not contain control characters"}
	}
	if fssec.HasTrailingDotOrSpace(raw) {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project name must not end with a dot or space"}
	}
	trimmed := strings.TrimSpace(raw)
	n := utf8.RuneCountInString(trimmed)
	if n < 1 || n > maxProjectDirNameRunes {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("project name must be 1..%d characters", maxProjectDirNameRunes)}
	}
	if trimmed == "." || trimmed == ".." {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project name must not be '.' or '..'"}
	}
	if strings.ContainsAny(trimmed, `/\:`) {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project name must be a single directory name without path separators"}
	}
	if fssec.HasTrailingDotOrSpace(trimmed) || fssec.IsWindowsReservedDeviceName(trimmed) {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("project name %q is a reserved or invalid filename", trimmed)}
	}
	lower := strings.ToLower(trimmed)
	if _, forbidden := forbiddenProjectDirNames[lower]; forbidden || fspolicy.IsSensitiveDirName(trimmed) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("project name %q is forbidden", trimmed)}
	}
	return trimmed, nil
}

func sanitizeGitInitError(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "git init failed"
	}
	var b strings.Builder
	for _, r := range trimmed {
		if r == '\r' || r == '\n' || r == '\t' {
			b.WriteByte(' ')
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		if b.Len()+utf8.RuneLen(r) > maxGitInitErrorBytes {
			break
		}
		b.WriteRune(r)
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "git init failed"
	}
	return out
}
