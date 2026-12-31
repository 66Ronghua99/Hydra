package io.hydra.peertransport

import org.bouncycastle.asn1.ASN1EncodableVector
import org.bouncycastle.asn1.ASN1ObjectIdentifier
import org.bouncycastle.asn1.DERBitString
import org.bouncycastle.asn1.DERNull
import org.bouncycastle.asn1.DEROctetString
import org.bouncycastle.asn1.DERSequence
import org.bouncycastle.asn1.DERTaggedObject
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.asn1.x509.AlgorithmIdentifier
import org.bouncycastle.asn1.x509.Certificate
import org.bouncycastle.asn1.x509.TBSCertificate
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.BeforeClass
import org.junit.Test
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Security
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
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

    private fun generateEcKeyPair(curve: String = "secp256r1"): KeyPair {
      val gen = KeyPairGenerator.getInstance("EC", BouncyCastleProvider.PROVIDER_NAME)
      gen.initialize(ECGenParameterSpec(curve), SecureRandom())
      return gen.generateKeyPair()
    }

    private fun buildBindingPayload(
      edKp: KeyPair,
      ecSpkiDer: ByteArray,
      version: Byte = Ed25519CertVerifier.HYDRA_IDENTITY_BINDING_VERSION
    ): ByteArray {
      val edPub = rawEd25519PubKey(edKp)
      val spkiSha256 = MessageDigest.getInstance("SHA-256").digest(ecSpkiDer)
      val domain = "hydra-peer-tls-binding-v1|".toByteArray(Charsets.US_ASCII)
      val signMsg = ByteArray(domain.size + 32 + 32)
      System.arraycopy(domain, 0, signMsg, 0, domain.size)
      System.arraycopy(edPub, 0, signMsg, domain.size, 32)
      System.arraycopy(spkiSha256, 0, signMsg, domain.size + 32, 32)

      val signer = java.security.Signature.getInstance("Ed25519", BouncyCastleProvider.PROVIDER_NAME)
      signer.initSign(edKp.private)
      signer.update(signMsg)
      val sig = signer.sign()
      assertEquals(64, sig.size)

      val out = ByteArray(Ed25519CertVerifier.HYDRA_IDENTITY_BINDING_BYTES)
      out[0] = version
      System.arraycopy(edPub, 0, out, 1, 32)
      System.arraycopy(spkiSha256, 0, out, 33, 32)
      System.arraycopy(sig, 0, out, 65, 64)
      return out
    }

    private fun createBoundEcdsaCert(
      ecKp: KeyPair,
      bindingPayload: ByteArray?,
      sigAlg: String = "SHA256withECDSA",
      critical: Boolean = false,
      serial: BigInteger = BigInteger(128, SecureRandom()).abs().add(BigInteger.ONE),
      notBefore: Date = Date(System.currentTimeMillis() - 60_000L),
      notAfter: Date = Date(System.currentTimeMillis() + 3_600_000L)
    ): X509Certificate {
      val subject = X500Name("CN=hydra-peer-ecdsa-test, O=Hydra P2P")
      val builder = JcaX509v3CertificateBuilder(
        subject,
        serial,
        notBefore,
        notAfter,
        subject,
        ecKp.public
      )
      if (bindingPayload != null) {
        builder.addExtension(
          ASN1ObjectIdentifier(Ed25519CertVerifier.HYDRA_IDENTITY_BINDING_OID),
          critical,
          bindingPayload
        )
      }
      val signer = JcaContentSignerBuilder(sigAlg)
        .setProvider(BouncyCastleProvider.PROVIDER_NAME)
        .build(ecKp.private)
      val holder = builder.build(signer)
      // Parse through platform default X.509 CertificateFactory to match Android Conscrypt behavior.
      val cf = CertificateFactory.getInstance("X.509")
      return cf.generateCertificate(holder.encoded.inputStream()) as X509Certificate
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

  @Test
  fun rejectsOuterOrInnerEd25519AlgorithmParametersAndInnerAlgorithmMismatch() {
    val kp = generateEd25519KeyPair()
    val validCert = createSelfSignedCert(kp, "Ed25519")
    val bcCert = Certificate.getInstance(validCert.encoded)
    val cf = java.security.cert.CertificateFactory.getInstance("X.509", BouncyCastleProvider.PROVIDER_NAME)

    // Case 1: Outer Ed25519 signatureAlgorithm contains forbidden ASN.1 NULL parameters (RFC 8410 §6).
    val algWithNull = AlgorithmIdentifier(
      ASN1ObjectIdentifier(Ed25519CertVerifier.ED25519_OID),
      DERNull.INSTANCE
    )
    val outerWithNullVec = ASN1EncodableVector().apply {
      add(bcCert.tbsCertificate)
      add(algWithNull)
      add(bcCert.signature)
    }
    val outerWithNullCert = cf.generateCertificate(
      DERSequence(outerWithNullVec).getEncoded("DER").inputStream()
    ) as X509Certificate

    val tm = Ed25519PeerTrustManager(rawEd25519PubKey(kp))
    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(outerWithNullCert), "ECDHE_ECDSA")
    }

    // Case 2: Inner TBSCertificate signature algorithm carries forbidden ASN.1 NULL parameters
    // (even with a freshly generated valid Ed25519 signature over that TBSCertificate).
    val origTbsSeq = bcCert.tbsCertificate.toASN1Primitive() as org.bouncycastle.asn1.ASN1Sequence
    val mutatedTbsVec = ASN1EncodableVector()
    for (i in 0 until origTbsSeq.size()) {
      // TBSCertificate index 2 is `signature AlgorithmIdentifier` (v3 cert has [0] version at index 0, serial at 1).
      if (i == 2) {
        mutatedTbsVec.add(algWithNull)
      } else {
        mutatedTbsVec.add(origTbsSeq.getObjectAt(i))
      }
    }
    val mutatedTbsDer = DERSequence(mutatedTbsVec).getEncoded("DER")
    val signer = java.security.Signature.getInstance("Ed25519", BouncyCastleProvider.PROVIDER_NAME)
    signer.initSign(kp.private)
    signer.update(mutatedTbsDer)
    val freshSig = signer.sign()

    val innerWithNullVec = ASN1EncodableVector().apply {
      add(TBSCertificate.getInstance(mutatedTbsDer))
      add(bcCert.signatureAlgorithm)
      add(DERBitString(freshSig))
    }
    val innerWithNullCert = cf.generateCertificate(
      DERSequence(innerWithNullVec).getEncoded("DER").inputStream()
    ) as X509Certificate

    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(innerWithNullCert), "ECDHE_ECDSA")
    }

    // Case 3: Inner TBSCertificate signature algorithm OID disagrees with outer Ed25519 OID
    // (e.g., sha256WithRSAEncryption 1.2.840.113549.1.1.11) while signed by the Ed25519 key.
    val wrongInnerAlg = AlgorithmIdentifier(ASN1ObjectIdentifier("1.2.840.113549.1.1.11"))
    val mismatchTbsVec = ASN1EncodableVector()
    for (i in 0 until origTbsSeq.size()) {
      if (i == 2) {
        mismatchTbsVec.add(wrongInnerAlg)
      } else {
        mismatchTbsVec.add(origTbsSeq.getObjectAt(i))
      }
    }
    val mismatchTbsDer = DERSequence(mismatchTbsVec).getEncoded("DER")
    signer.initSign(kp.private)
    signer.update(mismatchTbsDer)
    val mismatchSig = signer.sign()

    val mismatchCertVec = ASN1EncodableVector().apply {
      add(TBSCertificate.getInstance(mismatchTbsDer))
      add(bcCert.signatureAlgorithm)
      add(DERBitString(mismatchSig))
    }
    val mismatchCert = cf.generateCertificate(
      DERSequence(mismatchCertVec).getEncoded("DER").inputStream()
    ) as X509Certificate

    assertThrows(CertificateException::class.java) {
      tm.checkServerTrusted(arrayOf(mismatchCert), "ECDHE_ECDSA")
    }
  }

  @Test
  fun pinnedOkHttpClientDisablesConnectionRetriesAndRedirects() {
    val kp = generateEd25519KeyPair()
    val client = PinnedOkHttpFactory.build(expectedPubKey = rawEd25519PubKey(kp))
    try {
      assertFalse(client.retryOnConnectionFailure)
      assertFalse(client.followRedirects)
      assertFalse(client.followSslRedirects)
    } finally {
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    }
  }

  @Test
  fun validBoundEcdsaP256CertPassesPinnedAndUnpinnedAndSurvivesRestartRotation() {
    val edKp = generateEd25519KeyPair()
    val expectedEdPub = rawEd25519PubKey(edKp)

    val ecKp1 = generateEcKeyPair("secp256r1")
    val cert1 = createBoundEcdsaCert(ecKp1, buildBindingPayload(edKp, ecKp1.public.encoded))

    val ecKp2 = generateEcKeyPair("secp256r1")
    val cert2 = createBoundEcdsaCert(ecKp2, buildBindingPayload(edKp, ecKp2.public.encoded))

    assertNotEquals(cert1.encoded.contentHashCode(), cert2.encoded.contentHashCode())

    // Pinned mode accepts both initial and rotated ephemeral ECDSA P-256 certs bound to the same Ed25519 key.
    val capturedPinned = AtomicReference<ByteArray?>(null)
    val pinnedTm = Ed25519PeerTrustManager(expectedEdPub, onCapturedPubKey = { capturedPinned.set(it) })
    pinnedTm.checkServerTrusted(arrayOf(cert1), "ECDHE_ECDSA")
    assertArrayEquals(expectedEdPub, capturedPinned.get())
    pinnedTm.checkServerTrusted(arrayOf(cert2), "ECDHE_ECDSA")
    assertArrayEquals(expectedEdPub, capturedPinned.get())

    // Unpinned extract mode yields the exact persistent 32-byte Ed25519 machine_pubkey for channel binding.
    val capturedUnpinned = AtomicReference<ByteArray?>(null)
    val unpinnedTm = Ed25519PeerTrustManager(expectedPubKey = null, onCapturedPubKey = { capturedUnpinned.set(it) })
    unpinnedTm.checkServerTrusted(arrayOf(cert1), "ECDHE_ECDSA")
    assertArrayEquals(expectedEdPub, capturedUnpinned.get())
  }

  @Test
  fun boundEcdsaCertRejectsWrongPubKeySpkiMismatchTamperedSigBadVersionBadLenCriticalAndWrongCurve() {
    val victimEdKp = generateEd25519KeyPair()
    val victimEdPub = rawEd25519PubKey(victimEdKp)
    val attackerEdKp = generateEd25519KeyPair()
    val ecKp1 = generateEcKeyPair("secp256r1")
    val ecKp2 = generateEcKeyPair("secp256r1")
    val validPayload1 = buildBindingPayload(victimEdKp, ecKp1.public.encoded)
    val pinnedTm = Ed25519PeerTrustManager(victimEdPub)

    // 1. Plain ECDSA P-256 cert missing Hydra identity binding extension -> rejected.
    val unboundCert = createBoundEcdsaCert(ecKp1, bindingPayload = null)
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(unboundCert), "ECDHE_ECDSA")
    }

    // 2. Valid ECDSA-bound cert for attacker's Ed25519 key -> rejected by pinned victim pubkey (MITM).
    val attackerCert = createBoundEcdsaCert(ecKp1, buildBindingPayload(attackerEdKp, ecKp1.public.encoded))
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(attackerCert), "ECDHE_ECDSA")
    }

    // 3. Victim's valid binding payload copied onto attacker's ECDSA key -> SPKI SHA-256 mismatch rejected.
    val swappedEcCert = createBoundEcdsaCert(ecKp2, validPayload1)
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(swappedEcCert), "ECDHE_ECDSA")
    }

    // 4. Tampered Ed25519 binding signature bit -> rejected.
    val tamperedSig = validPayload1.copyOf()
    tamperedSig[tamperedSig.size - 1] = (tamperedSig[tamperedSig.size - 1].toInt() xor 0x01).toByte()
    val tamperedSigCert = createBoundEcdsaCert(ecKp1, tamperedSig)
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(tamperedSigCert), "ECDHE_ECDSA")
    }

    // 5. Unsupported version byte -> rejected.
    val badVerPayload = buildBindingPayload(victimEdKp, ecKp1.public.encoded, version = 0x02)
    val badVerCert = createBoundEcdsaCert(ecKp1, badVerPayload)
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(badVerCert), "ECDHE_ECDSA")
    }

    // 6. Wrong payload length (128 bytes) -> rejected.
    val shortPayload = validPayload1.copyOf(128)
    val shortCert = createBoundEcdsaCert(ecKp1, shortPayload)
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(shortCert), "ECDHE_ECDSA")
    }

    // 7. Critical binding extension -> rejected.
    val critCert = createBoundEcdsaCert(ecKp1, validPayload1, critical = true)
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(critCert), "ECDHE_ECDSA")
    }

    // 8. Expired ECDSA-bound cert -> rejected.
    val expiredCert = createBoundEcdsaCert(
      ecKp1,
      validPayload1,
      notBefore = Date(System.currentTimeMillis() - 7_200_000L),
      notAfter = Date(System.currentTimeMillis() - 60_000L)
    )
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(expiredCert), "ECDHE_ECDSA")
    }

    // 9. P-384 ECDSA curve even with valid binding payload -> rejected (strict P-256).
    val p384Kp = generateEcKeyPair("secp384r1")
    val p384Cert = createBoundEcdsaCert(
      p384Kp,
      buildBindingPayload(victimEdKp, p384Kp.public.encoded),
      sigAlg = "SHA384withECDSA"
    )
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(p384Cert), "ECDHE_ECDSA")
    }

    // 10. Duplicate Hydra identity binding extension OID in raw DER TBSCertificate -> rejected fail-closed.
    val validBoundCert = createBoundEcdsaCert(ecKp1, validPayload1)
    val validBcCert = Certificate.getInstance(validBoundCert.encoded)
    val origTbsSeq = validBcCert.tbsCertificate.toASN1Primitive() as org.bouncycastle.asn1.ASN1Sequence
    val singleExtDer = DERSequence(
      ASN1EncodableVector().apply {
        add(ASN1ObjectIdentifier(Ed25519CertVerifier.HYDRA_IDENTITY_BINDING_OID))
        add(DEROctetString(validPayload1))
      }
    )
    val dupExtsTagged = DERTaggedObject(
      true,
      3,
      DERSequence(
        ASN1EncodableVector().apply {
          add(singleExtDer)
          add(singleExtDer)
        }
      )
    )
    val dupTbsVec = ASN1EncodableVector()
    for (i in 0 until origTbsSeq.size() - 1) {
      dupTbsVec.add(origTbsSeq.getObjectAt(i))
    }
    dupTbsVec.add(dupExtsTagged)
    val dupTbsDer = DERSequence(dupTbsVec).getEncoded("DER")
    val ecSigner = java.security.Signature.getInstance("SHA256withECDSA", BouncyCastleProvider.PROVIDER_NAME)
    ecSigner.initSign(ecKp1.private)
    ecSigner.update(dupTbsDer)
    val dupSig = ecSigner.sign()
    val dupCertDer = DERSequence(
      ASN1EncodableVector().apply {
        add(org.bouncycastle.asn1.ASN1Primitive.fromByteArray(dupTbsDer))
        add(validBcCert.signatureAlgorithm)
        add(DERBitString(dupSig))
      }
    ).getEncoded("DER")
    val dupCert = object : X509Certificate() {
      override fun getEncoded(): ByteArray = dupCertDer
      override fun verify(key: java.security.PublicKey?) = validBoundCert.verify(key)
      override fun verify(key: java.security.PublicKey?, sigProvider: String?) = validBoundCert.verify(key, sigProvider)
      override fun toString(): String = validBoundCert.toString()
      override fun getPublicKey(): java.security.PublicKey = validBoundCert.publicKey
      override fun hasUnsupportedCriticalExtension(): Boolean = false
      override fun getCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
      override fun getNonCriticalExtensionOIDs(): MutableSet<String> = validBoundCert.nonCriticalExtensionOIDs
      override fun getExtensionValue(oid: String?): ByteArray? = validBoundCert.getExtensionValue(oid)
      override fun checkValidity() = validBoundCert.checkValidity()
      override fun checkValidity(date: Date?) = validBoundCert.checkValidity(date)
      override fun getVersion(): Int = validBoundCert.version
      override fun getSerialNumber(): BigInteger = validBoundCert.serialNumber
      override fun getIssuerDN(): java.security.Principal = validBoundCert.issuerDN
      override fun getSubjectDN(): java.security.Principal = validBoundCert.subjectDN
      override fun getNotBefore(): Date = validBoundCert.notBefore
      override fun getNotAfter(): Date = validBoundCert.notAfter
      override fun getTBSCertificate(): ByteArray = dupTbsDer
      override fun getSignature(): ByteArray = dupSig
      override fun getSigAlgName(): String = validBoundCert.sigAlgName
      override fun getSigAlgOID(): String = validBoundCert.sigAlgOID
      override fun getSigAlgParams(): ByteArray? = validBoundCert.sigAlgParams
      override fun getIssuerUniqueID(): BooleanArray? = validBoundCert.issuerUniqueID
      override fun getSubjectUniqueID(): BooleanArray? = validBoundCert.subjectUniqueID
      override fun getKeyUsage(): BooleanArray? = validBoundCert.keyUsage
      override fun getBasicConstraints(): Int = validBoundCert.basicConstraints
    }
    assertThrows(CertificateException::class.java) {
      pinnedTm.checkServerTrusted(arrayOf(dupCert), "ECDHE_ECDSA")
    }
  }

  @Test
  fun androidX509TrustManagerExtensionsThreeArgCheckServerTrustedSignatureAndBehavior() {
    // Verify exact reflection signature required by Android 10+ X509TrustManagerExtensions / OkHttp 4.
    val method = Ed25519PeerTrustManager::class.java.getMethod(
      "checkServerTrusted",
      Array<X509Certificate>::class.java,
      String::class.java,
      String::class.java
    )
    assertEquals(List::class.java, method.returnType)

    val edKp = generateEd25519KeyPair()
    val expectedPub = rawEd25519PubKey(edKp)
    val ecKp = generateEcKeyPair("secp256r1")
    val boundCert = createBoundEcdsaCert(ecKp, buildBindingPayload(edKp, ecKp.public.encoded))

    val tm = Ed25519PeerTrustManager(expectedPub)
    val cleaned = tm.checkServerTrusted(arrayOf(boundCert), "ECDHE_ECDSA", "10.0.2.2")
    assertEquals(listOf(boundCert), cleaned)

    // Wrong key must still fail closed on the 3-arg overload.
    val otherEdKp = generateEd25519KeyPair()
    val wrongTm = Ed25519PeerTrustManager(rawEd25519PubKey(otherEdKp))
    assertThrows(CertificateException::class.java) {
      wrongTm.checkServerTrusted(arrayOf(boundCert), "ECDHE_ECDSA", "10.0.2.2")
    }
  }
}
