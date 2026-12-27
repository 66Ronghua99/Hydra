package cliadmin

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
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


// CLIInstallManagerOptions configures read-only CLI health/prereq detection and
// controlled, shell-free, proxy-aware package installation.
type CLIInstallManagerOptions struct {
	MachineID        string
	HubURL           string
	ConfigManager    *sysconfig.MachineConfigManager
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
	cfgMgr           *sysconfig.MachineConfigManager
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

// JobSnapshot returns a copy of the active or most recent CLI install job
// matching jobID (or any active/last job when jobID is empty) without
// triggering prerequisite or binary probing.
func (m *CLIInstallManager) JobSnapshot(jobID string) (protocol.CLIInstallJobSnapshot, bool) {
	if m == nil {
		return protocol.CLIInstallJobSnapshot{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lastJob != nil && (jobID == "" || m.lastJob.JobID == jobID) {
		return cloneJobSnapshot(*m.lastJob), true
	}
	if m.activeJob != nil && (jobID == "" || m.activeJob.snapshot.JobID == jobID) {
		return cloneJobSnapshot(m.activeJob.snapshot), true
	}
	return protocol.CLIInstallJobSnapshot{}, false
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
		job.setCancelReason("cancelled: machine switched to read-only mode")
		job.cancelled.Store(true)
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
		job.setCancelReason("cancelled: daemon shutting down")
		job.cancelled.Store(true)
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

