package desktop

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestLoadOrCreateIdentityPersistenceAndGuards(t *testing.T) {
	dir := t.TempDir()

	id1, err := LoadOrCreateIdentity(dir)
	if err != nil {
		t.Fatalf("first LoadOrCreateIdentity: %v", err)
	}
	if !strings.HasPrefix(id1.ControllerID, "ctrl_") {
		t.Fatalf("expected ctrl_ prefix, got %q", id1.ControllerID)
	}
	if id1.ControllerName == "" {
		t.Fatalf("expected non-empty default controller name")
	}
	if id1.PublicKeyB64 == "" || len(id1.PublicKey) == 0 || len(id1.PrivateKey) == 0 {
		t.Fatalf("expected generated Ed25519 keypair")
	}
	if !strings.HasPrefix(id1.Fingerprint(), "ed25519:") {
		t.Fatalf("unexpected fingerprint %q", id1.Fingerprint())
	}

	keyPath := filepath.Join(dir, ControllerKeyFileName)
	if runtime.GOOS != "windows" {
		info, err := os.Stat(keyPath)
		if err != nil {
			t.Fatalf("stat controller.key: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("controller.key perm = %o, want 0600", perm)
		}
	}

	// Reload returns exact same persistent identity.
	id2, err := LoadOrCreateIdentity(dir)
	if err != nil {
		t.Fatalf("second LoadOrCreateIdentity: %v", err)
	}
	if id2.ControllerID != id1.ControllerID || id2.PublicKeyB64 != id1.PublicKeyB64 || !bytes.Equal(id2.PrivateKey, id1.PrivateKey) {
		t.Fatalf("reloaded identity mismatch: %+v vs %+v", id2, id1)
	}

	// Reject symlinked controller.key.
	if runtime.GOOS != "windows" {
		symDir := t.TempDir()
		if err := os.Symlink(keyPath, filepath.Join(symDir, ControllerKeyFileName)); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if _, err := LoadOrCreateIdentity(symDir); err == nil {
			t.Fatalf("expected symlink controller.key to be rejected")
		}
	}

	// Reject tampered public_key mismatch fail-closed.
	corruptDir := t.TempDir()
	_, err = LoadOrCreateIdentity(corruptDir)
	if err != nil {
		t.Fatalf("seed corruptDir: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(corruptDir, ControllerKeyFileName))
	if err != nil {
		t.Fatalf("read key: %v", err)
	}
	var parsed persistedControllerKey
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal key: %v", err)
	}
	otherPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("generate other key: %v", err)
	}
	parsed.PublicKey = crypto.EncodePublicKey(otherPub)
	tampered, _ := json.Marshal(parsed)
	if err := os.WriteFile(filepath.Join(corruptDir, ControllerKeyFileName), tampered, 0o600); err != nil {
		t.Fatalf("write tampered key: %v", err)
	}
	if _, err := LoadOrCreateIdentity(corruptDir); err == nil {
		t.Fatalf("expected mismatched public_key to fail closed")
	}

	// Reject empty public_key fail-closed.
	parsed.PublicKey = ""
	missingPub, _ := json.Marshal(parsed)
	if err := os.WriteFile(filepath.Join(corruptDir, ControllerKeyFileName), missingPub, 0o600); err != nil {
		t.Fatalf("write empty pubkey: %v", err)
	}
	if _, err := LoadOrCreateIdentity(corruptDir); err == nil {
		t.Fatalf("expected empty public_key to fail closed")
	}

	// Rune-safe truncation preserves valid UTF-8 on long multi-byte hostnames.
	longUTF8 := strings.Repeat("龙", 60) // 180 bytes (> maxControllerNameLen=128)
	trunc := normalizeControllerName(longUTF8)
	if len(trunc) > maxControllerNameLen || !utf8.ValidString(trunc) || trunc == "" {
		t.Fatalf("invalid UTF-8 truncation: len=%d valid=%v val=%q", len(trunc), utf8.ValidString(trunc), trunc)
	}

	// Concurrent cold start in an empty directory converges on a single persistent identity.
	raceDir := t.TempDir()
	const goroutines = 8
	ids := make([]*Identity, goroutines)
	errs := make([]error, goroutines)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			ids[idx], errs[idx] = LoadOrCreateIdentity(raceDir)
		}(i)
	}
	close(start)
	wg.Wait()
	for i := 0; i < goroutines; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent LoadOrCreateIdentity[%d] failed: %v", i, errs[i])
		}
		if ids[i].ControllerID != ids[0].ControllerID || ids[i].PublicKeyB64 != ids[0].PublicKeyB64 {
			t.Fatalf("concurrent LoadOrCreateIdentity diverged: [%d]=%s vs [0]=%s", i, ids[i].ControllerID, ids[0].ControllerID)
		}
	}
}

type desktopTestHarness struct {
	mux       *http.ServeMux
	identity  *Identity
	token     string
	tokenFile string
	publicURL string
	now       time.Time
	nowMu     sync.Mutex
}

func newDesktopTestHarness(t *testing.T) *desktopTestHarness {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "hub.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	id, err := LoadOrCreateIdentity(dir)
	if err != nil {
		t.Fatalf("LoadOrCreateIdentity: %v", err)
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}

	h := &desktopTestHarness{
		identity:  id,
		tokenFile: filepath.Join(dir, "launch.token"),
		publicURL: "http://127.0.0.1:18443",
		now:       time.Now().Truncate(time.Second),
	}
	nowFn := func() time.Time {
		h.nowMu.Lock()
		defer h.nowMu.Unlock()
		return h.now
	}

	authSvc := auth.NewService(st, false, nil)
	if err := authSvc.EnableDesktopLocal(auth.DesktopLocalConfig{
		ControllerID:     id.ControllerID,
		ControllerName:   id.ControllerName,
		ControllerPubKey: id.PublicKeyB64,
		SessionSecret:    secret,
	}); err != nil {
		t.Fatalf("EnableDesktopLocal: %v", err)
	}

	bm, err := NewBootstrapManager(h.tokenFile, DefaultBootstrapTTL, nowFn)
	if err != nil {
		t.Fatalf("NewBootstrapManager: %v", err)
	}
	rawTok, err := os.ReadFile(h.tokenFile)
	if err != nil {
		t.Fatalf("read tokenFile: %v", err)
	}
	h.token = strings.TrimSpace(string(rawTok))
	if len(h.token) < 32 {
		t.Fatalf("expected high-entropy bootstrap token, got len=%d", len(h.token))
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(h.tokenFile)
		if err != nil {
			t.Fatalf("stat tokenFile: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("token file perm = %o, want 0600", perm)
		}
	}

	handler, err := NewHandler(id, bm, authSvc, h.publicURL)
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}
	handler.now = nowFn

	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)
	handler.RegisterRoutes(mux)
	h.mux = mux
	return h
}

func TestDesktopBootstrapGetSingleUseAndCookieRefresh(t *testing.T) {
	h := newDesktopTestHarness(t)

	// 1. Wrong token rejected with 401.
	badReq := httptest.NewRequest(http.MethodGet, h.publicURL+"/api/desktop/bootstrap?token=wrong-token", nil)
	badRec := httptest.NewRecorder()
	h.mux.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token expected 401, got %d", badRec.Code)
	}

	// 1b. Cross-site / same-site non-document probes & duplicate Fetch Metadata headers
	// MUST be rejected with 403 without consuming the one-time token.
	for _, tc := range []struct {
		name string
		site []string
		mode []string
		dest []string
	}{
		{name: "cross-site-no-mode-dest", site: []string{"cross-site"}},
		{name: "same-site-no-mode-dest", site: []string{"same-site"}},
		{name: "cross-site-iframe", site: []string{"cross-site"}, mode: []string{"navigate"}, dest: []string{"iframe"}},
		{name: "cross-site-image-no-cors", site: []string{"cross-site"}, mode: []string{"no-cors"}, dest: []string{"image"}},
		{name: "cross-site-cors-empty", site: []string{"cross-site"}, mode: []string{"cors"}, dest: []string{"empty"}},
		{name: "cross-site-script", site: []string{"cross-site"}, mode: []string{"no-cors"}, dest: []string{"script"}},
		{name: "same-site-iframe", site: []string{"same-site"}, mode: []string{"navigate"}, dest: []string{"iframe"}},
		{name: "unknown-site", site: []string{"untrusted"}, mode: []string{"navigate"}, dest: []string{"document"}},
		{name: "duplicate-site", site: []string{"none", "same-origin"}},
		{name: "duplicate-mode", site: []string{"cross-site"}, mode: []string{"navigate", "cors"}, dest: []string{"document"}},
		{name: "duplicate-dest", site: []string{"cross-site"}, mode: []string{"navigate"}, dest: []string{"document", "iframe"}},
	} {
		req := httptest.NewRequest(http.MethodGet, h.publicURL+"/api/desktop/bootstrap?token="+h.token, nil)
		for _, v := range tc.site {
			req.Header.Add("Sec-Fetch-Site", v)
		}
		for _, v := range tc.mode {
			req.Header.Add("Sec-Fetch-Mode", v)
		}
		for _, v := range tc.dest {
			req.Header.Add("Sec-Fetch-Dest", v)
		}
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("GET bootstrap Fetch Metadata case %s expected 403, got %d (%s)", tc.name, rec.Code, rec.Body.String())
		}
	}

	// 1c. NewHandler rejects empty publicURL fail-closed.
	if _, err := NewHandler(h.identity, &BootstrapManager{}, auth.NewService(nil, false, nil), "   "); err == nil {
		t.Fatalf("expected NewHandler to reject empty publicURL")
	}

	// 1d. Tauri WKWebView / WebView2 top-level document navigation sends
	// Sec-Fetch-Site: cross-site + Sec-Fetch-Mode: navigate + Sec-Fetch-Dest: document
	// and MUST still reject a wrong token with 401 before succeeding with a valid token.
	{
		hCross := newDesktopTestHarness(t)
		badCross := httptest.NewRequest(http.MethodGet, hCross.publicURL+"/api/desktop/bootstrap?token=wrong", nil)
		badCross.Header.Set("Sec-Fetch-Site", "cross-site")
		badCross.Header.Set("Sec-Fetch-Mode", "navigate")
		badCross.Header.Set("Sec-Fetch-Dest", "document")
		badCrossRec := httptest.NewRecorder()
		hCross.mux.ServeHTTP(badCrossRec, badCross)
		if badCrossRec.Code != http.StatusUnauthorized {
			t.Fatalf("cross-site top-level navigate with wrong token expected 401, got %d", badCrossRec.Code)
		}

		okCross := httptest.NewRequest(http.MethodGet, hCross.publicURL+"/api/desktop/bootstrap?token="+hCross.token, nil)
		okCross.Header.Set("Sec-Fetch-Site", "cross-site")
		okCross.Header.Set("Sec-Fetch-Mode", "navigate")
		okCross.Header.Set("Sec-Fetch-Dest", "document")
		okCrossRec := httptest.NewRecorder()
		hCross.mux.ServeHTTP(okCrossRec, okCross)
		if okCrossRec.Code != http.StatusFound || okCrossRec.Header().Get("Location") != "/" {
			t.Fatalf("WKWebView cross-site top-level navigate expected 302 -> /, got %d loc=%q body=%s",
				okCrossRec.Code, okCrossRec.Header().Get("Location"), okCrossRec.Body.String())
		}
		var crossCookie *http.Cookie
		for _, c := range okCrossRec.Result().Cookies() {
			if c.Name == auth.DesktopSessionCookieName {
				crossCookie = c
			}
		}
		if crossCookie == nil || !crossCookie.HttpOnly || crossCookie.SameSite != http.SameSiteLaxMode {
			t.Fatalf("expected HttpOnly SameSite=Lax cookie on cross-site navigate, got %+v", crossCookie)
		}

		// Same-site top-level document navigation with valid token also succeeds.
		hSame := newDesktopTestHarness(t)
		okSame := httptest.NewRequest(http.MethodGet, hSame.publicURL+"/api/desktop/bootstrap?token="+hSame.token, nil)
		okSame.Header.Set("Sec-Fetch-Site", "same-site")
		okSame.Header.Set("Sec-Fetch-Mode", "navigate")
		okSame.Header.Set("Sec-Fetch-Dest", "document")
		okSameRec := httptest.NewRecorder()
		hSame.mux.ServeHTTP(okSameRec, okSame)
		if okSameRec.Code != http.StatusFound || okSameRec.Header().Get("Location") != "/" {
			t.Fatalf("same-site top-level navigate expected 302 -> /, got %d loc=%q", okSameRec.Code, okSameRec.Header().Get("Location"))
		}
	}

	// 2. Valid token with Sec-Fetch-Site: none sets HttpOnly SameSite=Lax Path=/ cookie and redirects 302 -> /.
	okReq := httptest.NewRequest(http.MethodGet, h.publicURL+"/api/desktop/bootstrap?token="+h.token, nil)
	okReq.Header.Set("Sec-Fetch-Site", "none")
	okRec := httptest.NewRecorder()
	h.mux.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusFound || okRec.Header().Get("Location") != "/" {
		t.Fatalf("valid GET bootstrap expected 302 -> /, got %d loc=%q", okRec.Code, okRec.Header().Get("Location"))
	}
	if okRec.Header().Get("Cache-Control") != "no-store" || okRec.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("expected no-store & no-referrer headers, got %v", okRec.Header())
	}
	cookies := okRec.Result().Cookies()
	var sessionCookie *http.Cookie
	for _, c := range cookies {
		if c.Name == auth.DesktopSessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatalf("expected %s cookie, got %v", auth.DesktopSessionCookieName, cookies)
	}
	if !sessionCookie.HttpOnly || sessionCookie.SameSite != http.SameSiteLaxMode || sessionCookie.Path != "/" || sessionCookie.Secure {
		t.Fatalf("unexpected cookie attributes: %+v", sessionCookie)
	}

	// 3. Replaying the same token without cookie fails with 401.
	replayReq := httptest.NewRequest(http.MethodGet, h.publicURL+"/api/desktop/bootstrap?token="+h.token, nil)
	replayRec := httptest.NewRecorder()
	h.mux.ServeHTTP(replayRec, replayReq)
	if replayRec.Code != http.StatusUnauthorized {
		t.Fatalf("replayed token expected 401, got %d", replayRec.Code)
	}

	// 4. Refreshing /api/desktop/bootstrap WITH valid session cookie redirects cleanly to / (never drops session).
	refreshReq := httptest.NewRequest(http.MethodGet, h.publicURL+"/api/desktop/bootstrap?token="+h.token, nil)
	refreshReq.AddCookie(sessionCookie)
	refreshRec := httptest.NewRecorder()
	h.mux.ServeHTTP(refreshRec, refreshReq)
	if refreshRec.Code != http.StatusFound || refreshRec.Header().Get("Location") != "/" {
		t.Fatalf("authenticated refresh expected 302 -> /, got %d loc=%q", refreshRec.Code, refreshRec.Header().Get("Location"))
	}

	// 5. GET /api/auth/me works without hub init and returns desktop_local metadata.
	meReq := httptest.NewRequest(http.MethodGet, h.publicURL+"/api/auth/me", nil)
	meReq.AddCookie(sessionCookie)
	meRec := httptest.NewRecorder()
	h.mux.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /api/auth/me expected 200, got %d (%s)", meRec.Code, meRec.Body.String())
	}
	var meBody map[string]any
	if err := json.Unmarshal(meRec.Body.Bytes(), &meBody); err != nil {
		t.Fatalf("decode /api/auth/me: %v", err)
	}
	if meBody["auth_mode"] != auth.AuthModeDesktopLocal ||
		meBody["controller_id"] != h.identity.ControllerID ||
		meBody["controller_pubkey"] != h.identity.PublicKeyB64 ||
		meBody["controller_name"] != h.identity.ControllerName ||
		meBody["has_local_agent"] != true {
		t.Fatalf("unexpected /api/auth/me response: %+v", meBody)
	}
}

func TestDesktopBootstrapPostExpiryAndConcurrentRace(t *testing.T) {
	// 1. Expired token returns 401.
	hExpired := newDesktopTestHarness(t)
	hExpired.nowMu.Lock()
	hExpired.now = hExpired.now.Add(DefaultBootstrapTTL + time.Second)
	hExpired.nowMu.Unlock()

	expBody, _ := json.Marshal(map[string]string{"token": hExpired.token})
	expReq := httptest.NewRequest(http.MethodPost, hExpired.publicURL+"/api/desktop/bootstrap", bytes.NewReader(expBody))
	expRec := httptest.NewRecorder()
	hExpired.mux.ServeHTTP(expRec, expReq)
	if expRec.Code != http.StatusUnauthorized {
		t.Fatalf("expired token expected 401, got %d", expRec.Code)
	}

	// 2. Concurrent race: 16 callers race on same token -> strictly 1 succeeds, 15 fail 401.
	hRace := newDesktopTestHarness(t)
	const workers = 16
	var okCount atomic.Int32
	var unauthCount atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			body, _ := json.Marshal(map[string]string{"token": hRace.token})
			req := httptest.NewRequest(http.MethodPost, hRace.publicURL+"/api/desktop/bootstrap", bytes.NewReader(body))
			rec := httptest.NewRecorder()
			hRace.mux.ServeHTTP(rec, req)
			switch rec.Code {
			case http.StatusOK:
				okCount.Add(1)
			case http.StatusUnauthorized:
				unauthCount.Add(1)
			default:
				t.Errorf("unexpected status %d", rec.Code)
			}
		}()
	}
	close(start)
	wg.Wait()
	if okCount.Load() != 1 || unauthCount.Load() != workers-1 {
		t.Fatalf("concurrent bootstrap race: ok=%d unauth=%d, want 1 and %d", okCount.Load(), unauthCount.Load(), workers-1)
	}
}

func TestDesktopSignEnvelopeVerificationAndCSRFGuards(t *testing.T) {
	h := newDesktopTestHarness(t)

	// 1. Unauthenticated -> 401.
	unauthReq := httptest.NewRequest(http.MethodPost, h.publicURL+"/api/desktop/sign", strings.NewReader(`{"machine_id":"m_1","action":"send_prompt","payload":{"text":"hi"}}`))
	unauthReq.Header.Set("Origin", h.publicURL)
	unauthReq.Header.Set("Sec-Fetch-Site", "same-origin")
	unauthRec := httptest.NewRecorder()
	h.mux.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated sign expected 401, got %d", unauthRec.Code)
	}

	// Bootstrap valid session cookie via POST.
	bootBody, _ := json.Marshal(map[string]string{"token": h.token})
	bootReq := httptest.NewRequest(http.MethodPost, h.publicURL+"/api/desktop/bootstrap", bytes.NewReader(bootBody))
	bootRec := httptest.NewRecorder()
	h.mux.ServeHTTP(bootRec, bootReq)
	if bootRec.Code != http.StatusOK {
		t.Fatalf("bootstrap expected 200, got %d", bootRec.Code)
	}
	var sessionCookie *http.Cookie
	for _, c := range bootRec.Result().Cookies() {
		if c.Name == auth.DesktopSessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatalf("missing session cookie")
	}

	// 2. Cross-origin CSRF -> 403.
	csrfCases := []struct {
		name     string
		origin   string
		secFetch string
	}{
		{name: "missing both headers", origin: "", secFetch: ""},
		{name: "evil origin", origin: "https://evil.example", secFetch: "same-origin"},
		{name: "cross-site fetch metadata", origin: h.publicURL, secFetch: "cross-site"},
	}
	for _, tc := range csrfCases {
		t.Run("csrf/"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, h.publicURL+"/api/desktop/sign", strings.NewReader(`{"machine_id":"m_1","action":"send_prompt","payload":{"text":"hi"}}`))
			req.AddCookie(sessionCookie)
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.secFetch != "" {
				req.Header.Set("Sec-Fetch-Site", tc.secFetch)
			}
			rec := httptest.NewRecorder()
			h.mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("csrf %s expected 403, got %d (%s)", tc.name, rec.Code, rec.Body.String())
			}
		})
	}

	// 3. Valid same-origin authenticated sign produces cryptographically verifiable Ed25519 SignedWriteEnvelope.
	reqBody := `{"machine_id":"m_local_1","action":"send_prompt","payload":{"b":2,"a":"hello"}}`
	signReq := httptest.NewRequest(http.MethodPost, h.publicURL+"/api/desktop/sign", strings.NewReader(reqBody))
	signReq.AddCookie(sessionCookie)
	signReq.Header.Set("Origin", h.publicURL)
	signReq.Header.Set("Sec-Fetch-Site", "same-origin")
	signRec := httptest.NewRecorder()
	h.mux.ServeHTTP(signRec, signReq)
	if signRec.Code != http.StatusOK {
		t.Fatalf("valid sign expected 200, got %d (%s)", signRec.Code, signRec.Body.String())
	}

	var resp struct {
		Envelope protocol.SignedWriteEnvelope `json:"envelope"`
	}
	if err := json.Unmarshal(signRec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode sign response: %v", err)
	}
	env := resp.Envelope
	if env.MachineID != "m_local_1" || env.Action != "send_prompt" || env.ReqID == "" || env.Nonce == "" || env.OwnerSig == "" {
		t.Fatalf("incomplete signed envelope: %+v", env)
	}

	canonical, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes: %v", err)
	}
	if !crypto.VerifyBytes(h.identity.PublicKey, canonical, env.OwnerSig) {
		t.Fatalf("Ed25519 signature verification failed for signed envelope")
	}

	// Tampering with action invalidates signature.
	tampered := env
	tampered.Action = "file_delete"
	tamperedCanonical, err := protocol.CanonicalWriteBytes(tampered)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes(tampered): %v", err)
	}
	if crypto.VerifyBytes(h.identity.PublicKey, tamperedCanonical, env.OwnerSig) {
		t.Fatalf("tampered envelope unexpectedly verified")
	}
}
