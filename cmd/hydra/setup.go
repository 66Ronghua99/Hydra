package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/qr"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

const (
	defaultSetupHubAddr        = "127.0.0.1:8080"
	defaultDaemonWaitTimeout   = 15 * time.Second
	defaultDaemonPollInterval  = 150 * time.Millisecond
	tailscaleAdminDNSURL       = "https://login.tailscale.com/admin/dns"
	tailscaleStaticTarballHint = "https://pkgs.tailscale.com/stable/"
)

type persistenceInfo struct {
	Checked           bool
	SystemdUserActive bool
	LingerEnabled     bool
	Detail            string
}

type setupDeps struct {
	stdin             io.Reader
	stdinFile         *os.File
	stdout            io.Writer
	stderr            io.Writer
	getenv            func(string) string
	isTTY             func(*os.File) bool
	readHiddenTTY     func(*os.File, io.Writer, string) (string, error)
	detectLaptop      func(context.Context) (bool, string)
	detectPersistence func(context.Context, string) persistenceInfo
	currentUser       func() string
	goos              string
	daemonWaitTimeout time.Duration
	daemonPollStep    time.Duration
}

func defaultSetupDeps() setupDeps {
	return setupDeps{
		stdin:             os.Stdin,
		stdinFile:         os.Stdin,
		stdout:            os.Stdout,
		stderr:            os.Stderr,
		getenv:            os.Getenv,
		isTTY:             isTerminalFile,
		readHiddenTTY:     readHiddenTTYLine,
		detectLaptop:      detectLaptopHost,
		detectPersistence: detectLinuxPersistence,
		currentUser:       resolveCurrentUsername,
		goos:              runtime.GOOS,
		daemonWaitTimeout: defaultDaemonWaitTimeout,
		daemonPollStep:    defaultDaemonPollInterval,
	}
}

func (d *setupDeps) fillDefaults() {
	def := defaultSetupDeps()
	if d.stdin == nil {
		d.stdin = def.stdin
	}
	if d.stdout == nil {
		d.stdout = def.stdout
	}
	if d.stderr == nil {
		d.stderr = def.stderr
	}
	if d.getenv == nil {
		d.getenv = def.getenv
	}
	if d.isTTY == nil {
		d.isTTY = def.isTTY
	}
	if d.readHiddenTTY == nil {
		d.readHiddenTTY = def.readHiddenTTY
	}
	if d.detectLaptop == nil {
		d.detectLaptop = def.detectLaptop
	}
	if d.detectPersistence == nil {
		d.detectPersistence = def.detectPersistence
	}
	if d.currentUser == nil {
		d.currentUser = def.currentUser
	}
	if d.goos == "" {
		d.goos = def.goos
	}
	if d.daemonWaitTimeout <= 0 {
		d.daemonWaitTimeout = def.daemonWaitTimeout
	}
	if d.daemonPollStep <= 0 {
		d.daemonPollStep = def.daemonPollStep
	}
}

type setupOptions struct {
	role                  string
	rootless              bool
	yes                   bool
	tailscaleBin          string
	tailscaledBin         string
	tailscaleSocket       string
	tailscaleState        string
	hubBin                string
	agentBin              string
	dbPath                string
	addr                  string
	httpsPort             int
	allowedTailscaleUsers string
	hubURL                string
	ownerPubKey           string
	confirmOwnerPubKey    string
	tokenFile             string
	machineName           string
	allowedRootsRaw       string
	configDir             string
	workerTag             string
}

func runSetupCmd(args []string, deps setupDeps) error {
	deps.fillDefaults()

	home, _ := os.UserHomeDir()
	defaultHydraDir := filepath.Join(home, ".hydra")
	if strings.TrimSpace(home) == "" {
		defaultHydraDir = ".hydra"
	}

	fs := flag.NewFlagSet("setup", flag.ContinueOnError)
	fs.SetOutput(deps.stderr)

	var opts setupOptions
	fs.StringVar(&opts.role, "role", "", "Node role: hub (dedicated single-owner machine) or worker")
	fs.BoolVar(&opts.rootless, "rootless", false, "Use zero-port rootless Tailscale UDS mode (for shared no-sudo Linux workers only)")
	fs.BoolVar(&opts.yes, "yes", false, "Accept non-security confirmation prompts (e.g. laptop sleep warning)")
	fs.StringVar(&opts.tailscaleBin, "tailscale-bin", "", "Optional explicit path to tailscale CLI binary")
	fs.StringVar(&opts.tailscaledBin, "tailscaled-bin", "", "Optional explicit path to tailscaled daemon binary (for --rootless)")
	fs.StringVar(&opts.tailscaleSocket, "tailscale-socket", "", "Rootless Tailscale Unix socket path (default: ~/.hydra/ts/tailscaled.sock)")
	fs.StringVar(&opts.tailscaleState, "tailscale-state", "", "Rootless Tailscale state file path (default: ~/.hydra/ts/tailscaled.state)")
	fs.StringVar(&opts.hubBin, "hub-bin", "", "Optional explicit path to hub binary")
	fs.StringVar(&opts.agentBin, "agent-bin", "", "Optional explicit path to agent-server binary")
	fs.StringVar(&opts.dbPath, "db", filepath.Join(defaultHydraDir, "hub.db"), "Hub SQLite database path (--role hub)")
	fs.StringVar(&opts.addr, "addr", defaultSetupHubAddr, "Hub loopback listen address (--role hub)")
	fs.IntVar(&opts.httpsPort, "https-port", tailscale.DefaultHTTPSPort, "Tailscale Serve HTTPS port (--role hub, e.g. 443 or 8443)")
	fs.StringVar(&opts.allowedTailscaleUsers, "allowed-tailscale-users", "", "Optional comma-separated Tailscale-User-Login allowlist (--role hub)")
	fs.StringVar(&opts.hubURL, "hub", "", "Explicit Hub HTTPS URL (--role worker)")
	fs.StringVar(&opts.ownerPubKey, "owner-pubkey", "", "Pinned Owner Public Key Fingerprint (--role worker)")
	fs.StringVar(&opts.confirmOwnerPubKey, "confirm-owner-pubkey", "", "Explicit non-interactive confirmation matching --owner-pubkey (--role worker)")
	fs.StringVar(&opts.tokenFile, "token-file", "", "Path to pairing token file or '-' for stdin (--role worker; never pass tokens via CLI flags)")
	fs.StringVar(&opts.machineName, "name", "", "Machine display name (--role worker; defaults to hostname)")
	fs.StringVar(&opts.allowedRootsRaw, "allowed-roots", "", "Comma-separated allowed workspace roots (--role worker)")
	fs.StringVar(&opts.configDir, "config-dir", defaultHydraDir, "Agent config directory (--role worker)")
	fs.StringVar(&opts.workerTag, "worker-tag", tailscale.DefaultSharedWorkerTag, "Tailscale ACL worker tag for printed least-privilege template")

	if err := fs.Parse(args); err != nil {
		return err
	}

	reader := bufio.NewReader(deps.stdin)
	role := strings.ToLower(strings.TrimSpace(opts.role))
	if role == "" {
		if deps.stdinFile != nil && deps.isTTY(deps.stdinFile) {
			ans, err := promptLine(reader, deps.stderr, "Select Hydra setup role [hub/worker]: ")
			if err != nil {
				return fmt.Errorf("read setup role: %w", err)
			}
			role = strings.ToLower(strings.TrimSpace(ans))
		} else {
			return fmt.Errorf("--role <hub|worker> is required in non-interactive mode")
		}
	}
	opts.role = role

	// AC-4.1: Hard guard — shared no-sudo Linux hosts are strictly forbidden as Central Hub.
	if opts.role == "hub" && opts.rootless {
		return fmt.Errorf("refusing to set up Central Hub with --rootless: shared no-sudo Linux machines must only run as Workers (`hydra setup --role worker --rootless`). Deploy Central Hub on a dedicated single-owner host")
	}

	switch opts.role {
	case "hub":
		return runSetupHub(context.Background(), opts, deps, reader)
	case "worker":
		return runSetupWorker(context.Background(), opts, deps, reader)
	default:
		return fmt.Errorf("invalid --role %q (expected hub or worker)", opts.role)
	}
}

func runSetupHub(ctx context.Context, opts setupOptions, deps setupDeps, reader *bufio.Reader) error {
	if err := tailscale.ValidatePort(opts.httpsPort); err != nil {
		return fmt.Errorf("invalid --https-port: %w", err)
	}
	localTarget, cleanAddr, err := validateLoopbackHubAddr(opts.addr)
	if err != nil {
		return err
	}
	if hasControlCharsSetup(opts.allowedTailscaleUsers) {
		return fmt.Errorf("invalid --allowed-tailscale-users: must not contain control characters")
	}

	tsBin, err := tailscale.FindBinary(opts.tailscaleBin)
	if err != nil {
		return fmt.Errorf("locate tailscale CLI: %w (install Tailscale before running Hub setup)", err)
	}
	tsClient := &tailscale.Client{Bin: tsBin}

	statusCtx, cancelStatus := context.WithTimeout(ctx, tailscaleCmdTimeout)
	st, err := tsClient.Status(statusCtx)
	cancelStatus()
	if err != nil {
		return fmt.Errorf("check tailscale status: %w", err)
	}
	if !st.Running || !st.LoggedIn {
		return fmt.Errorf("Tailscale is not logged in (state=%q); run `tailscale up` and sign in before configuring Hydra Hub", st.BackendState)
	}
	if !st.MagicDNSEnabled || st.Self == nil || strings.TrimSpace(st.Self.DNSName) == "" {
		return fmt.Errorf("Tailscale MagicDNS is not enabled on this Tailnet; enable MagicDNS at %s and retry", tailscaleAdminDNSURL)
	}
	if !st.HTTPSEnabled {
		return fmt.Errorf("Tailscale HTTPS Certificates are not enabled on this Tailnet; enable HTTPS Certificates at %s and retry", tailscaleAdminDNSURL)
	}

	// Laptop / battery warning with explicit confirmation.
	if isLaptop, detail := deps.detectLaptop(ctx); isLaptop {
		_, _ = fmt.Fprintf(deps.stderr, "WARNING: Detected battery/laptop device (%s). Closing the lid or sleeping will disconnect remote Workers and mobile clients.\n", detail)
		if !opts.yes {
			ans, promptErr := promptLine(reader, deps.stderr, "Continue deploying Central Hub on this laptop? [y/N]: ")
			if promptErr != nil {
				return fmt.Errorf("laptop confirmation aborted: %w", promptErr)
			}
			ansLower := strings.ToLower(strings.TrimSpace(ans))
			if ansLower != "y" && ansLower != "yes" {
				return fmt.Errorf("aborted Hub setup on laptop device")
			}
		}
	}

	// Idempotent hub.db initialization (SEC-PR4-1: never overwrite existing DB; never pass secrets in argv).
	cleanDBPath, err := sanitizeFilePathArg("hub db path", opts.dbPath)
	if err != nil {
		return err
	}
	existingDB, err := checkExistingHubDB(cleanDBPath)
	if err != nil {
		return err
	}
	if existingDB {
		_, _ = fmt.Fprintf(deps.stdout, "Existing Hub database found at %s; preserving existing owner keys and credentials (skipping `hub init`).\n", cleanDBPath)
	} else {
		if err := ensurePrivateParentDir(cleanDBPath); err != nil {
			return err
		}
		password, vaultPass, err := resolveHubInitSecrets(deps)
		if err != nil {
			return err
		}
		hubBin, err := findSiblingOrPathBinary(opts.hubBin, "hub")
		if err != nil {
			return err
		}
		initCmd := exec.CommandContext(ctx, hubBin, "init", "--db", cleanDBPath)
		initCmd.Env = mergeEnvOverrides(os.Environ(), map[string]string{
			"HYDRA_PASSWORD":         password,
			"HYDRA_VAULT_PASSPHRASE": vaultPass,
		}, "ACTRLS_PASSWORD", "ACTRLS_VAULT_PASSPHRASE")
		initCmd.Stdout = deps.stdout
		initCmd.Stderr = deps.stderr
		if err := initCmd.Run(); err != nil {
			return fmt.Errorf("hub init failed: %w", err)
		}
	}

	// Configure tailscale serve (strictly AllowFunnel=false).
	serveCtx, cancelServe := context.WithTimeout(ctx, tailscaleCmdTimeout)
	err = tsClient.ServeHTTPS(serveCtx, opts.httpsPort, localTarget)
	cancelServe()
	if err != nil {
		return fmt.Errorf("configure tailscale serve: %w", err)
	}

	// Verify Funnel remains disabled after configuring serve.
	verifyCtx, cancelVerify := context.WithTimeout(ctx, tailscaleCmdTimeout)
	serveSt, serveStErr := tsClient.ServeStatus(verifyCtx)
	cancelVerify()
	if serveStErr == nil && serveSt != nil && serveSt.FunnelEnabled {
		return fmt.Errorf("SECURITY ERROR: Tailscale Funnel is active on this node (public internet exposure); run `tailscale funnel off` and re-run setup")
	}

	rawOrigin := fmt.Sprintf("https://%s", st.Self.DNSName)
	if opts.httpsPort != tailscale.DefaultHTTPSPort {
		rawOrigin = fmt.Sprintf("https://%s:%d", st.Self.DNSName, opts.httpsPort)
	}
	hubOrigin, err := qr.NormalizeHubOrigin(rawOrigin)
	if err != nil {
		return fmt.Errorf("normalize Hub HTTPS origin: %w", err)
	}
	matrix, err := qr.Encode(hubOrigin)
	if err != nil {
		return fmt.Errorf("generate Hub QR code: %w", err)
	}

	_, _ = fmt.Fprintln(deps.stdout, "")
	_, _ = fmt.Fprintln(deps.stdout, "Hydra Hub Tailscale setup complete.")
	_, _ = fmt.Fprintf(deps.stdout, "Hub HTTPS URL (scan on phone over Tailscale): %s\n\n", hubOrigin)
	_, _ = io.WriteString(deps.stdout, qr.RenderTerminal(matrix, 2))
	_, _ = fmt.Fprintln(deps.stdout, "")

	serveCmd := fmt.Sprintf(
		"hub serve --db %s --addr %s --public-url %s --tailscale-serve --secure-cookies=true",
		shellSingleQuote(cleanDBPath),
		shellSingleQuote(cleanAddr),
		shellSingleQuote(hubOrigin),
	)
	if trimmedUsers := strings.TrimSpace(opts.allowedTailscaleUsers); trimmedUsers != "" {
		serveCmd += " --allowed-tailscale-users " + shellSingleQuote(trimmedUsers)
	}
	_, _ = fmt.Fprintln(deps.stdout, "Start Hydra Hub with:")
	_, _ = fmt.Fprintf(deps.stdout, "  %s\n", serveCmd)
	return nil
}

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
	enrollCmd.Env = mergeEnvOverrides(os.Environ(), nil, "HYDRA_ENROLL_TOKEN")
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

	deadline := time.Now().Add(deps.daemonWaitTimeout)
	var lastErr error
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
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
			return nil, ctx.Err()
		case exitErr := <-exited:
			return nil, fmt.Errorf("rootless tailscaled exited unexpectedly before socket became ready (check %s): %v", logPath, exitErr)
		case <-time.After(deps.daemonPollStep):
		}
	}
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

func resolveHubInitSecrets(deps setupDeps) (string, string, error) {
	pw := deps.getenv("HYDRA_PASSWORD")
	vault := deps.getenv("HYDRA_VAULT_PASSPHRASE")

	if pw == "" || vault == "" {
		if deps.stdinFile == nil || !deps.isTTY(deps.stdinFile) {
			return "", "", fmt.Errorf("initializing a new Hub non-interactively requires HYDRA_PASSWORD and HYDRA_VAULT_PASSPHRASE in environment (never pass secrets via CLI flags)")
		}
	}
	if pw == "" {
		p1, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Owner login password (>= 8 chars, hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("read Owner password: %w", err)
		}
		p2, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Confirm Owner login password (hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("confirm Owner password: %w", err)
		}
		if p1 != p2 {
			return "", "", fmt.Errorf("Owner login passwords did not match")
		}
		pw = p1
	}
	if vault == "" {
		v1, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Owner Vault passphrase (>= 8 chars, hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("read Vault passphrase: %w", err)
		}
		v2, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Confirm Owner Vault passphrase (hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("confirm Vault passphrase: %w", err)
		}
		if v1 != v2 {
			return "", "", fmt.Errorf("Vault passphrases did not match")
		}
		vault = v1
	}
	if len(pw) < 8 || len(vault) < 8 {
		return "", "", fmt.Errorf("HYDRA_PASSWORD and HYDRA_VAULT_PASSPHRASE must both be at least 8 characters")
	}
	if hasControlCharsSetup(pw) || hasControlCharsSetup(vault) {
		return "", "", fmt.Errorf("password and vault passphrase must not contain control characters")
	}
	return pw, vault, nil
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

func validateLoopbackHubAddr(addr string) (localTarget, cleanAddr string, err error) {
	trimmed := strings.TrimSpace(addr)
	if trimmed == "" || hasControlCharsSetup(trimmed) {
		return "", "", fmt.Errorf("invalid --addr %q", addr)
	}
	host, portStr, splitErr := net.SplitHostPort(trimmed)
	if splitErr != nil {
		return "", "", fmt.Errorf("invalid --addr %q (expected loopback host:port, e.g. 127.0.0.1:8080): %w", addr, splitErr)
	}
	if _, pErr := tailscale.ValidatePortString(portStr); pErr != nil {
		return "", "", fmt.Errorf("invalid --addr port: %w", pErr)
	}
	lowerHost := strings.ToLower(strings.TrimSuffix(host, "."))
	if lowerHost != "localhost" {
		ip, ipErr := netip.ParseAddr(lowerHost)
		if ipErr != nil || !ip.Unmap().IsLoopback() {
			return "", "", fmt.Errorf("Hub --addr %q must bind to loopback (127.0.0.1, ::1, or localhost) when using Tailscale Serve", addr)
		}
	}
	joined := net.JoinHostPort(host, portStr)
	return "http://" + joined, joined, nil
}

func checkExistingHubDB(dbPath string) (bool, error) {
	info, err := os.Lstat(dbPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("lstat hub db %q: %w", dbPath, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("refusing symlink hub db path %q", dbPath)
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("hub db path %q is not a regular file", dbPath)
	}
	return info.Size() > 0, nil
}

func ensurePrivateParentDir(filePath string) error {
	parent := filepath.Dir(filepath.Clean(filePath))
	if parent == "" || parent == "." {
		return nil
	}
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return fmt.Errorf("create directory %q: %w", parent, err)
	}
	return nil
}

func findSiblingOrPathBinary(explicit, name string) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := tailscale.ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		if strings.ContainsRune(trimmed, filepath.Separator) {
			info, err := os.Stat(trimmed)
			if err != nil || info.IsDir() || info.Mode().Perm()&0o111 == 0 {
				return "", fmt.Errorf("%s binary %q not found or not executable", name, trimmed)
			}
			return trimmed, nil
		}
		resolved, err := exec.LookPath(trimmed)
		if err != nil {
			return "", fmt.Errorf("%s binary %q not found in PATH: %w", name, trimmed, err)
		}
		return resolved, nil
	}
	if exe, err := os.Executable(); err == nil {
		sibling := filepath.Join(filepath.Dir(exe), name)
		if info, statErr := os.Stat(sibling); statErr == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0 {
			return sibling, nil
		}
	}
	if resolved, err := exec.LookPath(name); err == nil {
		return resolved, nil
	}
	return "", fmt.Errorf("%s binary not found next to hydra or in PATH (pass --%s-bin)", name, strings.Split(name, "-")[0])
}

func detectLaptopHost(ctx context.Context) (bool, string) {
	switch runtime.GOOS {
	case "darwin":
		cmdCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		out, err := exec.CommandContext(cmdCtx, "pmset", "-g", "batt").Output()
		if err == nil && strings.Contains(string(out), "InternalBattery") {
			return true, "macOS InternalBattery"
		}
	case "linux":
		matches, _ := filepath.Glob("/sys/class/power_supply/BAT*")
		if len(matches) > 0 {
			return true, "Linux battery " + filepath.Base(matches[0])
		}
	}
	return false, ""
}

func detectLinuxPersistence(ctx context.Context, username string) persistenceInfo {
	info := persistenceInfo{Checked: true}
	if runtime.GOOS != "linux" {
		info.Detail = "non-Linux host"
		return info
	}

	sysCtx, cancelSys := context.WithTimeout(ctx, 2*time.Second)
	sysOut, sysErr := exec.CommandContext(sysCtx, "systemctl", "--user", "is-system-running").CombinedOutput()
	cancelSys()
	sysState := strings.TrimSpace(string(sysOut))
	if sysErr == nil || sysState == "running" || sysState == "degraded" {
		info.SystemdUserActive = true
	}

	if strings.TrimSpace(username) != "" && tailscale.ValidateArg("username", username) == nil {
		logCtx, cancelLog := context.WithTimeout(ctx, 2*time.Second)
		logOut, logErr := exec.CommandContext(logCtx, "loginctl", "show-user", username, "-p", "Linger").CombinedOutput()
		cancelLog()
		trimmedLog := strings.TrimSpace(string(logOut))
		if logErr == nil && strings.EqualFold(trimmedLog, "Linger=yes") {
			info.LingerEnabled = true
		} else if trimmedLog != "" {
			info.Detail = trimmedLog
		}
	}
	return info
}

func printPersistenceGuidance(
	stdout, stderr io.Writer,
	pers persistenceInfo,
	username string,
	rootless bool,
	tailscaledBin string,
	socketPath string,
	statePath string,
	agentBin string,
	configDir string,
) {
	_, _ = fmt.Fprintln(stdout, "")
	if pers.SystemdUserActive && pers.LingerEnabled {
		_, _ = fmt.Fprintln(stdout, "Persistence: systemd --user is active with Linger=yes (services survive SSH logout).")
		_, _ = fmt.Fprintln(stdout, "You can manage agent-server with ./scripts/install-agent-service.sh or `systemctl --user`.")
		return
	}

	if username == "" {
		username = "$USER"
	}
	_, _ = fmt.Fprintf(stderr, "WARNING: Persistent background services are NOT guaranteed after SSH logout (systemd_user=%v, linger=%v).\n", pers.SystemdUserActive, pers.LingerEnabled)
	_, _ = fmt.Fprintln(stderr, "         Exiting your SSH session may terminate tailscaled and agent-server.")
	_, _ = fmt.Fprintln(stdout, "Fallback persistence with detached tmux (no sudo required):")
	if rootless {
		daemon := strings.TrimSpace(tailscaledBin)
		if daemon == "" {
			if found, err := tailscale.FindDaemonBinary(""); err == nil {
				daemon = found
			} else {
				daemon = "tailscaled"
			}
		}
		_, _ = fmt.Fprintf(stdout, "  tmux new-session -d -s hydra-ts %s --tun=userspace-networking %s %s\n",
			shellSingleQuote(daemon),
			shellSingleQuote("--socket="+filepath.Clean(socketPath)),
			shellSingleQuote("--state="+filepath.Clean(statePath)),
		)
	}
	_, _ = fmt.Fprintf(stdout, "  tmux new-session -d -s hydra-agent %s serve --config-dir %s\n",
		shellSingleQuote(agentBin),
		shellSingleQuote(configDir),
	)
	_, _ = fmt.Fprintf(stdout, "If a server administrator is available, ask them to enable systemd user lingering:\n  sudo loginctl enable-linger %s\n", shellSingleQuote(username))
}

func resolveCurrentUsername() string {
	if u, err := user.Current(); err == nil && strings.TrimSpace(u.Username) != "" {
		return strings.TrimSpace(u.Username)
	}
	return strings.TrimSpace(os.Getenv("USER"))
}

func promptLine(r *bufio.Reader, out io.Writer, prompt string) (string, error) {
	if out != nil && prompt != "" {
		_, _ = fmt.Fprint(out, prompt)
	}
	line, err := r.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if errors.Is(err, io.EOF) && len(line) == 0 {
		return "", io.EOF
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func sanitizeFilePathArg(name, raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%s must not be empty", name)
	}
	if hasControlCharsSetup(trimmed) {
		return "", fmt.Errorf("%s must not contain control characters", name)
	}
	if strings.HasPrefix(trimmed, "-") {
		return "", fmt.Errorf("%s must not start with '-'", name)
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("resolve %s: %w", name, err)
	}
	return filepath.Clean(abs), nil
}

func mergeEnvOverrides(base []string, overrides map[string]string, stripKeys ...string) []string {
	strip := make(map[string]bool, len(stripKeys))
	for _, k := range stripKeys {
		strip[k] = true
	}
	out := make([]string, 0, len(base)+len(overrides))
	for _, kv := range base {
		idx := strings.IndexByte(kv, '=')
		if idx > 0 {
			key := kv[:idx]
			if strip[key] {
				continue
			}
			if _, replaced := overrides[key]; replaced {
				continue
			}
		}
		out = append(out, kv)
	}
	for k, v := range overrides {
		out = append(out, k+"="+v)
	}
	return out
}

func shellSingleQuote(v string) string {
	clean := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, v)
	return "'" + strings.ReplaceAll(clean, "'", "'\\''") + "'"
}

func hasControlCharsSetup(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}
