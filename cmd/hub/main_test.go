package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/compress"
	"github.com/66Ronghua99/Hydra/internal/hub/notify"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	hubupdater "github.com/66Ronghua99/Hydra/internal/hub/updater"
	"github.com/66Ronghua99/Hydra/internal/hub/webui"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestDeriveLocalHealthURL(t *testing.T) {
	cases := []struct {
		name       string
		addr       string
		tlsEnabled bool
		want       string
	}{
		{name: "wildcard port", addr: ":8080", tlsEnabled: false, want: "http://127.0.0.1:8080/healthz"},
		{name: "ipv4 wildcard", addr: "0.0.0.0:9090", tlsEnabled: false, want: "http://127.0.0.1:9090/healthz"},
		{name: "ipv6 wildcard", addr: "[::]:8080", tlsEnabled: false, want: "http://127.0.0.1:8080/healthz"},
		{name: "localhost", addr: "localhost:8080", tlsEnabled: false, want: "http://localhost:8080/healthz"},
		{name: "ipv4 loopback", addr: "127.0.0.1:8081", tlsEnabled: false, want: "http://127.0.0.1:8081/healthz"},
		{name: "ipv6 loopback", addr: "[::1]:8082", tlsEnabled: false, want: "http://[::1]:8082/healthz"},
		{name: "non-loopback lan ip", addr: "192.168.1.50:8080", tlsEnabled: false, want: ""},
		{name: "direct tls skips loopback healthz", addr: ":443", tlsEnabled: true, want: ""},
		{name: "invalid addr", addr: "not-an-addr", tlsEnabled: false, want: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := deriveLocalHealthURL(tc.addr, tc.tlsEnabled); got != tc.want {
				t.Fatalf("deriveLocalHealthURL(%q, %v) = %q, want %q", tc.addr, tc.tlsEnabled, got, tc.want)
			}
		})
	}
}

func TestResolveInitialNetworkConfigPrecedenceAndValidation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "hub.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	mapEnv := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}

	// 1. Default when neither store, flags, nor env are set.
	cfg, src, ts, err := resolveInitialNetworkConfig(st, "", "", "", mapEnv(nil))
	if err != nil || src != "default" || ts != 0 || cfg.Mode != updater.NetworkModeDirect {
		t.Fatalf("default resolution: got (%+v, %q, %d, %v)", cfg, src, ts, err)
	}

	// 2a. Legacy ACTRLS_HUB_* env vars fall back cleanly when HYDRA_HUB_* are unset.
	cfg, src, ts, err = resolveInitialNetworkConfig(st, "", "", "", mapEnv(map[string]string{
		"ACTRLS_HUB_UPDATE_MODE":   "mirror",
		"ACTRLS_HUB_UPDATE_MIRROR": "https://legacy-ghproxy.example.com/",
	}))
	if err != nil || src != "env" || ts != 0 || cfg.Mode != updater.NetworkModeMirror || cfg.MirrorURL != "https://legacy-ghproxy.example.com" {
		t.Fatalf("legacy env resolution: got (%+v, %q, %d, %v)", cfg, src, ts, err)
	}

	// 2b. Primary HYDRA_HUB_* env vars take precedence over legacy ACTRLS_HUB_*.
	cfg, src, ts, err = resolveInitialNetworkConfig(st, "", "", "", mapEnv(map[string]string{
		"HYDRA_HUB_UPDATE_MODE":    "mirror",
		"HYDRA_HUB_UPDATE_MIRROR":  "https://ghproxy.example.com/",
		"ACTRLS_HUB_UPDATE_MODE":   "direct",
		"ACTRLS_HUB_UPDATE_MIRROR": "https://legacy-ghproxy.example.com/",
	}))
	if err != nil || src != "env" || ts != 0 || cfg.Mode != updater.NetworkModeMirror || cfg.MirrorURL != "https://ghproxy.example.com" {
		t.Fatalf("env resolution: got (%+v, %q, %d, %v)", cfg, src, ts, err)
	}

	// 3. CLI flags take precedence over env vars.
	cfg, src, ts, err = resolveInitialNetworkConfig(st, "proxy", "http://127.0.0.1:17890", "", mapEnv(map[string]string{
		"HYDRA_HUB_UPDATE_MODE":   "mirror",
		"HYDRA_HUB_UPDATE_MIRROR": "https://ghproxy.example.com",
	}))
	if err != nil || src != "flag" || ts != 0 || cfg.Mode != updater.NetworkModeProxy || cfg.ProxyURL != "http://127.0.0.1:17890" {
		t.Fatalf("flag resolution: got (%+v, %q, %d, %v)", cfg, src, ts, err)
	}

	// 4. Invalid config fails fast without leaking credentials.
	_, _, _, err = resolveInitialNetworkConfig(st, "proxy", "ftp://alice:secret-pw@127.0.0.1:21", "", mapEnv(nil))
	if err == nil {
		t.Fatalf("expected error for invalid proxy scheme")
	}
	if strings.Contains(err.Error(), "secret-pw") {
		t.Fatalf("error leaked proxy credential: %v", err)
	}

	// 5. Persisted hub_settings["network_accel"] takes precedence over both flags and env.
	if err := st.SetHubSetting(hubupdater.HubSettingNetworkAccel, `{"mode":"mirror","mirror_url":"https://stored.example.com/"}`, 1700000999); err != nil {
		t.Fatalf("SetHubSetting: %v", err)
	}
	cfg, src, ts, err = resolveInitialNetworkConfig(st, "proxy", "http://127.0.0.1:17890", "", mapEnv(map[string]string{
		"HYDRA_HUB_UPDATE_MODE": "direct",
	}))
	if err != nil || src != "store" || ts != 1700000999 || cfg.Mode != updater.NetworkModeMirror || cfg.MirrorURL != "https://stored.example.com" {
		t.Fatalf("store precedence resolution: got (%+v, %q, %d, %v)", cfg, src, ts, err)
	}
}

func TestHubTailscaleServeSecurityStackIntegration(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "hub.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	users, err := security.ParseAllowedTailscaleUsers("Owner@Example.com, , second@example.com")
	if err != nil {
		t.Fatalf("ParseAllowedTailscaleUsers: %v", err)
	}
	if len(users) != 2 || users[0] != "owner@example.com" || users[1] != "second@example.com" {
		t.Fatalf("unexpected parsed users: %v", users)
	}

	disp := notify.NewDispatcher(st, nil)
	authSvc := auth.NewService(st, true, nil)
	authSvc.SetTrustTailscaleProxy(true)
	rt := relay.NewRouter(st, authSvc, disp, "https://hydra-box.tail1234.ts.net")
	rt.SetTailscaleServe(true)

	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)
	rt.RegisterRoutes(mux)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.Handle("/", webui.HandlerWithOptions(webui.Options{PublicURL: "https://hydra-box.tail1234.ts.net"}))

	secured, err := security.Wrap(security.Config{
		Addr:                  "127.0.0.1:8080",
		PublicURL:             "https://hydra-box.tail1234.ts.net",
		SecureCookies:         true,
		TailscaleServe:        true,
		AllowFunnel:           false,
		AllowedTailscaleUsers: users,
		Audit:                 st,
		ClientIPFunc:          authSvc.ClientIP,
	}, compress.Wrap(mux))
	if err != nil {
		t.Fatalf("security.Wrap: %v", err)
	}

	// 1. /healthz works even with loopback Host and Funnel header, and is never gzip-compressed.
	hzReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/healthz", nil)
	hzReq.RemoteAddr = "127.0.0.1:50001"
	hzReq.Header.Set("Tailscale-Funnel-Request", "?1")
	hzReq.Header.Set("Accept-Encoding", "gzip")
	hzRec := httptest.NewRecorder()
	secured.ServeHTTP(hzRec, hzReq)
	if hzRec.Code != http.StatusOK || hzRec.Body.String() != "ok" || hzRec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("/healthz expected uncompressed 200 ok, got %d CE=%q %q", hzRec.Code, hzRec.Header().Get("Content-Encoding"), hzRec.Body.String())
	}

	// 2. Funnel request to SPA is blocked with uncompressed 403 (security.Wrap sits outside compress.Wrap).
	funnelReq := httptest.NewRequest(http.MethodGet, "https://hydra-box.tail1234.ts.net/", nil)
	funnelReq.RemoteAddr = "127.0.0.1:50002"
	funnelReq.Header.Set("Tailscale-User-Login", "owner@example.com")
	funnelReq.Header.Set("Tailscale-Funnel-Request", "?1")
	funnelReq.Header.Set("Accept-Encoding", "gzip")
	funnelRec := httptest.NewRecorder()
	secured.ServeHTTP(funnelRec, funnelReq)
	if funnelRec.Code != http.StatusForbidden || funnelRec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("funnel request expected uncompressed 403, got %d CE=%q", funnelRec.Code, funnelRec.Header().Get("Content-Encoding"))
	}

	// 3. Legitimate allowlisted Tailscale user receives SPA with strict CSP and Vary: Accept-Encoding.
	okReq := httptest.NewRequest(http.MethodGet, "https://hydra-box.tail1234.ts.net/", nil)
	okReq.RemoteAddr = "127.0.0.1:50003"
	okReq.Header.Set("Tailscale-User-Login", "owner@example.com")
	okReq.Header.Set("Accept-Encoding", "gzip")
	okRec := httptest.NewRecorder()
	secured.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK && !(okRec.Code == http.StatusServiceUnavailable && strings.Contains(okRec.Body.String(), "web ui not built")) {
		t.Fatalf("valid tailscale user SPA expected 200 (or 503 web ui not built), got %d (%s)", okRec.Code, okRec.Body.String())
	}
	wantCSP := webui.BuildContentSecurityPolicy("https://hydra-box.tail1234.ts.net")
	if okRec.Header().Get("Content-Security-Policy") != wantCSP {
		t.Fatalf("missing strict CSP on SPA response:\n got: %q\nwant: %q", okRec.Header().Get("Content-Security-Policy"), wantCSP)
	}
	if okRec.Code == http.StatusOK && !strings.Contains(okRec.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatalf("expected Vary: Accept-Encoding on SPA response, got %v", okRec.Header().Values("Vary"))
	}

	// 4. Tagged machine enroll (no Tailscale-User-Login, no Origin, no Cookie) reaches router (400 invalid body, uncompressed).
	enrollReq := httptest.NewRequest(http.MethodPost, "https://hydra-box.tail1234.ts.net/api/machines/enroll", strings.NewReader(`{}`))
	enrollReq.RemoteAddr = "127.0.0.1:50004"
	enrollReq.Header.Set("Accept-Encoding", "gzip")
	enrollRec := httptest.NewRecorder()
	secured.ServeHTTP(enrollRec, enrollReq)
	if enrollRec.Code != http.StatusBadRequest || enrollRec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("machine enroll expected uncompressed 400 from router (not 403 from outer wall), got %d CE=%q (%s)", enrollRec.Code, enrollRec.Header().Get("Content-Encoding"), enrollRec.Body.String())
	}
}
