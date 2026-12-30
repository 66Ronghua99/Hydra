package io.hydra.peertransport

import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.BeforeClass
import org.junit.Test
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.Security
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Date
import java.util.concurrent.atomic.AtomicReference

class Ed25519PeerTrustManagerTest {

  companion object {
    @BeforeClass
    @JvmStatic
    fun registerProvider() {
      if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) {
        Security.addProvider(BouncyCastleProvider())
      }
    }

    private fun generateEd25519KeyPair(): KeyPair {
      val gen = KeyPairGenerator.getInstance("Ed25519", BouncyCastleProvider.PROVIDER_NAME)
      return gen.generateKeyPair()
    }

    private fun generateRsaKeyPair(): KeyPair {
      val gen = KeyPairGenerator.getInstance("RSA", BouncyCastleProvider.PROVIDER_NAME)
      gen.initialize(2048, SecureRandom())
      return gen.generateKeyPair()
    }

    private fun rawEd25519PubKey(kp: KeyPair): ByteArray {
      val spki = kp.public.encoded
      assertEquals(44, spki.size)
      return spki.copyOfRange(12, 44)
    }

    private fun createSelfSignedCert(
      kp: KeyPair,
      sigAlg: String,
      cn: String = "hydra-peer-test",
      serial: BigInteger = BigInteger(128, SecureRandom()).abs().add(BigInteger.ONE),
      notBefore: Date = Date(System.currentTimeMillis() - 60_000L),
      notAfter: Date = Date(System.currentTimeMillis() + 3_600_000L)
    ): X509Certificate {
      val subject = X500Name("CN=$cn, O=Hydra P2P")
      val builder = JcaX509v3CertificateBuilder(
        subject,
        serial,
        notBefore,
        notAfter,
        subject,
        kp.public
      )
      val signer = JcaContentSignerBuilder(sigAlg)
        .setProvider(BouncyCastleProvider.PROVIDER_NAME)
        .build(kp.private)
      val holder = builder.build(signer)
      return JcaX509CertificateConverter()
        .setProvider(BouncyCastleProvider.PROVIDER_NAME)
        .getCertificate(holder)
    }
  }

  @Test
  fun validSelfSignedEd25519CertWithMatchingPubKeyIsAccepted() {
    val kp = generateEd25519KeyPair()
    val expectedPub = rawEd25519PubKey(kp)
    val cert = createSelfSignedCert(kp, "Ed25519")

    val captured = AtomicReference<ByteArray?>(null)
    val tm = Ed25519PeerTrustManager(expectedPub, onCapturedPubKey = { captured.set(it) })
    tm.checkServerTrusted(arrayOf(cert), "ECDHE_ECDSA")

    assertArrayEquals(expectedPub, captured.get())
  }

  @Test
  fun agentRestartRegeneratedCertWithSameEd25519PubKeyStillPassesPinning() {
    val kp = generateEd25519KeyPair()
    val expectedPub = rawEd25519PubKey(kp)

    val certBeforeRestart = createSelfSignedCert(kp, "Ed25519", serial = BigInteger.valueOf(1001))
    val certAfterRestart = createSelfSignedCert(kp, "Ed25519", serial = BigInteger.valueOf(9999))

    // Confirm leaf certificate DER bytes are genuinely different across restarts.
    assertNotEquals(
      certBeforeRestart.encoded.contentHashCode(),
      certAfterRestart.encoded.contentHashCode()
    )

    val tm = Ed25519PeerTrustManager(expectedPub)
    tm.checkServerTrusted(arrayOf(certBeforeRestart), "ECDHE_ECDSA")
    tm.checkServerTrusted(arrayOf(certAfterRestart), "ECDHE_ECDSA")
  }

  @Test
  fun mitmWrongEd25519PubKeyIsRejectedFailClosed() {
    val expectedKp = generateEd25519KeyPair()
    val attackerKp = generateEd25519KeyPair()
    val attackerCert = createSelfSignedCert(attackerKp, "Ed25519")

    val tm = Ed25519PeerTrustManager(rawEd25519PubKey(expectedKp))
    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(attackerCert), "ECDHE_ECDSA")
    }
  }

  @Test
  fun expiredEd25519CertIsRejected() {
    val kp = generateEd25519KeyPair()
    val expiredCert = createSelfSignedCert(
      kp,
      "Ed25519",
      notBefore = Date(System.currentTimeMillis() - 7_200_000L),
      notAfter = Date(System.currentTimeMillis() - 60_000L)
    )

    val tm = Ed25519PeerTrustManager(rawEd25519PubKey(kp))
    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(expiredCert), "ECDHE_ECDSA")
    }
  }

  @Test
  fun notYetValidEd25519CertIsRejected() {
    val kp = generateEd25519KeyPair()
    val futureCert = createSelfSignedCert(
      kp,
      "Ed25519",
      notBefore = Date(System.currentTimeMillis() + 300_000L),
      notAfter = Date(System.currentTimeMillis() + 3_600_000L)
    )

    val tm = Ed25519PeerTrustManager(rawEd25519PubKey(kp))
    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(futureCert), "ECDHE_ECDSA")
    }
  }

  @Test
  fun nonEd25519RsaCertIsRejectedInBothPinnedAndUnpinnedModes() {
    val rsaKp = generateRsaKeyPair()
    val rsaCert = createSelfSignedCert(rsaKp, "SHA256withRSA")

    val unpinnedTm = Ed25519PeerTrustManager(expectedPubKey = null)
    assertThrows(CertificateException::class.java) {
      unpinnedTm.checkServerTrusted(arrayOf(rsaCert), "RSA")
    }

    val edKp = generateEd25519KeyPair()
    val pinnedTm = Ed25519PeerTrustManager(rawEd25519PubKey(edKp))
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(rsaCert), "RSA")
    }
  }

  @Test
  fun tamperedEd25519SelfSignatureIsRejected() {
    val kp = generateEd25519KeyPair()
    val validCert = createSelfSignedCert(kp, "Ed25519")
    val tamperedDer = validCert.encoded.copyOf()
    // Flip a bit in the trailing Ed25519 signature bytes.
    tamperedDer[tamperedDer.size - 1] = (tamperedDer[tamperedDer.size - 1].toInt() xor 0x01).toByte()
    val cf = java.security.cert.CertificateFactory.getInstance("X.509", BouncyCastleProvider.PROVIDER_NAME)
    val tamperedCert = cf.generateCertificate(tamperedDer.inputStream()) as X509Certificate

    val tm = Ed25519PeerTrustManager(rawEd25519PubKey(kp))
    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(tamperedCert), "ECDHE_ECDSA")
    }
  }

  @Test
  fun unpinnedExtractCapturesExact32ByteEd25519PubKeyForChannelBinding() {
    val kp = generateEd25519KeyPair()
    val expectedPub = rawEd25519PubKey(kp)
    val cert = createSelfSignedCert(kp, "Ed25519")

    val captured = AtomicReference<ByteArray?>(null)
    val tm = Ed25519PeerTrustManager(expectedPubKey = null, onCapturedPubKey = { captured.set(it) })
    tm.checkServerTrusted(arrayOf(cert), "ECDHE_ECDSA")

    assertArrayEquals(expectedPub, captured.get())
  }

  @Test
  fun emptyChainAndClientAuthAreRejectedFailClosed() {
    val tm = Ed25519PeerTrustManager(expectedPubKey = null)
    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(emptyArray(), "ECDHE_ECDSA")
    }
    assertThrows(CertificateException::class.java) {
      tm.checkClientTrusted(emptyArray(), "ECDHE_ECDSA")
    }
  }

  @Test
  fun addressAndPubKeyValidationRejectsInvalidInputs() {
    assertEquals("100.64.0.10:7331", PeerAddressValidator.validateHostPort("100.64.0.10:7331"))
    assertEquals("[fd7a:115c:a1e0::1]:7331", PeerAddressValidator.validateHostPort("[fd7a:115c:a1e0::1]:7331"))
    assertEquals(
      "wss://192.168.1.50:7331/ws/peer",
      PeerAddressValidator.validatePeerWebSocketUrl("wss://192.168.1.50:7331/ws/peer")
    )

    assertThrows(IllegalArgumentException::class.java) {
      PeerAddressValidator.validateHostPort("https://evil.example:7331")
    }
    assertThrows(IllegalArgumentException::class.java) {
      PeerAddressValidator.validateHostPort("0.0.0.0:7331")
    }
    assertThrows(IllegalArgumentException::class.java) {
      PeerAddressValidator.validatePeerWebSocketUrl("ws://192.168.1.50:7331/ws/peer")
    }
    assertThrows(IllegalArgumentException::class.java) {
      Ed25519CertVerifier.decodePubKeyBase64Strict("not-valid-b64!")
    }
  }
}
