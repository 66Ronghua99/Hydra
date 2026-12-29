package cronexpr

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

const (
	// maxSearchYears bounds NextAfter searches (4 years covers Feb 29 leap years).
	maxSearchYears = 4
	// minGapSampleCount is the number of consecutive triggers sampled by MinGapMinutes.
	minGapSampleCount = 128
)

// Schedule represents a parsed 5-field cron expression ("min hour dom month dow")
// or supported alias (@hourly, @daily, @weekdays, @weekly).
type Schedule struct {
	minutes [60]bool
	hours   [24]bool
	dom     [32]bool // 1..31
	months  [13]bool // 1..12
	dow     [7]bool  // 0..6 (0=Sunday)
	domStar bool
	dowStar bool
}

// Parse parses a standard 5-field cron expression or alias (@hourly, @daily,
// @weekdays, @weekly) and verifies that the expression matches at least one
// valid calendar date (rejecting impossible dates such as "0 0 31 2 *").
func Parse(expr string) (*Schedule, error) {
	expr = strings.TrimSpace(expr)
	switch strings.ToLower(expr) {
	case "@hourly":
		expr = "0 * * * *"
	case "@daily":
		expr = "0 0 * * *"
	case "@weekdays":
		expr = "0 9 * * 1-5"
	case "@weekly":
		expr = "0 0 * * 0"
	}
	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return nil, fmt.Errorf("expected 5 cron fields, got %d (%q)", len(fields), expr)
	}
	s := &Schedule{
		domStar: fields[2] == "*",
		dowStar: fields[4] == "*",
	}
	if err := parseField(fields[0], 0, 59, s.minutes[:]); err != nil {
		return nil, fmt.Errorf("minute: %w", err)
	}
	if err := parseField(fields[1], 0, 23, s.hours[:]); err != nil {
		return nil, fmt.Errorf("hour: %w", err)
	}
	if err := parseField(fields[2], 1, 31, s.dom[:]); err != nil {
		return nil, fmt.Errorf("day-of-month: %w", err)
	}
	if err := parseField(fields[3], 1, 12, s.months[:]); err != nil {
		return nil, fmt.Errorf("month: %w", err)
	}
	if err := parseDOWField(fields[4], s.dow[:]); err != nil {
		return nil, fmt.Errorf("day-of-week: %w", err)
	}
	// Verify the schedule can match at least one real calendar date (starting in a
	// leap year so "0 0 29 2 *" is accepted while "0 0 31 2 *" is rejected).
	ref := time.Date(2024, time.January, 1, 0, 0, 0, 0, time.UTC).Add(-time.Minute)
	if _, ok := s.NextAfter(ref, time.UTC); !ok {
		return nil, fmt.Errorf("cron expression %q never matches any valid calendar date", expr)
	}
	return s, nil
}

func parseDOWField(raw string, bits []bool) error {
	// Support 7 as Sunday alias by normalizing into 0..6.
	tmp := make([]bool, 8)
	if err := parseField(raw, 0, 7, tmp); err != nil {
		return err
	}
	for i := 0; i <= 6; i++ {
		bits[i] = tmp[i]
	}
	if tmp[7] {
		bits[0] = true
	}
	return nil
}

func parseField(raw string, minVal, maxVal int, bits []bool) error {
	parts := strings.Split(raw, ",")
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return fmt.Errorf("empty token in %q", raw)
		}
		step := 1
		rangePart := part
		if strings.Contains(part, "/") {
			sp := strings.Split(part, "/")
			if len(sp) != 2 {
				return fmt.Errorf("invalid step syntax %q", part)
			}
			rangePart = sp[0]
			s, err := strconv.Atoi(sp[1])
			if err != nil || s <= 0 {
				return fmt.Errorf("invalid step %q", sp[1])
			}
			step = s
		}
		start, end := minVal, maxVal
		if rangePart == "*" {
			// full range
		} else if strings.Contains(rangePart, "-") {
			rp := strings.Split(rangePart, "-")
			if len(rp) != 2 {
				return fmt.Errorf("invalid range %q", rangePart)
			}
			a, err1 := strconv.Atoi(rp[0])
			b, err2 := strconv.Atoi(rp[1])
			if err1 != nil || err2 != nil || a < minVal || b > maxVal || a > b {
				return fmt.Errorf("range %q out of bounds [%d,%d]", rangePart, minVal, maxVal)
			}
			start, end = a, b
		} else {
			v, err := strconv.Atoi(rangePart)
			if err != nil || v < minVal || v > maxVal {
				return fmt.Errorf("value %q out of bounds [%d,%d]", rangePart, minVal, maxVal)
			}
			start = v
			if strings.Contains(part, "/") {
				end = maxVal
			} else {
				end = v
			}
		}
		for v := start; v <= end; v += step {
			bits[v] = true
		}
	}
	return nil
}

func (s *Schedule) dayMatches(t time.Time) bool {
	domMatch := s.dom[t.Day()]
	dowMatch := s.dow[int(t.Weekday())]
	if s.domStar && s.dowStar {
		return true
	}
	if s.domStar {
		return dowMatch
	}
	if s.dowStar {
		return domMatch
	}
	return domMatch || dowMatch
}

// Matches reports whether t matches the cron schedule in t's own location.
func (s *Schedule) Matches(t time.Time) bool {
	if s == nil {
		return false
	}
	if !s.minutes[t.Minute()] || !s.hours[t.Hour()] || !s.months[int(t.Month())] {
		return false
	}
	return s.dayMatches(t)
}

// IsDue reports whether the minute containing now (in tz, or now's location if tz is empty)
// matches the schedule and has not yet fired based on lastFiredUnix.
func (s *Schedule) IsDue(lastFiredUnix int64, now time.Time, tz string) (bool, time.Time, error) {
	if s == nil {
		return false, time.Time{}, fmt.Errorf("nil cron schedule")
	}
	loc := now.Location()
	if loc == nil {
		loc = time.UTC
	}
	if strings.TrimSpace(tz) != "" {
		loaded, err := time.LoadLocation(strings.TrimSpace(tz))
		if err != nil {
			return false, time.Time{}, fmt.Errorf("load timezone %q: %w", tz, err)
		}
		loc = loaded
	}
	inLoc := now.In(loc)
	localNow := time.Date(inLoc.Year(), inLoc.Month(), inLoc.Day(), inLoc.Hour(), inLoc.Minute(), 0, 0, loc)
	if !s.Matches(localNow) {
		return false, localNow, nil
	}
	if lastFiredUnix >= localNow.Unix() {
		return false, localNow, nil
	}
	return true, localNow, nil
}

// NextAfter returns the earliest matching timestamp strictly after after in loc
// (starting at the next whole minute), searching up to 4 years forward.
func (s *Schedule) NextAfter(after time.Time, loc *time.Location) (time.Time, bool) {
	if s == nil {
		return time.Time{}, false
	}
	if loc == nil {
		loc = after.Location()
		if loc == nil {
			loc = time.UTC
		}
	}
	inLoc := after.In(loc)
	// Start at the next whole minute strictly after after.
	t := time.Date(inLoc.Year(), inLoc.Month(), inLoc.Day(), inLoc.Hour(), inLoc.Minute(), 0, 0, loc).Add(time.Minute)
	// 4 years + 1 day guarantees leap-year Feb 29 -> Feb 29 (e.g. 2024 -> 2028) is included.
	limit := t.AddDate(maxSearchYears, 0, 1)

	for !t.After(limit) {
		if !s.months[int(t.Month())] {
			next := time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, loc)
			if !next.After(t) {
				next = t.Add(24 * time.Hour)
			}
			t = next
			continue
		}
		if !s.dayMatches(t) {
			next := time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, loc)
			if !next.After(t) {
				next = t.Add(time.Hour)
			}
			t = next
			continue
		}
		if !s.hours[t.Hour()] {
			// Advance to the start of the next wall-clock hour using real duration so
			// DST fall-back transitions can never move backwards or loop.
			t = t.Add(time.Duration(60-t.Minute()) * time.Minute)
			continue
		}
		if !s.minutes[t.Minute()] {
			nextMin := -1
			for m := t.Minute() + 1; m < 60; m++ {
				if s.minutes[m] {
					nextMin = m
					break
				}
			}
			if nextMin >= 0 {
				t = t.Add(time.Duration(nextMin-t.Minute()) * time.Minute)
			} else {
				t = t.Add(time.Duration(60-t.Minute()) * time.Minute)
			}
			continue
		}
		return t, true
	}
	return time.Time{}, false
}

// MinGapMinutes returns the minimum gap in minutes between consecutive matching
// occurrences of s, sampling across hour, day, and year-end boundaries.
// Returns 0 if the schedule never matches.
func (s *Schedule) MinGapMinutes() int {
	if s == nil {
		return 0
	}
	// Sample from three anchor points in UTC:
	// 1) Start of a leap year (128 consecutive triggers covers hour/day/week/month wraps)
	// 2) End of an hour (catches 59,0 * * * * immediately even for sparse hour schedules)
	// 3) Year-end transition (catches Dec 31 23:59 -> Jan 1 00:00)
	anchors := []struct {
		start   time.Time
		samples int
	}{
		{time.Date(2024, time.January, 1, 0, 0, 0, 0, time.UTC).Add(-time.Minute), minGapSampleCount},
		{time.Date(2024, time.January, 1, 0, 55, 0, 0, time.UTC), 32},
		{time.Date(2024, time.December, 31, 23, 0, 0, 0, time.UTC), 16},
	}

	minGap := -1
	foundAny := false
	for _, a := range anchors {
		prev, ok := s.NextAfter(a.start, time.UTC)
		if !ok {
			continue
		}
		foundAny = true
		for i := 0; i < a.samples; i++ {
			next, ok := s.NextAfter(prev, time.UTC)
			if !ok {
				break
			}
			gap := int(next.Sub(prev) / time.Minute)
			if gap > 0 && (minGap < 0 || gap < minGap) {
				minGap = gap
				if minGap == 1 {
					return 1
				}
			}
			prev = next
		}
	}
	if !foundAny {
		return 0
	}
	if minGap < 0 {
		// Matched once within the 4-year search window.
		return maxSearchYears * 365 * 24 * 60
	}
	return minGap
}
