package orch

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
)

// HasTraversalSegment reports whether p contains any lexical ".." path segment.
func HasTraversalSegment(p string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(p), "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// IsPathWithin reports whether target equals base or lies strictly underneath base,
// delegating host OS case-sensitivity rules to fspolicy.IsSameOrUnder.
func IsPathWithin(base, target string) bool {
	if strings.TrimSpace(base) == "" || strings.TrimSpace(target) == "" {
		return false
	}
	cleanBase := filepath.Clean(base)
	cleanTarget := filepath.Clean(target)
	if !filepath.IsAbs(cleanBase) || !filepath.IsAbs(cleanTarget) {
		absBase, errB := filepath.Abs(cleanBase)
		absTarget, errT := filepath.Abs(cleanTarget)
		if errB != nil || errT != nil {
			return false
		}
		cleanBase = filepath.Clean(absBase)
		cleanTarget = filepath.Clean(absTarget)
	}
	return fspolicy.IsSameOrUnder(cleanTarget, cleanBase)
}

// ResolveExistingPrefix canonicalizes the deepest existing ancestor of p via
// EvalSymlinks and re-appends any non-existent trailing segments, rejecting
// dangling symlinks along the path.
func ResolveExistingPrefix(p string) (string, error) {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(resolved), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("eval symlinks %q: %w", clean, err)
	}

	var tail []string
	cur := clean
	for {
		info, lerr := os.Lstat(cur)
		if lerr == nil {
			resolved, evalErr := filepath.EvalSymlinks(cur)
			if evalErr != nil {
				if info.Mode()&os.ModeSymlink != 0 {
					return "", fmt.Errorf("dangling symlink %q: %w", cur, evalErr)
				}
				return "", fmt.Errorf("eval symlinks %q: %w", cur, evalErr)
			}
			parts := append([]string{filepath.Clean(resolved)}, tail...)
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(lerr, os.ErrNotExist) {
			return "", fmt.Errorf("lstat %q: %w", cur, lerr)
		}

		parent := filepath.Dir(cur)
		if parent == cur {
			return clean, nil
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
	}
}

// EnsureContainedPath verifies that target does not escape baseDir via lexical
// traversal, escaping intermediate/leaf symlinks, or dangling symlinks.
func EnsureContainedPath(baseDir, target string) error {
	if strings.ContainsAny(baseDir, "\x00\r\n") || strings.ContainsAny(target, "\x00\r\n") {
		return fmt.Errorf("path contains control characters")
	}
	if HasTraversalSegment(target) {
		return fmt.Errorf("path %q must not contain traversal segments", target)
	}
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return fmt.Errorf("resolve base dir: %w", err)
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return fmt.Errorf("resolve target path: %w", err)
	}
	cleanBase := filepath.Clean(absBase)
	cleanTarget := filepath.Clean(absTarget)

	resolvedBase, err := ResolveExistingPrefix(cleanBase)
	if err != nil {
		return err
	}
	resolvedTarget, err := ResolveExistingPrefix(cleanTarget)
	if err != nil {
		return err
	}
	if !IsPathWithin(resolvedBase, resolvedTarget) {
		return fmt.Errorf("path %q escapes base directory %q", target, baseDir)
	}

	// Walk every intermediate component between baseDir and target so an escaping
	// intermediate symlink cannot be masked by a subsequent symlink bouncing back inside baseDir.
	var walkRoot, walkRel string
	if IsPathWithin(cleanBase, cleanTarget) {
		walkRoot = cleanBase
		walkRel, _ = filepath.Rel(cleanBase, cleanTarget)
	} else if IsPathWithin(resolvedBase, cleanTarget) {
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
				return fmt.Errorf("lstat %q: %w", cur, lerr)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				res, evalErr := filepath.EvalSymlinks(cur)
				if evalErr != nil {
					return fmt.Errorf("dangling symlink %q: %w", cur, evalErr)
				}
				if !IsPathWithin(resolvedBase, filepath.Clean(res)) {
					return fmt.Errorf("symlinked path %q escapes base directory %q", cur, baseDir)
				}
			}
		}
	}

	return nil
}

// ReadFileNoSymlink verifies containment under baseDir, refuses symlinks and
// non-regular files at target, and reads up to maxBytes (unlimited when <= 0).
func ReadFileNoSymlink(baseDir, target string, maxBytes int64) ([]byte, error) {
	if err := EnsureContainedPath(baseDir, target); err != nil {
		return nil, err
	}
	info, err := os.Lstat(target)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("symlink or non-regular file not permitted at %q", target)
	}
	f, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fstat, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !fstat.Mode().IsRegular() || !os.SameFile(info, fstat) {
		return nil, fmt.Errorf("file %q changed or is non-regular during open", target)
	}
	if maxBytes > 0 {
		data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > maxBytes {
			return nil, fmt.Errorf("file %q exceeds %d byte limit", target, maxBytes)
		}
		return data, nil
	}
	return io.ReadAll(f)
}

// WriteFileNoSymlink verifies containment under baseDir, refuses overwriting an
// existing symlink or non-regular file, and writes data atomically with perm.
func WriteFileNoSymlink(baseDir, target string, data []byte, perm os.FileMode) error {
	if err := EnsureContainedPath(baseDir, target); err != nil {
		return err
	}
	if info, err := os.Lstat(target); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("symlink or non-regular file not permitted at %q", target)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return AtomicWriteFile(target, data, perm)
}

// AtomicWriteFile writes data to a temporary sibling file, chmods, fsyncs, and
// atomically renames it into place at path.
func AtomicWriteFile(path string, data []byte, perm os.FileMode) error {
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

// EnsureSubdirNoSymlink resolves baseDir via EvalSymlinks and creates/verifies
// every single-segment path component in parts underneath it as a 0700 non-symlink directory.
func EnsureSubdirNoSymlink(baseDir string, parts ...string) (string, error) {
	if strings.TrimSpace(baseDir) == "" {
		return "", fmt.Errorf("base dir is not configured")
	}
	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return "", fmt.Errorf("create base dir: %w", err)
	}
	resolvedBase, err := filepath.EvalSymlinks(baseDir)
	if err != nil {
		return "", fmt.Errorf("resolve base dir: %w", err)
	}
	resolvedBase = filepath.Clean(resolvedBase)
	cur := resolvedBase
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, "/\\\x00\r\n") {
			return "", fmt.Errorf("invalid subdirectory segment %q", part)
		}
		cur = filepath.Join(cur, part)
		if !IsPathWithin(resolvedBase, cur) {
			return "", fmt.Errorf("subdirectory %q escapes base directory %q", cur, resolvedBase)
		}
		if info, lErr := os.Lstat(cur); lErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return "", fmt.Errorf("symlink not permitted in directory %q", cur)
			}
			if !info.IsDir() {
				return "", fmt.Errorf("expected directory at path %q", cur)
			}
		} else if os.IsNotExist(lErr) {
			if mkErr := os.Mkdir(cur, 0o700); mkErr != nil {
				if !os.IsExist(mkErr) {
					return "", fmt.Errorf("create directory %q: %w", cur, mkErr)
				}
				info2, lErr2 := os.Lstat(cur)
				if lErr2 != nil {
					return "", fmt.Errorf("stat directory %q: %w", cur, lErr2)
				}
				if info2.Mode()&os.ModeSymlink != 0 {
					return "", fmt.Errorf("symlink not permitted in directory %q", cur)
				}
				if !info2.IsDir() {
					return "", fmt.Errorf("expected directory at path %q", cur)
				}
			}
		} else {
			return "", fmt.Errorf("stat directory %q: %w", cur, lErr)
		}
	}
	return cur, nil
}
