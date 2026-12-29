package hubdial

import (
	"strings"
	"testing"
)

func TestValidateTailscaleUDSFailClosedOnWindows(t *testing.T) {
	cfg := TransportConfig{
		Mode:            ModeTailscaleUDS,
		TailscaleSocket: `C:\Users\alice\.hydra\ts\tailscaled.sock`,
	}
	err := validateForOS(cfg, "windows")
	if err == nil {
		t.Fatalf("expected tailscale_uds to fail closed on windows")
	}
	if !strings.Contains(err.Error(), "not supported on Windows") {
		t.Fatalf("unexpected error: %v", err)
	}

	// Direct mode remains valid on Windows.
	if err := validateForOS(TransportConfig{Mode: ModeDirect}, "windows"); err != nil {
		t.Fatalf("expected direct mode valid on windows, got: %v", err)
	}
}
