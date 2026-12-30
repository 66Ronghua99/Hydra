package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/qr"
)

func resolvePeerAdminSock(configDir string) string {
	dir := strings.TrimSpace(configDir)
	if dir == "" {
		dir = strings.TrimSpace(os.Getenv("HYDRA_CONFIG_DIR"))
	}
	if dir == "" {
		dir = config.DefaultConfigDir()
	}
	return filepath.Join(dir, peer.DefaultAdminSocketName)
}

func runPairCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configDir := fs.String("config-dir", "", "Hydra agent config directory (default: $HYDRA_CONFIG_DIR or ~/.hydra)")
	ttl := fs.Duration("ttl", peer.DefaultPairingTTL, "Pairing code validity duration (e.g. 5m)")
	wait := fs.Bool("wait", false, "Wait until a controller completes pairing and print the paired device")
	showQR := fs.Bool("qr", false, "Print a scannable QR code for Hydra mobile P2P pairing")
	jsonFlag := fs.Bool("json", globalJSON, "Emit raw JSON output")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *ttl < peer.MinPairingTTL || *ttl > peer.MaxPairingTTL {
		return fmt.Errorf("--ttl must be between %s and %s", peer.MinPairingTTL, peer.MaxPairingTTL)
	}

	c := newCLIClient(resolvePeerAdminSock(*configDir), "", *jsonFlag)
	rawCode, err := c.doJSON(http.MethodPost, "/admin/pairing-code", map[string]any{
		"ttl_seconds": int(ttl.Seconds()),
	})
	if err != nil {
		return err
	}
	var state protocol.PairingCodeState
	if err := json.Unmarshal(rawCode, &state); err != nil {
		return fmt.Errorf("decode pairing code response: %w", err)
	}

	var status protocol.PeerStatusResponse
	if rawStatus, stErr := c.doJSON(http.MethodGet, "/admin/status", nil); stErr == nil {
		_ = json.Unmarshal(rawStatus, &status)
	}
	pairingURI := buildCLIPairingURI(state, status)

	if !*wait {
		if *jsonFlag {
			out := map[string]any{
				"pairing": state,
				"status":  status,
			}
			if pairingURI != "" {
				out["pairing_uri"] = pairingURI
			}
			return writePrettyJSON(stdout, out)
		}
		printPairingSummary(stdout, state, status, pairingURI, *showQR)
		return nil
	}

	if *jsonFlag {
		printPairingSummary(stderr, state, status, pairingURI, *showQR)
		fmt.Fprintln(stderr, "Waiting for controller to pair...")
	} else {
		printPairingSummary(stdout, state, status, pairingURI, *showQR)
		fmt.Fprintln(stdout, "\nWaiting for controller to pair...")
	}

	waitSec := state.RemainingSeconds
	if waitSec <= 0 {
		waitSec = int(ttl.Seconds())
	}
	// Ensure HTTP client timeout exceeds requested wait TTL (up to MaxPairingTTL = 30m).
	if needed := time.Duration(waitSec)*time.Second + 30*time.Second; c.hc.Timeout < needed {
		c.hc.Timeout = needed
	}
	rawPaired, err := c.doJSON(http.MethodGet, fmt.Sprintf("/admin/pairing-wait?timeout=%d", waitSec), nil)
	if err != nil {
		return err
	}
	var paired protocol.PeerPairingEvent
	if err := json.Unmarshal(rawPaired, &paired); err != nil {
		return fmt.Errorf("decode pairing event: %w", err)
	}
	if *jsonFlag {
		out := map[string]any{
			"pairing": state,
			"status":  status,
			"paired":  paired,
		}
		if pairingURI != "" {
			out["pairing_uri"] = pairingURI
		}
		return writePrettyJSON(stdout, out)
	}
	fmt.Fprintf(stdout, "Paired with %s (%s)\n", paired.ControllerName, paired.ControllerID)
	return nil
}

func runPeerCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra peer <status|discoverable|revoke> [flags]")
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "status":
		return runPeerStatusCmd(rest, globalJSON, stdout, stderr)
	case "discoverable":
		return runPeerDiscoverableCmd(rest, globalJSON, stdout, stderr)
	case "revoke":
		return runPeerRevokeCmd(rest, globalJSON, stdout, stderr)
	default:
		return fmt.Errorf("unknown peer subcommand %q (expected status, discoverable, or revoke)", sub)
	}
}

func runPeerStatusCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("peer status", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configDir := fs.String("config-dir", "", "Hydra agent config directory")
	jsonFlag := fs.Bool("json", globalJSON, "Emit raw JSON output")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	c := newCLIClient(resolvePeerAdminSock(*configDir), "", *jsonFlag)
	rawStatus, err := c.doJSON(http.MethodGet, "/admin/status", nil)
	if err != nil {
		return err
	}
	var status protocol.PeerStatusResponse
	if err := json.Unmarshal(rawStatus, &status); err != nil {
		return fmt.Errorf("decode peer status: %w", err)
	}

	var ctrlResp struct {
		Controllers []protocol.TrustedControllerRecord `json:"controllers"`
	}
	if rawCtrl, cErr := c.doJSON(http.MethodGet, "/admin/controllers", nil); cErr == nil {
		_ = json.Unmarshal(rawCtrl, &ctrlResp)
	}

	if *jsonFlag {
		return writePrettyJSON(stdout, map[string]any{
			"status":      status,
			"controllers": ctrlResp.Controllers,
		})
	}

	fmt.Fprintf(stdout, "Machine:       %s (%s)\n", status.MachineName, status.MachineID)
	fmt.Fprintf(stdout, "Peer Listen:   %s\n", status.PeerListen)
	fmt.Fprintf(stdout, "Discoverable:  %v\n", status.Discoverable)
	fmt.Fprintf(stdout, "Pairable:      %v\n", status.Pairable)
	if addrs := formatPeerEndpoints(status); len(addrs) > 0 {
		fmt.Fprintf(stdout, "Addresses:     %s\n", strings.Join(addrs, ", "))
	}
	fmt.Fprintf(stdout, "Controllers:   %d\n", len(ctrlResp.Controllers))
	for _, ctrl := range ctrlResp.Controllers {
		localTag := ""
		if ctrl.IsLocal {
			localTag = " [local]"
		}
		fmt.Fprintf(stdout, "  - %-24s %s%s\n", ctrl.ControllerID, ctrl.Name, localTag)
	}
	return nil
}

func runPeerDiscoverableCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	valStr, configDir, asJSON, err := parsePositionalPeerSubcmd("peer discoverable", args, globalJSON, stderr)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	var enabled bool
	switch strings.ToLower(strings.TrimSpace(valStr)) {
	case "on":
		enabled = true
	case "off":
		enabled = false
	default:
		return fmt.Errorf("usage: hydra peer discoverable <on|off> [--config-dir <dir>]")
	}

	c := newCLIClient(resolvePeerAdminSock(configDir), "", asJSON)
	raw, err := c.doJSON(http.MethodPut, "/admin/discoverable", map[string]bool{
		"discoverable": enabled,
	})
	if err != nil {
		return err
	}
	if asJSON {
		_, err = fmt.Fprintln(stdout, string(raw))
		return err
	}
	state := "off"
	if enabled {
		state = "on"
	}
	fmt.Fprintf(stdout, "Peer discoverable set to %s\n", state)
	return nil
}

func runPeerRevokeCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	ctrlID, configDir, asJSON, err := parsePositionalPeerSubcmd("peer revoke", args, globalJSON, stderr)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	ctrlID = strings.TrimSpace(ctrlID)
	if ctrlID == "" {
		return fmt.Errorf("usage: hydra peer revoke <controller-id> [--config-dir <dir>]")
	}

	c := newCLIClient(resolvePeerAdminSock(configDir), "", asJSON)
	raw, err := c.doJSON(http.MethodDelete, "/admin/controllers/"+url.PathEscape(ctrlID), nil)
	if err != nil {
		return err
	}
	if asJSON {
		_, err = fmt.Fprintln(stdout, string(raw))
		return err
	}
	var resp struct {
		ControllerID string `json:"controller_id"`
		Disconnected int    `json:"disconnected"`
	}
	_ = json.Unmarshal(raw, &resp)
	fmt.Fprintf(stdout, "Revoked controller %s (disconnected %d active session(s))\n", ctrlID, resp.Disconnected)
	return nil
}

// parsePositionalPeerSubcmd allows flags (--config-dir, --json) both before and
// after a single positional argument (e.g. `hydra peer discoverable off --config-dir /tmp/x`).
func parsePositionalPeerSubcmd(name string, args []string, globalJSON bool, stderr io.Writer) (posArg, configDir string, asJSON bool, err error) {
	var flagArgs []string
	var posArgs []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--config-dir" || a == "-config-dir" {
			flagArgs = append(flagArgs, a)
			if i+1 < len(args) {
				i++
				flagArgs = append(flagArgs, args[i])
			}
			continue
		}
		if strings.HasPrefix(a, "-") {
			flagArgs = append(flagArgs, a)
			continue
		}
		posArgs = append(posArgs, a)
	}

	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfgDirFlag := fs.String("config-dir", "", "Hydra agent config directory")
	jsonFlag := fs.Bool("json", globalJSON, "Emit raw JSON output")
	if err := fs.Parse(flagArgs); err != nil {
		return "", "", false, err
	}
	if len(posArgs) != 1 {
		return "", *cfgDirFlag, *jsonFlag, nil
	}
	return posArgs[0], *cfgDirFlag, *jsonFlag, nil
}

func buildCLIPairingURI(state protocol.PairingCodeState, status protocol.PeerStatusResponse) string {
	if state.Code == "" || status.MachineID == "" || status.MachinePubKey == "" {
		return ""
	}
	addrs := formatPeerEndpoints(status)
	if len(addrs) == 0 && status.PeerListen != "" {
		if host, port, err := net.SplitHostPort(strings.TrimSpace(status.PeerListen)); err == nil && host != "" && port != "" {
			if ip := net.ParseIP(host); ip == nil || !ip.IsUnspecified() {
				addrs = append(addrs, net.JoinHostPort(host, port))
			}
		}
	}
	if len(addrs) == 0 {
		return ""
	}
	if len(addrs) > protocol.MaxPeerPairingAddresses {
		addrs = addrs[:protocol.MaxPeerPairingAddresses]
	}
	uri, err := protocol.BuildPeerPairingURI(protocol.PeerPairingPayload{
		Version:       protocol.PeerPairingURIVersion,
		Code:          state.Code,
		MachineID:     status.MachineID,
		MachinePubKey: status.MachinePubKey,
		Name:          status.MachineName,
		Addresses:     addrs,
	})
	if err != nil {
		return ""
	}
	return uri
}

func printPairingSummary(w io.Writer, state protocol.PairingCodeState, status protocol.PeerStatusResponse, pairingURI string, showQR bool) {
	fmt.Fprintf(w, "Pairing Code:  %s\n", state.Code)
	fmt.Fprintf(w, "Expires In:    %s\n", (time.Duration(state.RemainingSeconds) * time.Second).String())
	if status.MachineID != "" {
		fmt.Fprintf(w, "Machine:       %s (%s)\n", status.MachineName, status.MachineID)
	}
	if endpoints := formatPeerEndpoints(status); len(endpoints) > 0 {
		fmt.Fprintln(w, "Addresses:")
		for _, ep := range endpoints {
			fmt.Fprintf(w, "  - %s\n", ep)
		}
	} else if status.PeerListen != "" {
		fmt.Fprintf(w, "Peer Listen:   %s\n", status.PeerListen)
	}
	if showQR && pairingURI != "" {
		if m, err := qr.Encode(pairingURI); err == nil {
			fmt.Fprintln(w, "\nScan with Hydra Mobile to connect directly:")
			fmt.Fprint(w, qr.RenderTerminal(m, 2))
		}
	}
}

func formatPeerEndpoints(status protocol.PeerStatusResponse) []string {
	port := "7331"
	if _, p, err := net.SplitHostPort(strings.TrimSpace(status.PeerListen)); err == nil && p != "" {
		port = p
	}
	var out []string
	seen := make(map[string]struct{})
	add := func(host string) {
		host = strings.TrimSpace(host)
		if host == "" {
			return
		}
		ep := net.JoinHostPort(host, port)
		if _, dup := seen[ep]; dup {
			return
		}
		seen[ep] = struct{}{}
		out = append(out, ep)
	}
	if status.TailscaleDNS != "" {
		add(status.TailscaleDNS)
	}
	for _, ip := range status.TailscaleIPs {
		add(ip)
	}
	for _, ip := range status.LANAddresses {
		add(ip)
	}
	return out
}

func writePrettyJSON(w io.Writer, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(w, string(b))
	return err
}
