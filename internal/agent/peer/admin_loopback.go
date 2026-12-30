package peer

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const (
	// DefaultAdminTokenFileName stores the loopback address and bearer token for
	// local-only peer management on Windows (and cross-platform loopback tests).
	DefaultAdminTokenFileName = "peer-admin.json"

	adminLoopbackTokenBytes      = 32 // 64 lowercase hex characters
	adminLoopbackReadHeaderTime  = 5 * time.Second
	adminLoopbackIdleTime        = 30 * time.Second
	adminLoopbackMaxHeaderBytes  = 8 << 10
	adminLoopbackMaxTokenBytes   = 4 << 10
	adminLoopbackShutdownTimeout = 2 * time.Second
	adminLoopbackBearerPrefix    = "Bearer "
)

type adminTokenFileRecord struct {
	Addr  string `json:"addr"`
	Token string `json:"token"`
}

func (a *AdminUDSServer) startLoopback(ctx context.Context) error {
	tokenBytes := make([]byte, adminLoopbackTokenBytes)
	if _, err := rand.Read(tokenBytes); err != nil {
		return fmt.Errorf("generate peer admin loopback token: %w", err)
	}
	tokenHex := hex.EncodeToString(tokenBytes)
	clear(tokenBytes)

	// Reject symlink/reparse point on parent dir or existing token file before binding.
	parentDir := filepath.Dir(a.tokenFilePath)
	if err := fssec.EnsurePrivateDir(parentDir); err != nil {
		return fmt.Errorf("ensure peer admin token dir: %w", err)
	}
	if info, err := os.Lstat(parentDir); err == nil && fssec.IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to use symlink/reparse point directory %q", parentDir)
	}
	if info, err := os.Lstat(a.tokenFilePath); err == nil && fssec.IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to overwrite symlink/reparse point %q", a.tokenFilePath)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listen peer admin loopback: %w", err)
	}
	addr := ln.Addr().String()

	raw, err := json.Marshal(adminTokenFileRecord{
		Addr:  addr,
		Token: tokenHex,
	})
	if err != nil {
		_ = ln.Close()
		return fmt.Errorf("marshal peer admin token file: %w", err)
	}
	if err := fssec.WriteFileAtomic(a.tokenFilePath, raw, 0o600); err != nil {
		clear(raw)
		_ = ln.Close()
		return fmt.Errorf("write peer admin token file: %w", err)
	}
	clear(raw)

	srv := &http.Server{
		Handler:           requireLoopbackBearerAuth(addr, tokenHex, a.Handler()),
		ReadHeaderTimeout: adminLoopbackReadHeaderTime,
		IdleTimeout:       adminLoopbackIdleTime,
		MaxHeaderBytes:    adminLoopbackMaxHeaderBytes,
	}

	a.mu.Lock()
	a.loopbackSrv = srv
	a.loopbackLn = ln
	a.loopbackAddr = addr
	a.loopbackToken = tokenHex
	a.mu.Unlock()

	go func() {
		_ = srv.Serve(ln)
	}()
	if ctx != nil {
		go func() {
			select {
			case <-ctx.Done():
				_ = a.Close()
			case <-a.closedCh:
			}
		}()
	}
	return nil
}

func (a *AdminUDSServer) closeLoopback(srv *http.Server, ln net.Listener, expectedAddr, expectedToken string) error {
	var firstErr error
	if srv != nil {
		shutCtx, cancel := context.WithTimeout(context.Background(), adminLoopbackShutdownTimeout)
		if err := srv.Shutdown(shutCtx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			if closeErr := srv.Close(); closeErr != nil && !errors.Is(closeErr, http.ErrServerClosed) {
				firstErr = closeErr
			}
		}
		cancel()
	}
	if ln != nil {
		if err := ln.Close(); err != nil && !errors.Is(err, net.ErrClosed) && firstErr == nil {
			firstErr = err
		}
	}
	if a.tokenFilePath != "" && expectedAddr != "" && expectedToken != "" {
		if tokenFileMatchesInstance(a.tokenFilePath, expectedAddr, expectedToken) {
			_ = os.Remove(a.tokenFilePath)
		}
	}
	return firstErr
}

// tokenFileMatchesInstance safely verifies (without following symlinks) that
// tokenFilePath still belongs to this server's (addr, token) pair so an older
// instance closing after restart never deletes a newer instance's token file.
func tokenFileMatchesInstance(tokenFilePath, expectedAddr, expectedToken string) bool {
	linfo, err := os.Lstat(tokenFilePath)
	if err != nil || fssec.IsReparseOrSymlink(linfo) || !linfo.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(tokenFilePath)
	if err != nil {
		return false
	}
	defer f.Close()
	finfo, err := f.Stat()
	if err != nil || !os.SameFile(linfo, finfo) || !finfo.Mode().IsRegular() {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(f, adminLoopbackMaxTokenBytes+1))
	defer clear(raw)
	if err != nil || len(raw) == 0 || len(raw) > adminLoopbackMaxTokenBytes {
		return false
	}
	var rec adminTokenFileRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return false
	}
	if rec.Addr != expectedAddr || len(rec.Token) != len(expectedToken) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(rec.Token), []byte(expectedToken)) == 1
}

// requireLoopbackBearerAuth wraps an admin handler with strict loopback peer IP
// verification, Host pinning (anti-DNS-rebinding), browser Origin / Sec-Fetch-Site
// rejection, single-header Authorization enforcement, and constant-time Bearer auth.
func requireLoopbackBearerAuth(expectedAddr, expectedToken string, next http.Handler) http.Handler {
	expectedBytes := []byte(expectedToken)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRemoteAddr(r.RemoteAddr) {
			orch.WriteJSON(w, http.StatusForbidden, map[string]string{
				"code":  "ERR_FORBIDDEN",
				"error": "loopback client required",
			})
			return
		}
		if r.Host != expectedAddr {
			orch.WriteJSON(w, http.StatusForbidden, map[string]string{
				"code":  "ERR_FORBIDDEN",
				"error": "invalid host header on local admin endpoint",
			})
			return
		}
		if len(r.Header.Values("Origin")) > 0 || len(r.Header.Values("Sec-Fetch-Site")) > 0 {
			orch.WriteJSON(w, http.StatusForbidden, map[string]string{
				"code":  "ERR_FORBIDDEN",
				"error": "browser origin not permitted on local admin endpoint",
			})
			return
		}
		authVals := r.Header.Values("Authorization")
		if len(authVals) != 1 || !strings.HasPrefix(authVals[0], adminLoopbackBearerPrefix) {
			orch.WriteJSON(w, http.StatusUnauthorized, map[string]string{
				"code":  "ERR_UNAUTHORIZED",
				"error": "missing or invalid bearer token header",
			})
			return
		}
		got := authVals[0][len(adminLoopbackBearerPrefix):]
		if len(got) != len(expectedBytes) || subtle.ConstantTimeCompare([]byte(got), expectedBytes) != 1 {
			orch.WriteJSON(w, http.StatusUnauthorized, map[string]string{
				"code":  "ERR_UNAUTHORIZED",
				"error": "invalid bearer token",
			})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	if ap, err := netip.ParseAddrPort(strings.TrimSpace(remoteAddr)); err == nil {
		return ap.Addr().Unmap().IsLoopback()
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err != nil {
		return false
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return addr.Unmap().IsLoopback()
}
