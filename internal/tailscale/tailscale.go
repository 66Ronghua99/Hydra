package tailscale

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const (
	DefaultSharedWorkerTag = "tag:hydra-worker"
	DefaultHTTPSPort       = 443
	maxCLIOutputBytes      = 4 << 20 // 4 MiB
)

var (
	hostnameLabelRe = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
	workerTagRe     = regexp.MustCompile(`^tag:[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)
)

// PeerInfo is a read-only summary of a node in the current Tailnet.
type PeerInfo struct {
	ID           string   `json:"id,omitempty"`
	HostName     string   `json:"host_name"`
	DNSName      string   `json:"dns_name"`
	TailscaleIPs []string `json:"tailscale_ips,omitempty"`
	OS           string   `json:"os,omitempty"`
	Online       bool     `json:"online"`
	Tags         []string `json:"tags,omitempty"`
}

// StatusInfo summarizes the local Tailscale daemon and Tailnet state.
type StatusInfo struct {
	BackendState    string     `json:"backend_state"`
	Running         bool       `json:"running"`
	LoggedIn        bool       `json:"logged_in"`
	MagicDNSSuffix  string     `json:"magic_dns_suffix,omitempty"`
	MagicDNSEnabled bool       `json:"magic_dns_enabled"`
	HTTPSEnabled    bool       `json:"https_enabled"`
	CertDomains     []string   `json:"cert_domains,omitempty"`
	Self            *PeerInfo  `json:"self,omitempty"`
	Peers           []PeerInfo `json:"peers,omitempty"`
}

// ServeStatusInfo summarizes active `tailscale serve` handlers and Funnel state.
type ServeStatusInfo struct {
	FunnelEnabled bool              `json:"funnel_enabled"`
	AllowFunnel   map[string]bool   `json:"allow_funnel,omitempty"`
	WebTargets    map[string]string `json:"web_targets,omitempty"`
}

// Client invokes the local `tailscale` CLI using static argument arrays (never sh -c).
type Client struct {
	Bin        string
	SocketPath string
}

// ValidateArg rejects empty values, ASCII control characters, and leading '-'
// to prevent CLI option injection.
func ValidateArg(name, val string) error {
	if strings.TrimSpace(val) == "" {
		return fmt.Errorf("%s must not be empty", name)
	}
	if hasControlChars(val) {
		return fmt.Errorf("%s must not contain control characters", name)
	}
	if strings.HasPrefix(val, "-") {
		return fmt.Errorf("%s must not start with '-'", name)
	}
	return nil
}

// ValidateBinaryPath validates an explicit executable path or binary name.
func ValidateBinaryPath(bin string) error {
	if hasControlChars(bin) {
		return fmt.Errorf("tailscale binary must not contain control characters")
	}
	return ValidateArg("tailscale binary", strings.TrimSpace(bin))
}

// ValidateSocketPath validates a Tailscale Unix socket path (must be absolute and cleanable).
func ValidateSocketPath(socketPath string) error {
	if hasControlChars(socketPath) {
		return fmt.Errorf("tailscale socket path must not contain control characters")
	}
	trimmed := strings.TrimSpace(socketPath)
	if err := ValidateArg("tailscale socket path", trimmed); err != nil {
		return err
	}
	if !filepath.IsAbs(trimmed) {
		return fmt.Errorf("tailscale socket path %q must be an absolute path", trimmed)
	}
	return nil
}

// ValidateHost validates a Tailnet hostname, FQDN, or IP literal for CLI invocation.
func ValidateHost(host string) error {
	if hasControlChars(host) {
		return fmt.Errorf("host must not contain control characters")
	}
	trimmed := strings.TrimSpace(host)
	if err := ValidateArg("host", trimmed); err != nil {
		return err
	}
	if strings.ContainsAny(trimmed, " \t/@?\\:*") {
		if addr, err := netip.ParseAddr(trimmed); err == nil && addr.Zone() == "" {
			return nil
		}
		return fmt.Errorf("invalid host %q", host)
	}
	if addr, err := netip.ParseAddr(trimmed); err == nil {
		if addr.Zone() != "" {
			return fmt.Errorf("host %q must not contain IPv6 zone", host)
		}
		return nil
	}
	clean := strings.TrimSuffix(trimmed, ".")
	if clean == "" || len(clean) > 253 {
		return fmt.Errorf("invalid hostname %q", host)
	}
	for _, label := range strings.Split(clean, ".") {
		if !hostnameLabelRe.MatchString(label) {
			return fmt.Errorf("invalid hostname %q", host)
		}
	}
	return nil
}

// ValidatePort validates a TCP port number in 1..65535.
func ValidatePort(port int) error {
	if port < 1 || port > 65535 {
		return fmt.Errorf("port %d must be between 1 and 65535", port)
	}
	return nil
}

// ValidatePortString validates a decimal TCP port string in 1..65535.
func ValidatePortString(portStr string) (int, error) {
	if hasControlChars(portStr) {
		return 0, fmt.Errorf("port must not contain control characters")
	}
	trimmed := strings.TrimSpace(portStr)
	if err := ValidateArg("port", trimmed); err != nil {
		return 0, err
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return 0, fmt.Errorf("invalid port %q", portStr)
		}
	}
	p, err := strconv.Atoi(trimmed)
	if err != nil || ValidatePort(p) != nil {
		return 0, fmt.Errorf("port %q must be between 1 and 65535", portStr)
	}
	return p, nil
}

// FindBinary locates the `tailscale` CLI executable.
// On Windows: explicit trusted .exe -> %ProgramFiles%\Tailscale\tailscale.exe ->
// %ProgramFiles(x86)%\Tailscale\tailscale.exe -> absolute non-UNC PATH (strictly .exe).
// On macOS/Linux: explicit path -> PATH -> macOS Tailscale.app bundle -> ~/.local/bin -> ~/.hydra/ts/bin.
func FindBinary(explicit string) (string, error) {
	if runtime.GOOS == "windows" {
		return findWindowsTailscaleBinary(explicit, os.Getenv, isExecutableFile)
	}
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		if strings.ContainsRune(trimmed, filepath.Separator) {
			if !isExecutableFile(trimmed) {
				return "", fmt.Errorf("tailscale binary %q not found or not executable", trimmed)
			}
			return trimmed, nil
		}
		resolved, err := exec.LookPath(trimmed)
		if err != nil {
			return "", fmt.Errorf("tailscale binary %q not found in PATH: %w", trimmed, err)
		}
		return resolved, nil
	}

	if resolved, err := exec.LookPath("tailscale"); err == nil {
		return resolved, nil
	}

	candidates := []string{
		"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		candidates = append(candidates,
			filepath.Join(home, ".local", "bin", "tailscale"),
			filepath.Join(home, ".hydra", "ts", "bin", "tailscale"),
		)
	}
	for _, c := range candidates {
		if isExecutableFile(c) {
			return c, nil
		}
	}
	return "", fmt.Errorf("tailscale binary not found in PATH, /Applications/Tailscale.app, or ~/.local/bin")
}

func findWindowsTailscaleBinary(explicit string, getenv func(string) string, isExec func(string) bool) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		// Reject UNC, device namespace, relative paths, ADS, and non-.exe (.cmd/.bat).
		if err := fssec.ValidateWindowsPathSyntax(trimmed); err != nil {
			return "", fmt.Errorf("tailscale binary %q rejected: %w", trimmed, err)
		}
		if !strings.EqualFold(filepath.Ext(trimmed), ".exe") {
			return "", fmt.Errorf("tailscale binary %q must be a native .exe executable", trimmed)
		}
		if !isExec(trimmed) {
			return "", fmt.Errorf("tailscale binary %q not found or not executable", trimmed)
		}
		return trimmed, nil
	}

	joinWin := func(base string, parts ...string) string {
		b := strings.TrimRight(base, `\/`)
		all := append([]string{b}, parts...)
		return strings.Join(all, `\`)
	}

	var candidates []string
	if pf := strings.TrimSpace(getenv("ProgramFiles")); pf != "" {
		candidates = append(candidates, joinWin(pf, "Tailscale", "tailscale.exe"))
	} else {
		candidates = append(candidates, `C:\Program Files\Tailscale\tailscale.exe`)
	}
	if pf86 := strings.TrimSpace(getenv("ProgramFiles(x86)")); pf86 != "" {
		candidates = append(candidates, joinWin(pf86, "Tailscale", "tailscale.exe"))
	} else {
		candidates = append(candidates, `C:\Program Files (x86)\Tailscale\tailscale.exe`)
	}

	pathVal := getenv("PATH")
	if pathVal == "" {
		pathVal = getenv("Path")
	}
	for _, dir := range strings.Split(pathVal, ";") {
		dir = strings.TrimSpace(strings.Trim(strings.TrimSpace(dir), `"`))
		if dir == "" {
			continue
		}
		if err := fssec.ValidateWindowsPathSyntax(dir); err != nil {
			continue
		}
		candidates = append(candidates, joinWin(dir, "tailscale.exe"))
	}

	seen := make(map[string]struct{}, len(candidates))
	for _, c := range candidates {
		if err := fssec.ValidateWindowsPathSyntax(c); err != nil {
			continue
		}
		key := strings.ToLower(c)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		if isExec(c) {
			return c, nil
		}
	}
	return "", fmt.Errorf("tailscale.exe not found in Program Files or absolute PATH")
}

// FindDaemonBinary locates the `tailscaled` binary for userspace rootless setups.
func FindDaemonBinary(explicit string) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		if strings.ContainsRune(trimmed, filepath.Separator) {
			if !isExecutableFile(trimmed) {
				return "", fmt.Errorf("tailscaled binary %q not found or not executable", trimmed)
			}
			return trimmed, nil
		}
		resolved, err := exec.LookPath(trimmed)
		if err != nil {
			return "", fmt.Errorf("tailscaled binary %q not found in PATH: %w", trimmed, err)
		}
		return resolved, nil
	}
	if resolved, err := exec.LookPath("tailscaled"); err == nil {
		return resolved, nil
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		for _, c := range []string{
			filepath.Join(home, ".local", "bin", "tailscaled"),
			filepath.Join(home, ".hydra", "ts", "bin", "tailscaled"),
		} {
			if isExecutableFile(c) {
				return c, nil
			}
		}
	}
	return "", fmt.Errorf("tailscaled binary not found in PATH or ~/.local/bin")
}

// DefaultRootlessDir returns the default private 0700 directory for rootless Tailscale state/sockets.
func DefaultRootlessDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ".hydra/ts"
	}
	return filepath.Join(home, ".hydra", "ts")
}

// DefaultRootlessSocketPath returns ~/.hydra/ts/tailscaled.sock.
func DefaultRootlessSocketPath() string {
	return filepath.Join(DefaultRootlessDir(), "tailscaled.sock")
}

// DefaultRootlessStatePath returns ~/.hydra/ts/tailscaled.state.
func DefaultRootlessStatePath() string {
	return filepath.Join(DefaultRootlessDir(), "tailscaled.state")
}

// EnsurePrivateDir ensures dir exists as a non-symlink directory owned by the current UID
// with permissions <= 0700. If dir already exists with overly permissive permissions or is
// a symlink, it fails closed rather than silently accepting or masking a shared directory.
func EnsurePrivateDir(dir string) error {
	if err := ValidateSocketPath(dir); err != nil {
		return fmt.Errorf("invalid private directory path: %w", err)
	}
	cleanDir := filepath.Clean(dir)
	info, err := os.Lstat(cleanDir)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("lstat private dir %q: %w", cleanDir, err)
		}
		if mkErr := os.MkdirAll(filepath.Dir(cleanDir), 0o700); mkErr != nil {
			return fmt.Errorf("create parent dir for %q: %w", cleanDir, mkErr)
		}
		if mkErr := os.Mkdir(cleanDir, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
			return fmt.Errorf("create private dir %q: %w", cleanDir, mkErr)
		}
		if chErr := os.Chmod(cleanDir, 0o700); chErr != nil {
			return fmt.Errorf("chmod private dir %q: %w", cleanDir, chErr)
		}
		info, err = os.Lstat(cleanDir)
		if err != nil {
			return fmt.Errorf("lstat created private dir %q: %w", cleanDir, err)
		}
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("private dir %q must not be a symlink", cleanDir)
	}
	if !info.IsDir() {
		return fmt.Errorf("private path %q is not a directory", cleanDir)
	}
	if err := checkOwnerUID(info, cleanDir); err != nil {
		return err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("private dir %q permissions %#o are too permissive (must be <= 0700; run chmod 700 %q)", cleanDir, info.Mode().Perm(), cleanDir)
	}
	return nil
}

// ValidatePrivateStatePath validates a rootless tailscaled state file path inside a 0700 private directory.
func ValidatePrivateStatePath(statePath string) error {
	if err := ValidateSocketPath(statePath); err != nil {
		return fmt.Errorf("invalid tailscale state path: %w", err)
	}
	cleanState := filepath.Clean(statePath)
	parentDir := filepath.Dir(cleanState)
	dirInfo, err := os.Lstat(parentDir)
	if err != nil {
		return fmt.Errorf("lstat tailscale state parent dir %q: %w", parentDir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("tailscale state parent dir %q must not be a symlink", parentDir)
	}
	if !dirInfo.IsDir() {
		return fmt.Errorf("tailscale state parent %q is not a directory", parentDir)
	}
	if err := checkOwnerUID(dirInfo, parentDir); err != nil {
		return err
	}
	if dirInfo.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("tailscale state parent dir %q permissions %#o are too permissive (must be <= 0700)", parentDir, dirInfo.Mode().Perm())
	}
	info, err := os.Lstat(cleanState)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("lstat tailscale state %q: %w", cleanState, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("tailscale state %q must not be a symlink", cleanState)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("tailscale state %q must be a regular file", cleanState)
	}
	if err := checkOwnerUID(info, cleanState); err != nil {
		return err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("tailscale state %q permissions %#o are too permissive (must be <= 0600)", cleanState, info.Mode().Perm())
	}
	return nil
}

// BuildRootlessDaemonArgs constructs the exact static argument list for zero-port userspace
// tailscaled on shared no-sudo Linux hosts. It NEVER includes --socks5-server or
// --outbound-http-proxy-listen (SEC-PR4-3).
func BuildRootlessDaemonArgs(socketPath, statePath string) ([]string, error) {
	if err := ValidatePrivateSocketPath(socketPath, false); err != nil {
		return nil, err
	}
	if err := ValidatePrivateStatePath(statePath); err != nil {
		return nil, err
	}
	return []string{
		"--tun=userspace-networking",
		"--socket=" + filepath.Clean(socketPath),
		"--state=" + filepath.Clean(statePath),
	}, nil
}

// ValidatePrivateSocketPath verifies fail-closed that a rootless Tailscale UDS lives
// inside a private 0700 directory owned by the current UID (non-symlink) and, when the
// socket file exists (or requireSocketExists is true), that it is a non-symlink Unix socket
// owned by the current UID.
func ValidatePrivateSocketPath(socketPath string, requireSocketExists bool) error {
	if err := ValidateSocketPath(socketPath); err != nil {
		return err
	}
	cleanSock := filepath.Clean(socketPath)
	parentDir := filepath.Dir(cleanSock)

	dirInfo, err := os.Lstat(parentDir)
	if err != nil {
		return fmt.Errorf("lstat tailscale socket parent dir %q: %w", parentDir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("tailscale socket parent dir %q must not be a symlink", parentDir)
	}
	if !dirInfo.IsDir() {
		return fmt.Errorf("tailscale socket parent %q is not a directory", parentDir)
	}
	if err := checkOwnerUID(dirInfo, parentDir); err != nil {
		return err
	}
	if dirInfo.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("tailscale socket parent dir %q permissions %#o are too permissive (must be <= 0700)", parentDir, dirInfo.Mode().Perm())
	}

	sockInfo, err := os.Lstat(cleanSock)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && !requireSocketExists {
			return nil
		}
		return fmt.Errorf("lstat tailscale socket %q: %w", cleanSock, err)
	}
	if sockInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("tailscale socket %q must not be a symlink", cleanSock)
	}
	if sockInfo.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("tailscale socket path %q is not a Unix socket", cleanSock)
	}
	if err := checkOwnerUID(sockInfo, cleanSock); err != nil {
		return err
	}
	return nil
}

// Status queries `tailscale status --json` and parses Tailnet status and peers.
func (c *Client) Status(ctx context.Context) (*StatusInfo, error) {
	out, err := c.run(ctx, "status", "--json")
	if err != nil {
		return nil, err
	}
	return ParseStatusJSON(out)
}

// ParseStatusJSON parses raw output of `tailscale status --json`.
func ParseStatusJSON(raw []byte) (*StatusInfo, error) {
	var doc struct {
		BackendState   string   `json:"BackendState"`
		MagicDNSSuffix string   `json:"MagicDNSSuffix"`
		CertDomains    []string `json:"CertDomains"`
		CurrentTailnet *struct {
			MagicDNSEnabled bool   `json:"MagicDNSEnabled"`
			MagicDNSSuffix  string `json:"MagicDNSSuffix"`
		} `json:"CurrentTailnet"`
		Self *rawPeer `json:"Self"`
		Peer map[string]*rawPeer `json:"Peer"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse tailscale status json: %w", err)
	}

	suffix := strings.TrimSuffix(strings.TrimSpace(doc.MagicDNSSuffix), ".")
	magicEnabled := suffix != ""
	if doc.CurrentTailnet != nil {
		magicEnabled = doc.CurrentTailnet.MagicDNSEnabled
		if s := strings.TrimSuffix(strings.TrimSpace(doc.CurrentTailnet.MagicDNSSuffix), "."); s != "" {
			suffix = s
		}
	}

	certs := make([]string, 0, len(doc.CertDomains))
	for _, d := range doc.CertDomains {
		if trimmed := strings.TrimSuffix(strings.TrimSpace(d), "."); trimmed != "" {
			certs = append(certs, trimmed)
		}
	}

	info := &StatusInfo{
		BackendState:    strings.TrimSpace(doc.BackendState),
		Running:         strings.EqualFold(strings.TrimSpace(doc.BackendState), "Running"),
		MagicDNSSuffix:  suffix,
		MagicDNSEnabled: magicEnabled,
		CertDomains:     certs,
		HTTPSEnabled:    len(certs) > 0,
	}
	if doc.Self != nil {
		self := doc.Self.toPeerInfo()
		info.Self = &self
		if info.Running && (self.DNSName != "" || len(self.TailscaleIPs) > 0) {
			info.LoggedIn = true
		}
	}

	if len(doc.Peer) > 0 {
		peers := make([]PeerInfo, 0, len(doc.Peer))
		for _, p := range doc.Peer {
			if p == nil {
				continue
			}
			peers = append(peers, p.toPeerInfo())
		}
		sort.Slice(peers, func(i, j int) bool {
			if peers[i].DNSName != peers[j].DNSName {
				return peers[i].DNSName < peers[j].DNSName
			}
			if peers[i].HostName != peers[j].HostName {
				return peers[i].HostName < peers[j].HostName
			}
			return peers[i].ID < peers[j].ID
		})
		info.Peers = peers
	}
	return info, nil
}

type rawPeer struct {
	ID           string   `json:"ID"`
	HostName     string   `json:"HostName"`
	DNSName      string   `json:"DNSName"`
	TailscaleIPs []string `json:"TailscaleIPs"`
	OS           string   `json:"OS"`
	Online       bool     `json:"Online"`
	Tags         []string `json:"Tags"`
}

func (p *rawPeer) toPeerInfo() PeerInfo {
	ips := make([]string, 0, len(p.TailscaleIPs))
	for _, ip := range p.TailscaleIPs {
		if t := strings.TrimSpace(ip); t != "" {
			ips = append(ips, t)
		}
	}
	tags := make([]string, 0, len(p.Tags))
	for _, tag := range p.Tags {
		if t := strings.TrimSpace(tag); t != "" {
			tags = append(tags, t)
		}
	}
	return PeerInfo{
		ID:           strings.TrimSpace(p.ID),
		HostName:     strings.TrimSpace(p.HostName),
		DNSName:      strings.TrimSuffix(strings.TrimSpace(p.DNSName), "."),
		TailscaleIPs: ips,
		OS:           strings.TrimSpace(p.OS),
		Online:       p.Online,
		Tags:         tags,
	}
}

// ServeStatus queries `tailscale serve status --json` including AllowFunnel detection.
func (c *Client) ServeStatus(ctx context.Context) (*ServeStatusInfo, error) {
	out, err := c.run(ctx, "serve", "status", "--json")
	if err != nil {
		return nil, err
	}
	return ParseServeStatusJSON(out)
}

// ParseServeStatusJSON parses raw output of `tailscale serve status --json`.
func ParseServeStatusJSON(raw []byte) (*ServeStatusInfo, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return &ServeStatusInfo{
			AllowFunnel: map[string]bool{},
			WebTargets:  map[string]string{},
		}, nil
	}
	var doc struct {
		AllowFunnel map[string]bool `json:"AllowFunnel"`
		Web         map[string]struct {
			Handlers map[string]struct {
				Proxy string `json:"Proxy"`
			} `json:"Handlers"`
		} `json:"Web"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return nil, fmt.Errorf("parse tailscale serve status json: %w", err)
	}
	info := &ServeStatusInfo{
		AllowFunnel: make(map[string]bool, len(doc.AllowFunnel)),
		WebTargets:  make(map[string]string),
	}
	for hostPort, enabled := range doc.AllowFunnel {
		info.AllowFunnel[hostPort] = enabled
		if enabled {
			info.FunnelEnabled = true
		}
	}
	for hostPort, webCfg := range doc.Web {
		for mountPath, handler := range webCfg.Handlers {
			if strings.TrimSpace(handler.Proxy) != "" {
				key := hostPort + mountPath
				info.WebTargets[key] = strings.TrimSpace(handler.Proxy)
			}
		}
	}
	return info, nil
}

// ServeHTTPS configures `tailscale serve --bg --https=<httpsPort> <targetURL>`
// strictly targeting a local loopback HTTP upstream and never enabling Funnel.
func (c *Client) ServeHTTPS(ctx context.Context, httpsPort int, targetURL string) error {
	if httpsPort == 0 {
		httpsPort = DefaultHTTPSPort
	}
	if err := ValidatePort(httpsPort); err != nil {
		return err
	}
	cleanTarget, err := validateLoopbackHTTPTarget(targetURL)
	if err != nil {
		return err
	}
	_, err = c.run(ctx, "serve", "--bg", fmt.Sprintf("--https=%d", httpsPort), cleanTarget)
	return err
}

// ServeReset resets all `tailscale serve` handlers on the local node.
func (c *Client) ServeReset(ctx context.Context) error {
	_, err := c.run(ctx, "serve", "reset")
	return err
}

// LoginInteractive runs `tailscale [--socket=<sock>] up` without --auth-key on argv,
// streaming stdout/stderr so the user can complete the interactive OAuth login URL flow.
func (c *Client) LoginInteractive(ctx context.Context, stdout, stderr io.Writer) error {
	bin, err := FindBinary(c.Bin)
	if err != nil {
		return err
	}
	args := make([]string, 0, 2)
	if sock := strings.TrimSpace(c.SocketPath); sock != "" {
		if err := ValidatePrivateSocketPath(sock, true); err != nil {
			return err
		}
		args = append(args, "--socket="+filepath.Clean(sock))
	}
	args = append(args, "up")
	cmd := exec.CommandContext(ctx, bin, args...)
	configureNoWindow(cmd)
	cmd.Env = SanitizedSubprocessEnv(os.Environ())
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("tailscale up failed: %w", err)
	}
	return nil
}

// SanitizedSubprocessEnv returns a copy of base with Hydra/ACtrls secret environment
// variables stripped so third-party CLIs and long-lived daemons never inherit credentials.
func SanitizedSubprocessEnv(base []string) []string {
	out := make([]string, 0, len(base))
	for _, kv := range base {
		idx := strings.IndexByte(kv, '=')
		if idx > 0 {
			switch strings.ToUpper(kv[:idx]) {
			case "HYDRA_PASSWORD",
				"HYDRA_VAULT_PASSPHRASE",
				"HYDRA_ENROLL_TOKEN",
				"HYDRA_RUN_TOKEN",
				"HYDRA_ROOM_TOKEN",
				"ACTRLS_PASSWORD",
				"ACTRLS_VAULT_PASSPHRASE",
				"ACTRLS_ENROLL_TOKEN",
				"ACTRLS_RUN_TOKEN":
				continue
			}
		}
		out = append(out, kv)
	}
	return out
}

func validateLoopbackHTTPTarget(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if err := ValidateArg("serve target", trimmed); err != nil {
		return "", err
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid serve target URL: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "http") {
		return "", fmt.Errorf("serve target URL scheme %q must be http", u.Scheme)
	}
	if u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("serve target URL must be a plain loopback http://host:port URL")
	}
	if u.Path != "" && u.Path != "/" {
		return "", fmt.Errorf("serve target URL must not contain a path")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host != "localhost" {
		addr, parseErr := netip.ParseAddr(host)
		if parseErr != nil || !addr.Unmap().IsLoopback() {
			return "", fmt.Errorf("serve target host %q must be loopback", host)
		}
	}
	if port := u.Port(); port != "" {
		if _, err := ValidatePortString(port); err != nil {
			return "", err
		}
	}
	return strings.TrimRight(trimmed, "/"), nil
}

// GenerateSharedWorkerACL generates a least-privilege Tailscale ACL JSON snippet
// restricting shared rootless Linux worker nodes (workerTag) to outbound TCP access
// solely to hubHost:httpsPort.
func GenerateSharedWorkerACL(hubHost string, httpsPort int, workerTag string) (string, error) {
	cleanHost := strings.TrimSuffix(strings.TrimSpace(hubHost), ".")
	if err := ValidateHost(cleanHost); err != nil {
		return "", fmt.Errorf("invalid hub host for ACL: %w", err)
	}
	if httpsPort == 0 {
		httpsPort = DefaultHTTPSPort
	}
	if err := ValidatePort(httpsPort); err != nil {
		return "", err
	}
	tag := strings.TrimSpace(workerTag)
	if tag == "" {
		tag = DefaultSharedWorkerTag
	}
	if !workerTagRe.MatchString(tag) {
		return "", fmt.Errorf("invalid worker tag %q (expected tag:<name>)", tag)
	}

	type aclRule struct {
		Action string   `json:"action"`
		Proto  string   `json:"proto"`
		Src    []string `json:"src"`
		Dst    []string `json:"dst"`
	}
	doc := struct {
		TagOwners map[string][]string `json:"tagOwners"`
		ACLs      []aclRule           `json:"acls"`
	}{
		TagOwners: map[string][]string{
			tag: {"autogroup:admin"},
		},
		ACLs: []aclRule{
			{
				Action: "accept",
				Proto:  "tcp",
				Src:    []string{tag},
				Dst:    []string{fmt.Sprintf("%s:%d", cleanHost, httpsPort)},
			},
		},
	}

	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", err
	}
	return string(b) + "\n", nil
}

func (c *Client) run(ctx context.Context, subArgs ...string) ([]byte, error) {
	bin, err := FindBinary(c.Bin)
	if err != nil {
		return nil, err
	}
	args := make([]string, 0, len(subArgs)+1)
	if sock := strings.TrimSpace(c.SocketPath); sock != "" {
		if err := ValidatePrivateSocketPath(sock, true); err != nil {
			return nil, err
		}
		args = append(args, "--socket="+filepath.Clean(sock))
	}
	args = append(args, subArgs...)

	cmd := exec.CommandContext(ctx, bin, args...)
	configureNoWindow(cmd)
	cmd.Env = SanitizedSubprocessEnv(os.Environ())
	var stdout, stderr limitedBuffer
	stdout.max = maxCLIOutputBytes
	stderr.max = 64 << 10
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		errMsg := strings.TrimSpace(stderr.String())
		if errMsg != "" {
			return nil, fmt.Errorf("tailscale %s failed: %w: %s", strings.Join(subArgs, " "), err, errMsg)
		}
		return nil, fmt.Errorf("tailscale %s failed: %w", strings.Join(subArgs, " "), err)
	}
	return stdout.Bytes(), nil
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.max > 0 && l.buf.Len() < l.max {
		rem := l.max - l.buf.Len()
		if len(p) > rem {
			_, _ = l.buf.Write(p[:rem])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}

func (l *limitedBuffer) Bytes() []byte  { return l.buf.Bytes() }
func (l *limitedBuffer) String() string { return l.buf.String() }

func isExecutableFile(p string) bool {
	info, err := os.Stat(p)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Ext(p), ".exe")
	}
	return info.Mode().Perm()&0o111 != 0
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}
