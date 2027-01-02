package io.hydra.peertransport

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import expo.modules.interfaces.permissions.Permissions
import expo.modules.interfaces.permissions.PermissionsResponseListener
import expo.modules.interfaces.permissions.PermissionsStatus
import org.json.JSONException
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Native Android notification manager for the Hydra mobile shell.
 *
 * Security & contract invariants:
 * - Declares and uses NotificationChannel `hydra_alerts` with `IMPORTANCE_HIGH`.
 * - Enforces Android 13+ (API 33+) runtime `POST_NOTIFICATIONS` permission, while
 *   checking `NotificationManagerCompat.areNotificationsEnabled()` on API < 33 (and
 *   as a secondary OS-level check after runtime grant on API >= 33).
 * - Sanitizes and Unicode code-point-safely truncates `title` (<= 120) and `body` (<= 180).
 * - Uses immutable `PendingIntent` (`FLAG_IMMUTABLE | FLAG_UPDATE_CURRENT`) targeting
 *   `MainActivity` (`FLAG_ACTIVITY_SINGLE_TOP | FLAG_ACTIVITY_CLEAR_TOP`) with a single
 *   bounded string extra `hydra_notification_target` (<= 2 KiB UTF-8 JSON object) paired
 *   with an app-private 32-byte random `hydra_notification_token` verified in constant time
 *   so external apps cannot forge navigation intents into exported `MainActivity`.
 */
object AndroidNotificationManager {
  const val CHANNEL_ID = "hydra_alerts"
  const val CHANNEL_NAME = "Hydra Alerts"
  const val CHANNEL_DESCRIPTION = "High-priority alerts for Hydra coworking, sessions, and tasks."
  const val EXTRA_NOTIFICATION_TARGET = "hydra_notification_target"
  const val EXTRA_NOTIFICATION_TOKEN = "hydra_notification_token"

  const val MAX_TITLE_CHARS = 120
  const val MAX_BODY_CHARS = 180
  const val MAX_TAG_CHARS = 128
  const val MAX_TARGET_BYTES = 2048

  const val PERMISSION_GRANTED = "granted"
  const val PERMISSION_DENIED = "denied"
  const val PERMISSION_DEFAULT = "default"
  const val PERMISSION_UNSUPPORTED = "unsupported"

  private const val PREFS_NAME = "hydra.notifications.prefs"
  private const val PREF_ASKED_POST_NOTIFICATIONS = "asked_post_notifications"
  private const val PREF_INTENT_AUTH_TOKEN = "notification_intent_token"
  private const val INTENT_TOKEN_BYTES = 32
  private const val API_TIRAMISU = 33

  private val tokenLock = Any()
  @Volatile
  private var cachedIntentToken: String? = null
  private val secureRandom = SecureRandom()
  private val tokenHexRe = Regex("^[0-9a-f]{64}$")

  private val nextNotificationId = AtomicInteger(1000)
  private val lineBreakWhitespaceRe = Regex("[\\r\\n\\t]+")
  private val controlCharsRe = Regex("[\\u0000-\\u001F\\u007F-\\u009F]")
  private val multiWhitespaceRe = Regex("\\s+")

  data class SanitizedNotificationPayload(
    val title: String,
    val body: String,
    val tag: String?,
    val targetJson: String?
  )

  /**
   * Maps Android OS level + runtime permission state into the unified 3-platform contract:
   * `"granted" | "denied" | "default" | "unsupported"`.
   */
  fun mapPermissionState(
    sdkInt: Int,
    notificationsEnabled: Boolean,
    runtimeGranted: Boolean,
    expoStatus: String?
  ): String {
    if (sdkInt < API_TIRAMISU) {
      return if (notificationsEnabled) PERMISSION_GRANTED else PERMISSION_DENIED
    }
    if (!runtimeGranted) {
      return when (expoStatus) {
        PermissionsStatus.DENIED.status -> PERMISSION_DENIED
        else -> PERMISSION_DEFAULT
      }
    }
    return if (notificationsEnabled) PERMISSION_GRANTED else PERMISSION_DENIED
  }

  /**
   * Strips control characters, collapses whitespace, and truncates safely on Unicode
   * code-point boundaries so total code points never exceed [maxChars] and UTF-16
   * surrogate pairs are never split.
   */
  fun sanitizeNotificationText(raw: String?, maxChars: Int): String {
    if (raw == null || maxChars <= 0) return ""
    val cleaned = raw
      .replace(lineBreakWhitespaceRe, " ")
      .replace(controlCharsRe, "")
      .replace(multiWhitespaceRe, " ")
      .trim()
    if (cleaned.isEmpty()) return ""

    val totalCodePoints = cleaned.codePointCount(0, cleaned.length)
    if (totalCodePoints <= maxChars) {
      return cleaned
    }
    if (maxChars <= 3) {
      val cutIndex = cleaned.offsetByCodePoints(0, maxChars)
      return cleaned.substring(0, cutIndex)
    }
    val prefixIndex = cleaned.offsetByCodePoints(0, maxChars - 3)
    return cleaned.substring(0, prefixIndex).trimEnd() + "..."
  }

  fun sanitizeTag(raw: String?): String? {
    val cleaned = sanitizeNotificationText(raw, MAX_TAG_CHARS)
    return cleaned.ifEmpty { null }
  }

  /**
   * Validates the bounded `hydra_notification_target` extra payload:
   * must be a compact JSON object (`{...}`), free of control characters, valid JSON
   * syntax on Android runtime, and <= 2 KiB UTF-8.
   */
  fun sanitizeTargetJson(raw: String?): String? {
    if (raw == null) return null
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null
    if (trimmed.any { it.code < 0x20 || it.code == 0x7f }) return null
    if (trimmed.toByteArray(Charsets.UTF_8).size > MAX_TARGET_BYTES) return null
    try {
      JSONObject(trimmed)
    } catch (_: JSONException) {
      return null
    }
    return trimmed
  }

  /**
   * Constant-time verification of the installation-scoped 32-byte (64 lowercase hex)
   * notification intent token. Rejects missing, malformed, or mismatched tokens fail-closed.
   */
  internal fun verifyIntentToken(providedToken: String?, expectedToken: String?): Boolean {
    if (providedToken.isNullOrEmpty() || expectedToken.isNullOrEmpty()) return false
    if (!tokenHexRe.matches(providedToken) || !tokenHexRe.matches(expectedToken)) {
      return false
    }
    return MessageDigest.isEqual(
      providedToken.toByteArray(Charsets.US_ASCII),
      expectedToken.toByteArray(Charsets.US_ASCII)
    )
  }

  internal fun verifyAndSanitizeNotificationTarget(
    rawTarget: String?,
    providedToken: String?,
    expectedToken: String?
  ): String? {
    if (!verifyIntentToken(providedToken, expectedToken)) {
      return null
    }
    return sanitizeTargetJson(rawTarget)
  }

  fun preparePayload(
    rawTitle: String?,
    rawBody: String?,
    rawTag: String?,
    rawTargetJson: String?
  ): SanitizedNotificationPayload? {
    val title = sanitizeNotificationText(rawTitle, MAX_TITLE_CHARS)
    if (title.isEmpty()) {
      return null
    }
    val body = sanitizeNotificationText(rawBody, MAX_BODY_CHARS)
    val tag = sanitizeTag(rawTag)
    val targetJson = sanitizeTargetJson(rawTargetJson)
    return SanitizedNotificationPayload(
      title = title,
      body = body,
      tag = tag,
      targetJson = targetJson
    )
  }

  internal fun computeNotificationId(tag: String?): Int {
    if (!tag.isNullOrEmpty()) {
      val positive = tag.hashCode() and 0x7fffffff
      return 1000 + (positive % 1_000_000_000)
    }
    val next = nextNotificationId.getAndIncrement()
    return 1000 + ((next and 0x7fffffff) % 1_000_000_000)
  }

  fun ensureNotificationChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      ?: return
    val channel = NotificationChannel(
      CHANNEL_ID,
      CHANNEL_NAME,
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = CHANNEL_DESCRIPTION
      enableVibration(true)
    }
    manager.createNotificationChannel(channel)
  }

  fun getPermissionStatus(
    context: Context,
    permissions: Permissions?,
    onResult: (String) -> Unit
  ) {
    val notificationsEnabled = try {
      NotificationManagerCompat.from(context).areNotificationsEnabled()
    } catch (_: Exception) {
      false
    }
    val sdkInt = Build.VERSION.SDK_INT
    if (sdkInt < Build.VERSION_CODES.TIRAMISU) {
      onResult(
        mapPermissionState(
          sdkInt = sdkInt,
          notificationsEnabled = notificationsEnabled,
          runtimeGranted = true,
          expoStatus = null
        )
      )
      return
    }

    val runtimeGranted = hasRuntimeNotificationPermission(context)
    if (runtimeGranted) {
      onResult(
        mapPermissionState(
          sdkInt = sdkInt,
          notificationsEnabled = notificationsEnabled,
          runtimeGranted = true,
          expoStatus = PermissionsStatus.GRANTED.status
        )
      )
      return
    }

    if (permissions == null) {
      val fallbackStatus = if (wasPermissionPreviouslyAsked(context)) {
        PermissionsStatus.DENIED.status
      } else {
        PermissionsStatus.UNDETERMINED.status
      }
      onResult(
        mapPermissionState(
          sdkInt = sdkInt,
          notificationsEnabled = notificationsEnabled,
          runtimeGranted = false,
          expoStatus = fallbackStatus
        )
      )
      return
    }

    val settled = AtomicBoolean(false)
    try {
      permissions.getPermissions(
        PermissionsResponseListener { map ->
          if (!settled.compareAndSet(false, true)) return@PermissionsResponseListener
          val status = map?.get(Manifest.permission.POST_NOTIFICATIONS)?.status?.status
          val effectiveStatus = when {
            status != null -> status
            wasPermissionPreviouslyAsked(context) -> PermissionsStatus.DENIED.status
            else -> PermissionsStatus.UNDETERMINED.status
          }
          onResult(
            mapPermissionState(
              sdkInt = sdkInt,
              notificationsEnabled = notificationsEnabled,
              runtimeGranted = false,
              expoStatus = effectiveStatus
            )
          )
        },
        Manifest.permission.POST_NOTIFICATIONS
      )
    } catch (_: Exception) {
      if (settled.compareAndSet(false, true)) {
        onResult(PERMISSION_UNSUPPORTED)
      }
    }
  }

  fun requestPermission(
    context: Context,
    permissions: Permissions?,
    onResult: (String) -> Unit
  ) {
    val sdkInt = Build.VERSION.SDK_INT
    val notificationsEnabled = try {
      NotificationManagerCompat.from(context).areNotificationsEnabled()
    } catch (_: Exception) {
      false
    }
    if (sdkInt < Build.VERSION_CODES.TIRAMISU) {
      onResult(
        mapPermissionState(
          sdkInt = sdkInt,
          notificationsEnabled = notificationsEnabled,
          runtimeGranted = true,
          expoStatus = null
        )
      )
      return
    }

    if (hasRuntimeNotificationPermission(context)) {
      onResult(
        mapPermissionState(
          sdkInt = sdkInt,
          notificationsEnabled = notificationsEnabled,
          runtimeGranted = true,
          expoStatus = PermissionsStatus.GRANTED.status
        )
      )
      return
    }

    if (permissions == null) {
      onResult(PERMISSION_UNSUPPORTED)
      return
    }

    markPermissionAsked(context)
    val settled = AtomicBoolean(false)
    try {
      permissions.askForPermissions(
        PermissionsResponseListener { map ->
          if (!settled.compareAndSet(false, true)) return@PermissionsResponseListener
          val resp = map?.get(Manifest.permission.POST_NOTIFICATIONS)
          val grantedNow = resp?.status == PermissionsStatus.GRANTED ||
            hasRuntimeNotificationPermission(context)
          val enabledNow = try {
            NotificationManagerCompat.from(context).areNotificationsEnabled()
          } catch (_: Exception) {
            grantedNow
          }
          val expoStatus = resp?.status?.status ?: if (grantedNow) {
            PermissionsStatus.GRANTED.status
          } else {
            PermissionsStatus.DENIED.status
          }
          onResult(
            mapPermissionState(
              sdkInt = sdkInt,
              notificationsEnabled = enabledNow,
              runtimeGranted = grantedNow,
              expoStatus = expoStatus
            )
          )
        },
        Manifest.permission.POST_NOTIFICATIONS
      )
    } catch (_: Exception) {
      if (settled.compareAndSet(false, true)) {
        onResult(PERMISSION_DENIED)
      }
    }
  }

  @SuppressLint("MissingPermission")
  fun sendNotification(
    context: Context,
    rawTitle: String?,
    rawBody: String?,
    rawTag: String?,
    rawTargetJson: String?
  ): Boolean {
    val payload = preparePayload(rawTitle, rawBody, rawTag, rawTargetJson) ?: return false
    if (!canPostNotifications(context)) {
      return false
    }

    ensureNotificationChannel(context)

    val notificationId = computeNotificationId(payload.tag)
    val launchIntent = buildLaunchIntent(context, payload.targetJson)
    val contentIntent = launchIntent?.let { intent ->
      PendingIntent.getActivity(
        context,
        notificationId,
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      )
    }

    val appIcon = context.applicationInfo?.icon ?: 0
    val smallIcon = if (appIcon != 0) {
      appIcon
    } else {
      android.R.drawable.ic_dialog_info
    }

    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle(payload.title)
      .setContentText(payload.body)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setAutoCancel(true)
      .setDefaults(NotificationCompat.DEFAULT_ALL)

    if (payload.body.length > 48) {
      builder.setStyle(NotificationCompat.BigTextStyle().bigText(payload.body))
    }
    if (contentIntent != null) {
      builder.setContentIntent(contentIntent)
    }

    return try {
      val manager = NotificationManagerCompat.from(context)
      if (payload.tag != null) {
        manager.notify(payload.tag, notificationId, builder.build())
      } else {
        manager.notify(notificationId, builder.build())
      }
      true
    } catch (_: SecurityException) {
      false
    } catch (_: Exception) {
      false
    }
  }

  fun extractNotificationTarget(context: Context?, intent: Intent?): String? {
    if (intent == null) return null
    val rawTarget = try {
      intent.getStringExtra(EXTRA_NOTIFICATION_TARGET)
    } catch (_: Exception) {
      null
    }
    val providedToken = try {
      intent.getStringExtra(EXTRA_NOTIFICATION_TOKEN)
    } catch (_: Exception) {
      null
    }
    if (rawTarget != null) {
      try {
        intent.removeExtra(EXTRA_NOTIFICATION_TARGET)
      } catch (_: Exception) {
        // Ignore immutable or restricted intents.
      }
    }
    if (providedToken != null) {
      try {
        intent.removeExtra(EXTRA_NOTIFICATION_TOKEN)
      } catch (_: Exception) {
        // Ignore immutable or restricted intents.
      }
    }
    if (rawTarget == null || context == null) {
      return null
    }
    val expectedToken = readExistingIntentToken(context)
    return verifyAndSanitizeNotificationTarget(
      rawTarget = rawTarget,
      providedToken = providedToken,
      expectedToken = expectedToken
    )
  }

  internal fun buildLaunchIntent(context: Context, safeTargetJson: String?): Intent? {
    val intent = context.packageManager?.getLaunchIntentForPackage(context.packageName)
      ?: return null
    intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    val token = if (safeTargetJson != null) getOrCreateIntentToken(context) else null
    if (safeTargetJson != null && token != null) {
      intent.putExtra(EXTRA_NOTIFICATION_TARGET, safeTargetJson)
      intent.putExtra(EXTRA_NOTIFICATION_TOKEN, token)
    } else {
      intent.removeExtra(EXTRA_NOTIFICATION_TARGET)
      intent.removeExtra(EXTRA_NOTIFICATION_TOKEN)
    }
    return intent
  }

  private fun readExistingIntentToken(context: Context): String? {
    cachedIntentToken?.let { if (tokenHexRe.matches(it)) return it }
    return synchronized(tokenLock) {
      cachedIntentToken?.let { if (tokenHexRe.matches(it)) return@synchronized it }
      val stored = try {
        context.applicationContext
          .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
          .getString(PREF_INTENT_AUTH_TOKEN, null)
      } catch (_: Exception) {
        null
      }
      if (stored != null && tokenHexRe.matches(stored)) {
        cachedIntentToken = stored
        stored
      } else {
        null
      }
    }
  }

  private fun getOrCreateIntentToken(context: Context): String? {
    readExistingIntentToken(context)?.let { return it }
    return synchronized(tokenLock) {
      cachedIntentToken?.let { if (tokenHexRe.matches(it)) return@synchronized it }
      try {
        val prefs = context.applicationContext
          .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existing = prefs.getString(PREF_INTENT_AUTH_TOKEN, null)
        if (existing != null && tokenHexRe.matches(existing)) {
          cachedIntentToken = existing
          return@synchronized existing
        }
        val bytes = ByteArray(INTENT_TOKEN_BYTES)
        secureRandom.nextBytes(bytes)
        val generated = bytesToLowerHex(bytes)
        if (!prefs.edit().putString(PREF_INTENT_AUTH_TOKEN, generated).commit()) {
          return@synchronized null
        }
        cachedIntentToken = generated
        generated
      } catch (_: Exception) {
        null
      }
    }
  }

  private fun bytesToLowerHex(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      sb.append(String.format(Locale.ROOT, "%02x", b))
    }
    return sb.toString()
  }

  private fun hasRuntimeNotificationPermission(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return true
    }
    return ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
  }

  private fun canPostNotifications(context: Context): Boolean {
    if (!hasRuntimeNotificationPermission(context)) {
      return false
    }
    return try {
      NotificationManagerCompat.from(context).areNotificationsEnabled()
    } catch (_: Exception) {
      false
    }
  }

  private fun wasPermissionPreviouslyAsked(context: Context): Boolean {
    return try {
      context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .getBoolean(PREF_ASKED_POST_NOTIFICATIONS, false)
    } catch (_: Exception) {
      false
    }
  }

  private fun markPermissionAsked(context: Context) {
    try {
      context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putBoolean(PREF_ASKED_POST_NOTIFICATIONS, true)
        .apply()
    } catch (_: Exception) {
      // Best-effort local marker.
    }
  }
}
