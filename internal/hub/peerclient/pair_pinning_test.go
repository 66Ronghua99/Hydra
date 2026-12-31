package peerclient

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newMockECDSABoundPeerServer(t *testing.T, machineID string, edPub ed25519.PublicKey, edPriv ed25519.PrivateKey, hits *atomic.Int32) string {
	t.Helper()
	ecPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey: %v", err)
	}
	spkiDER, err := x509.MarshalPKIXPublicKey(&ecPriv.PublicKey)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	bindExt, err := discovery.BuildPeerIdentityBindingExtension(edPriv, spkiDER)
	if err != nil {
		t.Fatalf("BuildPeerIdentityBindingExtension: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:    big.NewInt(1),
		Subject:         pkix.Name{CommonName: "hydra-peer"},
		NotBefore:       time.Now().Add(-time.Hour),
		NotAfter:        time.Now().Add(24 * time.Hour),
		KeyUsage:        x509.KeyUsageDigitalSignature,
		ExtKeyUsage:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		ExtraExtensions: []pkix.Extension{bindExt},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &ecPriv.PublicKey, ecPriv)
	if err != nil {
		t.Fatalf("x509.CreateCertificate: %v", err)
	}
	tlsCert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: ecPriv}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	tlsLn := tls.NewListener(ln, &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{tlsCert},
	})
	mux := http.NewServeMux()
	mux.HandleFunc("POST /peer/pair", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(protocol.PeerPairResponse{
			MachineID:     machineID,
			Name:          "ECDSA Bound Peer",
			MachinePubKey: crypto.EncodePublicKey(edPub),
			OS:            "linux",
			Arch:          "amd64",
			Version:       "v0.1.1",
		})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(tlsLn) }()
	t.Cleanup(func() { _ = srv.Close() })
	return ln.Addr().String()
}

func TestPairPeerWithExpectedPubKeyEnforcesPreCodeTLSPinning(t *testing.T) {
	ctrlPub, ctrlPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair(ctrl): %v", err)
	}
	router := relay.NewRouter(nil, nil, nil, "http://127.0.0.1:8080")
	mgr, err := NewManager(ManagerOptions{
		DataDir: t.TempDir(),
		Identity: ControllerIdentity{
			ID:           "ctrl-pin-test",
			Name:         "Pin Tester",
			PublicKeyB64: crypto.EncodePublicKey(ctrlPub),
			PrivateKey:   ctrlPriv,
		},
		Router:      router,
		DialTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close()

	// 1. Start an ECDSA P-256 + Hydra OID 1.3.6.1.4.1.61345.1.1 bound peer server.
	peerPub, peerPriv, _ := crypto.GenerateEd25519Keypair()
	wrongPub, _, _ := crypto.GenerateEd25519Keypair()
	var hits atomic.Int32
	peerAddr := newMockECDSABoundPeerServer(t, "m_ecdsa_peer", peerPub, peerPriv, &hits)

	// 2. Malformed expected_pubkey -> ErrInvalidPubKey (HTTP 400) before dialing.
	for _, badPub := range []string{
		"not-base64!!!",
		base64.StdEncoding.EncodeToString([]byte("too-short")),
		base64.RawStdEncoding.EncodeToString(peerPub), // non-canonical (missing '=')
	} {
		if _, err := mgr.PairPeerWithExpectedPubKey(context.Background(), peerAddr, nil, "482917", badPub); !errors.Is(err, ErrInvalidPubKey) {
			t.Fatalf("expected ErrInvalidPubKey for %q, got %v", badPub, err)
		}
		if got := ErrorCodeForPairError(ErrInvalidPubKey); got != "ERR_INVALID_PUBKEY" {
			t.Fatalf("ErrorCodeForPairError(ErrInvalidPubKey) = %q", got)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 /peer/pair hits after invalid pubkey rejections, got %d", hits.Load())
	}

	// 3. Mismatched expected_pubkey -> fails during TLS 1.3 handshake BEFORE sending 6-digit code!
	_, err = mgr.PairPeerWithExpectedPubKey(context.Background(), peerAddr, nil, "482917", crypto.EncodePublicKey(wrongPub))
	if !errors.Is(err, ErrPubKeyMismatch) {
		t.Fatalf("expected ErrPubKeyMismatch for wrong expected_pubkey, got %v", err)
	}
	if got := ErrorCodeForPairError(err); got != "ERR_PUBKEY_MISMATCH" {
		t.Fatalf("ErrorCodeForPairError(mismatch) = %q, want ERR_PUBKEY_MISMATCH", got)
	}
	if hits.Load() != 0 {
		t.Fatalf("CRITICAL: 6-digit pairing code was transmitted despite expected_pubkey mismatch (hits=%d)", hits.Load())
	}
	if peers := mgr.ListPeers(); len(peers) != 0 {
		t.Fatalf("expected 0 persisted peers after mismatch, got %d", len(peers))
	}

	// 4. Matching expected_pubkey against ECDSA-bound cert succeeds cleanly.
	paired, err := mgr.PairPeerWithExpectedPubKey(context.Background(), peerAddr, nil, "482917", crypto.EncodePublicKey(peerPub))
	if err != nil {
		t.Fatalf("expected matching expected_pubkey on ECDSA-bound cert to succeed, got %v", err)
	}
	if paired.MachineID != "m_ecdsa_peer" || paired.MachinePubKey != crypto.EncodePublicKey(peerPub) {
		t.Fatalf("unexpected paired record: %+v", paired)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected exactly 1 /peer/pair hit on matching key, got %d", hits.Load())
	}

	// 5. Also verify matching & mismatched expected_pubkey against real native Ed25519 peer.Server.
	nativeNode := startMiniPeerNode(t, "m_native_ed", "Native Ed25519", "127.0.0.1:0", nil, "")
	codeSt, err := nativeNode.pairing.Generate(5 * time.Minute)
	if err != nil {
		t.Fatalf("GenerateCode: %v", err)
	}
	if _, err := mgr.PairPeerWithExpectedPubKey(context.Background(), nativeNode.server.Addr(), nil, codeSt.Code, crypto.EncodePublicKey(wrongPub)); !errors.Is(err, ErrPubKeyMismatch) {
		t.Fatalf("expected ErrPubKeyMismatch on native Ed25519 peer, got %v", err)
	}
	// The 6-digit code must still be unused/valid because mismatch aborted before HTTP!
	pairedNative, err := mgr.PairPeerWithExpectedPubKey(context.Background(), nativeNode.server.Addr(), nil, codeSt.Code, crypto.EncodePublicKey(nativeNode.machinePub))
	if err != nil {
		t.Fatalf("expected matching expected_pubkey on native Ed25519 peer to succeed after prior TLS rejection, got %v", err)
	}
	if pairedNative.MachineID != "m_native_ed" {
		t.Fatalf("unexpected native paired peer: %+v", pairedNative)
	}
}
