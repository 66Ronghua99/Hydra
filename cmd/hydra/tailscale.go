package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

const tailscaleCmdTimeout = 15 * time.Second

type tailscaleSocketHealth struct {
	Path        string `json:"path"`
	Exists      bool   `json:"exists"`
	PrivateOK   bool   `json:"private_ok"`
	ErrorDetail string `json:"error,omitempty"`
}

type tailscaleStatusReport struct {
	Mode            string                 `json:"mode"` // "system" | "rootless_uds"
	Binary          string                 `json:"binary,omitempty"`
	SocketPath      string                 `json:"socket_path,omitempty"`
	SocketHealth    *tailscaleSocketHealth `json:"socket_health,omitempty"`
	BackendState    string                 `json:"backend_state"`
	Running         bool                   `json:"running"`
	LoggedIn        bool                   `json:"logged_in"`
	MagicDNSEnabled bool                   `json:"magic_dns_enabled"`
	MagicDNSSuffix  string                 `json:"magic_dns_suffix,omitempty"`
	HTTPSEnabled    bool                   `json:"https_enabled"`
	CertDomains     []string               `json:"cert_domains,omitempty"`
	Self            *tailscale.PeerInfo    `json:"self,omitempty"`
	Peers           []tailscale.PeerInfo   `json:"peers,omitempty"`
	ServeChecked    bool                   `json:"serve_checked"`
	ServeError      string                 `json:"serve_error,omitempty"`
	FunnelEnabled   bool                   `json:"funnel_enabled"`
	FunnelWarning   string                 `json:"funnel_warning,omitempty"`
	AllowFunnel     map[string]bool        `json:"allow_funnel,omitempty"`
	ServeTargets    map[string]string      `json:"serve_targets,omitempty"`
}

func runTailscaleCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra tailscale <status|acl> [flags]")
	}
	switch args[0] {
	case "status":
		return runTailscaleStatusCmd(args[1:], globalJSON, stdout, stderr)
	case "acl":
		return runTailscaleACLCmd(args[1:], stdout)
	default:
		return fmt.Errorf("unknown tailscale subcommand %q (expected status or acl)", args[0])
	}
}

func runTailscaleStatusCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("tailscale status", flag.ContinueOnError)
	fs.SetOutput(stderr)
	sockPath := fs.String("socket", strings.TrimSpace(os.Getenv("HYDRA_TAILSCALE_SOCKET")), "Rootless Tailscale Unix socket path (empty = auto-detect system daemon or ~/.hydra/ts/tailscaled.sock)")
	tsBin := fs.String("tailscale-bin", "", "Explicit path to tailscale CLI binary")
	asJSON := fs.Bool("json", globalJSON, "Emit structured JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), tailscaleCmdTimeout)
	defer cancel()

	report, statusErr := collectTailscaleStatus(ctx, strings.TrimSpace(*tsBin), strings.TrimSpace(*sockPath))
	if *asJSON {
		b, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			return err
		}
		_, _ = fmt.Fprintln(stdout, string(b))
		return statusErr
	}

	printTailscaleStatusHuman(stdout, stderr, report)
	return statusErr
}

func collectTailscaleStatus(ctx context.Context, explicitBin, explicitSocket string) (*tailscaleStatusReport, error) {
	report := &tailscaleStatusReport{
		Mode: "system",
	}

	bin, binErr := tailscale.FindBinary(explicitBin)
	if binErr != nil {
		return report, binErr
	}
	report.Binary = bin

	sock := strings.TrimSpace(explicitSocket)
	if sock != "" {
		report.Mode = "rootless_uds"
		report.SocketPath = filepath.Clean(sock)
		report.SocketHealth = inspectPrivateSocketHealth(sock)
		if !report.SocketHealth.PrivateOK {
			return report, fmt.Errorf("rootless tailscale socket check failed: %s", report.SocketHealth.ErrorDetail)
		}
	}

	client := &tailscale.Client{
		Bin:        bin,
		SocketPath: sock,
	}
	st, err := client.Status(ctx)
	if err != nil && sock == "" {
		// Fall back to default rootless socket if it exists and system daemon failed.
		defaultRootless := tailscale.DefaultRootlessSocketPath()
		if _, statErr := os.Lstat(defaultRootless); statErr == nil {
			report.Mode = "rootless_uds"
			report.SocketPath = defaultRootless
			report.SocketHealth = inspectPrivateSocketHealth(defaultRootless)
			if !report.SocketHealth.PrivateOK {
				return report, fmt.Errorf("rootless tailscale socket check failed: %s", report.SocketHealth.ErrorDetail)
			}
			client.SocketPath = defaultRootless
			st, err = client.Status(ctx)
		}
	}
	if err != nil {
		return report, err
	}

	report.BackendState = st.BackendState
	report.Running = st.Running
	report.LoggedIn = st.LoggedIn
	report.MagicDNSEnabled = st.MagicDNSEnabled
	report.MagicDNSSuffix = st.MagicDNSSuffix
	report.HTTPSEnabled = st.HTTPSEnabled
	report.CertDomains = st.CertDomains
	report.Self = st.Self
	report.Peers = st.Peers

	if st.Running && st.LoggedIn {
		serveSt, serveErr := client.ServeStatus(ctx)
		if serveErr != nil {
			report.ServeError = serveErr.Error()
		} else {
			report.ServeChecked = true
			report.FunnelEnabled = serveSt.FunnelEnabled
			report.AllowFunnel = serveSt.AllowFunnel
			report.ServeTargets = serveSt.WebTargets
			if serveSt.FunnelEnabled {
				report.FunnelWarning = "Tailscale Funnel is ENABLED on this node (public internet exposure). Hydra Hub blocks Funnel by default; run `tailscale funnel off` unless intentional."
			}
		}
	}
	return report, nil
}

func inspectPrivateSocketHealth(sockPath string) *tailscaleSocketHealth {
	clean := filepath.Clean(sockPath)
	health := &tailscaleSocketHealth{Path: clean}
	if _, err := os.Lstat(clean); err == nil {
		health.Exists = true
	}
	if err := tailscale.ValidatePrivateSocketPath(clean, false); err != nil {
		health.PrivateOK = false
		health.ErrorDetail = err.Error()
		return health
	}
	health.PrivateOK = true
	return health
}

func printTailscaleStatusHuman(stdout, stderr io.Writer, r *tailscaleStatusReport) {
	_, _ = fmt.Fprintf(stdout, "Tailscale Mode:       %s\n", r.Mode)
	if r.Binary != "" {
		_, _ = fmt.Fprintf(stdout, "Binary:               %s\n", r.Binary)
	}
	if r.SocketPath != "" {
		statusLabel := "OK (private <= 0700)"
		if r.SocketHealth != nil && !r.SocketHealth.PrivateOK {
			statusLabel = "FAIL (" + r.SocketHealth.ErrorDetail + ")"
		}
		_, _ = fmt.Fprintf(stdout, "Rootless Socket:      %s [%s]\n", r.SocketPath, statusLabel)
	}
	_, _ = fmt.Fprintf(stdout, "Backend State:        %s (running=%v, logged_in=%v)\n", r.BackendState, r.Running, r.LoggedIn)
	_, _ = fmt.Fprintf(stdout, "MagicDNS:             enabled=%v suffix=%q\n", r.MagicDNSEnabled, r.MagicDNSSuffix)
	_, _ = fmt.Fprintf(stdout, "HTTPS Certificates:   enabled=%v\n", r.HTTPSEnabled)
	if r.Self != nil {
		_, _ = fmt.Fprintf(stdout, "Self Node:            %s (%s) ips=%v\n", r.Self.HostName, r.Self.DNSName, r.Self.TailscaleIPs)
	}
	onlinePeers := 0
	for _, p := range r.Peers {
		if p.Online {
			onlinePeers++
		}
	}
	_, _ = fmt.Fprintf(stdout, "Tailnet Peers:        %d total (%d online)\n", len(r.Peers), onlinePeers)
	if r.ServeChecked {
		_, _ = fmt.Fprintf(stdout, "Funnel Enabled:       %v\n", r.FunnelEnabled)
		if len(r.ServeTargets) > 0 {
			_, _ = fmt.Fprintln(stdout, "Active Serve Targets:")
			for k, v := range r.ServeTargets {
				_, _ = fmt.Fprintf(stdout, "  %s -> %s\n", k, v)
			}
		}
	} else if r.ServeError != "" {
		_, _ = fmt.Fprintf(stdout, "Serve Status:         unavailable (%s)\n", r.ServeError)
	}
	if r.FunnelEnabled {
		_, _ = fmt.Fprintf(stderr, "WARNING: %s\n", r.FunnelWarning)
	}
	if r.Running && (!r.MagicDNSEnabled || !r.HTTPSEnabled) {
		_, _ = fmt.Fprintln(stdout, "Hint: Enable MagicDNS and HTTPS Certificates in Tailscale Admin Console: https://login.tailscale.com/admin/dns")
	}
}

func runTailscaleACLCmd(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("tailscale acl", flag.ContinueOnError)
	hubHost := fs.String("hub-host", "", "Hub Tailnet MagicDNS FQDN or IP (defaults to local Tailscale Self.DNSName)")
	httpsPort := fs.Int("https-port", tailscale.DefaultHTTPSPort, "Hub Tailscale HTTPS port (1..65535)")
	workerTag := fs.String("worker-tag", tailscale.DefaultSharedWorkerTag, "Tailscale ACL tag assigned to shared rootless workers")
	sockPath := fs.String("socket", strings.TrimSpace(os.Getenv("HYDRA_TAILSCALE_SOCKET")), "Optional rootless Tailscale Unix socket for auto-detecting --hub-host")
	tsBin := fs.String("tailscale-bin", "", "Optional explicit path to tailscale CLI binary")
	if err := fs.Parse(args); err != nil {
		return err
	}

	host := strings.TrimSpace(*hubHost)
	if host == "" {
		ctx, cancel := context.WithTimeout(context.Background(), tailscaleCmdTimeout)
		defer cancel()
		c := &tailscale.Client{
			Bin:        strings.TrimSpace(*tsBin),
			SocketPath: strings.TrimSpace(*sockPath),
		}
		st, err := c.Status(ctx)
		if err != nil {
			return fmt.Errorf("--hub-host is required (auto-detect via tailscale status failed: %w)", err)
		}
		if st.Self == nil || strings.TrimSpace(st.Self.DNSName) == "" {
			return fmt.Errorf("--hub-host is required (local Tailscale node has no MagicDNS name)")
		}
		host = st.Self.DNSName
	}

	aclJSON, err := tailscale.GenerateSharedWorkerACL(host, *httpsPort, strings.TrimSpace(*workerTag))
	if err != nil {
		return err
	}
	_, _ = io.WriteString(stdout, aclJSON)
	return nil
}
