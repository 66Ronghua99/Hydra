package peer

import (
	"bytes"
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

func TestDualCertGetCertificateAndECDSABindingHandshake(t *testing.T) {
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	otherPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair other: %v", err)
	}

	srvTLS, err := BuildServerTLSConfig("m_dual_cert", priv)
	if err != nil {
		t.Fatalf("BuildServerTLSConfig: %v", err)
	}
	if srvTLS.GetCertificate == nil {
		t.Fatalf("expected GetCertificate to be configured")
	}

	// 1. ClientHello advertising tls.Ed25519 gets the native Ed25519 certificate.
	edSelected, err := srvTLS.GetCertificate(&tls.ClientHelloInfo{
		SignatureSchemes: []tls.SignatureScheme{
			tls.ECDSAWithP256AndSHA256,
			tls.Ed25519,
			tls.PSSWithSHA256,
		},
	})
	if err != nil {
		t.Fatalf("GetCertificate(Ed25519): %v", err)
	}
	if _, ok := edSelected.Leaf.PublicKey.(ed25519.PublicKey); !ok {
		t.Fatalf("expected Ed25519 leaf cert when ClientHello advertises Ed25519, got %T", edSelected.Leaf.PublicKey)
	}

	// 2. ClientHello without tls.Ed25519 (Android BoringSSL/Conscrypt) gets the bound ECDSA P-256 certificate.
	ecSelected, err := srvTLS.GetCertificate(&tls.ClientHelloInfo{
		SignatureSchemes: []tls.SignatureScheme{
			tls.ECDSAWithP256AndSHA256,
			tls.ECDSAWithP384AndSHA384,
			tls.PSSWithSHA256,
		},
	})
	if err != nil {
		t.Fatalf("GetCertificate(ECDSA-only): %v", err)
	}
	ecPub, ok := ecSelected.Leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok || ecPub.Curve != elliptic.P256() {
		t.Fatalf("expected ECDSA P-256 leaf cert for Android BoringSSL ClientHello, got %T", ecSelected.Leaf.PublicKey)
	}

	// 3. Real TLS 1.3 handshake serving the ECDSA-bound cert succeeds with Ed25519 pinning and unpinned extract.
	ecOnlySrvTLS := &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{*ecSelected},
	}
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	ln := tls.NewListener(rawLn, ecOnlySrvTLS)
	defer ln.Close()

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = conn.Write([]byte("ecdsa-bound-ok"))
			}(c)
		}
	}()

	conn, err := tls.Dial("tcp", rawLn.Addr().String(), discovery.ClientTLSConfigForPubKey(pub))
	if err != nil {
		t.Fatalf("tls.Dial ECDSA-bound cert with matching Ed25519 pin failed: %v", err)
	}
	body, err := io.ReadAll(conn)
	_ = conn.Close()
	if err != nil || string(body) != "ecdsa-bound-ok" {
		t.Fatalf("unexpected body over ECDSA-bound TLS: (%q, %v)", string(body), err)
	}

	var extracted ed25519.PublicKey
	unpinnedConn, err := tls.Dial("tcp", rawLn.Addr().String(), discovery.ClientTLSConfigUnpinnedExtract(func(p ed25519.PublicKey) {
		extracted = append(ed25519.PublicKey(nil), p...)
	}))
	if err != nil {
		t.Fatalf("tls.Dial ECDSA-bound unpinned extract failed: %v", err)
	}
	_, _ = io.ReadAll(unpinnedConn)
	_ = unpinnedConn.Close()
	if !bytes.Equal(extracted, pub) {
		t.Fatalf("extracted pubkey mismatch: got %x want %x", extracted, pub)
	}

	// Wrong pinned Ed25519 pubkey must fail closed.
	badConn, err := tls.Dial("tcp", rawLn.Addr().String(), discovery.ClientTLSConfigForPubKey(otherPub))
	if err == nil {
		_ = badConn.Close()
		t.Fatalf("expected ECDSA-bound handshake to fail when pinned Ed25519 pubkey mismatches")
	}

	// 4. Restarting agent generates a new ephemeral ECDSA key & cert that still passes the same Ed25519 pin.
	ecAfterRestart, err := NewBoundECDSACertificate("m_dual_cert", priv)
	if err != nil {
		t.Fatalf("NewBoundECDSACertificate after restart: %v", err)
	}
	if bytes.Equal(ecSelected.Leaf.RawSubjectPublicKeyInfo, ecAfterRestart.Leaf.RawSubjectPublicKeyInfo) {
		t.Fatalf("expected restarted ECDSA cert to use a fresh ephemeral ECDSA keypair")
	}
	if err := discovery.VerifyPeerCertPubKey(ecAfterRestart.Certificate, pub); err != nil {
		t.Fatalf("restarted ECDSA-bound cert failed Ed25519 pinning: %v", err)
	}
}

func TestVerifyPeerCertPubKeyRejectsTamperedECDSABindingCerts(t *testing.T) {
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	_, attackerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair attacker: %v", err)
	}

	makeBoundCert := func(ecKey *ecdsa.PrivateKey, exts []pkix.Extension, notBefore, notAfter time.Time) []byte {
		t.Helper()
		tmpl := &x509.Certificate{
			SerialNumber:          big.NewInt(777),
			Subject:               pkix.Name{CommonName: "tamper-test"},
			NotBefore:             notBefore,
			NotAfter:              notAfter,
			KeyUsage:              x509.KeyUsageDigitalSignature,
			ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
			BasicConstraintsValid: true,
			SignatureAlgorithm:    x509.ECDSAWithSHA256,
			ExtraExtensions:       exts,
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &ecKey.PublicKey, ecKey)
		if err != nil {
			t.Fatalf("x509.CreateCertificate: %v", err)
		}
		return der
	}

	now := time.Now().UTC()
	ecKey1, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ecKey2, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	spki1, _ := x509.MarshalPKIXPublicKey(&ecKey1.PublicKey)
	validExt1, err := discovery.BuildPeerIdentityBindingExtension(priv, spki1)
	if err != nil {
		t.Fatalf("BuildPeerIdentityBindingExtension: %v", err)
	}

	// 1. Copy victim's valid binding extension onto attacker's ECDSA key (SPKI hash mismatch).
	swappedKeyDER := makeBoundCert(ecKey2, []pkix.Extension{validExt1}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{swappedKeyDER}, pub); err == nil {
		t.Fatalf("expected SPKI hash mismatch to be rejected")
	}

	// 2. Tamper Ed25519 binding signature bit.
	tamperedSigExt := validExt1
	tamperedSigExt.Value = append([]byte(nil), validExt1.Value...)
	tamperedSigExt.Value[len(tamperedSigExt.Value)-1] ^= 0x01
	tamperedSigDER := makeBoundCert(ecKey1, []pkix.Extension{tamperedSigExt}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{tamperedSigDER}, pub); err == nil {
		t.Fatalf("expected tampered Ed25519 binding signature to be rejected")
	}

	// 3. Attacker signs binding claiming victim's Ed25519 pubkey using attacker's private key.
	forgedExt := validExt1
	forgedExt.Value = append([]byte(nil), validExt1.Value...)
	attackerExt, _ := discovery.BuildPeerIdentityBindingExtension(attackerPriv, spki1)
	// Keep victim pubkey + SPKI hash, overwrite only signature with attacker's signature.
	copy(forgedExt.Value[65:129], attackerExt.Value[65:129])
	forgedDER := makeBoundCert(ecKey1, []pkix.Extension{forgedExt}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{forgedDER}, pub); err == nil {
		t.Fatalf("expected forged Ed25519 binding signature to be rejected")
	}

	// 4. Wrong binding version byte.
	badVerExt := validExt1
	badVerExt.Value = append([]byte(nil), validExt1.Value...)
	badVerExt.Value[0] = 0x02
	badVerDER := makeBoundCert(ecKey1, []pkix.Extension{badVerExt}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{badVerDER}, pub); err == nil {
		t.Fatalf("expected unsupported binding version to be rejected")
	}

	// 5. Wrong payload length.
	shortExt := validExt1
	shortExt.Value = append([]byte(nil), validExt1.Value[:128]...)
	shortDER := makeBoundCert(ecKey1, []pkix.Extension{shortExt}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{shortDER}, pub); err == nil {
		t.Fatalf("expected truncated binding payload to be rejected")
	}

	// 6. Critical binding extension must be rejected (canonical non-critical invariant).
	critExt := validExt1
	critExt.Critical = true
	critDER := makeBoundCert(ecKey1, []pkix.Extension{critExt}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{critDER}, pub); err == nil {
		t.Fatalf("expected critical binding extension to be rejected")
	}

	// 7. Duplicate binding extension must be rejected.
	dupDER := makeBoundCert(ecKey1, []pkix.Extension{validExt1, validExt1}, now.Add(-time.Minute), now.Add(time.Hour))
	if err := discovery.VerifyPeerCertPubKey([][]byte{dupDER}, pub); err == nil {
		t.Fatalf("expected duplicate binding extension to be rejected")
	}

	// 8. Expired ECDSA-bound cert must be rejected.
	expiredDER := makeBoundCert(ecKey1, []pkix.Extension{validExt1}, now.Add(-2*time.Hour), now.Add(-time.Minute))
	if err := discovery.VerifyPeerCertPubKey([][]byte{expiredDER}, pub); err == nil {
		t.Fatalf("expected expired ECDSA-bound cert to be rejected")
	}

	// 9. Non-P256 curve (P-384) even with valid binding signature must be rejected.
	p384Key, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	p384SPKI, _ := x509.MarshalPKIXPublicKey(&p384Key.PublicKey)
	p384Ext, _ := discovery.BuildPeerIdentityBindingExtension(priv, p384SPKI)
	p384Tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(778),
		Subject:               pkix.Name{CommonName: "p384-test"},
		NotBefore:             now.Add(-time.Minute),
		NotAfter:              now.Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		SignatureAlgorithm:    x509.ECDSAWithSHA384,
		ExtraExtensions:       []pkix.Extension{p384Ext},
	}
	p384DER, err := x509.CreateCertificate(rand.Reader, p384Tmpl, p384Tmpl, &p384Key.PublicKey, p384Key)
	if err != nil {
		t.Fatalf("create p384 cert: %v", err)
	}
	if err := discovery.VerifyPeerCertPubKey([][]byte{p384DER}, pub); err == nil {
		t.Fatalf("expected non-P256 ECDSA cert to be rejected")
	}
}
