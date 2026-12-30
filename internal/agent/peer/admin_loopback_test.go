package peer

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestAdminLoopbackTokenAuthSymlinkGuardAndCloseCleanup(t *testing.T) {
	dir := t.TempDir()
	_, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:   "m_lb_admin",
		PeerEnabled: true,
		Mode:        config.ModeControl,
	}
	g, err := guard.New(cfg, filepath.Join(dir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := client.NewTunnelClient(cfg, mPriv, g, nil)
	st, err := NewStore(filepath.Join(dir, "peers_trusted.json"), true)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	pm := NewPairingManager()
	srv, err := NewServer(ServerOptions{
		MachineID:  cfg.MachineID,
		ListenAddr: "127.0.0.1:0",
		PrivKey:    mPriv,
		Store:      st,
		Pairing:    pm,
		Guard:      g,
		Transport:  tc,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	defer srv.Close()

	// 1. Refuse to start when tokenFilePath is a symlink.
	if runtime.GOOS != "windows" {
		target := filepath.Join(dir, "real-target.json")
		if err := os.WriteFile(target, []byte("{}"), 0o600); err != nil {
			t.Fatalf("write target: %v", err)
		}
		symPath := filepath.Join(dir, "sym-admin.json")
		if err := os.Symlink(target, symPath); err != nil {
			t.Fatalf("Symlink: %v", err)
		}
		symSrv, err := NewAdminUDSServer(AdminUDSOptions{
			TokenFilePath: symPath,
			Server:        srv,
			Store:         st,
			Pairing:       pm,
			Guard:         g,
			Transport:     tc,
		})
		if err != nil {
			t.Fatalf("NewAdminUDSServer(sym): %v", err)
		}
		if err := symSrv.Start(ctx); err == nil {
			_ = symSrv.Close()
			t.Fatalf("expected loopback admin server to reject symlink tokenFilePath")
		}
	}

	// 2. Start valid loopback admin server.
	tokenPath := filepath.Join(dir, DefaultAdminTokenFileName)
	adminSrv, err := NewAdminUDSServer(AdminUDSOptions{
		TokenFilePath: tokenPath,
		Server:        srv,
		Store:         st,
		Pairing:       pm,
		Guard:         g,
		Transport:     tc,
		LocalAddressesFn: func(_ context.Context) LocalNetworkAddresses {
			return LocalNetworkAddresses{LANAddresses: []string{"192.168.1.42"}}
		},
	})
	if err != nil {
		t.Fatalf("NewAdminUDSServer: %v", err)
	}
	if err := adminSrv.Start(ctx); err != nil {
		t.Fatalf("adminSrv.Start: %v", err)
	}
	defer adminSrv.Close()

	// Verify 0600 permissions and JSON content.
	info, err := os.Lstat(tokenPath)
	if err != nil {
		t.Fatalf("Lstat token file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 mode on peer-admin.json, got %o", info.Mode().Perm())
	}
	raw, err := os.ReadFile(tokenPath)
	if err != nil {
		t.Fatalf("ReadFile token file: %v", err)
	}
	var rec adminTokenFileRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("Unmarshal token file: %v", err)
	}
	if rec.Addr == "" || !strings.HasPrefix(rec.Addr, "127.0.0.1:") {
		t.Fatalf("expected 127.0.0.1:<port> addr, got %q", rec.Addr)
	}
	if len(rec.Token) != 64 {
		t.Fatalf("expected 64-char hex token, got len=%d", len(rec.Token))
	}
	if _, err := hex.DecodeString(rec.Token); err != nil {
		t.Fatalf("expected valid hex token: %v", err)
	}

	hc := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
		},
	}
	baseURL := "http://" + rec.Addr

	// 3. Missing Bearer token -> 401.
	resp, err := hc.Get(baseURL + "/admin/status")
	if err != nil {
		t.Fatalf("GET without token: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	// 4. Wrong Bearer token -> 401.
	reqBad, _ := http.NewRequest(http.MethodGet, baseURL+"/admin/status", nil)
	reqBad.Header.Set("Authorization", "Bearer "+strings.Repeat("0", 64))
	respBad, err := hc.Do(reqBad)
	if err != nil {
		t.Fatalf("GET wrong token: %v", err)
	}
	_ = respBad.Body.Close()
	if respBad.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong token, got %d", respBad.StatusCode)
	}

	// 5. Browser Origin header even with valid token -> 403.
	reqOrigin, _ := http.NewRequest(http.MethodGet, baseURL+"/admin/status", nil)
	reqOrigin.Header.Set("Authorization", "Bearer "+rec.Token)
	reqOrigin.Header.Set("Origin", "http://evil.example")
	respOrigin, err := hc.Do(reqOrigin)
	if err != nil {
		t.Fatalf("GET with Origin: %v", err)
	}
	_ = respOrigin.Body.Close()
	if respOrigin.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 with Origin header, got %d", respOrigin.StatusCode)
	}

	// 6. Non-loopback RemoteAddr, Host rebinding, Sec-Fetch-Site, and multi-Authorization rejected.
	mw := requireLoopbackBearerAuth(rec.Addr, rec.Token, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	rr := httptest.NewRecorder()
	nonLoopReq := httptest.NewRequest(http.MethodGet, "/admin/status", nil)
	nonLoopReq.RemoteAddr = "192.168.1.99:55555"
	nonLoopReq.Host = rec.Addr
	nonLoopReq.Header.Set("Authorization", "Bearer "+rec.Token)
	mw.ServeHTTP(rr, nonLoopReq)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback RemoteAddr, got %d", rr.Code)
	}

	// DNS rebinding Host header mismatch -> 403.
	rrHost := httptest.NewRecorder()
	badHostReq := httptest.NewRequest(http.MethodGet, "/admin/status", nil)
	badHostReq.RemoteAddr = "127.0.0.1:55555"
	badHostReq.Host = "evil.example:8080"
	badHostReq.Header.Set("Authorization", "Bearer "+rec.Token)
	mw.ServeHTTP(rrHost, badHostReq)
	if rrHost.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for Host header mismatch, got %d", rrHost.Code)
	}

	// Browser Sec-Fetch-Site header -> 403.
	reqSecFetch, _ := http.NewRequest(http.MethodGet, baseURL+"/admin/status", nil)
	reqSecFetch.Header.Set("Authorization", "Bearer "+rec.Token)
	reqSecFetch.Header.Set("Sec-Fetch-Site", "cross-site")
	respSecFetch, err := hc.Do(reqSecFetch)
	if err != nil {
		t.Fatalf("GET with Sec-Fetch-Site: %v", err)
	}
	_ = respSecFetch.Body.Close()
	if respSecFetch.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 with Sec-Fetch-Site header, got %d", respSecFetch.StatusCode)
	}

	// Multiple Authorization headers -> 401.
	rrMultiAuth := httptest.NewRecorder()
	multiAuthReq := httptest.NewRequest(http.MethodGet, "/admin/status", nil)
	multiAuthReq.RemoteAddr = "127.0.0.1:55555"
	multiAuthReq.Host = rec.Addr
	multiAuthReq.Header.Add("Authorization", "Bearer "+rec.Token)
	multiAuthReq.Header.Add("Authorization", "Bearer "+strings.Repeat("1", 64))
	mw.ServeHTTP(rrMultiAuth, multiAuthReq)
	if rrMultiAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for duplicate Authorization headers, got %d", rrMultiAuth.Code)
	}

	// 7. Valid Bearer token -> 200 status + pairing-code generation.
	reqOK, _ := http.NewRequest(http.MethodGet, baseURL+"/admin/status", nil)
	reqOK.Header.Set("Authorization", "Bearer "+rec.Token)
	respOK, err := hc.Do(reqOK)
	if err != nil {
		t.Fatalf("GET valid token: %v", err)
	}
	var stResp protocol.PeerStatusResponse
	if err := json.NewDecoder(respOK.Body).Decode(&stResp); err != nil {
		_ = respOK.Body.Close()
		t.Fatalf("decode status: %v", err)
	}
	_ = respOK.Body.Close()
	if respOK.StatusCode != http.StatusOK || stResp.MachineID != "m_lb_admin" || !stResp.Discoverable {
		t.Fatalf("unexpected status response: code=%d body=%+v", respOK.StatusCode, stResp)
	}

	// 8. Concurrent pairing-wait unblocked on Close() and peer-admin.json removed cleanly.
	waitDone := make(chan int, 1)
	go func() {
		reqW, _ := http.NewRequest(http.MethodGet, baseURL+"/admin/pairing-wait?timeout=60", nil)
		reqW.Header.Set("Authorization", "Bearer "+rec.Token)
		r, err := hc.Do(reqW)
		if err != nil {
			waitDone <- -1
			return
		}
		_ = r.Body.Close()
		waitDone <- r.StatusCode
	}()
	subDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(subDeadline) {
		pm.mu.Lock()
		n := len(pm.subs)
		pm.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	if err := adminSrv.Close(); err != nil {
		t.Fatalf("adminSrv.Close: %v", err)
	}
	select {
	case code := <-waitDone:
		if code != http.StatusServiceUnavailable && code != -1 {
			t.Fatalf("expected pairing-wait to abort on Close, got HTTP %d", code)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("pairing-wait leaked after adminSrv.Close()")
	}

	if _, err := os.Lstat(tokenPath); !os.IsNotExist(err) {
		t.Fatalf("expected peer-admin.json removed after Close(), err=%v", err)
	}

	// 9. Newer instance overwriting peer-admin.json must NOT be deleted when older instance closes.
	oldAdmin, err := NewAdminUDSServer(AdminUDSOptions{
		TokenFilePath: tokenPath,
		Server:        srv,
		Store:         st,
		Pairing:       pm,
		Guard:         g,
		Transport:     tc,
	})
	if err != nil {
		t.Fatalf("NewAdminUDSServer(old): %v", err)
	}
	if err := oldAdmin.Start(ctx); err != nil {
		t.Fatalf("oldAdmin.Start: %v", err)
	}
	newAdmin, err := NewAdminUDSServer(AdminUDSOptions{
		TokenFilePath: tokenPath,
		Server:        srv,
		Store:         st,
		Pairing:       pm,
		Guard:         g,
		Transport:     tc,
	})
	if err != nil {
		_ = oldAdmin.Close()
		t.Fatalf("NewAdminUDSServer(new): %v", err)
	}
	if err := newAdmin.Start(ctx); err != nil {
		_ = oldAdmin.Close()
		t.Fatalf("newAdmin.Start: %v", err)
	}
	defer newAdmin.Close()

	newRawBefore, err := os.ReadFile(tokenPath)
	if err != nil {
		t.Fatalf("read new peer-admin.json: %v", err)
	}
	if err := oldAdmin.Close(); err != nil {
		t.Fatalf("oldAdmin.Close: %v", err)
	}
	newRawAfter, err := os.ReadFile(tokenPath)
	if err != nil {
		t.Fatalf("expected newer peer-admin.json to survive oldAdmin.Close(): %v", err)
	}
	if string(newRawAfter) != string(newRawBefore) {
		t.Fatalf("newer peer-admin.json altered by oldAdmin.Close()")
	}
}
