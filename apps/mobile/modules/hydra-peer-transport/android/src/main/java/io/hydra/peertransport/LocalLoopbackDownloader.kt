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
import java.nio.file.Files
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Authenticated loopback-only file downloader for WebView `downloadUrl(url, filename)`
 * and bounded in-memory `saveFileBase64(base64, filename, mimeType)` bridge.
 *
 * Security invariants:
 * - `downloadAndShare` strictly allows ONLY `http://127.0.0.1:<allowedPort>/...` without userinfo (anti-SSRF).
 * - Disables HTTP redirects (`followRedirects(false)`) so a redirect can never escape loopback.
 * - Attaches WebView's loopback `hydra_desktop_session` cookie via `CookieManager`.
 * - Enforces filename sanitization and bounded size caps (100 MiB streaming / 10 MiB base64).
 * - Saves into `cacheDir/downloads/` (and `MediaStore.Downloads` on API 29+) and launches
 *   an Android viewer/share sheet via `FileProvider`.
 */
object LocalLoopbackDownloader {
  private const val MAX_DOWNLOAD_BYTES = 100L * 1024L * 1024L // 100 MiB
  const val MAX_BASE64_DECODED_BYTES = 10 * 1024 * 1024 // 10 MiB
  const val MAX_BASE64_ENCODED_LEN = ((MAX_BASE64_DECODED_BYTES + 2) / 3) * 4
  const val MAX_BASE64_FILENAME_LEN = 128
  const val DEFAULT_BASE64_FILENAME = "hydra-download"
  const val DEFAULT_MIME_TYPE = "application/octet-stream"

  private const val MAX_CACHED_DOWNLOADS = 20
  private const val MAX_FILENAME_LEN = 120

  private val fileSeq = AtomicInteger(0)
  private val UNSAFE_FILENAME_CHARS_RE = Regex("[\\x00-\\x1F\\x7F\"*:<>?|/\\\\]")
  private val WINDOWS_RESERVED_STEM_RE = Regex("^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$", RegexOption.IGNORE_CASE)
  private val SAFE_MIME_TYPE_RE = Regex("^[a-z0-9][a-z0-9!#\$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#\$&^_.+-]{0,63}$")

  internal data class SavedDownloadFile(
    val file: File,
    val displayName: String,
    val mimeType: String,
    val byteCount: Int
  )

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

  /**
   * Sanitizes an untrusted filename for in-memory base64 downloads:
   * strips directory prefixes (`/`, `\`), collapses any `..`, removes NUL/control/unsafe
   * filesystem characters, enforces <= 128 Unicode code points, and falls back to `hydra-download`.
   */
  fun sanitizeBase64Filename(raw: String?): String {
    if (raw == null) return DEFAULT_BASE64_FILENAME
    val leaf = raw
      .trim()
      .substringAfterLast('/')
      .substringAfterLast('\\')
    var cleaned = leaf
      .replace(UNSAFE_FILENAME_CHARS_RE, "_")
      .trim()
    while (cleaned.contains("..")) {
      cleaned = cleaned.replace("..", ".")
    }
    cleaned = cleaned.trimStart('.').trimEnd('.', ' ')
    if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
      return DEFAULT_BASE64_FILENAME
    }
    val firstStem = cleaned.substringBefore('.')
    if (WINDOWS_RESERVED_STEM_RE.matches(firstStem)) {
      cleaned = "hydra-$cleaned"
    }
    return truncateFilenameCodePoints(cleaned, MAX_BASE64_FILENAME_LEN)
  }

  private fun truncateFilenameCodePoints(name: String, maxCodePoints: Int): String {
    val total = name.codePointCount(0, name.length)
    if (total <= maxCodePoints) return name
    val dotIdx = name.lastIndexOf('.')
    if (dotIdx > 0 && dotIdx < name.length - 1) {
      val ext = name.substring(dotIdx + 1)
      val extCodePoints = ext.codePointCount(0, ext.length)
      if (extCodePoints in 1..12 && extCodePoints + 2 <= maxCodePoints) {
        val stemBudget = maxCodePoints - extCodePoints - 1
        val stemEnd = name.offsetByCodePoints(0, stemBudget)
        val stem = name.substring(0, stemEnd).trimEnd('.', ' ')
        if (stem.isNotEmpty()) {
          return "$stem.$ext"
        }
      }
    }
    val cutIdx = name.offsetByCodePoints(0, maxCodePoints)
    return name.substring(0, cutIdx).trimEnd('.', ' ').ifEmpty { DEFAULT_BASE64_FILENAME }
  }

  /**
   * Validates and normalizes an optional MIME type (stripping parameters like `; charset=utf-8`),
   * falling back to extension lookup or `application/octet-stream`.
   */
  fun sanitizeMimeType(rawMimeType: String?, filename: String): String {
    if (!rawMimeType.isNullOrBlank()) {
      val candidate = rawMimeType
        .substringBefore(';')
        .trim()
        .lowercase(Locale.ROOT)
      return if (SAFE_MIME_TYPE_RE.matches(candidate)) {
        candidate
      } else {
        DEFAULT_MIME_TYPE
      }
    }
    val ext = filename.substringAfterLast('.', "").lowercase(Locale.ROOT)
    if (ext.isNotEmpty()) {
      try {
        MimeTypeMap.getSingleton()?.getMimeTypeFromExtension(ext)?.lowercase(Locale.ROOT)?.let {
          if (SAFE_MIME_TYPE_RE.matches(it)) return it
        }
      } catch (_: Exception) {
        // Ignore stubbed or unavailable MimeTypeMap in unit tests.
      }
    }
    return DEFAULT_MIME_TYPE
  }

  /**
   * Strict RFC 4648 base64 decoder with OOM-preventing pre-decode length check and exact
   * decoded byte cap (default 10 MiB). Works identically across Android API 24+ and JVM tests.
   */
  fun decodeStrictBase64Bounded(
    rawBase64: String,
    maxDecodedBytes: Int = MAX_BASE64_DECODED_BYTES
  ): ByteArray {
    if (rawBase64.isEmpty()) {
      throw IllegalArgumentException("Base64 payload must not be empty")
    }
    val maxEncodedLen = ((maxDecodedBytes.toLong() + 2L) / 3L) * 4L
    if (rawBase64.length.toLong() > maxEncodedLen) {
      throw IllegalArgumentException("Base64 payload exceeds maximum allowed size")
    }
    val len = rawBase64.length
    if (len % 4 != 0) {
      throw IllegalArgumentException("Invalid base64 payload length")
    }
    val padding = when {
      rawBase64.endsWith("==") -> 2
      rawBase64.endsWith("=") -> 1
      else -> 0
    }
    val decodedLen = (len / 4) * 3 - padding
    if (decodedLen <= 0 || decodedLen > maxDecodedBytes) {
      throw IllegalArgumentException("Decoded payload size out of bounds (1..$maxDecodedBytes bytes)")
    }

    val out = ByteArray(decodedLen)
    var outIdx = 0
    var i = 0
    while (i < len) {
      val isLastQuad = i + 4 == len
      val c0 = decodeBase64Char(rawBase64[i])
      val c1 = decodeBase64Char(rawBase64[i + 1])
      if (c0 < 0 || c1 < 0) {
        throw IllegalArgumentException("Invalid base64 character")
      }
      val ch2 = rawBase64[i + 2]
      val ch3 = rawBase64[i + 3]
      if (isLastQuad && padding == 2) {
        if (ch2 != '=' || ch3 != '=') {
          throw IllegalArgumentException("Invalid base64 padding")
        }
        if ((c1 and 0x0f) != 0) {
          throw IllegalArgumentException("Non-canonical base64 padding")
        }
        out[outIdx++] = ((c0 shl 2) or (c1 ushr 4)).toByte()
      } else if (isLastQuad && padding == 1) {
        val c2 = decodeBase64Char(ch2)
        if (c2 < 0 || ch3 != '=') {
          throw IllegalArgumentException("Invalid base64 padding")
        }
        if ((c2 and 0x03) != 0) {
          throw IllegalArgumentException("Non-canonical base64 padding")
        }
        out[outIdx++] = ((c0 shl 2) or (c1 ushr 4)).toByte()
        out[outIdx++] = (((c1 and 0x0f) shl 4) or (c2 ushr 2)).toByte()
      } else {
        val c2 = decodeBase64Char(ch2)
        val c3 = decodeBase64Char(ch3)
        if (c2 < 0 || c3 < 0) {
          throw IllegalArgumentException("Invalid base64 character")
        }
        out[outIdx++] = ((c0 shl 2) or (c1 ushr 4)).toByte()
        out[outIdx++] = (((c1 and 0x0f) shl 4) or (c2 ushr 2)).toByte()
        out[outIdx++] = (((c2 and 0x03) shl 6) or c3).toByte()
      }
      i += 4
    }
    return out
  }

  private fun decodeBase64Char(ch: Char): Int = when (ch) {
    in 'A'..'Z' -> ch - 'A'
    in 'a'..'z' -> ch - 'a' + 26
    in '0'..'9' -> ch - '0' + 52
    '+' -> 62
    '/' -> 63
    else -> -1
  }

  internal fun writeBase64ToDownloadsDir(
    rawBase64: String,
    rawFilename: String,
    rawMimeType: String?,
    downloadsDir: File
  ): SavedDownloadFile {
    val bytes = decodeStrictBase64Bounded(rawBase64, MAX_BASE64_DECODED_BYTES)
    val safeName = sanitizeBase64Filename(rawFilename)
    val safeMime = sanitizeMimeType(rawMimeType, safeName)

    downloadsDir.mkdirs()
    pruneCacheDir(downloadsDir)
    val canonicalDir = downloadsDir.canonicalPath
    val seq = fileSeq.incrementAndGet() and 0x7fffffff
    val outFile = File(downloadsDir, "${System.currentTimeMillis()}-$seq-$safeName")
    ensureDirectChildNotSymlink(outFile, canonicalDir)

    try {
      FileOutputStream(outFile).use { output ->
        output.write(bytes)
        output.flush()
      }
    } catch (e: Exception) {
      outFile.delete()
      throw e
    }
    return SavedDownloadFile(
      file = outFile,
      displayName = safeName,
      mimeType = safeMime,
      byteCount = bytes.size
    )
  }

  /**
   * Decodes a bounded (<= 10 MiB) base64 payload from the WebView bridge, saves it to
   * Android Downloads (`MediaStore.Downloads` on API 29+, app-confined `cacheDir/downloads`
   * + `FileProvider` fallback on API < 29), and never writes outside Downloads paths.
   */
  fun saveFileBase64(
    context: Context,
    rawBase64: String,
    rawFilename: String,
    rawMimeType: String?
  ): Boolean {
    val downloadsDir = File(context.cacheDir, "downloads")
    val saved = writeBase64ToDownloadsDir(rawBase64, rawFilename, rawMimeType, downloadsDir)
    val savedToDownloads = saveCopyToPublicDownloads(
      context,
      saved.file,
      saved.displayName,
      saved.mimeType
    )
    val sharedViaIntent = try {
      launchFileIntent(context, saved.file, saved.displayName, saved.mimeType)
      true
    } catch (e: Exception) {
      if (savedToDownloads) false else throw e
    }
    return savedToDownloads || sharedViaIntent
  }

  private fun ensureDirectChildNotSymlink(file: File, canonicalParent: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && Files.isSymbolicLink(file.toPath())) {
      throw SecurityException("Refusing symlink in downloads directory: ${file.name}")
    }
    val expectedExact = File(canonicalParent, file.name).absolutePath
    if (file.canonicalPath != expectedExact) {
      throw SecurityException("Refusing path outside downloads directory: ${file.name}")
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
  ): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
    return try {
      val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, displayName)
        put(MediaStore.Downloads.MIME_TYPE, mimeType)
        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Hydra")
        put(MediaStore.Downloads.IS_PENDING, 1)
      }
      val resolver = context.contentResolver
      val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: return false
      try {
        val outStream = resolver.openOutputStream(itemUri)
          ?: throw IOException("Unable to open MediaStore Downloads output stream")
        outStream.use { out ->
          srcFile.inputStream().use { input -> input.copyTo(out, 32 * 1024) }
        }
        val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
        resolver.update(itemUri, done, null, null)
        true
      } catch (_: Exception) {
        resolver.delete(itemUri, null, null)
        false
      }
    } catch (_: Exception) {
      // Best-effort copy to public Downloads; FileProvider share sheet still succeeds.
      false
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
