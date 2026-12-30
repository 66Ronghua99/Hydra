package peer

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"math"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	DefaultPairingTTL      = 5 * time.Minute
	MinPairingTTL          = 30 * time.Second
	MaxPairingTTL          = 30 * time.Minute
	MaxPairingFailures     = 5
	DefaultPairingCooldown = 30 * time.Second

	defaultIPRateWindow   = time.Minute
	defaultIPRateMaxCalls = 10
	maxTrackedRateIPs     = 1024
)

var (
	ErrPairingInactive    = errors.New("no active pairing code")
	ErrPairingExpired     = errors.New("pairing code has expired")
	ErrPairingInvalidCode = errors.New("invalid pairing code")
	ErrPairingLocked      = errors.New("too many failed pairing attempts; code invalidated and cooldown active")
	ErrPairingCooldown    = errors.New("pairing temporarily locked due to brute-force cooldown")
	ErrRateLimited        = errors.New("pairing rate limit exceeded for client IP")
)

var pairingCodeUpper = big.NewInt(1_000_000)

// PairingManagerOptions configures optional timing/rate-limit parameters (zero uses defaults).
type PairingManagerOptions struct {
	Now            func() time.Time
	Cooldown       time.Duration
	IPRateWindow   time.Duration
	IPRateMaxCalls int
}

// PairingManager implements the ephemeral 6-digit pairing code state machine:
// crypto/rand uniform generation, bounded TTL, single-use atomic consumption,
// constant-time comparison, 5-failure invalidation + cooldown, per-IP rate limiting,
// and live pairing event fan-out for `hydra pair --wait`.
type PairingManager struct {
	mu           sync.Mutex
	nowFn        func() time.Time
	cooldownDur  time.Duration
	ipWindow     time.Duration
	ipMaxCalls   int

	activeCode    string
	expiresAt     time.Time
	failures      int
	cooldownUntil time.Time

	ipAttempts map[string][]time.Time

	nextSubID uint64
	subs      map[uint64]chan protocol.PeerPairingEvent
}

// NewPairingManager constructs a PairingManager with secure production defaults.
func NewPairingManager(opts ...PairingManagerOptions) *PairingManager {
	var o PairingManagerOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	nowFn := o.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	cooldown := o.Cooldown
	if cooldown <= 0 {
		cooldown = DefaultPairingCooldown
	}
	ipWindow := o.IPRateWindow
	if ipWindow <= 0 {
		ipWindow = defaultIPRateWindow
	}
	ipMax := o.IPRateMaxCalls
	if ipMax <= 0 {
		ipMax = defaultIPRateMaxCalls
	}
	return &PairingManager{
		nowFn:       nowFn,
		cooldownDur: cooldown,
		ipWindow:    ipWindow,
		ipMaxCalls:  ipMax,
		ipAttempts:  make(map[string][]time.Time),
		subs:        make(map[uint64]chan protocol.PeerPairingEvent),
	}
}

// Generate creates a fresh cryptographically random 6-digit pairing code
// (000000-999999) valid for ttl (default 5m). Fails closed during brute-force cooldown.
func (pm *PairingManager) Generate(ttl time.Duration) (protocol.PairingCodeState, error) {
	if ttl <= 0 {
		ttl = DefaultPairingTTL
	}
	if ttl < MinPairingTTL {
		ttl = MinPairingTTL
	}
	if ttl > MaxPairingTTL {
		ttl = MaxPairingTTL
	}

	n, err := rand.Int(rand.Reader, pairingCodeUpper)
	if err != nil {
		return protocol.PairingCodeState{}, fmt.Errorf("generate pairing code: %w", err)
	}
	code := fmt.Sprintf("%06d", n.Int64())

	pm.mu.Lock()
	defer pm.mu.Unlock()
	now := pm.nowFn()
	if now.Before(pm.cooldownUntil) {
		return protocol.PairingCodeState{}, ErrPairingCooldown
	}
	pm.activeCode = code
	pm.expiresAt = now.Add(ttl)
	pm.failures = 0
	return pm.stateLocked(now), nil
}

// State returns the current pairing code state (including code if active).
func (pm *PairingManager) State() protocol.PairingCodeState {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	now := pm.nowFn()
	pm.expireIfNeededLocked(now)
	return pm.stateLocked(now)
}

// IsActive reports whether an unexpired 6-digit pairing code is currently active.
// Safe to expose on /peer/info without revealing the code.
func (pm *PairingManager) IsActive() bool {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	now := pm.nowFn()
	pm.expireIfNeededLocked(now)
	return pm.activeCode != ""
}

// Cancel invalidates any currently active pairing code.
func (pm *PairingManager) Cancel() {
	pm.mu.Lock()
	pm.activeCode = ""
	pm.expiresAt = time.Time{}
	pm.failures = 0
	pm.mu.Unlock()
}

// CheckIPRateLimit records an incoming pairing attempt from remoteIP and
// rejects callers exceeding the sliding-window rate limit.
func (pm *PairingManager) CheckIPRateLimit(remoteIP string) error {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	return pm.checkIPRateLimitLocked(pm.nowFn(), remoteIP)
}

// ConsumeCode validates code in constant time, enforces the 5-failure lockout
// cooldown, and atomically consumes the code on success (single-use).
func (pm *PairingManager) ConsumeCode(code string) error {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	return pm.consumeCodeLocked(pm.nowFn(), code)
}

// Consume combines per-IP rate limiting with atomic single-use code verification.
func (pm *PairingManager) Consume(remoteIP, code string) error {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	now := pm.nowFn()
	if err := pm.checkIPRateLimitLocked(now, remoteIP); err != nil {
		return err
	}
	return pm.consumeCodeLocked(now, code)
}

// Subscribe registers a listener notified whenever NotifyPaired is called.
func (pm *PairingManager) Subscribe() (<-chan protocol.PeerPairingEvent, func()) {
	ch := make(chan protocol.PeerPairingEvent, 1)
	pm.mu.Lock()
	pm.nextSubID++
	id := pm.nextSubID
	pm.subs[id] = ch
	pm.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			pm.mu.Lock()
			delete(pm.subs, id)
			pm.mu.Unlock()
		})
	}
	return ch, unsub
}

// NotifyPaired broadcasts a successful pairing event to all active subscribers.
func (pm *PairingManager) NotifyPaired(ev protocol.PeerPairingEvent) {
	pm.mu.Lock()
	targets := make([]chan protocol.PeerPairingEvent, 0, len(pm.subs))
	for _, ch := range pm.subs {
		targets = append(targets, ch)
	}
	pm.mu.Unlock()

	for _, ch := range targets {
		select {
		case ch <- ev:
		default:
		}
	}
}

func (pm *PairingManager) expireIfNeededLocked(now time.Time) {
	if pm.activeCode != "" && !now.Before(pm.expiresAt) {
		pm.activeCode = ""
		pm.expiresAt = time.Time{}
		pm.failures = 0
	}
}

func (pm *PairingManager) stateLocked(now time.Time) protocol.PairingCodeState {
	if pm.activeCode == "" || !now.Before(pm.expiresAt) {
		return protocol.PairingCodeState{Active: false}
	}
	rem := int(math.Ceil(pm.expiresAt.Sub(now).Seconds()))
	if rem < 0 {
		rem = 0
	}
	return protocol.PairingCodeState{
		Code:             pm.activeCode,
		ExpiresAt:        pm.expiresAt.Unix(),
		RemainingSeconds: rem,
		Active:           true,
	}
}

func (pm *PairingManager) checkIPRateLimitLocked(now time.Time, remoteIP string) error {
	ip := strings.TrimSpace(remoteIP)
	if ip == "" {
		ip = "unknown"
	}
	cutoff := now.Add(-pm.ipWindow)

	if _, exists := pm.ipAttempts[ip]; !exists && len(pm.ipAttempts) >= maxTrackedRateIPs {
		for k, tsList := range pm.ipAttempts {
			kept := pruneOldTimestamps(tsList, cutoff)
			if len(kept) == 0 {
				delete(pm.ipAttempts, k)
			} else {
				pm.ipAttempts[k] = kept
			}
		}
		if len(pm.ipAttempts) >= maxTrackedRateIPs {
			return ErrRateLimited
		}
	}

	recent := pruneOldTimestamps(pm.ipAttempts[ip], cutoff)
	if len(recent) >= pm.ipMaxCalls {
		pm.ipAttempts[ip] = recent
		return ErrRateLimited
	}
	pm.ipAttempts[ip] = append(recent, now)
	return nil
}

func (pm *PairingManager) consumeCodeLocked(now time.Time, rawCode string) error {
	if now.Before(pm.cooldownUntil) {
		return ErrPairingCooldown
	}
	if pm.activeCode == "" {
		return ErrPairingInactive
	}
	if !now.Before(pm.expiresAt) {
		pm.activeCode = ""
		pm.expiresAt = time.Time{}
		pm.failures = 0
		return ErrPairingExpired
	}

	code := strings.TrimSpace(rawCode)
	matched := len(code) == 6 &&
		isAllDigits(code) &&
		subtle.ConstantTimeCompare([]byte(code), []byte(pm.activeCode)) == 1

	if !matched {
		pm.failures++
		if pm.failures >= MaxPairingFailures {
			pm.activeCode = ""
			pm.expiresAt = time.Time{}
			pm.failures = 0
			pm.cooldownUntil = now.Add(pm.cooldownDur)
			return ErrPairingLocked
		}
		return ErrPairingInvalidCode
	}

	// Single-use atomic consumption.
	pm.activeCode = ""
	pm.expiresAt = time.Time{}
	pm.failures = 0
	return nil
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

func isAllDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
