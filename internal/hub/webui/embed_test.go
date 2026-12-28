package webui

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSPAFallbackAndAPIIsolation(t *testing.T) {
	h := Handler()

	// Unknown /api and /ws routes (including dot-segments and double slashes) must return 404, never index.html.
	for _, p := range []string{"/api", "/api/does-not-exist", "/ws", "/ws/unknown", "/x/../api/machines", "//api/machines", "/x/../ws/client"} {
		req := httptest.NewRequest(http.MethodGet, p, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("GET %s expected 404, got %d", p, rec.Code)
		}
	}

	// Non-GET/HEAD requests to SPA paths return 405.
	reqPost := httptest.NewRequest(http.MethodPost, "/m/m1/s/s1", nil)
	recPost := httptest.NewRecorder()
	h.ServeHTTP(recPost, reqPost)
	if recPost.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /m/m1/s/s1 expected 405, got %d", recPost.Code)
	}

	// Directory paths like /assets/ must not expose directory listings (fall back to SPA index.html).
	reqDir := httptest.NewRequest(http.MethodGet, "/assets/", nil)
	recDir := httptest.NewRecorder()
	h.ServeHTTP(recDir, reqDir)
	if recDir.Code != http.StatusOK || !strings.Contains(recDir.Body.String(), "Hydra") {
		t.Fatalf("GET /assets/ expected SPA index.html, got status=%d", recDir.Code)
	}

	// SPA deep link returns index.html with security headers.
	reqSPA := httptest.NewRequest(http.MethodGet, "/m/m1/s/s1", nil)
	recSPA := httptest.NewRecorder()
	h.ServeHTTP(recSPA, reqSPA)
	if recSPA.Code != http.StatusOK || !strings.Contains(recSPA.Body.String(), "Hydra") {
		t.Fatalf("expected 200 index.html for SPA route, got %d", recSPA.Code)
	}
	if recSPA.Header().Get("X-Frame-Options") != "DENY" || recSPA.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers: %+v", recSPA.Header())
	}
	csp := recSPA.Header().Get("Content-Security-Policy")
	if csp != ContentSecurityPolicy {
		t.Fatalf("unexpected CSP header:\n got: %q\nwant: %q", csp, ContentSecurityPolicy)
	}
	if strings.Contains(csp, "script-src 'self' 'unsafe-inline'") || strings.Contains(csp, "'unsafe-eval'") {
		t.Fatalf("CSP must not allow unsafe-inline script-src or unsafe-eval: %q", csp)
	}
	for _, required := range []string{
		"script-src 'self' 'wasm-unsafe-eval'",
		"connect-src 'self';",
		"img-src 'self' data: blob:",
		"media-src 'self' blob:",
		"frame-src 'self' blob:",
		"frame-ancestors 'none'",
		"object-src 'none'",
	} {
		if !strings.Contains(csp, required) {
			t.Fatalf("CSP missing required directive %q: %q", required, csp)
		}
	}
	if strings.Contains(csp, "ws:") || strings.Contains(csp, "wss:") {
		t.Fatalf("default CSP must not include wildcard ws:/wss:: %q", csp)
	}

	// HandlerWithOptions derives exact ws(s)://<public-host> connect-src without wildcards.
	hTS := HandlerWithOptions(Options{PublicURL: "https://hydra-mac.tail1234.ts.net:443"})
	reqTS := httptest.NewRequest(http.MethodGet, "/", nil)
	recTS := httptest.NewRecorder()
	hTS.ServeHTTP(recTS, reqTS)
	cspTS := recTS.Header().Get("Content-Security-Policy")
	if !strings.Contains(cspTS, "connect-src 'self' wss://hydra-mac.tail1234.ts.net;") {
		t.Fatalf("expected exact wss connect-src in CSP, got %q", cspTS)
	}
	hCustomPort := HandlerWithOptions(Options{PublicURL: "https://hydra-mac.tail1234.ts.net:8443"})
	recCustom := httptest.NewRecorder()
	hCustomPort.ServeHTTP(recCustom, reqTS)
	if !strings.Contains(recCustom.Header().Get("Content-Security-Policy"), "connect-src 'self' wss://hydra-mac.tail1234.ts.net:8443;") {
		t.Fatalf("expected exact wss:8443 connect-src in CSP, got %q", recCustom.Header().Get("Content-Security-Policy"))
	}
	hLocal := HandlerWithOptions(Options{PublicURL: "http://127.0.0.1:8080"})
	recLocal := httptest.NewRecorder()
	hLocal.ServeHTTP(recLocal, reqTS)
	if !strings.Contains(recLocal.Header().Get("Content-Security-Policy"), "connect-src 'self' ws://127.0.0.1:8080;") {
		t.Fatalf("expected exact ws://127.0.0.1:8080 connect-src in CSP, got %q", recLocal.Header().Get("Content-Security-Policy"))
	}
	// Externalized anti-FOUC script must be embedded and served without inline <script> in index.html.
	if strings.Contains(recSPA.Body.String(), "<script>") {
		t.Fatalf("index.html must not contain inline <script> blocks under strict CSP")
	}
	reqTheme := httptest.NewRequest(http.MethodGet, "/theme-init.js", nil)
	recTheme := httptest.NewRecorder()
	h.ServeHTTP(recTheme, reqTheme)
	if recTheme.Code != http.StatusOK || !strings.Contains(recTheme.Body.String(), "hydra.theme.v1") {
		t.Fatalf("GET /theme-init.js expected 200 theme script, got status=%d", recTheme.Code)
	}

	// PWA Service Worker must be served with Cache-Control: no-cache and enforce zero /api/ or /ws/ caching.
	reqSW := httptest.NewRequest(http.MethodGet, "/sw.js", nil)
	recSW := httptest.NewRecorder()
	h.ServeHTTP(recSW, reqSW)
	if recSW.Code != http.StatusOK {
		t.Fatalf("GET /sw.js expected 200, got %d", recSW.Code)
	}
	if cc := recSW.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("GET /sw.js Cache-Control expected no-cache, got %q", cc)
	}
	if ct := recSW.Header().Get("Content-Type"); !strings.Contains(ct, "application/javascript") {
		t.Fatalf("GET /sw.js Content-Type expected application/javascript, got %q", ct)
	}
	if !strings.Contains(recSW.Body.String(), `pathname.startsWith("/api/")`) || !strings.Contains(recSW.Body.String(), `pathname.startsWith("/ws/")`) {
		t.Fatalf("sw.js missing /api/ or /ws/ denylist")
	}

	// PWA Web App Manifest must be served with manifest content-type and no-cache.
	reqMan := httptest.NewRequest(http.MethodGet, "/manifest.webmanifest", nil)
	recMan := httptest.NewRecorder()
	h.ServeHTTP(recMan, reqMan)
	if recMan.Code != http.StatusOK {
		t.Fatalf("GET /manifest.webmanifest expected 200, got %d", recMan.Code)
	}
	if cc := recMan.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("GET /manifest.webmanifest Cache-Control expected no-cache, got %q", cc)
	}
	if ct := recMan.Header().Get("Content-Type"); !strings.Contains(ct, "application/manifest+json") {
		t.Fatalf("GET /manifest.webmanifest Content-Type expected application/manifest+json, got %q", ct)
	}
	if !strings.Contains(recMan.Body.String(), `"display": "standalone"`) {
		t.Fatalf("manifest.webmanifest missing standalone display: %s", recMan.Body.String())
	}

	// PWA PNG icons must be embedded and served with valid PNG header.
	reqIcon := httptest.NewRequest(http.MethodGet, "/icons/icon-192.png", nil)
	recIcon := httptest.NewRecorder()
	h.ServeHTTP(recIcon, reqIcon)
	if recIcon.Code != http.StatusOK || !strings.HasPrefix(recIcon.Body.String(), "\x89PNG") {
		t.Fatalf("GET /icons/icon-192.png expected valid PNG, got status=%d len=%d", recIcon.Code, recIcon.Body.Len())
	}

	// Self-hosted PDF.js module worker (.mjs) under /assets/ MUST always serve with
	// explicit JavaScript Content-Type so X-Content-Type-Options: nosniff never blocks Workers.
	entries, err := distFS.ReadDir("dist/assets")
	if err == nil {
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".mjs") {
				reqMjs := httptest.NewRequest(http.MethodGet, "/assets/"+entry.Name(), nil)
				recMjs := httptest.NewRecorder()
				h.ServeHTTP(recMjs, reqMjs)
				if recMjs.Code != http.StatusOK {
					t.Fatalf("GET /assets/%s expected 200, got %d", entry.Name(), recMjs.Code)
				}
				if ct := recMjs.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
					t.Fatalf("GET /assets/%s Content-Type expected javascript, got %q", entry.Name(), ct)
				}
				if cc := recMjs.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
					t.Fatalf("GET /assets/%s Cache-Control expected immutable, got %q", entry.Name(), cc)
				}
			}
		}
	}
}
