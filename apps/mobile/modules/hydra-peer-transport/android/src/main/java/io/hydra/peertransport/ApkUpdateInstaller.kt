package io.hydra.peertransport

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Supply-chain-hardened Android APK updater.
 *
 * Security invariants:
 * - Initial download URL strictly restricted to HTTPS under
 *   `https://github.com/66Ronghua99/Hydra/releases/download/.../<name>.apk` (zero HTTP, zero userInfo, zero traversal).
 * - Manual redirect validation (max 5 hops) strictly restricted to HTTPS on
 *   `github.com`, `objects.githubusercontent.com`, and `release-assets.githubusercontent.com`.
 * - Bounded 300 MiB streaming download with incremental SHA-256 verification.
 * - Constant-time SHA-256 verification; any mismatch deletes the partial file immediately
 *   and throws SecurityException without ever launching the Android package installer.
 */
object ApkUpdateInstaller {
  private const val ALLOWED_INITIAL_HOST = "github.com"
  private const val ALLOWED_INITIAL_PATH_PREFIX = "/66Ronghua99/Hydra/releases/download/"
  private const val MAX_APK_BYTES = 300L * 1024L * 1024L // 300 MiB
  private const val MAX_REDIRECT_HOPS = 5
  private const val MAX_VERSION_LEN = 48
  private const val APK_MIME_TYPE = "application/vnd.android.package-archive"

  private val ALLOWED_REDIRECT_HOSTS = setOf(
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com"
  )

  private val SHA256_HEX_RE = Regex("^[0-9a-f]{64}$")
  private val installInFlight = AtomicBoolean(false)

  private val httpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(120, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .build()

  fun validateApkDownloadUrl(rawUrl: String): URI {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) {
      throw IllegalArgumentException("APK download URL must not be empty")
    }
    if (trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
      throw SecurityException("APK download URL must not contain control characters")
    }
    val uri = try {
      URI(trimmed)
    } catch (e: Exception) {
      throw IllegalArgumentException("Invalid APK download URL: ${e.message}")
    }
    if (uri.scheme?.lowercase(Locale.ROOT) != "https") {
      throw SecurityException("APK download URL must use https://")
    }
    if (uri.userInfo != null) {
      throw SecurityException("APK download URL must not contain credentials")
    }
    val host = uri.host?.lowercase(Locale.ROOT)?.trimEnd('.')
    if (host != ALLOWED_INITIAL_HOST) {
      throw SecurityException("APK download URL host must be $ALLOWED_INITIAL_HOST")
    }
    val rawPath = uri.rawPath ?: ""
    val path = uri.path ?: ""
    if (rawPath.contains("..") || path.contains("..") || path.contains('\\')) {
      throw SecurityException("APK download URL must not contain path traversal")
    }
    if (!path.startsWith(ALLOWED_INITIAL_PATH_PREFIX) || !path.endsWith(".apk")) {
      throw SecurityException("APK download URL must target $ALLOWED_INITIAL_PATH_PREFIX*.apk")
    }
    return uri
  }

  internal fun validateRedirectUrl(baseUri: URI, locationHeader: String): URI {
    val trimmed = locationHeader.trim()
    if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
      throw SecurityException("Invalid redirect Location header")
    }
    val resolved = try {
      baseUri.resolve(trimmed)
    } catch (e: Exception) {
      throw SecurityException("Malformed redirect URL: ${e.message}")
    }
    if (resolved.scheme?.lowercase(Locale.ROOT) != "https") {
      throw SecurityException("APK redirect URL must use https://")
    }
    if (resolved.userInfo != null) {
      throw SecurityException("APK redirect URL must not contain credentials")
    }
    val host = resolved.host?.lowercase(Locale.ROOT)?.trimEnd('.')
    if (host == null || host !in ALLOWED_REDIRECT_HOSTS) {
      throw SecurityException("APK redirect host is not allowlisted: $host")
    }
    val rawPath = resolved.rawPath ?: ""
    val path = resolved.path ?: ""
    if (rawPath.contains("..") || path.contains("..") || path.contains('\\')) {
      throw SecurityException("APK redirect URL must not contain path traversal")
    }
    return resolved
  }

  fun validateExpectedSha256(rawSha256: String): String {
    val normalized = rawSha256.trim().lowercase(Locale.ROOT)
    if (!SHA256_HEX_RE.matches(normalized)) {
      throw SecurityException("Expected SHA-256 must be a 64-character hex digest")
    }
    return normalized
  }

  fun sanitizeVersionLabel(rawVersion: String?): String {
    val cleaned = rawVersion
      ?.trim()
      ?.replace(Regex("[^A-Za-z0-9._-]"), "_")
      ?.replace(Regex("\\.{2,}"), "_")
      ?.trim('.', '_')
      ?.take(MAX_VERSION_LEN)
      ?: ""
    if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
      return "latest"
    }
    return cleaned
  }

  fun downloadVerifyAndInstall(
    context: Context,
    rawDownloadUrl: String,
    rawExpectedSha256: String,
    versionLabel: String?
  ): Map<String, Any> {
    if (!installInFlight.compareAndSet(false, true)) {
      throw IllegalStateException("APK update installation is already in progress")
    }
    try {
      val validatedUri = validateApkDownloadUrl(rawDownloadUrl)
      val expectedSha = validateExpectedSha256(rawExpectedSha256)
      val downloadsDir = File(context.cacheDir, "downloads")
      val verifiedApk = downloadAndVerifyToFileLocked(
        client = httpClient,
        initialUri = validatedUri,
        expectedSha256Hex = expectedSha,
        downloadsDir = downloadsDir,
        versionLabel = versionLabel,
        maxBytes = MAX_APK_BYTES,
        validateRedirects = true
      )

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        !context.packageManager.canRequestPackageInstalls()
      ) {
        val permIntent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${context.packageName}")
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(permIntent)
        return mapOf(
          "status" to "permission_required",
          "sha256" to expectedSha
        )
      }

      val authority = "${context.packageName}.hydra.fileprovider"
      val contentUri = FileProvider.getUriForFile(context, authority, verifiedApk)
      val installIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, APK_MIME_TYPE)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(installIntent)
      return mapOf(
        "status" to "installer_launched",
        "sha256" to expectedSha
      )
    } finally {
      installInFlight.set(false)
    }
  }

  internal fun downloadAndVerifyToFile(
    client: OkHttpClient,
    initialUri: URI,
    expectedSha256Hex: String,
    downloadsDir: File,
    versionLabel: String?,
    maxBytes: Long = MAX_APK_BYTES,
    validateRedirects: Boolean = true
  ): File {
    if (!installInFlight.compareAndSet(false, true)) {
      throw IllegalStateException("APK update installation is already in progress")
    }
    return try {
      downloadAndVerifyToFileLocked(
        client = client,
        initialUri = initialUri,
        expectedSha256Hex = expectedSha256Hex,
        downloadsDir = downloadsDir,
        versionLabel = versionLabel,
        maxBytes = maxBytes,
        validateRedirects = validateRedirects
      )
    } finally {
      installInFlight.set(false)
    }
  }

  private fun downloadAndVerifyToFileLocked(
    client: OkHttpClient,
    initialUri: URI,
    expectedSha256Hex: String,
    downloadsDir: File,
    versionLabel: String?,
    maxBytes: Long = MAX_APK_BYTES,
    validateRedirects: Boolean = true
  ): File {
    val expectedSha = validateExpectedSha256(expectedSha256Hex)
    val expectedDigestBytes = hexToBytes(expectedSha)
    val safeVersion = sanitizeVersionLabel(versionLabel)

    downloadsDir.mkdirs()
    val canonicalDownloadsDir = downloadsDir.canonicalPath
    val finalFile = File(downloadsDir, "hydra-update-$safeVersion.apk")
    ensureDirectChildNotSymlink(finalFile, canonicalDownloadsDir)

    // Fast path: if a previously downloaded APK for this version already matches
    // the expected SHA-256 (e.g. user returned from granting unknown-sources permission),
    // reuse it directly without re-downloading.
    if (finalFile.isFile) {
      val existingDigest = computeFileSha256Bytes(finalFile, maxBytes)
      if (existingDigest != null && MessageDigest.isEqual(existingDigest, expectedDigestBytes)) {
        return finalFile
      }
      finalFile.delete()
    }

    val partFile = File(downloadsDir, "hydra-update-$safeVersion.${UUID.randomUUID()}.apk.part")
    ensureDirectChildNotSymlink(partFile, canonicalDownloadsDir)

    var currentUri = initialUri
    var hops = 0
    while (true) {
      val request = Request.Builder()
        .url(currentUri.toASCIIString())
        .header("User-Agent", "Hydra-Mobile-Updater")
        .get()
        .build()

      client.newCall(request).execute().use { resp ->
        val code = resp.code
        if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
          hops += 1
          if (hops > MAX_REDIRECT_HOPS) {
            throw IOException("Too many redirects while downloading APK update")
          }
          val location = resp.header("Location")
            ?: throw IOException("Redirect response missing Location header")
          currentUri = if (validateRedirects) {
            validateRedirectUrl(currentUri, location)
          } else {
            currentUri.resolve(location)
          }
          return@use
        }

        if (!resp.isSuccessful) {
          throw IOException("APK update download failed with HTTP $code")
        }
        val body = resp.body ?: throw IOException("Empty APK update response body")
        val contentLength = body.contentLength()
        if (contentLength > maxBytes) {
          throw IOException("APK update exceeds maximum allowed size")
        }

        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        try {
          body.byteStream().use { input ->
            FileOutputStream(partFile).use { output ->
              val buf = ByteArray(64 * 1024)
              while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > maxBytes) {
                  throw IOException("APK update exceeds maximum allowed size")
                }
                digest.update(buf, 0, n)
                output.write(buf, 0, n)
              }
            }
          }
          val actualDigestBytes = digest.digest()
          if (!MessageDigest.isEqual(actualDigestBytes, expectedDigestBytes)) {
            partFile.delete()
            throw SecurityException(
              "APK SHA-256 checksum mismatch (expected $expectedSha, got ${bytesToHex(actualDigestBytes)})"
            )
          }
          ensureDirectChildNotSymlink(finalFile, canonicalDownloadsDir)
          if (finalFile.exists()) {
            finalFile.delete()
          }
          if (!partFile.renameTo(finalFile)) {
            partFile.copyTo(finalFile, overwrite = true)
            partFile.delete()
          }
          pruneOldApkUpdates(downloadsDir, finalFile.name)
          return finalFile
        } catch (e: Exception) {
          partFile.delete()
          throw e
        }
      }
    }
  }

  private fun ensureDirectChildNotSymlink(file: File, canonicalParent: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && Files.isSymbolicLink(file.toPath())) {
      throw SecurityException("Refusing symlink in APK update directory: ${file.name}")
    }
    if (!file.exists()) return
    val expectedExact = File(canonicalParent, file.name).absolutePath
    if (file.canonicalPath != expectedExact) {
      throw SecurityException("Refusing path outside APK update directory: ${file.name}")
    }
  }

  private fun computeFileSha256Bytes(file: File, maxBytes: Long): ByteArray? {
    if (file.length() <= 0 || file.length() > maxBytes) return null
    return try {
      val digest = MessageDigest.getInstance("SHA-256")
      FileInputStream(file).use { input ->
        val buf = ByteArray(64 * 1024)
        while (true) {
          val n = input.read(buf)
          if (n <= 0) break
          digest.update(buf, 0, n)
        }
      }
      digest.digest()
    } catch (_: Exception) {
      null
    }
  }

  private fun pruneOldApkUpdates(dir: File, keepFilename: String) {
    val files = dir.listFiles() ?: return
    for (f in files) {
      if (f.name != keepFilename && f.name.startsWith("hydra-update-") && f.name.endsWith(".apk")) {
        f.delete()
      }
    }
  }

  private fun hexToBytes(hex: String): ByteArray {
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) {
      out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
    return out
  }

  private fun bytesToHex(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      sb.append(String.format(Locale.ROOT, "%02x", b))
    }
    return sb.toString()
  }
}
