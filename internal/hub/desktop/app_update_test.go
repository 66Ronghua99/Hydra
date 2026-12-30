package desktop

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
)

func setupDesktopUpdateTestMux(t *testing.T, controlFile string) (*http.ServeMux, *stubDesktopAuth, string) {
	t.Helper()
	dir := t.TempDir()
	id, err := LoadOrCreateIdentity(dir)
	if err != nil {
		t.Fatalf("LoadOrCreateIdentity: %v", err)
	}
	bm, err := NewBootstrapManager(filepath.Join(dir, "launch.token"), DefaultBootstrapTTL, nil)
	if err != nil {
		t.Fatalf("NewBootstrapManager: %v", err)
	}
	auth := &stubDesktopAuth{authed: true}
	const pubURL = "http://127.0.0.1:18443"
	h, err := NewHandler(id, bm, auth, pubURL)
	if err != nil {
		t.Fatalf("NewHandler: %v", err)
	}
	if controlFile != "" {
		h.SetDesktopControlClient(NewControlClient(controlFile))
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	return mux, auth, pubURL
}

func TestDesktopAppUpdateUnconfiguredGracefulDegradation(t *testing.T) {
	mux, auth, pubURL := setupDesktopUpdateTestMux(t, "")

	// Unauthenticated GET -> 401
	auth.authed = false
	unauthReq := httptest.NewRequest(http.MethodGet, pubURL+"/api/desktop/app-update", nil)
	unauthRec := httptest.NewRecorder()
	mux.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without session, got %d", unauthRec.Code)
	}
	auth.authed = true

	// Authenticated GET without control bridge -> 200 { available: false }
	getReq := httptest.NewRequest(http.MethodGet, pubURL+"/api/desktop/app-update?channel=release", nil)
	getReq.Header.Set("Cookie", "hydra_session=ok")
	getRec := httptest.NewRecorder()
	mux.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("expected 200 graceful unavailable, got %d (%s)", getRec.Code, getRec.Body.String())
	}
	var statusBody map[string]any
	if err := json.Unmarshal(getRec.Body.Bytes(), &statusBody); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if avail, _ := statusBody["available"].(bool); avail {
		t.Fatalf("expected available=false, got %v", statusBody)
	}

	// Authenticated POST apply without control bridge -> 503
	postReq := httptest.NewRequest(http.MethodPost, pubURL+"/api/desktop/app-update/apply", strings.NewReader(`{"channel":"release"}`))
	postReq.Header.Set("Cookie", "hydra_session=ok")
	postReq.Header.Set("Origin", pubURL)
	postReq.Header.Set("Sec-Fetch-Site", "same-origin")
	postRec := httptest.NewRecorder()
	mux.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when unconfigured, got %d (%s)", postRec.Code, postRec.Body.String())
	}
}

func TestDesktopAppUpdateProxyAuthCSRFChannelAndSecurityGuards(t *testing.T) {
	const testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	var gotStatusChannel string
	var gotApplyChannel string
	var conflictMode bool

	mockCtrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" {
			http.Error(w, `{"code":"ERR_FORBIDDEN","error":"browser headers must not be forwarded"}`, http.StatusForbidden)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+testToken {
			http.Error(w, `{"code":"ERR_UNAUTHORIZED","error":"bad token"}`, http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/desktop-update/status":
			gotStatusChannel = r.URL.Query().Get("channel")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"available":true,"platform":"darwin","arch":"arm64","channel":"` + gotStatusChannel + `","current_version":"0.1.0","current_commit":"1111222","latest_version":"v0.2.0","release_tag":"v0.2.0","update_available":true,"strategy":"macos_self_replace","can_auto_restart":true,"session_survival_mode":"broker_detached","asset_name":"hydra-darwin-arm64.app.tar.gz","expected_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","release_url":"https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0","app_bundle_writable":true}`))
		case r.Method == http.MethodPost && r.URL.Path == "/desktop-update/apply":
			if conflictMode {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"code":"ERR_UPDATE_IN_PROGRESS","error":"update already running"}`))
				return
			}
			var body struct {
				Channel string `json:"channel"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			gotApplyChannel = body.Channel
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"strategy":"macos_self_replace","release_tag":"v0.2.0","asset_name":"hydra-darwin-arm64.app.tar.gz","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","target_path":"/Applications/Hydra.app","restarted":true,"message":"Updated Hydra."}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockCtrl.Close()

	ctrlAddr := strings.TrimPrefix(mockCtrl.URL, "http://")
	ctrlFile := filepath.Join(t.TempDir(), "desktop-control.json")
	ctrlJSON, _ := json.Marshal(map[string]string{"addr": ctrlAddr, "token": testToken})
	if err := os.WriteFile(ctrlFile, ctrlJSON, 0o600); err != nil {
		t.Fatalf("write control file: %v", err)
	}

	mux, _, pubURL := setupDesktopUpdateTestMux(t, ctrlFile)

	// 1. Invalid channel rejected with 400
	badChReq := httptest.NewRequest(http.MethodGet, pubURL+"/api/desktop/app-update?channel=nightly", nil)
	badChReq.Header.Set("Cookie", "hydra_session=ok")
	badChRec := httptest.NewRecorder()
	mux.ServeHTTP(badChRec, badChReq)
	if badChRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid channel, got %d", badChRec.Code)
	}

	// 2. Valid GET forwards channel and returns structured status
	okGet := httptest.NewRequest(http.MethodGet, pubURL+"/api/desktop/app-update?channel=dev", nil)
	okGet.Header.Set("Cookie", "hydra_session=ok")
	okGetRec := httptest.NewRecorder()
	mux.ServeHTTP(okGetRec, okGet)
	if okGetRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (%s)", okGetRec.Code, okGetRec.Body.String())
	}
	if gotStatusChannel != "dev" {
		t.Fatalf("expected upstream channel=dev, got %q", gotStatusChannel)
	}
	if !strings.Contains(okGetRec.Body.String(), `"session_survival_mode":"broker_detached"`) {
		t.Fatalf("expected session_survival_mode in response, got %s", okGetRec.Body.String())
	}

	// 3. Cross-origin POST apply blocked with 403
	csrfPost := httptest.NewRequest(http.MethodPost, pubURL+"/api/desktop/app-update/apply", bytes.NewReader([]byte(`{"channel":"release"}`)))
	csrfPost.Header.Set("Cookie", "hydra_session=ok")
	csrfPost.Header.Set("Origin", "https://evil.example")
	csrfPost.Header.Set("Sec-Fetch-Site", "cross-site")
	csrfRec := httptest.NewRecorder()
	mux.ServeHTTP(csrfRec, csrfPost)
	if csrfRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-origin apply, got %d", csrfRec.Code)
	}

	// 4. Valid same-origin POST apply forwards cleanly
	okPost := httptest.NewRequest(http.MethodPost, pubURL+"/api/desktop/app-update/apply", bytes.NewReader([]byte(`{"channel":"dev"}`)))
	okPost.Header.Set("Cookie", "hydra_session=ok")
	okPost.Header.Set("Origin", pubURL)
	okPost.Header.Set("Sec-Fetch-Site", "same-origin")
	okPostRec := httptest.NewRecorder()
	mux.ServeHTTP(okPostRec, okPost)
	if okPostRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid apply, got %d (%s)", okPostRec.Code, okPostRec.Body.String())
	}
	if gotApplyChannel != "dev" {
		t.Fatalf("expected upstream apply channel=dev, got %q", gotApplyChannel)
	}

	// 5. Upstream 409 conflict propagated cleanly
	conflictMode = true
	confPost := httptest.NewRequest(http.MethodPost, pubURL+"/api/desktop/app-update/apply", bytes.NewReader([]byte(`{"channel":"release"}`)))
	confPost.Header.Set("Cookie", "hydra_session=ok")
	confPost.Header.Set("Origin", pubURL)
	confPost.Header.Set("Sec-Fetch-Site", "same-origin")
	confRec := httptest.NewRecorder()
	mux.ServeHTTP(confRec, confPost)
	if confRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 conflict propagation, got %d (%s)", confRec.Code, confRec.Body.String())
	}

	// 6. Non-loopback addr in control file rejected fail-closed
	badAddrJSON, _ := json.Marshal(map[string]string{"addr": "8.8.8.8:1234", "token": testToken})
	if err := os.WriteFile(ctrlFile, badAddrJSON, 0o600); err != nil {
		t.Fatalf("write bad addr control file: %v", err)
	}
	if _, _, err := peerclient.ReadLoopbackBearerTokenFile(ctrlFile); err == nil || !strings.Contains(err.Error(), "non-loopback") {
		t.Fatalf("expected non-loopback rejection, got %v", err)
	}

	// 7. Insecure Unix permissions (0644) rejected fail-closed
	if runtime.GOOS != "windows" {
		if err := os.WriteFile(ctrlFile, ctrlJSON, 0o644); err != nil {
			t.Fatalf("write 0644 control file: %v", err)
		}
		if err := os.Chmod(ctrlFile, 0o644); err != nil {
			t.Fatalf("chmod 0644: %v", err)
		}
		if _, _, err := peerclient.ReadLoopbackBearerTokenFile(ctrlFile); err == nil || !strings.Contains(err.Error(), "insecure permissions") {
			t.Fatalf("expected 0644 rejection, got %v", err)
		}
	}
}
