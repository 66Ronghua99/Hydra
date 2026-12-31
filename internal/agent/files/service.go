package files

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	MaxFileReadBytes          = 4 << 20 // 4 MiB
	DefaultContextEmbedBytes  = 64 << 10
	MaxGitDiffBytes           = 2 << 20 // 2 MiB
	MaxDirListEntries         = 500
	MaxSearchInspectedEntries = 20000
	DefaultSearchLimit        = 30
	MaxSearchLimit            = 50

	binaryProbeBytes  = 8192
	maxGitStderrBytes = 8 << 10
	maxSearchDepth    = 128
)

// MountPolicy defines optional managed-workspace authorization and write-protection
// hooks (e.g. Workroom worktrees and scratch directories) without coupling files
// directly to coworker orchestration.
type MountPolicy interface {
	ResolveAllowedRoot(resolvedPath string) (string, bool)
	CheckPathWritable(targetReal, scopeID string, blockAncestorOfRO bool) *protocol.RPCError
}

// ContextFile describes a validated, read-only project file prepared for prompt context injection.
type ContextFile struct {
	RelPath   string
	AbsPath   string
	URI       string
	MIMEType  string
	StartLine int
	EndLine   int
	Mode      string // "embedded" | "link"
	Content   string
	SizeBytes int64
}

var defaultIgnoredDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	".venv":        true,
	"__pycache__":  true,
}

func isDefaultIgnoredDir(name string) bool {
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		name = strings.ToLower(name)
	}
	return defaultIgnoredDirs[name]
}

type Service struct {
	guard         *guard.Guard
	policy        *fspolicy.Policy // optional static policy fallback when guard is nil (e.g. unit tests)
	secretGlobs   []string
	policyMu      sync.RWMutex
	basePolicy    *fspolicy.Policy
	derivedPolicy *fspolicy.Policy
	mountPolicy   MountPolicy
}

func NewService(g *guard.Guard, secretGlobs []string) *Service {
	globs := append([]string(nil), secretGlobs...)
	var base, derived *fspolicy.Policy
	if g != nil {
		if p := g.FSPolicy(); p != nil {
			base = p
			if len(globs) > 0 {
				derived = p.WithExtraSecretGlobs(globs)
			} else {
				derived = p
			}
		}
	}
	return &Service{
		guard:         g,
		secretGlobs:   globs,
		basePolicy:    base,
		derivedPolicy: derived,
	}
}

// SetMountPolicy registers an optional MountPolicy for managed workspace browsing
// and read-only/archived write enforcement.
func (s *Service) SetMountPolicy(mp MountPolicy) {
	s.mountPolicy = mp
}

func (s *Service) activePolicy() *fspolicy.Policy {
	if s == nil {
		return nil
	}
	if s.guard == nil {
		return s.policy
	}
	cur := s.guard.FSPolicy()
	if cur == nil {
		return s.policy
	}
	s.policyMu.RLock()
	if cur == s.basePolicy && s.derivedPolicy != nil {
		p := s.derivedPolicy
		s.policyMu.RUnlock()
		return p
	}
	s.policyMu.RUnlock()

	s.policyMu.Lock()
	defer s.policyMu.Unlock()
	if cur == s.basePolicy && s.derivedPolicy != nil {
		return s.derivedPolicy
	}
	derived := cur
	if len(s.secretGlobs) > 0 {
		derived = cur.WithExtraSecretGlobs(s.secretGlobs)
	}
	s.basePolicy = cur
	s.derivedPolicy = derived
	return derived
}

func (s *Service) resolveWorkroomRoot(target string) (string, bool) {
	policy := s.activePolicy()
	if s.mountPolicy == nil || policy == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return "", false
	}
	if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return "", false
	}
	if !filepath.IsAbs(trimmed) {
		return "", false
	}
	cleanTarget := filepath.Clean(trimmed)
	resolved, err := filepath.EvalSymlinks(cleanTarget)
	if err != nil {
		return "", false
	}
	workroomRoot, ok := s.mountPolicy.ResolveAllowedRoot(filepath.Clean(resolved))
	if !ok {
		return "", false
	}
	if !policy.IsManagedRootIngressAllowed(cleanTarget, workroomRoot) {
		return "", false
	}
	return workroomRoot, true
}

func (s *Service) isPathAllowed(target string) bool {
	policy := s.activePolicy()
	if policy == nil {
		return false
	}
	if policy.IsPathAllowed(target) {
		return true
	}
	_, ok := s.resolveWorkroomRoot(target)
	return ok
}

func (s *Service) matchingAllowedRoot(resolved string) (string, bool) {
	policy := s.activePolicy()
	if policy == nil {
		return "", false
	}
	best := ""
	for _, root := range policy.AllowedRoots() {
		if fspolicy.IsSameOrUnder(resolved, root) && len(root) > len(best) {
			best = root
		}
	}
	if workroomRoot, ok := s.resolveWorkroomRoot(resolved); ok && fspolicy.IsSameOrUnder(resolved, workroomRoot) && len(workroomRoot) > len(best) {
		best = workroomRoot
	}
	return best, best != ""
}

func (s *Service) resolveSafePath(projectPath, target string) (string, string, *protocol.RPCError) {
	policy := s.activePolicy()
	if s.guard == nil || policy == nil {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "guard not configured"}
	}
	trimmedProject := strings.TrimSpace(projectPath)
	if trimmedProject == "" {
		return "", "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project path is required"}
	}
	if !filepath.IsAbs(trimmedProject) {
		if runtime.GOOS == "windows" {
			if err := fssec.ValidateWindowsRelPathSyntax(trimmedProject); err != nil {
				return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe project path"}
			}
		} else if err := fssec.ValidateHostPathSyntax(trimmedProject); err != nil {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe project path"}
		}
		return "", "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project path must be absolute"}
	}
	if err := fssec.ValidateHostPathSyntax(trimmedProject); err != nil {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe project path"}
	}
	if !s.isPathAllowed(projectPath) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "project outside allowed roots"}
	}
	absProj := filepath.Clean(trimmedProject)

	projReal, err := filepath.EvalSymlinks(absProj)
	if err != nil {
		return "", "", &protocol.RPCError{Code: protocol.ErrNotFound, Message: "project not found"}
	}
	projReal = filepath.Clean(projReal)
	if fspolicy.IsFilesystemRoot(projReal) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "filesystem root cannot be opened as a project"}
	}
	if !s.isPathAllowed(projReal) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "project outside allowed roots"}
	}
	matchedRoot, ok := s.matchingAllowedRoot(projReal)
	if !ok {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "project outside allowed roots"}
	}
	workroomRoot, isWorkroomProj := s.resolveWorkroomRoot(projReal)
	if isWorkroomProj {
		if !policy.IsManagedRootIngressAllowed(absProj, workroomRoot) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing sensitive paths is blocked"}
		}
		if policy.IsHostHardDeniedWithinManagedRoot(projReal, workroomRoot) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing sensitive paths is blocked"}
		}
		matchedRoot = workroomRoot
	}
	if policy.HasSecretProjectPath(absProj, projReal, matchedRoot) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing secret paths is blocked"}
	}
	projInfo, err := os.Stat(projReal)
	if err != nil {
		return "", "", &protocol.RPCError{Code: protocol.ErrNotFound, Message: "project not found"}
	}
	if !projInfo.IsDir() {
		return "", "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "project path is not a directory"}
	}

	if target == "" || target == "." {
		return projReal, projReal, nil
	}
	if runtime.GOOS == "windows" {
		if filepath.IsAbs(target) || target[0] == '\\' || target[0] == '/' || strings.ContainsRune(target, ':') {
			if err := fssec.ValidateWindowsPathSyntax(target); err != nil {
				return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
			}
		} else if err := fssec.ValidateWindowsRelPathSyntax(target); err != nil {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
		}
	} else if err := fssec.ValidateHostPathSyntax(target); err != nil {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
	}

	var candidate string
	if filepath.IsAbs(target) {
		candidate = filepath.Clean(target)
	} else {
		candidate = filepath.Join(projReal, target)
		if !fspolicy.IsSameOrUnder(candidate, projReal) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
		}
	}
	if isWorkroomProj {
		if policy.IsHostHardDeniedWithinManagedRoot(candidate, workroomRoot) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing sensitive paths is blocked"}
		}
	} else if policy.IsHostHardDenied(candidate) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing sensitive paths is blocked"}
	}

	realTarget, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		if filepath.IsAbs(target) && !fspolicy.IsSameOrUnder(candidate, projReal) && !fspolicy.IsSameOrUnder(candidate, absProj) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
		}
		if errors.Is(err, os.ErrPermission) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path permission denied"}
		}
		return "", "", &protocol.RPCError{Code: protocol.ErrNotFound, Message: "path not found"}
	}
	realTarget = filepath.Clean(realTarget)
	if !fspolicy.IsSameOrUnder(realTarget, projReal) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}
	if !s.isPathAllowed(realTarget) {
		return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path outside allowed roots"}
	}
	return projReal, realTarget, nil
}

// openDirRootStepByStep opens projReal with os.OpenRoot and walks each segment
// of relDir one component at a time via Lstat + OpenRoot so intermediate
// symlink swaps cannot escape projReal between validation and I/O (TOCTOU).
func openDirRootStepByStep(projReal, relDir string) (*os.Root, *protocol.RPCError) {
	cur, err := os.OpenRoot(projReal)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "project not found"}
		}
		if errors.Is(err, os.ErrPermission) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: err.Error()}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	cleanRel := filepath.Clean(relDir)
	if cleanRel == "" || cleanRel == "." {
		return cur, nil
	}
	if cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) || filepath.IsAbs(cleanRel) {
		_ = cur.Close()
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}
	for _, seg := range strings.Split(filepath.ToSlash(cleanRel), "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			_ = cur.Close()
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
		}
		info, lerr := cur.Lstat(seg)
		if lerr != nil {
			_ = cur.Close()
			if errors.Is(lerr, os.ErrNotExist) {
				return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: lerr.Error()}
			}
			if errors.Is(lerr, os.ErrPermission) || strings.Contains(lerr.Error(), "escapes") {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: lerr.Error()}
			}
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: lerr.Error()}
		}
		if fssec.IsReparseOrSymlink(info) {
			_ = cur.Close()
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "symlink directory traversal blocked"}
		}
		if !info.IsDir() {
			_ = cur.Close()
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "path is not a directory"}
		}
		next, oerr := cur.OpenRoot(seg)
		_ = cur.Close()
		if oerr != nil {
			if errors.Is(oerr, os.ErrNotExist) {
				return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: oerr.Error()}
			}
			if errors.Is(oerr, os.ErrPermission) || strings.Contains(oerr.Error(), "escapes") {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: oerr.Error()}
			}
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: oerr.Error()}
		}
		cur = next
	}
	return cur, nil
}

// openFileStepByStep opens relPath inside projReal by traversing every parent
// directory step-by-step via openDirRootStepByStep and opening the leaf with
// non-following read-only flags.
func openFileStepByStep(projReal, relPath string) (*os.File, *protocol.RPCError) {
	cleanRel := filepath.Clean(relPath)
	if cleanRel == "" || cleanRel == "." {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot read directory as file"}
	}
	if cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) || filepath.IsAbs(cleanRel) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}
	dirRel := filepath.Dir(cleanRel)
	base := filepath.Base(cleanRel)
	dirRoot, rpcErr := openDirRootStepByStep(projReal, dirRel)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer dirRoot.Close()

	if linfo, lerr := dirRoot.Lstat(base); lerr == nil && fssec.IsReparseOrSymlink(linfo) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "symlink file open blocked"}
	}

	f, err := dirRoot.OpenFile(base, openReadOnlyFlags, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: err.Error()}
		}
		if errors.Is(err, os.ErrPermission) || strings.Contains(err.Error(), "escapes") {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: err.Error()}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	return f, nil
}
