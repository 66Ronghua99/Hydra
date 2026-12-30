package io.hydra.peertransport

import android.annotation.SuppressLint
import okhttp3.ConnectionSpec
import okhttp3.OkHttpClient
import okhttp3.TlsVersion
import org.bouncycastle.asn1.x509.Certificate
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.util.encoders.Base64
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Date
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.TrustManager
import javax.net.ssl.X509ExtendedTrustManager

/**
 * Pure Ed25519 SPKI peer certificate verifier matching Go `internal/discovery/tls.go`.
 *
 * Security invariant:
 * - Pins the persistent 32-byte Ed25519 `machine_pubkey` inside SubjectPublicKeyInfo (RFC 8410),
 *   NEVER the ephemeral leaf certificate DER hash (agent-server regenerates its self-signed
 *   certificate in memory on every restart).
 * - Enforces certificate validity window (`checkValidity`), RFC 8410 Ed25519 SPKI structure,
 *   Ed25519 signature algorithm OID (`1.3.101.112`), cryptographic self-signature verification,
 *   and constant-time 32-byte public key comparison.
 */
object Ed25519CertVerifier {
  const val ED25519_PUBKEY_BYTES = 32
  const val ED25519_SIGNATURE_BYTES = 64
  const val ED25519_OID = "1.3.101.112"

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
    if (sigAlgOid != ED25519_OID) {
      throw CertificateException(
        "peer TLS certificate signature algorithm is not Ed25519 (got $sigAlgOid)"
      )
    }
    if (outerSigAlg.parameters != null) {
      throw CertificateException("peer TLS certificate Ed25519 outer signature algorithm must omit parameters")
    }

    val innerSigAlg = bcCert.tbsCertificate?.signature
      ?: throw CertificateException("peer TLS certificate missing TBSCertificate signature algorithm")
    val innerSigAlgOid = innerSigAlg.algorithm?.id
    if (innerSigAlgOid != ED25519_OID) {
      throw CertificateException(
        "peer TLS certificate TBSCertificate signature algorithm is not Ed25519 (got $innerSigAlgOid)"
      )
    }
    if (innerSigAlg.parameters != null) {
      throw CertificateException("peer TLS certificate Ed25519 TBSCertificate signature algorithm must omit parameters")
    }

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
 * Custom X509ExtendedTrustManager replacing CA verification with Ed25519 SPKI
 * self-signature verification and optional constant-time public key pinning.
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
    // Ed25519 peer leaf certificate on the active SSLSession (self-signed peer certs have no CA SAN).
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
