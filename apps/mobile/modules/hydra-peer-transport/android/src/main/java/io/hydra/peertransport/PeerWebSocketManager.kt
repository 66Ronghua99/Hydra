package io.hydra.peertransport

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.bouncycastle.util.encoders.Base64
import java.util.concurrent.ConcurrentHashMap

class PeerWebSocketManager(
  private val emitEvent: (eventName: String, body: Map<String, Any?>) -> Unit
) {
  private data class SocketEntry(
    val client: OkHttpClient,
    val webSocket: WebSocket
  )

  private val sockets = ConcurrentHashMap<String, SocketEntry>()

  fun connect(socketId: String, url: String, expectedPubKeyB64: String) {
    require(socketId.isNotBlank()) { "socketId must be non-empty" }
    val normalizedUrl = PeerAddressValidator.validatePeerWebSocketUrl(url)
    val expectedPubKey = Ed25519CertVerifier.decodePubKeyBase64Strict(expectedPubKeyB64)

    close(socketId, 1000, "replaced")

    val client = PinnedOkHttpFactory.build(
      expectedPubKey = expectedPubKey,
      connectTimeoutMs = 12_000L,
      readTimeoutMs = 0L, // Long-lived bidirectional WebSocket
      writeTimeoutMs = 15_000L,
      pingIntervalMs = 20_000L
    )

    val request = Request.Builder()
      .url(normalizedUrl)
      .build()

    lateinit var entry: SocketEntry
    val listener = object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (sockets[socketId] !== entry) return
        emitEvent("onWebSocketOpen", mapOf("socketId" to socketId))
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (sockets[socketId] !== entry) return
        emitEvent(
          "onWebSocketMessage",
          mapOf(
            "socketId" to socketId,
            "isBinary" to false,
            "data" to text
          )
        )
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (sockets[socketId] !== entry) return
        emitEvent(
          "onWebSocketMessage",
          mapOf(
            "socketId" to socketId,
            "isBinary" to true,
            "data" to Base64.toBase64String(bytes.toByteArray())
          )
        )
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(code, reason)
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (sockets.remove(socketId, entry)) {
          shutdownClient(entry.client)
          emitEvent(
            "onWebSocketClose",
            mapOf(
              "socketId" to socketId,
              "code" to code,
              "reason" to reason
            )
          )
        }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (sockets.remove(socketId, entry)) {
          shutdownClient(entry.client)
          val msg = t.message ?: t.javaClass.simpleName
          emitEvent(
            "onWebSocketError",
            mapOf(
              "socketId" to socketId,
              "message" to msg
            )
          )
          emitEvent(
            "onWebSocketClose",
            mapOf(
              "socketId" to socketId,
              "code" to 1006,
              "reason" to msg
            )
          )
        }
      }
    }

    val ws = client.newWebSocket(request, listener)
    entry = SocketEntry(client, ws)
    sockets[socketId] = entry
  }

  fun sendText(socketId: String, text: String): Boolean {
    val entry = sockets[socketId] ?: return false
    return entry.webSocket.send(text)
  }

  fun sendBinaryBase64(socketId: String, base64Data: String): Boolean {
    val entry = sockets[socketId] ?: return false
    val raw = Base64.decode(base64Data)
    return entry.webSocket.send(raw.toByteString(0, raw.size))
  }

  fun close(socketId: String, code: Int = 1000, reason: String = "") {
    val entry = sockets.remove(socketId) ?: return
    val safeCode = if (code in 1000..4999) code else 1000
    try {
      entry.webSocket.close(safeCode, reason.take(120))
    } catch (_: Exception) {
      entry.webSocket.cancel()
    }
    shutdownClient(entry.client)
  }

  fun closeAll() {
    val keys = sockets.keys.toList()
    for (key in keys) {
      close(key, 1001, "module_destroyed")
    }
  }

  private fun shutdownClient(client: OkHttpClient) {
    try {
      client.dispatcher.executorService.shutdown()
      client.connectionPool.evictAll()
    } catch (_: Exception) {
      // Best-effort cleanup.
    }
  }
}
