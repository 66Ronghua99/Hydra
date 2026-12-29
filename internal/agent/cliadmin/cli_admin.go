package cliadmin

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

const maxCompanionPrefsBytes = 64 * 1024

// companionCLIOrder preserves Desktop Companion's canonical 7-CLI display order.
// Any future CLI added to clidesc is appended automatically.
var companionCLIOrder = []string{
	"agy",
	"codex",
	"omp",
	"kimi-code",
	"opencode",
	"qwen-code",
	"claude",
}

// CLIAdminSpecInfo is the Desktop-compatible read-only CLI metadata projection
// emitted by `cli-admin specs --json`.
type CLIAdminSpecInfo struct {
	ID                       string   `json:"id"`
	DisplayName              string   `json:"display_name"`
	BinaryNames              []string `json:"binary_names"`
	ExtraWinHomeSubdirs      []string `json:"extra_win_home_subdirs"`
	WindowsInstallCommand    string   `json:"windows_install_command"`
	RequiresGitBashOnWindows bool     `json:"requires_git_bash_on_windows"`
	UpstreamRegistry         string   `json:"upstream_registry"`
	UpstreamPackage          string   `json:"upstream_package"`
	MinNodeMajor             uint32   `json:"min_node_major"`
	DocsURL                  string   `json:"docs_url"`
}

// CLIAdminSpecsResponse is the JSON response for `cli-admin specs --json`.
type CLIAdminSpecsResponse struct {
	OS       string             `json:"os"`
	CLISpecs []CLIAdminSpecInfo `json:"cli_specs"`
}

// CLIAdminPrereqStatus mirrors Desktop Companion's CodingCliPrereqStatus.
type CLIAdminPrereqStatus struct {
	Available bool    `json:"available"`
	Path      *string `json:"path"`
	Version   *string `json:"version"`
}

// CLIAdminUpdateItem mirrors Desktop Companion's CodingCliUpdateItem.
type CLIAdminUpdateItem struct {
	CLI                   string  `json:"cli"`
	DisplayName           string  `json:"display_name"`
	Installed             bool    `json:"installed"`
	BinaryPath            *string `json:"binary_path"`
	Version               *string `json:"version"`
	LatestVersion         *string `json:"latest_version"`
	UpdateAvailable       bool    `json:"update_available"`
	BumpKind              string  `json:"bump_kind"`
	CheckStatus           string  `json:"check_status"`
	CheckedAt             *int64  `json:"checked_at"`
	CheckError            *string `json:"check_error"`
	InstallStrategy       string  `json:"install_strategy"`
	InstallOrigin         *string `json:"install_origin,omitempty"`
	ShadowedWarning       *string `json:"shadowed_warning,omitempty"`
	PackageManager        *string `json:"package_manager"`
	InstallCommandPreview *string `json:"install_command_preview"`
	GuidedCommand         *string `json:"guided_command"`
	PrereqMissing         *string `json:"prereq_missing"`
	PrereqHint            *string `json:"prereq_hint"`
	PrereqDocsURL         *string `json:"prereq_docs_url"`
	DocsURL               *string `json:"docs_url"`
}

// CLIAdminUpdatesSnapshot mirrors Desktop Companion's CodingCliUpdatesSnapshot.
type CLIAdminUpdatesSnapshot struct {
	Platform                 string                          `json:"platform"`
	CheckedAt                int64                           `json:"checked_at"`
	UpdateAvailableCount     int                             `json:"update_available_count"`
	SafeUpdateAvailableCount int                             `json:"safe_update_available_count"`
	ProxyActive              bool                            `json:"proxy_active"`
	ProxySummary             *string                         `json:"proxy_summary"`
	Prereqs                  map[string]CLIAdminPrereqStatus `json:"prereqs"`
	CLIs                     []CLIAdminUpdateItem            `json:"clis"`
}

// CLIAdminInstallProgressEvent mirrors Desktop Companion's CodingCliInstallProgressEvent.
type CLIAdminInstallProgressEvent struct {
	CLI      string  `json:"cli"`
	Action   string  `json:"action"`
	Status   string  `json:"status"` // "running" | "succeeded" | "failed" | "canceled"
	LogTail  string  `json:"log_tail"`
	Error    *string `json:"error"`
	ExitCode *int    `json:"exit_code"`
}

// CLIAdminInstallResult mirrors Desktop Companion's CodingCliInstallResult.
type CLIAdminInstallResult struct {
	OK       bool                     `json:"ok"`
	CLI      string                   `json:"cli"`
	Action   string                   `json:"action"`
	Status   string                   `json:"status"` // "succeeded" | "failed" | "canceled"
	ExitCode *int                     `json:"exit_code"`
	Error    *string                  `json:"error"`
	LogTail  *string                  `json:"log_tail"`
	Snapshot *CLIAdminUpdatesSnapshot `json:"snapshot"`
}

// CLIAdminStreamLine is the NDJSON envelope streamed by `cli-admin install|update --json`.
type CLIAdminStreamLine struct {
	Type   string                        `json:"type"` // "progress" | "result"
	Event  *CLIAdminInstallProgressEvent `json:"event,omitempty"`
	Result *CLIAdminInstallResult        `json:"result,omitempty"`
}

// CLIAdminRunOptions optionally overrides host probing/HTTP hooks for tests.
type CLIAdminRunOptions struct {
	ManagerOptions func(base CLIInstallManagerOptions) CLIInstallManagerOptions
}

// RunCLIAdmin executes headless coding CLI administration subcommands shared by
// both `agent-server cli-admin` (all platforms, incl. Windows 2-sidecar bundle)
// and `hydra cli-admin`.
func RunCLIAdmin(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	return RunCLIAdminWithOptions(ctx, args, stdout, stderr, CLIAdminRunOptions{})
}

// RunCLIAdminWithOptions executes `cli-admin` with optional test overrides.
func RunCLIAdminWithOptions(ctx context.Context, args []string, stdout, stderr io.Writer, runOpts CLIAdminRunOptions) error {
	if stdout == nil {
		stdout = io.Discard
	}
	if stderr == nil {
		stderr = io.Discard
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if len(args) == 0 {
		printCLIAdminUsage(stderr)
		return errors.New("cli-admin subcommand required (specs, status, check-updates, install, update)")
	}
	sub := strings.TrimSpace(args[0])
	rest := args[1:]

	switch sub {
	case "-h", "--help", "help":
		printCLIAdminUsage(stderr)
		return nil
	case "specs":
		return runCLIAdminSpecs(rest, stdout, stderr)
	case "status":
		return runCLIAdminStatus(ctx, rest, stdout, stderr, runOpts)
	case "check-updates":
		return runCLIAdminCheckUpdates(ctx, rest, stdout, stderr, runOpts)
	case "install", "update":
		return runCLIAdminInstallOrUpdate(ctx, sub, rest, stdout, stderr, runOpts)
	default:
		printCLIAdminUsage(stderr)
		return fmt.Errorf("unknown cli-admin subcommand %q", sub)
	}
}

func printCLIAdminUsage(w io.Writer) {
	fmt.Fprintln(w, `Usage: cli-admin <specs|status|check-updates|install|update> [flags]

Subcommands:
  specs [--json]
  status [--refresh] [--dir <hydra-dir>] [--json]
  check-updates [--force] [--dir <hydra-dir>] [--json]
  install <cli> [--use-proxy[=true|false]] [--dir <hydra-dir>] [--json]
  update <cli> [--use-proxy[=true|false]] [--dir <hydra-dir>] [--json]`)
}

// BuildCLIAdminSpecsResponse derives the Companion-ordered specs payload from clidesc.
func BuildCLIAdminSpecsResponse(goos string) CLIAdminSpecsResponse {
	ordered := orderedCompanionSpecs()
	items := make([]CLIAdminSpecInfo, 0, len(ordered))
	for _, spec := range ordered {
		binNames := append([]string(nil), spec.UnixBinaryNames...)
		if binNames == nil {
			binNames = []string{}
		}
		extraWin := append([]string(nil), spec.ExtraWinHomeSubdirs...)
		if extraWin == nil {
			extraWin = []string{}
		}
		winCmd := spec.InstallRecipe.GuidedWinCommand
		if spec.InstallRecipe.Tool == "npm" && spec.InstallRecipe.GuidedPkgCommand != "" {
			winCmd = spec.InstallRecipe.GuidedPkgCommand
		}
		items = append(items, CLIAdminSpecInfo{
			ID:                       spec.ID,
			DisplayName:              spec.DisplayName,
			BinaryNames:              binNames,
			ExtraWinHomeSubdirs:      extraWin,
			WindowsInstallCommand:    winCmd,
			RequiresGitBashOnWindows: spec.RequiresGitBashOnWindows,
			UpstreamRegistry:         spec.UpstreamRegistry,
			UpstreamPackage:          spec.UpstreamPackage,
			MinNodeMajor:             uint32(spec.InstallRecipe.MinNodeMajor),
			DocsURL:                  spec.DocsURL,
		})
	}
	return CLIAdminSpecsResponse{
		OS:       normalizeCompanionPlatform(goos),
		CLISpecs: items,
	}
}

func orderedCompanionSpecs() []clidesc.CLISpec {
	seen := make(map[string]bool, len(companionCLIOrder))
	out := make([]clidesc.CLISpec, 0, len(companionCLIOrder))
	for _, id := range companionCLIOrder {
		if spec, ok := clidesc.LookupSpec(id); ok {
			out = append(out, spec)
			seen[spec.ID] = true
		}
	}
	for _, spec := range clidesc.SupportedSpecs() {
		if !seen[spec.ID] {
			out = append(out, spec)
		}
	}
	return out
}

func normalizeCompanionPlatform(goos string) string {
	switch strings.TrimSpace(goos) {
	case "", "darwin":
		if strings.TrimSpace(goos) == "" {
			return normalizeCompanionPlatform(goruntime.GOOS)
		}
		return "macos"
	default:
		return strings.TrimSpace(goos)
	}
}

func runCLIAdminSpecs(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("cli-admin specs", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}
	resp := BuildCLIAdminSpecsResponse(goruntime.GOOS)
	if *asJSON {
		return writeJSONLine(stdout, resp)
	}
	for _, s := range resp.CLISpecs {
		fmt.Fprintf(stdout, "%-10s %-12s bins=%s\n", s.ID, s.DisplayName, strings.Join(s.BinaryNames, ","))
	}
	return nil
}

func runCLIAdminStatus(ctx context.Context, args []string, stdout, stderr io.Writer, runOpts CLIAdminRunOptions) error {
	fs := flag.NewFlagSet("cli-admin status", flag.ContinueOnError)
	fs.SetOutput(stderr)
	refresh := fs.Bool("refresh", false, "Bypass probe cache")
	dir := fs.String("dir", config.DefaultConfigDir(), "Hydra data directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}
	mgr, netCfg := buildHeadlessCLIAdminManager(*dir, nil, runOpts)
	defer mgr.Shutdown()

	resp, rpcErr := mgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{
		Refresh:      *refresh,
		CheckUpdates: false,
	})
	if rpcErr != nil {
		return errors.New(rpcErr.Message)
	}
	snap := buildDesktopUpdatesSnapshot(resp, netCfg, mgr.now())
	if *asJSON {
		return writeJSONLine(stdout, snap)
	}
	printSnapshotHuman(stdout, snap)
	return nil
}

func runCLIAdminCheckUpdates(ctx context.Context, args []string, stdout, stderr io.Writer, runOpts CLIAdminRunOptions) error {
	fs := flag.NewFlagSet("cli-admin check-updates", flag.ContinueOnError)
	fs.SetOutput(stderr)
	force := fs.Bool("force", false, "Force upstream registry refresh ignoring 24h/15m cache TTL")
	dir := fs.String("dir", config.DefaultConfigDir(), "Hydra data directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}
	mgr, netCfg := buildHeadlessCLIAdminManager(*dir, nil, runOpts)
	defer mgr.Shutdown()

	mgr.refreshCLIUpdates(ctx, *force)
	resp, rpcErr := mgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{
		Refresh:      true,
		CheckUpdates: false,
	})
	if rpcErr != nil {
		return errors.New(rpcErr.Message)
	}
	snap := buildDesktopUpdatesSnapshot(resp, netCfg, mgr.now())
	if *asJSON {
		return writeJSONLine(stdout, snap)
	}
	printSnapshotHuman(stdout, snap)
	return nil
}

func runCLIAdminInstallOrUpdate(
	ctx context.Context,
	action string,
	args []string,
	stdout, stderr io.Writer,
	runOpts CLIAdminRunOptions,
) error {
	// Support both `cli-admin install <cli> --json` and `cli-admin install --json <cli>`.
	cliID, flagArgs := splitPositionalAndFlagArgs(args)
	fs := flag.NewFlagSet("cli-admin "+action, flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", config.DefaultConfigDir(), "Hydra data directory")
	useProxyFlag := fs.Bool("use-proxy", false, "Use configured Hydra proxy")
	asJSON := fs.Bool("json", false, "Emit NDJSON progress and result lines")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if cliID == "" && fs.NArg() > 0 {
		cliID = strings.TrimSpace(fs.Arg(0))
	}
	if cliID == "" {
		return fmt.Errorf("missing <cli> argument for cli-admin %s", action)
	}

	useProxySet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "use-proxy" {
			useProxySet = true
		}
	})

	var outMu sync.Mutex
	doneCh := make(chan protocol.CLIInstallJobSnapshot, 1)
	var doneOnce sync.Once

	emitFn := func(_ context.Context, eventAction string, payload any) error {
		if eventAction != protocol.EventMachineCLIInstallUpdated {
			return nil
		}
		snap, ok := payload.(protocol.CLIInstallJobSnapshot)
		if !ok {
			return nil
		}
		ev := CLIAdminInstallProgressEvent{
			CLI:      snap.CLI,
			Action:   snap.Action,
			Status:   normalizeCompanionInstallStatus(snap.Status),
			LogTail:  snap.LogTail,
			Error:    nonEmptyStrPtr(snap.Error),
			ExitCode: snap.ExitCode,
		}
		outMu.Lock()
		if *asJSON {
			_ = writeJSONLine(stdout, CLIAdminStreamLine{
				Type:  "progress",
				Event: &ev,
			})
		} else if ev.Status != "running" {
			fmt.Fprintf(stdout, "%s %s: %s\n", ev.CLI, ev.Action, ev.Status)
		}
		outMu.Unlock()

		if ev.Status == "succeeded" || ev.Status == "failed" || ev.Status == "canceled" {
			doneOnce.Do(func() {
				doneCh <- snap
			})
		}
		return nil
	}

	mgr, netCfg := buildHeadlessCLIAdminManager(*dir, emitFn, runOpts)
	defer mgr.Shutdown()

	hasValidProxy := netCfg.Mode == updater.NetworkModeProxy &&
		strings.TrimSpace(netCfg.ProxyURL) != "" &&
		updater.ValidateNetworkConfig(netCfg, false) == nil

	effectiveUseProxy := hasValidProxy
	if useProxySet {
		effectiveUseProxy = *useProxyFlag && hasValidProxy
	}

	startResp, rpcErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{
		CLI:             cliID,
		Action:          action,
		UseMachineProxy: &effectiveUseProxy,
	})
	if rpcErr != nil {
		return errors.New(rpcErr.Message)
	}

	// Forward ctx cancellation (SIGTERM / SIGINT) to the running install job.
	stopWatch := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_, _ = mgr.CancelInstall(protocol.CancelMachineCLIInstallPayload{
				JobID: startResp.Job.JobID,
			})
		case <-stopWatch:
		}
	}()

	finalJob := <-doneCh
	close(stopWatch)

	finalStatus := normalizeCompanionInstallStatus(finalJob.Status)
	var postSnap *CLIAdminUpdatesSnapshot
	if finalStatus == "succeeded" {
		if resp, statusErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{
			Refresh:      true,
			CheckUpdates: false,
		}); statusErr == nil {
			s := buildDesktopUpdatesSnapshot(resp, netCfg, mgr.now())
			postSnap = &s
		}
	}

	result := CLIAdminInstallResult{
		OK:       finalStatus == "succeeded",
		CLI:      finalJob.CLI,
		Action:   finalJob.Action,
		Status:   finalStatus,
		ExitCode: finalJob.ExitCode,
		Error:    nonEmptyStrPtr(finalJob.Error),
		LogTail:  nonEmptyStrPtr(finalJob.LogTail),
		Snapshot: postSnap,
	}

	outMu.Lock()
	defer outMu.Unlock()
	if *asJSON {
		return writeJSONLine(stdout, CLIAdminStreamLine{
			Type:   "result",
			Result: &result,
		})
	}
	if !result.OK {
		if result.Error != nil {
			return errors.New(*result.Error)
		}
		return fmt.Errorf("%s %s %s", result.CLI, result.Action, result.Status)
	}
	return nil
}

// splitPositionalAndFlagArgs extracts a leading positional CLI argument when
// passed before flags (e.g. `install codex --json`) so Go's stdlib flag parser
// parses trailing flags cleanly.
func splitPositionalAndFlagArgs(args []string) (string, []string) {
	if len(args) == 0 {
		return "", nil
	}
	if !strings.HasPrefix(args[0], "-") {
		return strings.TrimSpace(args[0]), args[1:]
	}
	return "", args
}

func normalizeCompanionInstallStatus(status string) string {
	if strings.EqualFold(strings.TrimSpace(status), "cancelled") {
		return "canceled"
	}
	return strings.TrimSpace(status)
}

func buildHeadlessCLIAdminManager(
	hydraDir string,
	emitEvent func(ctx context.Context, action string, payload any) error,
	runOpts CLIAdminRunOptions,
) (*CLIInstallManager, updater.NetworkConfig) {
	cleanDir := strings.TrimSpace(hydraDir)
	if cleanDir == "" {
		cleanDir = config.DefaultConfigDir()
	}
	cleanDir = filepath.Clean(cleanDir)
	netCfg, hubURL, cfgMgr := resolveCompanionNetworkAndHub(cleanDir)

	opts := CLIInstallManagerOptions{
		HubURL:                       hubURL,
		ConfigManager:                cfgMgr,
		CacheDir:                     cleanDir,
		NetworkProvider:              func() updater.NetworkConfig { return netCfg },
		EmitEvent:                    emitEvent,
		DisableBackgroundUpdateCheck: true,
	}
	if runOpts.ManagerOptions != nil {
		opts = runOpts.ManagerOptions(opts)
	}
	return NewCLIInstallManager(opts), netCfg
}

type companionPrefsSubset struct {
	PinnedHubURL   string `json:"pinned_hub_url"`
	UpdateProxyURL string `json:"update_proxy_url"`
}

// resolveCompanionNetworkAndHub reads Desktop Companion preferences
// (~/.hydra/companion.json) first, then falls back to ~/.hydra/config.yaml
// network.proxy_url and hub_url (and builds a read-only MachineConfigManager
// snapshot when config.yaml exists), with fail-closed symlink/reparse checks.
func resolveCompanionNetworkAndHub(hydraDir string) (updater.NetworkConfig, string, *sysconfig.MachineConfigManager) {
	netCfg := updater.NetworkConfig{Mode: updater.NetworkModeDirect}
	hubURL := ""

	if dirInfo, err := os.Lstat(hydraDir); err == nil {
		if fssec.IsReparseOrSymlink(dirInfo) || !dirInfo.IsDir() {
			return netCfg, hubURL, nil
		}
	}

	if prefs, ok := readCompanionPrefsSafe(filepath.Join(hydraDir, "companion.json")); ok {
		if u := strings.TrimSpace(prefs.PinnedHubURL); u != "" {
			hubURL = u
		}
		if p := strings.TrimSpace(prefs.UpdateProxyURL); p != "" {
			cand := updater.NetworkConfig{Mode: updater.NetworkModeProxy, ProxyURL: p}
			if updater.ValidateNetworkConfig(cand, false) == nil {
				netCfg = cand
			}
		}
	}

	var cfgMgr *sysconfig.MachineConfigManager
	cfgPath := filepath.Join(hydraDir, "config.yaml")
	if info, err := os.Lstat(cfgPath); err == nil && !fssec.IsReparseOrSymlink(info) && info.Mode().IsRegular() {
		if cfg, err := config.Load(cfgPath); err == nil && cfg != nil {
			cfgMgr = sysconfig.NewMachineConfigManager(sysconfig.MachineConfigManagerOptions{
				ConfigPath: cfgPath,
				Initial:    cfg,
			})
			if hubURL == "" {
				hubURL = strings.TrimSpace(cfg.HubURL)
			}
			if netCfg.Mode != updater.NetworkModeProxy {
				cand := updater.NormalizeNetworkConfig(cfg.Network)
				if cand.Mode == updater.NetworkModeProxy &&
					strings.TrimSpace(cand.ProxyURL) != "" &&
					updater.ValidateNetworkConfig(cand, false) == nil {
					netCfg = cand
				}
			}
		}
	}

	return netCfg, hubURL, cfgMgr
}

func readCompanionPrefsSafe(path string) (companionPrefsSubset, bool) {
	info, err := os.Lstat(path)
	if err != nil || fssec.IsReparseOrSymlink(info) || !info.Mode().IsRegular() {
		return companionPrefsSubset{}, false
	}
	f, err := os.Open(path)
	if err != nil {
		return companionPrefsSubset{}, false
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxCompanionPrefsBytes+1))
	if err != nil || len(raw) > maxCompanionPrefsBytes {
		return companionPrefsSubset{}, false
	}
	var parsed companionPrefsSubset
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return companionPrefsSubset{}, false
	}
	return parsed, true
}

func buildDesktopUpdatesSnapshot(
	resp *protocol.GetMachineCLIStatusResponse,
	netCfg updater.NetworkConfig,
	now time.Time,
) CLIAdminUpdatesSnapshot {
	prereqs := make(map[string]CLIAdminPrereqStatus, len(resp.Prereqs))
	for name, p := range resp.Prereqs {
		prereqs[name] = CLIAdminPrereqStatus{
			Available: p.Available,
			Path:      nonEmptyStrPtr(p.Path),
			Version:   nonEmptyStrPtr(p.Version),
		}
	}

	byID := make(map[string]protocol.MachineCLIItemStatus, len(resp.CLIs))
	for _, item := range resp.CLIs {
		byID[item.CLI] = item
	}

	ordered := orderedCompanionSpecs()
	items := make([]CLIAdminUpdateItem, 0, len(ordered))
	for _, spec := range ordered {
		src, ok := byID[spec.ID]
		if !ok {
			continue
		}
		checkStatus := src.UpdateCheckStatus
		if checkStatus == "" {
			checkStatus = "unchecked"
		}
		bumpKind := src.UpdateBumpKind
		if bumpKind == "" {
			switch checkStatus {
			case "unsupported", "ok":
				bumpKind = "none"
			default:
				bumpKind = "unknown"
			}
		}
		var checkedAtPtr *int64
		if src.UpdateCheckedAt > 0 {
			ts := src.UpdateCheckedAt
			checkedAtPtr = &ts
		}
		preview := installCommandPreviewForItem(spec, src)
		items = append(items, CLIAdminUpdateItem{
			CLI:                   spec.ID,
			DisplayName:           spec.DisplayName,
			Installed:             src.Installed,
			BinaryPath:            nonEmptyStrPtr(src.ResolvedPath),
			Version:               nonEmptyStrPtr(src.Version),
			LatestVersion:         nonEmptyStrPtr(src.LatestVersion),
			UpdateAvailable:       src.UpdateAvailable,
			BumpKind:              bumpKind,
			CheckStatus:           checkStatus,
			CheckedAt:             checkedAtPtr,
			CheckError:            nonEmptyStrPtr(src.UpdateCheckError),
			InstallStrategy:       src.InstallStrategy,
			InstallOrigin:         nonEmptyStrPtr(src.InstallOrigin),
			ShadowedWarning:       nonEmptyStrPtr(src.ShadowedWarning),
			PackageManager:        nonEmptyStrPtr(src.PackageManager),
			InstallCommandPreview: nonEmptyStrPtr(preview),
			GuidedCommand:         nonEmptyStrPtr(src.GuidedCommand),
			PrereqMissing:         nonEmptyStrPtr(src.InstallPrereqMissing),
			PrereqHint:            nonEmptyStrPtr(src.InstallPrereqHint),
			PrereqDocsURL:         nonEmptyStrPtr(src.InstallPrereqDocsURL),
			DocsURL:               nonEmptyStrPtr(src.DocsURL),
		})
	}

	checkedAt := resp.UpdatesCheckedAt
	if checkedAt <= 0 {
		checkedAt = resp.CheckedAt
	}
	if checkedAt <= 0 {
		checkedAt = now.Unix()
	}

	proxyActive := netCfg.Mode == updater.NetworkModeProxy && strings.TrimSpace(netCfg.ProxyURL) != ""
	var proxySummary *string
	if proxyActive {
		redacted, _ := updater.RedactProxyURL(netCfg.ProxyURL)
		proxySummary = nonEmptyStrPtr(redacted)
	}

	return CLIAdminUpdatesSnapshot{
		Platform:                 normalizeCompanionPlatform(resp.OS),
		CheckedAt:                checkedAt,
		UpdateAvailableCount:     resp.UpdateAvailableCount,
		SafeUpdateAvailableCount: resp.SafeUpdateAvailableCount,
		ProxyActive:              proxyActive,
		ProxySummary:             proxySummary,
		Prereqs:                  prereqs,
		CLIs:                     items,
	}
}

func installCommandPreviewForItem(spec clidesc.CLISpec, src protocol.MachineCLIItemStatus) string {
	switch src.InstallStrategy {
	case "auto_native":
		if len(spec.InstallRecipe.SelfUpdateArgs) > 0 {
			return spec.DefaultBinary + " " + strings.Join(spec.InstallRecipe.SelfUpdateArgs, " ")
		}
		return ""
	case "guided_copy":
		return ""
	default:
		r := spec.InstallRecipe
		if r.Tool == "" {
			return ""
		}
		if r.GuidedPkgCommand != "" {
			return r.GuidedPkgCommand
		}
		if len(r.Args) == 0 {
			return ""
		}
		return r.Tool + " " + strings.Join(r.Args, " ")
	}
}

func nonEmptyStrPtr(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func writeJSONLine(w io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(w, "%s\n", b)
	return err
}

func printSnapshotHuman(w io.Writer, snap CLIAdminUpdatesSnapshot) {
	fmt.Fprintf(w, "Platform: %s (updates available: %d, safe: %d)\n",
		snap.Platform, snap.UpdateAvailableCount, snap.SafeUpdateAvailableCount)
	for _, c := range snap.CLIs {
		ver := "-"
		if c.Version != nil {
			ver = *c.Version
		}
		latest := "-"
		if c.LatestVersion != nil {
			latest = *c.LatestVersion
		}
		fmt.Fprintf(w, "  %-10s installed=%-5v version=%-14s latest=%-14s status=%s\n",
			c.CLI, c.Installed, ver, latest, c.CheckStatus)
	}
}
