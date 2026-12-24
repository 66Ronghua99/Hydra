//go:build !windows

package fssec

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// EnsurePrivateDir creates dir (if missing) and tightens its Unix permissions to 0700,
// refusing to chmod symlinks or root/temp directories.
func EnsurePrivateDir(dir string) error {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return fmt.Errorf("directory path is required")
	}
	clean := filepath.Clean(trimmed)
	if info, err := os.Lstat(clean); err == nil {
		if IsReparseOrSymlink(info) {
			return fmt.Errorf("refusing to restrict symlink directory %q", clean)
		}
		if !info.IsDir() {
			return fmt.Errorf("path %q exists and is not a directory", clean)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.MkdirAll(clean, 0o700); err != nil {
		return err
	}
	if clean != "/" && clean != "." && clean != filepath.Clean(os.TempDir()) {
		if err := os.Chmod(clean, 0o700); err != nil {
			return err
		}
	}
	return nil
}

// RestrictDir tightens an existing non-symlink directory to 0700 on Unix.
func RestrictDir(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	info, err := os.Lstat(clean)
	if err != nil {
		return err
	}
	if IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to restrict symlink directory %q", clean)
	}
	if !info.IsDir() {
		return fmt.Errorf("path %q is not a directory", clean)
	}
	return os.Chmod(clean, 0o700)
}

// RestrictFile tightens an existing regular non-symlink file to 0600 on Unix.
func RestrictFile(path string) error {
	clean := filepath.Clean(strings.TrimSpace(path))
	info, err := os.Lstat(clean)
	if err != nil {
		return err
	}
	if IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to restrict symlink file %q", clean)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("refusing to restrict non-regular file %q", clean)
	}
	return os.Chmod(clean, 0o600)
}

func restrictOpenTempFileBeforeWrite(_ *os.File) error {
	return nil
}
