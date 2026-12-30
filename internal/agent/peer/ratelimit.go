package peer

import (
	"strings"
	"sync"
	"time"
)

const maxTrackedRateIPs = 1024

// ipRateLimiter enforces a bounded sliding-window request limit per client IP.
// Map size is capped at maxTrackedRateIPs with lazy eviction to prevent OOM DoS.
type ipRateLimiter struct {
	mu       sync.Mutex
	nowFn    func() time.Time
	window   time.Duration
	maxCalls int
	attempts map[string][]time.Time
}

func newIPRateLimiter(nowFn func() time.Time, window time.Duration, maxCalls int) *ipRateLimiter {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &ipRateLimiter{
		nowFn:    nowFn,
		window:   window,
		maxCalls: maxCalls,
		attempts: make(map[string][]time.Time),
	}
}

// Allow records an attempt from remoteIP and reports whether it is within the limit.
func (l *ipRateLimiter) Allow(remoteIP string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now, ip, cutoff, ok := l.prepareSlotLocked(remoteIP)
	if !ok {
		return false
	}
	recent := pruneOldTimestamps(l.attempts[ip], cutoff)
	if len(recent) >= l.maxCalls {
		l.attempts[ip] = recent
		return false
	}
	l.attempts[ip] = append(recent, now)
	return true
}

// IsLimited reports whether remoteIP has already reached or exceeded the failure limit
// within the current window without recording a new attempt.
func (l *ipRateLimiter) IsLimited(remoteIP string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	ip := normalizeRateIP(remoteIP)
	cutoff := now.Add(-l.window)
	recent := pruneOldTimestamps(l.attempts[ip], cutoff)
	if len(recent) == 0 {
		delete(l.attempts, ip)
		return false
	}
	l.attempts[ip] = recent
	return len(recent) >= l.maxCalls
}

// RecordFailure records a failed attempt for remoteIP and reports whether
// the IP is now rate-limited and whether this call was the exact transition
// into the limited state (used to throttle audit log writes).
func (l *ipRateLimiter) RecordFailure(remoteIP string) (limited bool, justCrossed bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now, ip, cutoff, ok := l.prepareSlotLocked(remoteIP)
	if !ok {
		return true, false
	}
	recent := pruneOldTimestamps(l.attempts[ip], cutoff)
	wasLimited := len(recent) >= l.maxCalls
	if !wasLimited {
		recent = append(recent, now)
	}
	l.attempts[ip] = recent
	nowLimited := len(recent) >= l.maxCalls
	return nowLimited, !wasLimited && nowLimited
}

func (l *ipRateLimiter) prepareSlotLocked(remoteIP string) (time.Time, string, time.Time, bool) {
	now := l.nowFn()
	ip := normalizeRateIP(remoteIP)
	cutoff := now.Add(-l.window)
	if _, exists := l.attempts[ip]; !exists && len(l.attempts) >= maxTrackedRateIPs {
		for k, tsList := range l.attempts {
			if kept := pruneOldTimestamps(tsList, cutoff); len(kept) == 0 {
				delete(l.attempts, k)
			} else {
				l.attempts[k] = kept
			}
		}
		if len(l.attempts) >= maxTrackedRateIPs {
			return now, ip, cutoff, false
		}
	}
	return now, ip, cutoff, true
}

func normalizeRateIP(remoteIP string) string {
	ip := strings.TrimSpace(remoteIP)
	if ip == "" {
		return "unknown"
	}
	return ip
}

func pruneOldTimestamps(list []time.Time, cutoff time.Time) []time.Time {
	if len(list) == 0 {
		return nil
	}
	idx := 0
	for idx < len(list) && list[idx].Before(cutoff) {
		idx++
	}
	if idx == 0 {
		return list
	}
	if idx >= len(list) {
		return nil
	}
	return append([]time.Time(nil), list[idx:]...)
}
