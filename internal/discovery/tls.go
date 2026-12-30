package discovery

import (
	"crypto/ed25519"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"time"
)

// ExtractCertEd25519PubKey parses the leaf TLS certificate, verifies its
// validity window and Ed25519 self-signature, and returns its Ed25519 public key.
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

// ClientTLSConfigUnpinnedExtract returns a TLS 1.3 client configuration for
// initial discovery (/peer/info) and 6-digit pairing (/peer/pair) that validates
// the peer's self-signed Ed25519 leaf certificate and invokes onPubKey with the
// extracted Ed25519 public key for channel-binding verification against the JSON body.
func ClientTLSConfigUnpinnedExtract(onPubKey func(ed25519.PublicKey)) *tls.Config {
	return &tls.Config{
		MinVersion:         tls.VersionTLS13,
		InsecureSkipVerify: true, // Self-signed Ed25519 cert validated and channel-bound via ExtractCertEd25519PubKey.
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			pub, err := ExtractCertEd25519PubKey(rawCerts)
			if err != nil {
				return err
			}
			if onPubKey != nil {
				onPubKey(pub)
			}
			return nil
		},
	}
}
