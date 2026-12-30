package io.hydra.peertransport

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class HydraPeerTransportModule : Module() {
  private val wsManager = PeerWebSocketManager { eventName, body ->
    sendEvent(eventName, body)
  }

  private val mdnsManager = MdnsDiscoveryManager(
    contextProvider = { appContext.reactContext },
    emitEvent = { eventName, body -> sendEvent(eventName, body) }
  )

  override fun definition() = ModuleDefinition {
    Name("HydraPeerTransport")

    Events(
      "onWebSocketOpen",
      "onWebSocketMessage",
      "onWebSocketError",
      "onWebSocketClose",
      "onMdnsPeerFound",
      "onMdnsPeerLost",
      "onMdnsDiscoveryStopped"
    )

    AsyncFunction("peerInfo") { address: String, expectedPubKeyB64: String?, timeoutMs: Double? ->
      val res = PeerHttpClient.getPeerInfo(
        address = address,
        expectedPubKeyB64 = expectedPubKeyB64,
        timeoutMs = (timeoutMs ?: 10_000.0).toLong()
      )
      mapOf(
        "status" to res.status,
        "body" to res.body,
        "certPubKeyB64" to res.certPubKeyB64
      )
    }

    AsyncFunction("peerPair") { address: String, bodyJson: String, expectedPubKeyB64: String?, timeoutMs: Double? ->
      val res = PeerHttpClient.postPeerPair(
        address = address,
        bodyJson = bodyJson,
        expectedPubKeyB64 = expectedPubKeyB64,
        timeoutMs = (timeoutMs ?: 10_000.0).toLong()
      )
      mapOf(
        "status" to res.status,
        "body" to res.body,
        "certPubKeyB64" to res.certPubKeyB64
      )
    }

    Function("wsConnect") { socketId: String, url: String, expectedPubKeyB64: String ->
      wsManager.connect(socketId, url, expectedPubKeyB64)
    }

    Function("wsSendText") { socketId: String, text: String ->
      wsManager.sendText(socketId, text)
    }

    Function("wsSendBinaryBase64") { socketId: String, base64Data: String ->
      wsManager.sendBinaryBase64(socketId, base64Data)
    }

    Function("wsClose") { socketId: String, code: Int?, reason: String? ->
      wsManager.close(socketId, code ?: 1000, reason ?: "")
    }

    AsyncFunction("startMdnsDiscovery") { maxDurationMs: Double? ->
      mdnsManager.start((maxDurationMs ?: 30_000.0).toLong())
    }

    Function("stopMdnsDiscovery") {
      mdnsManager.stop()
    }

    OnDestroy {
      wsManager.closeAll()
      mdnsManager.destroy()
    }
  }
}
