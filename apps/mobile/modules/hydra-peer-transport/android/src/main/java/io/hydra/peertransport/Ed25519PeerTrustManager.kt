package io.hydra.peertransport

import android.annotation.SuppressLint
import okhttp3.ConnectionSpec
import okhttp3.OkHttpClient
import okhttp3.TlsVersion
import org.bouncycastle.asn1.ASN1ObjectIdentifier
import org.bouncycastle.asn1.ASN1OctetString
import org.bouncycastle.asn1.ASN1Sequence
import org.bouncycastle.asn1.x509.Certificate
import org.bouncycastle.asn1.x509.Extension
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.util.encoders.Base64
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.security.interfaces.ECPublicKey
import java.util.Date
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.TrustManager
import javax.net.ssl.X509ExtendedTrustManager

/**
 * Pure Ed25519 peer identity certificate verifier matching Go `internal/discovery/tls.go`.
 *
 * Security invariant:
 * - Pins the persistent 32-byte Ed25519 `machine_pubkey`, NEVER the ephemeral leaf certificate
 *   DER hash (agent-server regenerates its self-signed certificates in memory on every restart).
 * - Accepts strictly two authenticated leaf certificate formats:
 *   1. Native RFC 8410 Ed25519 self-signed certificate.
 *   2. Ephemeral ECDSA P-256 (`SHA256withECDSA`) self-signed certificate carrying a non-critical
 *      `HydraPeerIdentityBinding` extension (`OID 1.3.6.1.4.1.61345.1.1`, 129 bytes) signed by
 *      the node's persistent Ed25519 `machine.key` over `"hydra-peer-tls-binding-v1|" || pubkey || SHA256(SPKI)`.
 *      This enables native TLS 1.3 on Android BoringSSL/Conscrypt without advertising Ed25519
 *      in ClientHello signature_algorithms while preserving identical Ed25519 identity pinning.
 */
object Ed25519CertVerifier {
  const val ED25519_PUBKEY_BYTES = 32
  const val ED25519_SIGNATURE_BYTES = 64
  const val ED25519_OID = "1.3.101.112"

  const val ECDSA_WITH_SHA256_OID = "1.2.840.10045.4.3.2"
  const val EC_PUBLIC_KEY_OID = "1.2.840.10045.2.1"
  const val SECP256R1_OID = "1.2.840.10045.3.1.7"

  const val HYDRA_IDENTITY_BINDING_OID = "1.3.6.1.4.1.61345.1.1"
  const val HYDRA_IDENTITY_BINDING_VERSION: Byte = 0x01
  const val HYDRA_IDENTITY_BINDING_BYTES = 1 + ED25519_PUBKEY_BYTES + 32 + ED25519_SIGNATURE_BYTES

  private val HYDRA_IDENTITY_BINDING_DOMAIN: ByteArray =
    "hydra-peer-tls-binding-v1|".toByteArray(Charsets.US_ASCII)

  // Fixed 12-byte RFC 8410 DER prefix for Ed25519 SubjectPublicKeyInfo:
  // SEQUENCE (42) { SEQUENCE (5) { OID 1.3.101.112 }, BIT STRING (33, 0 unused bits) }
  val ED25519_SPKI_PREFIX: ByteArray = byteArrayOf(
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00
  )

  private const val ED25519_SPKI_TOTAL_BYTES = 44

  @Throws(CertificateException::class)
  fun extractAndVerifyEd25519PubKey(
    chain: Array<out X509Certificate>?,
    now: Date = Date()
  ): ByteArray {
    if (chain == null || chain.isEmpty()) {
      throw CertificateException("peer presented no TLS certificate")
    }
    val leaf = chain[0]
    try {
      leaf.checkValidity(now)
    } catch (e: Exception) {
      throw CertificateException("peer TLS certificate is expired or not yet valid", e)
    }

    val bcCert = try {
      Certificate.getInstance(leaf.encoded)
    } catch (e: Exception) {
      throw CertificateException("failed to parse peer TLS certificate DER", e)
    }

    val outerSigAlg = bcCert.signatureAlgorithm
      ?: throw CertificateException("peer TLS certificate missing outer signature algorithm")
    val sigAlgOid = outerSigAlg.algorithm?.id
    if (outerSigAlg.parameters != null) {
      throw CertificateException(
        "peer TLS certificate outer signature algorithm ($sigAlgOid) must omit parameters"
      )
    }

    val innerSigAlg = bcCert.tbsCertificate?.signature
      ?: throw CertificateException("peer TLS certificate missing TBSCertificate signature algorithm")
    val innerSigAlgOid = innerSigAlg.algorithm?.id
    if (innerSigAlgOid != sigAlgOid) {
      throw CertificateException(
        "peer TLS certificate TBSCertificate signature algorithm ($innerSigAlgOid) disagrees with outer ($sigAlgOid)"
      )
    }
    if (innerSigAlg.parameters != null) {
      throw CertificateException(
        "peer TLS certificate TBSCertificate signature algorithm ($innerSigAlgOid) must omit parameters"
      )
    }

    return when (sigAlgOid) {
      ED25519_OID -> verifyNativeEd25519Leaf(leaf, bcCert)
      ECDSA_WITH_SHA256_OID -> verifyBoundEcdsaP256Leaf(leaf, bcCert)
      else -> throw CertificateException(
        "peer TLS certificate signature algorithm is neither Ed25519 nor ECDSA-SHA256 (got $sigAlgOid)"
      )
    }
  }

  @Throws(CertificateException::class)
  private fun verifyNativeEd25519Leaf(leaf: X509Certificate, bcCert: Certificate): ByteArray {
    val spkiDer = try {
      bcCert.subjectPublicKeyInfo.getEncoded("DER")
    } catch (e: Exception) {
      throw CertificateException("failed to encode peer SubjectPublicKeyInfo", e)
    }

    if (spkiDer.size != ED25519_SPKI_TOTAL_BYTES || !hasEd25519SpkiPrefix(spkiDer)) {
      throw CertificateException("peer TLS certificate does not carry an RFC 8410 Ed25519 public key")
    }

    val rawPubKey = spkiDer.copyOfRange(ED25519_SPKI_PREFIX.size, ED25519_SPKI_TOTAL_BYTES)

    val sigBitString = bcCert.signature
      ?: throw CertificateException("peer TLS certificate missing signature")
    if (sigBitString.padBits != 0) {
      throw CertificateException("peer TLS certificate signature has non-zero padding bits")
    }
    val sigBytes = sigBitString.octets
    if (sigBytes.size != ED25519_SIGNATURE_BYTES) {
      throw CertificateException("invalid Ed25519 signature length: ${sigBytes.size}")
    }

    val tbsBytes = try {
      leaf.tbsCertificate
    } catch (e: Exception) {
      throw CertificateException("failed to read raw peer TBSCertificate bytes", e)
    }
    if (tbsBytes == null || tbsBytes.isEmpty()) {
      throw CertificateException("peer TLS certificate missing TBSCertificate bytes")
    }

    val validSig = try {
      val signer = Ed25519Signer()
      signer.init(false, Ed25519PublicKeyParameters(rawPubKey, 0))
      signer.update(tbsBytes, 0, tbsBytes.size)
      signer.verifySignature(sigBytes)
    } catch (e: Exception) {
      throw CertificateException("peer TLS certificate self-signature verification error", e)
    }

    if (!validSig) {
      throw CertificateException("peer TLS certificate Ed25519 self-signature invalid")
    }

    return rawPubKey
  }

  @Throws(CertificateException::class)
  private fun verifyBoundEcdsaP256Leaf(leaf: X509Certificate, bcCert: Certificate): ByteArray {
    val spki = bcCert.subjectPublicKeyInfo
      ?: throw CertificateException("peer ECDSA TLS certificate missing SubjectPublicKeyInfo")
    val keyAlgOid = spki.algorithm?.algorithm?.id
    if (keyAlgOid != EC_PUBLIC_KEY_OID) {
      throw CertificateException("peer ECDSA TLS certificate public key algorithm is not id-ecPublicKey (got $keyAlgOid)")
    }
    val curveOid = (spki.algorithm?.parameters as? ASN1ObjectIdentifier)?.id
    if (curveOid != SECP256R1_OID) {
      throw CertificateException("peer ECDSA TLS certificate must use P-256 curve (got $curveOid)")
    }

    val spkiDer = try {
      spki.getEncoded("DER")
    } catch (e: Exception) {
      throw CertificateException("failed to encode peer ECDSA SubjectPublicKeyInfo", e)
    }

    val leafPubKey = leaf.publicKey
    if (leafPubKey !is ECPublicKey) {
      throw CertificateException("peer ECDSA TLS certificate publicKey is not an ECPublicKey")
    }
    val jcaSpki = leafPubKey.encoded
    if (jcaSpki == null || !MessageDigest.isEqual(jcaSpki, spkiDer)) {
      throw CertificateException("peer ECDSA TLS certificate SPKI mismatch between JCA and DER")
    }

    val sigBitString = bcCert.signature
      ?: throw CertificateException("peer ECDSA TLS certificate missing signature")
    if (sigBitString.padBits != 0) {
      throw CertificateException("peer ECDSA TLS certificate signature has non-zero padding bits")
    }

    try {
      leaf.verify(leafPubKey)
    } catch (e: Exception) {
      throw CertificateException("peer ECDSA TLS certificate self-signature invalid", e)
    }

    val extSeq = bcCert.tbsCertificate?.extensions?.toASN1Primitive() as? ASN1Sequence
      ?: throw CertificateException("peer ECDSA TLS certificate missing X.509 extensions")
    var matchedExt: Extension? = null
    var matchCount = 0
    for (i in 0 until extSeq.size()) {
      val ext = try {
        Extension.getInstance(extSeq.getObjectAt(i))
      } catch (e: Exception) {
        throw CertificateException("failed to parse peer X.509 extension", e)
      }
      if (ext.extnId?.id == HYDRA_IDENTITY_BINDING_OID) {
        matchedExt = ext
        matchCount++
      }
    }
    if (matchCount == 0 || matchedExt == null) {
      throw CertificateException("peer ECDSA TLS certificate missing Hydra Ed25519 identity binding extension")
    }
    if (matchCount > 1) {
      throw CertificateException("peer ECDSA TLS certificate contains duplicate Hydra identity binding extensions")
    }
    if (matchedExt.isCritical) {
      throw CertificateException("peer Hydra identity binding extension must not be critical")
    }

    // X509Certificate.getExtensionValue returns DER-encoded OCTET STRING wrapping the extension value.
    val rawExtDer = leaf.getExtensionValue(HYDRA_IDENTITY_BINDING_OID)
      ?: throw CertificateException("peer ECDSA TLS certificate missing Hydra identity binding extension value")
    val bindingBytes = try {
      ASN1OctetString.getInstance(rawExtDer).octets
    } catch (e: Exception) {
      throw CertificateException("failed to unwrap Hydra identity binding OCTET STRING", e)
    }
    if (!MessageDigest.isEqual(bindingBytes, matchedExt.extnValue.octets)) {
      throw CertificateException("peer Hydra identity binding extension bytes mismatch between JCA and DER")
    }

    if (bindingBytes.size != HYDRA_IDENTITY_BINDING_BYTES) {
      throw CertificateException(
        "invalid Hydra identity binding payload length: ${bindingBytes.size} (expected $HYDRA_IDENTITY_BINDING_BYTES)"
      )
    }
    if (bindingBytes[0] != HYDRA_IDENTITY_BINDING_VERSION) {
      throw CertificateException(
        "unsupported Hydra identity binding version: 0x${(bindingBytes[0].toInt() and 0xff).toString(16)}"
      )
    }

    val edPubKey = bindingBytes.copyOfRange(1, 33)
    val extSpkiSha256 = bindingBytes.copyOfRange(33, 65)
    val edSig = bindingBytes.copyOfRange(65, 129)

    val actualSpkiSha256 = MessageDigest.getInstance("SHA-256").digest(spkiDer)
    if (!MessageDigest.isEqual(extSpkiSha256, actualSpkiSha256)) {
      throw CertificateException("peer ECDSA TLS certificate SPKI hash mismatch in Hydra identity binding")
    }

    val signingPayload = ByteArray(HYDRA_IDENTITY_BINDING_DOMAIN.size + ED25519_PUBKEY_BYTES + 32)
    System.arraycopy(HYDRA_IDENTITY_BINDING_DOMAIN, 0, signingPayload, 0, HYDRA_IDENTITY_BINDING_DOMAIN.size)
    System.arraycopy(edPubKey, 0, signingPayload, HYDRA_IDENTITY_BINDING_DOMAIN.size, ED25519_PUBKEY_BYTES)
    System.arraycopy(extSpkiSha256, 0, signingPayload, HYDRA_IDENTITY_BINDING_DOMAIN.size + ED25519_PUBKEY_BYTES, 32)

    val validBinding = try {
      val signer = Ed25519Signer()
      signer.init(false, Ed25519PublicKeyParameters(edPubKey, 0))
      signer.update(signingPayload, 0, signingPayload.size)
      signer.verifySignature(edSig)
    } catch (e: Exception) {
      throw CertificateException("peer Hydra Ed25519 identity binding verification error", e)
    }
    if (!validBinding) {
      throw CertificateException("peer Hydra Ed25519 identity binding signature invalid")
    }

    return edPubKey
  }

  @Throws(CertificateException::class)
  fun verifyPinnedPubKey(
    chain: Array<out X509Certificate>?,
    expectedPubKey: ByteArray,
    now: Date = Date()
  ): ByteArray {
    if (expectedPubKey.size != ED25519_PUBKEY_BYTES) {
      throw CertificateException("invalid expected Ed25519 public key length: ${expectedPubKey.size}")
    }
    val actualPubKey = extractAndVerifyEd25519PubKey(chain, now)
    if (!MessageDigest.isEqual(actualPubKey, expectedPubKey)) {
      throw CertificateException("peer TLS certificate public key mismatch (possible MITM)")
    }
    return actualPubKey
  }

  @Throws(IllegalArgumentException::class)
  fun decodePubKeyBase64Strict(pubKeyB64: String): ByteArray {
    val trimmed = pubKeyB64.trim()
    if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) {
      throw IllegalArgumentException("invalid machine_pubkey base64")
    }
    val decoded = try {
      Base64.decode(trimmed)
    } catch (e: Exception) {
      throw IllegalArgumentException("malformed machine_pubkey base64", e)
    }
    if (decoded.size != ED25519_PUBKEY_BYTES) {
      throw IllegalArgumentException("machine_pubkey must decode to 32 bytes, got ${decoded.size}")
    }
    if (Base64.toBase64String(decoded) != trimmed) {
      throw IllegalArgumentException("machine_pubkey must use canonical standard base64")
    }
    return decoded
  }

  fun encodePubKeyBase64(pubKey: ByteArray): String {
    require(pubKey.size == ED25519_PUBKEY_BYTES) {
      "Ed25519 public key must be 32 bytes, got ${pubKey.size}"
    }
    return Base64.toBase64String(pubKey)
  }

  private fun hasEd25519SpkiPrefix(spkiDer: ByteArray): Boolean {
    if (spkiDer.size < ED25519_SPKI_PREFIX.size) return false
    var diff = 0
    for (i in ED25519_SPKI_PREFIX.indices) {
      diff = diff or (spkiDer[i].toInt() xor ED25519_SPKI_PREFIX[i].toInt())
    }
    return diff == 0
  }
}

/**
 * Custom X509ExtendedTrustManager replacing CA verification with Ed25519 identity
 * verification (native Ed25519 or Hydra-bound ECDSA P-256) and optional constant-time
 * public key pinning.
 */
@SuppressLint("CustomX509TrustManager")
class Ed25519PeerTrustManager(
  expectedPubKey: ByteArray?,
  private val onCapturedPubKey: ((ByteArray) -> Unit)? = null,
  private val clock: () -> Date = { Date() }
) : X509ExtendedTrustManager() {

  private val pinnedPubKey: ByteArray? = expectedPubKey?.copyOf()

  init {
    if (pinnedPubKey != null && pinnedPubKey.size != Ed25519CertVerifier.ED25519_PUBKEY_BYTES) {
      throw IllegalArgumentException("expectedPubKey must be 32 bytes, got ${pinnedPubKey.size}")
    }
  }

  override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    throw CertificateException("client certificate authentication is not supported")
  }

  override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) {
    throw CertificateException("client certificate authentication is not supported")
  }

  override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) {
    throw CertificateException("client certificate authentication is not supported")
  }

  override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    verifyServerChain(chain)
  }

  override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) {
    verifyServerChain(chain)
  }

  override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) {
    verifyServerChain(chain)
  }

  /**
   * Required by Android 10+ `android.net.http.X509TrustManagerExtensions` reflection
   * (`getMethod("checkServerTrusted", X509Certificate[].class, String.class, String.class)`),
   * invoked by OkHttp 4's `AndroidCertificateChainCleaner` when materializing
   * `Response.handshake.peerCertificates`. Without this method, OkHttp falls back to
   * `BasicCertificateChainCleaner` with empty `acceptedIssuers`, throwing
   * `SSLPeerUnverifiedException` and causing `Handshake.peerCertificates` to return empty.
   */
  @Suppress("unused")
  @Throws(CertificateException::class)
  fun checkServerTrusted(
    chain: Array<X509Certificate>?,
    authType: String?,
    host: String?
  ): List<X509Certificate> {
    verifyServerChain(chain)
    return chain!!.toList()
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

  private fun verifyServerChain(chain: Array<out X509Certificate>?) {
    val now = clock()
    val pubKey = if (pinnedPubKey != null) {
      Ed25519CertVerifier.verifyPinnedPubKey(chain, pinnedPubKey, now)
    } else {
      Ed25519CertVerifier.extractAndVerifyEd25519PubKey(chain, now)
    }
    onCapturedPubKey?.invoke(pubKey.copyOf())
  }
}

object PinnedOkHttpFactory {
  private val TLS13_ONLY_SPEC: ConnectionSpec = ConnectionSpec.Builder(ConnectionSpec.RESTRICTED_TLS)
    .tlsVersions(TlsVersion.TLS_1_3)
    .build()

  fun build(
    expectedPubKey: ByteArray?,
    connectTimeoutMs: Long = 10_000L,
    readTimeoutMs: Long = 15_000L,
    writeTimeoutMs: Long = 15_000L,
    pingIntervalMs: Long = 0L,
    onCapturedPubKey: ((ByteArray) -> Unit)? = null
  ): OkHttpClient {
    val pinnedCopy = expectedPubKey?.copyOf()
    val trustManager = Ed25519PeerTrustManager(pinnedCopy, onCapturedPubKey)
    val sslContext = SSLContext.getInstance("TLSv1.3")
    sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())

    // Defense-in-depth HostnameVerifier: enforces negotiated TLSv1.3 and re-verifies the
    // peer leaf certificate on the active SSLSession (self-signed peer certs have no CA SAN).
    val verifier = HostnameVerifier { _, session ->
      if (session.protocol != "TLSv1.3") {
        return@HostnameVerifier false
      }
      val certs = try {
        session.peerCertificates
      } catch (_: Exception) {
        return@HostnameVerifier false
      }
      val x509Chain = certs.filterIsInstance<X509Certificate>().toTypedArray()
      try {
        if (pinnedCopy != null) {
          Ed25519CertVerifier.verifyPinnedPubKey(x509Chain, pinnedCopy)
        } else {
          Ed25519CertVerifier.extractAndVerifyEd25519PubKey(x509Chain)
        }
        true
      } catch (_: Exception) {
        false
      }
    }

    val builder = OkHttpClient.Builder()
      .connectionSpecs(listOf(TLS13_ONLY_SPEC))
      .sslSocketFactory(sslContext.socketFactory, trustManager)
      .hostnameVerifier(verifier)
      .followRedirects(false)
      .followSslRedirects(false)
      .retryOnConnectionFailure(false)
      .connectTimeout(connectTimeoutMs.coerceIn(1_000L, 60_000L), TimeUnit.MILLISECONDS)
      .readTimeout(readTimeoutMs.coerceIn(0L, 120_000L), TimeUnit.MILLISECONDS)
      .writeTimeout(writeTimeoutMs.coerceIn(1_000L, 60_000L), TimeUnit.MILLISECONDS)

    if (pingIntervalMs > 0L) {
      builder.pingInterval(pingIntervalMs, TimeUnit.MILLISECONDS)
    }

    return builder.build()
  }
}
