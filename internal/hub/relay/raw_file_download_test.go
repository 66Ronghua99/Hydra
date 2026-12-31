package relay

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRawFileSafeAttachmentDownloadAndStrictPreviewIsolation(t *testing.T) {
	env, machineID, proj, _ := newFullStackRawFileEnv(t)
	cookies := env.loginOwner(t)

	zipData := append([]byte{'P', 'K', 0x03, 0x04}, bytes.Repeat([]byte("hydra-zip-payload"), 32)...)
	if err := os.WriteFile(filepath.Join(proj, "report.zip"), zipData, 0o644); err != nil {
		t.Fatalf("write report.zip: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	doFetch := func(filePath string, download bool) (*http.Response, []byte) {
		t.Helper()
		q := url.Values{
			"project_path": {proj},
			"path":         {filePath},
		}
		if download {
			q.Set("download", "1")
		}
		req, err := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines/"+machineID+"/files/raw?"+q.Encode(), nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		for _, c := range cookies {
			req.AddCookie(c)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Mode", "cors")
		req.Header.Set("Sec-Fetch-Dest", "empty")
		req.Header.Set("X-Hydra-Fetch", "1")
		resp, err := rawClient.Do(req)
		if err != nil {
			t.Fatalf("Do: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, body
	}

	// 1. Preview mode (no download=1) still rejects .zip with 415 ERR_UNSUPPORTED_MEDIA.
	previewResp, _ := doFetch("report.zip", false)
	if previewResp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for preview of report.zip, got %d", previewResp.StatusCode)
	}

	// 2. Attachment download mode (download=1) serves non-secret .zip with strict download security headers.
	dlResp, dlBody := doFetch("report.zip", true)
	if dlResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for download=1 of report.zip, got %d (%s)", dlResp.StatusCode, string(dlBody))
	}
	if !bytes.Equal(dlBody, zipData) {
		t.Fatalf("download payload mismatch: got %d bytes want %d", len(dlBody), len(zipData))
	}
	if got := dlResp.Header.Get("Content-Type"); got != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream", got)
	}
	if got := dlResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if cd := dlResp.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment;") || !strings.Contains(cd, `filename="report.zip"`) {
		t.Fatalf("unexpected Content-Disposition = %q", cd)
	}
	if csp := dlResp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("unexpected CSP = %q", csp)
	}

	// 3. Non-ASCII filename produces safe ASCII fallback + UTF-8 filename*.
	if err := os.WriteFile(filepath.Join(proj, "报告.zip"), zipData, 0o644); err != nil {
		t.Fatalf("write 报告.zip: %v", err)
	}
	cnResp, _ := doFetch("报告.zip", true)
	if cnResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for download=1 of 报告.zip, got %d", cnResp.StatusCode)
	}
	if cd := cnResp.Header.Get("Content-Disposition"); !strings.Contains(cd, `filename="__.zip"`) || !strings.Contains(cd, "filename*=UTF-8''") {
		t.Fatalf("unexpected non-ASCII Content-Disposition = %q", cd)
	}

	// 4. Even with download=1, secret files (.env) remain strictly forbidden (403).
	secResp, _ := doFetch(".env", true)
	if secResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for download=1 of .env, got %d", secResp.StatusCode)
	}
}
