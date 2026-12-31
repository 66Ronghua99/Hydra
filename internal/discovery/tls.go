package discovery

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"fmt"
	"time"
)

const (
	// PeerIdentityBindingVersion is the binary format version byte for the
	// HydraPeerIdentityBinding X.509 extension.
	PeerIdentityBindingVersion byte = 0x01
	// PeerIdentityBindingPayloadLen is the exact byte length of the extension value:
	// [1B version=0x01][32B ed25519_machine_pubkey][32B ecdsa_spki_sha256][64B ed25519_sig].
	PeerIdentityBindingPayloadLen = 1 + ed25519.PublicKeySize + sha256.Size + ed25519.SignatureSize
	peerIdentityBindingDomain     = "hydra-peer-tls-binding-v1|"
)

// PeerIdentityBindingOID identifies the non-critical X.509 extension binding an
// ephemeral ECDSA P-256 TLS leaf certificate to the node's persistent Ed25519
// machine_pubkey (for TLS 1.3 stacks such as Android BoringSSL/Conscrypt that do
// not advertise Ed25519 in ClientHello signature_algorithms).
var PeerIdentityBindingOID = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 61345, 1, 1}

func buildIdentityBindingSignMessage(edPub []byte, spkiHash []byte) []byte {
	msg := make([]byte, 0, len(peerIdentityBindingDomain)+ed25519.PublicKeySize+sha256.Size)
	msg = append(msg, peerIdentityBindingDomain...)
	msg = append(msg, edPub...)
	msg = append(msg, spkiHash...)
	return msg
}

// BuildPeerIdentityBindingExtension constructs the signed 129-byte non-critical
// X.509 extension binding leafSPKIDER (the DER-encoded SubjectPublicKeyInfo of
// an ephemeral ECDSA P-256 certificate) to the node's persistent Ed25519 identity.
func BuildPeerIdentityBindingExtension(privKey ed25519.PrivateKey, leafSPKIDER []byte) (pkix.Extension, error) {
	if len(privKey) != ed25519.PrivateKeySize {
		return pkix.Extension{}, fmt.Errorf("invalid ed25519 machine private key length: %d", len(privKey))
	}
	if len(leafSPKIDER) == 0 {
		return pkix.Extension{}, errors.New("leaf SubjectPublicKeyInfo DER bytes must be non-empty")
	}
	pub, ok := privKey.Public().(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return pkix.Extension{}, errors.New("failed to derive ed25519 public key")
	}

	spkiHash := sha256.Sum256(leafSPKIDER)
	signMsg := buildIdentityBindingSignMessage(pub, spkiHash[:])
	sig := ed25519.Sign(privKey, signMsg)

	payload := make([]byte, PeerIdentityBindingPayloadLen)
	payload[0] = PeerIdentityBindingVersion
	copy(payload[1:33], pub)
	copy(payload[33:65], spkiHash[:])
	copy(payload[65:129], sig)

	return pkix.Extension{
		Id:       PeerIdentityBindingOID,
		Critical: false,
		Value:    payload,
	}, nil
}

func extractBoundEd25519PubKey(cert *x509.Certificate) (ed25519.PublicKey, error) {
	var matched *pkix.Extension
	count := 0
	for i := range cert.Extensions {
		if cert.Extensions[i].Id.Equal(PeerIdentityBindingOID) {
			matched = &cert.Extensions[i]
			count++
		}
	}
	if count == 0 || matched == nil {
		return nil, errors.New("peer ECDSA TLS certificate missing Hydra Ed25519 identity binding extension")
	}
	if count > 1 {
		return nil, errors.New("peer ECDSA TLS certificate contains duplicate Hydra identity binding extensions")
	}
	if matched.Critical {
		return nil, errors.New("peer Hydra identity binding extension must not be critical")
	}

	val := matched.Value
	if len(val) != PeerIdentityBindingPayloadLen {
		return nil, fmt.Errorf("invalid Hydra identity binding payload length: %d", len(val))
	}
	if val[0] != PeerIdentityBindingVersion {
		return nil, fmt.Errorf("unsupported Hydra identity binding version: 0x%02x", val[0])
	}

	edPub := val[1:33]
	extSPKIHash := val[33:65]
	edSig := val[65:129]

	if len(cert.RawSubjectPublicKeyInfo) == 0 {
		return nil, errors.New("peer ECDSA TLS certificate missing RawSubjectPublicKeyInfo")
	}
	actualSPKIHash := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	if subtle.ConstantTimeCompare(extSPKIHash, actualSPKIHash[:]) != 1 {
		return nil, errors.New("peer ECDSA TLS certificate SPKI hash mismatch in identity binding")
	}

	signMsg := buildIdentityBindingSignMessage(edPub, extSPKIHash)
	if !ed25519.Verify(ed25519.PublicKey(edPub), signMsg, edSig) {
		return nil, errors.New("peer ECDSA TLS certificate Ed25519 identity binding signature invalid")
	}

	cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
	copy(cp, edPub)
	return cp, nil
}

// ExtractCertEd25519PubKey parses the leaf TLS certificate, verifies its
// validity window and self-signature, and extracts the authenticated Ed25519
// machine_pubkey from either:
//  1. A native Ed25519 self-signed leaf certificate, or
//  2. An ephemeral ECDSA P-256 self-signed leaf certificate carrying a valid
//     signed HydraPeerIdentityBinding extension (OID 1.3.6.1.4.1.61345.1.1).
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

	switch pub := cert.PublicKey.(type) {
	case ed25519.PublicKey:
		if len(pub) != ed25519.PublicKeySize {
			return nil, errors.New("peer TLS certificate carries invalid Ed25519 public key length")
		}
		if cert.SignatureAlgorithm != x509.PureEd25519 {
			return nil, fmt.Errorf("peer Ed25519 TLS certificate has unexpected signature algorithm: %v", cert.SignatureAlgorithm)
		}
		if err := cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature); err != nil {
			return nil, fmt.Errorf("peer TLS certificate self-signature invalid: %w", err)
		}
		cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
		copy(cp, pub)
		return cp, nil

	case *ecdsa.PublicKey:
		if pub == nil || pub.Curve != elliptic.P256() {
			return nil, errors.New("peer ECDSA TLS certificate must use P-256 curve")
		}
		if cert.SignatureAlgorithm != x509.ECDSAWithSHA256 {
			return nil, fmt.Errorf("peer ECDSA P-256 TLS certificate must use ECDSA-SHA256 (got %v)", cert.SignatureAlgorithm)
		}
		if err := cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature); err != nil {
			return nil, fmt.Errorf("peer ECDSA TLS certificate self-signature invalid: %w", err)
		}
		return extractBoundEd25519PubKey(cert)

	default:
		return nil, errors.New("peer TLS certificate does not carry an Ed25519 or Hydra-bound ECDSA P-256 public key")
	}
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
// the peer's self-signed leaf certificate (Ed25519 or Hydra-bound ECDSA P-256)
// and invokes onPubKey with the extracted Ed25519 public key for channel-binding
// verification against the JSON body.
func ClientTLSConfigUnpinnedExtract(onPubKey func(ed25519.PublicKey)) *tls.Config {
	return &tls.Config{
		MinVersion:         tls.VersionTLS13,
		InsecureSkipVerify: true, // Self-signed peer cert validated and channel-bound via ExtractCertEd25519PubKey.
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
