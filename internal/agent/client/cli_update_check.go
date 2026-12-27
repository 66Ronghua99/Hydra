package client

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
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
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

func (m *CLIInstallManager) updateCachePaths() (string, string) {
	dir := strings.TrimSpace(m.cacheDir)
	if dir == "" {
		return "", ""
	}
	dir = filepath.Clean(dir)
	return dir, filepath.Join(dir, cliUpdateCacheFileName)
}

func readCLIUpdateCacheFile(dir, filePath string) (*CLIUpdateCache, error) {
	if dir == "" || filePath == "" {
		return newEmptyCLIUpdateCache(), nil
	}
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return newEmptyCLIUpdateCache(), nil
		}
		return nil, fmt.Errorf("lstat cache dir: %w", err)
	}
	if fssec.IsReparseOrSymlink(dirInfo) || !dirInfo.IsDir() {
		return nil, fmt.Errorf("refusing unsafe cache directory %q (symlink/reparse or non-dir)", dir)
	}

	fileInfo, err := os.Lstat(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return newEmptyCLIUpdateCache(), nil
		}
		return nil, fmt.Errorf("lstat cache file: %w", err)
	}
	if fssec.IsReparseOrSymlink(fileInfo) || !fileInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("refusing unsafe cache file %q (symlink/reparse or non-regular)", filePath)
	}

	f, err := os.Open(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return newEmptyCLIUpdateCache(), nil
		}
		return nil, fmt.Errorf("open cache file: %w", err)
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, cliUpdateMaxCacheBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read cache file: %w", err)
	}
	if len(raw) > cliUpdateMaxCacheBytes {
		// Oversized corrupt cache self-heals on next write.
		return newEmptyCLIUpdateCache(), nil
	}

	var parsed CLIUpdateCache
	if err := json.Unmarshal(raw, &parsed); err != nil {
		// Corrupt JSON self-heals cleanly without crashing agent-server.
		return newEmptyCLIUpdateCache(), nil
	}
	if parsed.Version != cliUpdateCacheVersion {
		return newEmptyCLIUpdateCache(), nil
	}
	if parsed.Entries == nil {
		parsed.Entries = make(map[string]CLIUpdateCacheEntry)
	}
	return &parsed, nil
}

func writeCLIUpdateCacheFile(dir, filePath string, cache *CLIUpdateCache) error {
	if dir == "" || filePath == "" || cache == nil {
		return nil
	}
	if dirInfo, err := os.Lstat(dir); err == nil {
		if fssec.IsReparseOrSymlink(dirInfo) || !dirInfo.IsDir() {
			return fmt.Errorf("refusing unsafe cache directory %q", dir)
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("lstat cache dir: %w", err)
	}
	if err := fssec.EnsurePrivateDir(dir); err != nil {
		return fmt.Errorf("ensure private cache dir: %w", err)
	}
	if fileInfo, err := os.Lstat(filePath); err == nil {
		if fssec.IsReparseOrSymlink(fileInfo) || !fileInfo.Mode().IsRegular() {
			return fmt.Errorf("refusing unsafe cache file %q", filePath)
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("lstat cache file: %w", err)
	}

	cache.Version = cliUpdateCacheVersion
	if cache.Entries == nil {
		cache.Entries = make(map[string]CLIUpdateCacheEntry)
	}
	data, err := json.MarshalIndent(cache, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal cli update cache: %w", err)
	}
	data = append(data, '\n')
	if err := fssec.WriteFileAtomic(filePath, data, 0o600); err != nil {
		return fmt.Errorf("atomic write cli update cache: %w", err)
	}
	return nil
}

func isCLIUpdateCacheEntryFresh(entry CLIUpdateCacheEntry, spec clidesc.CLISpec, nowUnix int64) bool {
	if entry.Registry != spec.UpstreamRegistry || entry.Package != spec.UpstreamPackage {
		return false
	}
	if entry.CheckedAt <= 0 || entry.CheckedAt > nowUnix+300 {
		return false
	}
	age := nowUnix - entry.CheckedAt
	switch entry.Status {
	case "ok":
		return entry.LatestVersion != "" && age < int64(cliUpdateOKTTL.Seconds())
	case "error":
		return age < int64(cliUpdateErrorTTL.Seconds())
	default:
		return false
	}
}

func (m *CLIInstallManager) readCLIUpdateCacheSafe() *CLIUpdateCache {
	m.updateCacheMu.Lock()
	defer m.updateCacheMu.Unlock()

	dir, filePath := m.updateCachePaths()
	cache, err := readCLIUpdateCacheFile(dir, filePath)
	if err != nil {
		return newEmptyCLIUpdateCache()
	}
	return cloneCLIUpdateCache(cache)
}

// refreshCLIUpdates checks upstream registries for any stale (or all, when force=true)
// supported CLIs and atomically updates ~/.hydra/cli_update_cache.json.
func (m *CLIInstallManager) refreshCLIUpdates(ctx context.Context, force bool) *CLIUpdateCache {
	if ctx == nil {
		ctx = context.Background()
	}

	m.updateCacheMu.Lock()
	defer m.updateCacheMu.Unlock()

	dir, filePath := m.updateCachePaths()
	cache, readErr := readCLIUpdateCacheFile(dir, filePath)
	cachePathUnsafe := readErr != nil
	if cache == nil {
		cache = newEmptyCLIUpdateCache()
	}

	nowUnix := m.now().Unix()
	specs := clidesc.SupportedSpecs()
	toFetch := make([]clidesc.CLISpec, 0, len(specs))
	mutated := false

	for _, spec := range specs {
		if spec.UpstreamRegistry == "" || spec.UpstreamPackage == "" {
			prev, exists := cache.Entries[spec.ID]
			if !exists || prev.Status != "unsupported" {
				cache.Entries[spec.ID] = CLIUpdateCacheEntry{
					Registry:  "",
					Package:   "",
					Status:    "unsupported",
					CheckedAt: nowUnix,
				}
				mutated = true
			}
			continue
		}
		if !force {
			if existing, ok := cache.Entries[spec.ID]; ok && isCLIUpdateCacheEntryFresh(existing, spec, nowUnix) {
				continue
			}
		}
		toFetch = append(toFetch, spec)
	}

	if len(toFetch) > 0 {
		netCfg := m.currentNetworkConfig()
		rawProxyURL := ""
		if netCfg.Mode == updater.NetworkModeProxy {
			rawProxyURL = strings.TrimSpace(netCfg.ProxyURL)
		}

		sem := make(chan struct{}, cliUpdateMaxConcurrency)
		var resMu sync.Mutex
		var wg sync.WaitGroup

		// Build separate clients if one registry uses loopback override and another doesn't.
		var prodClient, loopbackClient *http.Client
		var prodCleanup, loopbackCleanup func()
		var prodClientErr, loopbackClientErr error
		var clientMu sync.Mutex

		getClient := func(allowLoopback bool) (*http.Client, error) {
			clientMu.Lock()
			defer clientMu.Unlock()
			if allowLoopback {
				if loopbackClient == nil && loopbackClientErr == nil {
					loopbackClient, loopbackCleanup, loopbackClientErr = m.newCLIUpdateHTTPClient(netCfg, true)
				}
				return loopbackClient, loopbackClientErr
			}
			if prodClient == nil && prodClientErr == nil {
				prodClient, prodCleanup, prodClientErr = m.newCLIUpdateHTTPClient(netCfg, false)
			}
			return prodClient, prodClientErr
		}
		defer func() {
			if prodCleanup != nil {
				prodCleanup()
			}
			if loopbackCleanup != nil {
				loopbackCleanup()
			}
		}()

		for _, spec := range toFetch {
			spec := spec
			wg.Add(1)
			go func() {
				defer wg.Done()
				select {
				case sem <- struct{}{}:
					defer func() { <-sem }()
				case <-ctx.Done():
					return
				}

				endpointURL, allowLoopback, err := m.buildRegistryEndpointURL(spec.UpstreamRegistry, spec.UpstreamPackage)
				var latestVer string
				if err == nil {
					var httpClient *http.Client
					httpClient, err = getClient(allowLoopback)
					if err == nil {
						latestVer, err = fetchUpstreamLatestVersion(ctx, httpClient, spec.UpstreamRegistry, endpointURL)
					}
				}

				entry := CLIUpdateCacheEntry{
					Registry:  spec.UpstreamRegistry,
					Package:   spec.UpstreamPackage,
					CheckedAt: m.now().Unix(),
				}
				if err != nil {
					entry.Status = "error"
					entry.Error = sanitizeCLIUpdateError(err, rawProxyURL)
				} else {
					entry.Status = "ok"
					entry.LatestVersion = latestVer
				}

				resMu.Lock()
				cache.Entries[spec.ID] = entry
				resMu.Unlock()
			}()
		}
		wg.Wait()

		cache.UpdatedAt = m.now().Unix()
		mutated = true
	}

	if mutated && !cachePathUnsafe {
		_ = writeCLIUpdateCacheFile(dir, filePath, cache)
	}

	return cloneCLIUpdateCache(cache)
}

// reconcileCacheAfterCLIUpdate ensures a newly installed/upgraded binary version
// is never outpaced by a stale older cached latest_version.
func (m *CLIInstallManager) reconcileCacheAfterCLIUpdate(cli, installedVersion string) {
	newSem, ok := ExtractSemver(installedVersion)
	if !ok {
		return
	}
	spec, found := clidesc.LookupSpec(cli)
	if !found || spec.UpstreamRegistry == "" {
		return
	}

	m.updateCacheMu.Lock()
	defer m.updateCacheMu.Unlock()

	dir, filePath := m.updateCachePaths()
	cache, err := readCLIUpdateCacheFile(dir, filePath)
	if err != nil || cache == nil {
		return
	}
	entry, exists := cache.Entries[cli]
	if !exists || entry.Status != "ok" {
		return
	}
	if cachedSem, ok := ExtractSemver(entry.LatestVersion); ok && CompareSemver(newSem, cachedSem) > 0 {
		entry.LatestVersion = newSem.Normalized()
		entry.CheckedAt = m.now().Unix()
		cache.Entries[cli] = entry
		cache.UpdatedAt = entry.CheckedAt
		_ = writeCLIUpdateCacheFile(dir, filePath, cache)
	}
}

func applyCLIUpdateCacheToItem(item *protocol.MachineCLIItemStatus, cache *CLIUpdateCache) {
	if item == nil {
		return
	}
	spec, ok := clidesc.LookupSpec(item.CLI)
	if !ok || spec.UpstreamRegistry == "" || spec.UpstreamPackage == "" {
		item.UpdateCheckStatus = "unsupported"
		item.UpdateAvailable = false
		return
	}

	if cache == nil {
		item.UpdateCheckStatus = "unchecked"
		return
	}
	entry, exists := cache.Entries[item.CLI]
	if !exists {
		item.UpdateCheckStatus = "unchecked"
		return
	}

	item.UpdateCheckedAt = entry.CheckedAt
	switch entry.Status {
	case "ok":
		item.UpdateCheckStatus = "ok"
		item.LatestVersion = entry.LatestVersion
		if item.Installed && entry.LatestVersion != "" {
			avail, bump := ClassifyBump(item.Version, entry.LatestVersion)
			item.UpdateAvailable = avail
			item.UpdateBumpKind = bump
		} else if !item.Installed {
			item.UpdateAvailable = false
			item.UpdateBumpKind = "none"
		}
	case "unsupported":
		item.UpdateCheckStatus = "unsupported"
		item.UpdateAvailable = false
	case "error":
		item.UpdateCheckStatus = "error"
		item.UpdateCheckError = entry.Error
		item.UpdateAvailable = false
	default:
		item.UpdateCheckStatus = "unchecked"
	}
}

func summarizeCLIUpdates(clis []protocol.MachineCLIItemStatus, cache *CLIUpdateCache) (checkedAt int64, totalAvailable int, safeAvailable int) {
	if cache != nil {
		checkedAt = cache.UpdatedAt
	}
	for _, item := range clis {
		if item.UpdateCheckedAt > checkedAt {
			checkedAt = item.UpdateCheckedAt
		}
		if item.Installed && item.UpdateAvailable {
			totalAvailable++
			if item.InstallStrategy == "auto_package" && (item.UpdateBumpKind == "patch" || item.UpdateBumpKind == "minor") {
				safeAvailable++
			}
		}
	}
	return checkedAt, totalAvailable, safeAvailable
}

// StartBackgroundUpdateChecker launches a lightweight background goroutine that
// checks upstream CLI update cache TTL (24h ok / 15m error) without hitting
// external registries when cache entries are fresh or when disabled for tests.
func (m *CLIInstallManager) StartBackgroundUpdateChecker() {
	if m == nil || m.disableBackgroundUpdateCheck || os.Getenv("HYDRA_NO_SERVICE_CTL") == "1" {
		return
	}
	m.mu.Lock()
	if m.shuttingDown || m.bgUpdateStarted {
		m.mu.Unlock()
		return
	}
	m.bgUpdateStarted = true
	m.mu.Unlock()

	initialDelay := m.bgInitialDelay
	if initialDelay <= 0 {
		initialDelay = cliUpdateBgInitialDelay
	}
	pollInterval := m.bgPollInterval
	if pollInterval <= 0 {
		pollInterval = cliUpdateBgPollInterval
	}

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()

		timer := time.NewTimer(initialDelay)
		defer timer.Stop()
		select {
		case <-m.baseCtx.Done():
			return
		case <-timer.C:
			m.refreshCLIUpdates(m.baseCtx, false)
		}

		ticker := time.NewTicker(pollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-m.baseCtx.Done():
				return
			case <-ticker.C:
				m.refreshCLIUpdates(m.baseCtx, false)
			}
		}
	}()
}
