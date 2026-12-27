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
	"sync"
	"time"
)

const (
	defaultBlockedAuditLimit  = 30
	defaultBlockedAuditWindow = time.Minute
	maxAuditFieldBytes        = 128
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
	BlockedAuditLimit     int
	BlockedAuditWindow    time.Duration
	Now                   func() time.Time
}

type auditBudget struct {
	mu          sync.Mutex
	windowStart time.Time
	count       int
	limit       int
	window      time.Duration
	now         func() time.Time
}

func newAuditBudget(limit int, window time.Duration, nowFn func() time.Time) *auditBudget {
	if limit <= 0 {
		limit = defaultBlockedAuditLimit
	}
	if window <= 0 {
		window = defaultBlockedAuditWindow
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &auditBudget{
		limit:  limit,
		window: window,
		now:    nowFn,
	}
}

func (b *auditBudget) allow() bool {
	if b == nil {
		return true
	}
	now := b.now()
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.windowStart.IsZero() || now.Sub(b.windowStart) >= b.window {
		b.windowStart = now
		b.count = 0
	}
	if b.count >= b.limit {
		return false
	}
	b.count++
	return true
}

type compiledConfig struct {
	tailscaleServe    bool
	allowFunnel       bool
	localLoopbackHTTP bool

	publicScheme     string
	publicHostNorm   string
	publicOrigin     string
	publicIsLoopback bool
	publicPort       string

	listenPort string

	allowedUsers map[string]struct{}

	audit        AuditLogger
	auditLimiter *auditBudget
	clientIP     func(r *http.Request) string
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

	pubIsLoopback := isLoopbackHostString(pubHostname)
	isLocalHTTPOrInsecure := !cfg.TailscaleServe && (!cfg.SecureCookies || scheme == "http")

	var listenHost, listenPort string
	rawAddr := strings.TrimSpace(cfg.Addr)
	if rawAddr != "" {
		if hasControlChars(rawAddr) {
			return nil, fmt.Errorf("invalid --addr: contains control characters")
		}
		lHost, lPort, splitErr := net.SplitHostPort(rawAddr)
		if splitErr != nil {
			if cfg.TailscaleServe {
				return nil, fmt.Errorf("--tailscale-serve requires a valid loopback --addr (got %q)", cfg.Addr)
			}
			if isLocalHTTPOrInsecure {
				return nil, fmt.Errorf("local loopback HTTP mode requires a valid loopback --addr (got %q)", cfg.Addr)
			}
		} else {
			lPort = strings.TrimSpace(lPort)
			if validPort, portOK := parseValidPort(lPort); !portOK {
				if cfg.TailscaleServe {
					return nil, fmt.Errorf("--tailscale-serve requires a valid loopback --addr port 1..65535 (got %q)", cfg.Addr)
				}
				if isLocalHTTPOrInsecure {
					return nil, fmt.Errorf("local loopback HTTP mode requires a valid loopback --addr port 1..65535 (got %q)", cfg.Addr)
				}
			} else {
				listenHost = strings.TrimSpace(lHost)
				listenPort = validPort
				if cfg.TailscaleServe && !isLoopbackHostString(listenHost) {
					return nil, fmt.Errorf("--tailscale-serve requires --addr to bind loopback only (127.0.0.1, ::1, or localhost), got %q", cfg.Addr)
				}
			}
		}
	} else if cfg.TailscaleServe {
		return nil, fmt.Errorf("--tailscale-serve requires --addr to bind loopback only")
	} else if isLocalHTTPOrInsecure {
		return nil, fmt.Errorf("local loopback HTTP mode requires --addr to bind loopback only (127.0.0.1:<port>, [::1]:<port>, or localhost:<port>)")
	}

	if cfg.TailscaleServe {
		if scheme != "https" {
			return nil, fmt.Errorf("--tailscale-serve requires --public-url with https:// scheme (got %q)", cfg.PublicURL)
		}
		if !cfg.SecureCookies {
			return nil, fmt.Errorf("--tailscale-serve requires --secure-cookies=true")
		}
	}

	// Security Invariant [LM-HUB-1]: When not running behind --tailscale-serve,
	// insecure cookies (--secure-cookies=false) or plaintext http:// --public-url
	// are strictly confined to local loopback with matching listen/public ports,
	// --allow-funnel=false, and no Tailscale user allowlist.
	if isLocalHTTPOrInsecure {
		if listenPort == "" || !isLoopbackHostString(listenHost) {
			return nil, fmt.Errorf("local loopback HTTP mode requires --addr to bind loopback only (127.0.0.1:<port>, [::1]:<port>, or localhost:<port>), got %q", cfg.Addr)
		}
		if scheme != "http" {
			return nil, fmt.Errorf("--secure-cookies=false requires an http:// loopback --public-url (got %q)", cfg.PublicURL)
		}
		if !pubIsLoopback {
			return nil, fmt.Errorf("local loopback HTTP mode requires loopback --public-url host (127.0.0.1, ::1, or localhost), got %q", cfg.PublicURL)
		}
		if pubPort != listenPort {
			return nil, fmt.Errorf("local loopback HTTP mode requires --public-url port (%s) to match --addr port (%s)", pubPort, listenPort)
		}
		if cfg.AllowFunnel {
			return nil, fmt.Errorf("--allow-funnel cannot be enabled in local loopback HTTP mode")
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
		tailscaleServe:    cfg.TailscaleServe,
		allowFunnel:       cfg.AllowFunnel,
		localLoopbackHTTP: !cfg.TailscaleServe && pubIsLoopback && scheme == "http",
		publicScheme:      scheme,
		publicHostNorm:    pubHostNorm,
		publicOrigin:      scheme + "://" + pubHostNorm,
		publicIsLoopback:  pubIsLoopback,
		publicPort:        pubPort,
		listenPort:        listenPort,
		allowedUsers:      allowedUsers,
		audit:             cfg.Audit,
		auditLimiter:      newAuditBudget(cfg.BlockedAuditLimit, cfg.BlockedAuditWindow, cfg.Now),
		clientIP:          ipFn,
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

		// 1. Funnel Fail-Closed: block if ANY Tailscale-Funnel-Request header value is non-empty
		//    unless --allow-funnel is explicitly enabled (prevents multi-header ["", "?1"] smuggling).
		if !isHealthz && !cc.allowFunnel && hasAnyNonEmptyHeader(r.Header, "Tailscale-Funnel-Request") {
			cc.recordBlockedAudit("funnel_blocked", "path="+sanitizeAuditField(r.URL.Path, maxAuditFieldBytes), r)
			writeJSONError(w, http.StatusForbidden, "tailscale funnel requests are disabled")
			return
		}

		// 1b. Local loopback HTTP mode peer-IP enforcement [LM-HUB-2]:
		//     reject any non-loopback peer IP on all non-/healthz paths.
		if cc.localLoopbackHTTP && !isHealthz && !IsLoopbackRemoteAddr(r.RemoteAddr) {
			writeJSONError(w, http.StatusForbidden, "local loopback mode requires loopback peer")
			return
		}

		// 2. Global Host allowlist (anti DNS rebinding).
		if !isHealthz && !cc.isAllowedHost(r) {
			writeJSONError(w, http.StatusForbidden, "host not allowed")
			return
		}

		// 3. Optional --allowed-tailscale-users outer wall (Owner paths only).
		// Machine endpoints (POST /api/machines/enroll, GET /ws/agent) are exempted because
		// tagged workers (e.g. tag:hydra-worker) do not carry Tailscale-User-Login.
		if cc.tailscaleServe && len(cc.allowedUsers) > 0 && !isHealthz && !isMachineAuthPath(r) {
			if !IsLoopbackRemoteAddr(r.RemoteAddr) {
				writeJSONError(w, http.StatusForbidden, "tailscale user verification requires loopback proxy")
				return
			}
			rawUser, singleOK := SingleHeaderValue(r.Header, "Tailscale-User-Login")
			if !singleOK {
				cc.recordBlockedAudit("tailscale_user_denied", "duplicate Tailscale-User-Login", r)
				writeJSONError(w, http.StatusForbidden, "tailscale user not allowed")
				return
			}
			tsUser := strings.ToLower(rawUser)
			if tsUser == "" {
				cc.recordBlockedAudit("tailscale_user_denied", "missing Tailscale-User-Login", r)
				writeJSONError(w, http.StatusForbidden, "tailscale user not allowed")
				return
			}
			if _, ok := cc.allowedUsers[tsUser]; !ok {
				cc.recordBlockedAudit("tailscale_user_denied", "user="+sanitizeAuditField(tsUser, maxAuditFieldBytes), r)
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
		// ONLY when connection came from loopback and a single X-Forwarded-Host strictly matches --public-url.
		if IsLoopbackRemoteAddr(r.RemoteAddr) && cc.listenPort != "" {
			_, localHost, localPort, localOK := parseAndNormalizeHostPort(r.Host, "80")
			if localOK && isLoopbackHostString(localHost) && localPort == cc.listenPort {
				xfh, singleOK := SingleHeaderValue(r.Header, "X-Forwarded-Host")
				if singleOK && xfh != "" && !strings.Contains(xfh, ",") {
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
	rawSecFetch, secOK := SingleHeaderValue(r.Header, "Sec-Fetch-Site")
	if !secOK {
		return "duplicate Sec-Fetch-Site header"
	}
	secFetch := strings.ToLower(rawSecFetch)
	if secFetch != "" && secFetch != "same-origin" {
		return "cross-site request blocked"
	}

	origin, originOK := SingleHeaderValue(r.Header, "Origin")
	if !originOK {
		return "duplicate Origin header"
	}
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
	if r == nil {
		return false
	}
	return (r.Method == http.MethodPost && isExactPath(r, "/api/machines/enroll")) ||
		(r.Method == http.MethodGet && isExactPath(r, "/ws/agent"))
}

// SingleHeaderValue returns the trimmed value of key when at most one header line
// is present. If multiple header lines exist for key (even empty ones), ok is false
// so callers fail closed against header-smuggling attacks.
func SingleHeaderValue(h http.Header, key string) (string, bool) {
	if h == nil {
		return "", true
	}
	vals := h.Values(key)
	switch len(vals) {
	case 0:
		return "", true
	case 1:
		return strings.TrimSpace(vals[0]), true
	default:
		return "", false
	}
}

func hasAnyNonEmptyHeader(h http.Header, key string) bool {
	if h == nil {
		return false
	}
	for _, v := range h.Values(key) {
		if strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

func (cc *compiledConfig) recordBlockedAudit(event, detail string, r *http.Request) {
	if cc.audit == nil {
		return
	}
	if !cc.auditLimiter.allow() {
		return
	}
	_ = cc.audit.AppendAudit("tailscale", event, detail, sanitizeAuditField(cc.clientIP(r), maxAuditFieldBytes))
}

func sanitizeAuditField(raw string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(raw), maxBytes))
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			continue
		}
		rl := len(string(r))
		if b.Len()+rl > maxBytes {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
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
// /ws/client WebSocket upgrades (rejecting duplicate headers and any Sec-Fetch-Site
// other than "same-origin") and returns an exact (non-wildcard) OriginPattern
// suitable for websocket.Accept when Origin is non-empty.
func ValidateClientWSOrigin(publicURL string, tailscaleServe bool, reqHost string, h http.Header) (string, bool) {
	rawSecFetch, secOK := SingleHeaderValue(h, "Sec-Fetch-Site")
	if !secOK {
		return "", false
	}
	secFetch := strings.ToLower(rawSecFetch)
	if secFetch != "" && secFetch != "same-origin" {
		return "", false
	}

	origin, originOK := SingleHeaderValue(h, "Origin")
	if !originOK {
		return "", false
	}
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

// ValidateRawFileFetch enforces fail-closed same-origin fetch metadata and header
// checks for GET /api/machines/{id}/files/raw (blocking cross-site <img>/<iframe>
// probes, top-level navigation, and header smuggling).
func ValidateRawFileFetch(publicURL string, tailscaleServe bool, r *http.Request) (string, bool) {
	if r == nil {
		return "invalid request", false
	}
	rawSecSite, siteOK := SingleHeaderValue(r.Header, "Sec-Fetch-Site")
	if !siteOK {
		return "duplicate Sec-Fetch-Site header", false
	}
	rawSecMode, modeOK := SingleHeaderValue(r.Header, "Sec-Fetch-Mode")
	if !modeOK {
		return "duplicate Sec-Fetch-Mode header", false
	}
	rawSecDest, destOK := SingleHeaderValue(r.Header, "Sec-Fetch-Dest")
	if !destOK {
		return "duplicate Sec-Fetch-Dest header", false
	}
	rawOrigin, originOK := SingleHeaderValue(r.Header, "Origin")
	if !originOK {
		return "duplicate Origin header", false
	}
	if _, inmOK := SingleHeaderValue(r.Header, "If-None-Match"); !inmOK {
		return "duplicate If-None-Match header", false
	}
	rawHydraFetch, hydraFetchOK := SingleHeaderValue(r.Header, "X-Hydra-Fetch")
	if !hydraFetchOK {
		return "duplicate X-Hydra-Fetch header", false
	}

	secSite := strings.ToLower(rawSecSite)
	if secSite != "" && secSite != "same-origin" {
		return "cross-site request blocked", false
	}
	secMode := strings.ToLower(rawSecMode)
	if secMode == "navigate" || secMode == "nested-navigate" {
		return "navigation request blocked", false
	}
	secDest := strings.ToLower(rawSecDest)
	if secDest != "" && secDest != "empty" {
		return "non-fetch destination blocked", false
	}

	if rawOrigin != "" {
		if _, ok := ValidateClientWSOrigin(publicURL, tailscaleServe, r.Host, r.Header); !ok {
			return "origin not allowed", false
		}
	}

	// Defense-in-depth when Fetch Metadata is absent on cookie-authenticated requests:
	// require the non-simple custom header X-Hydra-Fetch: 1.
	if secSite == "" && hasAnyCookie(r) && rawHydraFetch != "1" {
		return "missing fetch metadata or X-Hydra-Fetch header", false
	}
	return "", true
}

// ValidateMediaStreamFetch enforces fail-closed same-origin Fetch Metadata and
// header-smuggling checks for GET/HEAD /api/machines/{id}/files/stream.
// Unlike ValidateRawFileFetch, native <video> and <a download> requests cannot
// attach custom headers and instead authorize via a short-lived opaque ticket,
// so Sec-Fetch-Dest permits "video", "audio", "empty" (HEAD/fetch probes), and
// "document" strictly when isDownload is true.
func ValidateMediaStreamFetch(publicURL string, tailscaleServe bool, r *http.Request, isDownload bool) (string, bool) {
	if r == nil {
		return "invalid request", false
	}
	rawSecSite, siteOK := SingleHeaderValue(r.Header, "Sec-Fetch-Site")
	if !siteOK {
		return "duplicate Sec-Fetch-Site header", false
	}
	rawSecMode, modeOK := SingleHeaderValue(r.Header, "Sec-Fetch-Mode")
	if !modeOK {
		return "duplicate Sec-Fetch-Mode header", false
	}
	rawSecDest, destOK := SingleHeaderValue(r.Header, "Sec-Fetch-Dest")
	if !destOK {
		return "duplicate Sec-Fetch-Dest header", false
	}
	rawOrigin, originOK := SingleHeaderValue(r.Header, "Origin")
	if !originOK {
		return "duplicate Origin header", false
	}
	if _, rangeOK := SingleHeaderValue(r.Header, "Range"); !rangeOK {
		return "duplicate Range header", false
	}

	secSite := strings.ToLower(rawSecSite)
	if secSite != "" && secSite != "same-origin" {
		return "cross-site request blocked", false
	}
	secMode := strings.ToLower(rawSecMode)
	if secMode == "nested-navigate" || (!isDownload && secMode == "navigate") {
		return "navigation request blocked", false
	}
	secDest := strings.ToLower(rawSecDest)
	switch secDest {
	case "", "video", "audio", "empty":
	case "document":
		if !isDownload {
			return "non-media destination blocked", false
		}
	default:
		return "non-media destination blocked", false
	}

	if rawOrigin != "" {
		if _, ok := ValidateClientWSOrigin(publicURL, tailscaleServe, r.Host, r.Header); !ok {
			return "origin not allowed", false
		}
	}
	return "", true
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

func parseValidPort(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != trimmed {
		return "", false
	}
	return trimmed, true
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
