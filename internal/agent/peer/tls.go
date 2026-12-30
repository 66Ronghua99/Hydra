package peer

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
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

// ExtractCertEd25519PubKey delegates to discovery.ExtractCertEd25519PubKey.
func ExtractCertEd25519PubKey(rawCerts [][]byte) (ed25519.PublicKey, error) {
	return discovery.ExtractCertEd25519PubKey(rawCerts)
}

// VerifyPeerCertPubKey delegates to discovery.VerifyPeerCertPubKey.
func VerifyPeerCertPubKey(rawCerts [][]byte, expectedPubKey ed25519.PublicKey) error {
	return discovery.VerifyPeerCertPubKey(rawCerts, expectedPubKey)
}

// ClientTLSConfigForPubKey delegates to discovery.ClientTLSConfigForPubKey.
func ClientTLSConfigForPubKey(expectedPubKey ed25519.PublicKey) *tls.Config {
	return discovery.ClientTLSConfigForPubKey(expectedPubKey)
}
