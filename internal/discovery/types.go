package discovery

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

const (
	SourceTailscale = "tailscale"
	SourceLAN       = "lan"
	SourceManual    = "manual"

	DefaultPeerPort = 7331
	MDNSServiceName = "_hydra-peer._tcp.local."
)

var (
	ErrInvalidAddress     = errors.New("invalid peer address")
	ErrNotDiscoverable    = errors.New("peer is not discoverable")
	ErrPeerUnreachable    = errors.New("peer is unreachable")
	ErrCertPubKeyMismatch = errors.New("peer TLS certificate public key does not match reported machine_pubkey")
)

// DiscoveredPeer matches the frozen Desktop P2P REST API contract for
// GET /api/peers/discover and POST /api/peers/probe.
type DiscoveredPeer struct {
	MachineID     string   `json:"machine_id"`
	Name          string   `json:"name"`
	OS            string   `json:"os"`
	Arch          string   `json:"arch,omitempty"`
	Version       string   `json:"version,omitempty"`
	MachinePubKey string   `json:"machine_pubkey"`
	Addresses     []string `json:"addresses"`
	Sources       []string `json:"sources"`
	Pairable      bool     `json:"pairable"`
	AlreadyPaired bool     `json:"already_paired"`
	IsSelf        bool     `json:"is_self"`
}

// DiscoverResult is returned by Engine.Discover and GET /api/peers/discover.
type DiscoverResult struct {
	Peers              []DiscoveredPeer `json:"peers"`
	TailscaleAvailable bool             `json:"tailscale_available"`
	LANAvailable       bool             `json:"lan_available"`
	ScannedAt          int64            `json:"scanned_at"`
}

// NormalizePeerAddress validates and normalizes a peer address into "host:port"
// (or "[ipv6]:port"). Bare IPs and hostnames without a port default to defaultPort.
func NormalizePeerAddress(raw string, defaultPort int) (string, error) {
	if defaultPort <= 0 {
		defaultPort = DefaultPeerPort
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: empty address", ErrInvalidAddress)
	}
	if strings.Contains(trimmed, "://") || strings.ContainsAny(trimmed, " \t\r\n/?#\\@") {
		return "", fmt.Errorf("%w: %q", ErrInvalidAddress, raw)
	}

	var host, portStr string
	if h, p, err := net.SplitHostPort(trimmed); err == nil {
		host = strings.TrimSpace(h)
		portStr = strings.TrimSpace(p)
	} else {
		// Bare IPv6 literal (e.g. "fd7a:115c::1") or bare IPv4/hostname without port.
		host = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
		portStr = strconv.Itoa(defaultPort)
	}

	if host == "" {
		return "", fmt.Errorf("%w: missing host", ErrInvalidAddress)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return "", fmt.Errorf("%w: invalid port %q", ErrInvalidAddress, portStr)
	}

	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() {
			return "", fmt.Errorf("%w: unsupported IP %q", ErrInvalidAddress, host)
		}
		return net.JoinHostPort(ip.Unmap().String(), strconv.Itoa(port)), nil
	}
	if err := tailscale.ValidateHost(host); err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidAddress, err)
	}
	cleanHost := strings.TrimSuffix(strings.ToLower(host), ".")
	return net.JoinHostPort(cleanHost, strconv.Itoa(port)), nil
}

// ExtractPeerPort extracts the numeric port from a host:port string, returning 0 on failure.
func ExtractPeerPort(addr string) int {
	_, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return 0
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > 65535 {
		return 0
	}
	return p
}

// ErrorCodeForProbeError maps a probe error to its frozen REST API error code.
func ErrorCodeForProbeError(err error) string {
	switch {
	case errors.Is(err, ErrInvalidAddress):
		return "ERR_INVALID_ADDRESS"
	case errors.Is(err, ErrNotDiscoverable):
		return "ERR_NOT_DISCOVERABLE"
	default:
		return "ERR_PEER_UNREACHABLE"
	}
}

// FormatPeerEndpoints combines Tailscale DNS/IPs and LAN IPs with the port
// extracted from listenAddr (defaulting to 7331), deduplicated in display order.
func FormatPeerEndpoints(listenAddr, tailscaleDNS string, tailscaleIPs, lanAddresses []string) []string {
	port := strconv.Itoa(DefaultPeerPort)
	if _, p, err := net.SplitHostPort(strings.TrimSpace(listenAddr)); err == nil && p != "" {
		port = p
	}
	candidates := make([]string, 0, 1+len(tailscaleIPs)+len(lanAddresses))
	if dns := strings.TrimSpace(tailscaleDNS); dns != "" {
		candidates = append(candidates, dns)
	}
	candidates = append(candidates, tailscaleIPs...)
	candidates = append(candidates, lanAddresses...)

	out := make([]string, 0, len(candidates))
	seen := make(map[string]struct{}, len(candidates))
	for _, rawHost := range candidates {
		h := strings.TrimSpace(rawHost)
		if h == "" {
			continue
		}
		ep := net.JoinHostPort(h, port)
		if _, dup := seen[ep]; dup {
			continue
		}
		seen[ep] = struct{}{}
		out = append(out, ep)
	}
	return out
}
