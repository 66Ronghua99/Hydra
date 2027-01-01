package mobilebridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/updater"
	"github.com/66Ronghua99/Hydra/internal/version"
)

const testValidAPKSHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestMobileAppUpdateServiceDevAndReleaseChannels(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/66Ronghua99/Hydra/releases/tags/dev-latest":
			_ = json.NewEncoder(w).Encode(ghReleaseDocument{
				TagName: "dev-latest",
				HTMLURL: srv.URL + "/66Ronghua99/Hydra/releases/tag/dev-latest",
				Assets: []ghReleaseAsset{
					{
						Name:               "mobile-builds.json",
						Size:               256,
						BrowserDownloadURL: srv.URL + "/66Ronghua99/Hydra/releases/download/dev-latest/mobile-builds.json",
					},
					{
						Name:               "hydra-android.apk",
						Size:               48_123_456,
						BrowserDownloadURL: srv.URL + "/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk",
					},
				},
			})
		case "/66Ronghua99/Hydra/releases/download/dev-latest/mobile-builds.json":
			_, _ = w.Write([]byte(`{
				"schema_version": 1,
				"platforms": {
					"android": {
						"version": "dev-20270101-abc9999",
						"commit": "abc9999",
						"sha256": "` + testValidAPKSHA + `",
						"asset": "hydra-android.apk",
						"signing_mode": "release_keystore",
						"built_at": "2027-01-01T02:00:00Z"
					}
				}
			}`))
		case "/repos/66Ronghua99/Hydra/releases/latest":
			_ = json.NewEncoder(w).Encode(ghReleaseDocument{
				TagName: "v0.2.0",
				HTMLURL: srv.URL + "/66Ronghua99/Hydra/releases/tag/v0.2.0",
				Assets: []ghReleaseAsset{
					{
						Name:               "mobile-builds.json",
						Size:               256,
						BrowserDownloadURL: srv.URL + "/66Ronghua99/Hydra/releases/download/v0.2.0/mobile-builds.json",
					},
					{
						Name:               "hydra-android.apk",
						Size:               44_000_000,
						BrowserDownloadURL: srv.URL + "/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
					},
				},
			})
		case "/66Ronghua99/Hydra/releases/download/v0.2.0/mobile-builds.json":
			_, _ = w.Write([]byte(`{
				"schema_version": 1,
				"platforms": {
					"android": {
						"version": "v0.2.0",
						"commit": "fedcba9",
						"sha256": "` + testValidAPKSHA + `",
						"asset": "hydra-android.apk",
						"signing_mode": "release_keystore",
						"built_at": "2027-01-01T01:00:00Z"
					}
				}
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	svc := newMobileAppUpdateService(mobileAppUpdateOptions{
		Repo:            updater.DefaultRepo,
		APIBaseURL:      srv.URL,
		DownloadBaseURL: srv.URL,
		HTTPClient:      srv.Client(),
		CurrentVersionFn: func() version.Info {
			return version.Info{
				Version:     "dev-20261231-1111111",
				Channel:     "dev",
				Commit:      "1111111",
				ShortCommit: "1111111",
				BuildTime:   "2026-12-31T12:00:00Z",
			}
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Dev channel detects newer dev build commit.
	devSt, err := svc.CheckUpdate(ctx, "dev", false)
	if err != nil {
		t.Fatalf("CheckUpdate(dev): %v", err)
	}
	if !devSt.Available || !devSt.UpdateAvailable {
		t.Fatalf("expected dev update available, got %+v", devSt)
	}
	if devSt.TargetVersion != "dev-20270101-abc9999" || devSt.TargetCommit != "abc9999" {
		t.Fatalf("unexpected dev target: %+v", devSt)
	}
	if devSt.SHA256 != testValidAPKSHA || devSt.SizeBytes != 48_123_456 || devSt.SigningMode != "release_keystore" {
		t.Fatalf("unexpected dev artifact fields: %+v", devSt)
	}

	// 2. Release channel detects newer v0.2.0 release.
	relSt, err := svc.CheckUpdate(ctx, "release", false)
	if err != nil {
		t.Fatalf("CheckUpdate(release): %v", err)
	}
	if !relSt.Available || !relSt.UpdateAvailable || relSt.TargetVersion != "v0.2.0" || relSt.SizeBytes != 44_000_000 {
		t.Fatalf("unexpected release status: %+v", relSt)
	}

	// 3. Same dev commit reports update_available=false.
	svcUpToDate := newMobileAppUpdateService(mobileAppUpdateOptions{
		Repo:            updater.DefaultRepo,
		APIBaseURL:      srv.URL,
		DownloadBaseURL: srv.URL,
		HTTPClient:      srv.Client(),
		CurrentVersionFn: func() version.Info {
			return version.Info{
				Version:     "dev-20270101-abc9999",
				Channel:     "dev",
				Commit:      "abc9999",
				ShortCommit: "abc9999",
			}
		},
	})
	sameDev, err := svcUpToDate.CheckUpdate(ctx, "dev", false)
	if err != nil {
		t.Fatalf("CheckUpdate(same dev): %v", err)
	}
	if !sameDev.Available || sameDev.UpdateAvailable {
		t.Fatalf("expected same commit to report update_available=false, got %+v", sameDev)
	}
}

func TestMobileAppUpdateServiceRateLimitFallbackAndStrictSecurityValidation(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/66Ronghua99/Hydra/releases/latest":
			w.WriteHeader(http.StatusForbidden) // simulate GitHub API rate limit
		case "/66Ronghua99/Hydra/releases/latest/download/mobile-builds.json":
			http.Redirect(w, r, "/66Ronghua99/Hydra/releases/download/v0.3.0/mobile-builds.json", http.StatusFound)
		case "/66Ronghua99/Hydra/releases/download/v0.3.0/mobile-builds.json":
			_, _ = w.Write([]byte(`{
				"schema_version": 1,
				"platforms": {
					"android": {
						"version": "v0.3.0",
						"commit": "3333333",
						"sha256": "` + testValidAPKSHA + `",
						"asset": "hydra-android.apk",
						"signing_mode": "release_keystore",
						"built_at": "2027-01-02T00:00:00Z"
					}
				}
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	svc := newMobileAppUpdateService(mobileAppUpdateOptions{
		Repo:            updater.DefaultRepo,
		APIBaseURL:      srv.URL,
		DownloadBaseURL: srv.URL,
		HTTPClient:      srv.Client(),
		CurrentVersionFn: func() version.Info {
			return version.Info{Version: "v0.1.0", Channel: "release", Commit: "0000000"}
		},
	})

	st, err := svc.CheckUpdate(context.Background(), "release", true)
	if err != nil {
		t.Fatalf("expected fallback after 403 rate limit to succeed, got %v", err)
	}
	if !st.Available || !st.UpdateAvailable || st.TargetVersion != "v0.3.0" {
		t.Fatalf("unexpected fallback status: %+v", st)
	}
	if !strings.HasSuffix(st.DownloadURL, "/66Ronghua99/Hydra/releases/download/v0.3.0/hydra-android.apk") {
		t.Fatalf("unexpected fallback download URL: %q", st.DownloadURL)
	}

	// Production strict URL allowlist validation (allowInsecureTestHTTP=false).
	prodSvc := newMobileAppUpdateService(mobileAppUpdateOptions{Repo: updater.DefaultRepo})
	validURLs := []string{
		"https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
		"https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk",
		"https://objects.githubusercontent.com/github-production-release-asset/12345/hydra-android.apk",
		"https://release-assets.githubusercontent.com/github-production-release-asset/12345/hydra-android.apk",
	}
	for _, u := range validURLs {
		if err := prodSvc.validateAPKDownloadURL(u); err != nil {
			t.Fatalf("expected valid APK download URL %q, got err: %v", u, err)
		}
	}
	badURLs := []string{
		"",
		"http://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
		"https://evil.example/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
		"https://github.com/evil/Hydra/releases/download/v0.2.0/hydra-android.apk",
		"https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/other.apk",
		"https://github.com/66Ronghua99/Hydra/releases/download/../../evil/hydra-android.apk",
		"https://user:pass@github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
		"https://api.github.com/repos/66Ronghua99/Hydra/releases/latest",
	}
	for _, u := range badURLs {
		if err := prodSvc.validateAPKDownloadURL(u); err == nil {
			t.Fatalf("expected invalid APK download URL %q to be rejected", u)
		}
	}

	// Strict mobile-builds.json SHA-256 and asset checks.
	if _, err := parseAndValidateMobileBuilds([]byte(`{"schema_version":1,"platforms":{"android":{"version":"v1.0.0","sha256":"UPPERCASE_NOT_ALLOWED","asset":"hydra-android.apk"}}}`)); err == nil {
		t.Fatal("expected malformed sha256 to be rejected")
	}
	if _, err := parseAndValidateMobileBuilds([]byte(`{"schema_version":1,"platforms":{"android":{"version":"v1.0.0","sha256":"` + testValidAPKSHA + `","asset":"evil.apk"}}}`)); err == nil {
		t.Fatal("expected unexpected asset name to be rejected")
	}
}

func TestMobileEngineExposesAuthGatedAppUpdateRoute(t *testing.T) {
	eng, err := Start(t.TempDir(), "", nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = eng.Stop() })

	// Unauthenticated request to /api/mobile/app-update must be rejected (401).
	resp, err := http.Get(eng.BaseURL() + "/api/mobile/app-update?channel=release")
	if err != nil {
		t.Fatalf("unauthenticated GET /api/mobile/app-update: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without session cookie, got %d", resp.StatusCode)
	}

	// Authenticated invalid channel returns 400.
	client := newAuthedTestClient(t, eng)
	badResp, err := client.Get(eng.BaseURL() + "/api/mobile/app-update?channel=nightly")
	if err != nil {
		t.Fatalf("authenticated GET invalid channel: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid channel, got %d", badResp.StatusCode)
	}
}

func newAuthedTestClient(t *testing.T, eng *Engine) *http.Client {
	t.Helper()
	jar := &simpleCookieJar{}
	hc := &http.Client{
		Timeout: 5 * time.Second,
		Jar:     jar,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	bootResp, err := hc.Get(eng.BaseURL() + "/api/desktop/bootstrap?token=" + eng.BootstrapToken())
	if err != nil {
		t.Fatalf("bootstrap request: %v", err)
	}
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusFound {
		t.Fatalf("expected 302 from bootstrap, got %d", bootResp.StatusCode)
	}
	return hc
}

type simpleCookieJar struct {
	cookies []*http.Cookie
}

func (j *simpleCookieJar) SetCookies(_ *url.URL, cookies []*http.Cookie) {
	j.cookies = append(j.cookies, cookies...)
}

func (j *simpleCookieJar) Cookies(_ *url.URL) []*http.Cookie {
	return j.cookies
}
