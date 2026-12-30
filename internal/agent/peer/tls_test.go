package peer

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
)

func TestSelfSignedTLSAndVerifyPeerCertPubKey(t *testing.T) {
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	otherPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair other: %v", err)
	}

	srvTLS, err := BuildServerTLSConfig("m_tls_test", priv)
	if err != nil {
		t.Fatalf("BuildServerTLSConfig: %v", err)
	}
	if srvTLS.MinVersion != tls.VersionTLS13 {
		t.Fatalf("expected TLS 1.3 minimum, got %x", srvTLS.MinVersion)
	}

	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	ln := tls.NewListener(rawLn, srvTLS)
	defer ln.Close()

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = conn.Write([]byte("ok"))
			}(c)
		}
	}()

	// 1. Pinned correct pubkey succeeds.
	conn, err := tls.Dial("tcp", rawLn.Addr().String(), discovery.ClientTLSConfigForPubKey(pub))
	if err != nil {
		t.Fatalf("tls.Dial with matching pubkey failed: %v", err)
	}
	body, err := io.ReadAll(conn)
	_ = conn.Close()
	if err != nil || string(body) != "ok" {
		t.Fatalf("expected ok over pinned TLS, got (%q, %v)", string(body), err)
	}

	// 2. Mismatched pubkey (MITM protection) fails handshake.
	badConn, err := tls.Dial("tcp", rawLn.Addr().String(), discovery.ClientTLSConfigForPubKey(otherPub))
	if err == nil {
		_ = badConn.Close()
		t.Fatalf("expected TLS handshake to fail when machine_pubkey does not match")
	}
}

func TestVerifyPeerCertPubKeyRejectsForgedAndInvalidCerts(t *testing.T) {
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}

	// Empty certs.
	if err := discovery.VerifyPeerCertPubKey(nil, pub); err == nil {
		t.Fatalf("expected error for empty rawCerts")
	}
	// Invalid expected pubkey length.
	cert, err := NewSelfSignedCertificate("m_valid", priv)
	if err != nil {
		t.Fatalf("NewSelfSignedCertificate: %v", err)
	}
	if err := discovery.VerifyPeerCertPubKey(cert.Certificate, ed25519.PublicKey("short")); err == nil {
		t.Fatalf("expected error for invalid expectedPubKey length")
	}
	// Corrupt DER bytes.
	if err := discovery.VerifyPeerCertPubKey([][]byte{[]byte("not-a-cert")}, pub); err == nil {
		t.Fatalf("expected error for malformed certificate")
	}

	// Expired Ed25519 cert must be rejected.
	expiredTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(42),
		Subject:      pkix.Name{CommonName: "expired"},
		NotBefore:    time.Now().Add(-2 * time.Hour),
		NotAfter:     time.Now().Add(-1 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
	}
	expiredDER, err := x509.CreateCertificate(rand.Reader, expiredTmpl, expiredTmpl, pub, priv)
	if err != nil {
		t.Fatalf("create expired cert: %v", err)
	}
	if err := discovery.VerifyPeerCertPubKey([][]byte{expiredDER}, pub); err == nil {
		t.Fatalf("expected expired certificate to be rejected")
	}

	// Non-Ed25519 (ECDSA) cert must be rejected.
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey: %v", err)
	}
	ecTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(43),
		Subject:      pkix.Name{CommonName: "ecdsa"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
	}
	ecDER, err := x509.CreateCertificate(rand.Reader, ecTmpl, ecTmpl, &ecKey.PublicKey, ecKey)
	if err != nil {
		t.Fatalf("create ecdsa cert: %v", err)
	}
	if err := discovery.VerifyPeerCertPubKey([][]byte{ecDER}, pub); err == nil {
		t.Fatalf("expected non-Ed25519 certificate to be rejected")
	}

	// Self-signature forgery (subject pubkey = victim pub, signed by attacker priv) must be rejected.
	_, attackerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair attacker: %v", err)
	}
	forgedTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(44),
		Subject:      pkix.Name{CommonName: "forged"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
	}
	forgedDER, err := x509.CreateCertificate(rand.Reader, forgedTmpl, forgedTmpl, pub, attackerPriv)
	if err != nil {
		t.Fatalf("create forged cert: %v", err)
	}
	if err := discovery.VerifyPeerCertPubKey([][]byte{forgedDER}, pub); err == nil {
		t.Fatalf("expected forged self-signature certificate to be rejected")
	}
}
