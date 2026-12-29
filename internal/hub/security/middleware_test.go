package security

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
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
			name: "valid local loopback ipv6",
			cfg: Config{
				Addr:          "[::1]:8080",
				PublicURL:     "http://[::1]:8080",
				SecureCookies: false,
			},
		},
		{
			name: "valid local loopback localhost",
			cfg: Config{
				Addr:          "localhost:8080",
				PublicURL:     "http://localhost:8080",
				SecureCookies: false,
			},
		},
		{
			name: "valid local loopback default port 80",
			cfg: Config{
				Addr:          "127.0.0.1:80",
				PublicURL:     "http://127.0.0.1",
				SecureCookies: false,
			},
		},
		{
			name: "valid direct https non-tailscale wildcard addr",
			cfg: Config{
				Addr:          ":443",
				PublicURL:     "https://hub.example.com",
				SecureCookies: true,
			},
		},
		{
			name: "reject local loopback empty addr",
			cfg: Config{
				Addr:          "",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "loopback",
		},
		{
			name: "reject local loopback wildcard addr",
			cfg: Config{
				Addr:          ":8080",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "loopback",
		},
		{
			name: "reject local loopback 0.0.0.0 addr",
			cfg: Config{
				Addr:          "0.0.0.0:8080",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "loopback",
		},
		{
			name: "reject local loopback ipv6 wildcard addr",
			cfg: Config{
				Addr:          "[::]:8080",
				PublicURL:     "http://[::1]:8080",
				SecureCookies: false,
			},
			wantErr: "loopback",
		},
		{
			name: "reject local loopback lan ip addr",
			cfg: Config{
				Addr:          "192.168.1.50:8080",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "loopback",
		},
		{
			name: "reject local loopback port zero",
			cfg: Config{
				Addr:          "127.0.0.1:0",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "port 1..65535",
		},
		{
			name: "reject local loopback port out of range",
			cfg: Config{
				Addr:          "127.0.0.1:70000",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "port 1..65535",
		},
		{
			name: "reject local loopback non-loopback http public-url",
			cfg: Config{
				Addr:          "127.0.0.1:8080",
				PublicURL:     "http://example.com:8080",
				SecureCookies: true,
			},
			wantErr: "loopback --public-url",
		},
		{
			name: "reject insecure cookies on https public-url",
			cfg: Config{
				Addr:          "127.0.0.1:8080",
				PublicURL:     "https://127.0.0.1:8080",
				SecureCookies: false,
			},
			wantErr: "http:// loopback",
		},
		{
			name: "reject local loopback mismatched ports",
			cfg: Config{
				Addr:          "127.0.0.1:8080",
				PublicURL:     "http://127.0.0.1:9090",
				SecureCookies: false,
			},
			wantErr: "match --addr port",
		},
		{
			name: "reject local loopback default port 80 mismatch with 8080",
			cfg: Config{
				Addr:          "127.0.0.1:8080",
				PublicURL:     "http://127.0.0.1",
				SecureCookies: false,
			},
			wantErr: "match --addr port",
		},
		{
			name: "reject local loopback allow-funnel",
			cfg: Config{
				Addr:          "127.0.0.1:8080",
				PublicURL:     "http://127.0.0.1:8080",
				SecureCookies: false,
				AllowFunnel:   true,
			},
			wantErr: "--allow-funnel",
		},
		{
			name: "reject local loopback allowed-tailscale-users",
			cfg: Config{
				Addr:                  "127.0.0.1:8080",
				PublicURL:             "http://127.0.0.1:8080",
				SecureCookies:         false,
				AllowedTailscaleUsers: []string{"alice@example.com"},
			},
			wantErr: "--tailscale-serve",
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

		// Multi-value Tailscale-Funnel-Request ["", "?1"] must NOT bypass Funnel Fail-Closed.
		smugReq := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/api/machines", nil)
		smugReq.RemoteAddr = "127.0.0.1:54324"
		smugReq.Header.Add("Tailscale-Funnel-Request", "")
		smugReq.Header.Add("Tailscale-Funnel-Request", "?1")
		smugRec := httptest.NewRecorder()
		h.ServeHTTP(smugRec, smugReq)
		if smugRec.Code != http.StatusForbidden {
			t.Fatalf("tsMode=%v multi-value funnel smuggling expected 403, got %d", tsMode, smugRec.Code)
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

	// Local dev mode: loopback aliases on the same port from loopback peer are allowed,
	// arbitrary Host or non-loopback peer is rejected.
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
		req.RemoteAddr = "127.0.0.1:50000"
		rec := httptest.NewRecorder()
		hDev.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("dev loopback host %q expected 200, got %d", host, rec.Code)
		}
	}
	evilReq := httptest.NewRequest(http.MethodGet, "http://evil.com/", nil)
	evilReq.Host = "evil.com"
	evilReq.RemoteAddr = "127.0.0.1:50000"
	evilRec := httptest.NewRecorder()
	hDev.ServeHTTP(evilRec, evilReq)
	if evilRec.Code != http.StatusForbidden {
		t.Fatalf("dev evil host expected 403, got %d", evilRec.Code)
	}
}

func TestLocalLoopbackHTTPModeRuntimeDefenseInDepth(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	h, err := Wrap(Config{
		Addr:          "127.0.0.1:8080",
		PublicURL:     "http://127.0.0.1:8080",
		SecureCookies: false,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap local loopback: %v", err)
	}

	cases := []struct {
		name         string
		method       string
		path         string
		host         string
		remoteAddr   string
		origin       string
		secFetchSite string
		cookie       string
		funnelHeader string
		wantCode     int
	}{
		{name: "loopback ipv4 peer allowed", method: http.MethodGet, path: "/", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51001", wantCode: http.StatusOK},
		{name: "loopback ipv6 peer allowed", method: http.MethodGet, path: "/", host: "127.0.0.1:8080", remoteAddr: "[::1]:51002", wantCode: http.StatusOK},
		{name: "non-loopback peer blocked on root", method: http.MethodGet, path: "/", host: "127.0.0.1:8080", remoteAddr: "198.51.100.5:51003", wantCode: http.StatusForbidden},
		{name: "non-loopback peer blocked on api", method: http.MethodGet, path: "/api/machines", host: "127.0.0.1:8080", remoteAddr: "192.0.2.1:51004", wantCode: http.StatusForbidden},
		{name: "non-loopback peer allowed on healthz", method: http.MethodGet, path: "/healthz", host: "127.0.0.1:8080", remoteAddr: "198.51.100.5:51005", wantCode: http.StatusOK},
		{name: "funnel header blocked even from loopback", method: http.MethodGet, path: "/", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51006", funnelHeader: "?1", wantCode: http.StatusForbidden},
		{name: "cross-port loopback host blocked", method: http.MethodGet, path: "/", host: "127.0.0.1:9090", remoteAddr: "127.0.0.1:51007", wantCode: http.StatusForbidden},
		{name: "non-loopback host blocked", method: http.MethodGet, path: "/", host: "evil.example.com:8080", remoteAddr: "127.0.0.1:51008", wantCode: http.StatusForbidden},
		{name: "same-origin POST allowed", method: http.MethodPost, path: "/api/auth/logout", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51009", origin: "http://127.0.0.1:8080", secFetchSite: "same-origin", cookie: "actrl_access=abc", wantCode: http.StatusOK},
		{name: "cross-site localhost to 127.0.0.1 blocked via Sec-Fetch-Site", method: http.MethodPost, path: "/api/auth/logout", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51010", origin: "http://localhost:8080", secFetchSite: "cross-site", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
		{name: "cross-port origin blocked on POST", method: http.MethodPost, path: "/api/auth/logout", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51011", origin: "http://127.0.0.1:9090", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
		{name: "scheme-mismatch origin blocked on POST", method: http.MethodPost, path: "/api/auth/logout", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51012", origin: "https://127.0.0.1:8080", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
		{name: "cookie-bearing POST without Origin or Sec-Fetch-Site blocked", method: http.MethodPost, path: "/api/machines/pairing-token", host: "127.0.0.1:8080", remoteAddr: "127.0.0.1:51013", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "http://"+tc.host+tc.path, nil)
			req.Host = tc.host
			req.RemoteAddr = tc.remoteAddr
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.secFetchSite != "" {
				req.Header.Set("Sec-Fetch-Site", tc.secFetchSite)
			}
			if tc.cookie != "" {
				req.Header.Set("Cookie", tc.cookie)
			}
			if tc.funnelHeader != "" {
				req.Header.Set("Tailscale-Funnel-Request", tc.funnelHeader)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.wantCode {
				t.Fatalf("got %d, want %d (body=%s)", rec.Code, tc.wantCode, rec.Body.String())
			}
		})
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

	// Machine endpoints (POST /api/machines/enroll and GET /ws/agent) MUST be exempted for tagged workers lacking Tailscale-User-Login.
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

	// Wrong HTTP methods on machine paths (GET /api/machines/enroll, POST /ws/agent) MUST NOT be exempted.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/machines/enroll"},
		{http.MethodPost, "/ws/agent"},
	} {
		req := httptest.NewRequest(tc.method, "https://hydra-host.tail1234.ts.net"+tc.path, nil)
		req.RemoteAddr = "127.0.0.1:40004"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("wrong-method machine path %s %s without Tailscale-User-Login expected 403, got %d", tc.method, tc.path, rec.Code)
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
		{name: "Sec-Fetch-Site none on POST blocked", method: http.MethodPost, path: "/api/auth/logout", origin: "https://hydra-host.tail1234.ts.net", secFetchSite: "none", cookie: "actrl_access=abc", wantCode: http.StatusForbidden},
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
	hdr := func(origin, secFetch string) http.Header {
		h := http.Header{}
		if origin != "" {
			h.Set("Origin", origin)
		}
		if secFetch != "" {
			h.Set("Sec-Fetch-Site", secFetch)
		}
		return h
	}

	// Tailscale-serve mode: match --public-url even when r.Host was rewritten to 127.0.0.1:8080.
	pat, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", hdr("https://hydra-host.tail1234.ts.net", "same-origin"))
	if !ok || pat != "hydra-host.tail1234.ts.net" {
		t.Fatalf("expected valid ts origin pattern, got (%q, %v)", pat, ok)
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", hdr("http://hydra-host.tail1234.ts.net", "same-origin")); ok {
		t.Fatalf("expected http scheme downgrade to fail")
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", hdr("https://hydra-host.tail1234.ts.net", "cross-site")); ok {
		t.Fatalf("expected cross-site Sec-Fetch-Site to fail")
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", hdr("https://hydra-host.tail1234.ts.net", "none")); ok {
		t.Fatalf("expected Sec-Fetch-Site: none on /ws/client to fail")
	}
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", hdr("http://127.0.0.1:8080", "same-origin")); ok {
		t.Fatalf("expected raw loopback origin to fail in tailscale-serve mode")
	}

	// Duplicate Origin or Sec-Fetch-Site headers (even empty) must fail closed.
	dupOrigin := http.Header{}
	dupOrigin.Add("Origin", "https://hydra-host.tail1234.ts.net")
	dupOrigin.Add("Origin", "https://evil.example.com")
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", dupOrigin); ok {
		t.Fatalf("expected duplicate Origin headers to fail")
	}
	dupEmptyOrigin := http.Header{}
	dupEmptyOrigin.Add("Origin", "")
	dupEmptyOrigin.Add("Origin", "")
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", dupEmptyOrigin); ok {
		t.Fatalf("expected duplicate empty Origin headers to fail")
	}
	dupSec := http.Header{}
	dupSec.Add("Origin", "https://hydra-host.tail1234.ts.net")
	dupSec.Add("Sec-Fetch-Site", "same-origin")
	dupSec.Add("Sec-Fetch-Site", "cross-site")
	if _, ok := ValidateClientWSOrigin("https://hydra-host.tail1234.ts.net", true, "127.0.0.1:8080", dupSec); ok {
		t.Fatalf("expected duplicate Sec-Fetch-Site headers to fail")
	}

	// Local dev loopback mode allows localhost alias on same port.
	pat, ok = ValidateClientWSOrigin("http://127.0.0.1:8080", false, "127.0.0.1:8080", hdr("http://localhost:8080", "same-origin"))
	if !ok || pat != "localhost:8080" {
		t.Fatalf("expected localhost dev alias allowed, got (%q, %v)", pat, ok)
	}
}

func TestDuplicateSecurityHeadersFailClosed(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	h, err := Wrap(Config{
		Addr:                  "127.0.0.1:8080",
		PublicURL:             "https://hydra-host.tail1234.ts.net",
		SecureCookies:         true,
		TailscaleServe:        true,
		AllowedTailscaleUsers: []string{"owner@example.com"},
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap: %v", err)
	}

	// 1. Duplicate X-Forwarded-Host -> 403
	reqXFH := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/", nil)
	reqXFH.Host = "127.0.0.1:8080"
	reqXFH.RemoteAddr = "127.0.0.1:42001"
	reqXFH.Header.Add("X-Forwarded-Host", "hydra-host.tail1234.ts.net")
	reqXFH.Header.Add("X-Forwarded-Host", "evil.example.com")
	reqXFH.Header.Set("Tailscale-User-Login", "owner@example.com")
	recXFH := httptest.NewRecorder()
	h.ServeHTTP(recXFH, reqXFH)
	if recXFH.Code != http.StatusForbidden {
		t.Fatalf("duplicate X-Forwarded-Host expected 403, got %d", recXFH.Code)
	}

	// 2. Duplicate Tailscale-User-Login (including empty duplicate) -> 403
	for _, vals := range [][]string{{"owner@example.com", "attacker@example.com"}, {"", ""}} {
		reqUser := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/", nil)
		reqUser.RemoteAddr = "127.0.0.1:42002"
		for _, v := range vals {
			reqUser.Header.Add("Tailscale-User-Login", v)
		}
		recUser := httptest.NewRecorder()
		h.ServeHTTP(recUser, reqUser)
		if recUser.Code != http.StatusForbidden {
			t.Fatalf("duplicate Tailscale-User-Login %v expected 403, got %d", vals, recUser.Code)
		}
	}

	// 3. Duplicate Origin on POST -> 403
	for _, vals := range [][]string{{"https://hydra-host.tail1234.ts.net", "https://evil.example.com"}, {"", ""}} {
		reqOrig := httptest.NewRequest(http.MethodPost, "https://hydra-host.tail1234.ts.net/api/auth/logout", nil)
		reqOrig.RemoteAddr = "127.0.0.1:42003"
		reqOrig.Header.Set("Tailscale-User-Login", "owner@example.com")
		reqOrig.Header.Set("Cookie", "actrl_access=abc")
		for _, v := range vals {
			reqOrig.Header.Add("Origin", v)
		}
		recOrig := httptest.NewRecorder()
		h.ServeHTTP(recOrig, reqOrig)
		if recOrig.Code != http.StatusForbidden {
			t.Fatalf("duplicate Origin %v expected 403, got %d", vals, recOrig.Code)
		}
	}

	// 4. Duplicate Sec-Fetch-Site on POST -> 403
	for _, vals := range [][]string{{"same-origin", "cross-site"}, {"", ""}} {
		reqSec := httptest.NewRequest(http.MethodPost, "https://hydra-host.tail1234.ts.net/api/auth/logout", nil)
		reqSec.RemoteAddr = "127.0.0.1:42004"
		reqSec.Header.Set("Tailscale-User-Login", "owner@example.com")
		reqSec.Header.Set("Origin", "https://hydra-host.tail1234.ts.net")
		reqSec.Header.Set("Cookie", "actrl_access=abc")
		for _, v := range vals {
			reqSec.Header.Add("Sec-Fetch-Site", v)
		}
		recSec := httptest.NewRecorder()
		h.ServeHTTP(recSec, reqSec)
		if recSec.Code != http.StatusForbidden {
			t.Fatalf("duplicate Sec-Fetch-Site %v expected 403, got %d", vals, recSec.Code)
		}
	}
}

func TestBlockedAuditSanitizationAndRateLimit(t *testing.T) {
	audit := &recordingAudit{}
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	okHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	h, err := Wrap(Config{
		Addr:                  "127.0.0.1:8080",
		PublicURL:             "https://hydra-host.tail1234.ts.net",
		SecureCookies:         true,
		TailscaleServe:        true,
		AllowedTailscaleUsers: []string{"owner@example.com"},
		Audit:                 audit,
		Now:                   nowFn,
	}, okHandler)
	if err != nil {
		t.Fatalf("Wrap: %v", err)
	}

	// 1. Oversized path and user with CR/LF/NUL control chars are sanitized and truncated <= 128 bytes.
	reqDirty := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/", nil)
	reqDirty.URL.Path = "/evil\r\n\x00\x7f/" + strings.Repeat("a", 240)
	reqDirty.RemoteAddr = "127.0.0.1:43001"
	reqDirty.Header.Set("Tailscale-Funnel-Request", "?1")
	recDirty := httptest.NewRecorder()
	h.ServeHTTP(recDirty, reqDirty)
	if recDirty.Code != http.StatusForbidden {
		t.Fatalf("dirty funnel request expected 403, got %d", recDirty.Code)
	}

	reqUserDirty := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/", nil)
	reqUserDirty.RemoteAddr = "127.0.0.1:43002"
	reqUserDirty.Header.Set("Tailscale-User-Login", "bad\r\nuser\x00@"+strings.Repeat("x", 200))
	recUserDirty := httptest.NewRecorder()
	h.ServeHTTP(recUserDirty, reqUserDirty)
	if recUserDirty.Code != http.StatusForbidden {
		t.Fatalf("dirty user request expected 403, got %d", recUserDirty.Code)
	}

	entries := audit.snapshot()
	if len(entries) != 2 {
		t.Fatalf("expected 2 audit entries, got %d", len(entries))
	}
	for _, e := range entries {
		if strings.ContainsAny(e.detail, "\r\n\x00\x7f") {
			t.Fatalf("audit detail still contains control chars: %q", e.detail)
		}
		_, val, _ := strings.Cut(e.detail, "=")
		if len(val) > maxAuditFieldBytes {
			t.Fatalf("audit field exceeded %d bytes (%d): %q", maxAuditFieldBytes, len(val), val)
		}
	}

	// 2. Burst of 100 funnel requests: ALL 100 MUST return 403, while audit writes stay capped at defaultBlockedAuditLimit (30).
	for i := 0; i < 100; i++ {
		req := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/burst", nil)
		req.RemoteAddr = "127.0.0.1:43003"
		req.Header.Set("Tailscale-Funnel-Request", "?1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("burst[%d] expected 403, got %d", i, rec.Code)
		}
	}
	if got := len(audit.snapshot()); got != defaultBlockedAuditLimit {
		t.Fatalf("expected audit writes bounded at %d in window, got %d", defaultBlockedAuditLimit, got)
	}

	// 3. Advancing past the 1-minute window resumes bounded audit logging.
	advance(defaultBlockedAuditWindow + time.Second)
	reqNext := httptest.NewRequest(http.MethodGet, "https://hydra-host.tail1234.ts.net/next-window", nil)
	reqNext.RemoteAddr = "127.0.0.1:43004"
	reqNext.Header.Set("Tailscale-Funnel-Request", "?1")
	recNext := httptest.NewRecorder()
	h.ServeHTTP(recNext, reqNext)
	if recNext.Code != http.StatusForbidden {
		t.Fatalf("next-window funnel request expected 403, got %d", recNext.Code)
	}
	if got := len(audit.snapshot()); got != defaultBlockedAuditLimit+1 {
		t.Fatalf("expected audit writes to resume to %d in next window, got %d", defaultBlockedAuditLimit+1, got)
	}
}

func TestValidateMediaStreamFetch(t *testing.T) {
	pubURL := "https://hydra-host.tail1234.ts.net"
	mkReq := func(headers map[string][]string) *http.Request {
		req := httptest.NewRequest(http.MethodGet, pubURL+"/api/machines/m1/files/stream?ticket=tok", nil)
		for k, vals := range headers {
			for _, v := range vals {
				req.Header.Add(k, v)
			}
		}
		return req
	}

	cases := []struct {
		name       string
		isDownload bool
		headers    map[string][]string
		wantOK     bool
	}{
		{
			name:    "same-origin video element",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"no-cors"}, "Sec-Fetch-Dest": {"video"}},
			wantOK:  true,
		},
		{
			name:    "same-origin audio element",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"no-cors"}, "Sec-Fetch-Dest": {"audio"}},
			wantOK:  true,
		},
		{
			name:    "same-origin fetch HEAD probe",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"}},
			wantOK:  true,
		},
		{
			name:       "same-origin download navigation allowed when download=1",
			isDownload: true,
			headers:    map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Dest": {"document"}},
			wantOK:     true,
		},
		{
			name:       "navigation blocked when download=0",
			isDownload: false,
			headers:    map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Dest": {"document"}},
			wantOK:     false,
		},
		{
			name:       "nested-navigate blocked even when download=1",
			isDownload: true,
			headers:    map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"nested-navigate"}, "Sec-Fetch-Dest": {"document"}},
			wantOK:     false,
		},
		{
			name:    "cross-site video blocked",
			headers: map[string][]string{"Sec-Fetch-Site": {"cross-site"}, "Sec-Fetch-Dest": {"video"}},
			wantOK:  false,
		},
		{
			name:    "image destination blocked",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"image"}},
			wantOK:  false,
		},
		{
			name:    "iframe destination blocked",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"iframe"}},
			wantOK:  false,
		},
		{
			name:    "bad origin blocked",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"video"}, "Origin": {"https://evil.example.com"}},
			wantOK:  false,
		},
		{
			name:    "duplicate Range header blocked",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"video"}, "Range": {"bytes=0-1", "bytes=2-3"}},
			wantOK:  false,
		},
		{
			name:    "duplicate Sec-Fetch-Site blocked",
			headers: map[string][]string{"Sec-Fetch-Site": {"same-origin", "cross-site"}, "Sec-Fetch-Dest": {"video"}},
			wantOK:  false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			msg, ok := ValidateMediaStreamFetch(pubURL, true, mkReq(tc.headers), tc.isDownload)
			if ok != tc.wantOK {
				t.Fatalf("got ok=%v (msg=%q), want %v", ok, msg, tc.wantOK)
			}
		})
	}
}
