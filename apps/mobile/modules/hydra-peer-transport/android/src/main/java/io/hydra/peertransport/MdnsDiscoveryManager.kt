package io.hydra.peertransport

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import java.net.Inet6Address
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Android LAN mDNS peer browser for `_hydra-peer._tcp.` backed by `NsdManager`
 * and a strictly lifecycle-bounded `WifiManager.MulticastLock`.
 */
class MdnsDiscoveryManager(
  private val contextProvider: () -> Context?,
  private val emitEvent: (eventName: String, body: Map<String, Any?>) -> Unit
) {
  companion object {
    const val SERVICE_TYPE = "_hydra-peer._tcp."
    private const val DEFAULT_PEER_PORT = 7331
    private const val DEFAULT_MAX_SCAN_MS = 30_000L
    private const val MAX_SCAN_CAP_MS = 120_000L
  }

  private val lock = Any()
  private val resolveExecutor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "hydra-mdns-resolve").apply { isDaemon = true }
  }
  private val watchdogScheduler = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "hydra-mdns-watchdog").apply { isDaemon = true }
  }

  private var nsdManager: NsdManager? = null
  private var discoveryListener: NsdManager.DiscoveryListener? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var watchdogFuture: ScheduledFuture<*>? = null
  private var active = false

  fun start(maxDurationMs: Long = DEFAULT_MAX_SCAN_MS) {
    val ctx = contextProvider()?.applicationContext
      ?: throw IllegalStateException("Android application context is unavailable")
    val duration = maxDurationMs.coerceIn(2_000L, MAX_SCAN_CAP_MS)

    synchronized(lock) {
      stopLocked()

      val nsd = ctx.getSystemService(Context.NSD_SERVICE) as? NsdManager
        ?: throw IllegalStateException("Android NsdManager is unavailable")
      val wifi = ctx.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      val mLock = wifi?.createMulticastLock("hydra-peer-mdns")?.apply {
        setReferenceCounted(false)
        acquire()
      }

      val listener = object : NsdManager.DiscoveryListener {
        override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
          stop()
        }

        override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
          stop()
        }

        override fun onDiscoveryStarted(serviceType: String) {
          // Discovery running.
        }

        override fun onDiscoveryStopped(serviceType: String) {
          // Discovery stopped.
        }

        override fun onServiceFound(serviceInfo: NsdServiceInfo) {
          if (!serviceInfo.serviceType.contains("_hydra-peer")) return
          enqueueResolve(nsd, serviceInfo)
        }

        override fun onServiceLost(serviceInfo: NsdServiceInfo) {
          emitEvent(
            "onMdnsPeerLost",
            mapOf("serviceName" to serviceInfo.serviceName)
          )
        }
      }

      nsdManager = nsd
      discoveryListener = listener
      multicastLock = mLock
      active = true

      try {
        nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
      } catch (e: Exception) {
        stopLocked()
        throw e
      }

      watchdogFuture = watchdogScheduler.schedule(
        { stop() },
        duration,
        TimeUnit.MILLISECONDS
      )
    }
  }

  fun stop() {
    val wasActive = synchronized(lock) {
      stopLocked()
    }
    if (wasActive) {
      emitEvent("onMdnsDiscoveryStopped", emptyMap())
    }
  }

  fun destroy() {
    synchronized(lock) {
      stopLocked()
    }
    resolveExecutor.shutdownNow()
    watchdogScheduler.shutdownNow()
  }

  @Suppress("DEPRECATION")
  private fun enqueueResolve(nsd: NsdManager, serviceInfo: NsdServiceInfo) {
    if (resolveExecutor.isShutdown) return
    try {
      resolveExecutor.submit {
        val stillActive = synchronized(lock) { active }
        if (!stillActive) return@submit

        val latch = CountDownLatch(1)
        try {
          nsd.resolveService(
            serviceInfo,
            object : NsdManager.ResolveListener {
              override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                latch.countDown()
              }

              override fun onServiceResolved(resolved: NsdServiceInfo) {
                try {
                  emitResolvedService(resolved)
                } finally {
                  latch.countDown()
                }
              }
            }
          )
          latch.await(3, TimeUnit.SECONDS)
        } catch (_: Exception) {
          latch.countDown()
        }
      }
    } catch (_: RejectedExecutionException) {
      // Executor was shut down concurrently during module teardown.
    }
  }

  @Suppress("DEPRECATION")
  private fun emitResolvedService(resolved: NsdServiceInfo) {
    val hostAddr = resolved.host?.hostAddress ?: return
    val attrs = resolved.attributes ?: emptyMap()
    val txt = HashMap<String, String>(attrs.size)
    for ((k, v) in attrs) {
      if (v != null) {
        txt[k] = String(v, Charsets.UTF_8).trim()
      }
    }

    val txtPort = txt["port"]?.toIntOrNull()?.takeIf { it in 1..65535 }
    val port = when {
      txtPort != null -> txtPort
      resolved.port in 1..65535 -> resolved.port
      else -> DEFAULT_PEER_PORT
    }

    val formattedAddress = if (resolved.host is Inet6Address || hostAddr.contains(':')) {
      val cleanIp6 = hostAddr.substringBefore('%')
      "[$cleanIp6]:$port"
    } else {
      "$hostAddr:$port"
    }

    val machineId = txt["machine_id"].orEmpty().ifBlank { resolved.serviceName }
    val name = txt["name"].orEmpty().ifBlank { resolved.serviceName }

    emitEvent(
      "onMdnsPeerFound",
      mapOf(
        "serviceName" to resolved.serviceName,
        "machineId" to machineId,
        "name" to name,
        "os" to txt["os"].orEmpty(),
        "arch" to txt["arch"].orEmpty(),
        "version" to txt["version"].orEmpty(),
        "port" to port,
        "address" to formattedAddress
      )
    )
  }

  private fun stopLocked(): Boolean {
    val wasActive = active
    active = false
    watchdogFuture?.cancel(false)
    watchdogFuture = null

    val nsd = nsdManager
    val listener = discoveryListener
    nsdManager = null
    discoveryListener = null
    if (nsd != null && listener != null) {
      try {
        nsd.stopServiceDiscovery(listener)
      } catch (_: Exception) {
        // Ignore if already stopped or failed to start.
      }
    }

    val mLock = multicastLock
    multicastLock = null
    if (mLock != null) {
      try {
        if (mLock.isHeld) {
          mLock.release()
        }
      } catch (_: Exception) {
        // Ignore double-release.
      }
    }
    return wasActive
  }
}
