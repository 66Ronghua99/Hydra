package procutil

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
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
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(path)))
	_, ok := windowsRunnableExts[ext]
	return ok
}

// IsWindowsNativeExe reports whether path ends with .exe (case-insensitive).
func IsWindowsNativeExe(path string) bool {
	return strings.EqualFold(filepath.Ext(strings.TrimSpace(path)), ".exe")
}

// IsRunnableBinary checks whether path points to an existing regular runnable
// file on the current OS. On Unix it checks the execute mode bits (0o111); on
// Windows it checks the regular file type and PATHEXT allowlist (.exe, .cmd,
// .bat, .com), explicitly rejecting extensionless POSIX shims.
func IsRunnableBinary(path string) bool {
	return isRunnableBinaryForOS(path, runtime.GOOS)
}

func isRunnableBinaryForOS(path, goos string) bool {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
		return false
	}
	info, err := os.Stat(trimmed)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	if goos == "windows" {
		return IsWindowsRunnableExt(trimmed)
	}
	return info.Mode().Perm()&0o111 != 0
}
