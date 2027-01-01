package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/qr"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

func runSetupWorker(ctx context.Context, opts setupOptions, deps setupDeps, reader *bufio.Reader) error {
	cleanConfigDir, err := sanitizeFilePathArg("config dir", opts.configDir)
	if err != nil {
		return err
	}

	tsBin, err := tailscale.FindBinary(opts.tailscaleBin)
	if err != nil {
		if opts.rootless {
			return fmt.Errorf("locate tailscale CLI: %w\nHint (no sudo required): download the official static Tailscale tarball from %s and unpack `tailscale` + `tailscaled` into ~/.local/bin/", err, tailscaleStaticTarballHint)
		}
		return fmt.Errorf("locate tailscale CLI: %w", err)
	}

	var socketPath, statePath string
	if opts.rootless {
		socketPath = strings.TrimSpace(opts.tailscaleSocket)
		if socketPath == "" {
			socketPath = tailscale.DefaultRootlessSocketPath()
		}
		statePath = strings.TrimSpace(opts.tailscaleState)
		if statePath == "" {
			statePath = tailscale.DefaultRootlessStatePath()
		}
		if err := tailscale.EnsurePrivateDir(filepath.Dir(socketPath)); err != nil {
			return fmt.Errorf("prepare rootless tailscale socket directory: %w", err)
		}
		if filepath.Clean(filepath.Dir(statePath)) != filepath.Clean(filepath.Dir(socketPath)) {
			if err := tailscale.EnsurePrivateDir(filepath.Dir(statePath)); err != nil {
				return fmt.Errorf("prepare rootless tailscale state directory: %w", err)
			}
		}
		if _, err := tailscale.BuildRootlessDaemonArgs(socketPath, statePath); err != nil {
			return fmt.Errorf("validate rootless tailscale paths: %w", err)
		}
	}

	tsClient := &tailscale.Client{
		Bin:        tsBin,
		SocketPath: socketPath,
	}

	var st *tailscale.StatusInfo
	if opts.rootless {
		st, err = ensureRootlessDaemonRunning(ctx, tsClient, opts.tailscaledBin, socketPath, statePath, deps)
		if err != nil {
			return err
		}
	} else {
		statusCtx, cancel := context.WithTimeout(ctx, tailscaleCmdTimeout)
		st, err = tsClient.Status(statusCtx)
		cancel()
		if err != nil {
			return fmt.Errorf("check tailscale status: %w", err)
		}
	}

	// Interactive OAuth login when not logged in (never pass --auth-key on argv).
	if !st.LoggedIn {
		_, _ = fmt.Fprintln(deps.stdout, "Tailscale is not logged in. Launching interactive login (open the printed OAuth URL in a browser)...")
		if err := tsClient.LoginInteractive(ctx, deps.stdout, deps.stderr); err != nil {
			return fmt.Errorf("interactive tailscale login failed: %w", err)
		}
		statusCtx, cancel := context.WithTimeout(ctx, tailscaleCmdTimeout)
		st, err = tsClient.Status(statusCtx)
		cancel()
		if err != nil {
			return fmt.Errorf("re-check tailscale status after login: %w", err)
		}
		if !st.LoggedIn {
			return fmt.Errorf("Tailscale is still not logged in after interactive login (state=%q)", st.BackendState)
		}
	}

	// SEC-PR4-2: Read-only peer display; NEVER auto-select a peer as hub_url.
	printReadOnlyPeers(deps.stdout, st)

	usingStdinForToken := strings.TrimSpace(opts.tokenFile) == "-"

	hubURLRaw := strings.TrimSpace(opts.hubURL)
	if hubURLRaw == "" {
		if usingStdinForToken {
			return fmt.Errorf("--hub is required when reading pairing token from stdin (--token-file -)")
		}
		ans, promptErr := promptLine(reader, deps.stderr, "Enter Hub HTTPS URL (e.g. https://hydra-hub.tailnet.ts.net): ")
		if promptErr != nil {
			return fmt.Errorf("read Hub URL: %w", promptErr)
		}
		hubURLRaw = strings.TrimSpace(ans)
	}
	hubOrigin, err := qr.NormalizeHubOrigin(hubURLRaw)
	if err != nil {
		return fmt.Errorf("invalid Hub URL: %w", err)
	}
	if opts.rootless && !strings.HasPrefix(hubOrigin, "https://") {
		return fmt.Errorf("rootless Tailscale UDS worker requires an https:// Hub URL (got %q)", hubOrigin)
	}

	ownerFP := strings.TrimSpace(opts.ownerPubKey)
	if ownerFP == "" {
		if usingStdinForToken {
			return fmt.Errorf("--owner-pubkey is required when reading pairing token from stdin (--token-file -)")
		}
		ans, promptErr := promptLine(reader, deps.stderr, "Enter Hub Owner Public Key Fingerprint (e.g. ed25519:...): ")
		if promptErr != nil {
			return fmt.Errorf("read Owner Public Key Fingerprint: %w", promptErr)
		}
		ownerFP = strings.TrimSpace(ans)
	}
	if err := tailscale.ValidateArg("owner public key fingerprint", ownerFP); err != nil {
		return err
	}

	// SEC-PR4-2: Mandatory human verification of Hub URL + Owner Public Key Fingerprint.
	_, _ = fmt.Fprintln(deps.stdout, "")
	_, _ = fmt.Fprintln(deps.stdout, "Verify Hub identity before enrolling:")
	_, _ = fmt.Fprintf(deps.stdout, "  Hub URL:                  %s\n", hubOrigin)
	_, _ = fmt.Fprintf(deps.stdout, "  Owner Public Key FP:      %s\n", ownerFP)
	if err := confirmOwnerFingerprint(opts.confirmOwnerPubKey, ownerFP, usingStdinForToken, deps, reader); err != nil {
		return err
	}

	// Validate allowed_roots (always reject '/'; in --rootless also reject shared top-level dirs like /home).
	rawRoots, err := resolveWorkerAllowedRoots(opts.allowedRootsRaw, usingStdinForToken, deps, reader)
	if err != nil {
		return err
	}
	validatedRoots, err := validateAllowedRoots(rawRoots, opts.rootless)
	if err != nil {
		return err
	}

	machineName := strings.TrimSpace(opts.machineName)
	if machineName == "" {
		machineName, _ = os.Hostname()
	}
	if machineName == "" {
		machineName = "hydra-worker"
	}
	if err := tailscale.ValidateArg("machine name", machineName); err != nil {
		return err
	}

	// Collect pairing token without ever putting it in argv.
	pairingToken, err := resolveSetupEnrollToken(opts.tokenFile, deps)
	if err != nil {
		return err
	}

	agentBin, err := findSiblingOrPathBinary(opts.agentBin, "agent-server")
	if err != nil {
		return err
	}
	enrollArgs := []string{
		"enroll",
		"--hub", hubOrigin,
		"--owner-pubkey", ownerFP,
		"--name", machineName,
		"--allowed-roots", strings.Join(validatedRoots, ","),
		"--config-dir", cleanConfigDir,
		"--token-file", "-",
	}
	if opts.rootless {
		enrollArgs = append(enrollArgs,
			"--hub-transport", "tailscale_uds",
			"--tailscale-socket", filepath.Clean(socketPath),
			"--tailscale-bin", tsBin,
		)
	}

	enrollCmd := exec.CommandContext(ctx, agentBin, enrollArgs...)
	enrollCmd.Env = tailscale.SanitizedSubprocessEnv(os.Environ())
	enrollCmd.Stdin = strings.NewReader(pairingToken + "\n")
	enrollCmd.Stdout = deps.stdout
	enrollCmd.Stderr = deps.stderr
	if err := enrollCmd.Run(); err != nil {
		return fmt.Errorf("agent-server enroll failed: %w", err)
	}

	_, _ = fmt.Fprintln(deps.stdout, "")
	_, _ = fmt.Fprintln(deps.stdout, "Hydra Worker enrollment complete.")

	// AC-4.4: Persistence & linger detection (never silently skip when linger/systemd unavailable).
	username := deps.currentUser()
	if deps.goos == "linux" || opts.rootless {
		pers := deps.detectPersistence(ctx, username)
		printPersistenceGuidance(deps.stdout, deps.stderr, pers, username, opts.rootless, opts.tailscaledBin, socketPath, statePath, agentBin, cleanConfigDir)
	}

	// Print least-privilege tag:hydra-worker ACL JSON template for rootless shared workers.
	if opts.rootless {
		parsedHub, _ := url.Parse(hubOrigin)
		hubHost := parsedHub.Hostname()
		hubPort := tailscale.DefaultHTTPSPort
		if p := parsedHub.Port(); p != "" {
			if parsedPort, convErr := strconv.Atoi(p); convErr == nil {
				hubPort = parsedPort
			}
		}
		aclJSON, aclErr := tailscale.GenerateSharedWorkerACL(hubHost, hubPort, opts.workerTag)
		if aclErr == nil {
			_, _ = fmt.Fprintln(deps.stdout, "")
			_, _ = fmt.Fprintln(deps.stdout, "Recommended Tailscale ACL (restrict this shared worker to Hub HTTPS only):")
			_, _ = io.WriteString(deps.stdout, aclJSON)
		}
	}
	return nil
}

func ensureRootlessDaemonRunning(
	ctx context.Context,
	tsClient *tailscale.Client,
	explicitDaemonBin string,
	socketPath string,
	statePath string,
	deps setupDeps,
) (*tailscale.StatusInfo, error) {
	if _, err := os.Lstat(socketPath); err == nil {
		if valErr := tailscale.ValidatePrivateSocketPath(socketPath, true); valErr != nil {
			return nil, valErr
		}
		probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		st, stErr := tsClient.Status(probeCtx)
		cancel()
		if stErr == nil {
			return st, nil
		}
	}

	daemonBin, err := tailscale.FindDaemonBinary(explicitDaemonBin)
	if err != nil {
		return nil, fmt.Errorf("locate tailscaled binary: %w\nHint (no sudo required): download the official static Tailscale tarball from %s and unpack `tailscale` + `tailscaled` into ~/.local/bin/", err, tailscaleStaticTarballHint)
	}
	daemonArgs, err := tailscale.BuildRootlessDaemonArgs(socketPath, statePath)
	if err != nil {
		return nil, err
	}

	logPath := filepath.Join(filepath.Dir(filepath.Clean(socketPath)), "tailscaled.log")
	if info, lerr := os.Lstat(logPath); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("refusing to write tailscaled log to symlink %q", logPath)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("tailscaled log path %q must be a regular file", logPath)
		}
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open rootless tailscaled log %q: %w", logPath, err)
	}
	_ = logFile.Chmod(0o600)

	cmd := exec.Command(daemonBin, daemonArgs...)
	cmd.Env = tailscale.SanitizedSubprocessEnv(os.Environ())
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	detachDaemonProcess(cmd)
	if startErr := cmd.Start(); startErr != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("start rootless tailscaled: %w", startErr)
	}
	_ = logFile.Close()
	_, _ = fmt.Fprintf(deps.stdout, "Started zero-port rootless tailscaled (pid=%d, socket=%s).\n", cmd.Process.Pid, filepath.Clean(socketPath))

	exited := make(chan error, 1)
	go func() {
		exited <- cmd.Wait()
	}()
	cleanupHungDaemon := func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			select {
			case <-exited:
			case <-time.After(2 * time.Second):
			}
		}
	}

	deadline := time.Now().Add(deps.daemonWaitTimeout)
	var lastErr error
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			cleanupHungDaemon()
			return nil, ctx.Err()
		case exitErr := <-exited:
			return nil, fmt.Errorf("rootless tailscaled exited unexpectedly before socket became ready (check %s): %v", logPath, exitErr)
		default:
		}
		if valErr := tailscale.ValidatePrivateSocketPath(socketPath, true); valErr == nil {
			probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			st, stErr := tsClient.Status(probeCtx)
			cancel()
			if stErr == nil {
				return st, nil
			}
			lastErr = stErr
		} else {
			lastErr = valErr
		}
		select {
		case <-ctx.Done():
			cleanupHungDaemon()
			return nil, ctx.Err()
		case exitErr := <-exited:
			return nil, fmt.Errorf("rootless tailscaled exited unexpectedly before socket became ready (check %s): %v", logPath, exitErr)
		case <-time.After(deps.daemonPollStep):
		}
	}
	cleanupHungDaemon()
	return nil, fmt.Errorf("timed out waiting for rootless tailscaled socket %q to become ready (check %s): %v", socketPath, logPath, lastErr)
}

func printReadOnlyPeers(out io.Writer, st *tailscale.StatusInfo) {
	_, _ = fmt.Fprintln(out, "")
	_, _ = fmt.Fprintln(out, "Tailnet nodes (read-only reference — Hydra will NOT auto-select a Hub):")
	if st == nil || len(st.Peers) == 0 {
		_, _ = fmt.Fprintln(out, "  (no peer nodes reported)")
		return
	}
	for _, p := range st.Peers {
		state := "offline"
		if p.Online {
			state = "online"
		}
		tagStr := ""
		if len(p.Tags) > 0 {
			tagStr = " tags=" + strings.Join(p.Tags, ",")
		}
		_, _ = fmt.Fprintf(out, "  - %-20s %-36s [%s, %s]%s\n", p.HostName, p.DNSName, p.OS, state, tagStr)
	}
}

func confirmOwnerFingerprint(confirmFlag, ownerFP string, usingStdinForToken bool, deps setupDeps, reader *bufio.Reader) error {
	if trimmed := strings.TrimSpace(confirmFlag); trimmed != "" {
		if !strings.EqualFold(trimmed, strings.TrimSpace(ownerFP)) {
			return fmt.Errorf("SECURITY ERROR: --confirm-owner-pubkey (%q) does not match --owner-pubkey (%q); aborting enrollment", trimmed, ownerFP)
		}
		return nil
	}
	if usingStdinForToken {
		return fmt.Errorf("non-interactive enrollment with --token-file - requires --confirm-owner-pubkey matching --owner-pubkey to confirm Hub identity")
	}
	ans, err := promptLine(reader, deps.stderr, "Type 'yes' (or re-enter the Owner Public Key Fingerprint) to confirm: ")
	if err != nil {
		return fmt.Errorf("owner fingerprint confirmation failed: %w", err)
	}
	trimmedAns := strings.TrimSpace(ans)
	if strings.EqualFold(trimmedAns, "yes") || strings.EqualFold(trimmedAns, strings.TrimSpace(ownerFP)) {
		return nil
	}
	return fmt.Errorf("owner public key fingerprint confirmation did not match (%q); aborting enrollment", trimmedAns)
}

func resolveWorkerAllowedRoots(rawFlag string, usingStdinForToken bool, deps setupDeps, reader *bufio.Reader) ([]string, error) {
	raw := strings.TrimSpace(rawFlag)
	if raw == "" {
		cwd, _ := os.Getwd()
		if !usingStdinForToken && deps.stdinFile != nil && deps.isTTY(deps.stdinFile) {
			ans, err := promptLine(reader, deps.stderr, fmt.Sprintf("Allowed workspace roots (comma-separated) [%s]: ", cwd))
			if err != nil {
				return nil, fmt.Errorf("read allowed roots: %w", err)
			}
			if strings.TrimSpace(ans) != "" {
				raw = strings.TrimSpace(ans)
			} else {
				raw = cwd
			}
		} else {
			raw = cwd
		}
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("at least one allowed workspace root is required")
	}
	return out, nil
}

// validateAllowedRoots rejects '/' always and also rejects shared broad parent directories
// (such as /home, /Users, /tmp, /var, /etc, /usr, /opt) in --rootless shared-host mode.
func validateAllowedRoots(roots []string, rootless bool) ([]string, error) {
	if len(roots) == 0 {
		return nil, fmt.Errorf("at least one allowed workspace root is required")
	}
	sharedBroadDirs := map[string]bool{
		"/home":            true,
		"/users":           true,
		"/tmp":             true,
		"/private/tmp":     true,
		"/var":             true,
		"/private/var":     true,
		"/var/tmp":         true,
		"/private/var/tmp": true,
		"/etc":             true,
		"/private/etc":     true,
		"/usr":             true,
		"/opt":             true,
		"/srv":             true,
		"/root":            true,
		"/mnt":             true,
		"/media":           true,
	}

	cleaned := make([]string, 0, len(roots))
	seen := make(map[string]bool, len(roots))
	for _, r := range roots {
		if hasControlCharsSetup(r) {
			return nil, fmt.Errorf("allowed root must not contain control characters")
		}
		trimmed := strings.TrimSpace(r)
		if trimmed == "" {
			continue
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			return nil, fmt.Errorf("resolve allowed root %q: %w", trimmed, err)
		}
		abs = filepath.Clean(abs)
		if err := checkForbiddenRootPath(abs, rootless, sharedBroadDirs); err != nil {
			return nil, err
		}
		info, err := os.Stat(abs)
		if err != nil {
			return nil, fmt.Errorf("allowed root %q is not accessible: %w", abs, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("allowed root %q must be a directory", abs)
		}
		resolved, evalErr := filepath.EvalSymlinks(abs)
		if evalErr != nil {
			return nil, fmt.Errorf("resolve symlinks for allowed root %q: %w", abs, evalErr)
		}
		if err := checkForbiddenRootPath(filepath.Clean(resolved), rootless, sharedBroadDirs); err != nil {
			return nil, fmt.Errorf("allowed root %q resolves to forbidden path %q: %w", abs, resolved, err)
		}
		if !seen[abs] {
			seen[abs] = true
			cleaned = append(cleaned, abs)
		}
	}
	if len(cleaned) == 0 {
		return nil, fmt.Errorf("at least one allowed workspace root is required")
	}
	return cleaned, nil
}

func checkForbiddenRootPath(cleanPath string, rootless bool, sharedBroadDirs map[string]bool) error {
	if cleanPath == "/" || cleanPath == filepath.VolumeName(cleanPath)+string(filepath.Separator) {
		return fmt.Errorf("refusing unrestricted filesystem root %q in allowed_roots; specify an explicit project directory", cleanPath)
	}
	if rootless {
		lower := strings.ToLower(cleanPath)
		if sharedBroadDirs[lower] {
			return fmt.Errorf("refusing overly broad directory %q in --rootless shared-host mode; specify a dedicated user project directory", cleanPath)
		}
	}
	return nil
}

func resolveSetupEnrollToken(tokenFile string, deps setupDeps) (string, error) {
	tf := strings.TrimSpace(tokenFile)
	if tf != "" {
		return readSetupTokenFileOrStdin(tf, deps.stdin)
	}
	if envTok := strings.TrimSpace(deps.getenv("HYDRA_ENROLL_TOKEN")); envTok != "" {
		return validateSetupToken(envTok)
	}
	if deps.stdinFile != nil && deps.isTTY(deps.stdinFile) {
		tok, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "One-time pairing token (hidden): ")
		if err != nil {
			return "", fmt.Errorf("read pairing token: %w", err)
		}
		return validateSetupToken(tok)
	}
	return "", fmt.Errorf("pairing token is required (provide --token-file <path|->, HYDRA_ENROLL_TOKEN, or run interactively in a TTY)")
}

func readSetupTokenFileOrStdin(path string, stdin io.Reader) (string, error) {
	if path == "-" {
		raw, err := io.ReadAll(io.LimitReader(stdin, maxSecretPromptBytes+1))
		if err != nil {
			return "", fmt.Errorf("read pairing token from stdin: %w", err)
		}
		if len(raw) > maxSecretPromptBytes {
			return "", fmt.Errorf("pairing token from stdin exceeds %d byte limit", maxSecretPromptBytes)
		}
		return validateSetupToken(string(raw))
	}
	if hasControlCharsSetup(path) {
		return "", fmt.Errorf("invalid --token-file path")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("lstat token file %q: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("refusing to read symlink token file %q", path)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("token file %q must be a regular file", path)
	}
	if info.Size() > maxSecretPromptBytes {
		return "", fmt.Errorf("token file %q exceeds %d byte limit", path, maxSecretPromptBytes)
	}
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("open token file %q: %w", path, err)
	}
	defer f.Close()
	fInfo, err := f.Stat()
	if err != nil {
		return "", fmt.Errorf("stat open token file %q: %w", path, err)
	}
	if !fInfo.Mode().IsRegular() || !os.SameFile(info, fInfo) {
		return "", fmt.Errorf("token file %q changed or is not a regular file", path)
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxSecretPromptBytes+1))
	if err != nil {
		return "", fmt.Errorf("read token file %q: %w", path, err)
	}
	if len(raw) > maxSecretPromptBytes {
		return "", fmt.Errorf("token file %q exceeds %d byte limit", path, maxSecretPromptBytes)
	}
	return validateSetupToken(string(raw))
}

func validateSetupToken(raw string) (string, error) {
	tok := strings.TrimSpace(raw)
	if tok == "" {
		return "", fmt.Errorf("pairing token must not be empty")
	}
	if hasControlCharsSetup(tok) {
		return "", fmt.Errorf("pairing token must not contain control characters")
	}
	return tok, nil
}
