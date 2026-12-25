package taskhub

import (
	"time"

	"github.com/66Ronghua99/Hydra/internal/cronexpr"
)

// CronSchedule wraps the shared internal/cronexpr.Schedule for TaskHub triggers.
type CronSchedule struct {
	sched *cronexpr.Schedule
}

// ParseCron parses a standard 5-field cron expression ("min hour dom month dow")
// or common aliases (@hourly, @daily, @weekdays, @weekly).
func ParseCron(expr string) (*CronSchedule, error) {
	s, err := cronexpr.Parse(expr)
	if err != nil {
		return nil, err
	}
	return &CronSchedule{sched: s}, nil
}

// Matches reports whether t matches the cron schedule.
func (c *CronSchedule) Matches(t time.Time) bool {
	if c == nil || c.sched == nil {
		return false
	}
	return c.sched.Matches(t)
}

// IsDue returns true if the current minute matches the schedule and has not yet fired
// since the start of that minute (based on lastFiredUnix).
func (c *CronSchedule) IsDue(lastFiredUnix int64, now time.Time, tz string) (bool, time.Time, error) {
	if c == nil || c.sched == nil {
		return false, time.Time{}, nil
	}
	return c.sched.IsDue(lastFiredUnix, now, tz)
}
