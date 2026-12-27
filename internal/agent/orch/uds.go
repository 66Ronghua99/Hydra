package orch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/udsauth"
)

const DefaultMaxUDSBodyBytes = 1 << 20 // 1 MiB

// UDSServer manages the lifecycle of a local HTTP-over-Unix-domain-socket server
// with a 0700 parent directory, 0600 socket permissions, non-socket overwrite refusal,
// and peer credential verification via udsauth.
type UDSServer struct {
	sockPath     string
	handler      http.Handler
	peerVerifier udsauth.PeerVerifier
	mu           sync.Mutex
	ln           net.Listener
	srv          *http.Server
	bound        bool
	closedCh     chan struct{}
	closeOnce    sync.Once
}

// NewUDSServer constructs a UDSServer bound to sockPath serving handler.
func NewUDSServer(sockPath string, handler http.Handler, peerVerifier udsauth.PeerVerifier) *UDSServer {
	return &UDSServer{
		sockPath:     strings.TrimSpace(sockPath),
		handler:      handler,
		peerVerifier: peerVerifier,
		closedCh:     make(chan struct{}),
	}
}

// SockPath returns the Unix socket filesystem path.
func (u *UDSServer) SockPath() string {
	if u == nil {
		return ""
	}
	return u.sockPath
}

// SetPeerVerifier overrides the peer credential verifier prior to Start (primarily for tests).
func (u *UDSServer) SetPeerVerifier(v udsauth.PeerVerifier) {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.peerVerifier = v
	u.mu.Unlock()
}

// Start creates the 0700 parent directory and 0600 Unix domain socket (refusing to
// overwrite any existing non-socket file) and begins serving requests until ctx or Close.
func (u *UDSServer) Start(ctx context.Context) error {
	if u == nil || strings.TrimSpace(u.sockPath) == "" {
		return fmt.Errorf("uds socket path must not be empty")
	}
	if u.handler == nil {
		return fmt.Errorf("uds handler is required")
	}
	dir := filepath.Dir(u.sockPath)
	if err := EnsureDirNoSymlink(dir); err != nil {
		return fmt.Errorf("prepare uds dir: %w", err)
	}
	if info, err := os.Lstat(u.sockPath); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("refusing to overwrite non-socket file at %q", u.sockPath)
		}
		if err := os.Remove(u.sockPath); err != nil {
			return fmt.Errorf("remove stale socket: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("lstat socket: %w", err)
	}

	ln, err := net.Listen("unix", u.sockPath)
	if err != nil {
		return fmt.Errorf("listen unix %s: %w", u.sockPath, err)
	}
	if err := os.Chmod(u.sockPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(u.sockPath)
		return fmt.Errorf("chmod unix socket: %w", err)
	}

	u.mu.Lock()
	pv := u.peerVerifier
	u.mu.Unlock()
	ln = udsauth.WrapListener(ln, pv)

	srv := &http.Server{
		Handler:           u.handler,
		ReadHeaderTimeout: 5 * time.Second,
	}

	u.mu.Lock()
	u.ln = ln
	u.srv = srv
	u.bound = true
	u.mu.Unlock()

	go func() {
		select {
		case <-ctx.Done():
			_ = u.Close()
		case <-u.closedCh:
		}
	}()
	go func() {
		_ = srv.Serve(ln)
	}()
	return nil
}

// Close gracefully shuts down the UDS server and removes its socket file.
func (u *UDSServer) Close() error {
	if u == nil {
		return nil
	}
	u.closeOnce.Do(func() {
		close(u.closedCh)
	})
	u.mu.Lock()
	srv := u.srv
	ln := u.ln
	wasBound := u.bound
	u.srv = nil
	u.ln = nil
	u.bound = false
	u.mu.Unlock()

	if srv != nil {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(shutCtx)
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
	if wasBound {
		if info, err := os.Lstat(u.sockPath); err == nil && info.Mode()&os.ModeSocket != 0 {
			_ = os.Remove(u.sockPath)
		}
	}
	return nil
}

// DecodeJSONBody reads up to maxBytes (defaulting to 1 MiB) from r.Body and unmarshals JSON into dst.
func DecodeJSONBody(r *http.Request, dst any, maxBytes int64) error {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxUDSBodyBytes
	}
	defer r.Body.Close()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return err
	}
	if int64(len(body)) > maxBytes {
		return fmt.Errorf("request body exceeds %d byte limit", maxBytes)
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil
	}
	return json.Unmarshal(body, dst)
}

// WriteJSON writes a JSON response with status code and HTML escaping disabled.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

// EnsureDirNoSymlink ensures dir exists as a real 0700 directory (never a symlink).
func EnsureDirNoSymlink(dir string) error {
	if info, err := os.Lstat(dir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink not permitted at %q", dir)
		}
		if !info.IsDir() {
			return fmt.Errorf("expected directory at %q", dir)
		}
		return os.Chmod(dir, 0o700)
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("symlink or non-directory not permitted at %q", dir)
	}
	return os.Chmod(dir, 0o700)
}

// WriteTokenFile atomically writes a 0600 regular file inside a verified non-symlink
// 0700 directory, refusing symlinks at both directory and target file levels.
func WriteTokenFile(dir, filename string, data []byte) (string, error) {
	if filename == "" || filename == "." || filename == ".." || strings.ContainsAny(filename, "/\\\x00\r\n") {
		return "", fmt.Errorf("invalid token filename %q", filename)
	}
	if err := EnsureDirNoSymlink(dir); err != nil {
		return "", err
	}
	target := filepath.Join(dir, filename)
	if err := EnsureContainedPath(dir, target); err != nil {
		return "", err
	}
	if info, err := os.Lstat(target); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return "", fmt.Errorf("symlink or non-regular token file not permitted at %q", target)
		}
	} else if !os.IsNotExist(err) {
		return "", err
	}

	tmp, err := os.CreateTemp(dir, ".tok-*")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return "", err
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	return target, nil
}

// ReadVerifiedTokenFile reads a regular non-symlink token/context file strictly contained in dir.
func ReadVerifiedTokenFile(dir, filename string, maxBytes int64) ([]byte, error) {
	target := filepath.Join(dir, filename)
	return ReadFileNoSymlink(dir, target, maxBytes)
}

// CleanupStaleTokenFiles removes stale regular files in dir for which keep(name) returns false.
func CleanupStaleTokenFiles(dir string, keep func(name string) bool) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	info, err := os.Lstat(dir)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if keep != nil && keep(name) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, name))
	}
}

// ShellQuoteArg quotes s for POSIX sh when it contains whitespace or shell metacharacters.
func ShellQuoteArg(s string) string {
	if s == "" {
		return "''"
	}
	safe := true
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '/' || c == '.' || c == '_' || c == '-' || c == ':' || c == '+' || c == '@' {
			continue
		}
		safe = false
		break
	}
	if safe {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ResolveCLIBinary locates a runnable absolute path to binary name, checking
// sibling directory of the current executable, PATH, and standard user/system
// bin directories (plus optional extraDirs). Returns (path, true) if found.
func ResolveCLIBinary(name string, extraDirs ...string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", false
	}
	var candidates []string
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), name))
	}
	if found, err := exec.LookPath(name); err == nil && strings.TrimSpace(found) != "" {
		candidates = append(candidates, found)
	}
	for _, d := range extraDirs {
		if d = strings.TrimSpace(d); d != "" {
			candidates = append(candidates, filepath.Join(d, name))
		}
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		candidates = append(candidates, filepath.Join(home, ".local", "bin", name))
	}
	candidates = append(candidates, filepath.Join("/opt/homebrew/bin", name), filepath.Join("/usr/local/bin", name))

	for _, c := range candidates {
		if abs, err := filepath.Abs(c); err == nil {
			c = abs
		} else {
			c = filepath.Clean(c)
		}
		if procutil.IsRunnableBinary(c) {
			return c, true
		}
	}
	return "", false
}
