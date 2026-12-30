package security

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestValidateConfigDesktopLocal(t *testing.T) {
	validCases := []struct {
		name string
		cfg  Config
	}{
		{
			name: "ipv4 loopback with 127.0.0.1 public url",
			cfg: Config{
				DesktopLocal:  true,
				Addr:          "127.0.0.1:18443",
				PublicURL:     "http://127.0.0.1:18443",
				SecureCookies: false,
			},
		},
		{
			name: "ipv4 loopback with localhost public url",
			cfg: Config{
				DesktopLocal:  true,
				Addr:          "127.0.0.1:18443",
				PublicURL:     "http://localhost:18443",
				SecureCookies: false,
			},
		},
		{
			name: "ipv6 loopback",
			cfg: Config{
				DesktopLocal:  true,
				Addr:          "[::1]:18443",
				PublicURL:     "http://[::1]:18443",
				SecureCookies: false,
			},
		},
	}

	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			if err := ValidateConfig(tc.cfg); err != nil {
				t.Fatalf("expected valid desktop-local config, got error: %v", err)
			}
		})
	}

	invalidCases := []struct {
		name    string
		cfg     Config
		wantSub string
	}{
		{
			name: "wildcard addr :8080 rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         ":8080",
				PublicURL:    "http://127.0.0.1:8080",
			},
			wantSub: "loopback",
		},
		{
			name: "0.0.0.0 addr rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "0.0.0.0:8080",
				PublicURL:    "http://127.0.0.1:8080",
			},
			wantSub: "loopback",
		},
		{
			name: "ipv6 wildcard [::] rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "[::]:8080",
				PublicURL:    "http://[::1]:8080",
			},
			wantSub: "loopback",
		},
		{
			name: "LAN IP addr rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "192.168.1.42:8080",
				PublicURL:    "http://127.0.0.1:8080",
			},
			wantSub: "loopback",
		},
		{
			name: "hostname localhost addr rejected (must be numeric loopback IP)",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "localhost:8080",
				PublicURL:    "http://localhost:8080",
			},
			wantSub: "loopback",
		},
		{
			name: "tailscale-serve rejected",
			cfg: Config{
				DesktopLocal:   true,
				TailscaleServe: true,
				Addr:           "127.0.0.1:8080",
				PublicURL:      "http://127.0.0.1:8080",
			},
			wantSub: "--tailscale-serve",
		},
		{
			name: "allow-funnel rejected",
			cfg: Config{
				DesktopLocal: true,
				AllowFunnel:  true,
				Addr:         "127.0.0.1:8080",
				PublicURL:    "http://127.0.0.1:8080",
			},
			wantSub: "--allow-funnel",
		},
		{
			name: "allowed-tailscale-users rejected",
			cfg: Config{
				DesktopLocal:          true,
				AllowedTailscaleUsers: []string{"alice@example.com"},
				Addr:                  "127.0.0.1:8080",
				PublicURL:             "http://127.0.0.1:8080",
			},
			wantSub: "--allowed-tailscale-users",
		},
		{
			name: "https public url rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "127.0.0.1:8080",
				PublicURL:    "https://127.0.0.1:8080",
			},
			wantSub: "http://",
		},
		{
			name: "non-loopback public url rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "127.0.0.1:8080",
				PublicURL:    "http://hydra.local:8080",
			},
			wantSub: "loopback",
		},
		{
			name: "mismatched public url port rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "127.0.0.1:18080",
				PublicURL:    "http://127.0.0.1:18081",
			},
			wantSub: "match --addr port",
		},
		{
			name: "public url with path rejected",
			cfg: Config{
				DesktopLocal: true,
				Addr:         "127.0.0.1:18080",
				PublicURL:    "http://127.0.0.1:18080/subpath",
			},
			wantSub: "path/query/fragment",
		},
		{
			name: "secure-cookies=true rejected in desktop-local mode",
			cfg: Config{
				DesktopLocal:  true,
				SecureCookies: true,
				Addr:          "127.0.0.1:18080",
				PublicURL:     "http://127.0.0.1:18080",
			},
			wantSub: "--secure-cookies=false",
		},
	}

	if isLoopbackHostString("::1%en0") {
		t.Fatalf("expected IPv6 loopback with zone ID to be rejected by isLoopbackHostString")
	}

	for _, tc := range invalidCases {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			err := ValidateConfig(tc.cfg)
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantSub)
			}
			if !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("expected error containing %q, got %q", tc.wantSub, err.Error())
			}
		})
	}
}

func TestValidateDesktopSameOrigin(t *testing.T) {
	const pubURL = "http://127.0.0.1:18443"

	cases := []struct {
		name      string
		origin    []string
		secFetch  []string
		wantAllow bool
	}{
		{
			name:      "valid origin and same-origin fetch metadata",
			origin:    []string{"http://127.0.0.1:18443"},
			secFetch:  []string{"same-origin"},
			wantAllow: true,
		},
		{
			name:      "valid localhost alias origin",
			origin:    []string{"http://localhost:18443"},
			secFetch:  []string{"same-origin"},
			wantAllow: true,
		},
		{
			name:      "valid same-origin fetch metadata alone",
			secFetch:  []string{"same-origin"},
			wantAllow: true,
		},
		{
			name:      "missing both origin and sec-fetch-site rejected",
			wantAllow: false,
		},
		{
			name:      "cross-origin header rejected",
			origin:    []string{"https://evil.example"},
			secFetch:  []string{"same-origin"},
			wantAllow: false,
		},
		{
			name:      "wrong loopback port rejected",
			origin:    []string{"http://127.0.0.1:19999"},
			secFetch:  []string{"same-origin"},
			wantAllow: false,
		},
		{
			name:      "cross-site fetch metadata rejected",
			origin:    []string{"http://127.0.0.1:18443"},
			secFetch:  []string{"cross-site"},
			wantAllow: false,
		},
		{
			name:      "same-site fetch metadata rejected",
			origin:    []string{"http://127.0.0.1:18443"},
			secFetch:  []string{"same-site"},
			wantAllow: false,
		},
		{
			name:      "duplicate origin header rejected",
			origin:    []string{"http://127.0.0.1:18443", "http://127.0.0.1:18443"},
			secFetch:  []string{"same-origin"},
			wantAllow: false,
		},
		{
			name:      "duplicate sec-fetch-site header rejected",
			origin:    []string{"http://127.0.0.1:18443"},
			secFetch:  []string{"same-origin", "same-origin"},
			wantAllow: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, pubURL+"/api/desktop/sign", nil)
			for _, o := range tc.origin {
				req.Header.Add("Origin", o)
			}
			for _, s := range tc.secFetch {
				req.Header.Add("Sec-Fetch-Site", s)
			}
			msg, ok := ValidateDesktopSameOrigin(pubURL, req)
			if ok != tc.wantAllow {
				t.Fatalf("ValidateDesktopSameOrigin() = (%q, %v), want allow=%v", msg, ok, tc.wantAllow)
			}
		})
	}
}
