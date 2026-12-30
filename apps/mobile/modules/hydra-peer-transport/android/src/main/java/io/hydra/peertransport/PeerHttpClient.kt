package io.hydra.peertransport

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.TlsVersion
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.cert.CertificateException
import java.security.cert.X509Certificate

data class PeerHttpResult(
  val status: Int,
  val body: String,
  val certPubKeyB64: String
)

object PeerAddressValidator {
  private val HOSTNAME_RE = Regex("^[a-zA-Z0-9.-]{1,253}$")
  private val PORT_RE = Regex("^[1-9][0-9]{0,4}$")
  private val IPV6_RE = Regex("^[0-9a-fA-F:]+$")

  @Throws(IllegalArgumentException::class)
  fun validateHostPort(raw: String): String {
    val addr = raw.trim()
    if (addr.isEmpty() || addr.any { it.code < 0x20 || it.code == 0x7f } ||
      addr.contains(' ') || addr.contains('\t') || addr.contains('/') ||
      addr.contains('@') || addr.contains('?') || addr.contains('#')
    ) {
      throw IllegalArgumentException("Invalid peer address: $raw")
    }

    val host: String
    val portStr: String
    val isIpv6: Boolean

    if (addr.startsWith("[")) {
      val closeIdx = addr.indexOf(']')
      if (closeIdx <= 1 || closeIdx + 1 >= addr.length || addr[closeIdx + 1] != ':') {
        throw IllegalArgumentException("Invalid bracketed IPv6 peer address: $raw")
      }
      host = addr.substring(1, closeIdx)
      portStr = addr.substring(closeIdx + 2)
      isIpv6 = true
    } else {
      val firstColon = addr.indexOf(':')
      val lastColon = addr.lastIndexOf(':')
      if (firstColon <= 0 || firstColon != lastColon) {
        throw IllegalArgumentException("Invalid peer host:port: $raw")
      }
      host = addr.substring(0, firstColon)
      portStr = addr.substring(firstColon + 1)
      isIpv6 = false
    }

    if (!PORT_RE.matches(portStr)) {
      throw IllegalArgumentException("Invalid peer port: $portStr")
    }
    val port = portStr.toInt()
    if (port < 1 || port > 65535) {
      throw IllegalArgumentException("Peer port out of range: $port")
    }

    if (isIpv6) {
      if (!IPV6_RE.matches(host) || !host.contains(':') || host.replace(":", "").all { it == '0' }) {
        throw IllegalArgumentException("Invalid IPv6 host: $host")
      }
      return "[$host]:$portStr"
    }

    if (host.startsWith("-") || !HOSTNAME_RE.matches(host) || host == "0.0.0.0") {
      throw IllegalArgumentException("Invalid peer host: $host")
    }
    return "$host:$portStr"
  }

  @Throws(IllegalArgumentException::class)
  fun validatePeerWebSocketUrl(rawUrl: String): String {
    val trimmed = rawUrl.trim()
    if (!trimmed.startsWith("wss://") || !trimmed.endsWith("/ws/peer")) {
      throw IllegalArgumentException("Peer WebSocket URL must use wss://<host:port>/ws/peer")
    }
    val authority = trimmed.removePrefix("wss://").removeSuffix("/ws/peer")
    val normalizedAuthority = validateHostPort(authority)
    return "wss://$normalizedAuthority/ws/peer"
  }
}

object PeerHttpClient {
  private const val MAX_RESPONSE_BODY_BYTES = 64 * 1024
  private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

  @Throws(IOException::class, IllegalArgumentException::class)
  fun getPeerInfo(
    address: String,
    expectedPubKeyB64: String?,
    timeoutMs: Long = 10_000L
  ): PeerHttpResult {
    val normAddr = PeerAddressValidator.validateHostPort(address)
    val expectedPubKey = expectedPubKeyB64?.takeIf { it.isNotBlank() }?.let {
      Ed25519CertVerifier.decodePubKeyBase64Strict(it)
    }
    val client = PinnedOkHttpFactory.build(
      expectedPubKey = expectedPubKey,
      connectTimeoutMs = timeoutMs,
      readTimeoutMs = timeoutMs,
      writeTimeoutMs = timeoutMs
    )
    try {
      val req = Request.Builder()
        .url("https://$normAddr/peer/info")
        .get()
        .header("Accept", "application/json")
        .build()
      return executeCapped(client, req, expectedPubKey)
    } finally {
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    }
  }

  @Throws(IOException::class, IllegalArgumentException::class)
  fun postPeerPair(
    address: String,
    bodyJson: String,
    expectedPubKeyB64: String?,
    timeoutMs: Long = 10_000L
  ): PeerHttpResult {
    val normAddr = PeerAddressValidator.validateHostPort(address)
    val expectedPubKey = expectedPubKeyB64?.takeIf { it.isNotBlank() }?.let {
      Ed25519CertVerifier.decodePubKeyBase64Strict(it)
    }
    val client = PinnedOkHttpFactory.build(
      expectedPubKey = expectedPubKey,
      connectTimeoutMs = timeoutMs,
      readTimeoutMs = timeoutMs,
      writeTimeoutMs = timeoutMs
    )
    try {
      val req = Request.Builder()
        .url("https://$normAddr/peer/pair")
        .post(bodyJson.toRequestBody(JSON_MEDIA_TYPE))
        .header("Accept", "application/json")
        .build()
      return executeCapped(client, req, expectedPubKey)
    } finally {
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    }
  }

  private fun executeCapped(
    client: okhttp3.OkHttpClient,
    request: Request,
    expectedPubKey: ByteArray?
  ): PeerHttpResult {
    client.newCall(request).execute().use { resp ->
      val handshake = resp.handshake
        ?: throw IOException("peer HTTP response missing TLS handshake")
      if (handshake.tlsVersion != TlsVersion.TLS_1_3) {
        throw IOException(
          "peer HTTP response did not negotiate TLS 1.3 (got ${handshake.tlsVersion})"
        )
      }
      val x509Chain = handshake.peerCertificates
        .filterIsInstance<X509Certificate>()
        .toTypedArray()
      val pubKeyBytes = try {
        if (expectedPubKey != null) {
          Ed25519CertVerifier.verifyPinnedPubKey(x509Chain, expectedPubKey)
        } else {
          Ed25519CertVerifier.extractAndVerifyEd25519PubKey(x509Chain)
        }
      } catch (e: CertificateException) {
        throw IOException("peer TLS certificate verification failed: ${e.message}", e)
      }
      val certPubKeyB64 = Ed25519CertVerifier.encodePubKeyBase64(pubKeyBytes)

      val rawBody = resp.body?.byteStream()?.use { stream ->
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var total = 0
        while (true) {
          val n = stream.read(buf)
          if (n <= 0) break
          total += n
          if (total > MAX_RESPONSE_BODY_BYTES) {
            throw IOException("peer HTTP response exceeded $MAX_RESPONSE_BODY_BYTES byte limit")
          }
          out.write(buf, 0, n)
        }
        out.toString(Charsets.UTF_8.name())
      } ?: ""

      return PeerHttpResult(
        status = resp.code,
        body = rawBody,
        certPubKeyB64 = certPubKeyB64
      )
    }
  }
}
