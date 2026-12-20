package hubdial

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/tailscale"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

// Mode controls how agent-server dials the Hub for Enroll and outbound WSS tunnels.
// It is strictly local to config.yaml and completely isolated from updater/runtime network config.
type Mode string

const (
	ModeDirect       Mode = "direct"
	ModeTailscaleUDS Mode = "tailscale_uds"
	ModeProxy        Mode = "proxy"

	defaultDialTimeout = 15 * time.Second
)

// TransportConfig configures how agent-server connects to the Hub.
// This struct must NEVER be exposed to remote Hub read/write RPCs.
type TransportConfig struct {
	Mode            Mode   `yaml:"mode,omitempty"`
	TailscaleSocket string `yaml:"tailscale_socket,omitempty"`
	TailscaleBin    string `yaml:"tailscale_bin,omitempty"`
	ProxyURL        string `yaml:"proxy_url,omitempty"`
}

// Options configures optional HTTP client parameters for dialing the Hub.
type Options struct {
	DialTimeout   time.Duration
	ClientTimeout time.Duration
	CheckRedirect func(req *http.Request, via []*http.Request) error
	TLSConfig     *tls.Config
}

// Normalize trims whitespace and defaults an empty Mode to ModeDirect.
func Normalize(cfg TransportConfig) TransportConfig {
	mode := Mode(strings.ToLower(strings.TrimSpace(string(cfg.Mode))))
	if mode == "" {
		mode = ModeDirect
	}
	return TransportConfig{
		Mode:            mode,
		TailscaleSocket: strings.TrimSpace(cfg.TailscaleSocket),
		TailscaleBin:    strings.TrimSpace(cfg.TailscaleBin),
		ProxyURL:        strings.TrimSpace(cfg.ProxyURL),
	}
}

// Validate validates a Hub TransportConfig fail-closed without leaking proxy credentials.
func Validate(cfg TransportConfig) error {
	if hasControlChars(string(cfg.Mode)) {
		return fmt.Errorf("hub_transport.mode contains control characters")
	}
	if hasControlChars(cfg.TailscaleSocket) {
		return fmt.Errorf("hub_transport.tailscale_socket contains control characters")
	}
	if hasControlChars(cfg.TailscaleBin) {
		return fmt.Errorf("hub_transport.tailscale_bin contains control characters")
	}
	if hasControlChars(cfg.ProxyURL) {
		return fmt.Errorf("hub_transport.proxy_url contains control characters")
	}

	norm := Normalize(cfg)
	switch norm.Mode {
	case ModeDirect:
		if norm.TailscaleBin != "" {
			if err := tailscale.ValidateBinaryPath(norm.TailscaleBin); err != nil {
				return fmt.Errorf("hub_transport.tailscale_bin: %w", err)
			}
		}
		if norm.TailscaleSocket != "" {
			if err := tailscale.ValidateSocketPath(norm.TailscaleSocket); err != nil {
				return fmt.Errorf("hub_transport.tailscale_socket: %w", err)
			}
		}
		if norm.ProxyURL != "" {
			if _, err := parseProxyURL(norm.ProxyURL); err != nil {
				return fmt.Errorf("hub_transport.proxy_url: %w", err)
			}
		}
		return nil

	case ModeTailscaleUDS:
		if norm.TailscaleSocket == "" {
			return fmt.Errorf("hub_transport.tailscale_socket is required when mode is %q", ModeTailscaleUDS)
		}
		if err := tailscale.ValidateSocketPath(norm.TailscaleSocket); err != nil {
			return fmt.Errorf("hub_transport.tailscale_socket: %w", err)
		}
		if norm.TailscaleBin != "" {
			if err := tailscale.ValidateBinaryPath(norm.TailscaleBin); err != nil {
				return fmt.Errorf("hub_transport.tailscale_bin: %w", err)
			}
		}
		return nil

	case ModeProxy:
		if norm.ProxyURL == "" {
			return fmt.Errorf("hub_transport.proxy_url is required when mode is %q", ModeProxy)
		}
		if _, err := parseProxyURL(norm.ProxyURL); err != nil {
			return fmt.Errorf("hub_transport.proxy_url: %w", err)
		}
		return nil

	default:
		return fmt.Errorf("invalid hub_transport.mode %q (must be direct, tailscale_uds, or proxy)", cfg.Mode)
	}
}

// NewHTTPClient constructs an *http.Client pinned to hubURL according to cfg.
// It always enforces TLS >= 1.2 and never leaks proxy credentials in returned errors.
func NewHTTPClient(hubURL string, cfg TransportConfig, opts Options) (*http.Client, error) {
	if err := Validate(cfg); err != nil {
		return nil, err
	}
	targetHost, targetPort, err := parsePinnedHubTarget(hubURL)
	if err != nil {
		return nil, err
	}

	dialTimeout := opts.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = defaultDialTimeout
	}

	var tlsCfg *tls.Config
	if opts.TLSConfig != nil {
		tlsCfg = opts.TLSConfig.Clone()
		if tlsCfg.MinVersion < tls.VersionTLS12 {
			tlsCfg.MinVersion = tls.VersionTLS12
		}
	} else {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}

	tr := &http.Transport{
		Proxy:                 nil,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		IdleConnTimeout:       30 * time.Second,
		TLSClientConfig:       tlsCfg,
	}

	norm := Normalize(cfg)
	switch norm.Mode {
	case ModeDirect:
		tr.DialContext = (&net.Dialer{
			Timeout:   dialTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext

	case ModeTailscaleUDS:
		tr.DialContext = newTailscaleUDSDialContext(targetHost, targetPort, norm.TailscaleSocket, norm.TailscaleBin)

	case ModeProxy:
		parsedProxy, err := parseProxyURL(norm.ProxyURL)
		if err != nil {
			return nil, err
		}
		proxyHost := canonicalHost(parsedProxy.Hostname())
		proxyPort := parsedProxy.Port()
		if proxyPort == "" {
			proxyPort = defaultPortForScheme(parsedProxy.Scheme)
		}
		proxyAddr := net.JoinHostPort(proxyHost, proxyPort)

		switch strings.ToLower(parsedProxy.Scheme) {
		case "http", "https":
			tr.Proxy = http.ProxyURL(parsedProxy)
			tr.DialContext = newProxyOnlyTCPDialContext(proxyHost, proxyPort, proxyAddr, norm.ProxyURL, dialTimeout)
		case "socks5", "socks5h":
			tr.Proxy = nil
			tr.DialContext = newSOCKS5PinnedDialContext(parsedProxy, proxyAddr, targetHost, targetPort, norm.ProxyURL, dialTimeout)
		default:
			return nil, fmt.Errorf("unsupported hub proxy scheme %q", parsedProxy.Scheme)
		}
	}

	return &http.Client{
		Transport:     tr,
		Timeout:       opts.ClientTimeout,
		CheckRedirect: opts.CheckRedirect,
	}, nil
}

func newTailscaleUDSDialContext(
	pinnedHost string,
	pinnedPort string,
	socketPath string,
	explicitBin string,
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	pinnedAddr := net.JoinHostPort(pinnedHost, pinnedPort)
	cleanSock := filepath.Clean(socketPath)

	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		switch network {
		case "tcp", "tcp4", "tcp6":
		default:
			return nil, fmt.Errorf("refusing tailscale_uds dial for unsupported network %q", network)
		}
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
		}
		normHost := canonicalHost(host)
		if normHost != pinnedHost || port != pinnedPort {
			return nil, fmt.Errorf("refusing tailscale_uds dial to %s: only pinned hub %s is allowed", addr, pinnedAddr)
		}
		if err := tailscale.ValidatePrivateSocketPath(cleanSock, true); err != nil {
			return nil, fmt.Errorf("tailscale_uds socket check failed: %w", err)
		}
		if err := tailscale.ValidateHost(normHost); err != nil {
			return nil, fmt.Errorf("tailscale_uds host validation failed: %w", err)
		}
		if _, err := tailscale.ValidatePortString(port); err != nil {
			return nil, fmt.Errorf("tailscale_uds port validation failed: %w", err)
		}
		bin, err := tailscale.FindBinary(explicitBin)
		if err != nil {
			return nil, fmt.Errorf("resolve tailscale binary: %w", err)
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		// Explicit OS pipes give native Go netpoller deadline support on *os.File
		// and clean synchronous reaping in Close() without leaking goroutines.
		childInR, parentInW, err := os.Pipe()
		if err != nil {
			return nil, fmt.Errorf("create tailscale nc stdin pipe: %w", err)
		}
		parentOutR, childOutW, err := os.Pipe()
		if err != nil {
			_ = childInR.Close()
			_ = parentInW.Close()
			return nil, fmt.Errorf("create tailscale nc stdout pipe: %w", err)
		}

		// Do NOT tie cmd lifetime to dialCtx (websocket.Dial cancels dialCtx immediately after upgrade).
		// Process lifetime is owned strictly by cmdNetConn.Close().
		cmd := exec.Command(bin, "--socket="+cleanSock, "nc", normHost, port)
		configureCmdProcGroup(cmd)
		cmd.Stdin = childInR
		cmd.Stdout = childOutW
		cmd.Stderr = &cappedStderr{max: 4096}

		if err := cmd.Start(); err != nil {
			_ = childInR.Close()
			_ = parentInW.Close()
			_ = parentOutR.Close()
			_ = childOutW.Close()
			return nil, fmt.Errorf("start tailscale nc: %w", err)
		}
		// Parent closes child-side pipe ends immediately so EOF propagates cleanly on child exit.
		_ = childInR.Close()
		_ = childOutW.Close()

		nc := &cmdNetConn{
			cmd:        cmd,
			r:          parentOutR,
			w:          parentInW,
			localAddr:  staticAddr("tailscale-uds:" + cleanSock),
			remoteAddr: staticAddr("tailscale:" + pinnedAddr),
		}
		if err := ctx.Err(); err != nil {
			_ = nc.Close()
			return nil, err
		}
		return nc, nil
	}
}

func newProxyOnlyTCPDialContext(
	proxyHost string,
	proxyPort string,
	proxyAddr string,
	rawProxyURL string,
	dialTimeout time.Duration,
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		switch network {
		case "tcp", "tcp4", "tcp6":
		default:
			return nil, fmt.Errorf("refusing hub proxy dial for unsupported network %q", network)
		}
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
		}
		if canonicalHost(host) != proxyHost || port != proxyPort {
			return nil, fmt.Errorf("refusing direct dial to %s: only configured hub proxy %s is allowed", addr, proxyAddr)
		}
		d := &net.Dialer{
			Timeout:   dialTimeout,
			KeepAlive: 30 * time.Second,
		}
		conn, dialErr := d.DialContext(ctx, network, proxyAddr)
		if dialErr != nil {
			return nil, redactProxyError(dialErr, rawProxyURL)
		}
		return conn, nil
	}
}

func newSOCKS5PinnedDialContext(
	parsedProxy *url.URL,
	proxyAddr string,
	pinnedHost string,
	pinnedPort string,
	rawProxyURL string,
	dialTimeout time.Duration,
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	pinnedAddr := net.JoinHostPort(pinnedHost, pinnedPort)
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		switch network {
		case "tcp", "tcp4", "tcp6":
		default:
			return nil, fmt.Errorf("refusing hub socks5 dial for unsupported network %q", network)
		}
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
		}
		normHost := canonicalHost(host)
		if normHost != pinnedHost || port != pinnedPort {
			return nil, fmt.Errorf("refusing hub socks5 dial to %s: only pinned hub %s is allowed", addr, pinnedAddr)
		}
		portNum, err := parsePortStrict(port)
		if err != nil {
			return nil, err
		}
		conn, dialErr := dialSOCKS5(ctx, parsedProxy, proxyAddr, normHost, portNum, dialTimeout)
		if dialErr != nil {
			return nil, redactProxyError(dialErr, rawProxyURL)
		}
		return conn, nil
	}
}

// cmdNetConn adapts a spawned `tailscale nc` child process's stdin/stdout pipes
// to net.Conn with deterministic synchronous process termination and reaping on Close().
type cmdNetConn struct {
	cmd        *exec.Cmd
	r          *os.File
	w          *os.File
	localAddr  net.Addr
	remoteAddr net.Addr
	closeOnce  sync.Once
	closeErr   error
}

func (c *cmdNetConn) Read(p []byte) (int, error)  { return c.r.Read(p) }
func (c *cmdNetConn) Write(p []byte) (int, error) { return c.w.Write(p) }

func (c *cmdNetConn) Close() error {
	c.closeOnce.Do(func() {
		wErr := c.w.Close()
		rErr := c.r.Close()
		killCmdProcGroup(c.cmd)
		if c.cmd != nil {
			_ = c.cmd.Wait()
		}
		if wErr != nil && !errors.Is(wErr, os.ErrClosed) {
			c.closeErr = wErr
		} else if rErr != nil && !errors.Is(rErr, os.ErrClosed) {
			c.closeErr = rErr
		}
	})
	return c.closeErr
}

func (c *cmdNetConn) LocalAddr() net.Addr  { return c.localAddr }
func (c *cmdNetConn) RemoteAddr() net.Addr { return c.remoteAddr }

func (c *cmdNetConn) SetDeadline(t time.Time) error {
	errR := c.r.SetReadDeadline(t)
	errW := c.w.SetWriteDeadline(t)
	if errR != nil {
		return errR
	}
	return errW
}

func (c *cmdNetConn) SetReadDeadline(t time.Time) error  { return c.r.SetReadDeadline(t) }
func (c *cmdNetConn) SetWriteDeadline(t time.Time) error { return c.w.SetWriteDeadline(t) }

type staticAddr string

func (a staticAddr) Network() string { return "tcp" }
func (a staticAddr) String() string  { return string(a) }

type cappedStderr struct {
	mu  sync.Mutex
	buf bytes.Buffer
	max int
}

func (c *cappedStderr) Write(p []byte) (int, error) {
	c.mu.Lock()
	if c.max > 0 && c.buf.Len() < c.max {
		rem := c.max - c.buf.Len()
		if len(p) > rem {
			_, _ = c.buf.Write(p[:rem])
		} else {
			_, _ = c.buf.Write(p)
		}
	}
	c.mu.Unlock()
	return len(p), nil
}

func parsePinnedHubTarget(rawHubURL string) (string, string, error) {
	trimmed := strings.TrimSpace(rawHubURL)
	if trimmed == "" || hasControlChars(trimmed) {
		return "", "", fmt.Errorf("invalid hub_url")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", "", fmt.Errorf("invalid hub_url: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", fmt.Errorf("invalid hub_url scheme %q", u.Scheme)
	}
	host := canonicalHost(u.Hostname())
	if host == "" {
		return "", "", fmt.Errorf("invalid hub_url: missing host")
	}
	port := u.Port()
	if port == "" {
		port = defaultPortForScheme(scheme)
	}
	if _, err := parsePortStrict(port); err != nil {
		return "", "", fmt.Errorf("invalid hub_url port: %w", err)
	}
	return host, port, nil
}

func parseProxyURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy_url")
	}
	if u.Opaque != "" {
		return nil, fmt.Errorf("proxy_url must use standard authority format")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("unsupported proxy_url scheme %q (must be http, https, socks5, or socks5h)", u.Scheme)
	}
	if u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
		return nil, fmt.Errorf("proxy_url must have a non-empty hostname")
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" {
		return nil, fmt.Errorf("proxy_url must not contain query or fragment")
	}
	if strings.HasSuffix(u.Host, ":") {
		return nil, fmt.Errorf("proxy_url has empty port")
	}
	if p := u.Port(); p != "" {
		n, convErr := strconv.Atoi(p)
		if convErr != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("proxy_url port %q must be between 1 and 65535", p)
		}
	}
	return u, nil
}

func redactProxyError(err error, rawProxy string) error {
	if err == nil {
		return nil
	}
	trimmed := strings.TrimSpace(rawProxy)
	if trimmed == "" {
		return err
	}
	masked, hasCreds := updater.RedactProxyURL(trimmed)
	if !hasCreds {
		return err
	}
	msg := err.Error()
	replaced := strings.ReplaceAll(msg, trimmed, masked)
	if u, parseErr := url.Parse(trimmed); parseErr == nil && u.User != nil {
		replaced = strings.ReplaceAll(replaced, u.String(), masked)
		if pass, ok := u.User.Password(); ok && pass != "" {
			replaced = strings.ReplaceAll(replaced, pass, "***")
		}
	}
	if replaced == msg {
		return err
	}
	return errors.New(replaced)
}

func canonicalHost(host string) string {
	h := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if addr, err := netip.ParseAddr(h); err == nil {
		return addr.Unmap().String()
	}
	return h
}

func defaultPortForScheme(scheme string) string {
	switch strings.ToLower(scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	case "socks5", "socks5h":
		return "1080"
	default:
		return ""
	}
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}
