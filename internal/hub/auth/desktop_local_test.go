package auth

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/golang-jwt/jwt/v5"
)

func TestDesktopLocalAuthIsolationAndMeEndpoint(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "hub.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	// No hub init: owner_auth is nil.
	svc := NewService(st, false, nil)
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}

	if err := svc.EnableDesktopLocal(DesktopLocalConfig{
		ControllerID:     "ctrl_test_123",
		ControllerName:   "dev-macbook",
		ControllerPubKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		SessionSecret:    secret,
	}); err != nil {
		t.Fatalf("EnableDesktopLocal: %v", err)
	}

	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. Unauthenticated /api/auth/me -> 401.
	req := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/auth/me expected 401, got %d", rec.Code)
	}

	// 2. Mint desktop session cookie and verify /api/auth/me works without owner_auth.
	cookieRec := httptest.NewRecorder()
	if err := svc.IssueDesktopSessionCookie(cookieRec); err != nil {
		t.Fatalf("IssueDesktopSessionCookie: %v", err)
	}
	var sessionCookie *http.Cookie
	for _, c := range cookieRec.Result().Cookies() {
		if c.Name == DesktopSessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatalf("expected %s cookie", DesktopSessionCookieName)
	}

	meReq := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	meReq.AddCookie(sessionCookie)
	meRec := httptest.NewRecorder()
	mux.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("authenticated /api/auth/me expected 200, got %d (%s)", meRec.Code, meRec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(meRec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal /api/auth/me: %v", err)
	}
	if body["auth_mode"] != AuthModeDesktopLocal ||
		body["controller_id"] != "ctrl_test_123" ||
		body["controller_name"] != "dev-macbook" ||
		body["controller_pubkey"] != "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" ||
		body["has_local_agent"] != true {
		t.Fatalf("unexpected /api/auth/me body: %+v", body)
	}

	// 3. Forged JWT (wrong secret or wrong subject) is rejected.
	forgedTok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":  "owner",
		"mode": AuthModeDesktopLocal,
		"dev":  DesktopDeviceID,
		"ctrl": "ctrl_test_123",
		"exp":  time.Now().Add(time.Hour).Unix(),
	}).SignedString(secret)
	forgedReq := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	forgedReq.AddCookie(&http.Cookie{Name: DesktopSessionCookieName, Value: forgedTok})
	if _, ok := svc.ValidateRequest(forgedReq); ok {
		t.Fatalf("ValidateRequest unexpectedly accepted wrong subject token")
	}

	// 4. Remote Web login/logout/devices endpoints are disabled (403) in desktop_local mode.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/auth/login", `{"password":"x","totp_code":"000000"}`},
		{http.MethodPost, "/api/auth/logout", ""},
		{http.MethodGet, "/api/auth/devices", ""},
		{http.MethodPost, "/api/auth/devices/revoke-all", ""},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.AddCookie(sessionCookie)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("%s %s in desktop_local mode expected 403, got %d (%s)", tc.method, tc.path, w.Code, w.Body.String())
		}
	}

	// 5. Refresh with valid desktop cookie succeeds; without cookie returns 401.
	refOK := httptest.NewRequest(http.MethodPost, "/api/auth/refresh", nil)
	refOK.AddCookie(sessionCookie)
	refOKRec := httptest.NewRecorder()
	mux.ServeHTTP(refOKRec, refOK)
	if refOKRec.Code != http.StatusOK {
		t.Fatalf("authenticated desktop refresh expected 200, got %d", refOKRec.Code)
	}

	refBad := httptest.NewRequest(http.MethodPost, "/api/auth/refresh", nil)
	refBadRec := httptest.NewRecorder()
	mux.ServeHTTP(refBadRec, refBad)
	if refBadRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated desktop refresh expected 401, got %d", refBadRec.Code)
	}

	// 6. Controller-only mobile-local mode reports has_local_agent=false.
	if err := svc.EnableDesktopLocal(DesktopLocalConfig{
		ControllerID:     "ctrl_mobile_1",
		ControllerName:   "Pixel",
		ControllerPubKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		SessionSecret:    secret,
		NoLocalAgent:     true,
	}); err != nil {
		t.Fatalf("EnableDesktopLocal (NoLocalAgent): %v", err)
	}
	mobileCookieRec := httptest.NewRecorder()
	if err := svc.IssueDesktopSessionCookie(mobileCookieRec); err != nil {
		t.Fatalf("IssueDesktopSessionCookie (mobile): %v", err)
	}
	mobileMeReq := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	for _, c := range mobileCookieRec.Result().Cookies() {
		mobileMeReq.AddCookie(c)
	}
	mobileMeRec := httptest.NewRecorder()
	mux.ServeHTTP(mobileMeRec, mobileMeReq)
	if mobileMeRec.Code != http.StatusOK {
		t.Fatalf("mobile /api/auth/me expected 200, got %d", mobileMeRec.Code)
	}
	var mobileBody map[string]any
	if err := json.Unmarshal(mobileMeRec.Body.Bytes(), &mobileBody); err != nil {
		t.Fatalf("unmarshal mobile /api/auth/me: %v", err)
	}
	if mobileBody["has_local_agent"] != false {
		t.Fatalf("expected has_local_agent=false for NoLocalAgent mode, got %+v", mobileBody)
	}
}
