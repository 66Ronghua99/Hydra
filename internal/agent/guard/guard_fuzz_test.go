package guard

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func FuzzCanonicalWriteAndVerify(f *testing.F) {
	// Deterministic Ed25519 keypair for reproducible fuzzing without per-iter keygen overhead.
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(0xa5 ^ i)
	}
	ownerPriv := ed25519.NewKeyFromSeed(seed)
	ownerPub := ownerPriv.Public().(ed25519.PublicKey)

	const machineID = "m_fuzz_guard_01"
	now := time.Unix(1750000000, 0).UTC()

	f.Add(protocol.ActionSendPrompt, "req-1", "nonce-1", []byte(`{"agent":"agy","session_id":"s1","text":"hello"}`), int64(0), uint16(0), uint8(0))
	f.Add(protocol.ActionCreateSession, "req-2", "nonce-2", []byte(`{"b":2,"a":[1,true,null,"<tag>&\"quote\""]}`), int64(59), uint16(5), uint8(3))
	f.Add(protocol.ActionSetMachineMode, "req-3", "nonce-3", []byte(`{"mode":"readonly"}`), int64(-60), uint16(12), uint8(7))
	f.Add(protocol.ActionSendPrompt, "req-skew", "nonce-skew", []byte(`{"text":"too old"}`), int64(-61), uint16(0), uint8(0))
	f.Add(protocol.ActionSendPrompt, "req-dup", "nonce-dup", []byte(`{"a":1,"a":2}`), int64(0), uint16(0), uint8(0))
	f.Add(protocol.ActionSendPrompt, "req-trail", "nonce-trail", []byte(`{"a":1}{"b":2}`), int64(0), uint16(0), uint8(0))
	f.Add("", "req-empty-act", "nonce-empty", []byte(`{}`), int64(0), uint16(0), uint8(0))
	f.Add(protocol.ActionSendPrompt, "req-empty-payload", "nonce-empty-payload", []byte(nil), int64(0), uint16(0), uint8(0))
	f.Add(protocol.ActionSendPrompt, "req-deep", "nonce-deep", []byte(`[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]`), int64(0), uint16(0), uint8(0))

	newInMemGuard := func() *Guard {
		return &Guard{
			machineID:          machineID,
			ownerPub:           ownerPub,
			trustedControllers: make(map[string]ed25519.PublicKey),
			mode:               config.ModeControl,
			nonces:             make(map[string]int64, 4),
			maxNonces:          64,
		}
	}

	f.Fuzz(func(t *testing.T, action, reqID, nonce string, payload []byte, skewSec int64, flipIdx uint16, flipBit uint8) {
		// Clamp skew to a realistic window around MaxClockSkew (60s) so both
		// in-window and out-of-window paths receive dense fuzzing coverage.
		clampedSkew := skewSec % 180
		issuedAt := now.Unix() + clampedSkew

		env := protocol.SignedWriteEnvelope{
			ReqID:     reqID,
			MachineID: machineID,
			Action:    action,
			IssuedAt:  issuedAt,
			Nonce:     nonce,
			Payload:   json.RawMessage(payload),
		}

		canon, err := protocol.CanonicalWriteBytes(env)
		if err != nil {
			// Invalid/un-canonicalizable envelopes MUST always be rejected by VerifyWrite.
			g := newInMemGuard()
			if rpcErr := g.VerifyWrite(env, now); rpcErr == nil {
				t.Fatalf("VerifyWrite unexpectedly accepted uncanonicalizable envelope: %+v", env)
			}
			return
		}

		// Canonicalization must be strictly deterministic.
		canon2, err2 := protocol.CanonicalWriteBytes(env)
		if err2 != nil || !bytes.Equal(canon, canon2) {
			t.Fatalf("CanonicalWriteBytes non-deterministic: err2=%v", err2)
		}

		sigB64 := crypto.SignBytes(ownerPriv, canon)
		env.OwnerSig = sigB64

		// 1. Single-bit flip in Ed25519 signature MUST ALWAYS be rejected.
		rawSig, decErr := base64.StdEncoding.DecodeString(sigB64)
		if decErr != nil || len(rawSig) != ed25519.SignatureSize {
			t.Fatalf("invalid signature from SignBytes: len=%d err=%v", len(rawSig), decErr)
		}
		badSig := append([]byte(nil), rawSig...)
		badSig[int(flipIdx)%len(badSig)] ^= 1 << (flipBit & 7)
		sigTampered := env
		sigTampered.OwnerSig = base64.StdEncoding.EncodeToString(badSig)
		if rpcErr := newInMemGuard().VerifyWrite(sigTampered, now); rpcErr == nil {
			t.Fatalf("VerifyWrite accepted single-bit tampered signature")
		}

		// 2. Single-byte mutation in Action, Nonce, MachineID, or IssuedAt MUST be rejected.
		mutStr := func(s string) string {
			b := []byte(s)
			b[int(flipIdx)%len(b)] ^= 1 << (flipBit & 7)
			if string(b) == s {
				b[0] ^= 0x01
			}
			return string(b)
		}
		for _, mutated := range []protocol.SignedWriteEnvelope{
			func() protocol.SignedWriteEnvelope { e := env; e.Action = mutStr(e.Action); return e }(),
			func() protocol.SignedWriteEnvelope { e := env; e.Nonce = mutStr(e.Nonce); return e }(),
			func() protocol.SignedWriteEnvelope { e := env; e.ReqID = mutStr(e.ReqID); return e }(),
			func() protocol.SignedWriteEnvelope { e := env; e.MachineID = mutStr(e.MachineID); return e }(),
			func() protocol.SignedWriteEnvelope { e := env; e.IssuedAt = e.IssuedAt + 1; return e }(),
		} {
			if rpcErr := newInMemGuard().VerifyWrite(mutated, now); rpcErr == nil {
				t.Fatalf("VerifyWrite accepted field-tampered envelope: orig=%+v mutated=%+v", env, mutated)
			}
		}

		// 3. Single-byte payload tamper MUST be rejected whenever canonical payload changes
		//    or the tampered bytes fail strict JSON parsing.
		if len(payload) > 0 {
			mutPayload := append([]byte(nil), payload...)
			mutPayload[int(flipIdx)%len(mutPayload)] ^= 1 << (flipBit & 7)
			payloadTampered := env
			payloadTampered.Payload = json.RawMessage(mutPayload)
			mutCanon, mutCanonErr := protocol.CanonicalWriteBytes(payloadTampered)
			if mutCanonErr != nil || !bytes.Equal(mutCanon, canon) {
				if rpcErr := newInMemGuard().VerifyWrite(payloadTampered, now); rpcErr == nil {
					t.Fatalf("VerifyWrite accepted payload-tampered envelope")
				}
			}
		}

		// 4. Untampered envelope: enforce exact clock-skew & single-use replay invariants.
		g := newInMemGuard()
		inWindow := clampedSkew >= -int64(MaxClockSkew.Seconds()) && clampedSkew <= int64(MaxClockSkew.Seconds())
		rpcErr := g.VerifyWrite(env, now)
		if !inWindow {
			if rpcErr == nil || rpcErr.Code != protocol.ErrClockSkew {
				t.Fatalf("expected %s for skew=%ds, got %+v", protocol.ErrClockSkew, clampedSkew, rpcErr)
			}
			return
		}
		if rpcErr != nil {
			t.Fatalf("expected valid in-window signed envelope (skew=%ds) to succeed, got %+v", clampedSkew, rpcErr)
		}
		replayErr := g.VerifyWrite(env, now)
		if replayErr == nil || replayErr.Code != protocol.ErrReplayNonce {
			t.Fatalf("expected %s on immediate replay, got %+v", protocol.ErrReplayNonce, replayErr)
		}
	})
}
