package io.hydra.peertransport

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * Authenticated loopback-only file downloader for WebView `downloadUrl(url, filename)`.
 *
 * Security invariants:
 * - Strictly allows ONLY `http://127.0.0.1:<allowedPort>/...` without userinfo (anti-SSRF).
 * - Disables HTTP redirects (`followRedirects(false)`) so a redirect can never escape loopback.
 * - Attaches WebView's loopback `hydra_desktop_session` cookie via `CookieManager`.
 * - Enforces filename sanitization and a bounded 100 MiB size cap.
 * - Saves into `cacheDir/downloads/` (and `MediaStore.Downloads` on API 29+) and launches
 *   an Android viewer/share sheet via `FileProvider`.
 */
object LocalLoopbackDownloader {
  private const val MAX_DOWNLOAD_BYTES = 100L * 1024L * 1024L // 100 MiB
  private const val MAX_CACHED_DOWNLOADS = 20
  private const val MAX_FILENAME_LEN = 120

  private val httpClient = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(60, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .build()

  fun validateLoopbackDownloadUrl(rawUrl: String, allowedPort: Int): URI {
    if (allowedPort !in 1..65535) {
      throw IllegalArgumentException("Local engine port is not active")
    }
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) {
      throw IllegalArgumentException("Download URL must not be empty")
    }
    if (trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
      throw SecurityException("Download URL must not contain control characters")
    }
    val normalized = if (trimmed.startsWith("/")) {
      if (trimmed.startsWith("//")) {
        throw SecurityException("Protocol-relative download URLs are not allowed")
      }
      "http://127.0.0.1:$allowedPort$trimmed"
    } else {
      trimmed
    }
    val uri = try {
      URI(normalized)
    } catch (e: Exception) {
      throw IllegalArgumentException("Invalid download URL: ${e.message}")
    }
    val scheme = uri.scheme?.lowercase(Locale.ROOT)
    if (scheme != "http") {
      throw SecurityException("Only loopback http:// downloads from the local Hydra engine are allowed")
    }
    if (uri.userInfo != null) {
      throw SecurityException("Download URL must not contain credentials")
    }
    if (uri.host != "127.0.0.1" || uri.port != allowedPort) {
      throw SecurityException("Download URL must target http://127.0.0.1:$allowedPort")
    }
    return uri
  }

  fun sanitizeFilename(suggested: String?, urlPath: String?): String {
    val candidate = suggested?.trim()?.takeIf { it.isNotEmpty() }
      ?: urlPath?.substringAfterLast('/')?.trim()?.takeIf { it.isNotEmpty() }
      ?: "hydra-download.bin"

    val base = candidate
      .substringAfterLast('/')
      .substringAfterLast('\\')
      .replace(Regex("[\\x00-\\x1F\\x7F\"*:<>?|]"), "_")
      .trim()
      .trimStart('.')

    if (base.isEmpty() || base == "." || base == "..") {
      return "hydra-download.bin"
    }
    return if (base.length > MAX_FILENAME_LEN) {
      val ext = base.substringAfterLast('.', "")
      if (ext.isNotEmpty() && ext.length <= 12) {
        val stemLen = (MAX_FILENAME_LEN - ext.length - 1).coerceAtLeast(1)
        "${base.take(stemLen)}.$ext"
      } else {
        base.take(MAX_FILENAME_LEN)
      }
    } else {
      base
    }
  }

  internal fun buildLoopbackDownloadRequest(
    uri: URI,
    allowedPort: Int,
    cookies: String?
  ): Request {
    val origin = "http://127.0.0.1:$allowedPort"
    val reqBuilder = Request.Builder()
      .url(uri.toASCIIString())
      .header("Origin", origin)
      .header("Sec-Fetch-Site", "same-origin")
      .header("X-Hydra-Fetch", "1")
      .get()
    if (!cookies.isNullOrBlank()) {
      reqBuilder.header("Cookie", cookies)
    }
    return reqBuilder.build()
  }

  fun downloadAndShare(
    context: Context,
    allowedPort: Int,
    rawUrl: String,
    suggestedFilename: String?
  ): Boolean {
    val uri = validateLoopbackDownloadUrl(rawUrl, allowedPort)
    val origin = "http://127.0.0.1:$allowedPort"
    val cookies = try {
      CookieManager.getInstance().getCookie(origin)
    } catch (_: Exception) {
      null
    }

    val request = buildLoopbackDownloadRequest(uri, allowedPort, cookies)

    httpClient.newCall(request).execute().use { resp ->
      if (!resp.isSuccessful) {
        throw IOException("Loopback download failed with HTTP ${resp.code}")
      }
      val body = resp.body ?: throw IOException("Empty download response body")
      val contentLength = body.contentLength()
      if (contentLength > MAX_DOWNLOAD_BYTES) {
        throw IOException("File exceeds 100 MiB mobile download limit")
      }

      val cdName = extractFilenameFromContentDisposition(resp.header("Content-Disposition"))
      val safeName = sanitizeFilename(suggestedFilename ?: cdName, uri.path)
      val mimeType = resolveMimeType(resp.header("Content-Type"), safeName)

      val downloadsDir = File(context.cacheDir, "downloads")
      downloadsDir.mkdirs()
      pruneCacheDir(downloadsDir)

      val outFile = File(downloadsDir, "${System.currentTimeMillis()}-$safeName")
      var total = 0L
      try {
        body.byteStream().use { input ->
          FileOutputStream(outFile).use { output ->
            val buf = ByteArray(32 * 1024)
            while (true) {
              val n = input.read(buf)
              if (n <= 0) break
              total += n
              if (total > MAX_DOWNLOAD_BYTES) {
                throw IOException("File exceeds 100 MiB mobile download limit")
              }
              output.write(buf, 0, n)
            }
          }
        }
      } catch (e: Exception) {
        outFile.delete()
        throw e
      }

      saveCopyToPublicDownloads(context, outFile, safeName, mimeType)
      launchFileIntent(context, outFile, safeName, mimeType)
      return true
    }
  }

  private fun extractFilenameFromContentDisposition(header: String?): String? {
    if (header.isNullOrBlank()) return null
    val match = Regex("""filename="?([^";]+)"?""", RegexOption.IGNORE_CASE).find(header)
    return match?.groupValues?.getOrNull(1)?.trim()?.takeIf { it.isNotEmpty() }
  }

  private fun resolveMimeType(contentTypeHeader: String?, filename: String): String {
    val cleanHeader = contentTypeHeader?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
    if (!cleanHeader.isNullOrBlank() && cleanHeader != "application/octet-stream") {
      return cleanHeader
    }
    val ext = filename.substringAfterLast('.', "").lowercase(Locale.ROOT)
    if (ext.isNotEmpty()) {
      MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { return it }
    }
    return cleanHeader ?: "application/octet-stream"
  }

  private fun saveCopyToPublicDownloads(
    context: Context,
    srcFile: File,
    displayName: String,
    mimeType: String
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    try {
      val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, displayName)
        put(MediaStore.Downloads.MIME_TYPE, mimeType)
        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Hydra")
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val resolver = context.contentResolver
      val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return
      try {
        resolver.openOutputStream(itemUri)?.use { out ->
          srcFile.inputStream().use { input -> input.copyTo(out, 32 * 1024) }
        }
        val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
        resolver.update(itemUri, done, null, null)
      } catch (_: Exception) {
        resolver.delete(itemUri, null, null)
      }
    } catch (_: Exception) {
      // Best-effort copy to public Downloads; FileProvider share sheet still succeeds.
    }
  }

  private fun launchFileIntent(
    context: Context,
    file: File,
    displayName: String,
    mimeType: String
  ) {
    val authority = "${context.packageName}.hydra.fileprovider"
    val contentUri = FileProvider.getUriForFile(context, authority, file)

    val viewIntent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(contentUri, mimeType)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    val shareIntent = Intent(Intent.ACTION_SEND).apply {
      type = mimeType
      putExtra(Intent.EXTRA_STREAM, contentUri)
      putExtra(Intent.EXTRA_TITLE, displayName)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

    val resolvedViewer = viewIntent.resolveActivity(context.packageManager)
    val chosen = if (resolvedViewer != null && mimeType != "application/octet-stream") {
      Intent.createChooser(viewIntent, displayName)
    } else {
      Intent.createChooser(shareIntent, displayName)
    }.apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    context.startActivity(chosen)
  }

  private fun pruneCacheDir(dir: File) {
    val files = dir.listFiles()?.sortedByDescending { it.lastModified() } ?: return
    if (files.size <= MAX_CACHED_DOWNLOADS) return
    for (stale in files.drop(MAX_CACHED_DOWNLOADS)) {
      stale.delete()
    }
  }
}
