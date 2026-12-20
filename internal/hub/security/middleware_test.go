package security

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type recordingAudit struct {
	mu      sync.Mutex
	entries []auditEntry
}

type auditEntry struct {
	actor  string
	event  string
	detail string
	ip     string
}

func (a *recordingAudit) AppendAudit(actor, event, detail, ip string) error {
	a.mu.Lock()
	a.entries = append(a.entries, auditEntry{actor: actor, event: event, detail: detail, ip: ip})
	a.mu.Unlock()
	return nil
}

func (a *recordingAudit) snapshot() []auditEntry {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]auditEntry, len(a.entries))
	copy(out, a.entries)
	return out
}

func TestValidateConfigFailClosed(t *testing.T) {
	cases := []struct {
		name    string
		cfg     Config
		wantErr string
	}{
		{
			name: "valid tailscale-serve loopback",
			cfg: Config{
				Addr:                  "127.0.0.1:8080",
				PublicURL:             "https://hydra-host.tail1234.ts.net",
				SecureCookies:         true,
				TailscaleServe:        true,
				AllowedTailscaleUsers: []string{"alice@example.com"},
			},
		},
		{
			name: "valid tailscale-serve ipv6 loopback",
			cfg: Config{
				Addr:           "[::1]:8080",
				PublicURL:      "https://hydra-host.tail1234.ts.net:8443",
				SecureCookies:  true,
				TailscaleServe: true,
			},
		},
		{
			name: "valid non-tailscale dev loopback",
			cfg: Config{
				Addr:          "127.0.0.1:8080",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
		},
		{
			name: "reject tailscale-serve wildcard addr",
			cfg: Config{
				Addr:           ":8080",
				PublicURL:      "https://hydra-host.tail1234.ts.net",
				SecureCookies:  true,
				TailscaleServe: true,
			},
			wantErr: "loopback",
		},
		{
			name: "reject tailscale-serve 0.0.0.0 addr",
			cfg: Config{
				Addr:           "0.0.0.0:8080",
				PublicURL:      "https://hydra-host.tail1234.ts.net",
				SecureCookies:  true,
				TailscaleServe: true,
			},
			wantErr: "loopback",
		},
		{
			name: "reject tailscale-serve non-loopback lan addr",
			cfg: Config{
				Addr:           "192.168.1.50:8080",
				PublicURL:      "https://hydra-host.tail1234.ts.net",
				SecureCookies:  true,
				TailscaleServe: true,
			},
			wantErr: "loopback",
		},
		{
			name: "reject tailscale-serve http public-url",
			cfg: Config{
				Addr:           "127.0.0.1:8080",
				PublicURL:      "http://hydra-host.tail1234.ts.net",
				SecureCookies:  true,
				TailscaleServe: true,
			},
			wantErr: "https://",
		},
		{
			name: "reject tailscale-serve insecure cookies",
			cfg: Config{
				Addr:           "127.0.0.1:8080",
				PublicURL:      "https://hydra-host.tail1234.ts.net",
				SecureCookies:  false,
				TailscaleServe: true,
			},
			wantErr: "secure-cookies",
		},
		{
			name: "reject allowed-tailscale-users without tailscale-serve",
			cfg: Config{
				Addr:                  "127.0.0.1:8080",
				PublicURL:             "https://hub.example.com",
				SecureCookies:         true,
				TailscaleServe:        false,
				AllowedTailscaleUsers: []string{"alice@example.com"},
			},
			wantErr: "--tailscale-serve",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateConfig(tc.cfg)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("expected valid config, got err: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("expected error containing %q, got: %v", tc.wantErr, err)
			}
		})
	}
}

func TestFunnelFailClosedAndHealthzExemption(t *testing.T) {
	audit := &recordingAudit{}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	// Test both tailscaleServe=true and tailscaleServe=false: Funnel must always fail closed unless --allow-funnel.
	for _, tsMode := range []bool{false, true} {
		h, err := Wrap(Config{
			Addr:           "127.0.0.1:8080",
			PublicURL:      "https://hydra-host.tail1234.ts.net",
			SecureCookies:  true,
			TailscaleServe: tsMode,
			AllowFunnel:    false,
			Audit:          audit,
		}, okHandler)
		if err != nil {
			t.Fatalf("Wrap(tsMode=%v): %v", tsMode, err)
		}

		// Funnel request to /api/machines must be blocked with 403 and audited.
		req := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/api/machines", nil)
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Tailscale-Funnel-Request", "?1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("tsMode=%v funnel request expected 403, got %d", tsMode, rec.Code)
		}

		// Funnel request to /ws/client must also be blocked with 403.
		wsReq := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/ws/client", nil)
		wsReq.RemoteAddr = "127.0.0.1:54322"
		wsReq.Header.Set("Tailscale-Funnel-Request", "1")
		wsRec := httptest.NewRecorder()
		h.ServeHTTP(wsRec, wsReq)
		if wsRec.Code != http.StatusForbidden {
			t.Fatalf("tsMode=%v funnel /ws/client expected 403, got %d", tsMode, wsRec.Code)
		}

		// /healthz remains exempted and returns 200.
		hzReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/healthz", nil)
		hzReq.RemoteAddr = "127.0.0.1:54323"
		hzReq.Header.Set("Tailscale-Funnel-Request", "?1")
		hzRec := httptest.NewRecorder()
		h.ServeHTTP(hzRec, hzReq)
		if hzRec.Code != http.StatusOK {
			t.Fatalf("tsMode=%v /healthz expected 200, got %d", tsMode, hzRec.Code)
		}
	}

	entries := audit.snapshot()
	if len(entries) < 4 {
		t.Fatalf("expected >=4 funnel_blocked audit entries, got %d: %+v", len(entries), entries)
	}
	for _, e := range entries {
		if e.event != "funnel_blocked" {
			t.Fatalf("unexpected audit event: %+v", e)
		}
	}

	// Explicit --allow-funnel permits the request.
	hAllow, err := Wrap(Config{
		Addr:           "127.0.0.1:8080",
		PublicURL:      "https://hydra-host.tail1234.ts.net",
		SecureCookies:  true,
		TailscaleServe: true,
		AllowFunnel:    true,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap allow-funnel: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Tailscale-Funnel-Request", "?1")
	rec := httptest.NewRecorder()
	hAllow.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("allow-funnel expected 200, got %d", rec.Code)
	}
}

func TestHostAllowlistTailscaleServeAndLocalLoopback(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	hTS, err := Wrap(Config{
		Addr:           "127.0.0.1:8080",
		PublicURL:      "https://hydra-host.tail1234.ts.net",
		SecureCookies:  true,
		TailscaleServe: true,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap ts: %v", err)
	}

	cases := []struct {
		name       string
		host       string
		xfh        string
		remoteAddr string
		path       string
		wantCode   int
	}{
		{name: "exact public host", host: "hydra-host.tail1234.ts.net", remoteAddr: "127.0.0.1:1234", path: "/", wantCode: http.StatusOK},
		{name: "public host with default 443", host: "HYDRA-HOST.tail1234.ts.net:443", remoteAddr: "127.0.0.1:1234", path: "/", wantCode: http.StatusOK},
		{name: "rewritten loopback host with matching X-Forwarded-Host", host: "127.0.0.1:8080", xfh: "hydra-host.tail1234.ts.net", remoteAddr: "127.0.0.1:1234", path: "/", wantCode: http.StatusOK},
		{name: "direct loopback host without X-Forwarded-Host rejected", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:1234", path: "/", wantCode: http.StatusForbidden},
		{name: "rewritten loopback host with mismatched X-Forwarded-Host rejected", host: "127.0.0.1:8080", xfh: "evil.example.com", remoteAddr: "127.0.0.1:1234", path: "/", wantCode: http.StatusForbidden},
		{name: "non-loopback remote with X-Forwarded-Host rejected", host: "127.0.0.1:8080", xfh: "hydra-host.tail1234.ts.net", remoteAddr: "198.51.100.5:1234", path: "/", wantCode: http.StatusForbidden},
		{name: "dns rebinding evil host rejected", host: "evil.example.com", remoteAddr: "127.0.0.1:1234", path: "/api/auth/me", wantCode: http.StatusForbidden},
		{name: "healthz exempted from host check", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:1234", path: "/healthz", wantCode: http.StatusOK},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://placeholder"+tc.path, nil)
			req.Host = tc.host
			req.RemoteAddr = tc.remoteAddr
			if tc.xfh != "" {
				req.Header.Set("X-Forwarded-Host", tc.xfh)
			}
			rec := httptest.NewRecorder()
			hTS.ServeHTTP(rec, req)
			if rec.Code != tc.wantCode {
				t.Fatalf("got %d, want %d (body=%s)", rec.Code, tc.wantCode, rec.Body.String())
			}
		})
	}

	// Local dev mode: loopback aliases on the same port are allowed, arbitrary Host is rejected.
	hDev, err := Wrap(Config{
		Addr:          "127.0.0.1:8080",
		PublicURL:     "http://127.0.0.1:8080",
		SecureCookies: false,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap dev: %v", err)
	}
	for _, host := range []string{"127.0.0.1:8080", "localhost:8080", "[::1]:8080"} {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		hDev.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("dev loopback host %q expected 200, got %d", host, rec.Code)
		}
	}
	evilReq := httptest.NewRequest(http.MethodGet, "http://evil.com/", nil)
	evilReq.Host = "evil.com"
	evilRec := httptest.NewRecorder()
	hDev.ServeHTTP(evilRec, evilReq)
	if evilRec.Code != http.StatusForbidden {
		t.Fatalf("dev evil host expected 403, got %d", evilRec.Code)
	}
}

func TestAllowedTailscaleUsersOuterWall(t *testing.T) {
	audit := &recordingAudit{}
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	h, err := Wrap(Config{
		Addr:                  "127.0.0.1:8080",
		PublicURL:             "https://hydra-host.tail1234.ts.net",
		SecureCookies:         true,
		TailscaleServe:        true,
		AllowedTailscaleUsers: []string{"Owner@Example.com"},
		Audit:                 audit,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap: %v", err)
	}

	// Owner path without Tailscale-User-Login -> 403
	reqMissing := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/api/machines", nil)
	reqMissing.RemoteAddr = "127.0.0.1:40001"
	recMissing := httptest.NewRecorder()
	h.ServeHTTP(recMissing, reqMissing)
	if recMissing.Code != http.StatusForbidden {
		t.Fatalf("missing user expected 403, got %d", recMissing.Code)
	}

	// Owner path with non-allowlisted user -> 403
	reqOther := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/", nil)
	reqOther.RemoteAddr = "127.0.0.1:40002"
	reqOther.Header.Set("Tailscale-User-Login", "intruder@example.com")
	recOther := httptest.NewRecorder()
	h.ServeHTTP(recOther, reqOther)
	if recOther.Code != http.StatusForbidden {
		t.Fatalf("unlisted user expected 403, got %d", recOther.Code)
	}

	// Owner path with allowlisted user (case-insensitive) -> 200
	reqAllowed := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/api/auth/me", nil)
	reqAllowed.RemoteAddr = "127.0.0.1:40003"
	reqAllowed.Header.Set("Tailscale-User-Login", "owner@example.com")
	recAllowed := httptest.NewRecorder()
	h.ServeHTTP(recAllowed, reqAllowed)
	if recAllowed.Code != http.StatusOK {
		t.Fatalf("allowlisted user expected 200, got %d", recAllowed.Code)
	}

	// Machine endpoints (/api/machines/enroll and /ws/agent) MUST be exempted for tagged workers lacking Tailscale-User-Login.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/machines/enroll"},
		{http.MethodGet, "/ws/agent"},
	} {
		req := httptest.NewRequest(tc.method, "https://hydra-host.tail1234.ts.net"+tc.path, nil)
		req.RemoteAddr = "127.0.0.1:40004"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("machine path %s %s without Tailscale-User-Login expected 200, got %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Non-loopback remote addr cannot satisfy Tailscale-User-Login check even with matching header.
	reqSpoof := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/", nil)
	reqSpoof.RemoteAddr = "203.0.113.9:40005"
	reqSpoof.Header.Set("Tailscale-User-Login", "owner@example.com")
	recSpoof := httptest.NewRecorder()
	h.ServeHTTP(recSpoof, reqSpoof)
	if recSpoof.Code != http.StatusForbidden {
		t.Fatalf("non-loopback Tailscale-User-Login expected 403, got %d", recSpoof.Code)
	}
}

func TestCSRFProtectionOnStateChangingEndpoints(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	h, err := Wrap(Config{
		Addr:           "127.0.0.1:8080",
		PublicURL:      "https://hydra-host.tail1234.ts.net",
		SecureCookies:  true,
		TailscaleServe: true,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap: %v", err)
	}

	cases := []struct {
		name         string
		method       string
		path         string
		origin       string
		secFetchSite string
		cookie       string
		wantCode     int
	}{
		{name: "same-origin POST allowed", method: http.MethodPost, path: "/api/auth/logout", origin: "https://hydra-host.tail1234.ts.net", secFetchSite: "same-origin", cookie: "actrl_access=abc", wantCode: http.StatusOK},
		{name: "same-origin DELETE allowed", method: http.MethodDelete, path: "/api/machines/m1", origin: "https://hydra-host.tail1234.ts.net:443", secFetchSite: "same-origin", cookie: "actrl_access=abc", wantCode: http.StatusOK},
		{name: "same-origin PUT allowed", method: http.MethodPut, path: "/api/system/network-config", origin: "https://hydra-host.tail1234.ts.net", cookie: "actrl_access=abc", wantCode: http.StatusOK},
		{name: "cross-origin POST blocked", method: http.MethodPost, path: "/api/machines/m1/rpc", origin: "https://evil.example.com", secFetchSite: "cross-site", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
		{name: "same-site sibling ts.net blocked", method: http.MethodPost, path: "/api/auth/refresh", origin: "https://other.tail9999.ts.net", secFetchSite: "same-site", cookie: "actrl_refresh=xyz", wantCode: http.StatusForbidden},
		{name: "scheme downgrade http origin blocked", method: http.MethodPost, path: "/api/auth/logout", origin: "http://hydra-host.tail1234.ts.net", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
		{name: "cookie-bearing POST missing both Origin and Sec-Fetch-Site blocked", method: http.MethodPost, path: "/api/machines/pairing-token", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
		{name: "cookie-less agent enroll POST without Origin allowed", method: http.MethodPost, path: "/api/machines/enroll", wantCode: http.StatusOK},
		{name: "cookie-less login POST without Origin allowed", method: http.MethodPost, path: "/api/auth/login", wantCode: http.StatusOK},
		{name: "GET with cross-site Sec-Fetch-Site allowed by CSRF middleware", method: http.MethodGet, path: "/", secFetchSite: "cross-site", wantCode: http.StatusOK},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "https://hydra-host.tail1234.ts.net"+tc.path, nil)
			req.RemoteAddr = "127.0.0.1:41000"
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.secFetchSite != "" {
				req.Header.Set("Sec-Fetch-Site", tc.secFetchSite)
			}
			if tc.cookie != "" {
				req.Header.Set("Cookie", tc.cookie)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.wantCode {
				t.Fatalf("got %d, want %d (body=%s)", rec.Code, tc.wantCode, rec.Body.String())
			}
		})
	}
}

func TestValidateClientWSOrigin(t *testing.T) {
	// Tailscale-serve mode: match --public-url even when r.Host was rewritten to 127.0.0.1:8080.
	pat, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", "https://hydra-host.tail1234.ts.net", "same-origin")
	if !ok || pat != "hydra-host.tail1234.ts.net" {
		t.Fatalf("expected valid ts origin pattern, got (%q, %v)", pat, ok)
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", "http://hydra-host.tail1234.ts.net", "same-origin"); ok {
		t.Fatalf("expected http scheme downgrade to fail")
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", "https://hydra-host.tail1234.ts.net", "cross-site"); ok {
		t.Fatalf("expected cross-site Sec-Fetch-Site to fail")
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", "http://127.0.0.1:8080", "same-origin"); ok {
		t.Fatalf("expected raw loopback origin to fail in tailscale-serve mode")
	}

	// Local dev loopback mode allows localhost alias on same port.
	pat, ok = ValidateClientWSOrigin("http://127.0.0.1:8080", false, "127.0.0.1:8080", "http://localhost:8080", "same-origin")
	if !ok || pat != "localhost:8080" {
		t.Fatalf("expected localhost dev alias allowed, got (%q, %v)", pat, ok)
	}
}
