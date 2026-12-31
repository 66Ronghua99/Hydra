package peerclient

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const (
	defaultHappyEyeballsStagger = 150 * time.Millisecond
	maxPeerClockOffset          = 5 * time.Minute
	peerWriteNonceBytes         = 16
)

type happyEyeballsAttemptResult struct {
	addr      string
	conn      *websocket.Conn
	okPayload protocol.PeerAuthOK
	err       error
}

// dialPeerHappyEyeballs races multiple candidate peer endpoints using RFC 8305-style
// staggered concurrent dialing (150ms default stagger, advancing immediately on fast
// failure). The first candidate to complete TLS 1.3 + Ed25519 auth wins; all remaining
// in-flight dials are cancelled and any concurrently-opened losing sockets are closed
// before returning so zero goroutines or file descriptors leak.
func (m *Manager) dialPeerHappyEyeballs(
	ctx context.Context,
	candidates []string,
	machineID string,
	expectedPub ed25519.PublicKey,
) (*websocket.Conn, protocol.PeerAuthOK, string, error) {
	if len(candidates) == 0 {
		return nil, protocol.PeerAuthOK{}, "", ErrPeerUnreachable
	}
	if len(candidates) == 1 {
		conn, okPayload, err := m.dialAndAuthPeerWS(ctx, candidates[0], machineID, expectedPub)
		if err != nil {
			return nil, protocol.PeerAuthOK{}, "", err
		}
		return conn, okPayload, candidates[0], nil
	}

	stagger := m.happyEyeballsStagger
	if stagger <= 0 {
		stagger = defaultHappyEyeballsStagger
	}

	raceCtx, raceCancel := context.WithCancel(ctx)
	results := make(chan happyEyeballsAttemptResult, len(candidates))

	var wg sync.WaitGroup
	launch := func(addr string) {
		wg.Add(1)
		go func(target string) {
			defer wg.Done()
			conn, okPayload, err := m.dialAndAuthPeerWS(raceCtx, target, machineID, expectedPub)
			results <- happyEyeballsAttemptResult{
				addr:      target,
				conn:      conn,
				okPayload: okPayload,
				err:       err,
			}
		}(addr)
	}

	cleanupAndDrain := func() {
		raceCancel()
		wg.Wait()
		for {
			select {
			case extra := <-results:
				if extra.conn != nil {
					_ = extra.conn.CloseNow()
				}
			default:
				return
			}
		}
	}

	launched := 0
	completed := 0
	var lastErr error

	launch(candidates[launched])
	launched++

	timer := time.NewTimer(stagger)
	defer timer.Stop()

	for completed < len(candidates) {
		var timerC <-chan time.Time
		if launched < len(candidates) {
			timerC = timer.C
		}

		select {
		case <-ctx.Done():
			cleanupAndDrain()
			return nil, protocol.PeerAuthOK{}, "", ctx.Err()

		case res := <-results:
			completed++
			if res.err == nil && res.conn != nil {
				cleanupAndDrain()
				return res.conn, res.okPayload, res.addr, nil
			}
			if res.conn != nil {
				_ = res.conn.CloseNow()
			}
			if res.err != nil {
				lastErr = res.err
			}
			// Fast-fail advance: launch the next candidate immediately instead of
			// waiting for the remaining stagger interval.
			if launched < len(candidates) {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				launch(candidates[launched])
				launched++
				if launched < len(candidates) {
					timer.Reset(stagger)
				}
			}

		case <-timerC:
			if launched < len(candidates) {
				launch(candidates[launched])
				launched++
				if launched < len(candidates) {
					timer.Reset(stagger)
				}
			}
		}
	}

	cleanupAndDrain()
	if lastErr == nil {
		lastErr = ErrPeerUnreachable
	}
	return nil, protocol.PeerAuthOK{}, "", lastErr
}

func (m *Manager) now() time.Time {
	if m != nil && m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now()
}

// recordPeerClockOffset records a bounded, smoothed clock offset (peerTime - localTime)
// derived strictly from an authenticated PeerAuthChallenge. Extreme timestamps are
// clamped to ±5m so a malicious peer can never arbitrarily shift controller clocks.
func (m *Manager) recordPeerClockOffset(machineID string, peerUnix int64, localObservedAt time.Time) {
	id := strings.TrimSpace(machineID)
	if id == "" || peerUnix <= 0 {
		return
	}
	rawOffset := time.Unix(peerUnix, 0).Sub(localObservedAt)
	if rawOffset > maxPeerClockOffset {
		rawOffset = maxPeerClockOffset
	} else if rawOffset < -maxPeerClockOffset {
		rawOffset = -maxPeerClockOffset
	}

	m.mu.Lock()
	if m.clockOffsets == nil {
		m.clockOffsets = make(map[string]time.Duration)
	}
	if prev, exists := m.clockOffsets[id]; exists {
		m.clockOffsets[id] = (prev + rawOffset) / 2
	} else {
		m.clockOffsets[id] = rawOffset
	}
	m.mu.Unlock()
}

// PeerClockOffset returns the recorded smoothed clock offset (peerTime - localTime)
// for machineID, bounded within [-5m, +5m].
func (m *Manager) PeerClockOffset(machineID string) time.Duration {
	if m == nil {
		return 0
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.clockOffsets[strings.TrimSpace(machineID)]
}

// PeerAdjustedNow returns the local wall clock compensated by machineID's bounded
// handshake clock offset so write signatures tolerate slight NTP drift without
// weakening agent-server ControlGuard's 60s replay window.
func (m *Manager) PeerAdjustedNow(machineID string) time.Time {
	return m.now().Add(m.PeerClockOffset(machineID))
}

// SignPeerWrite signs a control-plane write envelope for machineID using the
// controller's Ed25519 private key and the peer's calibrated timestamp.
func (m *Manager) SignPeerWrite(machineID, action string, payload json.RawMessage) (protocol.SignedWriteEnvelope, error) {
	id := strings.TrimSpace(machineID)
	act := strings.TrimSpace(action)
	if id == "" || act == "" {
		return protocol.SignedWriteEnvelope{}, errors.New("machine_id and action are required")
	}
	if len(payload) == 0 {
		payload = json.RawMessage("null")
	}
	nonceRaw := make([]byte, peerWriteNonceBytes)
	if _, err := rand.Read(nonceRaw); err != nil {
		return protocol.SignedWriteEnvelope{}, err
	}
	env := protocol.SignedWriteEnvelope{
		ReqID:     uuid.NewString(),
		MachineID: id,
		Action:    act,
		IssuedAt:  m.PeerAdjustedNow(id).Unix(),
		Nonce:     hex.EncodeToString(nonceRaw),
		Payload:   payload,
	}
	canonical, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		return protocol.SignedWriteEnvelope{}, err
	}
	sig := crypto.SignBytes(m.identity.PrivateKey, canonical)
	if sig == "" {
		return protocol.SignedWriteEnvelope{}, errors.New("failed to sign peer write envelope")
	}
	env.OwnerSig = sig
	return env, nil
}
