package hubdial

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
)

func makeShortTempDir(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("tailscale_uds transport is Unix-only")
	}
	dir, err := os.MkdirTemp("/tmp", "hhd-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func startTLSServerWithSAN(t *testing.T, dnsName string, maxVersion uint16, handler http.Handler) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: dnsName},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{dnsName},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("ParseCertificate: %v", err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)

	srv := httptest.NewUnstartedServer(handler)
	srv.TLS = &tls.Config{
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  key,
			Leaf:        cert,
		}},
		MinVersion: tls.VersionTLS10,
		MaxVersion: maxVersion,
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, pool
}

// writeFakeTailscaleNC creates an executable script that verifies `--socket=<sock> nc <host> <port>`,
// records its PID & argv, and bridges stdin/stdout directly to the local target TCP address using python3.
func writeFakeTailscaleNC(t *testing.T, dir, targetTCPAddr, argvLog, pidLog string) string {
	t.Helper()
	stub := filepath.Join(dir, "fake-tailscale-nc.py")
	host, port, err := net.SplitHostPort(targetTCPAddr)
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}
	py := `#!/usr/bin/env python3
import os, select, socket, sys

with open(` + strconv.Quote(argvLog) + `, "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")
with open(` + strconv.Quote(pidLog) + `, "a") as f:
    f.write(str(os.getpid()) + "\n")

sock = socket.create_connection((` + strconv.Quote(host) + `, ` + port + `))
sock.setblocking(False)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
os.set_blocking(stdin_fd, False)

try:
    while True:
        r, _, _ = select.select([stdin_fd, sock], [], [], 0.5)
        if stdin_fd in r:
            data = os.read(stdin_fd, 65536)
            if not data:
                break
            sock.sendall(data)
        if sock in r:
            data = sock.recv(65536)
            if not data:
                break
            view = memoryview(data)
            written = 0
            while written < len(view):
                n = os.write(stdout_fd, view[written:])
                written += n
finally:
    sock.close()
`
	if err := os.WriteFile(stub, []byte(py), 0o700); err != nil {
		t.Fatalf("WriteFile stub: %v", err)
	}
	return stub
}

func TestValidateTransportConfig(t *testing.T) {
	if err := Validate(TransportConfig{}); err != nil {
		t.Fatalf("empty config should default to direct: %v", err)
	}
	if err := Validate(TransportConfig{Mode: ModeTailscaleUDS}); err == nil {
		t.Fatalf("tailscale_uds without socket should fail")
	}
	if err := Validate(TransportConfig{Mode: ModeTailscaleUDS, TailscaleSocket: "rel/sock"}); err == nil {
		t.Fatalf("tailscale_uds with relative socket should fail")
	}
	if err := Validate(TransportConfig{Mode: ModeTailscaleUDS, TailscaleSocket: "/tmp/ts/ts.sock", TailscaleBin: "-bad"}); err == nil {
		t.Fatalf("tailscale_uds with leading '-' bin should fail")
	}
	if err := Validate(TransportConfig{Mode: ModeProxy}); err == nil {
		t.Fatalf("proxy without proxy_url should fail")
	}
	if err := Validate(TransportConfig{Mode: ModeProxy, ProxyURL: "ftp://user:secret@127.0.0.1:21"}); err == nil {
		t.Fatalf("unsupported proxy scheme should fail")
	}
	if err := Validate(TransportConfig{Mode: ModeProxy, ProxyURL: "socks5h://alice:pw@100.64.0.10:1080"}); err != nil {
		t.Fatalf("valid socks5h tailnet proxy should pass: %v", err)
	}
}

func TestTailscaleUDSDialPinnedTargetTLSAndZeroZombies(t *testing.T) {
	base := makeShortTempDir(t)
	privDir := filepath.Join(base, "ts")
	if err := os.Mkdir(privDir, 0o700); err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	sockPath := filepath.Join(privDir, "tailscaled.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer ln.Close()

	const magicHost = "hydra-hub.tail1234.ts.net"
	tlsSrv, pool := startTLSServerWithSAN(t, magicHost, tls.VersionTLS13, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("hello-over-uds-tls:" + r.Host))
	}))
	_, tlsPort, _ := net.SplitHostPort(tlsSrv.Listener.Addr().String())
	hubURL := fmt.Sprintf("https://%s:%s", magicHost, tlsPort)

	argvLog := filepath.Join(base, "argv.log")
	pidLog := filepath.Join(base, "pid.log")
	stubBin := writeFakeTailscaleNC(t, base, tlsSrv.Listener.Addr().String(), argvLog, pidLog)

	hc, err := NewHTTPClient(hubURL, TransportConfig{
		Mode:            ModeTailscaleUDS,
		TailscaleSocket: sockPath,
		TailscaleBin:    stubBin,
	}, Options{
		DialTimeout:   5 * time.Second,
		ClientTimeout: 10 * time.Second,
		TLSConfig:     &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
	})
	if err != nil {
		t.Fatalf("NewHTTPClient: %v", err)
	}

	// 1. Pinned target succeeds with full TLS SAN verification over fake tailscale nc pipe.
	resp, err := hc.Get(hubURL + "/healthz")
	if err != nil {
		t.Fatalf("GET over tailscale_uds failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "hello-over-uds-tls:") {
		t.Fatalf("unexpected response: status=%d body=%q", resp.StatusCode, string(body))
	}
	hc.CloseIdleConnections()

	// Verify exact argv invocation.
	argvRaw, err := os.ReadFile(argvLog)
	if err != nil {
		t.Fatalf("ReadFile argvLog: %v", err)
	}
	wantArgv := fmt.Sprintf("--socket=%s nc %s %s", sockPath, magicHost, tlsPort)
	if !strings.Contains(string(argvRaw), wantArgv) {
		t.Fatalf("argv mismatch: got %q want substring %q", string(argvRaw), wantArgv)
	}

	// Verify spawned tailscale nc child process was cleanly reaped (zero zombies/orphans).
	pidRaw, err := os.ReadFile(pidLog)
	if err != nil {
		t.Fatalf("ReadFile pidLog: %v", err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(pidRaw)), "\n") {
		pid, convErr := strconv.Atoi(strings.TrimSpace(line))
		if convErr != nil || pid <= 0 {
			continue
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if !procutil.IsPIDAlive(pid) {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if procutil.IsPIDAlive(pid) {
			t.Fatalf("tailscale nc child pid %d is still alive after CloseIdleConnections", pid)
		}
	}

	// 2. Non-pinned host or port must be rejected fail-closed before spawning tailscale nc.
	if _, err := hc.Get(fmt.Sprintf("https://evil.tail1234.ts.net:%s/healthz", tlsPort)); err == nil || !strings.Contains(err.Error(), "only pinned hub") {
		t.Fatalf("expected non-pinned host rejection, got: %v", err)
	}
	if _, err := hc.Get(fmt.Sprintf("https://%s:22/healthz", magicHost)); err == nil || !strings.Contains(err.Error(), "only pinned hub") {
		t.Fatalf("expected non-pinned port rejection, got: %v", err)
	}

	// 3. Permissive parent directory (0755) must fail closed on dial.
	if err := os.Chmod(privDir, 0o755); err != nil {
		t.Fatalf("Chmod 0755: %v", err)
	}
	defer func() { _ = os.Chmod(privDir, 0o700) }()
	if _, err := hc.Get(hubURL + "/healthz"); err == nil || !strings.Contains(err.Error(), "too permissive") {
		t.Fatalf("expected permissive socket dir rejection, got: %v", err)
	}

	// 4. TLS < 1.2 server must be rejected even over tailscale_uds.
	_ = os.Chmod(privDir, 0o700)
	oldTLSSrv, oldPool := startTLSServerWithSAN(t, magicHost, tls.VersionTLS11, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	_, oldPort, _ := net.SplitHostPort(oldTLSSrv.Listener.Addr().String())
	oldHubURL := fmt.Sprintf("https://%s:%s", magicHost, oldPort)
	oldStub := writeFakeTailscaleNC(t, base, oldTLSSrv.Listener.Addr().String(), filepath.Join(base, "old-argv.log"), filepath.Join(base, "old-pid.log"))
	oldHC, err := NewHTTPClient(oldHubURL, TransportConfig{
		Mode:            ModeTailscaleUDS,
		TailscaleSocket: sockPath,
		TailscaleBin:    oldStub,
	}, Options{
		DialTimeout:   5 * time.Second,
		ClientTimeout: 5 * time.Second,
		TLSConfig:     &tls.Config{RootCAs: oldPool, MinVersion: tls.VersionTLS10}, // NewHTTPClient must still enforce >= TLS 1.2
	})
	if err != nil {
		t.Fatalf("NewHTTPClient oldTLS: %v", err)
	}
	if _, err := oldHC.Get(oldHubURL + "/healthz"); err == nil {
		t.Fatalf("expected TLS 1.1 server to be rejected by MinVersion TLS 1.2")
	}
}

func TestSOCKS5hAuthenticatedProxyAndCredentialRedaction(t *testing.T) {
	const magicHost = "proxy-hub.tail1234.ts.net"
	tlsSrv, pool := startTLSServerWithSAN(t, magicHost, tls.VersionTLS13, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("hello-over-socks5h"))
	}))
	_, tlsPort, _ := net.SplitHostPort(tlsSrv.Listener.Addr().String())
	hubURL := fmt.Sprintf("https://%s:%s", magicHost, tlsPort)

	// Start minimal local RFC 1928 + RFC 1929 SOCKS5h proxy forwarding magicHost to tlsSrv.
	proxyLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen socks5 proxy: %v", err)
	}
	defer proxyLn.Close()

	go func() {
		for {
			c, acceptErr := proxyLn.Accept()
			if acceptErr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				var hdr [2]byte
				if _, err := io.ReadFull(conn, hdr[:]); err != nil || hdr[0] != 5 {
					return
				}
				methods := make([]byte, hdr[1])
				if _, err := io.ReadFull(conn, methods); err != nil {
					return
				}
				_, _ = conn.Write([]byte{5, 2}) // require user/pass
				var authVer [2]byte
				if _, err := io.ReadFull(conn, authVer[:]); err != nil {
					return
				}
				user := make([]byte, authVer[1])
				if _, err := io.ReadFull(conn, user); err != nil {
					return
				}
				var pLen [1]byte
				if _, err := io.ReadFull(conn, pLen[:]); err != nil {
					return
				}
				pass := make([]byte, pLen[0])
				if _, err := io.ReadFull(conn, pass); err != nil {
					return
				}
				if string(user) != "hydra" || string(pass) != "super-secret-pw" {
					_, _ = conn.Write([]byte{1, 1})
					return
				}
				_, _ = conn.Write([]byte{1, 0})

				var reqHdr [4]byte
				if _, err := io.ReadFull(conn, reqHdr[:]); err != nil || reqHdr[1] != 1 || reqHdr[3] != 3 {
					return
				}
				var dLen [1]byte
				if _, err := io.ReadFull(conn, dLen[:]); err != nil {
					return
				}
				domain := make([]byte, dLen[0])
				if _, err := io.ReadFull(conn, domain); err != nil {
					return
				}
				var pBuf [2]byte
				if _, err := io.ReadFull(conn, pBuf[:]); err != nil {
					return
				}
				_ = binary.BigEndian.Uint16(pBuf[:])
				if string(domain) != magicHost {
					_, _ = conn.Write([]byte{5, 2, 0, 1, 0, 0, 0, 0, 0, 0})
					return
				}
				up, dialErr := net.Dial("tcp", tlsSrv.Listener.Addr().String())
				if dialErr != nil {
					_, _ = conn.Write([]byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
					return
				}
				defer up.Close()
				_, _ = conn.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0})
				done := make(chan struct{}, 2)
				go func() { _, _ = io.Copy(up, conn); done <- struct{}{} }()
				go func() { _, _ = io.Copy(conn, up); done <- struct{}{} }()
				<-done
			}(c)
		}
	}()

	proxyURL := "socks5h://hydra:super-secret-pw@" + proxyLn.Addr().String()
	hc, err := NewHTTPClient(hubURL, TransportConfig{
		Mode:     ModeProxy,
		ProxyURL: proxyURL,
	}, Options{
		DialTimeout:   5 * time.Second,
		ClientTimeout: 10 * time.Second,
		TLSConfig:     &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
	})
	if err != nil {
		t.Fatalf("NewHTTPClient socks5h: %v", err)
	}
	resp, err := hc.Get(hubURL + "/healthz")
	if err != nil {
		t.Fatalf("GET over socks5h failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "hello-over-socks5h" {
		t.Fatalf("unexpected socks5h response: %d %q", resp.StatusCode, string(body))
	}

	// Bad credentials error must NEVER leak password.
	badProxyURL := "socks5h://hydra:leaked-secret-999@" + proxyLn.Addr().String()
	badHC, err := NewHTTPClient(hubURL, TransportConfig{
		Mode:     ModeProxy,
		ProxyURL: badProxyURL,
	}, Options{
		DialTimeout:   5 * time.Second,
		ClientTimeout: 5 * time.Second,
		TLSConfig:     &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
	})
	if err != nil {
		t.Fatalf("NewHTTPClient bad socks5h: %v", err)
	}
	_, err = badHC.Get(hubURL + "/healthz")
	if err == nil {
		t.Fatalf("expected bad socks5 credentials to fail")
	}
	if strings.Contains(err.Error(), "leaked-secret-999") {
		t.Fatalf("proxy error leaked password: %v", err)
	}

	// Verify ctx cancellation cleanly aborts dial.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, hubURL+"/healthz", nil)
	if _, err := hc.Do(req); err == nil {
		t.Fatalf("expected cancelled context to fail")
	}
}

func TestNewHTTPClientWeakNetworkTimeouts(t *testing.T) {
	if defaultDialTimeout != 25*time.Second {
		t.Fatalf("defaultDialTimeout = %v, want 25s", defaultDialTimeout)
	}
	hc, err := NewHTTPClient("https://hub.example.com", TransportConfig{Mode: ModeDirect}, Options{})
	if err != nil {
		t.Fatalf("NewHTTPClient: %v", err)
	}
	tr, ok := hc.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected *http.Transport, got %T", hc.Transport)
	}
	if tr.TLSHandshakeTimeout != 25*time.Second {
		t.Fatalf("TLSHandshakeTimeout = %v, want 25s", tr.TLSHandshakeTimeout)
	}
	if tr.ResponseHeaderTimeout != 25*time.Second {
		t.Fatalf("ResponseHeaderTimeout = %v, want 25s", tr.ResponseHeaderTimeout)
	}
}

func TestCappedStderrSnippetSanitizationAndTruncation(t *testing.T) {
	s := &cappedStderr{max: 4096}
	_, _ = s.Write([]byte("  \x1b[31merror:\x00 line1\r\n\tline2\x07\x7f  \u0085end  \n"))
	got := s.Snippet()
	if strings.ContainsAny(got, "\r\n\t\x00\x07\x1b\x7f") {
		t.Fatalf("Snippet retained control characters: %q", got)
	}
	if got != "[31merror: line1 line2 end" {
		t.Fatalf("unexpected sanitized snippet: %q", got)
	}

	// Verify 256-byte cap and valid UTF-8 boundary truncation.
	longBuf := &cappedStderr{max: 4096}
	_, _ = longBuf.Write([]byte(strings.Repeat("错", 100))) // 300 UTF-8 bytes
	trunc := longBuf.Snippet()
	if len(trunc) > maxStderrSnippetBytes {
		t.Fatalf("truncated snippet exceeded %d bytes: len=%d", maxStderrSnippetBytes, len(trunc))
	}
	if !utf8.ValidString(trunc) {
		t.Fatalf("truncated snippet is not valid UTF-8: %q", trunc)
	}
	if len(trunc) != 255 { // 85 * 3 bytes
		t.Fatalf("expected 255 bytes (85 3-byte runes), got %d", len(trunc))
	}
}

func TestTailscaleUDSAbnormalExitSurfacesSanitizedStderr(t *testing.T) {
	base := makeShortTempDir(t)
	privDir := filepath.Join(base, "ts")
	if err := os.Mkdir(privDir, 0o700); err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	sockPath := filepath.Join(privDir, "tailscaled.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer ln.Close()

	const magicHost = "hydra-hub.tail1234.ts.net"
	const magicPort = "443"

	// 1. Abnormal exit with multi-line + control chars + >256B stderr surfaces sanitized single-line error on EOF.
	failStub := filepath.Join(base, "fail-nc.sh")
	failScript := "#!/bin/sh\n" +
		"printf 'dial failed:\\r\\n\\tderp relay timeout\\000\\007 %s\\n' \"" + strings.Repeat("x", 320) + "\" >&2\n" +
		"exit 1\n"
	if err := os.WriteFile(failStub, []byte(failScript), 0o700); err != nil {
		t.Fatalf("WriteFile failStub: %v", err)
	}

	dialFn := newTailscaleUDSDialContext(magicHost, magicPort, sockPath, failStub)
	conn, err := dialFn(context.Background(), "tcp", net.JoinHostPort(magicHost, magicPort))
	if err != nil {
		t.Fatalf("dialFn failed: %v", err)
	}
	defer conn.Close()

	buf := make([]byte, 64)
	_, readErr := conn.Read(buf)
	if !errors.Is(readErr, io.EOF) {
		t.Fatalf("expected error wrapping io.EOF, got %v", readErr)
	}
	errMsg := readErr.Error()
	if !strings.HasPrefix(errMsg, "tailscale nc (dial failed: derp relay timeout ") {
		t.Fatalf("expected sanitized stderr prefix in read error, got %q", errMsg)
	}
	if strings.ContainsAny(errMsg, "\r\n\x00\x07") {
		t.Fatalf("read error contained control characters: %q", errMsg)
	}
	// Extract the snippet inside `tailscale nc (...): EOF` and verify <= 256 bytes.
	startIdx := strings.Index(errMsg, "(")
	endIdx := strings.LastIndex(errMsg, "):")
	if startIdx < 0 || endIdx <= startIdx {
		t.Fatalf("unexpected wrapped error format: %q", errMsg)
	}
	snippet := errMsg[startIdx+1 : endIdx]
	if len(snippet) > maxStderrSnippetBytes {
		t.Fatalf("stderr snippet in error exceeded %d bytes: len=%d", maxStderrSnippetBytes, len(snippet))
	}

	// 2. Clean exit with empty stderr preserves raw io.EOF untouched.
	cleanStub := filepath.Join(base, "clean-nc.sh")
	if err := os.WriteFile(cleanStub, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("WriteFile cleanStub: %v", err)
	}
	cleanDialFn := newTailscaleUDSDialContext(magicHost, magicPort, sockPath, cleanStub)
	cleanConn, err := cleanDialFn(context.Background(), "tcp", net.JoinHostPort(magicHost, magicPort))
	if err != nil {
		t.Fatalf("cleanDialFn failed: %v", err)
	}
	defer cleanConn.Close()
	_, cleanErr := cleanConn.Read(buf)
	if cleanErr != io.EOF {
		t.Fatalf("expected raw io.EOF on clean empty-stderr exit, got %v", cleanErr)
	}

	// 3. Write hitting EPIPE after abnormal exit also surfaces stderr.
	writeConn, err := dialFn(context.Background(), "tcp", net.JoinHostPort(magicHost, magicPort))
	if err != nil {
		t.Fatalf("dialFn for write test failed: %v", err)
	}
	defer writeConn.Close()
	// Wait until child exits and closes stdin/stdout pipes.
	_, _ = writeConn.Read(buf)
	_, writeErr := writeConn.Write([]byte("hello"))
	if writeErr == nil {
		t.Fatalf("expected write to dead tailscale nc pipe to fail")
	}
	if !strings.Contains(writeErr.Error(), "tailscale nc (dial failed: derp relay timeout") {
		t.Fatalf("expected stderr snippet in write EPIPE error, got %q", writeErr.Error())
	}
}
