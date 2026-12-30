package security

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

// validateDesktopLocalConfig enforces fail-closed loopback-only invariants for
// `hub serve --desktop-local`.
func validateDesktopLocalConfig(
	cfg Config,
	pubU *url.URL,
	scheme string,
	pubHostname string,
	pubPort string,
) error {
	if cfg.TailscaleServe {
		return fmt.Errorf("--desktop-local cannot be combined with --tailscale-serve")
	}
	if cfg.AllowFunnel {
		return fmt.Errorf("--desktop-local cannot be combined with --allow-funnel")
	}
	if len(cfg.AllowedTailscaleUsers) > 0 {
		return fmt.Errorf("--desktop-local cannot be combined with --allowed-tailscale-users")
	}

	rawAddr := strings.TrimSpace(cfg.Addr)
	if rawAddr == "" || hasControlChars(rawAddr) {
		return fmt.Errorf("--desktop-local requires a strict loopback --addr (127.0.0.1:<port> or [::1]:<port>)")
	}
	lHost, lPort, err := net.SplitHostPort(rawAddr)
	if err != nil {
		return fmt.Errorf("--desktop-local requires a strict loopback --addr (127.0.0.1:<port> or [::1]:<port>), got %q", cfg.Addr)
	}
	validListenPort, portOK := parseValidPort(lPort)
	if !portOK {
		return fmt.Errorf("--desktop-local requires a valid --addr port 1..65535, got %q", cfg.Addr)
	}
	if !isStrictLoopbackIP(lHost) {
		return fmt.Errorf("--desktop-local requires --addr to bind strict loopback IP (127.0.0.1:<port> or [::1]:<port>), got %q", cfg.Addr)
	}

	if scheme != "http" {
		return fmt.Errorf("--desktop-local requires http:// --public-url (got %q)", cfg.PublicURL)
	}
	if cfg.SecureCookies {
		return fmt.Errorf("--desktop-local requires --secure-cookies=false over http:// loopback")
	}
	if pubU.RawQuery != "" || pubU.Fragment != "" || (pubU.Path != "" && pubU.Path != "/") {
		return fmt.Errorf("--desktop-local requires clean loopback --public-url origin without path/query/fragment (got %q)", cfg.PublicURL)
	}
	if !isLoopbackHostString(pubHostname) {
		return fmt.Errorf("--desktop-local requires loopback --public-url (http://127.0.0.1:<port> or http://localhost:<port>), got %q", cfg.PublicURL)
	}
	if pubPort != validListenPort {
		return fmt.Errorf("--desktop-local requires --public-url port (%s) to match --addr port (%s)", pubPort, validListenPort)
	}
	return nil
}

// ValidateDesktopSameOrigin enforces strict same-origin Origin / Sec-Fetch-Site
// headers for sensitive desktop-local endpoints such as POST /api/desktop/sign.
// Unlike generic CSRF middleware, it rejects requests that omit BOTH Origin and
// Sec-Fetch-Site so unattributed local requests cannot invoke server-side signing.
func ValidateDesktopSameOrigin(publicURL string, r *http.Request) (string, bool) {
	if r == nil {
		return "invalid request", false
	}
	rawSecSite, siteOK := SingleHeaderValue(r.Header, "Sec-Fetch-Site")
	if !siteOK {
		return "duplicate Sec-Fetch-Site header", false
	}
	rawOrigin, originOK := SingleHeaderValue(r.Header, "Origin")
	if !originOK {
		return "duplicate Origin header", false
	}

	secSite := strings.ToLower(rawSecSite)
	if secSite != "" && secSite != "same-origin" {
		return "cross-site request blocked", false
	}
	if rawOrigin != "" {
		if _, ok := ValidateClientWSOrigin(publicURL, false, r.Host, r.Header); !ok {
			return "origin not allowed", false
		}
	}
	if rawOrigin == "" && secSite == "" {
		return "missing Origin or Sec-Fetch-Site header", false
	}
	return "", true
}

func isStrictLoopbackIP(rawHost string) bool {
	h := strings.Trim(strings.TrimSpace(rawHost), "[]")
	if h == "" {
		return false
	}
	addr, err := netip.ParseAddr(h)
	if err != nil || addr.Zone() != "" {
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
	if err != nil || addr.Zone() != "" {
		return false
	}
	return addr.Unmap().IsLoopback()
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
