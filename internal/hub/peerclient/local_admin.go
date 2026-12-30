package peerclient

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	localAdminTimeout       = 5 * time.Second
	maxLocalAdminBodyBytes  = 128 << 10 // 128 KiB
	maxAdminTokenFileBytes  = 4 << 10   // 4 KiB
	adminBearerTokenHexLen  = 64
	adminSocketFileName     = "peer-admin.sock"
	adminTokenFileName      = "peer-admin.json"
)

// LocalAdminError captures structured HTTP errors returned by peer-admin.sock.
type LocalAdminError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *LocalAdminError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("%s: %s", e.Code, e.Message)
	}
	return e.Message
}

// LocalAdminClient talks to the local agent-server's management endpoint over
// either a Unix domain socket (peer-admin.sock) or a loopback HTTP endpoint
// authenticated by an atomic 0600 bearer-token file (peer-admin.json, Windows parity).
type LocalAdminClient struct {
	sockPath      string
	tokenFilePath string
	hc            *http.Client
}

// NewLocalAdminClient constructs a UDS HTTP client targeting sockPath.
func NewLocalAdminClient(sockPath string) *LocalAdminClient {
	sp := strings.TrimSpace(sockPath)
	return &LocalAdminClient{
		sockPath: sp,
		hc: &http.Client{
			Timeout: localAdminTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					if sp == "" {
						return nil, errors.New("local peer admin socket path not configured")
					}
					var d net.Dialer
					return d.DialContext(ctx, "unix", sp)
				},
			},
		},
	}
}

// NewLocalAdminTokenClient constructs a loopback HTTP + Bearer token client that
// dynamically reads <config-dir>/peer-admin.json on each request so agent-server
// restarts with new ephemeral loopback ports and tokens recover automatically.
func NewLocalAdminTokenClient(tokenFilePath string) *LocalAdminClient {
	tf := strings.TrimSpace(tokenFilePath)
	return &LocalAdminClient{
		tokenFilePath: tf,
		hc: &http.Client{
			Timeout: localAdminTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
			Transport: &http.Transport{
				DisableKeepAlives: true,
			},
		},
	}
}

// DefaultLocalAdminEndpoint returns the canonical local peer-admin endpoint
// path for agentConfigDir (peer-admin.json on Windows, peer-admin.sock on Unix).
func DefaultLocalAdminEndpoint(agentConfigDir string) string {
	dir := strings.TrimSpace(agentConfigDir)
	if dir == "" {
		return ""
	}
	if runtime.GOOS == "windows" {
		return filepath.Join(dir, adminTokenFileName)
	}
	return filepath.Join(dir, adminSocketFileName)
}

// NewLocalAdminClientForEndpoint picks token-file mode when endpoint ends with
// ".json" and UDS mode otherwise.
func NewLocalAdminClientForEndpoint(endpoint string) *LocalAdminClient {
	trimmed := strings.TrimSpace(endpoint)
	if strings.HasSuffix(strings.ToLower(trimmed), ".json") {
		return NewLocalAdminTokenClient(trimmed)
	}
	return NewLocalAdminClient(trimmed)
}

// SockPath returns the configured peer-admin.sock path (empty in token-file mode).
func (c *LocalAdminClient) SockPath() string {
	if c == nil {
		return ""
	}
	return c.sockPath
}

// TokenFilePath returns the configured peer-admin.json path (empty in UDS mode).
func (c *LocalAdminClient) TokenFilePath() string {
	if c == nil {
		return ""
	}
	return c.tokenFilePath
}

// AuthorizeLocal calls POST /admin/authorize-local to grant zero-code local trust.
func (c *LocalAdminClient) AuthorizeLocal(ctx context.Context, ctrlID, ctrlName, ctrlPubB64 string) (protocol.PeerPairResponse, error) {
	var out protocol.PeerPairResponse
	err := c.doJSON(ctx, http.MethodPost, "/admin/authorize-local", protocol.PeerAuthorizeLocalRequest{
		ControllerID:     ctrlID,
		ControllerName:   ctrlName,
		ControllerPubKey: ctrlPubB64,
	}, &out)
	return out, err
}

// Status calls GET /admin/status on the local agent-server.
func (c *LocalAdminClient) Status(ctx context.Context) (protocol.PeerStatusResponse, error) {
	var out protocol.PeerStatusResponse
	err := c.doJSON(ctx, http.MethodGet, "/admin/status", nil, &out)
	return out, err
}

// PairingCode calls GET /admin/pairing-code on the local agent-server.
func (c *LocalAdminClient) PairingCode(ctx context.Context) (protocol.PairingCodeState, error) {
	var out protocol.PairingCodeState
	err := c.doJSON(ctx, http.MethodGet, "/admin/pairing-code", nil, &out)
	return out, err
}

// GeneratePairingCode calls POST /admin/pairing-code with an optional TTL in seconds.
func (c *LocalAdminClient) GeneratePairingCode(ctx context.Context, ttlSeconds int) (protocol.PairingCodeState, error) {
	var out protocol.PairingCodeState
	var body any
	if ttlSeconds > 0 {
		body = map[string]int{"ttl_seconds": ttlSeconds}
	}
	err := c.doJSON(ctx, http.MethodPost, "/admin/pairing-code", body, &out)
	return out, err
}

// CancelPairingCode calls POST /admin/pairing-code/cancel.
func (c *LocalAdminClient) CancelPairingCode(ctx context.Context) error {
	return c.doJSON(ctx, http.MethodPost, "/admin/pairing-code/cancel", nil, nil)
}

// SetDiscoverable calls PUT /admin/discoverable.
func (c *LocalAdminClient) SetDiscoverable(ctx context.Context, enabled bool) (bool, error) {
	var out struct {
		Discoverable bool `json:"discoverable"`
	}
	err := c.doJSON(ctx, http.MethodPut, "/admin/discoverable", map[string]bool{"discoverable": enabled}, &out)
	return out.Discoverable, err
}

// ListControllers calls GET /admin/controllers.
func (c *LocalAdminClient) ListControllers(ctx context.Context) ([]protocol.TrustedControllerRecord, error) {
	var out struct {
		Controllers []protocol.TrustedControllerRecord `json:"controllers"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/admin/controllers", nil, &out); err != nil {
		return nil, err
	}
	if out.Controllers == nil {
		return []protocol.TrustedControllerRecord{}, nil
	}
	return out.Controllers, nil
}

// RevokeController calls DELETE /admin/controllers/{id} and returns the count of disconnected sessions.
func (c *LocalAdminClient) RevokeController(ctx context.Context, controllerID string) (int, error) {
	var out struct {
		Revoked      bool `json:"revoked"`
		Disconnected int  `json:"disconnected"`
	}
	err := c.doJSON(ctx, http.MethodDelete, "/admin/controllers/"+url.PathEscape(strings.TrimSpace(controllerID)), nil, &out)
	return out.Disconnected, err
}

func (c *LocalAdminClient) doJSON(ctx context.Context, method, path string, reqBody any, respOut any) error {
	if c == nil || c.hc == nil {
		return errors.New("local peer admin client not configured")
	}
	var rdr io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(raw)
	}
	targetURL := "http://unix" + path
	var bearerToken string
	if c.tokenFilePath != "" {
		addr, tok, err := readLocalAdminTokenFile(c.tokenFilePath)
		if err != nil {
			return err
		}
		targetURL = "http://" + addr + path
		bearerToken = tok
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, rdr)
	if err != nil {
		return err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxLocalAdminBodyBytes))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		var errBody struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		_ = json.Unmarshal(rawResp, &errBody)
		msg := strings.TrimSpace(errBody.Error)
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return &LocalAdminError{
			StatusCode: resp.StatusCode,
			Code:       strings.TrimSpace(errBody.Code),
			Message:    msg,
		}
	}
	if respOut != nil && len(bytes.TrimSpace(rawResp)) > 0 {
		return json.Unmarshal(rawResp, respOut)
	}
	return nil
}

// DeriveLoopbackPeerAddr converts a Peer Server listen address (e.g., ":7331",
// "0.0.0.0:7331", "[::]:7331", "127.0.0.1:54321") into a dialable loopback address.
func DeriveLoopbackPeerAddr(listenAddr string) string {
	host, port, err := net.SplitHostPort(strings.TrimSpace(listenAddr))
	if err != nil || strings.TrimSpace(port) == "" {
		return "127.0.0.1:7331"
	}
	switch strings.TrimSpace(host) {
	case "", "0.0.0.0":
		return net.JoinHostPort("127.0.0.1", port)
	case "::":
		return net.JoinHostPort("::1", port)
	default:
		return net.JoinHostPort(host, port)
	}
}

// FormatLocalEndpoints formats Tailscale DNS/IPs and LAN IPs with the local peer port.
func FormatLocalEndpoints(status protocol.PeerStatusResponse) []string {
	return discovery.FormatPeerEndpoints(status.PeerListen, status.TailscaleDNS, status.TailscaleIPs, status.LANAddresses)
}

func readLocalAdminTokenFile(tokenFilePath string) (string, string, error) {
	return ReadLoopbackBearerTokenFile(tokenFilePath)
}

// ReadLoopbackBearerTokenFile securely reads a 0600 JSON loopback bearer token
// file (`{"addr":"127.0.0.1:<port>","token":"<64-hex>"}`), enforcing anti-symlink
// TOCTOU (`Lstat` + `Open` + `os.SameFile`), bounded size, strict Unix 0600 perms,
// loopback IP + non-zero port, and 64-char hex token validation, zeroing raw bytes.
func ReadLoopbackBearerTokenFile(tokenFilePath string) (string, string, error) {
	linfo, err := os.Lstat(tokenFilePath)
	if err != nil {
		return "", "", err
	}
	if fssec.IsReparseOrSymlink(linfo) || !linfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("refusing to read non-regular or symlink token file %q", tokenFilePath)
	}
	f, err := os.Open(tokenFilePath)
	if err != nil {
		return "", "", err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return "", "", err
	}
	if !os.SameFile(linfo, finfo) || !finfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("token file changed during open %q", tokenFilePath)
	}
	if runtime.GOOS != "windows" && finfo.Mode().Perm()&0o077 != 0 {
		return "", "", fmt.Errorf("token file %q has insecure permissions %04o", tokenFilePath, finfo.Mode().Perm())
	}
	if finfo.Size() <= 0 || finfo.Size() > maxAdminTokenFileBytes {
		return "", "", fmt.Errorf("invalid token file size: %d", finfo.Size())
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxAdminTokenFileBytes+1))
	defer clear(raw)
	if err != nil {
		return "", "", err
	}
	if len(raw) == 0 || len(raw) > maxAdminTokenFileBytes {
		return "", "", fmt.Errorf("invalid token file byte length: %d", len(raw))
	}
	var rec struct {
		Addr  string `json:"addr"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return "", "", fmt.Errorf("decode token file: %w", err)
	}
	ap, err := netip.ParseAddrPort(strings.TrimSpace(rec.Addr))
	if err != nil || !ap.Addr().Unmap().IsLoopback() || ap.Port() == 0 {
		return "", "", fmt.Errorf("token file contains non-loopback or invalid address %q", rec.Addr)
	}
	tok := strings.TrimSpace(rec.Token)
	if len(tok) != adminBearerTokenHexLen {
		return "", "", errors.New("token file contains invalid token length")
	}
	if _, err := hex.DecodeString(tok); err != nil {
		return "", "", errors.New("token file contains non-hex token")
	}
	return ap.String(), tok, nil
}
