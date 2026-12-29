package cliadmin

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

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
			if (item.InstallStrategy == "auto_package" || item.InstallStrategy == "auto_native") &&
				(item.UpdateBumpKind == "patch" || item.UpdateBumpKind == "minor") {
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
