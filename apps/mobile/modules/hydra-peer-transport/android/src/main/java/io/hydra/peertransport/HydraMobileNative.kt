package io.hydra.peertransport

/**
 * JNI bridge into the in-process Go 1.26 pure-Go (`-tags nosqlite`) shared
 * library `libhydra_mobile_hub.so` built from `cmd/mobilehub`.
 *
 * ProGuard/R8 rules in `consumer-rules.pro` preserve this class and its native
 * method signatures in release builds.
 */
object HydraMobileNative {
  @Volatile
  private var loaded = false

  @Synchronized
  fun ensureLoaded() {
    if (!loaded) {
      System.loadLibrary("hydra_mobile_hub")
      loaded = true
    }
  }

  external fun nativeStart(
    dataDir: String,
    webDistDir: String,
    seedHex: String,
    controllerName: String
  ): String

  external fun nativeStop(): String

  external fun nativePause(): String

  external fun nativeResume(): String

  external fun nativeInjectMdns(
    machineId: String,
    name: String,
    addressesCsv: String,
    port: Int
  ): String

  external fun nativeRemoveMdns(machineId: String): String
}
