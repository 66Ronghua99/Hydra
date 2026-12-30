package peer

import (
	"errors"
	"regexp"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func tryConsume(pm *PairingManager, remoteIP, code string) error {
	if err := pm.CheckIPRateLimit(remoteIP); err != nil {
		return err
	}
	return pm.ConsumeCode(code)
}

func TestPairingCodeEntropyFormatTTLAndSingleUse(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	pm := NewPairingManager(PairingManagerOptions{
		Now: func() time.Time { return now },
	})

	// 1. Format & entropy check over 200 generated codes.
	sixDigitRe := regexp.MustCompile(`^[0-9]{6}$`)
	seen := make(map[string]struct{}, 200)
	for i := 0; i < 200; i++ {
		st, err := pm.Generate(5 * time.Minute)
		if err != nil {
			t.Fatalf("Generate #%d: %v", i, err)
		}
		if !st.Active || !sixDigitRe.MatchString(st.Code) {
			t.Fatalf("invalid generated pairing state: %+v", st)
		}
		if st.RemainingSeconds != 300 {
			t.Fatalf("expected 300s remaining, got %d", st.RemainingSeconds)
		}
		seen[st.Code] = struct{}{}
	}
	if len(seen) < 190 {
		t.Fatalf("unexpectedly low 6-digit code entropy: only %d/200 unique", len(seen))
	}

	// 2. TTL expiration check.
	st, err := pm.Generate(2 * time.Minute)
	if err != nil {
		t.Fatalf("Generate TTL test: %v", err)
	}
	now = now.Add(119 * time.Second)
	if !pm.IsActive() {
		t.Fatalf("expected code to remain active 1s before expiry")
	}
	now = now.Add(2 * time.Second)
	if pm.IsActive() {
		t.Fatalf("expected code to be inactive past TTL")
	}
	if err := tryConsume(pm, "10.0.0.1", st.Code); !errors.Is(err, ErrPairingInactive) && !errors.Is(err, ErrPairingExpired) {
		t.Fatalf("expected inactive/expired error, got %v", err)
	}

	// 3. Direct expiry inside ConsumeCode without calling IsActive first.
	st2, err := pm.Generate(1 * time.Minute)
	if err != nil {
		t.Fatalf("Generate TTL test 2: %v", err)
	}
	now = now.Add(61 * time.Second)
	if err := tryConsume(pm, "10.0.0.2", st2.Code); !errors.Is(err, ErrPairingExpired) {
		t.Fatalf("expected ErrPairingExpired, got %v", err)
	}

	// 4. Single-use consumption.
	st3, err := pm.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate single-use: %v", err)
	}
	if err := tryConsume(pm, "10.0.0.3", st3.Code); err != nil {
		t.Fatalf("first ConsumeCode failed: %v", err)
	}
	if pm.IsActive() {
		t.Fatalf("code must be cleared immediately after single use")
	}
	if err := tryConsume(pm, "10.0.0.3", st3.Code); !errors.Is(err, ErrPairingInactive) {
		t.Fatalf("second ConsumeCode of same code must fail with ErrPairingInactive, got %v", err)
	}
}

func TestPairingLockoutCooldownAndIPRateLimit(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	pm := NewPairingManager(PairingManagerOptions{
		Now:            func() time.Time { return now },
		Cooldown:       30 * time.Second,
		IPRateWindow:   time.Minute,
		IPRateMaxCalls: 6,
	})

	st, err := pm.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	wrongCode := "000000"
	if st.Code == wrongCode {
		wrongCode = "999999"
	}

	// First 4 failures return ErrPairingInvalidCode while code stays active.
	for i := 1; i <= 4; i++ {
		if err := tryConsume(pm, "192.168.1.50", wrongCode); !errors.Is(err, ErrPairingInvalidCode) {
			t.Fatalf("attempt %d: expected ErrPairingInvalidCode, got %v", i, err)
		}
		if !pm.IsActive() {
			t.Fatalf("attempt %d: code should still be active before 5th failure", i)
		}
	}

	// 5th consecutive failure invalidates code and activates 30s cooldown.
	if err := tryConsume(pm, "192.168.1.50", wrongCode); !errors.Is(err, ErrPairingLocked) {
		t.Fatalf("5th failure: expected ErrPairingLocked, got %v", err)
	}
	if pm.IsActive() {
		t.Fatalf("code must be invalidated immediately on 5th failure")
	}

	// During cooldown, both ConsumeCode and Generate fail with ErrPairingCooldown.
	if err := tryConsume(pm, "192.168.1.51", st.Code); !errors.Is(err, ErrPairingCooldown) {
		t.Fatalf("expected ErrPairingCooldown during lockout, got %v", err)
	}
	if _, err := pm.Generate(5 * time.Minute); !errors.Is(err, ErrPairingCooldown) {
		t.Fatalf("expected Generate to fail with ErrPairingCooldown during lockout, got %v", err)
	}

	// IP 192.168.1.50 already made 5 calls; 6th succeeds rate check (hits cooldown), 7th hits IP rate limit.
	if err := tryConsume(pm, "192.168.1.50", wrongCode); !errors.Is(err, ErrPairingCooldown) {
		t.Fatalf("6th call from .50: expected ErrPairingCooldown, got %v", err)
	}
	if err := tryConsume(pm, "192.168.1.50", wrongCode); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("7th call from .50: expected ErrRateLimited, got %v", err)
	}

	// Advance past 30s cooldown: fresh IP can generate & consume; .50 is still rate-limited within 1m window.
	now = now.Add(31 * time.Second)
	st2, err := pm.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate after cooldown: %v", err)
	}
	if err := tryConsume(pm, "192.168.1.50", st2.Code); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected .50 to remain rate-limited within 1m window, got %v", err)
	}
	if err := tryConsume(pm, "192.168.1.99", st2.Code); err != nil {
		t.Fatalf("expected clean IP .99 to succeed after cooldown, got %v", err)
	}

	// Advance past 1m rate window: .50 recovers.
	now = now.Add(35 * time.Second)
	st3, err := pm.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate after rate window: %v", err)
	}
	if err := tryConsume(pm, "192.168.1.50", st3.Code); err != nil {
		t.Fatalf("expected .50 to recover after IP rate window, got %v", err)
	}
}

func TestPairingConcurrentConsumeRaceSingleWinner(t *testing.T) {
	pm := NewPairingManager(PairingManagerOptions{
		IPRateMaxCalls: 100,
	})
	st, err := pm.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}

	const workers = 32
	start := make(chan struct{})
	var wins atomic.Int32
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			<-start
			if err := tryConsume(pm, "10.0.0.10", st.Code); err == nil {
				wins.Add(1)
			}
		}(i)
	}
	close(start)
	wg.Wait()

	if got := wins.Load(); got != 1 {
		t.Fatalf("expected strictly 1 concurrent pairing winner, got %d", got)
	}
}

func TestPairingCancelAndEventSubscription(t *testing.T) {
	pm := NewPairingManager()
	if _, err := pm.Generate(5 * time.Minute); err != nil {
		t.Fatalf("Generate: %v", err)
	}
	pm.Cancel()
	if pm.IsActive() {
		t.Fatalf("expected Cancel to deactivate pairing code")
	}

	ch1, unsub1 := pm.Subscribe()
	defer unsub1()
	ch2, unsub2 := pm.Subscribe()
	unsub2() // unsubscribed listener must not block or receive

	ev := protocol.PeerPairingEvent{
		ControllerID:   "ctrl-1",
		ControllerName: "Laptop",
		PairedAt:       12345,
	}
	pm.NotifyPaired(ev)

	select {
	case got := <-ch1:
		if got.ControllerID != "ctrl-1" || got.ControllerName != "Laptop" {
			t.Fatalf("unexpected pairing event: %+v", got)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for pairing event")
	}

	select {
	case got := <-ch2:
		t.Fatalf("unsubscribed channel should not receive event, got %+v", got)
	default:
	}
}
