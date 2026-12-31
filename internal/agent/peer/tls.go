package peer

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
)

const (
	peerCertValidity   = 10 * 365 * 24 * time.Hour
	peerCertSkewBuffer = 5 * time.Minute
)

func newPeerCertTemplate(machineID string) (*x509.Certificate, error) {
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return nil, fmt.Errorf("generate certificate serial: %w", err)
	}
	if serial.Sign() <= 0 {
		serial = big.NewInt(1)
	}

	cn := "hydra-peer"
	if trimmed := strings.TrimSpace(machineID); trimmed != "" {
		cn = "hydra-peer-" + trimmed
	}
	now := time.Now().UTC()
	return &x509.Certificate{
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
	}, nil
}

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

	tmpl, err := newPeerCertTemplate(machineID)
	if err != nil {
		return tls.Certificate{}, err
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

// NewBoundECDSACertificate creates an ephemeral in-memory ECDSA P-256 self-signed
// X.509 certificate carrying a non-critical HydraPeerIdentityBinding extension
// (OID 1.3.6.1.4.1.61345.1.1) signed by the node's persistent Ed25519 machine.key.
// This allows TLS 1.3 clients that do not advertise Ed25519 in ClientHello
// signature_algorithms (such as Android BoringSSL/Conscrypt) to negotiate TLS 1.3
// while pinning the exact same persistent 32-byte Ed25519 machine_pubkey.
func NewBoundECDSACertificate(machineID string, privKey ed25519.PrivateKey) (tls.Certificate, error) {
	if len(privKey) != ed25519.PrivateKeySize {
		return tls.Certificate{}, fmt.Errorf("invalid ed25519 machine private key length: %d", len(privKey))
	}

	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("generate ephemeral ecdsa p256 key: %w", err)
	}
	ecSPKIDER, err := x509.MarshalPKIXPublicKey(&ecKey.PublicKey)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("marshal ecdsa p256 spki: %w", err)
	}
	bindingExt, err := discovery.BuildPeerIdentityBindingExtension(privKey, ecSPKIDER)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("build peer identity binding extension: %w", err)
	}

	tmpl, err := newPeerCertTemplate(machineID)
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl.SignatureAlgorithm = x509.ECDSAWithSHA256
	tmpl.ExtraExtensions = []pkix.Extension{bindingExt}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &ecKey.PublicKey, ecKey)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("create bound ecdsa peer cert: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("parse bound ecdsa peer cert: %w", err)
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  ecKey,
		Leaf:        leaf,
	}, nil
}

// BuildServerTLSConfig returns a TLS 1.3 dual-certificate server configuration
// authenticated by the node's persistent Ed25519 machine.key:
//   - Clients advertising tls.Ed25519 in ClientHello receive the native Ed25519 cert.
//   - Clients without tls.Ed25519 (e.g. Android BoringSSL/Conscrypt) receive an
//     ephemeral ECDSA P-256 cert cryptographically bound to machine.key via
//     OID 1.3.6.1.4.1.61345.1.1.
func BuildServerTLSConfig(machineID string, privKey ed25519.PrivateKey) (*tls.Config, error) {
	edCert, err := NewSelfSignedCertificate(machineID, privKey)
	if err != nil {
		return nil, err
	}
	ecCert, err := NewBoundECDSACertificate(machineID, privKey)
	if err != nil {
		return nil, err
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
			if hello != nil && slices.Contains(hello.SignatureSchemes, tls.Ed25519) {
				return &edCert, nil
			}
			return &ecCert, nil
		},
	}, nil
}
