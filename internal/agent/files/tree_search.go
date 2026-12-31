package files

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (s *Service) ListTree(projectPath, relDir string, includeIgnored bool) ([]protocol.FileTreeEntry, *protocol.RPCError) {
	projReal, dirReal, rpcErr := s.resolveSafePath(projectPath, relDir)
	if rpcErr != nil {
		return nil, rpcErr
	}
	policy := s.activePolicy()
	workroomRoot, isWorkroomProj := s.resolveWorkroomRoot(projReal)
	if policy.IsSecretTarget(projectPath, projReal, relDir, dirReal, workroomRoot) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing secret paths is blocked"}
	}
	relDirClean, err := filepath.Rel(projReal, dirReal)
	if err != nil || relDirClean == ".." || strings.HasPrefix(relDirClean, ".."+string(filepath.Separator)) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}

	dirRoot, rpcErr := openDirRootStepByStep(projReal, relDirClean)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer dirRoot.Close()

	dirFile, err := dirRoot.Open(".")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: err.Error()}
		}
		if errors.Is(err, os.ErrPermission) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: err.Error()}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	defer dirFile.Close()

	entries, err := dirFile.ReadDir(-1)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	checkChildHardDeny := policy.HasRelevantChildHardDeny(dirReal, workroomRoot)
	relPrefix := ""
	if relDirClean != "." && relDirClean != "" {
		relPrefix = filepath.ToSlash(relDirClean) + "/"
	}
	dirPrefix := dirReal
	if !strings.HasSuffix(dirPrefix, string(filepath.Separator)) {
		dirPrefix += string(filepath.Separator)
	}

	out := make([]protocol.FileTreeEntry, 0, len(entries))
	for _, e := range entries {
		name := e.Name()
		isSymlink := e.Type()&(os.ModeSymlink|os.ModeIrregular) != 0
		if !isSymlink && !includeIgnored && e.IsDir() && isDefaultIgnoredDir(name) {
			continue
		}
		entryRel := name
		if relPrefix != "" {
			entryRel = relPrefix + name
		}
		// Always block secret names, sensitive directories (.aws/.ssh/.hydra), and
		// multi-segment secret paths (e.g. .git/config) even when includeIgnored=true.
		if policy.IsSecretName(name) || policy.IsSecretPath(entryRel) {
			continue
		}

		if !isSymlink {
			if checkChildHardDeny {
				full := dirPrefix + name
				if isWorkroomProj {
					if policy.IsHostHardDeniedCanonicalWithinManagedRoot(full, workroomRoot) {
						continue
					}
				} else if policy.IsHostHardDeniedCanonical(full) {
					continue
				}
			}
			info, lerr := dirRoot.Lstat(name)
			if lerr != nil {
				continue
			}
			if !fssec.IsReparseOrSymlink(info) {
				isDir := info.IsDir()
				if !includeIgnored && isDir && isDefaultIgnoredDir(name) {
					continue
				}
				item := protocol.FileTreeEntry{
					Name:  name,
					Path:  entryRel,
					IsDir: isDir,
				}
				if !isDir {
					item.Size = info.Size()
				}
				out = append(out, item)
				continue
			}
			// Entry swapped to a symlink between ReadDir and Lstat -> fall through to strict symlink path.
		}

		// Strict symlink path: resolve target, enforce project + allowed root confinement,
		// and check secret target rules identically to ReadFile.
		full := dirPrefix + name
		_, targetReal, safeErr := s.resolveSafePath(projReal, full)
		if safeErr != nil {
			continue
		}
		if policy.IsSecretTarget(projReal, projReal, full, targetReal, workroomRoot) {
			continue
		}
		info, err := os.Stat(targetReal)
		if err != nil {
			continue
		}
		isDir := info.IsDir()
		if !includeIgnored && isDir && isDefaultIgnoredDir(name) {
			continue
		}
		item := protocol.FileTreeEntry{
			Name:  name,
			Path:  entryRel,
			IsDir: isDir,
		}
		if !isDir {
			item.Size = info.Size()
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		if cmp := compareFoldFast(out[i].Name, out[j].Name); cmp != 0 {
			return cmp < 0
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// compareFoldFast performs zero-allocation case-insensitive ASCII comparison,
// falling back to strings.ToLower only if non-ASCII bytes are encountered.
func compareFoldFast(a, b string) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		ca, cb := a[i], b[i]
		if ca >= 0x80 || cb >= 0x80 {
			la, lb := strings.ToLower(a), strings.ToLower(b)
			if la < lb {
				return -1
			}
			if la > lb {
				return 1
			}
			return 0
		}
		if ca >= 'A' && ca <= 'Z' {
			ca += 'a' - 'A'
		}
		if cb >= 'A' && cb <= 'Z' {
			cb += 'a' - 'A'
		}
		if ca != cb {
			if ca < cb {
				return -1
			}
			return 1
		}
	}
	if len(a) < len(b) {
		return -1
	}
	if len(a) > len(b) {
		return 1
	}
	return 0
}

// ListDirs lists readable subdirectories of reqPath for project/folder selection.
// It is strictly read-only, enforces ControlGuard allowlists and sensitive-path
// denylists across symlinks, and never returns file contents.
func (s *Service) ListDirs(reqPath string, showHidden bool) (*protocol.DirListResponse, *protocol.RPCError) {
	policy := s.activePolicy()
	if s.guard == nil || policy == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "guard not configured"}
	}
	allowedRoots := policy.AllowedRoots()
	if len(allowedRoots) == 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "no allowed roots configured"}
	}

	homePath := s.resolveAllowedHomeDir()
	trimmed := strings.TrimSpace(reqPath)

	var candidate string
	if trimmed == "" {
		if homePath != "" {
			candidate = homePath
		} else {
			for _, r := range allowedRoots {
				if realRoot, rpcErr := s.resolveBrowsableDir(r); rpcErr == nil {
					candidate = realRoot
					break
				}
			}
			if candidate == "" {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "no accessible allowed root directory"}
			}
		}
	} else {
		expanded, rpcErr := expandUserHome(trimmed)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if !filepath.IsAbs(expanded) {
			if runtime.GOOS == "windows" {
				if err := fssec.ValidateWindowsRelPathSyntax(expanded); err != nil {
					return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe directory path"}
				}
			} else if err := fssec.ValidateHostPathSyntax(expanded); err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe directory path"}
			}
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "directory path must be absolute"}
		}
		if err := fssec.ValidateHostPathSyntax(expanded); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe directory path"}
		}
		candidate = filepath.Clean(expanded)
	}

	dirReal, rpcErr := s.resolveBrowsableDir(candidate)
	if rpcErr != nil {
		return nil, rpcErr
	}

	rawEntries, err := os.ReadDir(dirReal)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory permission denied"}
		}
		if errors.Is(err, os.ErrNotExist) {
			return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "directory not found"}
		}
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	out := make([]protocol.DirEntry, 0, len(rawEntries))
	for _, e := range rawEntries {
		isSymlink := e.Type()&(os.ModeSymlink|os.ModeIrregular) != 0
		if !e.IsDir() && !isSymlink {
			continue
		}
		name := e.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		if policy.IsSecretName(name) {
			continue
		}
		full := filepath.Join(dirReal, name)
		var entryReal string
		if isSymlink {
			if policy.IsHostHardDenied(full) {
				continue
			}
			resolved, err := filepath.EvalSymlinks(full)
			if err != nil {
				continue
			}
			entryReal = filepath.Clean(resolved)
			info, err := os.Stat(entryReal)
			if err != nil || !info.IsDir() {
				continue
			}
		} else {
			entryReal = full
		}
		if !policy.IsPathAllowed(entryReal) {
			continue
		}
		matchedRoot, ok := s.matchingAllowedRoot(entryReal)
		if !ok || policy.HasSecretProjectPath(full, entryReal, matchedRoot) {
			continue
		}
		_, gitErr := os.Stat(filepath.Join(entryReal, ".git"))
		out = append(out, protocol.DirEntry{
			Name:      name,
			Path:      entryReal,
			IsGitRepo: gitErr == nil,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		li, lj := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		if li != lj {
			return li < lj
		}
		return out[i].Name < out[j].Name
	})

	truncated := false
	if len(out) > MaxDirListEntries {
		out = out[:MaxDirListEntries]
		truncated = true
	}

	parentPath := ""
	parent := filepath.Dir(dirReal)
	if parent != dirReal {
		if parentReal, parentErr := s.resolveBrowsableDir(parent); parentErr == nil {
			parentPath = parentReal
		}
	}

	return &protocol.DirListResponse{
		CurrentPath:             dirReal,
		ParentPath:              parentPath,
		HomePath:                homePath,
		AllowedRoots:            allowedRoots,
		Entries:                 out,
		Truncated:               truncated,
		UnrestrictedRootWarning: policy.HasUnrestrictedRoot(),
	}, nil
}

func (s *Service) resolveAllowedHomeDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	homeReal, rpcErr := s.resolveBrowsableDir(home)
	if rpcErr != nil {
		return ""
	}
	return homeReal
}

func (s *Service) resolveBrowsableDir(target string) (string, *protocol.RPCError) {
	policy := s.activePolicy()
	if policy == nil {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "guard not configured"}
	}
	trimmed := strings.TrimSpace(target)
	if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe directory path"}
	}
	absTarget, err := filepath.Abs(trimmed)
	if err != nil {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid directory path"}
	}
	absTarget = filepath.Clean(absTarget)
	if policy.IsHostHardDenied(absTarget) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing sensitive directory is blocked"}
	}
	dirReal, err := filepath.EvalSymlinks(absTarget)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", &protocol.RPCError{Code: protocol.ErrNotFound, Message: "directory not found"}
		}
		if errors.Is(err, os.ErrPermission) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory permission denied"}
		}
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid directory path"}
	}
	dirReal = filepath.Clean(dirReal)
	if !policy.IsPathAllowed(dirReal) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory outside allowed roots or blocked"}
	}
	matchedRoot, ok := s.matchingAllowedRoot(dirReal)
	if !ok {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory outside allowed roots"}
	}
	if policy.HasSecretProjectPath(absTarget, dirReal, matchedRoot) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing secret paths is blocked"}
	}
	info, err := os.Stat(dirReal)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", &protocol.RPCError{Code: protocol.ErrNotFound, Message: "directory not found"}
		}
		if errors.Is(err, os.ErrPermission) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory permission denied"}
		}
		return "", &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if !info.IsDir() {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "path is not a directory"}
	}
	return dirReal, nil
}

func expandUserHome(raw string) (string, *protocol.RPCError) {
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, "~"+string(filepath.Separator)) {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot resolve home directory"}
		}
		if raw == "~" {
			return home, nil
		}
		return filepath.Join(home, raw[2:]), nil
	}
	return raw, nil
}
