package protocol

import (
	"encoding/base64"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	// PeerPairingURIScheme is the frozen custom URI scheme for Hydra P2P QR pairing.
	PeerPairingURIScheme = "hydra"
	// PeerPairingURIHost is the frozen URI authority for Hydra P2P QR pairing.
	PeerPairingURIHost = "pair"
	// PeerPairingURIVersion is the frozen schema version for `hydra://pair?v=1&...`.
	PeerPairingURIVersion = 1
	// MaxPeerPairingURILength caps pairing URI payloads to prevent abuse and QR overflow.
	MaxPeerPairingURILength = 1024
	// MaxPeerPairingAddresses caps the number of candidate endpoints embedded in a pairing URI.
	MaxPeerPairingAddresses = 8
	// MaxPeerPairingNameRunes caps the human-readable machine name length in a pairing URI.
	MaxPeerPairingNameRunes = 128

	peerPubKeyRawBytes = 32
)

var (
	peerPairingCodeRe      = regexp.MustCompile(`^[0-9]{6}$`)
	peerPairingMachineIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
)

// PeerPairingPayload represents the frozen `hydra://pair?v=1&...` QR pairing contract.
// Embedding MachinePubKey (`k`) lets mobile clients pin the peer's Ed25519 TLS 1.3
// public key from the very first `/peer/pair` HTTPS request (mitigating LAN MITM).
type PeerPairingPayload struct {
	Version       int      `json:"version"`
	Code          string   `json:"code"`
	MachineID     string   `json:"machine_id"`
	MachinePubKey string   `json:"machine_pubkey"`
	Name          string   `json:"name,omitempty"`
	Addresses     []string `json:"addresses"`
}

// BuildPeerPairingURI validates payload and returns the canonical RFC 3986 encoded
// `hydra://pair?v=1&c=...&m=...&k=...&n=...&a=...` URI.
func BuildPeerPairingURI(p PeerPairingPayload) (string, error) {
	norm, err := normalizePeerPairingPayload(p)
	if err != nil {
		return "", err
	}

	var sb strings.Builder
	sb.WriteString(PeerPairingURIScheme)
	sb.WriteString("://")
	sb.WriteString(PeerPairingURIHost)
	sb.WriteString("?v=")
	sb.WriteString(strconv.Itoa(norm.Version))
	sb.WriteString("&c=")
	sb.WriteString(norm.Code)
	sb.WriteString("&m=")
	sb.WriteString(encodeRFC3986Component(norm.MachineID))
	sb.WriteString("&k=")
	sb.WriteString(encodeRFC3986Component(norm.MachinePubKey))
	if norm.Name != "" {
		sb.WriteString("&n=")
		sb.WriteString(encodeRFC3986Component(norm.Name))
	}
	for _, addr := range norm.Addresses {
		sb.WriteString("&a=")
		sb.WriteString(encodeRFC3986Component(addr))
	}

	uri := sb.String()
	if len(uri) > MaxPeerPairingURILength {
		return "", fmt.Errorf("pairing URI exceeds %d byte limit", MaxPeerPairingURILength)
	}
	return uri, nil
}

// ParsePeerPairingURI strictly parses and validates a `hydra://pair?v=1&...` URI.
func ParsePeerPairingURI(raw string) (*PeerPairingPayload, error) {
	if hasControlChars(raw) {
		return nil, fmt.Errorf("pairing URI must not contain control characters")
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("pairing URI must not be empty")
	}
	if len(trimmed) > MaxPeerPairingURILength {
		return nil, fmt.Errorf("pairing URI exceeds %d byte limit", MaxPeerPairingURILength)
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("parse pairing URI: %w", err)
	}
	if !strings.EqualFold(u.Scheme, PeerPairingURIScheme) {
		return nil, fmt.Errorf("pairing URI scheme %q must be %q", u.Scheme, PeerPairingURIScheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("pairing URI must not contain userinfo")
	}
	if !strings.EqualFold(u.Host, PeerPairingURIHost) {
		return nil, fmt.Errorf("pairing URI host %q must be %q", u.Host, PeerPairingURIHost)
	}
	if u.Path != "" {
		return nil, fmt.Errorf("pairing URI must not contain path %q", u.Path)
	}
	if u.Fragment != "" {
		return nil, fmt.Errorf("pairing URI must not contain fragment")
	}
	if u.RawQuery == "" {
		return nil, fmt.Errorf("pairing URI missing query parameters")
	}

	var (
		versionStr string
		hasVersion bool
		code       string
		hasCode    bool
		machineID  string
		hasMachine bool
		pubKey     string
		hasPubKey  bool
		name       string
		hasName    bool
		addrs      []string
	)

	for _, part := range strings.Split(u.RawQuery, "&") {
		if part == "" {
			return nil, fmt.Errorf("pairing URI contains empty query parameter")
		}
		eq := strings.IndexByte(part, '=')
		if eq <= 0 {
			return nil, fmt.Errorf("pairing URI query parameter %q missing '='", part)
		}
		kRaw, vRaw := part[:eq], part[eq+1:]
		k, err := url.PathUnescape(kRaw)
		if err != nil {
			return nil, fmt.Errorf("invalid percent-encoding in query key %q", kRaw)
		}
		v, err := url.PathUnescape(vRaw)
		if err != nil {
			return nil, fmt.Errorf("invalid percent-encoding in query value for %q", k)
		}
		if hasControlChars(k) || hasControlChars(v) {
			return nil, fmt.Errorf("pairing URI query contains control characters")
		}
		switch k {
		case "v":
			if hasVersion {
				return nil, fmt.Errorf("duplicate query parameter 'v'")
			}
			versionStr, hasVersion = v, true
		case "c":
			if hasCode {
				return nil, fmt.Errorf("duplicate query parameter 'c'")
			}
			code, hasCode = v, true
		case "m":
			if hasMachine {
				return nil, fmt.Errorf("duplicate query parameter 'm'")
			}
			machineID, hasMachine = v, true
		case "k":
			if hasPubKey {
				return nil, fmt.Errorf("duplicate query parameter 'k'")
			}
			pubKey, hasPubKey = v, true
		case "n":
			if hasName {
				return nil, fmt.Errorf("duplicate query parameter 'n'")
			}
			name, hasName = v, true
		case "a":
			addrs = append(addrs, v)
		default:
			// Ignore unknown forward-compatible query parameters only after control-char validation.
		}
	}

	if !hasVersion {
		return nil, fmt.Errorf("pairing URI missing version parameter 'v'")
	}
	ver, err := strconv.Atoi(versionStr)
	if err != nil || ver != PeerPairingURIVersion {
		return nil, fmt.Errorf("unsupported pairing URI version %q (expected %d)", versionStr, PeerPairingURIVersion)
	}

	norm, err := normalizePeerPairingPayload(PeerPairingPayload{
		Version:       ver,
		Code:          code,
		MachineID:     machineID,
		MachinePubKey: pubKey,
		Name:          name,
		Addresses:     addrs,
	})
	if err != nil {
		return nil, err
	}
	return &norm, nil
}

func normalizePeerPairingPayload(p PeerPairingPayload) (PeerPairingPayload, error) {
	ver := p.Version
	if ver == 0 {
		ver = PeerPairingURIVersion
	}
	if ver != PeerPairingURIVersion {
		return PeerPairingPayload{}, fmt.Errorf("unsupported pairing URI version %d (expected %d)", ver, PeerPairingURIVersion)
	}

	code := strings.TrimSpace(p.Code)
	if !peerPairingCodeRe.MatchString(code) {
		return PeerPairingPayload{}, fmt.Errorf("pairing code must be exactly 6 ASCII digits")
	}

	machineID := strings.TrimSpace(p.MachineID)
	if !peerPairingMachineIDRe.MatchString(machineID) {
		return PeerPairingPayload{}, fmt.Errorf("invalid machine_id %q", p.MachineID)
	}

	pubKey := strings.TrimSpace(p.MachinePubKey)
	if err := validateStrictEd25519PubKeyB64(pubKey); err != nil {
		return PeerPairingPayload{}, err
	}

	name := strings.TrimSpace(p.Name)
	if hasControlChars(name) {
		return PeerPairingPayload{}, fmt.Errorf("machine name must not contain control characters")
	}
	if utf8.RuneCountInString(name) > MaxPeerPairingNameRunes {
		return PeerPairingPayload{}, fmt.Errorf("machine name exceeds %d characters", MaxPeerPairingNameRunes)
	}

	if len(p.Addresses) == 0 {
		return PeerPairingPayload{}, fmt.Errorf("at least one peer address is required")
	}
	seen := make(map[string]struct{}, len(p.Addresses))
	addrs := make([]string, 0, len(p.Addresses))
	for _, rawAddr := range p.Addresses {
		normAddr, err := validatePeerHostPort(rawAddr)
		if err != nil {
			return PeerPairingPayload{}, err
		}
		if _, dup := seen[normAddr]; dup {
			continue
		}
		seen[normAddr] = struct{}{}
		addrs = append(addrs, normAddr)
		if len(addrs) > MaxPeerPairingAddresses {
			return PeerPairingPayload{}, fmt.Errorf("too many peer addresses (max %d)", MaxPeerPairingAddresses)
		}
	}

	return PeerPairingPayload{
		Version:       ver,
		Code:          code,
		MachineID:     machineID,
		MachinePubKey: pubKey,
		Name:          name,
		Addresses:     addrs,
	}, nil
}

func validateStrictEd25519PubKeyB64(pubKey string) error {
	if pubKey == "" || hasControlChars(pubKey) || strings.ContainsAny(pubKey, " \t\r\n") {
		return fmt.Errorf("invalid machine_pubkey encoding")
	}
	dec, err := base64.StdEncoding.Strict().DecodeString(pubKey)
	if err != nil {
		return fmt.Errorf("invalid machine_pubkey base64: %w", err)
	}
	if len(dec) != peerPubKeyRawBytes {
		return fmt.Errorf("machine_pubkey must decode to %d bytes, got %d", peerPubKeyRawBytes, len(dec))
	}
	if base64.StdEncoding.EncodeToString(dec) != pubKey {
		return fmt.Errorf("machine_pubkey must use canonical standard base64")
	}
	return nil
}

func validatePeerHostPort(raw string) (string, error) {
	addr := strings.TrimSpace(raw)
	if addr == "" || hasControlChars(addr) || strings.ContainsAny(addr, " \t/@?#") {
		return "", fmt.Errorf("invalid peer address %q", raw)
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return "", fmt.Errorf("invalid peer host:port %q: %w", raw, err)
	}
	host = strings.TrimSpace(host)
	if host == "" || strings.HasPrefix(host, "-") {
		return "", fmt.Errorf("invalid peer host in %q", raw)
	}
	if strings.ContainsAny(host, " \t/@?#[]") {
		return "", fmt.Errorf("invalid peer host characters in %q", raw)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != portStr {
		return "", fmt.Errorf("invalid peer port %q in %q", portStr, raw)
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsUnspecified() {
			return "", fmt.Errorf("wildcard address %q is not a reachable peer endpoint", raw)
		}
		return net.JoinHostPort(host, portStr), nil
	}
	// Hostname validation: printable ASCII DNS labels without leading/trailing dot.
	if len(host) > 253 {
		return "", fmt.Errorf("peer hostname too long in %q", raw)
	}
	for i := 0; i < len(host); i++ {
		c := host[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-') {
			return "", fmt.Errorf("invalid peer hostname %q", host)
		}
	}
	return net.JoinHostPort(host, portStr), nil
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// encodeRFC3986Component percent-encodes all bytes except RFC 3986 unreserved
// characters (A-Z, a-z, 0-9, '-', '_', '.', '~') using uppercase hex so Go and
// TypeScript produce byte-for-byte identical URIs.
func encodeRFC3986Component(s string) string {
	const hex = "0123456789ABCDEF"
	var sb strings.Builder
	sb.Grow(len(s))
	for i := 0; i < len(s); i++ {
		b := s[i]
		if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') ||
			b == '-' || b == '_' || b == '.' || b == '~' {
			sb.WriteByte(b)
		} else {
			sb.WriteByte('%')
			sb.WriteByte(hex[b>>4])
			sb.WriteByte(hex[b&0x0f])
		}
	}
	return sb.String()
}
