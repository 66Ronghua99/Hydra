package cliadmin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/updater"
)

const (
	cliUpdateCacheFileName    = "cli_update_cache.json"
	cliUpdateCacheVersion     = 1
	cliUpdateOKTTL            = 24 * time.Hour
	cliUpdateErrorTTL         = 15 * time.Minute
	cliUpdateBgInitialDelay   = 30 * time.Second
	cliUpdateBgPollInterval   = 1 * time.Hour
	cliUpdateHTTPTimeout      = 10 * time.Second
	cliUpdateMaxResponseBytes = 1 << 20 // 1 MiB hard cap
	cliUpdateMaxCacheBytes    = 512 * 1024
	cliUpdateMaxRedirects     = 3
	cliUpdateMaxConcurrency   = 4
	cliUpdateMaxErrorBytes    = 256

	// Startup-only E2E test hook (loopback-only; never configurable via RPC or config.yaml).
	cliUpdateTestRegistryEnvKey = "HYDRA_CLI_UPDATE_TEST_REGISTRY_URL"
)

var (
	semverExtractRE = regexp.MustCompile(`(?i)(?:^|[^0-9A-Za-z._-])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?(?:$|[^0-9A-Za-z.])`)

	allowedCLIUpdateRegistryHosts = map[string]struct{}{
		"registry.npmjs.org": {},
		"pypi.org":           {},
	}
)

// CLIUpdateCache mirrors the shared ~/.hydra/cli_update_cache.json schema
// read and written identically by agent-server (Go) and Desktop Companion (Rust).
type CLIUpdateCache struct {
	Version   int                            `json:"version"`
	UpdatedAt int64                          `json:"updated_at"`
	Entries   map[string]CLIUpdateCacheEntry `json:"entries"`
}

// CLIUpdateCacheEntry stores one CLI's latest upstream check outcome.
type CLIUpdateCacheEntry struct {
	Registry      string `json:"registry"`
	Package       string `json:"package"`
	LatestVersion string `json:"latest_version"`
	Status        string `json:"status"` // "ok" | "unsupported" | "error"
	CheckedAt     int64  `json:"checked_at"`
	Error         string `json:"error"`
}

// ParsedSemver represents a normalized Semantic Version 2.0 value.
type ParsedSemver struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease string
	Build      string
}

// Normalized returns canonical SemVer without leading "v" or build metadata.
func (s ParsedSemver) Normalized() string {
	base := fmt.Sprintf("%d.%d.%d", s.Major, s.Minor, s.Patch)
	if s.Prerelease != "" {
		return base + "-" + s.Prerelease
	}
	return base
}

// ExtractSemver extracts the first valid SemVer 2.0 string from raw CLI output
// (e.g., "codex-cli 0.42.0", "2.1.149 (Claude Code)", "v1.2.3", "0.9.1-beta.1").
func ExtractSemver(raw string) (ParsedSemver, bool) {
	cleaned := strings.TrimSpace(ansiEscapeRE.ReplaceAllString(raw, ""))
	if cleaned == "" {
		return ParsedSemver{}, false
	}
	m := semverExtractRE.FindStringSubmatch(cleaned)
	if len(m) < 6 {
		return ParsedSemver{}, false
	}
	major, err1 := strconv.Atoi(m[1])
	minor, err2 := strconv.Atoi(m[2])
	patch, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil || major < 0 || minor < 0 || patch < 0 {
		return ParsedSemver{}, false
	}
	return ParsedSemver{
		Major:      major,
		Minor:      minor,
		Patch:      patch,
		Prerelease: m[4],
		Build:      m[5],
	}, true
}

// CompareSemver compares two ParsedSemver values according to SemVer 2.0 precedence.
// Returns -1 if a < b, 0 if a == b, or +1 if a > b.
func CompareSemver(a, b ParsedSemver) int {
	if a.Major != b.Major {
		if a.Major < b.Major {
			return -1
		}
		return 1
	}
	if a.Minor != b.Minor {
		if a.Minor < b.Minor {
			return -1
		}
		return 1
	}
	if a.Patch != b.Patch {
		if a.Patch < b.Patch {
			return -1
		}
		return 1
	}
	return compareSemverPrerelease(a.Prerelease, b.Prerelease)
}

func compareSemverPrerelease(a, b string) int {
	if a == b {
		return 0
	}
	// Release version has higher precedence than a pre-release version.
	if a == "" {
		return 1
	}
	if b == "" {
		return -1
	}
	aParts := strings.Split(a, ".")
	bParts := strings.Split(b, ".")
	limit := len(aParts)
	if len(bParts) < limit {
		limit = len(bParts)
	}
	for i := 0; i < limit; i++ {
		ap, bp := aParts[i], bParts[i]
		if ap == bp {
			continue
		}
		aNum, aErr := strconv.Atoi(ap)
		bNum, bErr := strconv.Atoi(bp)
		aIsNum := aErr == nil && isAllASCIIUint(ap)
		bIsNum := bErr == nil && isAllASCIIUint(bp)
		switch {
		case aIsNum && bIsNum:
			if aNum < bNum {
				return -1
			}
			return 1
		case aIsNum && !bIsNum:
			return -1
		case !aIsNum && bIsNum:
			return 1
		default:
			if ap < bp {
				return -1
			}
			return 1
		}
	}
	if len(aParts) < len(bParts) {
		return -1
	}
	if len(aParts) > len(bParts) {
		return 1
	}
	return 0
}

func isAllASCIIUint(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// ClassifyBump compares installedRaw vs latestRaw and returns (updateAvailable, bumpKind)
// where bumpKind is one of "patch", "minor", "major", "none", or "unknown".
func ClassifyBump(installedRaw, latestRaw string) (bool, string) {
	inst, ok1 := ExtractSemver(installedRaw)
	latest, ok2 := ExtractSemver(latestRaw)
	if !ok1 || !ok2 {
		return false, "unknown"
	}
	if CompareSemver(latest, inst) <= 0 {
		return false, "none"
	}
	if latest.Major > inst.Major {
		return true, "major"
	}
	if latest.Minor > inst.Minor {
		return true, "minor"
	}
	return true, "patch"
}

func newEmptyCLIUpdateCache() *CLIUpdateCache {
	return &CLIUpdateCache{
		Version: cliUpdateCacheVersion,
		Entries: make(map[string]CLIUpdateCacheEntry),
	}
}

func cloneCLIUpdateCache(src *CLIUpdateCache) *CLIUpdateCache {
	if src == nil {
		return newEmptyCLIUpdateCache()
	}
	out := &CLIUpdateCache{
		Version:   src.Version,
		UpdatedAt: src.UpdatedAt,
		Entries:   make(map[string]CLIUpdateCacheEntry, len(src.Entries)),
	}
	for k, v := range src.Entries {
		out.Entries[k] = v
	}
	return out
}

func isLoopbackRegistryHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if addr, err := netip.ParseAddr(h); err == nil {
		return addr.Unmap().IsLoopback()
	}
	return false
}

// parseLoopbackTestRegistryBase validates the startup-only E2E test hook
// HYDRA_CLI_UPDATE_TEST_REGISTRY_URL. Non-loopback URLs are rejected fail-closed.
func parseLoopbackTestRegistryBase(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	if u.User != nil {
		return ""
	}
	if !isLoopbackRegistryHost(u.Hostname()) {
		return ""
	}
	return strings.TrimRight(u.String(), "/")
}

func validateCLIUpdateRegistryURL(u *url.URL, allowLoopback bool) error {
	if u == nil {
		return errors.New("empty registry URL")
	}
	if u.User != nil {
		return errors.New("registry URL must not include embedded credentials")
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if _, ok := allowedCLIUpdateRegistryHosts[host]; ok {
		if scheme != "https" {
			return fmt.Errorf("official registry URL must use https (got %q)", u.Scheme)
		}
		return nil
	}
	if allowLoopback && isLoopbackRegistryHost(host) {
		if scheme != "http" && scheme != "https" {
			return fmt.Errorf("loopback test registry must use http or https (got %q)", u.Scheme)
		}
		return nil
	}
	return fmt.Errorf("disallowed registry host %q", host)
}

func (m *CLIInstallManager) buildRegistryEndpointURL(registry, pkg string) (string, bool, error) {
	pkg = strings.TrimSpace(pkg)
	if pkg == "" || strings.ContainsAny(pkg, " \t\r\n\x00") {
		return "", false, fmt.Errorf("invalid upstream package %q", pkg)
	}
	escaped := url.PathEscape(pkg)

	var rawURL string
	var allowLoopback bool

	switch registry {
	case "npm":
		if m.npmRegistryBaseURL != "" {
			rawURL = strings.TrimRight(m.npmRegistryBaseURL, "/") + "/" + escaped + "/latest"
			allowLoopback = true
		} else {
			rawURL = "https://registry.npmjs.org/" + escaped + "/latest"
		}
	case "pypi":
		if m.pypiBaseURL != "" {
			rawURL = strings.TrimRight(m.pypiBaseURL, "/") + "/" + escaped + "/json"
			allowLoopback = true
		} else {
			rawURL = "https://pypi.org/pypi/" + escaped + "/json"
		}
	default:
		return "", false, fmt.Errorf("unsupported registry %q", registry)
	}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "", false, fmt.Errorf("parse registry url: %w", err)
	}
	if err := validateCLIUpdateRegistryURL(parsed, allowLoopback); err != nil {
		return "", false, err
	}
	return parsed.String(), allowLoopback, nil
}

func newLoopbackOnlyDialContext(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: timeout}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("invalid test dial address %q: %w", address, err)
		}
		if !isLoopbackRegistryHost(host) {
			return nil, fmt.Errorf("refusing non-loopback test dial to %q", host)
		}
		return dialer.DialContext(ctx, network, address)
	}
}

func (m *CLIInstallManager) newCLIUpdateHTTPClient(netCfg updater.NetworkConfig, allowLoopback bool) (*http.Client, func(), error) {
	checkRedirect := func(req *http.Request, via []*http.Request) error {
		if len(via) > cliUpdateMaxRedirects {
			return fmt.Errorf("too many redirects (>%d)", cliUpdateMaxRedirects)
		}
		if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
			return errors.New("refusing https to http redirect downgrade")
		}
		if err := validateCLIUpdateRegistryURL(req.URL, allowLoopback); err != nil {
			return fmt.Errorf("blocked redirect: %w", err)
		}
		return nil
	}

	if m.updateHTTPClient != nil {
		cp := *m.updateHTTPClient
		if cp.Timeout <= 0 {
			cp.Timeout = cliUpdateHTTPTimeout
		}
		prevRedirect := cp.CheckRedirect
		cp.CheckRedirect = func(req *http.Request, via []*http.Request) error {
			if err := checkRedirect(req, via); err != nil {
				return err
			}
			if prevRedirect != nil {
				return prevRedirect(req, via)
			}
			return nil
		}
		return &cp, func() {}, nil
	}

	if allowLoopback {
		tr := &http.Transport{
			Proxy:                 nil,
			DialContext:           newLoopbackOnlyDialContext(cliUpdateHTTPTimeout),
			MaxIdleConns:          4,
			MaxIdleConnsPerHost:   4,
			ResponseHeaderTimeout: cliUpdateHTTPTimeout,
		}
		return &http.Client{
			Transport:     tr,
			Timeout:       cliUpdateHTTPTimeout,
			CheckRedirect: checkRedirect,
		}, tr.CloseIdleConnections, nil
	}

	// Mirror mode applies only to GitHub releases; npm/PyPI always use direct SSRF-safe dialer unless Mode==proxy.
	effectiveCfg := updater.NormalizeNetworkConfig(netCfg)
	if effectiveCfg.Mode == updater.NetworkModeMirror {
		effectiveCfg = updater.NetworkConfig{Mode: updater.NetworkModeDirect}
	}
	tr, err := updater.NewHTTPTransport(effectiveCfg, false, cliUpdateHTTPTimeout, cliUpdateHTTPTimeout)
	if err != nil {
		return nil, nil, err
	}
	return &http.Client{
		Transport:     tr,
		Timeout:       cliUpdateHTTPTimeout,
		CheckRedirect: checkRedirect,
	}, tr.CloseIdleConnections, nil
}

func fetchUpstreamLatestVersion(
	ctx context.Context,
	httpClient *http.Client,
	registry string,
	endpointURL string,
) (string, error) {
	reqCtx, cancel := context.WithTimeout(ctx, cliUpdateHTTPTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpointURL, nil)
	if err != nil {
		return "", fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "hydra-agent-cli-updater/1.0")

	resp, err := httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("registry HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > cliUpdateMaxResponseBytes {
		return "", fmt.Errorf("registry response exceeds %d byte limit", cliUpdateMaxResponseBytes)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, cliUpdateMaxResponseBytes+1))
	if err != nil {
		return "", fmt.Errorf("read registry body: %w", err)
	}
	if len(body) > cliUpdateMaxResponseBytes {
		return "", fmt.Errorf("registry response exceeds %d byte limit", cliUpdateMaxResponseBytes)
	}

	var rawVersion string
	switch registry {
	case "npm":
		var payload struct {
			Version string `json:"version"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			return "", fmt.Errorf("decode npm json: %w", err)
		}
		rawVersion = payload.Version
	case "pypi":
		var payload struct {
			Info struct {
				Version string `json:"version"`
			} `json:"info"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			return "", fmt.Errorf("decode pypi json: %w", err)
		}
		rawVersion = payload.Info.Version
	default:
		return "", fmt.Errorf("unsupported registry %q", registry)
	}

	sem, ok := ExtractSemver(rawVersion)
	if !ok {
		return "", fmt.Errorf("registry returned non-semver version %q", truncateUTF8Bytes(strings.TrimSpace(rawVersion), 40))
	}
	return sem.Normalized(), nil
}

func sanitizeCLIUpdateError(err error, rawProxyURL string) string {
	if err == nil {
		return ""
	}
	msg := redactInstallText(err.Error(), rawProxyURL)
	msg = strings.ReplaceAll(msg, "\r\n", " ")
	msg = strings.ReplaceAll(msg, "\r", " ")
	msg = strings.ReplaceAll(msg, "\n", " ")
	msg = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, msg)
	msg = strings.TrimSpace(msg)
	return truncateUTF8Bytes(msg, cliUpdateMaxErrorBytes)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

