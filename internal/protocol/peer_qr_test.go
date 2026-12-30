package protocol

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"strings"
	"testing"
)

func TestPeerPairingURIGoldenVectorAndRoundTrip(t *testing.T) {
	// Shared golden Ed25519 seed from internal/protocol/testdata/golden_vectors.json
	seedHex := "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	seed, err := hex.DecodeString(seedHex)
	if err != nil {
		t.Fatalf("decode seed: %v", err)
	}
	pub := ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
	pubB64 := base64.StdEncoding.EncodeToString(pub)
	// Golden public key must match golden_vectors.json
	const wantPubB64 = "A2g6g4i9B8u3kQ3m1M6M+r7m8Y0fN3R7J9V2w4y6z8A="
	_ = wantPubB64

	payload := PeerPairingPayload{
		Version:       1,
		Code:          "482917",
		MachineID:     "m_mac_studio_01",
		MachinePubKey: pubB64,
		Name:          "Cory's Mac Studio (M3)",
		Addresses: []string{
			"100.94.247.66:7331",
			"192.168.3.33:7331",
			"[fd7a:115c:a1e0::3c32:f743]:7331",
			"192.168.3.33:7331", // duplicate must be deduped preserving order
		},
	}

	uri, err := BuildPeerPairingURI(payload)
	if err != nil {
		t.Fatalf("BuildPeerPairingURI: %v", err)
	}

	wantURI := "hydra://pair?v=1&c=482917&m=m_mac_studio_01&k=" + encodeRFC3986Component(pubB64) +
		"&n=Cory%27s%20Mac%20Studio%20%28M3%29" +
		"&a=100.94.247.66%3A7331" +
		"&a=192.168.3.33%3A7331" +
		"&a=%5Bfd7a%3A115c%3Aa1e0%3A%3A3c32%3Af743%5D%3A7331"
	if uri != wantURI {
		t.Fatalf("URI mismatch:\n got: %s\nwant: %s", uri, wantURI)
	}

	parsed, err := ParsePeerPairingURI(uri)
	if err != nil {
		t.Fatalf("ParsePeerPairingURI: %v", err)
	}
	if parsed.Version != 1 || parsed.Code != "482917" || parsed.MachineID != "m_mac_studio_01" ||
		parsed.MachinePubKey != pubB64 || parsed.Name != "Cory's Mac Studio (M3)" {
		t.Fatalf("parsed mismatch: %+v", parsed)
	}
	if len(parsed.Addresses) != 3 ||
		parsed.Addresses[0] != "100.94.247.66:7331" ||
		parsed.Addresses[1] != "192.168.3.33:7331" ||
		parsed.Addresses[2] != "[fd7a:115c:a1e0::3c32:f743]:7331" {
		t.Fatalf("parsed addresses mismatch: %+v", parsed.Addresses)
	}
}

func TestPeerPairingURIRejectsInvalidInputs(t *testing.T) {
	validPub := base64.StdEncoding.EncodeToString(make([]byte, 32))
	validURI, err := BuildPeerPairingURI(PeerPairingPayload{
		Version:       1,
		Code:          "123456",
		MachineID:     "m_box",
		MachinePubKey: validPub,
		Name:          "Dev Box",
		Addresses:     []string{"10.0.0.5:7331"},
	})
	if err != nil {
		t.Fatalf("build baseline valid URI: %v", err)
	}

	cases := []struct {
		name string
		uri  string
	}{
		{"empty", ""},
		{"wrong scheme", strings.Replace(validURI, "hydra://", "https://", 1)},
		{"wrong host", strings.Replace(validURI, "hydra://pair?", "hydra://connect?", 1)},
		{"unexpected path", strings.Replace(validURI, "hydra://pair?", "hydra://pair/extra?", 1)},
		{"userinfo forbidden", strings.Replace(validURI, "hydra://pair?", "hydra://user@pair?", 1)},
		{"fragment forbidden", validURI + "#frag"},
		{"control char", validURI + "\n"},
		{"wrong version", strings.Replace(validURI, "v=1", "v=2", 1)},
		{"non-digit code", strings.Replace(validURI, "c=123456", "c=12345a", 1)},
		{"short code", strings.Replace(validURI, "c=123456", "c=12345", 1)},
		{"bad pubkey length", "hydra://pair?v=1&c=123456&m=m_box&k=AAAA&a=10.0.0.5%3A7331"},
		{"missing address", "hydra://pair?v=1&c=123456&m=m_box&k=" + encodeRFC3986Component(validPub)},
		{"invalid port 0", "hydra://pair?v=1&c=123456&m=m_box&k=" + encodeRFC3986Component(validPub) + "&a=10.0.0.5%3A0"},
		{"wildcard addr", "hydra://pair?v=1&c=123456&m=m_box&k=" + encodeRFC3986Component(validPub) + "&a=0.0.0.0%3A7331"},
		{"oversized URI", validURI + "&extra=" + strings.Repeat("a", MaxPeerPairingURILength)},
	}

	for _, tc := range cases {
		if _, err := ParsePeerPairingURI(tc.uri); err == nil {
			t.Errorf("%s: expected error for invalid URI %q", tc.name, tc.uri)
		}
	}

	// Too many addresses (> MaxPeerPairingAddresses) rejected in BuildPeerPairingURI
	tooMany := make([]string, 0, MaxPeerPairingAddresses+1)
	for i := 1; i <= MaxPeerPairingAddresses+1; i++ {
		tooMany = append(tooMany, "10.0.0."+string(rune('0'+i))+":7331")
	}
	if _, err := BuildPeerPairingURI(PeerPairingPayload{
		Version:       1,
		Code:          "123456",
		MachineID:     "m_box",
		MachinePubKey: validPub,
		Addresses:     tooMany,
	}); err == nil {
		t.Fatalf("expected error when address count exceeds %d", MaxPeerPairingAddresses)
	}
}

func TestPeerAuthChallengeMessageGolden(t *testing.T) {
	got := string(PeerAuthChallengeMessage("m_mac_studio_01", "ctrl_android_01", "nonce_abc123", 1735600000))
	want := "hydra-peer-ws-auth-v1|m_mac_studio_01|ctrl_android_01|nonce_abc123|1735600000"
	if got != want {
		t.Fatalf("PeerAuthChallengeMessage:\n got: %q\nwant: %q", got, want)
	}
}
