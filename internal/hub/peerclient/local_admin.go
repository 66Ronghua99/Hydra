package peerclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	localAdminTimeout      = 5 * time.Second
	maxLocalAdminBodyBytes = 128 << 10 // 128 KiB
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

// LocalAdminClient talks to the local agent-server's peer-admin.sock Unix socket.
type LocalAdminClient struct {
	sockPath string
	hc       *http.Client
}

// NewLocalAdminClient constructs a UDS HTTP client targeting sockPath.
func NewLocalAdminClient(sockPath string) *LocalAdminClient {
	sp := strings.TrimSpace(sockPath)
	return &LocalAdminClient{
		sockPath: sp,
		hc: &http.Client{
			Timeout: localAdminTimeout,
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

// SockPath returns the configured peer-admin.sock path.
func (c *LocalAdminClient) SockPath() string {
	if c == nil {
		return ""
	}
	return c.sockPath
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
	req, err := http.NewRequestWithContext(ctx, method, "http://unix"+path, rdr)
	if err != nil {
		return err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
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
