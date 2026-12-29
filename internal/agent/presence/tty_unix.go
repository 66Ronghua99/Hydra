//go:build darwin || linux

package presence

import (
	"os"
	"strings"
	"syscall"
	"time"
)

// SampleTTYIdleSec reads the input access time (atime) of a Linux/macOS /dev/pts/* or /dev/ttys* device.
func SampleTTYIdleSec(ttyPath string, now time.Time) (int64, bool) {
	if strings.TrimSpace(ttyPath) == "" {
		return 0, false
	}
	info, err := os.Stat(ttyPath)
	if err != nil {
		return 0, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	atime := statAccessTime(stat)
	idle := now.Unix() - atime.Unix()
	if idle < 0 {
		idle = 0
	}
	return idle, true
}
