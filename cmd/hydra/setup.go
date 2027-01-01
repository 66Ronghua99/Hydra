package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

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
