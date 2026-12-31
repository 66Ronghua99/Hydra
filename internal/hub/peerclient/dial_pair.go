package peerclient

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

// PairPeer exchanges a 6-digit pairing code with a remote peer over TLS 1.3,
// verifies leaf certificate channel binding against PeerPairResponse.MachinePubKey,
// persists known_peers.json, and immediately starts the peer's connection worker.
func (m *Manager) PairPeer(ctx context.Context, rawAddr string, extraAddrs []string, rawCode string) (KnownPeerRecord, error) {
	return m.PairPeerWithExpectedPubKey(ctx, rawAddr, extraAddrs, rawCode, "")
}

// PairPeerWithExpectedPubKey behaves like PairPeer, and when rawExpectedPubKey is
// non-empty it strictly validates and pins the peer's Ed25519 machine_pubkey during
// the TLS 1.3 handshake (supporting both native Ed25519 and Hydra-bound ECDSA P-256
// leaf certificates) BEFORE transmitting the 6-digit pairing code.
func (m *Manager) PairPeerWithExpectedPubKey(
	ctx context.Context,
	rawAddr string,
	extraAddrs []string,
	rawCode string,
	rawExpectedPubKey string,
) (KnownPeerRecord, error) {
	normAddr, err := discovery.NormalizePeerAddress(rawAddr, discovery.DefaultPeerPort)
	if err != nil {
		return KnownPeerRecord{}, err
	}
	code := strings.TrimSpace(rawCode)
	if len(code) != 6 || !isSixDigits(code) {
		return KnownPeerRecord{}, ErrInvalidCode
	}

	var expectedPub ed25519.PublicKey
	trimmedExpectedPub := strings.TrimSpace(rawExpectedPubKey)
	if trimmedExpectedPub != "" {
		decoded, err := crypto.DecodePublicKey(trimmedExpectedPub)
		if err != nil || len(decoded) != ed25519.PublicKeySize || crypto.EncodePublicKey(decoded) != trimmedExpectedPub {
			return KnownPeerRecord{}, ErrInvalidPubKey
		}
		expectedPub = decoded
	}

	pairCtx, cancel := context.WithTimeout(ctx, defaultPairTimeout)
	defer cancel()

	var (
		certMu          sync.Mutex
		certPub         ed25519.PublicKey
		certPubMismatch bool
	)
	var tlsCfg *tls.Config
	if len(expectedPub) == ed25519.PublicKeySize {
		pinned := make(ed25519.PublicKey, ed25519.PublicKeySize)
		copy(pinned, expectedPub)
		tlsCfg = &tls.Config{
			MinVersion:         tls.VersionTLS13,
			InsecureSkipVerify: true, // CA verification intentionally replaced by pinned Ed25519/ECDSA-bound leaf cert check.
			VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
				pub, err := discovery.ExtractCertEd25519PubKey(rawCerts)
				if err != nil {
					return err
				}
				if subtle.ConstantTimeCompare(pub, pinned) != 1 {
					certMu.Lock()
					certPubMismatch = true
					certMu.Unlock()
					return ErrPubKeyMismatch
				}
				certMu.Lock()
				certPub = pub
				certMu.Unlock()
				return nil
			},
		}
	} else {
		tlsCfg = discovery.ClientTLSConfigUnpinnedExtract(func(pub ed25519.PublicKey) {
			certMu.Lock()
			certPub = pub
			certMu.Unlock()
		})
	}

	tr := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: m.dialTimeout}).DialContext,
		TLSHandshakeTimeout: m.dialTimeout,
		DisableKeepAlives:   true,
		TLSClientConfig:     tlsCfg,
	}
	defer tr.CloseIdleConnections()

	hc := &http.Client{
		Transport: tr,
		Timeout:   defaultPairTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	reqBody, err := json.Marshal(protocol.PeerPairRequest{
		Code:             code,
		ControllerID:     m.identity.ID,
		ControllerName:   m.identity.Name,
		ControllerPubKey: m.identity.PublicKeyB64,
	})
	if err != nil {
		return KnownPeerRecord{}, err
	}
	req, err := http.NewRequestWithContext(pairCtx, http.MethodPost, "https://"+normAddr+"/peer/pair", bytes.NewReader(reqBody))
	if err != nil {
		return KnownPeerRecord{}, fmt.Errorf("%w: %v", ErrInvalidAddress, err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := hc.Do(req)
	if err != nil {
		certMu.Lock()
		mismatch := certPubMismatch
		certMu.Unlock()
		if mismatch || errors.Is(err, ErrPubKeyMismatch) {
			return KnownPeerRecord{}, fmt.Errorf("%w: %v", ErrPubKeyMismatch, err)
		}
		return KnownPeerRecord{}, fmt.Errorf("%w: %v", ErrPeerUnreachable, err)
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxPairResponseBodyBytes+1))
	if err != nil || len(rawResp) > maxPairResponseBodyBytes {
		return KnownPeerRecord{}, fmt.Errorf("%w: invalid response", ErrPeerUnreachable)
	}
	if resp.StatusCode != http.StatusOK {
		return KnownPeerRecord{}, mapPairHTTPError(resp.StatusCode, rawResp)
	}

	var pairResp protocol.PeerPairResponse
	if err := json.Unmarshal(rawResp, &pairResp); err != nil {
		return KnownPeerRecord{}, fmt.Errorf("%w: decode pair response: %v", ErrPeerUnreachable, err)
	}
	pairResp.MachineID = strings.TrimSpace(pairResp.MachineID)
	pairResp.MachinePubKey = strings.TrimSpace(pairResp.MachinePubKey)
	if pairResp.MachineID == "" || pairResp.MachinePubKey == "" {
		return KnownPeerRecord{}, fmt.Errorf("%w: incomplete pair response", ErrPeerUnreachable)
	}

	reportedPub, err := crypto.DecodePublicKey(pairResp.MachinePubKey)
	if err != nil {
		return KnownPeerRecord{}, fmt.Errorf("%w: invalid machine_pubkey", ErrPeerUnreachable)
	}
	certMu.Lock()
	actualCertPub := certPub
	certMu.Unlock()
	if len(actualCertPub) != ed25519.PublicKeySize || subtle.ConstantTimeCompare(reportedPub, actualCertPub) != 1 {
		if len(expectedPub) == ed25519.PublicKeySize {
			return KnownPeerRecord{}, fmt.Errorf("%w: %v", ErrPubKeyMismatch, discovery.ErrCertPubKeyMismatch)
		}
		return KnownPeerRecord{}, fmt.Errorf("%w: %v", ErrPeerUnreachable, discovery.ErrCertPubKeyMismatch)
	}
	if len(expectedPub) == ed25519.PublicKeySize && subtle.ConstantTimeCompare(reportedPub, expectedPub) != 1 {
		return KnownPeerRecord{}, fmt.Errorf("%w: reported machine_pubkey mismatch", ErrPubKeyMismatch)
	}

	// If pairing targeted our own local node, return the local record without duplicating in known_peers.json.
	if localID := m.SelfMachineID(); localID != "" && pairResp.MachineID == localID {
		if rec, ok := m.getLocalPeerSnapshot(); ok {
			return rec, nil
		}
	}

	allAddrs := append([]string{normAddr}, extraAddrs...)
	saved, _, err := m.store.Upsert(KnownPeerRecord{
		MachineID:     pairResp.MachineID,
		Name:          pairResp.Name,
		MachinePubKey: crypto.EncodePublicKey(reportedPub),
		OS:            pairResp.OS,
		Arch:          pairResp.Arch,
		Version:       pairResp.Version,
		Addresses:     allAddrs,
		PairedAt:      time.Now().Unix(),
	})
	if err != nil {
		return KnownPeerRecord{}, err
	}

	m.startOrRestartWorker(saved.MachineID)
	m.waitForPeerOnline(pairCtx, saved.MachineID, 2*time.Second)
	m.broadcastPeersUpdated()
	return m.enrichRecord(saved), nil
}

// waitForPeerOnline waits briefly (best-effort) for a newly paired peer's
// outbound /ws/peer connection to register in relay.Router so the UI's
// immediate post-pair RPCs succeed without a transient 503 offline flash.
func (m *Manager) waitForPeerOnline(ctx context.Context, machineID string, maxWait time.Duration) {
	m.mu.RLock()
	active := m.started && !m.closed
	rootCtx := m.rootCtx
	m.mu.RUnlock()
	if !active || maxWait <= 0 {
		return
	}
	waitCtx, cancel := context.WithTimeout(ctx, maxWait)
	defer cancel()
	var rootDone <-chan struct{}
	if rootCtx != nil {
		rootDone = rootCtx.Done()
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, online := m.router.ListMachineRuntimeMeta()[machineID]; online {
			return
		}
		select {
		case <-waitCtx.Done():
			return
		case <-rootDone:
			return
		case <-ticker.C:
		}
	}
}

// ErrorCodeForPairError maps PairPeer errors to their frozen REST API error codes.
func ErrorCodeForPairError(err error) string {
	switch {
	case errors.Is(err, ErrInvalidAddress):
		return "ERR_INVALID_ADDRESS"
	case errors.Is(err, ErrInvalidCode):
		return "ERR_INVALID_CODE"
	case errors.Is(err, ErrInvalidPubKey):
		return "ERR_INVALID_PUBKEY"
	case errors.Is(err, ErrPubKeyMismatch):
		return "ERR_PUBKEY_MISMATCH"
	case errors.Is(err, ErrCodeExpired):
		return "ERR_CODE_EXPIRED"
	case errors.Is(err, ErrPairingLocked):
		return "ERR_PAIRING_LOCKED"
	case errors.Is(err, ErrRateLimited):
		return "ERR_RATE_LIMITED"
	default:
		return "ERR_PEER_UNREACHABLE"
	}
}

func (m *Manager) dialAndAuthPeerWS(
	ctx context.Context,
	addr string,
	expectedMachineID string,
	expectedPubKey ed25519.PublicKey,
) (*websocket.Conn, protocol.PeerAuthOK, error) {
	tr := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: m.dialTimeout}).DialContext,
		TLSHandshakeTimeout: m.dialTimeout,
		TLSClientConfig:     discovery.ClientTLSConfigForPubKey(expectedPubKey),
	}
	defer tr.CloseIdleConnections()
	hc := &http.Client{Transport: tr}

	dialCtx, dialCancel := context.WithTimeout(ctx, m.dialTimeout)
	conn, _, err := websocket.Dial(dialCtx, "wss://"+addr+"/ws/peer", &websocket.DialOptions{
		HTTPClient:      hc,
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	dialCancel()
	if err != nil {
		return nil, protocol.PeerAuthOK{}, err
	}

	hsCtx, hsCancel := context.WithTimeout(ctx, wsPeerHandshakeTimeout)
	defer hsCancel()

	_, rawChal, err := conn.Read(hsCtx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, fmt.Errorf("read peer challenge: %w", err)
	}
	chalObservedAt := m.now()
	var chalFrame protocol.WireFrame
	if err := json.Unmarshal(rawChal, &chalFrame); err != nil || chalFrame.Type != protocol.FrameTypeAuthChallenge {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, errors.New("unexpected peer challenge frame")
	}
	var chal protocol.PeerAuthChallenge
	if err := json.Unmarshal(chalFrame.Payload, &chal); err != nil || chal.Nonce == "" || chal.Timestamp == 0 {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, errors.New("invalid peer challenge payload")
	}
	if expectedMachineID != "" && chal.MachineID != expectedMachineID {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, fmt.Errorf("peer machine_id mismatch: got %q want %q", chal.MachineID, expectedMachineID)
	}

	msg := protocol.PeerAuthChallengeMessage(chal.MachineID, m.identity.ID, chal.Nonce, chal.Timestamp)
	sig := crypto.SignBytes(m.identity.PrivateKey, msg)
	respPayload, err := json.Marshal(protocol.PeerAuthResponse{
		ControllerID: m.identity.ID,
		Nonce:        chal.Nonce,
		Timestamp:    chal.Timestamp,
		Signature:    sig,
	})
	if err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, err
	}
	respFrame, err := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeAuthResponse,
		Payload: respPayload,
	})
	if err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, err
	}
	if err := conn.Write(hsCtx, websocket.MessageText, respFrame); err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, fmt.Errorf("write peer auth response: %w", err)
	}

	_, rawOK, err := conn.Read(hsCtx)
	if err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, fmt.Errorf("read peer auth_ok: %w", err)
	}
	var okFrame protocol.WireFrame
	if err := json.Unmarshal(rawOK, &okFrame); err != nil || okFrame.Type != protocol.FrameTypeAuthOK {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, errors.New("peer auth rejected")
	}
	var okPayload protocol.PeerAuthOK
	if err := json.Unmarshal(okFrame.Payload, &okPayload); err != nil {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, fmt.Errorf("decode peer auth_ok: %w", err)
	}
	if expectedMachineID != "" && okPayload.MachineID != expectedMachineID {
		_ = conn.CloseNow()
		return nil, protocol.PeerAuthOK{}, errors.New("peer auth_ok machine_id mismatch")
	}
	m.recordPeerClockOffset(okPayload.MachineID, chal.Timestamp, chalObservedAt)
	return conn, okPayload, nil
}

func mapPairHTTPError(status int, rawBody []byte) error {
	var errObj struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rawBody, &errObj)
	code := strings.ToUpper(strings.TrimSpace(errObj.Code))
	msgLower := strings.ToLower(strings.TrimSpace(errObj.Error))

	switch {
	case code == "ERR_RATE_LIMITED":
		return ErrRateLimited
	case code == "ERR_PAIRING_LOCKED" || status == http.StatusTooManyRequests:
		if strings.Contains(msgLower, "rate limit") {
			return ErrRateLimited
		}
		return ErrPairingLocked
	case status == http.StatusForbidden:
		if strings.Contains(msgLower, "expired") {
			return ErrCodeExpired
		}
		return ErrInvalidCode
	default:
		if errObj.Error != "" {
			return fmt.Errorf("%w: %s", ErrPeerUnreachable, errObj.Error)
		}
		return fmt.Errorf("%w: HTTP %d", ErrPeerUnreachable, status)
	}
}

func isSixDigits(s string) bool {
	if len(s) != 6 {
		return false
	}
	for i := 0; i < 6; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
