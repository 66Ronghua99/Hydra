package main

import (
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
)

func TestParseCoworkerTurnStallHardSecEnv(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int
	}{
		{"empty defaults to 3600", "", coworker.DefaultTurnStallHardSec},
		{"whitespace defaults to 3600", "   ", coworker.DefaultTurnStallHardSec},
		{"valid 1800", "1800", 1800},
		{"min boundary 60", "60", 60},
		{"max boundary 3600", "3600", 3600},
		{"below min 30 clamped to 60", "30", 60},
		{"above max 7200 capped to 3600", "7200", 3600},
		{"int64 overflow string falls back safely to 3600", "999999999999999999999999999999", 3600},
		{"huge valid int above duration limit capped before multiply", "9223372036854775807", 3600},
		{"zero falls back to 3600", "0", 3600},
		{"negative falls back to 3600", "-120", 3600},
		{"non-numeric falls back to 3600", "abc", 3600},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseCoworkerTurnStallHardSecEnv(tc.raw); got != tc.want {
				t.Fatalf("parseCoworkerTurnStallHardSecEnv(%q) = %d, want %d", tc.raw, got, tc.want)
			}
		})
	}
}
