//go:build !darwin && !linux

package presence

import "time"

// SampleTTYIdleSec is unsupported on platforms without Unix TTY device atime stats.
func SampleTTYIdleSec(_ string, _ time.Time) (int64, bool) {
	return 0, false
}
