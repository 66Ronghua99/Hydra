package fssec

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const (
	atomicRenameMaxAttempts = 5
	atomicRenameBaseBackoff = 20 * time.Millisecond
)

// WriteFileAtomic atomically writes data to path via a temp file in the same
// directory, tightens permissions/Protected DACL BEFORE writing secret bytes
// (preserving exact Unix perm bits such as 0o700/0o400/0o600), syncs, and
// renames into place with bounded retry on Windows sharing violations.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	return writeFileAtomicWithRename(path, data, perm, os.Rename, isTransientRenameErr, time.Sleep)
}

func writeFileAtomicWithRename(
	path string,
	data []byte,
	perm os.FileMode,
	renameFn func(oldpath, newpath string) error,
	retryableFn func(error) bool,
	sleepFn func(time.Duration),
) error {
	if runtime.GOOS == "windows" {
		if err := ValidateWindowsPathSyntax(path); err != nil {
			// Allow relative paths only after checking they contain no unsafe syntax.
			if relErr := ValidateWindowsRelPathSyntax(path); relErr != nil {
				return err
			}
		}
	}
	dir := filepath.Dir(path)
	if perm&0o077 == 0 {
		if err := EnsurePrivateDir(dir); err != nil {
			return err
		}
	} else {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}

	// Refuse to overwrite an existing symlink or NTFS Reparse Point.
	if err := ensureNotReparseOrSymlinkIfExists(path); err != nil {
		return err
	}

	tmp, err := os.CreateTemp(dir, ".hydra-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = os.Remove(tmpName)
		}
	}()

	// Tighten permissions/Protected DACL BEFORE writing any bytes to eliminate
	// any disclosure window on Windows and preserve exact Unix mode bits (e.g. 0o700, 0o400).
	if runtime.GOOS == "windows" {
		if perm&0o077 == 0 {
			if err := restrictOpenTempFileBeforeWrite(tmp); err != nil {
				return err
			}
		}
	} else {
		if err := tmp.Chmod(perm); err != nil {
			return err
		}
	}

	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}

	var renameErr error
	backoff := atomicRenameBaseBackoff
	for attempt := 0; attempt < atomicRenameMaxAttempts; attempt++ {
		if err := ensureNotReparseOrSymlinkIfExists(path); err != nil {
			return err
		}
		renameErr = renameFn(tmpName, path)
		if renameErr == nil {
			cleanup = false
			return nil
		}
		if retryableFn == nil || !retryableFn(renameErr) || attempt == atomicRenameMaxAttempts-1 {
			return renameErr
		}
		if sleepFn != nil {
			sleepFn(backoff)
		}
		backoff *= 2
	}
	return renameErr
}

func ensureNotReparseOrSymlinkIfExists(path string) error {
	if info, err := os.Lstat(path); err == nil {
		if IsReparseOrSymlink(info) {
			return fmt.Errorf("refusing to overwrite reparse point or symlink %q", path)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	return nil
}
