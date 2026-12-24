package procutil

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

var windowsRunnableExts = map[string]struct{}{
	".exe": {},
	".cmd": {},
	".bat": {},
	".com": {},
}

// IsWindowsRunnableExt reports whether path has an allowlisted Windows executable
// extension (.exe, .cmd, .bat, .com). Extensionless POSIX shims are rejected.
func IsWindowsRunnableExt(path string) bool {
	if path == "" || strings.TrimSpace(path) == "" {
		return false
	}
	ext := strings.ToLower(filepath.Ext(path))
	_, ok := windowsRunnableExts[ext]
	return ok
}

// IsWindowsNativeExe reports whether path ends with .exe (case-insensitive).
func IsWindowsNativeExe(path string) bool {
	if path == "" || strings.TrimSpace(path) == "" {
		return false
	}
	return strings.EqualFold(filepath.Ext(path), ".exe")
}

// IsRunnableBinary checks whether path points to an existing regular runnable
// file on the current OS. On Unix it checks the execute mode bits (0o111); on
// Windows it performs zero-syscall UNC/device/ADS/extension validation BEFORE
// any os.Stat call, then verifies a regular file with PATHEXT allowlist
// (.exe, .cmd, .bat, .com), explicitly rejecting extensionless POSIX shims.
func IsRunnableBinary(path string) bool {
	return isRunnableBinaryForOS(path, runtime.GOOS)
}

// ValidateWindowsBinaryPath performs zero-syscall safety validation of a
// Windows executable path BEFORE any filesystem syscall (preventing UNC NTLM
// leaks, device/extended namespace paths, NTFS ADS, reserved device names,
// trailing dots/spaces, and extensionless POSIX shims).
func ValidateWindowsBinaryPath(path string) error {
	if path == "" || strings.TrimSpace(path) == "" || strings.ContainsAny(path, "\x00\r\n") {
		return fssec.ErrUnsafeWindowsPath
	}
	// Reject any leading separator (UNC \\, //, \/, /\, extended \\?\, device \\.\, \??\, or root-relative).
	if path[0] == '\\' || path[0] == '/' {
		return fssec.ErrUnsafeWindowsPath
	}
	// If the path has a drive prefix (X:...), validate as strict absolute Windows path
	// (rejecting drive-relative X:foo, ADS, reserved device names, trailing dot/space, drive root).
	if len(path) >= 2 && ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) && path[1] == ':' {
		if err := fssec.ValidateWindowsPathSyntax(path); err != nil {
			return err
		}
	} else {
		// Relative path (e.g. "tool.exe" or "sub\tool.exe"): reject any ':', reserved names, trailing dot/space, traversal.
		if err := fssec.ValidateWindowsRelPathSyntax(path); err != nil {
			return err
		}
	}
	if !IsWindowsRunnableExt(path) {
		return fssec.ErrUnsafeWindowsPath
	}
	return nil
}

func isRunnableBinaryForOS(path, goos string) bool {
	if path == "" || strings.TrimSpace(path) == "" || strings.ContainsAny(path, "\x00\r\n") {
		return false
	}
	if goos == "windows" {
		if err := ValidateWindowsBinaryPath(path); err != nil {
			return false
		}
		info, err := os.Stat(path)
		return err == nil && info.Mode().IsRegular()
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}
