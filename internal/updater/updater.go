package updater

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/version"
)

// Role identifies whether the updater manages a Hub or Agent Server binary.
type Role string

const (
	RoleHub   Role = "hub"
	RoleAgent Role = "agent"
)

const (
	DefaultRepo            = "66Ronghua99/Hydra"
	DefaultHubLabel        = "com.hydra.hub"
	DefaultAgentLabel      = "com.hydra.agent"
	DefaultHubService      = "hydra-hub"
	DefaultAgentService    = "hydra-agent"
	DefaultRestartDelay    = 3 * time.Second
	ServiceRestartCooldown = 15 * time.Second

	MaxDownloadBytes    = 128 << 20 // 128 MiB
	MaxEntryBytes       = 128 << 20 // 128 MiB
	MaxRedirectHops     = 5
	SmokeTestTimeout    = 5 * time.Second
	DownloadTimeout     = 5 * time.Minute
	ReadStallTimeout    = 30 * time.Second
	MaxDownloadAttempts = 5
	InitialRetryBackoff = 1 * time.Second
	MaxRetryBackoff     = 10 * time.Second
)

var (
	// ErrInProgress is returned when another self-update is already executing or awaiting restart.
	ErrInProgress = errors.New("self-update already in progress")
	// ErrNotSupported is returned when the host environment cannot perform managed self-updates.
	ErrNotSupported = errors.New("self-update is not supported in this environment")
	// ErrRestartCooldown is returned when a service restart was recently scheduled and is still cooling down.
	ErrRestartCooldown = errors.New("service restart is in cooldown")
)

var (
	repoPattern         = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	serviceLabelPattern = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	serviceNamePattern  = regexp.MustCompile(`^[A-Za-z0-9@._-]+$`)

	defaultRedirectHosts = []string{
		"github.com",
		"objects.githubusercontent.com",
		"release-assets.githubusercontent.com",
	}

	errDownloadExceedsLimit = errors.New("download exceeds maximum allowed size")
)

// RestartPlan captures all paths and OS service parameters needed to execute a
// detached restart with health verification and automatic .bak rollback.
type RestartPlan struct {
	Role                     Role
	BinaryPath               string
	BackupPath               string
	CompanionPath            string
	CompanionBackupPath      string
	ConfigPath               string
	ConfigBackupPath         string
	ServiceLabel             string
	ServiceName              string
	SystemdSystem            bool
	PreserveDetachedChildren bool
	HealthURL                string
	Delay                    time.Duration
	LogPath                  string
}

// ServiceRestartParams configures a standalone managed service restart (without
// replacing the binary). When ConfigPath and ConfigBackupPath are provided, the
// detached helper atomically restores ConfigBackupPath with 0600 permissions if
// the restarted process fails startup health verification.
type ServiceRestartParams struct {
	Delay            time.Duration
	ConfigPath       string
	ConfigBackupPath string
	Reason           string
}

// ServiceRestartResult summarizes a scheduled detached service restart.
type ServiceRestartResult struct {
	Status   string
	Strategy string
	DelaySec int
}

// Options configures a shared Updater instance.
type Options struct {
	Role                 Role
	Repo                 string
	BinaryPath           string
	CompanionCLIPath     string
	ServiceLabel         string
	ServiceName          string
	SystemdSystem        bool
	HealthURL            string
	RestartDelay         time.Duration
	LogPath              string
	HTTPClient           *http.Client
	AllowedURLPrefixes   []string
	AllowedRedirectHosts []string
	SkipServiceCheck     bool
	SandboxCheckFn       func() (bool, string)
	RestartFn            func(ctx context.Context, plan RestartPlan) error
	NetworkConfig        NetworkConfig
	ReadStallTimeout     time.Duration
	RetryBackoff         time.Duration
}

// ApplyParams specifies a verified release artifact to download and apply.
type ApplyParams struct {
	Channel  string
	Version  string
	Commit   string
	AssetURL string
	SHA256   string
}

// Result summarizes an applied update awaiting detached service restart.
type Result struct {
	Status          string
	PreviousVersion string
	TargetVersion   string
	BackupPath      string
}

// Updater executes supply-chain-verified, atomic self-updates for Hub and Agent Server.
type Updater struct {
	opts                  Options
	repo                  string
	binaryPath            string
	companionCLIPath      string
	legacyCompanionPath   string
	serviceLabel          string
	serviceName           string
	restartDelay          time.Duration
	logPath               string
	allowedURLPrefixes    []string
	allowedRedirectHosts  map[string]struct{}
	allowInsecureTestHTTP bool

	maxDownloadBytes int64
	maxEntryBytes    int64
	smokeTestTimeout time.Duration
	readStallTimeout time.Duration
	retryBackoff     time.Duration

	netMu  sync.RWMutex
	netCfg NetworkConfig

	inFlight                    atomic.Bool
	restartPendingUntil         atomic.Int64
	updateRestartPendingUntil   atomic.Int64
	serviceRestartCooldownUntil atomic.Int64
	restartMu                   sync.Mutex
	nowFn                       func() time.Time
}

// New constructs an Updater with safe security defaults applied.
func New(opts Options) *Updater {
	repo := strings.TrimSpace(opts.Repo)
	if repo == "" {
		repo = DefaultRepo
	}

	label := strings.TrimSpace(opts.ServiceLabel)
	if label == "" {
		if opts.Role == RoleHub {
			label = DefaultHubLabel
		} else {
			label = DefaultAgentLabel
		}
	}

	serviceName := strings.TrimSpace(opts.ServiceName)
	if serviceName == "" {
		if opts.Role == RoleHub {
			serviceName = DefaultHubService
		} else {
			serviceName = DefaultAgentService
		}
	}

	delay := opts.RestartDelay
	if delay <= 0 {
		delay = DefaultRestartDelay
	}

	binPath := strings.TrimSpace(opts.BinaryPath)
	if binPath == "" {
		if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
			if resolved, evalErr := filepath.EvalSymlinks(exe); evalErr == nil && strings.TrimSpace(resolved) != "" {
				binPath = filepath.Clean(resolved)
			} else {
				binPath = filepath.Clean(exe)
			}
		}
	} else {
		binPath = filepath.Clean(binPath)
	}

	companionPath := strings.TrimSpace(opts.CompanionCLIPath)
	legacyCompanionPath := ""
	if opts.Role == RoleAgent {
		if companionPath == "" && binPath != "" {
			companionPath = filepath.Join(filepath.Dir(binPath), "hydra")
		} else if companionPath != "" {
			companionPath = filepath.Clean(companionPath)
		}
		if companionPath != "" {
			legacyCompanionPath = filepath.Join(filepath.Dir(companionPath), "actrl")
		}
	} else if companionPath != "" {
		companionPath = filepath.Clean(companionPath)
	}

	logPath := strings.TrimSpace(opts.LogPath)
	if logPath == "" {
		if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
			dataDir := filepath.Join(home, ".hydra")
			if _, err := os.Stat(filepath.Join(dataDir, "config.yaml")); err != nil {
				legacyDir := filepath.Join(home, ".actrl")
				if _, legErr := os.Stat(filepath.Join(legacyDir, "config.yaml")); legErr == nil {
					dataDir = legacyDir
				}
			}
			logPath = filepath.Join(dataDir, "logs", "self-update.log")
		} else if binPath != "" {
			logPath = filepath.Join(filepath.Dir(binPath), "self-update.log")
		}
	}

	var prefixes []string
	allowInsecureHTTP := false
	if len(opts.AllowedURLPrefixes) > 0 {
		for _, p := range opts.AllowedURLPrefixes {
			trimmed := strings.TrimSpace(p)
			if trimmed == "" {
				continue
			}
			prefixes = append(prefixes, trimmed)
			if strings.HasPrefix(strings.ToLower(trimmed), "http://") {
				allowInsecureHTTP = true
			}
		}
	} else if isValidRepo(repo) {
		prefixes = []string{fmt.Sprintf("https://github.com/%s/releases/download/", repo)}
	}

	redirectHosts := make(map[string]struct{})
	hostSource := opts.AllowedRedirectHosts
	if len(hostSource) == 0 {
		hostSource = defaultRedirectHosts
	}
	for _, h := range hostSource {
		norm := normalizeHost(h)
		if norm != "" {
			redirectHosts[norm] = struct{}{}
		}
	}

	stallTimeout := opts.ReadStallTimeout
	if stallTimeout <= 0 {
		stallTimeout = ReadStallTimeout
	}
	retryBackoff := opts.RetryBackoff
	if retryBackoff <= 0 {
		retryBackoff = InitialRetryBackoff
	}

	initialNetCfg := opts.NetworkConfig
	if ValidateNetworkConfig(initialNetCfg, allowInsecureHTTP) == nil {
		initialNetCfg = NormalizeNetworkConfig(initialNetCfg)
	}

	return &Updater{
		opts:                  opts,
		repo:                  repo,
		binaryPath:            binPath,
		companionCLIPath:      companionPath,
		legacyCompanionPath:   legacyCompanionPath,
		serviceLabel:          label,
		serviceName:           serviceName,
		restartDelay:          delay,
		logPath:               logPath,
		allowedURLPrefixes:    prefixes,
		allowedRedirectHosts:  redirectHosts,
		allowInsecureTestHTTP: allowInsecureHTTP,
		maxDownloadBytes:      MaxDownloadBytes,
		maxEntryBytes:         MaxEntryBytes,
		smokeTestTimeout:      SmokeTestTimeout,
		readStallTimeout:      stallTimeout,
		retryBackoff:          retryBackoff,
		netCfg:                initialNetCfg,
	}
}

// SetNetworkConfig validates and updates the updater's network acceleration configuration.
func (u *Updater) SetNetworkConfig(cfg NetworkConfig) error {
	if err := ValidateNetworkConfig(cfg, u.allowInsecureTestHTTP); err != nil {
		return err
	}
	norm := NormalizeNetworkConfig(cfg)
	u.netMu.Lock()
	u.netCfg = norm
	u.netMu.Unlock()
	return nil
}

// NetworkConfig returns a normalized copy of the updater's current network configuration.
func (u *Updater) NetworkConfig() NetworkConfig {
	u.netMu.RLock()
	cfg := u.netCfg
	u.netMu.RUnlock()
	return NormalizeNetworkConfig(cfg)
}

// Eligible checks whether this process can safely perform a managed self-update.
func (u *Updater) Eligible() (bool, string) {
	if u.opts.Role != RoleHub && u.opts.Role != RoleAgent {
		return false, fmt.Sprintf("unsupported updater role %q", u.opts.Role)
	}
	if u.binaryPath == "" {
		return false, "could not resolve executable binary path"
	}
	if runtime.GOOS == "windows" && !u.opts.SkipServiceCheck {
		return false, "self-update on Windows is managed by Hydra Desktop"
	}
	if isGoRunTempBinary(u.binaryPath) {
		return false, fmt.Sprintf("running from temporary go-build binary (%s); install a persistent service with %s", u.binaryPath, u.installScriptHint())
	}
	if err := validateServiceIdentifiers(u.serviceLabel, u.serviceName); err != nil {
		return false, err.Error()
	}
	if u.opts.HealthURL != "" {
		if err := validateHealthURL(u.opts.HealthURL); err != nil {
			return false, err.Error()
		}
	}
	if !u.opts.SkipServiceCheck {
		if ok, reason := u.checkServiceInstalled(); !ok {
			return false, reason
		}
	}
	info, err := os.Stat(u.binaryPath)
	if err != nil {
		return false, fmt.Sprintf("target binary %s not accessible: %v", u.binaryPath, err)
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Sprintf("target binary %s is not a regular file", u.binaryPath)
	}
	binDir := filepath.Dir(u.binaryPath)
	if err := checkDirWritable(binDir); err != nil {
		return false, fmt.Sprintf("binary directory %s is not writable: %v", binDir, err)
	}
	if u.opts.Role == RoleAgent && u.companionCLIPath != "" {
		compDir := filepath.Dir(u.companionCLIPath)
		if compDir != binDir {
			if err := checkDirWritable(compDir); err != nil {
				return false, fmt.Sprintf("companion CLI directory %s is not writable: %v", compDir, err)
			}
		}
	}
	return true, ""
}

// Apply downloads, verifies, smoke-tests, atomically swaps, and schedules a detached
// OS-service restart with health-check rollback.
func (u *Updater) Apply(ctx context.Context, params ApplyParams) (*Result, error) {
	if until := u.restartPendingUntil.Load(); until > 0 && time.Now().UnixNano() < until {
		return nil, ErrInProgress
	}
	if !u.inFlight.CompareAndSwap(false, true) {
		return nil, ErrInProgress
	}
	defer u.inFlight.Store(false)

	if ok, reason := u.Eligible(); !ok {
		return nil, fmt.Errorf("%w: %s", ErrNotSupported, reason)
	}

	assetURL := strings.TrimSpace(params.AssetURL)
	if err := u.validateAssetURL(assetURL); err != nil {
		return nil, fmt.Errorf("invalid asset_url: %w", err)
	}
	expectedHash, err := parseSHA256Hex(params.SHA256)
	if err != nil {
		return nil, fmt.Errorf("invalid sha256: %w", err)
	}

	binDir := filepath.Dir(u.binaryPath)
	tmpTarPath, err := u.downloadAndVerify(ctx, assetURL, expectedHash, binDir)
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmpTarPath)

	stagedMain, stagedCompName, stagedComp, compTargetPath, err := u.extractAllowlisted(tmpTarPath)
	if err != nil {
		return nil, err
	}
	keepMain := false
	keepComp := false
	defer func() {
		if !keepMain && stagedMain != "" {
			_ = os.Remove(stagedMain)
		}
		if !keepComp && stagedComp != "" {
			_ = os.Remove(stagedComp)
		}
	}()

	if err := u.runSmokeTest(ctx, stagedMain, "serve", "-h"); err != nil {
		return nil, fmt.Errorf("smoke test failed for %s: %w", filepath.Base(u.binaryPath), err)
	}
	if stagedComp != "" {
		if err := u.runSmokeTest(ctx, stagedComp, "--help"); err != nil {
			return nil, fmt.Errorf("smoke test failed for %s: %w", stagedCompName, err)
		}
	}

	backupPath := u.binaryPath + ".bak"
	if err := copyFileAtomic(u.binaryPath, backupPath, 0o755); err != nil {
		return nil, fmt.Errorf("backup current binary: %w", err)
	}

	var companionBackupPath string
	companionSwapped := false
	if stagedComp != "" {
		if info, statErr := os.Stat(compTargetPath); statErr == nil && info.Mode().IsRegular() {
			companionBackupPath = compTargetPath + ".bak"
			if err := copyFileAtomic(compTargetPath, companionBackupPath, 0o755); err != nil {
				return nil, fmt.Errorf("backup companion %s binary: %w", stagedCompName, err)
			}
		}
		if err := os.Rename(stagedComp, compTargetPath); err != nil {
			return nil, fmt.Errorf("swap companion %s binary: %w", stagedCompName, err)
		}
		keepComp = true
		companionSwapped = true
	}

	if err := os.Rename(stagedMain, u.binaryPath); err != nil {
		if companionSwapped {
			if companionBackupPath != "" {
				_ = copyFileAtomic(companionBackupPath, compTargetPath, 0o755)
			} else {
				_ = os.Remove(compTargetPath)
			}
		}
		return nil, fmt.Errorf("swap target binary: %w", err)
	}
	keepMain = true

	effLabel := u.serviceLabel
	effService := u.serviceName
	if !u.opts.SkipServiceCheck {
		effLabel, effService, _, _ = u.resolveInstalledService()
	}

	plan := RestartPlan{
		Role:                     u.opts.Role,
		BinaryPath:               u.binaryPath,
		BackupPath:               backupPath,
		CompanionPath:            "",
		CompanionBackupPath:      companionBackupPath,
		ServiceLabel:             effLabel,
		ServiceName:              effService,
		SystemdSystem:            u.opts.SystemdSystem,
		PreserveDetachedChildren: u.opts.Role == RoleAgent,
		HealthURL:                strings.TrimSpace(u.opts.HealthURL),
		Delay:                    u.restartDelay,
		LogPath:                  u.logPath,
	}
	if companionSwapped {
		plan.CompanionPath = compTargetPath
	}

	restartFn := u.opts.RestartFn
	if restartFn == nil {
		restartFn = scheduleDetachedRestart
	}
	if err := restartFn(ctx, plan); err != nil {
		// Best-effort immediate rollback so on-disk binaries match the running process.
		_ = copyFileAtomic(backupPath, u.binaryPath, 0o755)
		if companionSwapped {
			if companionBackupPath != "" {
				_ = copyFileAtomic(companionBackupPath, compTargetPath, 0o755)
			} else {
				_ = os.Remove(compTargetPath)
			}
		}
		return nil, fmt.Errorf("schedule detached restart: %w", err)
	}

	if u.opts.RestartFn == nil {
		until := time.Now().Add(u.restartDelay + 30*time.Second).UnixNano()
		u.restartPendingUntil.Store(until)
		u.updateRestartPendingUntil.Store(until)
	}

	return &Result{
		Status:          "restarting",
		PreviousVersion: version.Current().Version,
		TargetVersion:   strings.TrimSpace(params.Version),
		BackupPath:      backupPath,
	}, nil
}

func (u *Updater) now() time.Time {
	if u.nowFn != nil {
		return u.nowFn()
	}
	return time.Now()
}

func (u *Updater) checkSandbox() (bool, string) {
	if u.opts.SandboxCheckFn != nil {
		return u.opts.SandboxCheckFn()
	}
	if u.opts.SkipServiceCheck {
		return false, ""
	}
	return IsServiceControlBlockedBySandbox()
}

func (u *Updater) allowlistedTarEntries() (allowed map[string]string, required string) {
	switch u.opts.Role {
	case RoleHub:
		return map[string]string{
			"hub": u.binaryPath,
		}, "hub"
	case RoleAgent:
		entries := map[string]string{
			"agent-server": u.binaryPath,
		}
		if u.companionCLIPath != "" {
			entries["hydra"] = u.companionCLIPath
		}
		if u.legacyCompanionPath != "" {
			entries["actrl"] = u.legacyCompanionPath
		}
		return entries, "agent-server"
	default:
		return nil, ""
	}
}

func validateTarEntryName(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("empty tar entry name")
	}
	if strings.ContainsRune(raw, '\x00') || strings.Contains(raw, "\\") {
		return "", fmt.Errorf("invalid characters in tar entry %q", raw)
	}
	if strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("absolute path in tar entry %q not allowed", raw)
	}
	if hasPathTraversalSegment(raw) {
		return "", fmt.Errorf("path traversal in tar entry %q not allowed", raw)
	}
	cleaned := path.Clean(raw)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "/") || strings.Contains(cleaned, "/") {
		return "", fmt.Errorf("nested or invalid tar entry %q not allowed", raw)
	}
	return cleaned, nil
}

func (u *Updater) extractAllowlisted(archivePath string) (stagedMain, stagedCompName, stagedComp, compTargetPath string, err error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return "", "", "", "", fmt.Errorf("open verified archive: %w", err)
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return "", "", "", "", fmt.Errorf("open gzip stream: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	allowed, required := u.allowlistedTarEntries()
	seen := make(map[string]bool)
	pid := os.Getpid()

	cleanup := func() {
		if stagedMain != "" {
			_ = os.Remove(stagedMain)
			stagedMain = ""
		}
		if stagedComp != "" {
			_ = os.Remove(stagedComp)
			stagedComp = ""
			stagedCompName = ""
			compTargetPath = ""
		}
	}

	for {
		hdr, nextErr := tr.Next()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			cleanup()
			return "", "", "", "", fmt.Errorf("read tar header: %w", nextErr)
		}

		if hdr.Typeflag != tar.TypeReg {
			cleanup()
			return "", "", "", "", fmt.Errorf("unsupported tar entry type %q for %q (only regular files allowed)", string(hdr.Typeflag), hdr.Name)
		}

		cleanName, nameErr := validateTarEntryName(hdr.Name)
		if nameErr != nil {
			cleanup()
			return "", "", "", "", nameErr
		}

		targetPath, ok := allowed[cleanName]
		if !ok || targetPath == "" {
			cleanup()
			return "", "", "", "", fmt.Errorf("unexpected tar entry %q not in allowlist", hdr.Name)
		}
		if seen[cleanName] {
			cleanup()
			return "", "", "", "", fmt.Errorf("duplicate tar entry %q", cleanName)
		}
		if cleanName != required && stagedComp != "" {
			cleanup()
			return "", "", "", "", fmt.Errorf("archive contains multiple companion binaries (%q and %q)", stagedCompName, cleanName)
		}
		seen[cleanName] = true

		if hdr.Size < 0 || hdr.Size > u.maxEntryBytes {
			cleanup()
			return "", "", "", "", fmt.Errorf("tar entry %q size %d exceeds limit %d", cleanName, hdr.Size, u.maxEntryBytes)
		}

		stagedPath := fmt.Sprintf("%s.new.%d", targetPath, pid)
		if err := extractSingleEntry(tr, stagedPath, u.maxEntryBytes); err != nil {
			cleanup()
			return "", "", "", "", fmt.Errorf("extract %q: %w", cleanName, err)
		}

		if cleanName == required {
			stagedMain = stagedPath
		} else if cleanName == "hydra" || cleanName == "actrl" {
			stagedCompName = cleanName
			stagedComp = stagedPath
			compTargetPath = targetPath
		}
	}

	if err := gz.Close(); err != nil {
		cleanup()
		return "", "", "", "", fmt.Errorf("verify gzip footer: %w", err)
	}

	if stagedMain == "" {
		cleanup()
		return "", "", "", "", fmt.Errorf("archive missing required binary %q", required)
	}

	return stagedMain, stagedCompName, stagedComp, compTargetPath, nil
}
