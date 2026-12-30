package discovery

import (
	"context"
	"crypto/ed25519"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	defaultProbeTimeout   = 1500 * time.Millisecond
	maxPeerInfoBodyBytes  = 16 << 10 // 16 KiB
)

// ProbePeerInfo connects over TLS 1.3 to GET https://<addr>/peer/info, verifies
// that the leaf Ed25519 certificate matches PeerInfoResponse.MachinePubKey, and
// returns the normalized address and peer metadata.
func ProbePeerInfo(ctx context.Context, rawAddr string, timeout time.Duration) (protocol.PeerInfoResponse, string, error) {
	normAddr, err := NormalizePeerAddress(rawAddr, DefaultPeerPort)
	if err != nil {
		return protocol.PeerInfoResponse{}, "", err
	}
	if timeout <= 0 {
		timeout = defaultProbeTimeout
	}

	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var (
		certMu  sync.Mutex
		certPub ed25519.PublicKey
	)
	tr := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout: timeout,
		}).DialContext,
		TLSHandshakeTimeout: timeout,
		DisableKeepAlives:   true,
		TLSClientConfig: ClientTLSConfigUnpinnedExtract(func(pub ed25519.PublicKey) {
			certMu.Lock()
			certPub = pub
			certMu.Unlock()
		}),
	}
	defer tr.CloseIdleConnections()

	hc := &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, "https://"+normAddr+"/peer/info", nil)
	if err != nil {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: %v", ErrInvalidAddress, err)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: %v", ErrPeerUnreachable, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return protocol.PeerInfoResponse{}, normAddr, ErrNotDiscoverable
	}
	if resp.StatusCode != http.StatusOK {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: HTTP %d", ErrPeerUnreachable, resp.StatusCode)
	}

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxPeerInfoBodyBytes+1))
	if err != nil || len(rawBody) > maxPeerInfoBodyBytes {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: invalid response size", ErrPeerUnreachable)
	}

	var info protocol.PeerInfoResponse
	if err := json.Unmarshal(rawBody, &info); err != nil {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: decode peer info: %v", ErrPeerUnreachable, err)
	}
	info.MachineID = strings.TrimSpace(info.MachineID)
	info.MachinePubKey = strings.TrimSpace(info.MachinePubKey)
	if info.MachineID == "" || info.MachinePubKey == "" {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: incomplete peer info", ErrPeerUnreachable)
	}

	reportedPub, err := crypto.DecodePublicKey(info.MachinePubKey)
	if err != nil {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: invalid machine_pubkey", ErrPeerUnreachable)
	}
	certMu.Lock()
	actualCertPub := certPub
	certMu.Unlock()
	if len(actualCertPub) != ed25519.PublicKeySize || subtle.ConstantTimeCompare(reportedPub, actualCertPub) != 1 {
		return protocol.PeerInfoResponse{}, normAddr, fmt.Errorf("%w: %v", ErrPeerUnreachable, ErrCertPubKeyMismatch)
	}
	info.MachinePubKey = crypto.EncodePublicKey(reportedPub)
	return info, normAddr, nil
}
