package peer

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"
)

const (
	peerCertValidity   = 10 * 365 * 24 * time.Hour
	peerCertSkewBuffer = 5 * time.Minute
)

// NewSelfSignedCertificate creates an in-memory self-signed X.509 certificate
// backed directly by the node's Ed25519 machine.key private key. No CA or
// user-managed certificate files are required.
func NewSelfSignedCertificate(machineID string, privKey ed25519.PrivateKey) (tls.Certificate, error) {
	if len(privKey) != ed25519.PrivateKeySize {
		return tls.Certificate{}, fmt.Errorf("invalid ed25519 machine private key length: %d", len(privKey))
	}
	pub, ok := privKey.Public().(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return tls.Certificate{}, errors.New("failed to derive ed25519 public key")
	}

	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("generate certificate serial: %w", err)
	}
	if serial.Sign() <= 0 {
		serial = big.NewInt(1)
	}

	cn := "hydra-peer"
	if trimmed := strings.TrimSpace(machineID); trimmed != "" {
		cn = "hydra-peer-" + trimmed
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   cn,
			Organization: []string{"Hydra P2P"},
		},
		NotBefore:             now.Add(-peerCertSkewBuffer),
		NotAfter:              now.Add(peerCertValidity),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, privKey)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("create self-signed peer cert: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("parse self-signed peer cert: %w", err)
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  privKey,
		Leaf:        leaf,
	}, nil
}

// BuildServerTLSConfig returns a TLS 1.3 server configuration authenticated by
// the node's Ed25519 machine.key self-signed certificate.
func BuildServerTLSConfig(machineID string, privKey ed25519.PrivateKey) (*tls.Config, error) {
	cert, err := NewSelfSignedCertificate(machineID, privKey)
	if err != nil {
		return nil, err
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{cert},
	}, nil
}

// ExtractCertEd25519PubKey parses the leaf TLS certificate, verifies its
// validity window and self-signature, and returns its Ed25519 public key.
func ExtractCertEd25519PubKey(rawCerts [][]byte) (ed25519.PublicKey, error) {
	if len(rawCerts) == 0 {
		return nil, errors.New("peer presented no TLS certificate")
	}
	cert, err := x509.ParseCertificate(rawCerts[0])
	if err != nil {
		return nil, fmt.Errorf("parse peer TLS certificate: %w", err)
	}
	now := time.Now().UTC()
	if now.Before(cert.NotBefore) || now.After(cert.NotAfter) {
		return nil, errors.New("peer TLS certificate is expired or not yet valid")
	}
	pub, ok := cert.PublicKey.(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return nil, errors.New("peer TLS certificate does not carry an Ed25519 public key")
	}
	if err := cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature); err != nil {
		return nil, fmt.Errorf("peer TLS certificate self-signature invalid: %w", err)
	}
	cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
	copy(cp, pub)
	return cp, nil
}

// VerifyPeerCertPubKey verifies that the peer's leaf TLS certificate carries an
// authentic, valid Ed25519 public key equal to expectedPubKey (MITM protection).
func VerifyPeerCertPubKey(rawCerts [][]byte, expectedPubKey ed25519.PublicKey) error {
	if len(expectedPubKey) != ed25519.PublicKeySize {
		return fmt.Errorf("invalid expected ed25519 public key length: %d", len(expectedPubKey))
	}
	actualPub, err := ExtractCertEd25519PubKey(rawCerts)
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(actualPub, expectedPubKey) != 1 {
		return errors.New("peer TLS certificate public key mismatch (possible MITM)")
	}
	return nil
}

// ClientTLSConfigForPubKey returns a TLS 1.3 client configuration that pins
// the remote peer's Ed25519 machine_pubkey via VerifyPeerCertPubKey.
func ClientTLSConfigForPubKey(expectedPubKey ed25519.PublicKey) *tls.Config {
	pinned := make(ed25519.PublicKey, len(expectedPubKey))
	copy(pinned, expectedPubKey)
	return &tls.Config{
		MinVersion:         tls.VersionTLS13,
		InsecureSkipVerify: true, // CA verification intentionally replaced by VerifyPeerCertPubKey pinning.
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			return VerifyPeerCertPubKey(rawCerts, pinned)
		},
	}
}
