package cliadmin

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

var (
	ansiEscapeRE         = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]`)
	proxyCredsFallbackRE = regexp.MustCompile(`(?i)(https?|socks5h?)://[^:@\s/]+:[^@\s/]+@`)
)

// StartInstall validates inputs, resolves either a native self-updater
// (`auto_native`) or the vetted package manager (`auto_package`), acquires the
// single-concurrency install lock, and launches an asynchronous, shell-free
// installation job returning immediately with the initial job snapshot.
func (m *CLIInstallManager) StartInstall(req protocol.InstallMachineCLIPayload) (*protocol.InstallMachineCLIResponse, *protocol.RPCError) {
	cli := strings.TrimSpace(req.CLI)
	if !clidesc.IsSupportedCLI(cli) {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("unsupported cli %q", req.CLI),
		}
	}
	spec, _ := clidesc.LookupSpec(cli)
	action := strings.TrimSpace(req.Action)
	if action != "install" && action != "update" {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("invalid action %q (must be install or update)", req.Action),
		}
	}

	_, policies := m.currentEnabledAndPolicies()
	configuredPath := ""
	if policies != nil {
		configuredPath = strings.TrimSpace(policies[cli].BinaryPath)
	}
	beforePath, beforeVersion, _ := m.probeSingleCLI(m.baseCtx, cli)

	prereqs := make(map[string]protocol.MachinePrereqStatus, 3)
	for _, toolName := range []string{"npm", "node", "uv"} {
		if p, ok := m.discoverPrereqFn(toolName, config.DiscoverPrereqOptions{
			GOOS:     m.goos,
			HomeDir:  m.homeDir,
			FSPolicy: m.fsPolicy(),
		}); ok && strings.TrimSpace(p) != "" {
			prereqs[toolName] = protocol.MachinePrereqStatus{Available: true, Path: p}
		}
	}
	origin := detectInstallOrigin(spec, beforePath, configuredPath, prereqs, m.baseEnv(), m.homeDir, m.goos)

	var (
		execTool   string
		toolBin    string
		execArgs   []string
		extraPaths []string
	)
	if beforePath != "" && len(spec.InstallRecipe.SelfUpdateArgs) > 0 &&
		(origin == InstallOriginNativeSelfUpdate || origin == InstallOriginPinnedCustom) {
		execTool = "native"
		toolBin = beforePath
		execArgs = append([]string(nil), spec.InstallRecipe.SelfUpdateArgs...)
		extraPaths = append(extraPaths, filepath.Dir(beforePath))
	} else {
		if beforePath != "" {
			switch origin {
			case InstallOriginHomebrew:
				return nil, &protocol.RPCError{
					Code:    protocol.ErrNotSupported,
					Message: fmt.Sprintf("active %s (%s) is managed by Homebrew; run 'brew upgrade %s' instead", cli, beforePath, spec.DefaultBinary),
				}
			case InstallOriginPinnedCustom:
				return nil, &protocol.RPCError{
					Code:    protocol.ErrNotSupported,
					Message: fmt.Sprintf("active %s is pinned to a custom binary (%s); update it directly", cli, beforePath),
				}
			case InstallOriginNativeInstaller:
				if spec.InstallRecipe.Tool != "" {
					return nil, &protocol.RPCError{
						Code:    protocol.ErrNotSupported,
						Message: fmt.Sprintf("active %s (%s) was installed via native installer; use the guided installer command instead of %s", cli, beforePath, spec.InstallRecipe.Tool),
					}
				}
			}
		}
		recipe, rpcErr := lookupInstallRecipe(cli)
		if rpcErr != nil {
			return nil, rpcErr
		}
		if shadowWarn := m.detectPathShadowing(spec, beforePath, configuredPath, recipe.tool, prereqs); shadowWarn != "" {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrNotSupported,
				Message: shadowWarn,
			}
		}
		toolSt := prereqs[recipe.tool]
		if !toolSt.Available || strings.TrimSpace(toolSt.Path) == "" {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrNotSupported,
				Message: fmt.Sprintf("required package manager %q was not found in trusted directories", recipe.tool),
			}
		}
		if recipe.minNodeMajor > 0 {
			nodeSt := prereqs["node"]
			if !nodeSt.Available || strings.TrimSpace(nodeSt.Path) == "" {
				return nil, &protocol.RPCError{
					Code:    protocol.ErrNotSupported,
					Message: fmt.Sprintf("%s requires Node.js >= %d, which was not found in trusted directories", cli, recipe.minNodeMajor),
				}
			}
			nodeVer := m.probeBinaryVersion(m.baseCtx, nodeSt.Path)
			major, okVer := parseNodeMajorVersion(nodeVer)
			if !okVer || major < recipe.minNodeMajor {
				return nil, &protocol.RPCError{
					Code:    protocol.ErrNotSupported,
					Message: fmt.Sprintf("%s requires Node.js >= %d (detected %q)", cli, recipe.minNodeMajor, nodeVer),
				}
			}
		}
		execTool = recipe.tool
		toolBin = toolSt.Path
		execArgs = recipe.args
		extraPaths = append(extraPaths, filepath.Dir(toolBin))
		if prereqs["node"].Path != "" {
			extraPaths = append(extraPaths, filepath.Dir(prereqs["node"].Path))
		}
	}

	expectedLatest := ""
	if cache := m.readCLIUpdateCacheSafe(); cache != nil {
		if entry, exists := cache.Entries[cli]; exists && entry.Status == "ok" {
			expectedLatest = strings.TrimSpace(entry.LatestVersion)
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
		cancel:                cancel,
		rawProxyURL:           rawProxyURL,
		beforeInstalled:       beforePath != "",
		beforeVersion:         beforeVersion,
		beforePath:            beforePath,
		expectedLatestVersion: expectedLatest,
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

	env := m.buildInstallProcessEnv(execTool, netCfg, useProxy, extraPaths...)
	go m.runInstallJob(jobCtx, job, toolBin, execArgs, env)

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
	m.activeJob.setCancelReason("cancelled by owner")
	m.activeJob.cancelled.Store(true)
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

func (m *CLIInstallManager) buildInstallProcessEnv(tool string, netCfg updater.NetworkConfig, useProxy bool, extraPaths ...string) []string {
	base := m.baseEnv()
	stripKeys := []string{
		"HTTP_PROXY", "http_proxy",
		"HTTPS_PROXY", "https_proxy",
		"ALL_PROXY", "all_proxy",
		"NO_PROXY", "no_proxy",
	}
	if tool == "npm" && isInPackageScriptLifecycle(base, m.goos) {
		stripKeys = append(stripKeys, "npm_config_prefix", "NPM_CONFIG_PREFIX", "npm_lifecycle_event", "npm_lifecycle_script", "npm_package_json")
	}
	stripped := procutil.StripEnvKeys(base, stripKeys...)
	stripped = prependPathsToEnv(stripped, m.goos, extraPaths...)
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

func (m *CLIInstallManager) finishInstallFailure(jobCtx context.Context, job *activeCLIInstallJob, err error, exitCode *int, fallbackMsg string) {
	switch {
	case job.cancelled.Load() || errors.Is(jobCtx.Err(), context.Canceled) || errors.Is(err, context.Canceled):
		reason := job.getCancelReason()
		if reason == "" {
			reason = "cancelled"
		}
		m.finishInstallJob(job, "cancelled", exitCode, reason)
	case errors.Is(jobCtx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded):
		m.finishInstallJob(job, "failed", nil, fmt.Sprintf("installation timed out after %s", m.installTimeout))
	default:
		m.finishInstallJob(job, "failed", exitCode, redactInstallText(fallbackMsg, job.rawProxyURL))
	}
}

func (m *CLIInstallManager) runInstallJob(jobCtx context.Context, job *activeCLIInstallJob, toolBin string, args, env []string) {
	defer m.wg.Done()
	defer job.cancel()
	if job.cancelled.Load() || jobCtx.Err() != nil {
		m.finishInstallFailure(jobCtx, job, jobCtx.Err(), nil, "cancelled before start")
		return
	}
	cmd, err := prepareDirectToolCommand(jobCtx, toolBin, args)
	if err != nil {
		m.finishInstallFailure(jobCtx, job, err, nil, err.Error())
		return
	}
	cmd.Stdin, cmd.Env = nil, env
	procutil.ConfigureProcessGroup(cmd)
	pr, pw, pipeErr := os.Pipe()
	if pipeErr != nil {
		m.finishInstallFailure(jobCtx, job, pipeErr, nil, fmt.Sprintf("create output pipe: %v", pipeErr))
		return
	}
	cmd.Stdout, cmd.Stderr = pw, pw
	pg, startErr := procutil.StartProcessGroup(cmd)
	_ = pw.Close()
	if startErr != nil {
		_ = pr.Close()
		m.finishInstallFailure(jobCtx, job, startErr, nil, fmt.Sprintf("start %s: %v", filepath.Base(toolBin), startErr))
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
	// Guarantee whole-process-group termination before waiting on stdout pipe EOF:
	// exec.CommandContext's built-in cancel kills only the direct child PID, which
	// can let cmd.Wait() return before watchDone selects <-jobCtx.Done(), leaving
	// grandchildren holding the pipe open until they exit naturally.
	if job.cancelled.Load() || jobCtx.Err() != nil {
		_ = pg.Kill()
	}
	<-readerDone

	var exitCodePtr *int
	if waitErr != nil {
		var ee *exec.ExitError
		if errors.As(waitErr, &ee) {
			code := ee.ExitCode()
			exitCodePtr = &code
		}
	}
	if waitErr != nil || job.cancelled.Load() || jobCtx.Err() != nil {
		fallback := ""
		if waitErr != nil {
			fallback = waitErr.Error()
		}
		m.finishInstallFailure(jobCtx, job, waitErr, exitCodePtr, fallback)
		return
	}
	zero := 0
	m.finishInstallJob(job, "succeeded", &zero, "")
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
	out := sysconfig.RedactSecretFromText(text, rawProxyURL)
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
		if job.snapshot.Action == "update" && job.beforeInstalled && job.beforeVersion != "" && job.expectedLatestVersion != "" {
			befSem, okBef := ExtractSemver(job.beforeVersion)
			expSem, okExp := ExtractSemver(job.expectedLatestVersion)
			if okBef && okExp && CompareSemver(expSem, befSem) > 0 {
				aftSem, okAft := ExtractSemver(version)
				if !okAft || CompareSemver(aftSem, befSem) <= 0 {
					status = "failed"
					afterPath := resolvedPath
					if afterPath == "" {
						afterPath = job.beforePath
					}
					afterVer := version
					if afterVer == "" {
						afterVer = "(empty)"
					}
					errMsg = fmt.Sprintf(
						"Update command exited 0, but active %s at %s is still %s (expected %s). Check PATH shadowing or update the active binary directly.",
						job.snapshot.CLI, afterPath, afterVer, job.expectedLatestVersion,
					)
				}
			}
		}
		if status == "succeeded" {
			if m.onCLIUpdated != nil {
				m.onCLIUpdated(job.snapshot.CLI)
			}
			m.reconcileCacheAfterCLIUpdate(job.snapshot.CLI, version)
		}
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
