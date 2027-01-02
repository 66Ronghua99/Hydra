package io.hydra.peertransport

import android.content.Intent
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Expo native module hosting the in-process pure-Go Hydra mobile-local gateway
 * (`libhydra_mobile_hub.so`), Android NSD/mDNS LAN discovery forwarding, shared
 * `assets/hydra-web/` extraction, loopback-authenticated native downloads, and
 * native Android status-bar notifications with deep-link click routing.
 */
class HydraMobileEngineModule : Module() {
  private val activePort = AtomicInteger(0)
  private val serviceNameToMachineId = ConcurrentHashMap<String, String>()
  private val pendingNotificationTarget = AtomicReference<String?>(null)

  private val mdnsManager = MdnsDiscoveryManager(
    contextProvider = { appContext.reactContext },
    emitEvent = { eventName, body -> handleMdnsEvent(eventName, body) }
  )

  private fun captureNotificationIntent(intent: Intent?, emit: Boolean) {
    val ctx = appContext.reactContext ?: appContext.currentActivity?.applicationContext
    val targetJson = AndroidNotificationManager.extractNotificationTarget(ctx, intent) ?: return
    pendingNotificationTarget.set(targetJson)
    if (emit) {
      try {
        sendEvent("onNotificationClicked", mapOf("targetJson" to targetJson))
      } catch (_: Exception) {
        // JS listener may not be attached yet; target remains queued in pendingNotificationTarget.
      }
    }
  }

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

    Events("onNotificationClicked")

    OnCreate {
      appContext.reactContext?.let { ctx ->
        try {
          AndroidNotificationManager.ensureNotificationChannel(ctx)
        } catch (_: Exception) {
          // Best-effort channel creation on module startup.
        }
      }
      captureNotificationIntent(appContext.currentActivity?.intent, emit = false)
    }

    OnNewIntent { intent ->
      captureNotificationIntent(intent, emit = true)
    }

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

    AsyncFunction("saveFileBase64") { base64: String, filename: String, mimeType: String? ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("Android application context is unavailable")
      LocalLoopbackDownloader.saveFileBase64(ctx, base64, filename, mimeType)
    }

    AsyncFunction("installApkUpdate") { downloadUrl: String, expectedSha256: String, versionLabel: String? ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("Android application context is unavailable")
      ApkUpdateInstaller.downloadVerifyAndInstall(ctx, downloadUrl, expectedSha256, versionLabel)
    }

    AsyncFunction("getNotificationPermission") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(AndroidNotificationManager.PERMISSION_UNSUPPORTED)
        return@AsyncFunction
      }
      AndroidNotificationManager.getPermissionStatus(ctx, appContext.permissions) { status ->
        promise.resolve(status)
      }
    }

    AsyncFunction("requestNotificationPermission") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(AndroidNotificationManager.PERMISSION_UNSUPPORTED)
        return@AsyncFunction
      }
      AndroidNotificationManager.requestPermission(ctx, appContext.permissions) { status ->
        promise.resolve(status)
      }
    }

    AsyncFunction("sendNotification") { title: String, body: String?, tag: String?, targetJson: String? ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      AndroidNotificationManager.sendNotification(ctx, title, body, tag, targetJson)
    }

    AsyncFunction("consumePendingNotificationTarget") {
      val ctx = appContext.reactContext ?: appContext.currentActivity?.applicationContext
      val fromActivity = AndroidNotificationManager.extractNotificationTarget(
        ctx,
        appContext.currentActivity?.intent
      )
      if (fromActivity != null) {
        pendingNotificationTarget.set(null)
        return@AsyncFunction fromActivity
      }
      pendingNotificationTarget.getAndSet(null)
    }

    OnDestroy {
      mdnsManager.destroy()
      serviceNameToMachineId.clear()
      pendingNotificationTarget.set(null)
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
