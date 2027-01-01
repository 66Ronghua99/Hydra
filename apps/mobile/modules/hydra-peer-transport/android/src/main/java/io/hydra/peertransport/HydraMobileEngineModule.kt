package io.hydra.peertransport

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Expo native module hosting the in-process pure-Go Hydra mobile-local gateway
 * (`libhydra_mobile_hub.so`), Android NSD/mDNS LAN discovery forwarding, shared
 * `assets/hydra-web/` extraction, and loopback-authenticated native downloads.
 */
class HydraMobileEngineModule : Module() {
  private val activePort = AtomicInteger(0)
  private val serviceNameToMachineId = ConcurrentHashMap<String, String>()

  private val mdnsManager = MdnsDiscoveryManager(
    contextProvider = { appContext.reactContext },
    emitEvent = { eventName, body -> handleMdnsEvent(eventName, body) }
  )

  private fun handleMdnsEvent(eventName: String, body: Map<String, Any?>) {
    if (activePort.get() <= 0) return
    try {
      when (eventName) {
        "onMdnsPeerFound" -> {
          val serviceName = body["serviceName"] as? String ?: ""
          val machineId = body["machineId"] as? String ?: return
          val name = body["name"] as? String ?: machineId
          val address = body["address"] as? String ?: return
          val port = (body["port"] as? Number)?.toInt() ?: 7331
          if (serviceName.isNotEmpty()) {
            serviceNameToMachineId[serviceName] = machineId
          }
          HydraMobileNative.nativeInjectMdns(machineId, name, address, port)
        }
        "onMdnsPeerLost" -> {
          val serviceName = body["serviceName"] as? String ?: return
          val machineId = serviceNameToMachineId.remove(serviceName) ?: serviceName
          HydraMobileNative.nativeRemoveMdns(machineId)
        }
      }
    } catch (_: Exception) {
      // Best-effort LAN discovery forwarding; never crash background NSD thread.
    }
  }

  private fun startMdnsSafely() {
    try {
      mdnsManager.start(60_000L)
    } catch (_: Exception) {
      // Emulator / Wi-Fi-disabled environments continue working via QR & manual pairing.
    }
  }

  override fun definition() = ModuleDefinition {
    Name("HydraMobileEngine")

    AsyncFunction("startEngine") { seedHex: String, controllerName: String? ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("Android application context is unavailable")
      HydraMobileNative.ensureLoaded()

      val dataDir = File(ctx.filesDir, "hydra-mobile-engine").apply { mkdirs() }
      val webDistDir = WebAssetsExtractor.ensureExtracted(ctx)
      val rawJson = HydraMobileNative.nativeStart(
        dataDir.absolutePath,
        webDistDir,
        seedHex,
        controllerName?.trim().orEmpty().ifEmpty { "Hydra Android" }
      )
      val obj = JSONObject(rawJson)
      if (!obj.optBoolean("ok", false)) {
        throw IllegalStateException(obj.optString("error", "failed to start mobile engine"))
      }

      val port = obj.getInt("port")
      activePort.set(port)
      startMdnsSafely()

      mapOf(
        "port" to port,
        "bootstrapToken" to obj.getString("bootstrap_token"),
        "baseUrl" to obj.getString("base_url"),
        "controllerId" to obj.getString("controller_id"),
        "controllerPubKey" to obj.getString("controller_pubkey")
      )
    }

    AsyncFunction("pauseEngine") {
      mdnsManager.stop()
      if (activePort.get() <= 0) return@AsyncFunction true
      HydraMobileNative.ensureLoaded()
      val obj = JSONObject(HydraMobileNative.nativePause())
      if (!obj.optBoolean("ok", false)) {
        throw IllegalStateException(obj.optString("error", "failed to pause mobile engine"))
      }
      true
    }

    AsyncFunction("resumeEngine") {
      if (activePort.get() <= 0) return@AsyncFunction false
      HydraMobileNative.ensureLoaded()
      val obj = JSONObject(HydraMobileNative.nativeResume())
      if (!obj.optBoolean("ok", false)) {
        throw IllegalStateException(obj.optString("error", "failed to resume mobile engine"))
      }
      startMdnsSafely()
      true
    }

    AsyncFunction("stopEngine") {
      mdnsManager.stop()
      serviceNameToMachineId.clear()
      activePort.set(0)
      try {
        HydraMobileNative.ensureLoaded()
        HydraMobileNative.nativeStop()
      } catch (_: UnsatisfiedLinkError) {
        // Native library was never loaded.
      }
      true
    }

    AsyncFunction("downloadUrl") { url: String, filename: String? ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("Android application context is unavailable")
      val port = activePort.get()
      LocalLoopbackDownloader.downloadAndShare(ctx, port, url, filename)
    }

    AsyncFunction("installApkUpdate") { downloadUrl: String, expectedSha256: String, versionLabel: String? ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("Android application context is unavailable")
      ApkUpdateInstaller.downloadVerifyAndInstall(ctx, downloadUrl, expectedSha256, versionLabel)
    }

    OnDestroy {
      mdnsManager.destroy()
      serviceNameToMachineId.clear()
      if (activePort.getAndSet(0) > 0) {
        try {
          HydraMobileNative.nativeStop()
        } catch (_: Throwable) {
          // Ignore teardown errors.
        }
      }
    }
  }
}
