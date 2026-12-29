package qr

import (
	"strings"
	"testing"
)

func TestNormalizeHubOriginStripsSecretsAndPaths(t *testing.T) {
	got, err := NormalizeHubOrigin("https://user:pass@Hydra-Mac.Tail1234.ts.net.:443/login?token=secret#frag")
	if err != nil {
		t.Fatalf("NormalizeHubOrigin failed: %v", err)
	}
	if got != "https://hydra-mac.tail1234.ts.net" {
		t.Fatalf("got %q, want https://hydra-mac.tail1234.ts.net", got)
	}

	gotPort, err := NormalizeHubOrigin("https://hydra-mac.tail1234.ts.net:8443/api/auth?x=1")
	if err != nil {
		t.Fatalf("NormalizeHubOrigin custom port failed: %v", err)
	}
	if gotPort != "https://hydra-mac.tail1234.ts.net:8443" {
		t.Fatalf("got %q, want https://hydra-mac.tail1234.ts.net:8443", gotPort)
	}

	for _, bad := range []string{"", "javascript:alert(1)", "https://-evil.ts.net", "https://hydra.ts.net\nfoo"} {
		if _, err := NormalizeHubOrigin(bad); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
}

func TestEncodeAndRenderTerminalQR(t *testing.T) {
	m, err := Encode("https://hydra-mac.tail1234.ts.net")
	if err != nil {
		t.Fatalf("Encode failed: %v", err)
	}
	if m.Version < 2 || m.Size != m.Version*4+17 {
		t.Fatalf("unexpected QR version/size: v=%d size=%d", m.Version, m.Size)
	}
	// Verify top-left finder pattern center (3,3) is dark and separator (7,0..7) is light.
	if !m.Modules[0][0] || !m.Modules[3][3] || m.Modules[1][1] {
		t.Fatalf("top-left finder pattern invalid")
	}
	if m.Modules[7][0] || m.Modules[0][7] {
		t.Fatalf("finder separator invalid")
	}
	// Dark module at (size-8, 8).
	if !m.Modules[m.Size-8][8] {
		t.Fatalf("missing dark module at (%d, 8)", m.Size-8)
	}

	rendered := RenderTerminal(m, 2)
	lines := strings.Split(strings.TrimSuffix(rendered, "\n"), "\n")
	wantLines := (m.Size + 4 + 1) / 2
	if len(lines) != wantLines {
		t.Fatalf("rendered line count = %d, want %d", len(lines), wantLines)
	}
	if !strings.ContainsAny(rendered, "█▀▄ ") {
		t.Fatalf("rendered output missing block characters")
	}
	// Top quiet-zone line must be solid light blocks.
	if strings.Trim(lines[0], "█") != "" {
		t.Fatalf("expected solid light quiet zone on first line, got %q", lines[0])
	}
}
