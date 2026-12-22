package presence

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const desktopIdleCacheTTL = 5 * time.Second

var (
	desktopIdleMu     sync.Mutex
	desktopIdleCached int64
	desktopIdleOK     bool
	desktopIdleExpiry time.Time
)

// Decision is the presence engine's notification / auto-read verdict.
type Decision string

const (
	DecisionNotifyNow Decision = "notify_now"
	DecisionWaitGrace Decision = "wait_grace"
	DecisionAutoRead  Decision = "auto_read"
)

// ActivitySnapshot captures server-side (tmux/TTY) and desktop (HID) idle signals.
type ActivitySnapshot struct {
	HasTmux        bool
	TmuxAttached   bool
	TmuxIdleSec    int64
	HasTTY         bool
	TTYIdleSec     int64
	HasDesktopHID  bool
	DesktopIdleSec int64
	ScreenLocked   bool
}

// EvaluateTurnCompletion decides whether a completed turn should notify immediately
// or enter the short grace window to observe local keyboard activity.
func EvaluateTurnCompletion(origin string, watched bool, snap ActivitySnapshot, idleThresholdSec int64) Decision {
	if origin == "remote" || watched {
		return DecisionNotifyNow
	}
	if idleThresholdSec <= 0 {
		idleThresholdSec = 120
	}
	if snap.HasTmux {
		if !snap.TmuxAttached || snap.TmuxIdleSec >= idleThresholdSec {
			return DecisionNotifyNow
		}
		return DecisionWaitGrace
	}
	if snap.HasTTY {
		if snap.TTYIdleSec >= idleThresholdSec {
			return DecisionNotifyNow
		}
		return DecisionWaitGrace
	}
	if snap.HasDesktopHID {
		if snap.ScreenLocked || snap.DesktopIdleSec >= idleThresholdSec {
			return DecisionNotifyNow
		}
		return DecisionWaitGrace
	}
	return DecisionNotifyNow
}

// EvaluateAfterGrace checks whether fresh keyboard activity occurred during the grace window.
// Because a non-zero grace window elapses between before and after, an idle counter that
// decreased or remained equal (including staying at 0 while actively typing) indicates new input.
func EvaluateAfterGrace(before, after ActivitySnapshot) Decision {
	if before.HasTmux && after.HasTmux {
		if after.TmuxAttached && after.TmuxIdleSec >= 0 && after.TmuxIdleSec <= before.TmuxIdleSec {
			return DecisionAutoRead
		}
		return DecisionNotifyNow
	}
	if before.HasTTY && after.HasTTY {
		if after.TTYIdleSec >= 0 && after.TTYIdleSec <= before.TTYIdleSec {
			return DecisionAutoRead
		}
		return DecisionNotifyNow
	}
	if before.HasDesktopHID && after.HasDesktopHID {
		if !after.ScreenLocked && after.DesktopIdleSec >= 0 && after.DesktopIdleSec <= before.DesktopIdleSec {
			return DecisionAutoRead
		}
		return DecisionNotifyNow
	}
	return DecisionNotifyNow
}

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

// SampleDesktopIdleSec returns macOS HID idle seconds via narrowed ioreg output
// with a bounded 5s TTL cache (pure Go, no CGO, no-op on headless Linux).
func SampleDesktopIdleSec(ctx context.Context) (int64, bool) {
	if runtime.GOOS != "darwin" {
		return 0, false
	}
	now := time.Now()
	desktopIdleMu.Lock()
	if now.Before(desktopIdleExpiry) {
		val, ok := desktopIdleCached, desktopIdleOK
		desktopIdleMu.Unlock()
		return val, ok
	}
	desktopIdleMu.Unlock()
	return SampleDesktopIdleSecFresh(ctx)
}

// SampleDesktopIdleSecFresh queries macOS IOHIDSystem HIDIdleTime directly (bypassing
// the 5s TTL cache) and refreshes the cache. Used for post-grace presence comparisons.
func SampleDesktopIdleSecFresh(ctx context.Context) (int64, bool) {
	if runtime.GOOS != "darwin" {
		return 0, false
	}
	// -r -d 1 narrows IOKit output from ~308 KiB to ~4 KiB (~75x smaller) while remaining
	// pure Go / CGO_ENABLED=0 cross-compile safe.
	out, err := exec.CommandContext(ctx, "ioreg", "-r", "-d", "1", "-c", "IOHIDSystem").Output()
	if err != nil {
		return 0, false
	}
	val, ok := parseHIDIdleTime(string(out))
	desktopIdleMu.Lock()
	desktopIdleCached = val
	desktopIdleOK = ok
	desktopIdleExpiry = time.Now().Add(desktopIdleCacheTTL)
	desktopIdleMu.Unlock()
	return val, ok
}

func parseHIDIdleTime(raw string) (int64, bool) {
	for _, line := range strings.Split(raw, "\n") {
		if !strings.Contains(line, `"HIDIdleTime"`) {
			continue
		}
		parts := strings.Split(line, "=")
		if len(parts) != 2 || !strings.Contains(parts[0], `"HIDIdleTime"`) {
			continue
		}
		ns, err := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
		if err != nil {
			continue
		}
		if ns < 0 {
			ns = 0
		}
		return ns / 1_000_000_000, true
	}
	return 0, false
}
