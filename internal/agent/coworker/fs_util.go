package coworker

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateAndSanitizeSkills(skills []string) ([]string, error) {
	if len(skills) == 0 {
		return nil, nil
	}
	if len(skills) > MaxCoworkerSkills*4 {
		return nil, fmt.Errorf("%w: too many skills (max %d)", ErrInvalidInput, MaxCoworkerSkills)
	}
	out := make([]string, 0, len(skills))
	seen := make(map[string]struct{}, len(skills))
	for _, s := range skills {
		if hasControlChar(s) {
			return nil, fmt.Errorf("%w: skill must not contain control characters", ErrInvalidInput)
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) > MaxCoworkerSkillLength || len(trimmed) > MaxCoworkerSkillLength*4 {
			return nil, fmt.Errorf("%w: skill exceeds %d characters", ErrInvalidInput, MaxCoworkerSkillLength)
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		if len(out) >= MaxCoworkerSkills {
			return nil, fmt.Errorf("%w: too many skills (max %d)", ErrInvalidInput, MaxCoworkerSkills)
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out, nil
}

func sanitizeSkills(skills []string) []string {
	if len(skills) == 0 {
		return nil
	}
	out := make([]string, 0, min(len(skills), MaxCoworkerSkills))
	seen := make(map[string]struct{}, min(len(skills), MaxCoworkerSkills))
	for _, s := range skills {
		if hasControlChar(s) {
			continue
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" || utf8.RuneCountInString(trimmed) > MaxCoworkerSkillLength || len(trimmed) > MaxCoworkerSkillLength*4 {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
		if len(out) >= MaxCoworkerSkills {
			break
		}
	}
	return out
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create parent dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Chmod(perm); err != nil {
		cleanup()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("rename temp file to %s: %w", path, err)
	}
	return nil
}

func hasTraversalSegment(p string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(p), "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isPathWithin(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

// ensureContainedPath verifies that target does not escape baseDir via lexical
// traversal, escaping intermediate/leaf symlinks, or dangling symlinks.
// It canonicalizes existing prefixes so callers may pass either raw or
// EvalSymlinks-resolved paths (e.g. /var vs /private/var on macOS).
func ensureContainedPath(baseDir, target string) error {
	if strings.ContainsAny(baseDir, "\x00\r\n") || strings.ContainsAny(target, "\x00\r\n") {
		return fmt.Errorf("%w: path contains control characters", ErrInvalidInput)
	}
	if hasTraversalSegment(target) {
		return fmt.Errorf("%w: path %q must not contain traversal segments", ErrInvalidInput, target)
	}
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return fmt.Errorf("%w: resolve base dir: %v", ErrInvalidInput, err)
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return fmt.Errorf("%w: resolve target path: %v", ErrInvalidInput, err)
	}
	cleanBase := filepath.Clean(absBase)
	cleanTarget := filepath.Clean(absTarget)

	resolvedBase, err := resolveExistingPrefix(cleanBase)
	if err != nil {
		return err
	}
	resolvedTarget, err := resolveExistingPrefix(cleanTarget)
	if err != nil {
		return err
	}
	if !isPathWithin(resolvedBase, resolvedTarget) {
		return fmt.Errorf("%w: path %q escapes base directory %q", ErrInvalidInput, target, baseDir)
	}

	// Walk every intermediate component between baseDir and target so an escaping
	// intermediate symlink cannot be masked by a subsequent symlink bouncing back inside baseDir.
	var walkRoot, walkRel string
	if isPathWithin(cleanBase, cleanTarget) {
		walkRoot = cleanBase
		walkRel, _ = filepath.Rel(cleanBase, cleanTarget)
	} else if isPathWithin(resolvedBase, cleanTarget) {
		walkRoot = resolvedBase
		walkRel, _ = filepath.Rel(resolvedBase, cleanTarget)
	} else {
		walkRoot = resolvedBase
		walkRel, _ = filepath.Rel(resolvedBase, resolvedTarget)
	}

	if walkRel != "" && walkRel != "." {
		cur := walkRoot
		for _, seg := range strings.Split(filepath.ToSlash(walkRel), "/") {
			if seg == "" || seg == "." {
				continue
			}
			cur = filepath.Join(cur, seg)
			info, lerr := os.Lstat(cur)
			if lerr != nil {
				if errors.Is(lerr, os.ErrNotExist) {
					break
				}
				return fmt.Errorf("%w: lstat %q: %v", ErrInvalidInput, cur, lerr)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				res, evalErr := filepath.EvalSymlinks(cur)
				if evalErr != nil {
					return fmt.Errorf("%w: dangling symlink %q: %v", ErrInvalidInput, cur, evalErr)
				}
				if !isPathWithin(resolvedBase, filepath.Clean(res)) {
					return fmt.Errorf("%w: symlinked path %q escapes base directory %q", ErrInvalidInput, cur, baseDir)
				}
			}
		}
	}

	return nil
}

func resolveExistingPrefix(p string) (string, error) {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(resolved), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("%w: eval symlinks %q: %v", ErrInvalidInput, clean, err)
	}

	// Walk up until we find an existing ancestor, rejecting any dangling symlink
	// along the path, resolve the existing ancestor, and re-append the non-existent suffix.
	var tail []string
	cur := clean
	for {
		info, lerr := os.Lstat(cur)
		if lerr == nil {
			resolved, evalErr := filepath.EvalSymlinks(cur)
			if evalErr != nil {
				if info.Mode()&os.ModeSymlink != 0 {
					return "", fmt.Errorf("%w: dangling symlink %q: %v", ErrInvalidInput, cur, evalErr)
				}
				return "", fmt.Errorf("%w: eval symlinks %q: %v", ErrInvalidInput, cur, evalErr)
			}
			parts := append([]string{filepath.Clean(resolved)}, tail...)
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(lerr, os.ErrNotExist) {
			return "", fmt.Errorf("%w: lstat %q: %v", ErrInvalidInput, cur, lerr)
		}

		parent := filepath.Dir(cur)
		if parent == cur {
			return clean, nil
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
	}
}

func maxModTime(paths ...string) int64 {
	var latest int64
	for _, p := range paths {
		if info, err := os.Stat(p); err == nil {
			if ts := info.ModTime().Unix(); ts > latest {
				latest = ts
			}
		}
	}
	return latest
}
