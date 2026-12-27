package client

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

const (
	cliStatusCacheTTL          = 15 * time.Second
	cliVersionProbeTimeout     = 5 * time.Second
	maxVersionProbeConcurrency = 4
	cliVersionMaxOutputBytes   = 4096
	cliVersionMaxRunes         = 120
	cliInstallHardTimeout      = 5 * time.Minute
	cliInstallLogMaxBytes      = 64 * 1024
	cliInstallEmitThrottle     = 250 * time.Millisecond
)

var (
	ansiEscapeRE         = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]`)
	proxyCredsFallbackRE = regexp.MustCompile(`(?i)(https?|socks5h?)://[^:@\s/]+:[^@\s/]+@`)
)

// CLIInstallManagerOptions configures read-only CLI health/prereq detection and
// controlled, shell-free, proxy-aware package installation.
type CLIInstallManagerOptions struct {
	MachineID        string
	HubURL           string
	ConfigManager    *MachineConfigManager
	NetworkProvider  func() updater.NetworkConfig
	Guard            *guard.Guard
	EmitEvent        func(ctx context.Context, action string, payload any) error
	GOOS                         string
	GOARCH                       string
	HomeDir                      string
	CacheDir                     string
	DiscoverPrereqFn             func(tool string, opts config.DiscoverPrereqOptions) (string, bool)
	DiscoverCLIsFn               func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error)
	OnCLIUpdated                 func(cli string)
	UpdateHTTPClient             *http.Client
	NPMRegistryBaseURL           string
	PyPIBaseURL                  string
	DisableBackgroundUpdateCheck bool
	BackgroundInitialDelay       time.Duration
	BackgroundPollInterval       time.Duration
	VersionTimeout               time.Duration
	InstallTimeout               time.Duration
	EmitThrottle                 time.Duration
	NowFn                        func() time.Time
	BaseEnv                      func() []string
}

type cachedCLIProbe struct {
	prereqs   map[string]protocol.MachinePrereqStatus
	clis      []cachedCLIItemProbe
	checkedAt int64
	cachedAt  time.Time
}

type cachedCLIItemProbe struct {
	cli                  string
	installed            bool
	resolvedPath         string
	configuredBinaryPath string
	autoResolvedPath     string
	needsBinaryPathPin   bool
	version              string
}

type activeCLIInstallJob struct {
	snapshot      protocol.CLIInstallJobSnapshot
	cancel        context.CancelFunc
	cancelled     atomic.Bool
	cancelReasonM sync.Mutex
	cancelReason  string
	rawProxyURL   string
}

func (j *activeCLIInstallJob) setCancelReason(reason string) {
	j.cancelReasonM.Lock()
	if j.cancelReason == "" {
		j.cancelReason = reason
	}
	j.cancelReasonM.Unlock()
}

func (j *activeCLIInstallJob) getCancelReason() string {
	j.cancelReasonM.Lock()
	r := j.cancelReason
	j.cancelReasonM.Unlock()
	return r
}

// CLIInstallManager coordinates read-only CLI/prerequisite probing with 15s
// caching and single-concurrency, shell-free async package installation.
type CLIInstallManager struct {
	machineID        string
	hubURL           string
	cfgMgr           *MachineConfigManager
	netProvider      func() updater.NetworkConfig
	guard            *guard.Guard
	emitEvent        func(ctx context.Context, action string, payload any) error
	goos                         string
	goarch                       string
	homeDir                      string
	cacheDir                     string
	discoverPrereqFn             func(tool string, opts config.DiscoverPrereqOptions) (string, bool)
	discoverCLIsFn               func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error)
	onCLIUpdated                 func(cli string)
	updateHTTPClient             *http.Client
	npmRegistryBaseURL           string
	pypiBaseURL                  string
	disableBackgroundUpdateCheck bool
	bgInitialDelay               time.Duration
	bgPollInterval               time.Duration
	versionTimeout               time.Duration
	installTimeout               time.Duration
	emitThrottle                 time.Duration
	nowFn                        func() time.Time
	baseEnv                      func() []string
	probeBinaryVersionFn         func(ctx context.Context, binPath string) (string, error)

	mu              sync.Mutex
	shuttingDown    bool
	bgUpdateStarted bool
	cached          *cachedCLIProbe
	activeJob       *activeCLIInstallJob
	lastJob         *protocol.CLIInstallJobSnapshot

	updateCacheMu sync.Mutex

	baseCtx    context.Context
	baseCancel context.CancelFunc
	wg         sync.WaitGroup
}

// NewCLIInstallManager constructs a CLIInstallManager with safe production defaults.
func NewCLIInstallManager(opts CLIInstallManagerOptions) *CLIInstallManager {
	goos := strings.TrimSpace(opts.GOOS)
	if goos == "" {
		goos = goruntime.GOOS
	}
	goarch := strings.TrimSpace(opts.GOARCH)
	if goarch == "" {
		goarch = goruntime.GOARCH
	}
	home := strings.TrimSpace(opts.HomeDir)
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home != "" {
		home = filepath.Clean(home)
	}
	cacheDir := strings.TrimSpace(opts.CacheDir)
	if cacheDir == "" && home != "" {
		cacheDir = filepath.Join(home, ".hydra")
	}
	if cacheDir != "" {
		cacheDir = filepath.Clean(cacheDir)
	}
	npmBase := strings.TrimSpace(opts.NPMRegistryBaseURL)
	pypiBase := strings.TrimSpace(opts.PyPIBaseURL)
	if npmBase == "" && pypiBase == "" {
		if testBase := parseLoopbackTestRegistryBase(os.Getenv(cliUpdateTestRegistryEnvKey)); testBase != "" {
			npmBase = testBase + "/npm"
			pypiBase = testBase + "/pypi"
		}
	}
	discoverPrereq := opts.DiscoverPrereqFn
	if discoverPrereq == nil {
		discoverPrereq = config.DiscoverPrereqBinary
	}
	discoverCLIs := opts.DiscoverCLIsFn
	if discoverCLIs == nil {
		discoverCLIs = config.DiscoverCLIBinaries
	}
	verTimeout := opts.VersionTimeout
	if verTimeout <= 0 {
		verTimeout = cliVersionProbeTimeout
	}
	instTimeout := opts.InstallTimeout
	if instTimeout <= 0 {
		instTimeout = cliInstallHardTimeout
	}
	emitThrottle := opts.EmitThrottle
	if emitThrottle <= 0 {
		emitThrottle = cliInstallEmitThrottle
	}
	baseEnv := opts.BaseEnv
	if baseEnv == nil {
		baseEnv = os.Environ
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	return &CLIInstallManager{
		machineID:        strings.TrimSpace(opts.MachineID),
		hubURL:           strings.TrimSpace(opts.HubURL),
		cfgMgr:           opts.ConfigManager,
		netProvider:      opts.NetworkProvider,
		guard:            opts.Guard,
		emitEvent:        opts.EmitEvent,
		goos:                         goos,
		goarch:                       goarch,
		homeDir:                      home,
		cacheDir:                     cacheDir,
		discoverPrereqFn:             discoverPrereq,
		discoverCLIsFn:               discoverCLIs,
		onCLIUpdated:                 opts.OnCLIUpdated,
		updateHTTPClient:             opts.UpdateHTTPClient,
		npmRegistryBaseURL:           npmBase,
		pypiBaseURL:                  pypiBase,
		disableBackgroundUpdateCheck: opts.DisableBackgroundUpdateCheck,
		bgInitialDelay:               opts.BackgroundInitialDelay,
		bgPollInterval:               opts.BackgroundPollInterval,
		versionTimeout:               verTimeout,
		installTimeout:               instTimeout,
		emitThrottle:                 emitThrottle,
		nowFn:                        opts.NowFn,
		baseEnv:                      baseEnv,
		baseCtx:                      baseCtx,
		baseCancel:                   baseCancel,
	}
}

func (m *CLIInstallManager) now() time.Time {
	if m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now()
}

// InvalidateCache clears the 15-second CLI & prerequisite probe cache.
func (m *CLIInstallManager) InvalidateCache() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.cached = nil
	m.mu.Unlock()
}

// OnModeChange cancels any running install immediately when the machine enters
// read-only kill-switch mode.
func (m *CLIInstallManager) OnModeChange(mode string) {
	if m == nil || mode != config.ModeReadOnly {
		return
	}
	m.mu.Lock()
	job := m.activeJob
	if job != nil {
		job.cancelled.Store(true)
		job.setCancelReason("cancelled: machine switched to read-only mode")
		job.cancel()
	}
	m.mu.Unlock()
}

// Shutdown cancels any in-flight CLI installation and waits for cleanup.
func (m *CLIInstallManager) Shutdown() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.shuttingDown = true
	job := m.activeJob
	if job != nil {
		job.cancelled.Store(true)
		job.setCancelReason("cancelled: daemon shutting down")
		job.cancel()
	}
	m.mu.Unlock()
	m.baseCancel()
	m.wg.Wait()
}

func (m *CLIInstallManager) currentNetworkConfig() updater.NetworkConfig {
	if m.netProvider != nil {
		return updater.NormalizeNetworkConfig(m.netProvider())
	}
	return updater.NetworkConfig{Mode: updater.NetworkModeDirect}
}

func (m *CLIInstallManager) fsPolicy() *fspolicy.Policy {
	if m.guard != nil {
		return m.guard.FSPolicy()
	}
	return nil
}

func (m *CLIInstallManager) currentEnabledAndPolicies() (map[string]bool, map[string]config.CLIPolicy) {
	enabled := make(map[string]bool)
	var policies map[string]config.CLIPolicy
	if m.cfgMgr != nil {
		cfg := m.cfgMgr.SnapshotConfig()
		for _, c := range cfg.EnabledCLIs {
			enabled[c] = true
		}
		policies = cfg.CLIPolicies
	}
	return enabled, policies
}

// GetStatus returns read-only CLI installation health, prerequisite availability,
// redacted proxy metadata, OS-appropriate guided commands, and active/last job state.
func (m *CLIInstallManager) GetStatus(ctx context.Context, req protocol.GetMachineCLIStatusRequest) (*protocol.GetMachineCLIStatusResponse, *protocol.RPCError) {
	now := m.now()

	var probe *cachedCLIProbe
	if !req.Refresh {
		m.mu.Lock()
		if m.cached != nil && now.Sub(m.cached.cachedAt) < cliStatusCacheTTL {
			probe = cloneCachedCLIProbe(m.cached)
		}
		m.mu.Unlock()
	}

	if probe == nil {
		probe = m.probeAll(ctx, now)
		if !probeHasIncompleteVersions(probe) {
			m.mu.Lock()
			m.cached = cloneCachedCLIProbe(probe)
			m.mu.Unlock()
		}
	}

	netCfg := m.currentNetworkConfig()
	proxySummary := buildMachineProxySummary(netCfg)
	enabledMap, _ := m.currentEnabledAndPolicies()

	var updateCache *CLIUpdateCache
	if req.CheckUpdates {
		updateCache = m.refreshCLIUpdates(ctx, true)
	} else {
		updateCache = m.readCLIUpdateCacheSafe()
	}

	clis := make([]protocol.MachineCLIItemStatus, 0, len(probe.clis))
	for _, item := range probe.clis {
		st := m.buildCLIItemStatus(item, enabledMap[item.cli], probe.prereqs, netCfg)
		applyCLIUpdateCacheToItem(&st, updateCache)
		clis = append(clis, st)
	}
	updatesCheckedAt, updateAvailCount, safeUpdateAvailCount := summarizeCLIUpdates(clis, updateCache)

	m.mu.Lock()
	var activeSnap *protocol.CLIInstallJobSnapshot
	if m.activeJob != nil {
		cp := cloneJobSnapshot(m.activeJob.snapshot)
		activeSnap = &cp
	}
	var lastSnap *protocol.CLIInstallJobSnapshot
	if m.lastJob != nil {
		cp := cloneJobSnapshot(*m.lastJob)
		lastSnap = &cp
	}
	m.mu.Unlock()

	return &protocol.GetMachineCLIStatusResponse{
		MachineID:                m.machineID,
		OS:                       m.goos,
		Arch:                     m.goarch,
		Prereqs:                  probe.prereqs,
		Proxy:                    proxySummary,
		CLIs:                     clis,
		CLIDescriptors:           clidesc.DescriptorViews(),
		ActiveJob:                activeSnap,
		LastJob:                  lastSnap,
		CheckedAt:                probe.checkedAt,
		UpdatesCheckedAt:         updatesCheckedAt,
		UpdateAvailableCount:     updateAvailCount,
		SafeUpdateAvailableCount: safeUpdateAvailCount,
	}, nil
}

func (m *CLIInstallManager) probeAll(ctx context.Context, now time.Time) *cachedCLIProbe {
	if ctx == nil {
		ctx = context.Background()
	}
	_, policies := m.currentEnabledAndPolicies()
	policy := m.fsPolicy()

	prereqNames := []string{"npm", "node", "uv", "git"}
	prereqs := make(map[string]protocol.MachinePrereqStatus, len(prereqNames))
	var prereqMu sync.Mutex
	var wg sync.WaitGroup
	// Bound concurrent --version subprocess forks so parallel status probes
	// do not trigger macOS syspolicyd/execve contention timeouts.
	probeSem := make(chan struct{}, maxVersionProbeConcurrency)
	acquireProbeSlot := func() bool {
		select {
		case probeSem <- struct{}{}:
			return true
		case <-ctx.Done():
			return false
		}
	}

	for _, tool := range prereqNames {
		tool := tool
		wg.Add(1)
		go func() {
			defer wg.Done()
			binPath, ok := m.discoverPrereqFn(tool, config.DiscoverPrereqOptions{
				GOOS:     m.goos,
				HomeDir:  m.homeDir,
				FSPolicy: policy,
			})
			st := protocol.MachinePrereqStatus{Available: ok}
			if ok {
				st.Path = binPath
				if acquireProbeSlot() {
					st.Version = m.probeBinaryVersion(ctx, binPath)
					<-probeSem
				}
			}
			prereqMu.Lock()
			prereqs[tool] = st
			prereqMu.Unlock()
		}()
	}

	discResp, _ := m.discoverCLIsFn(config.DiscoverCLIBinariesOptions{
		GOOS:               m.goos,
		HomeDir:            m.homeDir,
		FSPolicy:           policy,
		ConfiguredPolicies: policies,
	})
	supportedIDs := clidesc.SupportedIDs()
	discByCLI := make(map[string]protocol.CLIBinaryDiscoveryItem, len(supportedIDs))
	if discResp != nil {
		for _, item := range discResp.CLIs {
			discByCLI[item.CLI] = item
		}
	}

	cliProbes := make([]cachedCLIItemProbe, len(supportedIDs))
	for i, cli := range supportedIDs {
		i, cli := i, cli
		disc := discByCLI[cli]
		resolvedPath, needsPin := resolveBestCLIPath(disc)
		cliProbes[i] = cachedCLIItemProbe{
			cli:                  cli,
			installed:            resolvedPath != "",
			resolvedPath:         resolvedPath,
			configuredBinaryPath: disc.ConfiguredBinaryPath,
			autoResolvedPath:     disc.AutoResolvedPath,
			needsBinaryPathPin:   needsPin,
		}
		if resolvedPath != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if !acquireProbeSlot() {
					return
				}
				defer func() { <-probeSem }()
				cliProbes[i].version = m.probeBinaryVersion(ctx, resolvedPath)
			}()
		}
	}
	wg.Wait()

	return &cachedCLIProbe{
		prereqs:   prereqs,
		clis:      cliProbes,
		checkedAt: now.Unix(),
		cachedAt:  now,
	}
}

// probeHasIncompleteVersions reports whether any discovered prerequisite or CLI
// returned an empty version string (e.g., transient timeout under fork load).
// Incomplete probes are returned to the caller but skipped from the 15s cache
// so subsequent status checks immediately recover without waiting for TTL expiry.
func probeHasIncompleteVersions(probe *cachedCLIProbe) bool {
	if probe == nil {
		return true
	}
	for _, st := range probe.prereqs {
		if st.Available && strings.TrimSpace(st.Version) == "" {
			return true
		}
	}
	for _, item := range probe.clis {
		if item.installed && strings.TrimSpace(item.version) == "" {
			return true
		}
	}
	return false
}

func (m *CLIInstallManager) probeSingleCLI(ctx context.Context, cli string) (resolvedPath, version string, needsPin bool) {
	_, policies := m.currentEnabledAndPolicies()
	discResp, err := m.discoverCLIsFn(config.DiscoverCLIBinariesOptions{
		CLI:                cli,
		GOOS:               m.goos,
		HomeDir:            m.homeDir,
		FSPolicy:           m.fsPolicy(),
		ConfiguredPolicies: policies,
	})
	if err != nil || discResp == nil || len(discResp.CLIs) == 0 {
		return "", "", false
	}
	resolvedPath, needsPin = resolveBestCLIPath(discResp.CLIs[0])
	if resolvedPath != "" {
		version = m.probeBinaryVersion(ctx, resolvedPath)
	}
	return resolvedPath, version, needsPin
}

func resolveBestCLIPath(disc protocol.CLIBinaryDiscoveryItem) (resolvedPath string, needsPin bool) {
	if disc.ConfiguredBinaryPath != "" && disc.ConfiguredValid {
		return disc.ConfiguredBinaryPath, false
	}
	if disc.AutoResolvedPath != "" {
		return disc.AutoResolvedPath, false
	}
	if len(disc.Candidates) > 0 {
		return disc.Candidates[0].Path, disc.ConfiguredBinaryPath == ""
	}
	return "", false
}

func (m *CLIInstallManager) probeBinaryVersion(ctx context.Context, binPath string) string {
	probeFn := m.probeBinaryVersionFn
	if probeFn == nil {
		probeFn = m.probeBinaryVersionWithErr
	}
	ver, err := probeFn(ctx, binPath)
	if err != nil && errors.Is(err, context.DeadlineExceeded) && (ctx == nil || ctx.Err() == nil) {
		// Retry once on transient first-exec / fork-contention timeout.
		ver, err = probeFn(ctx, binPath)
	}
	if err != nil {
		log.Printf("cli_installer: version probe failed for %s: %v", filepath.Base(binPath), err)
	}
	return ver
}

func (m *CLIInstallManager) probeBinaryVersionWithErr(ctx context.Context, binPath string) (string, error) {
	if strings.TrimSpace(binPath) == "" {
		return "", nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, m.versionTimeout)
	defer cancel()

	cmd, err := prepareDirectToolCommand(probeCtx, binPath, []string{"--version"})
	if err != nil {
		return "", fmt.Errorf("prepare: %w", err)
	}
	cmd.Stdin = nil
	cmd.Env = m.baseEnv()
	procutil.ConfigureProcessGroup(cmd)

	buf := &limitedBuffer{maxBytes: cliVersionMaxOutputBytes}
	cmd.Stdout = buf
	cmd.Stderr = buf

	pg, err := procutil.StartProcessGroup(cmd)
	if err != nil {
		return "", fmt.Errorf("start: %w", err)
	}
	defer func() { _ = pg.Close() }()

	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	select {
	case <-probeCtx.Done():
		_ = pg.Kill()
		<-done
		return "", fmt.Errorf("timeout: %w (buf=%q)", probeCtx.Err(), buf.String())
	case waitErr := <-done:
		if waitErr != nil && buf.Len() == 0 {
			return "", fmt.Errorf("wait: %w", waitErr)
		}
		return extractCleanVersionLine(buf.String()), nil
	}
}

func extractCleanVersionLine(raw string) string {
	clean := ansiEscapeRE.ReplaceAllString(raw, "")
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	for _, line := range strings.Split(clean, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		// Strip remaining non-printable control characters.
		trimmed = strings.Map(func(r rune) rune {
			if r < 0x20 || r == 0x7f {
				return -1
			}
			return r
		}, trimmed)
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) > cliVersionMaxRunes {
			runes := []rune(trimmed)
			trimmed = string(runes[:cliVersionMaxRunes])
		}
		return trimmed
	}
	return ""
}

func buildMachineProxySummary(netCfg updater.NetworkConfig) protocol.MachineProxySummary {
	norm := updater.NormalizeNetworkConfig(netCfg)
	mode := string(norm.Mode)
	if mode == "" {
		mode = string(updater.NetworkModeDirect)
	}
	redacted, hasCreds := updater.RedactProxyURL(norm.ProxyURL)
	return protocol.MachineProxySummary{
		Mode:                mode,
		ProxyURLRedacted:    redacted,
		HasProxyCredentials: hasCreds,
		ApplyToRuntimes:     norm.ApplyToRuntimes,
	}
}

func (m *CLIInstallManager) buildCLIItemStatus(
	probe cachedCLIItemProbe,
	enabled bool,
	prereqs map[string]protocol.MachinePrereqStatus,
	netCfg updater.NetworkConfig,
) protocol.MachineCLIItemStatus {
	item := protocol.MachineCLIItemStatus{
		CLI:                  probe.cli,
		Enabled:              enabled,
		Installed:            probe.installed,
		ResolvedPath:         probe.resolvedPath,
		ConfiguredBinaryPath: probe.configuredBinaryPath,
		AutoResolvedPath:     probe.autoResolvedPath,
		NeedsBinaryPathPin:   probe.needsBinaryPathPin,
		Version:              probe.version,
	}

	if spec, ok := clidesc.LookupSpec(probe.cli); ok && spec.DocsURL != "" {
		item.DocsURL = spec.DocsURL
	}

	isWin := m.goos == "windows"
	switch probe.cli {
	case "codex":
		item.GuidedCommand = "npm install -g @openai/codex@latest"
		if prereqs["npm"].Available {
			item.InstallStrategy = "auto_package"
			item.PackageManager = "npm"
		} else {
			item.InstallStrategy = "guided_copy"
			item.InstallPrereqMissing = "npm"
			item.InstallPrereqHint = "Install Node.js (includes npm) to enable one-click install"
			item.InstallPrereqDocsURL = "https://nodejs.org"
		}
	case "omp":
		item.GuidedCommand = "npm install -g @oh-my-pi/pi-coding-agent@latest"
		if prereqs["npm"].Available {
			item.InstallStrategy = "auto_package"
			item.PackageManager = "npm"
		} else {
			item.InstallStrategy = "guided_copy"
			item.InstallPrereqMissing = "npm"
			item.InstallPrereqHint = "Install Node.js (includes npm) to enable one-click install"
			item.InstallPrereqDocsURL = "https://nodejs.org"
		}
	case "kimi-code":
		if isWin {
			item.GuidedCommand = "irm https://code.kimi.com/install.ps1 | iex"
		} else {
			item.GuidedCommand = "curl -L code.kimi.com/install.sh | bash"
		}
		if prereqs["uv"].Available {
			item.InstallStrategy = "auto_package"
			item.PackageManager = "uv"
		} else {
			item.InstallStrategy = "guided_copy"
			item.InstallPrereqMissing = "uv"
			item.InstallPrereqHint = "Install uv to enable one-click install for kimi-code"
			item.InstallPrereqDocsURL = "https://docs.astral.sh/uv/getting-started/installation/"
		}
	case "agy":
		item.InstallStrategy = "guided_copy"
		if isWin {
			item.GuidedCommand = "irm https://antigravity.google/install.ps1 | iex"
		} else {
			item.GuidedCommand = "curl -fsSL https://antigravity.google/install.sh | bash"
		}
	case "opencode":
		if prereqs["npm"].Available {
			item.InstallStrategy = "auto_package"
			item.PackageManager = "npm"
			item.GuidedCommand = "npm install -g @opencode/cli@latest"
		} else {
			item.InstallStrategy = "guided_copy"
			item.InstallPrereqMissing = "npm"
			item.InstallPrereqHint = "Install Node.js (includes npm) to enable one-click install"
			item.InstallPrereqDocsURL = "https://nodejs.org/"
			if isWin {
				item.GuidedCommand = "npm install -g @opencode/cli@latest"
			} else {
				item.GuidedCommand = "curl -fsSL https://opencode.ai/v2/install | bash"
			}
		}
	case "qwen-code":
		item.GuidedCommand = "npm install -g @qwen-code/qwen-code@latest"
		nodeMajor, nodeOK := parseNodeMajorVersion(prereqs["node"].Version)
		node20OK := prereqs["node"].Available && nodeOK && nodeMajor >= 20
		if prereqs["npm"].Available && node20OK {
			item.InstallStrategy = "auto_package"
			item.PackageManager = "npm"
		} else {
			item.InstallStrategy = "guided_copy"
			item.InstallPrereqDocsURL = "https://nodejs.org/"
			if !prereqs["npm"].Available {
				item.InstallPrereqMissing = "npm"
				item.InstallPrereqHint = "Install Node.js (>= 20, includes npm) to enable one-click install for qwen-code"
			} else {
				item.InstallPrereqMissing = "node20"
				item.InstallPrereqHint = "Upgrade Node.js to >= 20 to enable one-click install for qwen-code"
			}
		}
	case "claude":
		if prereqs["npm"].Available {
			item.InstallStrategy = "auto_package"
			item.PackageManager = "npm"
			item.GuidedCommand = "npm install -g @anthropic-ai/claude-code@latest"
		} else {
			item.InstallStrategy = "guided_copy"
			item.InstallPrereqMissing = "npm"
			item.InstallPrereqHint = "Install Node.js (includes npm) to enable one-click install"
			item.InstallPrereqDocsURL = "https://nodejs.org/"
			if isWin {
				item.GuidedCommand = "irm https://claude.ai/install.ps1 | iex"
			} else {
				item.GuidedCommand = "curl -fsSL https://claude.ai/install.sh | bash"
			}
		}
	}

	if item.GuidedCommand != "" &&
		netCfg.Mode == updater.NetworkModeProxy &&
		strings.TrimSpace(netCfg.ProxyURL) != "" &&
		updater.ValidateNetworkConfig(netCfg, false) == nil {
		redactedURL, _ := updater.RedactProxyURL(netCfg.ProxyURL)
		if redactedURL != "" {
			if isWin {
				item.GuidedCommandWithProxy = fmt.Sprintf(`$env:HTTPS_PROXY="%s"; $env:HTTP_PROXY="%s"; %s`, redactedURL, redactedURL, item.GuidedCommand)
			} else {
				item.GuidedCommandWithProxy = fmt.Sprintf(`HTTPS_PROXY="%s" HTTP_PROXY="%s" %s`, redactedURL, redactedURL, item.GuidedCommand)
			}
		}
	}
	return item
}

type installRecipe struct {
	tool         string
	args         []string
	minNodeMajor int
}

func parseNodeMajorVersion(raw string) (int, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	trimmed = strings.TrimPrefix(strings.TrimPrefix(trimmed, "v"), "V")
	end := 0
	for end < len(trimmed) && trimmed[end] >= '0' && trimmed[end] <= '9' {
		end++
	}
	if end == 0 {
		return 0, false
	}
	major, err := strconv.Atoi(trimmed[:end])
	if err != nil || major <= 0 {
		return 0, false
	}
	return major, true
}

func hardcodedInstallRecipe(cli string) (installRecipe, *protocol.RPCError) {
	switch cli {
	case "codex":
		return installRecipe{
			tool: "npm",
			args: []string{"install", "-g", "@openai/codex@latest"},
		}, nil
	case "omp":
		return installRecipe{
			tool: "npm",
			args: []string{"install", "-g", "@oh-my-pi/pi-coding-agent@latest"},
		}, nil
	case "kimi-code":
		return installRecipe{
			tool: "uv",
			args: []string{"tool", "install", "--upgrade", "kimi-cli"},
		}, nil
	case "opencode":
		return installRecipe{
			tool: "npm",
			args: []string{"install", "-g", "@opencode/cli@latest"},
		}, nil
	case "qwen-code":
		return installRecipe{
			tool:         "npm",
			args:         []string{"install", "-g", "@qwen-code/qwen-code@latest"},
			minNodeMajor: 20,
		}, nil
	case "claude":
		return installRecipe{
			tool: "npm",
			args: []string{"install", "-g", "@anthropic-ai/claude-code@latest"},
		}, nil
	case "agy":
		return installRecipe{}, &protocol.RPCError{
			Code:    protocol.ErrNotSupported,
			Message: "agy does not support automatic installation; use the guided install command",
		}
	default:
		return installRecipe{}, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("unsupported cli %q", cli),
		}
	}
}

// StartInstall validates inputs, resolves the vetted package manager (npm or uv),
// acquires the single-concurrency install lock, and launches an asynchronous,
// shell-free installation job returning immediately with the initial job snapshot.
func (m *CLIInstallManager) StartInstall(req protocol.InstallMachineCLIPayload) (*protocol.InstallMachineCLIResponse, *protocol.RPCError) {
	cli := strings.TrimSpace(req.CLI)
	recipe, rpcErr := hardcodedInstallRecipe(cli)
	if rpcErr != nil {
		return nil, rpcErr
	}
	action := strings.TrimSpace(req.Action)
	if action != "install" && action != "update" {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("invalid action %q (must be install or update)", req.Action),
		}
	}

	toolBin, ok := m.discoverPrereqFn(recipe.tool, config.DiscoverPrereqOptions{
		GOOS:     m.goos,
		HomeDir:  m.homeDir,
		FSPolicy: m.fsPolicy(),
	})
	if !ok || strings.TrimSpace(toolBin) == "" {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrNotSupported,
			Message: fmt.Sprintf("required package manager %q was not found in trusted directories", recipe.tool),
		}
	}
	if recipe.minNodeMajor > 0 {
		nodeBin, nodeFound := m.discoverPrereqFn("node", config.DiscoverPrereqOptions{
			GOOS:     m.goos,
			HomeDir:  m.homeDir,
			FSPolicy: m.fsPolicy(),
		})
		if !nodeFound || strings.TrimSpace(nodeBin) == "" {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrNotSupported,
				Message: fmt.Sprintf("%s requires Node.js >= %d, which was not found in trusted directories", cli, recipe.minNodeMajor),
			}
		}
		nodeVer := m.probeBinaryVersion(m.baseCtx, nodeBin)
		major, okVer := parseNodeMajorVersion(nodeVer)
		if !okVer || major < recipe.minNodeMajor {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrNotSupported,
				Message: fmt.Sprintf("%s requires Node.js >= %d (detected %q)", cli, recipe.minNodeMajor, nodeVer),
			}
		}
	}

	netCfg := m.currentNetworkConfig()
	hasValidProxy := netCfg.Mode == updater.NetworkModeProxy &&
		strings.TrimSpace(netCfg.ProxyURL) != "" &&
		updater.ValidateNetworkConfig(netCfg, false) == nil

	useProxy := false
	if req.UseMachineProxy == nil {
		useProxy = hasValidProxy
	} else if *req.UseMachineProxy {
		if !hasValidProxy {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: "machine proxy mode is not configured with a valid proxy_url",
			}
		}
		useProxy = true
	}

	rawProxyURL := ""
	redactedProxy := ""
	if useProxy {
		rawProxyURL = strings.TrimSpace(netCfg.ProxyURL)
		redactedProxy, _ = updater.RedactProxyURL(rawProxyURL)
	}

	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "agent-server is shutting down"}
	}
	if m.guard != nil && m.guard.Mode() == config.ModeReadOnly {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
	}
	if m.activeJob != nil && m.activeJob.snapshot.Status == "running" {
		m.mu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrConflict,
			Message: fmt.Sprintf("another CLI install job (%s for %s) is already running", m.activeJob.snapshot.JobID, m.activeJob.snapshot.CLI),
		}
	}

	nowSec := m.now().Unix()
	jobID := newCLIInstallJobID()
	jobCtx, cancel := context.WithTimeout(m.baseCtx, m.installTimeout)
	job := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:            jobID,
			MachineID:        m.machineID,
			CLI:              cli,
			Action:           action,
			Status:           "running",
			UsedProxy:        useProxy,
			ProxyURLRedacted: redactedProxy,
			StartedAt:        nowSec,
			UpdatedAt:        nowSec,
		},
		cancel:      cancel,
		rawProxyURL: rawProxyURL,
	}
	m.activeJob = job
	initialSnap := cloneJobSnapshot(job.snapshot)
	m.wg.Add(1)
	m.mu.Unlock()

	if m.guard != nil {
		m.guard.RecordAudit(
			protocol.ActionInstallMachineCLI,
			"started",
			formatCLIInstallAuditDetail(cli, action, useProxy, redactedProxy, "running", nil),
		)
	}
	m.emitJobUpdate(initialSnap)

	env := m.buildInstallProcessEnv(recipe.tool, netCfg, useProxy)
	go m.runInstallJob(jobCtx, job, toolBin, recipe.args, env)

	return &protocol.InstallMachineCLIResponse{Job: initialSnap}, nil
}

// CancelInstall cancels the currently running CLI install job.
func (m *CLIInstallManager) CancelInstall(req protocol.CancelMachineCLIInstallPayload) (*protocol.CancelMachineCLIInstallResponse, *protocol.RPCError) {
	wantJobID := strings.TrimSpace(req.JobID)

	m.mu.Lock()
	if m.guard != nil && m.guard.Mode() == config.ModeReadOnly {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
	}
	if m.activeJob == nil {
		var last *protocol.CLIInstallJobSnapshot
		if m.lastJob != nil {
			cp := cloneJobSnapshot(*m.lastJob)
			last = &cp
		}
		m.mu.Unlock()
		return &protocol.CancelMachineCLIInstallResponse{
			Cancelled: false,
			Job:       last,
		}, nil
	}
	if wantJobID != "" && m.activeJob.snapshot.JobID != wantJobID {
		m.mu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("job_id %q does not match active install job %q", wantJobID, m.activeJob.snapshot.JobID),
		}
	}
	m.activeJob.cancelled.Store(true)
	m.activeJob.setCancelReason("cancelled by owner")
	m.activeJob.cancel()
	snap := cloneJobSnapshot(m.activeJob.snapshot)
	m.mu.Unlock()

	if m.guard != nil {
		m.guard.RecordAudit(
			protocol.ActionCancelMachineCLIInstall,
			"ok",
			fmt.Sprintf("job_id=%s cli=%s", snap.JobID, snap.CLI),
		)
	}
	return &protocol.CancelMachineCLIInstallResponse{
		Cancelled: true,
		Job:       &snap,
	}, nil
}

func (m *CLIInstallManager) buildInstallProcessEnv(tool string, netCfg updater.NetworkConfig, useProxy bool) []string {
	stripped := procutil.StripEnvKeys(
		m.baseEnv(),
		"HTTP_PROXY", "http_proxy",
		"HTTPS_PROXY", "https_proxy",
		"ALL_PROXY", "all_proxy",
		"NO_PROXY", "no_proxy",
	)
	overrides := []string{
		"CI=1",
		"NO_COLOR=1",
	}
	switch tool {
	case "npm":
		overrides = append(overrides, "npm_config_fund=false", "npm_config_audit=false")
	case "uv":
		overrides = append(overrides, "UV_NO_PROGRESS=1")
	}
	if useProxy {
		overrides = append(overrides, config.BuildCLIInstallProxyEnv(netCfg, m.hubURL)...)
	}
	return procutil.MergeEnv(stripped, overrides)
}

func (m *CLIInstallManager) runInstallJob(
	jobCtx context.Context,
	job *activeCLIInstallJob,
	toolBin string,
	args []string,
	env []string,
) {
	defer m.wg.Done()
	defer job.cancel()

	cmd, err := prepareDirectToolCommand(jobCtx, toolBin, args)
	if err != nil {
		m.finishInstallJob(job, "failed", nil, redactInstallText(err.Error(), job.rawProxyURL))
		return
	}
	cmd.Stdin = nil
	cmd.Env = env
	procutil.ConfigureProcessGroup(cmd)

	pr, pw, pipeErr := os.Pipe()
	if pipeErr != nil {
		m.finishInstallJob(job, "failed", nil, redactInstallText(fmt.Sprintf("create output pipe: %v", pipeErr), job.rawProxyURL))
		return
	}
	cmd.Stdout = pw
	cmd.Stderr = pw

	pg, startErr := procutil.StartProcessGroup(cmd)
	_ = pw.Close()
	if startErr != nil {
		_ = pr.Close()
		m.finishInstallJob(job, "failed", nil, redactInstallText(fmt.Sprintf("start %s: %v", filepath.Base(toolBin), startErr), job.rawProxyURL))
		return
	}
	defer func() { _ = pg.Close() }()

	// Ensure the entire process group / Windows Job Object is terminated promptly
	// on cancel or timeout so nested package manager children never linger.
	watchDone := make(chan struct{})
	go func() {
		select {
		case <-jobCtx.Done():
			_ = pg.Kill()
		case <-watchDone:
		}
	}()

	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		defer pr.Close()
		m.streamInstallOutput(job, pr)
	}()

	waitErr := cmd.Wait()
	close(watchDone)
	<-readerDone

	var exitCodePtr *int
	status := "succeeded"
	errMsg := ""

	switch {
	case job.cancelled.Load():
		status = "cancelled"
		errMsg = job.getCancelReason()
		if errMsg == "" {
			errMsg = "cancelled"
		}
		if waitErr != nil {
			var ee *exec.ExitError
			if errors.As(waitErr, &ee) {
				code := ee.ExitCode()
				exitCodePtr = &code
			}
		}
	case errors.Is(jobCtx.Err(), context.DeadlineExceeded):
		status = "failed"
		errMsg = fmt.Sprintf("installation timed out after %s", m.installTimeout)
	case waitErr != nil:
		status = "failed"
		var ee *exec.ExitError
		if errors.As(waitErr, &ee) {
			code := ee.ExitCode()
			exitCodePtr = &code
		}
		errMsg = redactInstallText(waitErr.Error(), job.rawProxyURL)
	default:
		zero := 0
		exitCodePtr = &zero
	}

	m.finishInstallJob(job, status, exitCodePtr, errMsg)
}

func (m *CLIInstallManager) streamInstallOutput(job *activeCLIInstallJob, r io.Reader) {
	br := bufio.NewReaderSize(r, 8192)
	var lastEmit time.Time
	dirty := false

	flush := func(force bool) {
		if !dirty {
			return
		}
		now := time.Now()
		if !force && !lastEmit.IsZero() && now.Sub(lastEmit) < m.emitThrottle {
			return
		}
		m.mu.Lock()
		snap := cloneJobSnapshot(job.snapshot)
		m.mu.Unlock()
		m.emitJobUpdate(snap)
		lastEmit = now
		dirty = false
	}

	for {
		chunk, err := readInstallLineChunk(br, 8192)
		if len(chunk) > 0 {
			cleaned := sanitizeInstallChunk(chunk, job.rawProxyURL)
			if cleaned != "" {
				m.mu.Lock()
				job.snapshot.LogTail, job.snapshot.LogTruncated = appendAndRedactLogTail(
					job.snapshot.LogTail,
					cleaned,
					job.snapshot.LogTruncated,
					cliInstallLogMaxBytes,
					job.rawProxyURL,
				)
				job.snapshot.UpdatedAt = m.now().Unix()
				m.mu.Unlock()
				dirty = true
				flush(false)
			}
		}
		if err != nil {
			break
		}
	}
	flush(true)
}

func readInstallLineChunk(br *bufio.Reader, maxChunk int) (string, error) {
	var buf bytes.Buffer
	for buf.Len() < maxChunk {
		b, err := br.ReadByte()
		if err != nil {
			return buf.String(), err
		}
		buf.WriteByte(b)
		if b == '\n' || b == '\r' {
			return buf.String(), nil
		}
	}
	return buf.String(), nil
}

func sanitizeInstallChunk(raw, rawProxyURL string) string {
	clean := ansiEscapeRE.ReplaceAllString(raw, "")
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	clean = redactInstallText(clean, rawProxyURL)
	clean = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' || r >= 0x20 {
			if r == 0x7f {
				return -1
			}
			return r
		}
		return -1
	}, clean)
	return clean
}

func redactInstallText(text, rawProxyURL string) string {
	if text == "" {
		return ""
	}
	out := redactSecretFromText(text, rawProxyURL)
	trimmed := strings.TrimSpace(rawProxyURL)
	if trimmed != "" {
		if u, err := url.Parse(trimmed); err == nil && u.User != nil {
			if userInfo := u.User.String(); userInfo != "" && strings.Contains(userInfo, ":") {
				out = strings.ReplaceAll(out, userInfo, "***:***")
			}
			if pass, ok := u.User.Password(); ok && pass != "" {
				out = strings.ReplaceAll(out, pass, "***")
				if qEsc := url.QueryEscape(pass); qEsc != "" && qEsc != pass {
					out = strings.ReplaceAll(out, qEsc, "***")
				}
				if pEsc := url.PathEscape(pass); pEsc != "" && pEsc != pass {
					out = strings.ReplaceAll(out, pEsc, "***")
				}
			}
		}
	}
	return proxyCredsFallbackRE.ReplaceAllString(out, "${1}://***:***@")
}

func appendAndRedactLogTail(existing, addition string, alreadyTruncated bool, maxBytes int, rawProxyURL string) (string, bool) {
	// Only the seam spanning the end of existing + addition can reassemble a
	// credential split across chunk boundaries. Redacting just that bounded
	// overlap keeps streaming O(N) even at 64 KiB under heavy output.
	overlap := 512
	if need := len(rawProxyURL)*3 + 128; need > overlap {
		overlap = need
	}
	if len(existing) <= overlap {
		merged := redactInstallText(existing+addition, rawProxyURL)
		return appendLogTail("", merged, alreadyTruncated, maxBytes)
	}
	cut := len(existing) - overlap
	for cut > 0 && !utf8.RuneStart(existing[cut]) {
		cut--
	}
	prefix := existing[:cut]
	seam := redactInstallText(existing[cut:]+addition, rawProxyURL)
	return appendLogTail(prefix, seam, alreadyTruncated, maxBytes)
}

func appendLogTail(existing, addition string, alreadyTruncated bool, maxBytes int) (string, bool) {
	combined := existing + addition
	if len(combined) <= maxBytes {
		return combined, alreadyTruncated
	}
	trimmed := combined[len(combined)-maxBytes:]
	// Advance to the next valid UTF-8 rune boundary without skipping multibyte leaders.
	for len(trimmed) > 0 && !utf8.RuneStart(trimmed[0]) {
		trimmed = trimmed[1:]
	}
	return trimmed, true
}

func (m *CLIInstallManager) finishInstallJob(job *activeCLIInstallJob, status string, exitCode *int, errMsg string) {
	m.InvalidateCache()

	var resolvedPath, version string
	var needsPin bool
	if status == "succeeded" {
		probeCtx, cancel := context.WithTimeout(m.baseCtx, m.versionTimeout+2*time.Second)
		resolvedPath, version, needsPin = m.probeSingleCLI(probeCtx, job.snapshot.CLI)
		cancel()
		if m.onCLIUpdated != nil {
			m.onCLIUpdated(job.snapshot.CLI)
		}
		m.reconcileCacheAfterCLIUpdate(job.snapshot.CLI, version)
	}

	nowSec := m.now().Unix()
	m.mu.Lock()
	job.snapshot.Status = status
	job.snapshot.ExitCode = exitCode
	job.snapshot.Error = errMsg
	job.snapshot.UpdatedAt = nowSec
	job.snapshot.FinishedAt = nowSec
	if status == "succeeded" {
		job.snapshot.ResolvedPath = resolvedPath
		job.snapshot.Version = version
		job.snapshot.NeedsBinaryPathPin = needsPin
	}
	finalSnap := cloneJobSnapshot(job.snapshot)
	m.lastJob = &finalSnap
	if m.activeJob == job {
		m.activeJob = nil
	}
	m.mu.Unlock()

	if m.guard != nil {
		m.guard.RecordAudit(
			protocol.ActionInstallMachineCLI,
			status,
			formatCLIInstallAuditDetail(finalSnap.CLI, finalSnap.Action, finalSnap.UsedProxy, finalSnap.ProxyURLRedacted, status, exitCode),
		)
	}
	m.emitJobUpdate(finalSnap)
}

func (m *CLIInstallManager) emitJobUpdate(snap protocol.CLIInstallJobSnapshot) {
	if m.emitEvent == nil {
		return
	}
	_ = m.emitEvent(context.Background(), protocol.EventMachineCLIInstallUpdated, snap)
}

func formatCLIInstallAuditDetail(cli, action string, usedProxy bool, redactedProxy, status string, exitCode *int) string {
	parts := []string{
		"cli=" + strings.TrimSpace(cli),
		"action=" + strings.TrimSpace(action),
		fmt.Sprintf("used_proxy=%t", usedProxy),
		"status=" + strings.TrimSpace(status),
	}
	if p := strings.TrimSpace(redactedProxy); p != "" {
		parts = append(parts, "proxy="+p)
	}
	if exitCode != nil {
		parts = append(parts, fmt.Sprintf("exit_code=%d", *exitCode))
	}
	return strings.Join(parts, " ")
}

// prepareDirectToolCommand invokes bin directly with ZERO shell (no sh -c / cmd /c).
// On Windows, if bin is npm.cmd, it resolves sibling node.exe + npm-cli.js directly
// with strict symlink/reparse and containment validation and fails closed on error
// (never falling back to cmd.exe).
func prepareDirectToolCommand(ctx context.Context, bin string, args []string) (*exec.Cmd, error) {
	if goruntime.GOOS == "windows" && strings.EqualFold(filepath.Base(bin), "npm.cmd") {
		nodeExe, npmCLI, err := resolveWindowsNPMDirectTarget(bin)
		if err != nil {
			return nil, err
		}
		cmdArgs := append([]string{npmCLI}, args...)
		cmd := exec.CommandContext(ctx, nodeExe, cmdArgs...)
		procutil.ConfigureNoWindow(cmd)
		return cmd, nil
	}
	return procutil.PrepareCommandContext(ctx, bin, args, procutil.LaunchOptions{AllowCmdFallback: false})
}

// resolveWindowsNPMDirectTarget validates a Windows npm.cmd path and resolves its
// sibling node.exe and node_modules/npm/bin/npm-cli.js targets with zero-symlink/reparse
// traversal and strict containment inside npm.cmd's canonical directory.
func resolveWindowsNPMDirectTarget(bin string) (nodeExe string, npmCLI string, err error) {
	return resolveWindowsNPMDirectTargetForOS(bin, "windows")
}

func resolveWindowsNPMDirectTargetForOS(bin, goos string) (string, string, error) {
	trimmed := strings.TrimSpace(bin)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", "", fmt.Errorf("invalid npm.cmd path")
	}
	validateBinPath := func(p string) error {
		if goos == "windows" {
			return procutil.ValidateWindowsBinaryPath(p)
		}
		if !filepath.IsAbs(p) {
			return fmt.Errorf("path %q must be absolute", p)
		}
		return fssec.ValidateHostPathSyntax(p)
	}
	validateFilePath := func(p string) error {
		if goos == "windows" {
			return fssec.ValidateWindowsPathSyntax(p)
		}
		if !filepath.IsAbs(p) {
			return fmt.Errorf("path %q must be absolute", p)
		}
		return fssec.ValidateHostPathSyntax(p)
	}

	if err := validateBinPath(trimmed); err != nil {
		return "", "", fmt.Errorf("unsafe npm.cmd path: %w", err)
	}
	resolvedBin, err := filepath.EvalSymlinks(trimmed)
	if err != nil {
		return "", "", fmt.Errorf("resolve npm.cmd path: %w", err)
	}
	resolvedBin = filepath.Clean(resolvedBin)
	if err := validateBinPath(resolvedBin); err != nil {
		return "", "", fmt.Errorf("unsafe resolved npm.cmd path: %w", err)
	}
	binInfo, err := os.Lstat(resolvedBin)
	if err != nil || fssec.IsReparseOrSymlink(binInfo) || !binInfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("resolved npm.cmd is not a regular file")
	}
	dir := filepath.Dir(resolvedBin)

	// 1. Validate sibling node.exe (Lstat regular + non-symlink/reparse + EvalSymlinks containment).
	nodeExe := filepath.Join(dir, "node.exe")
	if err := validateBinPath(nodeExe); err != nil {
		return "", "", fmt.Errorf("unsafe node.exe path: %w", err)
	}
	nInfo, err := os.Lstat(nodeExe)
	if err != nil {
		return "", "", fmt.Errorf("stat node.exe: %w", err)
	}
	if fssec.IsReparseOrSymlink(nInfo) || !nInfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("node.exe must be a regular non-symlink file")
	}
	resolvedNode, err := filepath.EvalSymlinks(nodeExe)
	if err != nil {
		return "", "", fmt.Errorf("resolve node.exe: %w", err)
	}
	resolvedNode = filepath.Clean(resolvedNode)
	if err := validateBinPath(resolvedNode); err != nil {
		return "", "", fmt.Errorf("unsafe resolved node.exe path: %w", err)
	}
	if !isPathStrictlyContainedInDir(resolvedNode, dir, goos) {
		return "", "", fmt.Errorf("node.exe escapes npm directory")
	}

	// 2. Validate every parent directory along node_modules/npm/bin against symlink/reparse points.
	curDir := dir
	for _, seg := range []string{"node_modules", "npm", "bin"} {
		curDir = filepath.Join(curDir, seg)
		if err := validateFilePath(curDir); err != nil {
			return "", "", fmt.Errorf("unsafe npm directory %s: %w", seg, err)
		}
		dInfo, err := os.Lstat(curDir)
		if err != nil {
			return "", "", fmt.Errorf("stat npm directory %s: %w", seg, err)
		}
		if fssec.IsReparseOrSymlink(dInfo) || !dInfo.IsDir() {
			return "", "", fmt.Errorf("npm directory %s must be a non-symlink directory", seg)
		}
	}

	// 3. Validate npm-cli.js (syntax + Lstat regular + non-symlink/reparse + EvalSymlinks containment).
	npmCLI := filepath.Join(curDir, "npm-cli.js")
	if err := validateFilePath(npmCLI); err != nil {
		return "", "", fmt.Errorf("unsafe npm-cli.js path: %w", err)
	}
	sInfo, err := os.Lstat(npmCLI)
	if err != nil {
		return "", "", fmt.Errorf("stat npm-cli.js: %w", err)
	}
	if fssec.IsReparseOrSymlink(sInfo) || !sInfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("npm-cli.js must be a regular non-symlink file")
	}
	resolvedCLI, err := filepath.EvalSymlinks(npmCLI)
	if err != nil {
		return "", "", fmt.Errorf("resolve npm-cli.js: %w", err)
	}
	resolvedCLI = filepath.Clean(resolvedCLI)
	if err := validateFilePath(resolvedCLI); err != nil {
		return "", "", fmt.Errorf("unsafe resolved npm-cli.js path: %w", err)
	}
	if !isPathStrictlyContainedInDir(resolvedCLI, dir, goos) {
		return "", "", fmt.Errorf("npm-cli.js escapes npm directory")
	}

	return resolvedNode, resolvedCLI, nil
}

func isPathStrictlyContainedInDir(target, dir, goos string) bool {
	norm := func(p string) string {
		s := filepath.ToSlash(filepath.Clean(p))
		if goos == "windows" || goos == "darwin" {
			s = strings.ToLower(s)
		}
		return strings.TrimRight(s, "/")
	}
	nTarget := norm(target)
	nDir := norm(dir)
	if nTarget == "" || nDir == "" || nTarget == nDir {
		return false
	}
	return strings.HasPrefix(nTarget, nDir+"/")
}

func newCLIInstallJobID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("cli-inst-%d", time.Now().UnixNano())
	}
	return "cli-inst-" + hex.EncodeToString(b[:])
}

func cloneJobSnapshot(in protocol.CLIInstallJobSnapshot) protocol.CLIInstallJobSnapshot {
	out := in
	if in.ExitCode != nil {
		v := *in.ExitCode
		out.ExitCode = &v
	}
	return out
}

func cloneCachedCLIProbe(in *cachedCLIProbe) *cachedCLIProbe {
	if in == nil {
		return nil
	}
	prereqs := make(map[string]protocol.MachinePrereqStatus, len(in.prereqs))
	for k, v := range in.prereqs {
		prereqs[k] = v
	}
	clis := make([]cachedCLIItemProbe, len(in.clis))
	copy(clis, in.clis)
	return &cachedCLIProbe{
		prereqs:   prereqs,
		clis:      clis,
		checkedAt: in.checkedAt,
		cachedAt:  in.cachedAt,
	}
}

type limitedBuffer struct {
	mu       sync.Mutex
	buf      bytes.Buffer
	maxBytes int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rem := l.maxBytes - l.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = l.buf.Write(p[:rem])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}

func (l *limitedBuffer) Len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Len()
}

func (l *limitedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}
