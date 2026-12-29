package relay

import (
	"bytes"
	"context"
	cryptorand "crypto/rand"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	agentclient "github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/rpcwiring"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/compress"
	"github.com/66Ronghua99/Hydra/internal/hub/notify"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func newFullStackRawFileEnv(t *testing.T) (*testHubEnv, string, string, string) {
	t.Helper()

	dbPath := filepath.Join(t.TempDir(), "hub.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	pwHash, _ := crypto.HashPassword("owner-pass-123")
	totpSecret, _ := crypto.GenerateTOTPSecret()
	ownerPub, ownerPriv, _ := crypto.DeriveOwnerKeyFromPassphrase("vault-pass-123", []byte("0123456789abcdef"))
	if err := st.InitOwner(store.OwnerAuth{
		PasswordHash:   pwHash,
		TOTPSecret:     totpSecret,
		VaultSalt:      []byte("0123456789abcdef"),
		OwnerPubKey:    crypto.EncodePublicKey(ownerPub),
		RecoveryHashes: []string{},
		JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
	}); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	disp := notify.NewDispatcher(st, nil)
	authSvc := auth.NewService(st, false, nil)
	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)

	var handler http.Handler
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, r)
	}))
	srv.Start()
	t.Cleanup(srv.Close)

	rt := NewRouter(st, authSvc, disp, srv.URL)
	rt.RegisterRoutes(mux)
	secHandler, err := security.Wrap(security.Config{
		Addr:          srv.Listener.Addr().String(),
		PublicURL:     srv.URL,
		SecureCookies: false,
	}, compress.Wrap(mux))
	if err != nil {
		t.Fatalf("security.Wrap: %v", err)
	}
	handler = secHandler

	env := &testHubEnv{
		dbPath:     dbPath,
		st:         st,
		authSvc:    authSvc,
		rt:         rt,
		srv:        srv,
		totpSecret: totpSecret,
		ownerPub:   ownerPub,
		ownerPriv:  ownerPriv,
	}

	cookies := env.loginOwner(t)
	pairReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/machines/pairing-token", nil)
	for _, c := range cookies {
		pairReq.AddCookie(c)
	}
	pairReq.Header.Set("Origin", srv.URL)
	pairReq.Header.Set("Sec-Fetch-Site", "same-origin")
	pairResp, err := http.DefaultClient.Do(pairReq)
	if err != nil {
		t.Fatalf("pairing token request: %v", err)
	}
	defer pairResp.Body.Close()
	if pairResp.StatusCode != http.StatusOK {
		t.Fatalf("pairing token status: got %d, want 200", pairResp.StatusCode)
	}
	var pairData struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(pairResp.Body).Decode(&pairData); err != nil {
		t.Fatalf("decode pairing token: %v", err)
	}
	mPub, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	enrollBody, _ := json.Marshal(enrollRequest{
		Token:         pairData.Token,
		Name:          "raw-media-box",
		OS:            "linux",
		MachinePubKey: crypto.EncodePublicKey(mPub),
	})
	enrollResp, err := http.Post(srv.URL+"/api/machines/enroll", "application/json", bytes.NewReader(enrollBody))
	if err != nil {
		t.Fatalf("enroll request: %v", err)
	}
	defer enrollResp.Body.Close()
	if enrollResp.StatusCode != http.StatusOK {
		t.Fatalf("enroll status: got %d, want 200", enrollResp.StatusCode)
	}
	var enrollData struct {
		MachineID string `json:"machine_id"`
	}
	if err := json.NewDecoder(enrollResp.Body).Decode(&enrollData); err != nil {
		t.Fatalf("decode enroll response: %v", err)
	}
	machineID := enrollData.MachineID

	// Start a real Agent TunnelClient backed by a real files.Service.
	root := t.TempDir()
	proj := filepath.Join(root, "repo")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	g, err := guard.New(&config.Config{
		MachineID:    machineID,
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{root},
	}, "")
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	filesSvc := files.NewService(g, config.DefaultSecretDenyGlobs())

	agentCfg := &config.Config{
		HubURL:      srv.URL,
		MachineID:   machineID,
		MachineName: "raw-media-box",
	}
	tc := agentclient.NewTunnelClient(agentCfg, mPriv, g, filesSvc)
	rpcwiring.RegisterAll(tc, rpcwiring.Dependencies{
		Config: agentCfg,
		Guard:  g,
		Files:  filesSvc,
	})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() {
		_ = tc.Run(ctx)
	}()

	// Wait until the real agent completes handshake and comes online on Hub.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rt.mu.RLock()
		_, online := rt.machines[machineID]
		rt.mu.RUnlock()
		if online {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	rt.mu.RLock()
	_, online := rt.machines[machineID]
	rt.mu.RUnlock()
	if !online {
		t.Fatalf("agent failed to connect within timeout")
	}

	return env, machineID, proj, outside
}

func assertRawFileDefenseHeaders(t *testing.T, h http.Header) {
	t.Helper()
	want := map[string]string{
		"Cache-Control":                  "no-store",
		"Cross-Origin-Resource-Policy":   "same-origin",
		"X-Content-Type-Options":         "nosniff",
		"Content-Security-Policy":        "default-src 'none'; sandbox; frame-ancestors 'none'",
		"Content-Disposition":            "attachment",
		"X-Frame-Options":                "DENY",
		"Referrer-Policy":                "no-referrer",
	}
	for k, v := range want {
		if got := h.Get(k); got != v {
			t.Fatalf("header %s = %q, want %q", k, got, v)
		}
	}
}

func TestRawMediaEndToEnd5MiBBandwidthETag304AndSecurity(t *testing.T) {
	env, machineID, proj, outside := newFullStackRawFileEnv(t)
	cookies := env.loginOwner(t)

	// 1. Write a real 5 MiB PDF (5,242,880 B) and compare raw binary transfer vs Base64 RPC.
	const pdfSize = 5 * 1024 * 1024
	pdfBytes := make([]byte, pdfSize)
	copy(pdfBytes, "%PDF-1.7\n%Hydra binary streaming test\n")
	for i := 64; i < len(pdfBytes); i++ {
		pdfBytes[i] = byte((i*31 + 17) & 0xff)
	}
	pdfPath := filepath.Join(proj, "report.pdf")
	if err := os.WriteFile(pdfPath, pdfBytes, 0o644); err != nil {
		t.Fatalf("write report.pdf: %v", err)
	}

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	makeRawReq := func(filePath string, extraHeaders map[string]string) *http.Request {
		params := url.Values{}
		params.Set("project_path", proj)
		params.Set("path", filePath)
		req, _ := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines/"+machineID+"/files/raw?"+params.Encode(), nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Mode", "cors")
		req.Header.Set("Sec-Fetch-Dest", "empty")
		req.Header.Set("X-Hydra-Fetch", "1")
		req.Header.Set("Accept-Encoding", "gzip")
		for k, v := range extraHeaders {
			if v == "" {
				req.Header.Del(k)
			} else {
				req.Header.Set(k, v)
			}
		}
		return req
	}

	// 1a. Raw binary endpoint must return exact 5,242,880 B, zero gzip wrapper, all defense headers.
	resp, err := rawClient.Do(makeRawReq("report.pdf", nil))
	if err != nil {
		t.Fatalf("GET /files/raw: %v", err)
	}
	gotBody, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read raw body: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /files/raw status=%d, want 200 (%s)", resp.StatusCode, string(gotBody))
	}
	assertRawFileDefenseHeaders(t, resp.Header)
	if ce := resp.Header.Get("Content-Encoding"); ce != "" {
		t.Fatalf("/files/raw must bypass gzip compression, got Content-Encoding=%q", ce)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/pdf" {
		t.Fatalf("Content-Type=%q, want application/pdf", ct)
	}
	if len(gotBody) != pdfSize || !bytes.Equal(gotBody, pdfBytes) {
		t.Fatalf("raw body mismatch: got %d B, want %d B", len(gotBody), pdfSize)
	}
	if cl := resp.Header.Get("Content-Length"); cl != strconv.Itoa(pdfSize) {
		t.Fatalf("Content-Length=%q, want %d", cl, pdfSize)
	}
	etag1 := resp.Header.Get("ETag")
	if !strings.HasPrefix(etag1, `"sha256:`) || !strings.HasSuffix(etag1, `"`) || len(etag1) != len(`"sha256:"`)+64 {
		t.Fatalf("unexpected anonymous strong ETag format: %q", etag1)
	}

	// 1b. Compare against legacy Base64 file_read RPC size (~25% savings / eliminates 33.3% Base64 expansion).
	rpcBody, _ := json.Marshal(rpcHTTPRequest{
		Action: protocol.ActionFileRead,
		Payload: json.RawMessage(mustJSON(t, map[string]string{
			"project_path": proj,
			"path":         "report.pdf",
		})),
	})
	rpcReq, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(rpcBody))
	for _, c := range cookies {
		rpcReq.AddCookie(c)
	}
	rpcReq.Header.Set("Sec-Fetch-Site", "same-origin")
	rpcReq.Header.Set("Origin", env.srv.URL)
	rpcResp, err := rawClient.Do(rpcReq)
	if err != nil {
		t.Fatalf("POST /rpc file_read: %v", err)
	}
	rpcRaw, _ := io.ReadAll(rpcResp.Body)
	_ = rpcResp.Body.Close()
	if rpcResp.StatusCode != http.StatusOK {
		t.Fatalf("legacy file_read status=%d", rpcResp.StatusCode)
	}
	savedPct := (1.0 - float64(len(gotBody))/float64(len(rpcRaw))) * 100
	if savedPct < 24.5 {
		t.Fatalf("expected ~25%% wire savings over Base64 JSON, got %.2f%% (raw=%d vs base64=%d)", savedPct, len(gotBody), len(rpcRaw))
	}
	t.Logf("5 MiB PDF wire bytes: raw=%d B vs legacy Base64 JSON=%d B (%.2f%% smaller)", len(gotBody), len(rpcRaw), savedPct)

	// 2. ETag 304 Not Modified returns 0 bytes and ALL 7 defense headers + ETag.
	resp304, err := rawClient.Do(makeRawReq("report.pdf", map[string]string{"If-None-Match": etag1}))
	if err != nil {
		t.Fatalf("GET /files/raw 304: %v", err)
	}
	body304, _ := io.ReadAll(resp304.Body)
	_ = resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified || len(body304) != 0 {
		t.Fatalf("expected 304 with 0 B body, got status=%d len=%d", resp304.StatusCode, len(body304))
	}
	assertRawFileDefenseHeaders(t, resp304.Header)
	if resp304.Header.Get("ETag") != etag1 {
		t.Fatalf("304 ETag=%q, want %q", resp304.Header.Get("ETag"), etag1)
	}

	// 3. Modify file on disk -> old ETag returns 200 with new ETag and updated bytes.
	pdfBytes[len(pdfBytes)-1] ^= 0xff
	if err := os.WriteFile(pdfPath, pdfBytes, 0o644); err != nil {
		t.Fatalf("rewrite report.pdf: %v", err)
	}
	respUpdated, err := rawClient.Do(makeRawReq("report.pdf", map[string]string{"If-None-Match": etag1}))
	if err != nil {
		t.Fatalf("GET updated /files/raw: %v", err)
	}
	updatedBody, _ := io.ReadAll(respUpdated.Body)
	_ = respUpdated.Body.Close()
	if respUpdated.StatusCode != http.StatusOK || !bytes.Equal(updatedBody, pdfBytes) {
		t.Fatalf("expected updated 200 body, got status=%d len=%d", respUpdated.StatusCode, len(updatedBody))
	}
	etag2 := respUpdated.Header.Get("ETag")
	if etag2 == etag1 {
		t.Fatalf("expected new ETag after tail modification, still got %q", etag2)
	}

	// 4. Wildcard If-None-Match: * MUST NOT return 304.
	respStar, err := rawClient.Do(makeRawReq("report.pdf", map[string]string{"If-None-Match": "*"}))
	if err != nil {
		t.Fatalf("GET wildcard INM: %v", err)
	}
	_, _ = io.Copy(io.Discard, respStar.Body)
	_ = respStar.Body.Close()
	if respStar.StatusCode != http.StatusOK {
		t.Fatalf("If-None-Match: * expected 200 (never 304), got %d", respStar.StatusCode)
	}

	// 5. Security red lines: Fetch Metadata, Origin, X-Hydra-Fetch, duplicate headers.
	fetchCases := []struct {
		name   string
		mutate func(r *http.Request)
		want   int
	}{
		{
			name:   "cross-site Sec-Fetch-Site",
			mutate: func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
			want:   http.StatusForbidden,
		},
		{
			name:   "same-site Sec-Fetch-Site",
			mutate: func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
			want:   http.StatusForbidden,
		},
		{
			name:   "navigate Sec-Fetch-Mode",
			mutate: func(r *http.Request) { r.Header.Set("Sec-Fetch-Mode", "navigate") },
			want:   http.StatusForbidden,
		},
		{
			name:   "nested-navigate Sec-Fetch-Mode",
			mutate: func(r *http.Request) { r.Header.Set("Sec-Fetch-Mode", "nested-navigate") },
			want:   http.StatusForbidden,
		},
		{
			name:   "image Sec-Fetch-Dest",
			mutate: func(r *http.Request) { r.Header.Set("Sec-Fetch-Dest", "image") },
			want:   http.StatusForbidden,
		},
		{
			name:   "iframe Sec-Fetch-Dest",
			mutate: func(r *http.Request) { r.Header.Set("Sec-Fetch-Dest", "iframe") },
			want:   http.StatusForbidden,
		},
		{
			name:   "cross-origin Origin header",
			mutate: func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") },
			want:   http.StatusForbidden,
		},
		{
			name: "missing Sec-Fetch-Site with Cookie and no X-Hydra-Fetch",
			mutate: func(r *http.Request) {
				r.Header.Del("Sec-Fetch-Site")
				r.Header.Del("X-Hydra-Fetch")
			},
			want: http.StatusForbidden,
		},
		{
			name: "missing Sec-Fetch-Site with Cookie and X-Hydra-Fetch: 1 allowed",
			mutate: func(r *http.Request) {
				r.Header.Del("Sec-Fetch-Site")
				r.Header.Set("X-Hydra-Fetch", "1")
			},
			want: http.StatusOK,
		},
		{
			name: "duplicate Sec-Fetch-Site header",
			mutate: func(r *http.Request) {
				r.Header.Add("Sec-Fetch-Site", "cross-site")
			},
			want: http.StatusForbidden,
		},
		{
			name: "duplicate If-None-Match header",
			mutate: func(r *http.Request) {
				r.Header.Add("If-None-Match", etag2)
				r.Header.Add("If-None-Match", etag1)
			},
			want: http.StatusForbidden,
		},
		{
			name: "unauthenticated request",
			mutate: func(r *http.Request) {
				r.Header.Del("Cookie")
			},
			want: http.StatusUnauthorized,
		},
	}
	for _, tc := range fetchCases {
		t.Run(tc.name, func(t *testing.T) {
			req := makeRawReq("report.pdf", nil)
			tc.mutate(req)
			r, err := rawClient.Do(req)
			if err != nil {
				t.Fatalf("do request: %v", err)
			}
			_, _ = io.Copy(io.Discard, r.Body)
			_ = r.Body.Close()
			if r.StatusCode != tc.want {
				t.Fatalf("%s: got status=%d, want %d", tc.name, r.StatusCode, tc.want)
			}
		})
	}

	// 6. Query NUL/control chars rejected without echoing RawQuery / project_path / path.
	nulReq := makeRawReq("secret-dir/report\x00.pdf", nil)
	nulResp, err := rawClient.Do(nulReq)
	if err != nil {
		t.Fatalf("NUL query req: %v", err)
	}
	nulBody, _ := io.ReadAll(nulResp.Body)
	_ = nulResp.Body.Close()
	if nulResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("NUL query expected 400, got %d", nulResp.StatusCode)
	}
	if strings.Contains(string(nulBody), "secret-dir") || strings.Contains(string(nulBody), proj) {
		t.Fatalf("error response must never echo project_path or path: %s", string(nulBody))
	}

	// 7. File security & HTTP status mapping: .env -> 403, symlink escape -> 403, SVG -> 415,
	//    disguised text .png -> 415, >10MiB PDF -> 413, missing -> 404.
	pngHeader := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte("secret-png")...)
	_ = os.WriteFile(filepath.Join(proj, ".env"), pngHeader, 0o600)
	_ = os.WriteFile(filepath.Join(outside, "ext.png"), pngHeader, 0o644)
	_ = os.Symlink(filepath.Join(outside, "ext.png"), filepath.Join(proj, "escape.png"))
	_ = os.WriteFile(filepath.Join(proj, "icon.svg"), []byte(`<svg><script>alert(1)</script></svg>`), 0o644)
	_ = os.WriteFile(filepath.Join(proj, "disguised.png"), []byte("plain text disguised as png"), 0o644)
	huge := make([]byte, files.MaxBinaryFileReadBytes+1)
	copy(huge, "%PDF-1.7\n")
	_ = os.WriteFile(filepath.Join(proj, "huge.pdf"), huge, 0o644)

	statusCases := []struct {
		file     string
		wantHTTP int
		wantCode protocol.ErrorCode
	}{
		{".env", http.StatusForbidden, protocol.ErrPathForbidden},
		{"escape.png", http.StatusForbidden, protocol.ErrPathForbidden},
		{"icon.svg", http.StatusUnsupportedMediaType, protocol.ErrUnsupportedMedia},
		{"disguised.png", http.StatusUnsupportedMediaType, protocol.ErrUnsupportedMedia},
		{"huge.pdf", http.StatusRequestEntityTooLarge, protocol.ErrPayloadTooLarge},
		{"does-not-exist.pdf", http.StatusNotFound, protocol.ErrNotFound},
	}
	for _, tc := range statusCases {
		t.Run("status_"+tc.file, func(t *testing.T) {
			r, err := rawClient.Do(makeRawReq(tc.file, nil))
			if err != nil {
				t.Fatalf("request %s: %v", tc.file, err)
			}
			body, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if r.StatusCode != tc.wantHTTP {
				t.Fatalf("%s: status=%d, want %d (body=%s)", tc.file, r.StatusCode, tc.wantHTTP, string(body))
			}
			var errObj struct {
				Code  protocol.ErrorCode `json:"code"`
				Error string             `json:"error"`
			}
			if err := json.Unmarshal(body, &errObj); err != nil {
				t.Fatalf("%s: decode error json: %v (%s)", tc.file, err, string(body))
			}
			if errObj.Code != tc.wantCode {
				t.Fatalf("%s: code=%q, want %q", tc.file, errObj.Code, tc.wantCode)
			}
			if strings.Contains(errObj.Error, proj) || strings.Contains(errObj.Error, tc.file) {
				t.Fatalf("%s: error message leaked path: %q", tc.file, errObj.Error)
			}
		})
	}

	// 8. ActionFileReadRaw MUST NOT be callable through POST /api/machines/{id}/rpc.
	badRPCBody, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionFileReadRaw,
		Payload: json.RawMessage(`{"project_path":"/tmp","path":"a.pdf"}`),
	})
	badRPCReq, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(badRPCBody))
	for _, c := range cookies {
		badRPCReq.AddCookie(c)
	}
	badRPCReq.Header.Set("Sec-Fetch-Site", "same-origin")
	badRPCReq.Header.Set("Origin", env.srv.URL)
	badRPCResp, err := rawClient.Do(badRPCReq)
	if err != nil {
		t.Fatalf("POST /rpc file_read_raw: %v", err)
	}
	_, _ = io.Copy(io.Discard, badRPCResp.Body)
	_ = badRPCResp.Body.Close()
	if badRPCResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("file_read_raw over /rpc expected 400, got %d", badRPCResp.StatusCode)
	}
}

func TestRawMediaTunnelSecurityPreAuthBinaryOldAgent501BadMIME502AndCleanup(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. Pre-auth Binary WS frame on /ws/agent MUST be rejected immediately before auth_ok.
	wsURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/agent"
	preConn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial /ws/agent: %v", err)
	}
	defer preConn.CloseNow()
	if _, _, err := preConn.Read(ctx); err != nil {
		t.Fatalf("read auth challenge: %v", err)
	}
	_ = preConn.Write(ctx, websocket.MessageBinary, []byte("HYB1\x00\x00\x00\x02{}"))
	if _, _, err := preConn.Read(ctx); err == nil {
		t.Fatalf("expected /ws/agent to reject binary frame before auth_ok")
	}

	// Enroll a mocked agent to test old-agent 501, malicious-MIME 502, malformed HYB1, and pendingRaw cleanup.
	machineID, _, mPriv := env.enrollMachine(t, cookies, "mock-raw-agent")
	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	modeCh := make(chan string, 1)
	go func() {
		for {
			_, raw, rErr := agentConn.Read(ctx)
			if rErr != nil {
				return
			}
			var req protocol.WireFrame
			if json.Unmarshal(raw, &req) != nil || req.Type != protocol.FrameTypeRPCRequest {
				continue
			}
			mode := <-modeCh
			switch mode {
			case "old_agent":
				respBytes, _ := json.Marshal(protocol.WireFrame{
					Type:      protocol.FrameTypeRPCResponse,
					ID:        req.ID,
					Action:    req.Action,
					MachineID: machineID,
					Error:     &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "unknown action: file_read_raw"},
				})
				_ = agentConn.Write(ctx, websocket.MessageText, respBytes)
			case "bad_mime_svg":
				// Craft a raw HYB1 binary frame manually with disallowed image/svg+xml MIME.
				hdrJSON, _ := json.Marshal(protocol.RawFileFrameHeader{
					ID:       req.ID,
					Path:     "evil.svg",
					MIMEType: "image/svg+xml",
					Size:     5,
					ETag:     `"sha256:0000000000000000000000000000000000000000000000000000000000000000"`,
				})
				frame := make([]byte, 8+len(hdrJSON)+5)
				copy(frame[:4], protocol.RawFileFrameMagic)
				binary.BigEndian.PutUint32(frame[4:8], uint32(len(hdrJSON)))
				copy(frame[8:], hdrJSON)
				copy(frame[8+len(hdrJSON):], "<svg>")
				_ = agentConn.Write(ctx, websocket.MessageBinary, frame)
			case "malformed_then_cancel":
				// Send malformed HYB1 with overflowing headerLen; must not crash Hub.
				bad := make([]byte, 16)
				copy(bad[:4], protocol.RawFileFrameMagic)
				binary.BigEndian.PutUint32(bad[4:8], 0xffffffff)
				_ = agentConn.Write(ctx, websocket.MessageBinary, bad)
			}
		}
	}()

	doRaw := func(reqCtx context.Context) (*http.Response, []byte, error) {
		u := env.srv.URL + "/api/machines/" + machineID + "/files/raw?project_path=/repo&path=a.pdf"
		req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, u, nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Dest", "empty")
		req.Header.Set("X-Hydra-Fetch", "1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, nil, err
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b, nil
	}

	// 2. Old agent returning "unknown action: file_read_raw" -> 501 ERR_NOT_SUPPORTED.
	modeCh <- "old_agent"
	r501, b501, err := doRaw(ctx)
	if err != nil {
		t.Fatalf("old_agent request: %v", err)
	}
	if r501.StatusCode != http.StatusNotImplemented || !strings.Contains(string(b501), string(protocol.ErrNotSupported)) {
		t.Fatalf("expected 501 ERR_NOT_SUPPORTED, got %d %s", r501.StatusCode, string(b501))
	}

	// 3. Compromised agent sending SVG over HYB1 binary frame -> Hub fail-closed 502.
	modeCh <- "bad_mime_svg"
	r502, _, err := doRaw(ctx)
	if err != nil {
		t.Fatalf("bad_mime_svg request: %v", err)
	}
	if r502.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 Bad Gateway for disallowed MIME over HYB1, got %d", r502.StatusCode)
	}

	// 4. Malformed HYB1 frame + client cancellation must clean up mc.pendingRaw[reqID] via defer.
	modeCh <- "malformed_then_cancel"
	shortCtx, shortCancel := context.WithTimeout(ctx, 150*time.Millisecond)
	_, _, _ = doRaw(shortCtx)
	shortCancel()

	// Wait briefly for server handler defer cleanup, then verify zero leaked pendingRaw entries.
	time.Sleep(50 * time.Millisecond)
	env.rt.mu.RLock()
	mc := env.rt.machines[machineID]
	env.rt.mu.RUnlock()
	mc.pendMu.Lock()
	leaked := len(mc.pendingRaw)
	mc.pendMu.Unlock()
	if leaked != 0 {
		t.Fatalf("expected 0 leaked mc.pendingRaw slots after cancel, got %d", leaked)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	return string(b)
}

func BenchmarkRawMediaTransfer5MiBvsBase64(b *testing.B) {
	tStub := &testing.T{}
	env, machineID, proj, _ := newFullStackRawFileEnv(tStub)
	cookies := env.loginOwner(tStub)

	const pdfSize = 5 * 1024 * 1024
	pdfBytes := make([]byte, pdfSize)
	copy(pdfBytes, "%PDF-1.7\n%benchmark payload\n")
	for i := 64; i < len(pdfBytes); i++ {
		pdfBytes[i] = byte((i*17 + 9) & 0xff)
	}
	if err := os.WriteFile(filepath.Join(proj, "bench.pdf"), pdfBytes, 0o644); err != nil {
		b.Fatalf("write bench.pdf: %v", err)
	}

	httpClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	rawURL := env.srv.URL + "/api/machines/" + machineID + "/files/raw?project_path=" + url.QueryEscape(proj) + "&path=bench.pdf"
	rpcURL := env.srv.URL + "/api/machines/" + machineID + "/rpc"
	rpcPayload, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionFileRead,
		Payload: json.RawMessage(`{"project_path":` + strconv.Quote(proj) + `,"path":"bench.pdf"}`),
	})

	b.Run("raw_binary_5MiB", func(b *testing.B) {
		var wireBytes int64
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			req, _ := http.NewRequest(http.MethodGet, rawURL, nil)
			for _, c := range cookies {
				req.AddCookie(c)
			}
			req.Header.Set("Sec-Fetch-Site", "same-origin")
			req.Header.Set("Sec-Fetch-Dest", "empty")
			req.Header.Set("X-Hydra-Fetch", "1")
			resp, err := httpClient.Do(req)
			if err != nil {
				b.Fatalf("raw request: %v", err)
			}
			n, _ := io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				b.Fatalf("status=%d", resp.StatusCode)
			}
			wireBytes = n
		}
		b.StopTimer()
		b.ReportMetric(float64(wireBytes), "wire_B")
	})

	b.Run("legacy_base64_rpc_5MiB", func(b *testing.B) {
		var wireBytes int64
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			req, _ := http.NewRequest(http.MethodPost, rpcURL, bytes.NewReader(rpcPayload))
			for _, c := range cookies {
				req.AddCookie(c)
			}
			req.Header.Set("Sec-Fetch-Site", "same-origin")
			req.Header.Set("Origin", env.srv.URL)
			resp, err := httpClient.Do(req)
			if err != nil {
				b.Fatalf("rpc request: %v", err)
			}
			n, _ := io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				b.Fatalf("status=%d", resp.StatusCode)
			}
			wireBytes = n
		}
		b.StopTimer()
		b.ReportMetric(float64(wireBytes), "wire_B")
	})
}

func startPacedUpstreamTCPProxy(t *testing.T, upstreamAddr string, stepBytes int, stepDelay time.Duration) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen paced proxy: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			clientConn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				up, dialErr := net.Dial("tcp", upstreamAddr)
				if dialErr != nil {
					return
				}
				defer up.Close()

				var wg sync.WaitGroup
				wg.Add(2)
				// Agent -> Hub direction: pace large bursts so 1.5 MiB takes ~500ms while
				// small interleaved RPC / Pong frames still flow between 128 KiB chunks.
				go func() {
					defer wg.Done()
					buf := make([]byte, stepBytes)
					for {
						n, rErr := c.Read(buf)
						if n > 0 {
							if _, wErr := up.Write(buf[:n]); wErr != nil {
								return
							}
							if n >= stepBytes/2 {
								time.Sleep(stepDelay)
							}
						}
						if rErr != nil {
							return
						}
					}
				}()
				// Hub -> Agent direction: unpaced.
				go func() {
					defer wg.Done()
					_, _ = io.Copy(c, up)
				}()
				wg.Wait()
			}(clientConn)
		}
	}()
	return "http://" + ln.Addr().String()
}

func TestRawMediaChunkedConcurrentFileTreeAndHeartbeatNoHoLBlocking(t *testing.T) {
	logBuf := captureRelayStdLog(t)

	dbPath := filepath.Join(t.TempDir(), "hub.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	pwHash, _ := crypto.HashPassword("owner-pass-123")
	totpSecret, _ := crypto.GenerateTOTPSecret()
	ownerPub, ownerPriv, _ := crypto.DeriveOwnerKeyFromPassphrase("vault-pass-123", []byte("0123456789abcdef"))
	if err := st.InitOwner(store.OwnerAuth{
		PasswordHash:   pwHash,
		TOTPSecret:     totpSecret,
		VaultSalt:      []byte("0123456789abcdef"),
		OwnerPubKey:    crypto.EncodePublicKey(ownerPub),
		RecoveryHashes: []string{},
		JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
	}); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	authSvc := auth.NewService(st, false, nil)
	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)

	var handler http.Handler
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, r)
	}))
	srv.Start()
	t.Cleanup(srv.Close)

	rt := NewRouter(st, authSvc, notify.NewDispatcher(st, nil), srv.URL)
	rt.wsPingIntervalOverride = 120 * time.Millisecond
	rt.wsPingTimeoutOverride = 400 * time.Millisecond
	rt.RegisterRoutes(mux)
	handler = compress.Wrap(mux)

	env := &testHubEnv{
		dbPath:     dbPath,
		st:         st,
		authSvc:    authSvc,
		rt:         rt,
		srv:        srv,
		totpSecret: totpSecret,
		ownerPub:   ownerPub,
		ownerPriv:  ownerPriv,
	}
	cookies := env.loginOwner(t)

	// Enroll agent directly via Hub.
	pairReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/machines/pairing-token", nil)
	for _, c := range cookies {
		pairReq.AddCookie(c)
	}
	pairReq.Header.Set("Origin", srv.URL)
	pairReq.Header.Set("Sec-Fetch-Site", "same-origin")
	pairResp, err := http.DefaultClient.Do(pairReq)
	if err != nil || pairResp.StatusCode != http.StatusOK {
		t.Fatalf("pairing token failed: err=%v resp=%v", err, pairResp)
	}
	var pairData struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(pairResp.Body).Decode(&pairData)
	_ = pairResp.Body.Close()

	mPub, mPriv, _ := crypto.GenerateEd25519Keypair()
	enrollBody, _ := json.Marshal(enrollRequest{
		Token:         pairData.Token,
		Name:          "paced-nas-box",
		OS:            "linux",
		MachinePubKey: crypto.EncodePublicKey(mPub),
	})
	enrollResp, err := http.Post(srv.URL+"/api/machines/enroll", "application/json", bytes.NewReader(enrollBody))
	if err != nil || enrollResp.StatusCode != http.StatusOK {
		t.Fatalf("enroll failed: err=%v resp=%v", err, enrollResp)
	}
	var enrollData struct {
		MachineID string `json:"machine_id"`
	}
	_ = json.NewDecoder(enrollResp.Body).Decode(&enrollData)
	_ = enrollResp.Body.Close()
	machineID := enrollData.MachineID

	// Connect real TunnelClient through paced TCP proxy (~2.5 MiB/s upstream).
	proxyURL := startPacedUpstreamTCPProxy(t, srv.Listener.Addr().String(), 16<<10, 6*time.Millisecond)
	root := t.TempDir()
	proj := filepath.Join(root, "paper")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}
	// 1.5 MiB incompressible (random) PDF -> 12 chunks of 128 KiB, takes ~550ms over paced proxy.
	const pdfSize = 1536 * 1024
	pdfBytes := make([]byte, pdfSize)
	copy(pdfBytes, "%PDF-1.7\n%paced concurrent test\n")
	if _, err := cryptorand.Read(pdfBytes[64:]); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "main.pdf"), pdfBytes, 0o644); err != nil {
		t.Fatalf("write main.pdf: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "README.md"), []byte("# Paper\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}

	g, err := guard.New(&config.Config{
		MachineID:    machineID,
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{root},
	}, "")
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	pacedCfg := &config.Config{
		HubURL:      proxyURL,
		MachineID:   machineID,
		MachineName: "paced-nas-box",
	}
	pacedFiles := files.NewService(g, config.DefaultSecretDenyGlobs())
	tc := agentclient.NewTunnelClient(pacedCfg, mPriv, g, pacedFiles)
	rpcwiring.RegisterAll(tc, rpcwiring.Dependencies{
		Config: pacedCfg,
		Guard:  g,
		Files:  pacedFiles,
	})
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		_ = tc.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-runDone
	})

	waitForMachineOnlineState(t, rt, machineID, true, 5*time.Second)

	httpClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	rawURL := srv.URL + "/api/machines/" + machineID + "/files/raw?project_path=" + url.QueryEscape(proj) + "&path=main.pdf"

	type rawResult struct {
		status   int
		body     []byte
		elapsed  time.Duration
		finished time.Time
		err      error
	}
	rawDone := make(chan rawResult, 1)
	go func() {
		start := time.Now()
		req, _ := http.NewRequest(http.MethodGet, rawURL, nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Dest", "empty")
		req.Header.Set("X-Hydra-Fetch", "1")
		resp, err := httpClient.Do(req)
		if err != nil {
			rawDone <- rawResult{err: err}
			return
		}
		b, rErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		rawDone <- rawResult{
			status:   resp.StatusCode,
			body:     b,
			elapsed:  time.Since(start),
			finished: time.Now(),
			err:      rErr,
		}
	}()

	// Wait briefly so chunked PDF transfer is actively in-flight, then issue file_tree.
	time.Sleep(80 * time.Millisecond)
	treeStart := time.Now()
	rpcBody, _ := json.Marshal(rpcHTTPRequest{
		Action:  protocol.ActionFileTree,
		Payload: json.RawMessage(mustJSON(t, map[string]any{"project_path": proj})),
	})
	treeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(rpcBody))
	for _, c := range cookies {
		treeReq.AddCookie(c)
	}
	treeReq.Header.Set("Sec-Fetch-Site", "same-origin")
	treeReq.Header.Set("Origin", srv.URL)
	treeResp, err := httpClient.Do(treeReq)
	if err != nil {
		t.Fatalf("concurrent file_tree failed: %v", err)
	}
	treeRaw, _ := io.ReadAll(treeResp.Body)
	_ = treeResp.Body.Close()
	treeFinished := time.Now()
	treeElapsed := treeFinished.Sub(treeStart)
	if treeResp.StatusCode != http.StatusOK || !strings.Contains(string(treeRaw), "main.pdf") {
		t.Fatalf("concurrent file_tree unexpected response: status=%d body=%s", treeResp.StatusCode, string(treeRaw))
	}

	res := <-rawDone
	if res.err != nil {
		t.Fatalf("chunked GET /files/raw failed: %v", res.err)
	}
	if res.status != http.StatusOK || !bytes.Equal(res.body, pdfBytes) {
		t.Fatalf("chunked PDF mismatch: status=%d len=%d want=%d", res.status, len(res.body), len(pdfBytes))
	}
	if !treeFinished.Before(res.finished) {
		t.Fatalf("expected concurrent file_tree (%v) to finish BEFORE chunked 1.5MiB PDF (%v) completed (head-of-line blocking detected)", treeElapsed, res.elapsed)
	}
	if strings.Contains(logBuf.String(), "agent ping timeout") {
		t.Fatalf("unexpected heartbeat ping timeout during chunked transfer; logs:\n%s", logBuf.String())
	}
	t.Logf("concurrent file_tree completed in %v while 1.5 MiB chunked PDF completed in %v (0 ping timeouts)", treeElapsed, res.elapsed)
}

func TestRawMediaChunkedCompatAndFailClosed502(t *testing.T) {
	env := newTestHubEnv(t)
	env.rt.rawFileTimeoutOverride = 250 * time.Millisecond
	cookies := env.loginOwner(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	machineID, _, mPriv := env.enrollMachine(t, cookies, "chunk-edge-agent")
	agentConn, err := dialAndAuthAgent(t, ctx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	defer agentConn.CloseNow()

	const validETag = `"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"`
	legacyBigPDF := append([]byte("%PDF-1.7\n"), bytes.Repeat([]byte("L"), (200<<10))...)

	modeCh := make(chan string, 1)
	sawChunkedFlag := make(chan bool, 16)

	writeRawHYB1 := func(hdr protocol.RawFileFrameHeader, body []byte) {
		j, _ := json.Marshal(hdr)
		frame := make([]byte, 8+len(j)+len(body))
		copy(frame[:4], protocol.RawFileFrameMagic)
		binary.BigEndian.PutUint32(frame[4:8], uint32(len(j)))
		copy(frame[8:8+len(j)], j)
		copy(frame[8+len(j):], body)
		_ = agentConn.Write(ctx, websocket.MessageBinary, frame)
	}

	go func() {
		for {
			_, raw, rErr := agentConn.Read(ctx)
			if rErr != nil {
				return
			}
			var req protocol.WireFrame
			if json.Unmarshal(raw, &req) != nil || req.Type != protocol.FrameTypeRPCRequest {
				continue
			}
			var fileReq protocol.FileReadRawRequest
			_ = json.Unmarshal(req.Payload, &fileReq)
			sawChunkedFlag <- fileReq.Chunked

			mode := <-modeCh
			switch mode {
			case "old_agent_single_frame":
				frame, _ := protocol.EncodeRawFileFrame(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "legacy.pdf", MIMEType: "application/pdf",
					Size: int64(len(legacyBigPDF)), ETag: validETag,
				}, legacyBigPDF)
				_ = agentConn.Write(ctx, websocket.MessageBinary, frame)

			case "out_of_order_first":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 1, TotalChunks: 2,
				}, []byte("12345"))

			case "out_of_order_second":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 15, ETag: validETag, ChunkIndex: 0, TotalChunks: 3,
				}, []byte("12345"))
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 15, ETag: validETag, ChunkIndex: 2, TotalChunks: 3,
				}, []byte("67890"))

			case "tampered_mime":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "image/png",
					Size: 10, ETag: validETag, ChunkIndex: 1, TotalChunks: 2,
				}, []byte("67890"))

			case "tampered_etag":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: `"sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"`,
					ChunkIndex: 1, TotalChunks: 2,
				}, []byte("67890"))

			case "tampered_total_chunks":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 1, TotalChunks: 3,
				}, []byte("67890"))

			case "size_underflow":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 12, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 12, ETag: validETag, ChunkIndex: 1, TotalChunks: 2,
				}, []byte("67890"))

			case "size_overflow":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 8, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 8, ETag: validETag, ChunkIndex: 1, TotalChunks: 2,
				}, []byte("67890"))

			case "mid_stream_text_frame":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
				errResp, _ := json.Marshal(protocol.WireFrame{
					Type:      protocol.FrameTypeRPCResponse,
					ID:        req.ID,
					Action:    req.Action,
					MachineID: machineID,
					Error:     &protocol.RPCError{Code: protocol.ErrInternal, Message: "boom"},
				})
				_ = agentConn.Write(ctx, websocket.MessageText, errResp)

			case "stalled_before_chunk0":
				// Never send chunk 0 -> Hub must return 504 before writing headers.

			case "stalled_after_chunk0":
				writeRawHYB1(protocol.RawFileFrameHeader{
					ID: req.ID, Path: "a.pdf", MIMEType: "application/pdf",
					Size: 10, ETag: validETag, ChunkIndex: 0, TotalChunks: 2,
				}, []byte("12345"))
			}
		}
	}()

	doRaw := func() (*http.Response, []byte, error) {
		u := env.srv.URL + "/api/machines/" + machineID + "/files/raw?project_path=/repo&path=a.pdf"
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Dest", "empty")
		req.Header.Set("X-Hydra-Fetch", "1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, nil, err
		}
		b, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b, readErr
	}

	// 1. Old Agent single-frame response (even >128 KiB) works cleanly and Hub sets Chunked=true.
	modeCh <- "old_agent_single_frame"
	rOK, bOK, err := doRaw()
	if err != nil {
		t.Fatalf("old_agent_single_frame: %v", err)
	}
	if !(<-sawChunkedFlag) {
		t.Fatalf("expected Hub streamRawFile to request Chunked=true")
	}
	if rOK.StatusCode != http.StatusOK || !bytes.Equal(bOK, legacyBigPDF) {
		t.Fatalf("old_agent_single_frame mismatch: status=%d len=%d", rOK.StatusCode, len(bOK))
	}

	// 2a. Pre-header / chunk-0 violation still fails closed with HTTP 502.
	t.Run("out_of_order_first", func(t *testing.T) {
		modeCh <- "out_of_order_first"
		resp, body, err := doRaw()
		if err != nil {
			t.Fatalf("out_of_order_first request failed: %v", err)
		}
		<-sawChunkedFlag
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("out_of_order_first: status=%d, want 502 (body=%s)", resp.StatusCode, string(body))
		}
	})

	// 2b. Pre-header stall before chunk 0 still times out cleanly with HTTP 504.
	t.Run("stalled_before_chunk0", func(t *testing.T) {
		modeCh <- "stalled_before_chunk0"
		resp, _, err := doRaw()
		if err != nil {
			t.Fatalf("stalled_before_chunk0 request failed: %v", err)
		}
		<-sawChunkedFlag
		if resp.StatusCode != http.StatusGatewayTimeout {
			t.Fatalf("stalled_before_chunk0: status=%d, want 504", resp.StatusCode)
		}
	})

	// 2c. Zero-buffer streaming HYB1: post-chunk-0 mid-stream faults abort before
	// completing Content-Length so the client observes io.ErrUnexpectedEOF (truncated stream).
	midStreamFaultModes := []string{
		"out_of_order_second",
		"tampered_mime",
		"tampered_etag",
		"tampered_total_chunks",
		"size_underflow",
		"size_overflow",
		"mid_stream_text_frame",
		"stalled_after_chunk0",
	}
	for _, m := range midStreamFaultModes {
		t.Run(m, func(t *testing.T) {
			modeCh <- m
			resp, body, readErr := doRaw()
			<-sawChunkedFlag
			if readErr == nil && (resp == nil || resp.ContentLength <= 0 || int64(len(body)) >= resp.ContentLength) {
				t.Fatalf("%s: expected mid-stream abort / io.ErrUnexpectedEOF, got status=%v len=%d contentLength=%v err=%v",
					m, resp.StatusCode, len(body), resp.ContentLength, readErr)
			}
		})
	}

	// 4. Channel overflow on rawFileWaiter immediately fails closed with errRawFileInvalid.
	w := newRawFileWaiter()
	for i := 0; i < rawFilePendingBufSize; i++ {
		w.deliver(rawFileReply{body: []byte("x")})
	}
	select {
	case <-w.overflow:
		t.Fatalf("overflow should not trigger at exact buffer capacity %d", rawFilePendingBufSize)
	default:
	}
	w.deliver(rawFileReply{body: []byte("overflow")})
	select {
	case <-w.overflow:
	default:
		t.Fatalf("expected overflow signal when exceeding buffer capacity %d", rawFilePendingBufSize)
	}

	// Verify zero leaked pendingRaw slots after all edge cases.
	time.Sleep(30 * time.Millisecond)
	env.rt.mu.RLock()
	mc := env.rt.machines[machineID]
	env.rt.mu.RUnlock()
	mc.pendMu.Lock()
	leaked := len(mc.pendingRaw)
	mc.pendMu.Unlock()
	if leaked != 0 {
		t.Fatalf("expected 0 leaked mc.pendingRaw slots, got %d", leaked)
	}
}
