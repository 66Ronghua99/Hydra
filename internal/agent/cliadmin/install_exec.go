package cliadmin

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	goruntime "runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

var (
	ansiEscapeRE         = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]`)
	proxyCredsFallbackRE = regexp.MustCompile(`(?i)(https?|socks5h?)://[^:@\s/]+:[^@\s/]+@`)
)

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
