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
import java.util.concurrent.atomic.AtomicReference

class PeerWebSocketManager(
  private val emitEvent: (eventName: String, body: Map<String, Any?>) -> Unit
) {
  companion object {
    // Hard cap matching Hydra's 10 MiB media payload + framing overhead, preventing
    // malicious or corrupt peers from exhausting the JS/bridge heap on a single frame.
    const val MAX_BINARY_FRAME_BYTES = 12 * 1024 * 1024
  }

  private class SocketEntry(
    val client: OkHttpClient,
    val webSocket: AtomicReference<WebSocket?> = AtomicReference(null)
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

    val entry = SocketEntry(client)
    sockets[socketId] = entry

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
        if (bytes.size > MAX_BINARY_FRAME_BYTES) {
          if (sockets.remove(socketId, entry)) {
            val msg = "binary frame size ${bytes.size} exceeds $MAX_BINARY_FRAME_BYTES byte limit"
            entry.webSocket.set(null)
            try {
              webSocket.close(1009, "message too big")
            } catch (_: Exception) {
              webSocket.cancel()
            }
            shutdownClient(entry.client)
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
                "code" to 1009,
                "reason" to msg
              )
            )
          }
          return
        }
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
          entry.webSocket.set(null)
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
          entry.webSocket.set(null)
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

    val ws = try {
      client.newWebSocket(request, listener)
    } catch (e: Throwable) {
      if (sockets.remove(socketId, entry)) {
        shutdownClient(entry.client)
      }
      throw e
    }
    entry.webSocket.set(ws)
    if (sockets[socketId] !== entry) {
      // Closed or failed concurrently before webSocket reference was published.
      entry.webSocket.set(null)
      ws.cancel()
    }
  }

  fun sendText(socketId: String, text: String): Boolean {
    val ws = sockets[socketId]?.webSocket?.get() ?: return false
    return ws.send(text)
  }

  fun sendBinaryBase64(socketId: String, base64Data: String): Boolean {
    val ws = sockets[socketId]?.webSocket?.get() ?: return false
    val raw = Base64.decode(base64Data)
    return ws.send(raw.toByteString(0, raw.size))
  }

  fun close(socketId: String, code: Int = 1000, reason: String = "") {
    val entry = sockets.remove(socketId) ?: return
    val safeCode = if (code in 1000..4999) code else 1000
    val ws = entry.webSocket.getAndSet(null)
    if (ws != null) {
      try {
        ws.close(safeCode, reason.take(120))
      } catch (_: Exception) {
        ws.cancel()
      }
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
