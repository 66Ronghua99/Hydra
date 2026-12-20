package security

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"strconv"
	"strings"
)

// AuditLogger records Hub security audit events.
type AuditLogger interface {
	AppendAudit(actor, event, detail, ip string) error
}

// Config configures the Hub HTTP security middleware chain.
type Config struct {
	Addr                  string
	PublicURL             string
	SecureCookies         bool
	TailscaleServe        bool
	AllowFunnel           bool
	AllowedTailscaleUsers []string
	Audit                 AuditLogger
	ClientIPFunc          func(r *http.Request) string
}

type compiledConfig struct {
	tailscaleServe bool
	allowFunnel    bool

	publicScheme     string
	publicHostNorm   string
	publicOrigin     string
	publicIsLoopback bool
	publicPort       string

	listenPort string

	allowedUsers map[string]struct{}

	audit    AuditLogger
	clientIP func(r *http.Request) string
}

// ParseAllowedTailscaleUsers parses a comma-separated list of Tailscale user logins.
func ParseAllowedTailscaleUsers(raw string) ([]string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	parts := strings.Split(trimmed, ",")
	seen := make(map[string]struct{}, len(parts))
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		u := strings.ToLower(strings.TrimSpace(p))
		if u == "" {
			continue
		}
		if hasControlChars(u) || strings.ContainsAny(u, " \t") {
			return nil, fmt.Errorf("invalid allowed Tailscale user %q", p)
		}
		if _, dup := seen[u]; dup {
			continue
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("--allowed-tailscale-users must contain at least one valid user login")
	}
	return out, nil
}

// ValidateConfig validates Hub serving security flags fail-closed.
func ValidateConfig(cfg Config) error {
	_, err := compileConfig(cfg)
	return err
}

func compileConfig(cfg Config) (*compiledConfig, error) {
	rawPub := strings.TrimSpace(cfg.PublicURL)
	if rawPub == "" {
		return nil, fmt.Errorf("--public-url is required")
	}
	if hasControlChars(rawPub) {
		return nil, fmt.Errorf("--public-url contains control characters")
	}
	pubU, err := url.Parse(rawPub)
	if err != nil {
		return nil, fmt.Errorf("invalid --public-url: %w", err)
	}
	scheme := strings.ToLower(pubU.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("invalid --public-url scheme %q: must be http or https", pubU.Scheme)
	}
	if pubU.Host == "" || pubU.User != nil {
		return nil, fmt.Errorf("invalid --public-url: must specify host without userinfo")
	}
	defaultPort := defaultPortForScheme(scheme)
	pubHostNorm, pubHostname, pubPort, ok := parseAndNormalizeHostPort(pubU.Host, defaultPort)
	if !ok {
		return nil, fmt.Errorf("invalid --public-url host %q", pubU.Host)
	}

	var listenPort string
	if strings.TrimSpace(cfg.Addr) != "" {
		lHost, lPort, splitErr := net.SplitHostPort(strings.TrimSpace(cfg.Addr))
		if splitErr != nil || strings.TrimSpace(lPort) == "" {
			if cfg.TailscaleServe {
				return nil, fmt.Errorf("--tailscale-serve requires a valid loopback --addr (got %q)", cfg.Addr)
			}
		} else {
			listenPort = strings.TrimSpace(lPort)
			if cfg.TailscaleServe && !isLoopbackHostString(lHost) {
				return nil, fmt.Errorf("--tailscale-serve requires --addr to bind loopback only (127.0.0.1, ::1, or localhost), got %q", cfg.Addr)
			}
		}
	} else if cfg.TailscaleServe {
		return nil, fmt.Errorf("--tailscale-serve requires --addr to bind loopback only")
	}

	if cfg.TailscaleServe {
		if scheme != "https" {
			return nil, fmt.Errorf("--tailscale-serve requires --public-url with https:// scheme (got %q)", cfg.PublicURL)
		}
		if !cfg.SecureCookies {
			return nil, fmt.Errorf("--tailscale-serve requires --secure-cookies=true")
		}
	}

	allowedUsers := make(map[string]struct{}, len(cfg.AllowedTailscaleUsers))
	for _, rawUser := range cfg.AllowedTailscaleUsers {
		u := strings.ToLower(strings.TrimSpace(rawUser))
		if u == "" {
			continue
		}
		if hasControlChars(u) || strings.ContainsAny(u, " \t") {
			return nil, fmt.Errorf("invalid allowed Tailscale user %q", rawUser)
		}
		allowedUsers[u] = struct{}{}
	}
	if len(allowedUsers) > 0 && !cfg.TailscaleServe {
		return nil, fmt.Errorf("--allowed-tailscale-users requires --tailscale-serve")
	}

	ipFn := cfg.ClientIPFunc
	if ipFn == nil {
		ipFn = rawRemoteIP
	}

	return &compiledConfig{
		tailscaleServe:   cfg.TailscaleServe,
		allowFunnel:      cfg.AllowFunnel,
		publicScheme:     scheme,
		publicHostNorm:   pubHostNorm,
		publicOrigin:     scheme + "://" + pubHostNorm,
		publicIsLoopback: isLoopbackHostString(pubHostname),
		publicPort:       pubPort,
		listenPort:       listenPort,
		allowedUsers:     allowedUsers,
		audit:            cfg.Audit,
		clientIP:         ipFn,
	}, nil
}

// Wrap wraps next with Hub security controls:
// 1. Tailscale Funnel Fail-Closed (always active unless --allow-funnel)
// 2. Global Host allowlist (anti DNS rebinding; /healthz exempted)
// 3. Optional --allowed-tailscale-users outer wall on Owner paths
// 4. State-changing HTTP CSRF check (Origin + Sec-Fetch-Site)
func Wrap(cfg Config, next http.Handler) (http.Handler, error) {
	if next == nil {
		return nil, fmt.Errorf("next handler must not be nil")
	}
	cc, err := compileConfig(cfg)
	if err != nil {
		return nil, err
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		isHealthz := isExactPath(r, "/healthz") && (r.Method == http.MethodGet || r.Method == http.MethodHead)

		// 1. Funnel Fail-Closed: block Tailscale-Funnel-Request unless explicitly allowed.
		if !isHealthz && !cc.allowFunnel && strings.TrimSpace(r.Header.Get("Tailscale-Funnel-Request")) != "" {
			if cc.audit != nil {
				_ = cc.audit.AppendAudit("tailscale", "funnel_blocked", "path="+r.URL.Path, cc.clientIP(r))
			}
			writeJSONError(w, http.StatusForbidden, "tailscale funnel requests are disabled")
			return
		}

		// 2. Global Host allowlist (anti DNS rebinding).
		if !isHealthz && !cc.isAllowedHost(r) {
			writeJSONError(w, http.StatusForbidden, "host not allowed")
			return
		}

		// 3. Optional --allowed-tailscale-users outer wall (Owner paths only).
		// Machine endpoints (/api/machines/enroll, /ws/agent) are exempted because
		// tagged workers (e.g. tag:hydra-worker) do not carry Tailscale-User-Login.
		if cc.tailscaleServe && len(cc.allowedUsers) > 0 && !isHealthz && !isMachineAuthPath(r) {
			if !IsLoopbackRemoteAddr(r.RemoteAddr) {
				writeJSONError(w, http.StatusForbidden, "tailscale user verification requires loopback proxy")
				return
			}
			tsUser := strings.ToLower(strings.TrimSpace(r.Header.Get("Tailscale-User-Login")))
			if tsUser == "" {
				if cc.audit != nil {
					_ = cc.audit.AppendAudit("tailscale", "tailscale_user_denied", "missing Tailscale-User-Login", cc.clientIP(r))
				}
				writeJSONError(w, http.StatusForbidden, "tailscale user not allowed")
				return
			}
			if _, ok := cc.allowedUsers[tsUser]; !ok {
				if cc.audit != nil {
					_ = cc.audit.AppendAudit("tailscale", "tailscale_user_denied", "user="+tsUser, cc.clientIP(r))
				}
				writeJSONError(w, http.StatusForbidden, "tailscale user not allowed")
				return
			}
		}

		// 4. CSRF protection for state-changing HTTP requests.
		if isStateChangingMethod(r.Method) {
			if errMsg := cc.checkCSRF(r); errMsg != "" {
				writeJSONError(w, http.StatusForbidden, errMsg)
				return
			}
		}

		next.ServeHTTP(w, r)
	}), nil
}

func (cc *compiledConfig) isAllowedHost(r *http.Request) bool {
	defaultPort := defaultPortForScheme(cc.publicScheme)
	reqHostNorm, reqHostname, reqPort, ok := parseAndNormalizeHostPort(r.Host, defaultPort)
	if !ok {
		return false
	}

	if cc.tailscaleServe {
		if reqHostNorm == cc.publicHostNorm {
			return true
		}
		// Allow tailscale serve reverse proxy rewriting Host to local loopback listen address
		// ONLY when connection came from loopback and X-Forwarded-Host strictly matches --public-url.
		if IsLoopbackRemoteAddr(r.RemoteAddr) && cc.listenPort != "" {
			_, localHost, localPort, localOK := parseAndNormalizeHostPort(r.Host, "80")
			if localOK && isLoopbackHostString(localHost) && localPort == cc.listenPort {
				xfh := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
				if xfh != "" && !strings.Contains(xfh, ",") {
					xfhNorm, _, _, xfhOK := parseAndNormalizeHostPort(xfh, defaultPort)
					if xfhOK && xfhNorm == cc.publicHostNorm {
						return true
					}
				}
			}
		}
		return false
	}

	if reqHostNorm == cc.publicHostNorm {
		return true
	}
	// In local loopback dev/test mode, permit loopback host aliases (127.0.0.1 / localhost / [::1]) on the same port.
	if cc.publicIsLoopback && isLoopbackHostString(reqHostname) && reqPort == cc.publicPort {
		return true
	}
	return false
}

func (cc *compiledConfig) checkCSRF(r *http.Request) string {
	secFetch := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if secFetch != "" {
		if secFetch != "same-origin" && secFetch != "none" {
			return "cross-site request blocked"
		}
	}

	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		if !cc.isAllowedOrigin(origin) {
			return "origin not allowed"
		}
		return ""
	}

	// Neither Origin nor Sec-Fetch-Site is present:
	// Reject cookie-carrying state-changing requests (SEC-PR1-4 defense-in-depth),
	// while permitting non-browser, cookie-less machine/CLI requests (e.g. /api/machines/enroll).
	if secFetch == "" && hasAnyCookie(r) {
		return "missing origin or fetch metadata"
	}
	return ""
}

func (cc *compiledConfig) isAllowedOrigin(rawOrigin string) bool {
	if hasControlChars(rawOrigin) {
		return false
	}
	u, err := url.Parse(rawOrigin)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	if u.Path != "" && u.Path != "/" {
		return false
	}
	defaultPort := defaultPortForScheme(scheme)
	normHost, hostname, port, ok := parseAndNormalizeHostPort(u.Host, defaultPort)
	if !ok {
		return false
	}
	normOrigin := scheme + "://" + normHost
	if normOrigin == cc.publicOrigin {
		return true
	}
	if !cc.tailscaleServe && cc.publicIsLoopback && scheme == cc.publicScheme &&
		isLoopbackHostString(hostname) && port == cc.publicPort {
		return true
	}
	return false
}

func isStateChangingMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	default:
		return true
	}
}

func isExactPath(r *http.Request, target string) bool {
	if r == nil || r.URL == nil {
		return false
	}
	return r.URL.Path == target && path.Clean("/"+r.URL.Path) == target
}

func isMachineAuthPath(r *http.Request) bool {
	return isExactPath(r, "/api/machines/enroll") || isExactPath(r, "/ws/agent")
}

func hasAnyCookie(r *http.Request) bool {
	if r == nil {
		return false
	}
	for _, v := range r.Header.Values("Cookie") {
		if strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

// ValidateClientWSOrigin validates browser Origin and Sec-Fetch-Site headers for
// /ws/client WebSocket upgrades and returns an exact (non-wildcard) OriginPattern
// suitable for websocket.Accept when rawOrigin is non-empty.
func ValidateClientWSOrigin(publicURL string, tailscaleServe bool, reqHost, rawOrigin, secFetchSite string) (string, bool) {
	secFetch := strings.ToLower(strings.TrimSpace(secFetchSite))
	if secFetch != "" && secFetch != "same-origin" && secFetch != "none" {
		return "", false
	}

	origin := strings.TrimSpace(rawOrigin)
	if origin == "" {
		return "", true
	}
	if hasControlChars(origin) {
		return "", false
	}
	u, err := url.Parse(origin)
	if err != nil {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "http" && scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	if u.Path != "" && u.Path != "/" {
		return "", false
	}
	originNormHost, originHostname, originPort, ok := parseAndNormalizeHostPort(u.Host, defaultPortForScheme(scheme))
	if !ok {
		return "", false
	}
	// Reject wildcard characters so OriginPattern passed to websocket.Accept is strictly exact.
	if strings.ContainsAny(u.Host, "*?[") && !strings.HasPrefix(u.Host, "[") {
		return "", false
	}
	originNorm := scheme + "://" + originNormHost

	rawPub := strings.TrimSpace(publicURL)
	if rawPub != "" {
		pubU, pubErr := url.Parse(rawPub)
		if pubErr == nil && pubU.Host != "" && (strings.EqualFold(pubU.Scheme, "http") || strings.EqualFold(pubU.Scheme, "https")) {
			pubScheme := strings.ToLower(pubU.Scheme)
			pubNormHost, pubHostname, pubPort, pubOK := parseAndNormalizeHostPort(pubU.Host, defaultPortForScheme(pubScheme))
			if pubOK {
				pubOrigin := pubScheme + "://" + pubNormHost
				if originNorm == pubOrigin {
					return u.Host, true
				}
				if !tailscaleServe && isLoopbackHostString(pubHostname) &&
					scheme == pubScheme && isLoopbackHostString(originHostname) && originPort == pubPort {
					return u.Host, true
				}
				return "", false
			}
		}
	}

	// Fallback when publicURL is not configured (e.g. unit tests constructing Router without publicBaseURL).
	if strings.EqualFold(u.Host, strings.TrimSpace(reqHost)) {
		return u.Host, true
	}
	return "", false
}

// IsLoopbackRemoteAddr reports whether remoteAddr is a loopback IP address.
func IsLoopbackRemoteAddr(remoteAddr string) bool {
	host := rawRemoteAddrHost(remoteAddr)
	if host == "" {
		return false
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return addr.Unmap().IsLoopback()
}

func isLoopbackHostString(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" {
		return false
	}
	if h == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(h)
	if err != nil {
		return false
	}
	return addr.Unmap().IsLoopback()
}

func rawRemoteIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	return rawRemoteAddrHost(r.RemoteAddr)
}

func rawRemoteAddrHost(remoteAddr string) string {
	trimmed := strings.TrimSpace(remoteAddr)
	if trimmed == "" {
		return ""
	}
	host, _, err := net.SplitHostPort(trimmed)
	if err != nil {
		return strings.Trim(trimmed, "[]")
	}
	return strings.Trim(strings.TrimSpace(host), "[]")
}

func defaultPortForScheme(scheme string) string {
	switch strings.ToLower(scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

// parseAndNormalizeHostPort validates host[:port] and returns:
// (normalizedHostPort with defaultPort stripped, lowercase hostname, explicit-or-default port, ok).
func parseAndNormalizeHostPort(rawHost, defaultPort string) (string, string, string, bool) {
	trimmed := strings.TrimSpace(rawHost)
	if trimmed == "" || hasControlChars(trimmed) || strings.ContainsAny(trimmed, " \t/@?\\") {
		return "", "", "", false
	}
	u, err := url.Parse("http://" + trimmed)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", "", "", false
	}
	hostname := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if hostname == "" {
		return "", "", "", false
	}
	if strings.HasSuffix(u.Host, ":") {
		return "", "", "", false
	}
	port := u.Port()
	if port != "" {
		n, convErr := strconv.Atoi(port)
		if convErr != nil || n < 1 || n > 65535 {
			return "", "", "", false
		}
	}
	effectivePort := port
	if effectivePort == "" {
		effectivePort = defaultPort
	}

	var normHost string
	if port != "" && port != defaultPort {
		normHost = net.JoinHostPort(hostname, port)
	} else if strings.Contains(hostname, ":") {
		normHost = "[" + hostname + "]"
	} else {
		normHost = hostname
	}
	return normHost, hostname, effectivePort, true
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		b := s[i]
		if b < 0x20 || b == 0x7f {
			return true
		}
	}
	return false
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
