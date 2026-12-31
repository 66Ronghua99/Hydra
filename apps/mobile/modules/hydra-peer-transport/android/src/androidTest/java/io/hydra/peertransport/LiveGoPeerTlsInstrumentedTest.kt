package io.hydra.peertransport

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.util.encoders.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Real Android Emulator (Conscrypt / BoringSSL) live TLS 1.3 integration test
 * against a live compiled Go `agent-server --peer-enabled` running on the host
 * (`10.0.2.2:<port>`).
 *
 * Proves that:
 * 1. Android BoringSSL/Conscrypt negotiates TLS 1.3 seamlessly with Go's dual-cert
 *    Peer Server (receiving the ephemeral ECDSA P-256 cert bound to the node's
 *    persistent Ed25519 machine_pubkey via OID 1.3.6.1.4.1.61345.1.1).
 * 2. Both pinned and unpinned `GET /peer/info` extract and verify the exact
 *    persistent 32-byte Ed25519 `machine_pubkey`.
 * 3. Wrong pinned `machine_pubkey` fails closed on real Conscrypt.
 * 4. `POST /peer/pair` succeeds with the live 6-digit code and channel-bound cert pubkey.
 * 5. `wss://<addr>/ws/peer` establishes a real TLS 1.3 pinned WebSocket and receives
 *    Go `agent-server`'s `auth_challenge` frame.
 */
@RunWith(AndroidJUnit4::class)
class LiveGoPeerTlsInstrumentedTest {

  private fun requireArg(name: String): String {
    val args = InstrumentationRegistry.getArguments()
    val value = args.getString(name)?.trim()
    assertFalse(
      "Missing required instrumentation arg '$name' (pass -Pandroid.testInstrumentationRunnerArguments.$name=...)",
      value.isNullOrEmpty()
    )
    return value!!
  }

  private fun generateFreshEd25519PubKeyBase64(): String {
    val gen = Ed25519KeyPairGenerator()
    gen.init(Ed25519KeyGenerationParameters(SecureRandom()))
    val kp = gen.generateKeyPair()
    val pubBytes = (kp.public as Ed25519PublicKeyParameters).encoded
    assertEquals(32, pubBytes.size)
    return Base64.toBase64String(pubBytes)
  }

  @Test
  fun liveGoPeerInfoSucceedsOverAndroidConscryptTls13PinnedAndUnpinned() {
    val addr = requireArg("hydraPeerAddr")
    val expectedPubKey = requireArg("hydraExpectedPubKey")
    val expectedMachineId = requireArg("hydraMachineId")

    // 1. Pinned mode (known Ed25519 machine_pubkey).
    val pinned = PeerHttpClient.getPeerInfo(addr, expectedPubKey, 10_000L)
    assertEquals(200, pinned.status)
    assertEquals(expectedPubKey, pinned.certPubKeyB64)
    val pinnedJson = JSONObject(pinned.body)
    assertEquals(expectedMachineId, pinnedJson.getString("machine_id"))
    assertEquals(expectedPubKey, pinnedJson.getString("machine_pubkey"))

    // 2. Unpinned extract mode (channel binding for discovery / manual pairing).
    val unpinned = PeerHttpClient.getPeerInfo(addr, null, 10_000L)
    assertEquals(200, unpinned.status)
    assertEquals(expectedPubKey, unpinned.certPubKeyB64)
    val unpinnedJson = JSONObject(unpinned.body)
    assertEquals(expectedMachineId, unpinnedJson.getString("machine_id"))
    assertEquals(expectedPubKey, unpinnedJson.getString("machine_pubkey"))
  }

  @Test
  fun liveGoPeerWrongPinnedPubKeyFailsClosedOnConscrypt() {
    val addr = requireArg("hydraPeerAddr")
    val expectedPubKey = requireArg("hydraExpectedPubKey")
    var wrongPubKey = generateFreshEd25519PubKeyBase64()
    while (wrongPubKey == expectedPubKey) {
      wrongPubKey = generateFreshEd25519PubKeyBase64()
    }

    try {
      PeerHttpClient.getPeerInfo(addr, wrongPubKey, 10_000L)
      fail("Expected pinned TLS handshake with wrong Ed25519 pubkey to fail closed")
    } catch (_: IOException) {
      // Expected SSLHandshakeException / SSLPeerUnverifiedException / IOException.
    }
  }

  @Test
  fun liveGoPeerPairAndPinnedWebSocketAuthChallenge() {
    val addr = requireArg("hydraPeerAddr")
    val expectedPubKey = requireArg("hydraExpectedPubKey")
    val expectedMachineId = requireArg("hydraMachineId")
    val pairingCode = requireArg("hydraPairingCode")

    val controllerPubKey = generateFreshEd25519PubKeyBase64()
    val pairReq = JSONObject().apply {
      put("code", pairingCode)
      put("controller_id", "ctrl-android-emulator-ci")
      put("controller_name", "Android Emulator CI")
      put("controller_pubkey", controllerPubKey)
    }

    val pairRes = PeerHttpClient.postPeerPair(addr, pairReq.toString(), expectedPubKey, 10_000L)
    assertEquals(
      "POST /peer/pair failed with status=${pairRes.status} body=${pairRes.body}",
      200,
      pairRes.status
    )
    assertEquals(expectedPubKey, pairRes.certPubKeyB64)
    val pairJson = JSONObject(pairRes.body)
    assertEquals(expectedMachineId, pairJson.getString("machine_id"))
    assertEquals(expectedPubKey, pairJson.getString("machine_pubkey"))

    // Open a real pinned WSS connection over Android Conscrypt TLS 1.3 and verify auth_challenge.
    val openLatch = CountDownLatch(1)
    val challengeLatch = CountDownLatch(1)
    val challengeFrameRef = AtomicReference<String?>(null)
    val wsErrorRef = AtomicReference<String?>(null)

    val wsMgr = PeerWebSocketManager { eventName, body ->
      when (eventName) {
        "onWebSocketOpen" -> openLatch.countDown()
        "onWebSocketMessage" -> {
          val isBinary = body["isBinary"] as? Boolean ?: false
          val data = body["data"] as? String
          if (!isBinary && data != null && challengeFrameRef.compareAndSet(null, data)) {
            challengeLatch.countDown()
          }
        }
        "onWebSocketError" -> {
          wsErrorRef.compareAndSet(null, body["message"]?.toString() ?: "ws error")
          openLatch.countDown()
          challengeLatch.countDown()
        }
      }
    }

    try {
      wsMgr.connect("emu-live-1", "wss://$addr/ws/peer", expectedPubKey)
      assertTrue(
        "Timed out waiting for pinned WSS open (err=${wsErrorRef.get()})",
        openLatch.await(10, TimeUnit.SECONDS)
      )
      assertTrue(
        "Timed out waiting for auth_challenge frame (err=${wsErrorRef.get()})",
        challengeLatch.await(10, TimeUnit.SECONDS)
      )
      assertEquals("Unexpected WebSocket error", null, wsErrorRef.get())

      val rawFrame = challengeFrameRef.get()
      assertNotNull("Expected auth_challenge JSON frame", rawFrame)
      val frameJson = JSONObject(rawFrame!!)
      assertEquals("auth_challenge", frameJson.getString("type"))
      val payload = frameJson.getJSONObject("payload")
      assertEquals(expectedMachineId, payload.getString("machine_id"))
      assertFalse(payload.getString("nonce").isBlank())
    } finally {
      wsMgr.closeAll()
    }
  }
}
