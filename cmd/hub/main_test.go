package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/compress"
	"github.com/66Ronghua99/Hydra/internal/hub/notify"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	hubupdater "github.com/66Ronghua99/Hydra/internal/hub/updater"
	"github.com/66Ronghua99/Hydra/internal/hub/webui"
	"github.com/66Ronghua99/Hydra/internal/protocol"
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

	// 2. HYDRA_HUB_* env vars resolve when no flags or stored config are set.
	cfg, src, ts, err = resolveInitialNetworkConfig(st, "", "", "", mapEnv(map[string]string{
		"HYDRA_HUB_UPDATE_MODE":   "mirror",
		"HYDRA_HUB_UPDATE_MIRROR": "https://ghproxy.example.com/",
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

func TestParseServeOptionsDesktopLocalFailClosed(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name    string
		args    []string
		wantSub string
	}{
		{
			name:    "rejects 0.0.0.0 listen addr",
			args:    []string{"--desktop-local", "--addr", "0.0.0.0:18443", "--desktop-data-dir", dir},
			wantSub: "loopback",
		},
		{
			name:    "rejects :8080 wildcard listen addr",
			args:    []string{"--desktop-local", "--addr", ":8080", "--desktop-data-dir", dir},
			wantSub: "loopback",
		},
		{
			name:    "rejects LAN IP listen addr",
			args:    []string{"--desktop-local", "--addr", "192.168.1.20:18443", "--desktop-data-dir", dir},
			wantSub: "loopback",
		},
		{
			name:    "rejects --tailscale-serve",
			args:    []string{"--desktop-local", "--addr", "127.0.0.1:18443", "--tailscale-serve", "--desktop-data-dir", dir},
			wantSub: "--tailscale-serve",
		},
		{
			name:    "rejects --allow-funnel",
			args:    []string{"--desktop-local", "--addr", "127.0.0.1:18443", "--allow-funnel", "--desktop-data-dir", dir},
			wantSub: "--allow-funnel",
		},
		{
			name:    "rejects explicit --secure-cookies=true with --desktop-local",
			args:    []string{"--desktop-local", "--addr", "127.0.0.1:18443", "--secure-cookies=true", "--desktop-data-dir", dir},
			wantSub: "--secure-cookies=false",
		},
		{
			name:    "rejects --desktop-data-dir without --desktop-local",
			args:    []string{"--desktop-data-dir", dir},
			wantSub: "require --desktop-local",
		},
		{
			name:    "rejects --desktop-token-file without --desktop-local",
			args:    []string{"--desktop-token-file", filepath.Join(dir, "launch.token")},
			wantSub: "require --desktop-local",
		},
		{
			name:    "rejects --desktop-control-file without --desktop-local",
			args:    []string{"--desktop-control-file", filepath.Join(dir, "desktop-control.json")},
			wantSub: "require --desktop-local",
		},
	}

	// Default zero-flag desktop-local cold start succeeds (auto-defaults secure-cookies=false).
	if opts, err := parseServeOptions([]string{"--desktop-local", "--desktop-data-dir", dir}); err != nil {
		t.Fatalf("default --desktop-local cold start failed: %v", err)
	} else if opts.SecureCookies || opts.Addr != "127.0.0.1:8080" || opts.PublicURL != "http://127.0.0.1:8080" {
		t.Fatalf("unexpected default --desktop-local options: %+v", opts)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseServeOptions(tc.args)
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantSub)
			}
			if !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("expected error containing %q, got %q", tc.wantSub, err.Error())
			}
		})
	}
}

func TestRemoteWebIsolatesDesktopRoutesAndPreservesPasswordTOTP(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "hub.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	pwHash, err := crypto.HashPassword("StrongRemotePass123!")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	totpSecret, err := crypto.GenerateTOTPSecret()
	if err != nil {
		t.Fatalf("GenerateTOTPSecret: %v", err)
	}
	vaultSalt := []byte("0123456789abcdef0123456789abcdef")
	ownerPub, _, err := crypto.DeriveOwnerKeyFromPassphrase("VaultPassphrase123!", vaultSalt)
	if err != nil {
		t.Fatalf("DeriveOwnerKeyFromPassphrase: %v", err)
	}
	if err := st.InitOwner(store.OwnerAuth{
		PasswordHash: pwHash,
		TOTPSecret:   totpSecret,
		VaultSalt:    vaultSalt,
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		JWTSecret:    []byte("0123456789abcdef0123456789abcdef"),
	}); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	opts, err := parseServeOptions([]string{
		"--db", dbPath,
		"--addr", "127.0.0.1:18444",
		"--public-url", "http://127.0.0.1:18444",
		"--secure-cookies=false",
	})
	if err != nil {
		t.Fatalf("parseServeOptions: %v", err)
	}
	handler, desktopID, err := buildServeHandler(opts, st, func(string) string { return "" })
	if err != nil {
		t.Fatalf("buildServeHandler: %v", err)
	}
	if desktopID != nil {
		t.Fatalf("expected nil desktop identity in Remote Web mode")
	}

	// 1. All /api/desktop/* endpoints MUST return 404 in standard Remote Web mode.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/desktop/bootstrap?token=abc", ""},
		{http.MethodPost, "/api/desktop/bootstrap", `{"token":"abc"}`},
		{http.MethodPost, "/api/desktop/sign", `{"machine_id":"m1","action":"send_prompt","payload":{}}`},
		{http.MethodGet, "/api/desktop/app-update?channel=release", ""},
		{http.MethodPost, "/api/desktop/app-update/apply", `{"channel":"release"}`},
	} {
		req := httptest.NewRequest(tc.method, "http://127.0.0.1:18444"+tc.path, strings.NewReader(tc.body))
		req.RemoteAddr = "127.0.0.1:50100"
		req.Header.Set("Origin", "http://127.0.0.1:18444")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("Remote Web %s %s expected 404, got %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 2. Existing Password + TOTP login works identically and reports auth_mode=remote_web.
	totpCode, err := crypto.ComputeTOTP(totpSecret, time.Now())
	if err != nil {
		t.Fatalf("ComputeTOTP: %v", err)
	}
	loginBody, _ := json.Marshal(map[string]string{
		"password":  "StrongRemotePass123!",
		"totp_code": totpCode,
	})
	loginReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18444/api/auth/login", bytes.NewReader(loginBody))
	loginReq.RemoteAddr = "127.0.0.1:50101"
	loginReq.Header.Set("Origin", "http://127.0.0.1:18444")
	loginReq.Header.Set("Sec-Fetch-Site", "same-origin")
	loginRec := httptest.NewRecorder()
	handler.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("Remote Web login expected 200, got %d (%s)", loginRec.Code, loginRec.Body.String())
	}

	meReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18444/api/auth/me", nil)
	meReq.RemoteAddr = "127.0.0.1:50102"
	for _, c := range loginRec.Result().Cookies() {
		meReq.AddCookie(c)
	}
	meRec := httptest.NewRecorder()
	handler.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("Remote Web /api/auth/me expected 200, got %d (%s)", meRec.Code, meRec.Body.String())
	}
	var me map[string]string
	if err := json.Unmarshal(meRec.Body.Bytes(), &me); err != nil {
		t.Fatalf("decode /api/auth/me: %v", err)
	}
	if me["auth_mode"] != auth.AuthModeRemoteWeb || me["owner_pubkey"] != crypto.EncodePublicKey(ownerPub) {
		t.Fatalf("unexpected Remote Web /api/auth/me: %+v", me)
	}
}

func TestDesktopLocalFullStackColdStartWithoutHubInit(t *testing.T) {
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "launch.token")

	opts, err := parseServeOptions([]string{
		"--desktop-local",
		"--addr", "127.0.0.1:18445",
		"--public-url", "http://127.0.0.1:18445",
		"--desktop-data-dir", dir,
		"--desktop-token-file", tokenFile,
	})
	if err != nil {
		t.Fatalf("parseServeOptions: %v", err)
	}
	st, err := store.Open(opts.DBPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	// Note: NO hub init! owner_auth table is completely empty.
	handler, desktopID, err := buildServeHandler(opts, st, func(string) string { return "" })
	if err != nil {
		t.Fatalf("buildServeHandler: %v", err)
	}
	if desktopID == nil {
		t.Fatalf("expected non-nil desktop identity")
	}

	rawToken, err := os.ReadFile(tokenFile)
	if err != nil {
		t.Fatalf("read tokenFile: %v", err)
	}
	token := strings.TrimSpace(string(rawToken))

	// Non-loopback peer IP is rejected fail-closed even with valid token.
	nonLoopReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18445/api/desktop/bootstrap?token="+token, nil)
	nonLoopReq.RemoteAddr = "192.168.1.99:50123"
	nonLoopRec := httptest.NewRecorder()
	handler.ServeHTTP(nonLoopRec, nonLoopReq)
	if nonLoopRec.Code != http.StatusForbidden {
		t.Fatalf("non-loopback peer expected 403, got %d", nonLoopRec.Code)
	}

	// Loopback bootstrap exchanges token for desktop session cookie.
	bootReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18445/api/desktop/bootstrap?token="+token, nil)
	bootReq.RemoteAddr = "127.0.0.1:50124"
	bootRec := httptest.NewRecorder()
	handler.ServeHTTP(bootRec, bootReq)
	if bootRec.Code != http.StatusFound || bootRec.Header().Get("Location") != "/" {
		t.Fatalf("bootstrap expected 302 -> /, got %d loc=%q", bootRec.Code, bootRec.Header().Get("Location"))
	}
	cookies := bootRec.Result().Cookies()

	// Dashboard APIs (/api/auth/me, /api/machines, /api/desktop/sign) all pass RequireAuth seamlessly.
	machinesReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18445/api/machines", nil)
	machinesReq.RemoteAddr = "127.0.0.1:50125"
	for _, c := range cookies {
		machinesReq.AddCookie(c)
	}
	machinesRec := httptest.NewRecorder()
	handler.ServeHTTP(machinesRec, machinesReq)
	if machinesRec.Code != http.StatusOK {
		t.Fatalf("GET /api/machines expected 200, got %d (%s)", machinesRec.Code, machinesRec.Body.String())
	}

	signReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18445/api/desktop/sign", strings.NewReader(`{"machine_id":"m_1","action":"set_machine_mode","payload":{"mode":"control"}}`))
	signReq.RemoteAddr = "127.0.0.1:50126"
	signReq.Header.Set("Origin", "http://127.0.0.1:18445")
	signReq.Header.Set("Sec-Fetch-Site", "same-origin")
	for _, c := range cookies {
		signReq.AddCookie(c)
	}
	signRec := httptest.NewRecorder()
	handler.ServeHTTP(signRec, signReq)
	if signRec.Code != http.StatusOK {
		t.Fatalf("POST /api/desktop/sign expected 200, got %d (%s)", signRec.Code, signRec.Body.String())
	}
	var signResp struct {
		Envelope protocol.SignedWriteEnvelope `json:"envelope"`
	}
	if err := json.Unmarshal(signRec.Body.Bytes(), &signResp); err != nil {
		t.Fatalf("decode sign response: %v", err)
	}
	canonical, err := protocol.CanonicalWriteBytes(signResp.Envelope)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes: %v", err)
	}
	if !crypto.VerifyBytes(desktopID.PublicKey, canonical, signResp.Envelope.OwnerSig) {
		t.Fatalf("desktop sign envelope signature failed Ed25519 verification")
	}
}
