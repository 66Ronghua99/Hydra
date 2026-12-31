package protocol

import (
	"crypto/ed25519"
	"encoding/base64"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func FuzzParsePeerPairingURI(f *testing.F) {
	seedKey := make([]byte, ed25519.SeedSize)
	for i := range seedKey {
		seedKey[i] = byte(i)
	}
	validPub := base64.StdEncoding.EncodeToString(ed25519.NewKeyFromSeed(seedKey).Public().(ed25519.PublicKey))
	encPub := encodeRFC3986Component(validPub)

	if validURI, err := BuildPeerPairingURI(PeerPairingPayload{
		Version:       PeerPairingURIVersion,
		Code:          "482917",
		MachineID:     "m_mac_studio_01",
		MachinePubKey: validPub,
		Name:          "Cory's Mac Studio (M3) 中文",
		Addresses: []string{
			"100.94.247.66:7331",
			"[fd7a:115c:a1e0::3c32:f743]:7331",
			"mac-studio.tailnet.ts.net:7331",
		},
	}); err == nil {
		f.Add(validURI)
	}

	seeds := []string{
		"",
		"   ",
		"hydra://pair",
		"hydra://pair?",
		"https://pair?v=1&c=123456&m=m1&k=" + encPub + "&a=127.0.0.1%3A7331",
		"hydra://user:pass@pair?v=1&c=123456&m=m1&k=" + encPub + "&a=127.0.0.1%3A7331",
		"hydra://pair/extra?v=1&c=123456&m=m1&k=" + encPub + "&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&a=127.0.0.1%3A7331#frag",
		"hydra://pair?v=1&v=1&c=123456&m=m1&k=" + encPub + "&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&c=654321&m=m1&k=" + encPub + "&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&n=ok&n=dup&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&a=%5B%3A%3A1%5D%3A7331&a=%5B%3A%3A%5D%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&a=0.0.0.0%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&a=10.0.0.1%3A0",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&a=10.0.0.1%3A65536",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&n=%00bad&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&n=%FF%FE&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&n=raw\x00ctrl&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=not-base64!!!&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&x=future_ext&a=127.0.0.1%3A7331",
		"hydra://pair?v=1&c=123456&m=m1&k=" + encPub + "&n=" + strings.Repeat("龙", 128) + "&a=127.0.0.1%3A7331",
		strings.Repeat("a", MaxPeerPairingURILength+64),
	}
	for _, s := range seeds {
		f.Add(s)
	}

	f.Fuzz(func(t *testing.T, raw string) {
		parsed, err := ParsePeerPairingURI(raw)
		if err != nil {
			return
		}
		if parsed == nil {
			t.Fatalf("ParsePeerPairingURI(%q) returned nil payload with nil error", raw)
		}

		// Structural invariants on every accepted payload.
		if parsed.Version != PeerPairingURIVersion {
			t.Fatalf("unexpected version %d for %q", parsed.Version, raw)
		}
		if len(parsed.Code) != 6 {
			t.Fatalf("unexpected code %q for %q", parsed.Code, raw)
		}
		if parsed.MachineID == "" || hasControlChars(parsed.MachineID) {
			t.Fatalf("invalid machine_id %q for %q", parsed.MachineID, raw)
		}
		if hasControlChars(parsed.Name) || utf8.RuneCountInString(parsed.Name) > MaxPeerPairingNameRunes {
			t.Fatalf("invalid name %q for %q", parsed.Name, raw)
		}
		if len(parsed.Addresses) == 0 || len(parsed.Addresses) > MaxPeerPairingAddresses {
			t.Fatalf("invalid addresses count %d for %q", len(parsed.Addresses), raw)
		}
		seenAddr := make(map[string]struct{}, len(parsed.Addresses))
		for _, a := range parsed.Addresses {
			if hasControlChars(a) {
				t.Fatalf("control char in address %q", a)
			}
			if _, dup := seenAddr[a]; dup {
				t.Fatalf("duplicate address %q returned by ParsePeerPairingURI", a)
			}
			seenAddr[a] = struct{}{}
		}

		// Round-trip Build -> Parse -> Build must be 100% idempotent.
		// Note: an input with raw unencoded multi-byte UTF-8 in `n=` may fit <=1024 bytes
		// before RFC 3986 percent-encoding expands each non-ASCII byte 3x; only the
		// MaxPeerPairingURILength limit error is permissible in that case.
		rebuilt, err := BuildPeerPairingURI(*parsed)
		if err != nil {
			if strings.Contains(err.Error(), "exceeds") && strings.Contains(err.Error(), "byte limit") {
				return
			}
			t.Fatalf("BuildPeerPairingURI failed on parsed payload %+v (from %q): %v", parsed, raw, err)
		}
		if len(rebuilt) > MaxPeerPairingURILength {
			t.Fatalf("rebuilt URI exceeds limit: len=%d", len(rebuilt))
		}

		reparsed, err := ParsePeerPairingURI(rebuilt)
		if err != nil {
			t.Fatalf("ParsePeerPairingURI(rebuilt=%q) failed: %v", rebuilt, err)
		}
		if !reflect.DeepEqual(parsed, reparsed) {
			t.Fatalf("round-trip payload mismatch:\n first: %+v\nsecond: %+v\nrebuilt: %q", parsed, reparsed, rebuilt)
		}

		rebuilt2, err := BuildPeerPairingURI(*reparsed)
		if err != nil {
			t.Fatalf("second BuildPeerPairingURI failed: %v", err)
		}
		if rebuilt2 != rebuilt {
			t.Fatalf("canonical BuildPeerPairingURI not idempotent:\n1: %q\n2: %q", rebuilt, rebuilt2)
		}
	})
}
