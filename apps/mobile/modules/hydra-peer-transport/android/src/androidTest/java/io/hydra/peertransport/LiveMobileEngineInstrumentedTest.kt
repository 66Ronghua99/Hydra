package io.hydra.peertransport

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

/**
 * Real Android API 34 KVM Emulator instrumented test exercising the compiled
 * Go 1.26 pure-Go (`-tags nosqlite`) `libhydra_mobile_hub.so` in-process gateway
 * end-to-end against a real Go `agent-server --peer-enabled` (`10.0.2.2:<port>`):
 *
 * 1. Boots `HydraMobileNative.nativeStart` with a 32-byte hardware-style Ed25519 seed.
 * 2. Exchanges one-time `bootstrap_token` -> session cookie (`hydra_desktop_session`).
 * 3. Verifies `GET /api/auth/me` reports `desktop_local` with `has_local_agent=false`.
 * 4. Pairs with real Go `agent-server :7331` via `POST /api/peers/pair`.
 * 5. Polls `GET /api/machines` until the paired Go `agent-server` is `online: true`.
 * 6. Signs a real Ed25519 write RPC (`set_machine_mode`) via `POST /api/desktop/sign`
 *    and dispatches it to `POST /api/machines/{id}/rpc`, verifying live `ControlGuard`
 *    acceptance (`readonly` -> `control`).
 * 7. Exercises `nativePause` -> `nativeResume` -> `nativeStop` cleanly.
 */
@RunWith(AndroidJUnit4::class)
class LiveMobileEngineInstrumentedTest {

  private val jsonMedia = "application/json; charset=utf-8".toMediaType()

  private fun requireArg(name: String): String {
    val value = InstrumentationRegistry.getArguments().getString(name)?.trim()
    assertFalse("Missing instrumentation arg '$name'", value.isNullOrEmpty())
    return value!!
  }

  private fun randomSeedHex(): String {
    val raw = ByteArray(32)
    SecureRandom().nextBytes(raw)
    return raw.joinToString("") { "%02x".format(it) }
  }

  @Test
  fun liveMobileGoEnginePairsAndExecutesSignedWriteRpcAgainstGoAgentServer() {
    val peerAddr = requireArg("hydraPeerAddr")
    val expectedMachineId = requireArg("hydraMachineId")
    val pairingCode = requireArg("hydraPairingCode")

    val targetContext = InstrumentationRegistry.getInstrumentation().targetContext
    val dataDir = File(targetContext.cacheDir, "hydra-emu-engine-${System.currentTimeMillis()}").apply {
      mkdirs()
    }

    HydraMobileNative.ensureLoaded()
    val seedHex = randomSeedHex()
    val startJson = JSONObject(
      HydraMobileNative.nativeStart(dataDir.absolutePath, "", seedHex, "Android Emulator Engine")
    )
    assertTrue("nativeStart failed: $startJson", startJson.optBoolean("ok", false))

    val baseUrl = startJson.getString("base_url")
    val bootstrapToken = startJson.getString("bootstrap_token")
    assertTrue("Expected strict loopback baseUrl, got $baseUrl", baseUrl.startsWith("http://127.0.0.1:"))

    val client = OkHttpClient.Builder()
      .connectTimeout(10, TimeUnit.SECONDS)
      .readTimeout(20, TimeUnit.SECONDS)
      .build()

    try {
      // 1. Exchange one-time bootstrap token for loopback session cookie.
      val bootBody = JSONObject().put("token", bootstrapToken).toString()
      val bootReq = Request.Builder()
        .url("$baseUrl/api/desktop/bootstrap")
        .header("Origin", baseUrl)
        .header("Sec-Fetch-Site", "same-origin")
        .post(bootBody.toRequestBody(jsonMedia))
        .build()
      val sessionCookie: String
      client.newCall(bootReq).execute().use { resp ->
        assertEquals("Bootstrap exchange failed: ${resp.body?.string()}", 200, resp.code)
        val rawCookie = resp.headers("Set-Cookie")
          .firstOrNull { it.startsWith("hydra_desktop_session=") }
          ?: throw AssertionError("Missing hydra_desktop_session cookie")
        sessionCookie = rawCookie.substringBefore(';')
      }

      // 2. Verify /api/auth/me reports desktop_local with has_local_agent=false.
      val meReq = Request.Builder()
        .url("$baseUrl/api/auth/me")
        .header("Cookie", sessionCookie)
        .get()
        .build()
      client.newCall(meReq).execute().use { resp ->
        val body = resp.body?.string().orEmpty()
        assertEquals("GET /api/auth/me failed: $body", 200, resp.code)
        val meJson = JSONObject(body)
        assertEquals("desktop_local", meJson.getString("auth_mode"))
        assertFalse("mobile engine must report has_local_agent=false", meJson.getBoolean("has_local_agent"))
      }

      // 3. Pair with real Go agent-server over TLS 1.3 via in-process Go PeerClientManager.
      val pairBody = JSONObject()
        .put("address", peerAddr)
        .put("code", pairingCode)
        .toString()
      val pairReq = Request.Builder()
        .url("$baseUrl/api/peers/pair")
        .header("Cookie", sessionCookie)
        .header("Origin", baseUrl)
        .header("Sec-Fetch-Site", "same-origin")
        .post(pairBody.toRequestBody(jsonMedia))
        .build()
      client.newCall(pairReq).execute().use { resp ->
        val body = resp.body?.string().orEmpty()
        assertEquals("POST /api/peers/pair failed: $body", 200, resp.code)
        val peerObj = JSONObject(body).getJSONObject("peer")
        assertEquals(expectedMachineId, peerObj.getString("machine_id"))
      }

      // 4. Poll GET /api/machines until the paired Go agent-server is online.
      var online = false
      val deadline = System.currentTimeMillis() + 15_000L
      while (System.currentTimeMillis() < deadline && !online) {
        val machReq = Request.Builder()
          .url("$baseUrl/api/machines")
          .header("Cookie", sessionCookie)
          .get()
          .build()
        client.newCall(machReq).execute().use { resp ->
          val body = resp.body?.string().orEmpty()
          assertEquals("GET /api/machines failed: $body", 200, resp.code)
          val arr = JSONObject(body).getJSONArray("machines")
          for (i in 0 until arr.length()) {
            val m = arr.getJSONObject(i)
            if (m.getString("machine_id") == expectedMachineId && m.optBoolean("online", false)) {
              online = true
              break
            }
          }
        }
        if (!online) Thread.sleep(200)
      }
      assertTrue("Paired Go agent-server $expectedMachineId did not come online within 15s", online)

      // 5. Execute a real Ed25519-signed write RPC (set_machine_mode readonly -> control).
      for (targetMode in listOf("readonly", "control")) {
        val signPayload = JSONObject()
          .put("machine_id", expectedMachineId)
          .put("action", "set_machine_mode")
          .put("payload", JSONObject().put("mode", targetMode))
          .toString()
        val signReq = Request.Builder()
          .url("$baseUrl/api/desktop/sign")
          .header("Cookie", sessionCookie)
          .header("Origin", baseUrl)
          .header("Sec-Fetch-Site", "same-origin")
          .post(signPayload.toRequestBody(jsonMedia))
          .build()
        val signedEnvelope: JSONObject
        client.newCall(signReq).execute().use { resp ->
          val body = resp.body?.string().orEmpty()
          assertEquals("POST /api/desktop/sign failed: $body", 200, resp.code)
          signedEnvelope = JSONObject(body).getJSONObject("envelope")
        }

        val rpcBody = JSONObject()
          .put("action", "set_machine_mode")
          .put("payload", signedEnvelope)
          .toString()
        val rpcReq = Request.Builder()
          .url("$baseUrl/api/machines/$expectedMachineId/rpc")
          .header("Cookie", sessionCookie)
          .header("Origin", baseUrl)
          .header("Sec-Fetch-Site", "same-origin")
          .post(rpcBody.toRequestBody(jsonMedia))
          .build()
        client.newCall(rpcReq).execute().use { resp ->
          val body = resp.body?.string().orEmpty()
          assertEquals("Signed write RPC ($targetMode) failed: $body", 200, resp.code)
          val frame = JSONObject(body)
          assertFalse("Unexpected RPC error: $body", frame.has("error") && !frame.isNull("error"))
        }
      }

      // 6. Exercise Pause -> Resume lifecycle cleanly.
      val pauseJson = JSONObject(HydraMobileNative.nativePause())
      assertTrue("nativePause failed: $pauseJson", pauseJson.optBoolean("ok", false))
      val resumeJson = JSONObject(HydraMobileNative.nativeResume())
      assertTrue("nativeResume failed: $resumeJson", resumeJson.optBoolean("ok", false))
    } finally {
      val stopJson = JSONObject(HydraMobileNative.nativeStop())
      assertTrue("nativeStop failed: $stopJson", stopJson.optBoolean("ok", false))
      dataDir.deleteRecursively()
    }
  }
}
