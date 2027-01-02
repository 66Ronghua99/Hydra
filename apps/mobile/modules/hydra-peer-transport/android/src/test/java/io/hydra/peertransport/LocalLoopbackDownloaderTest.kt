package io.hydra.peertransport

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.file.Files
import java.util.Base64

class LocalLoopbackDownloaderTest {
  @Test
  fun validateLoopbackDownloadUrlAllowsOnlyExactEngineLoopbackOrigin() {
    val ok = LocalLoopbackDownloader.validateLoopbackDownloadUrl(
      "http://127.0.0.1:41234/api/machines/m_1/files/raw?path=README.md",
      41234
    )
    assertEquals("http", ok.scheme)
    assertEquals("127.0.0.1", ok.host)
    assertEquals(41234, ok.port)

    val relOk = LocalLoopbackDownloader.validateLoopbackDownloadUrl(
      "/api/machines/m_1/files/raw?path=README.md",
      41234
    )
    assertEquals("http", relOk.scheme)
    assertEquals("127.0.0.1", relOk.host)
    assertEquals(41234, relOk.port)
    assertEquals("/api/machines/m_1/files/raw", relOk.path)

    val rejected = listOf(
      "//evil.example/file.pdf",
      "//127.0.0.1:9999/file.pdf",
      "/api/machines/m_1/files/raw?path=a\r\nb",
      "https://example.com/file.pdf",
      "http://127.0.0.1:9999/api/machines/m_1/files/raw",
      "http://localhost:41234/api/machines/m_1/files/raw",
      "http://user:pass@127.0.0.1:41234/file.pdf",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "blob:http://127.0.0.1:41234/uuid",
      "http://169.254.169.254/latest/meta-data/",
      ""
    )
    for (url in rejected) {
      try {
        LocalLoopbackDownloader.validateLoopbackDownloadUrl(url, 41234)
        fail("Expected SSRF rejection for URL: $url")
      } catch (_: Exception) {
        // Expected rejection.
      }
    }
  }

  @Test
  fun sanitizeFilenameStripsTraversalAndControlChars() {
    assertEquals("report.pdf", LocalLoopbackDownloader.sanitizeFilename("../../report.pdf", null))
    assertEquals("notes.txt", LocalLoopbackDownloader.sanitizeFilename("dir\\notes.txt", null))
    assertEquals("hydra-download.bin", LocalLoopbackDownloader.sanitizeFilename("..", null))
    assertEquals("photo.png", LocalLoopbackDownloader.sanitizeFilename(null, "/api/files/photo.png"))
    assertEquals("clean_name.log", LocalLoopbackDownloader.sanitizeFilename("clean\nname.log", null))
  }

  @Test
  fun buildLoopbackDownloadRequestSetsRequiredHydraFetchOriginAndCookieHeaders() {
    val uri = LocalLoopbackDownloader.validateLoopbackDownloadUrl(
      "http://127.0.0.1:41234/api/machines/m_1/files/raw?path=README.md",
      41234
    )
    val req = LocalLoopbackDownloader.buildLoopbackDownloadRequest(
      uri,
      41234,
      "hydra_desktop_session=abc123"
    )
    assertEquals("http://127.0.0.1:41234", req.header("Origin"))
    assertEquals("same-origin", req.header("Sec-Fetch-Site"))
    assertEquals("1", req.header("X-Hydra-Fetch"))
    assertEquals("hydra_desktop_session=abc123", req.header("Cookie"))
  }

  @Test
  fun saveFileBase64WritesValidPayloadAndSanitizesFilenameAndMime() {
    val tempDir = Files.createTempDirectory("hydra-b64-save-test-").toFile()
    try {
      val content = "# Hydra Session Transcript\nHello 世界 🚀\n".toByteArray(Charsets.UTF_8)
      val encoded = Base64.getEncoder().encodeToString(content)

      val saved = LocalLoopbackDownloader.writeBase64ToDownloadsDir(
        rawBase64 = encoded,
        rawFilename = "../../nested/dir\\session..export\u0000\n.md",
        rawMimeType = "text/markdown; charset=utf-8",
        downloadsDir = tempDir
      )
      assertTrue(saved.file.isFile)
      assertEquals(tempDir.canonicalPath, saved.file.parentFile?.canonicalPath)
      assertEquals("session.export__.md", saved.displayName)
      assertFalse(saved.displayName.contains(".."))
      assertFalse(saved.displayName.contains("/"))
      assertFalse(saved.displayName.contains("\\"))
      assertEquals("text/markdown", saved.mimeType)
      assertEquals(content.size, saved.byteCount)
      assertArrayEquals(content, saved.file.readBytes())

      // Empty/traversal-only filenames fall back to hydra-download; hostile MIME falls back to octet-stream.
      val fallback = LocalLoopbackDownloader.writeBase64ToDownloadsDir(
        rawBase64 = Base64.getEncoder().encodeToString("ok".toByteArray(Charsets.UTF_8)),
        rawFilename = "../..///...",
        rawMimeType = "text/html\r\nX-Inject: 1",
        downloadsDir = tempDir
      )
      assertEquals("hydra-download", fallback.displayName)
      assertEquals("application/octet-stream", fallback.mimeType)
      assertArrayEquals("ok".toByteArray(Charsets.UTF_8), fallback.file.readBytes())
    } finally {
      tempDir.deleteRecursively()
    }
  }

  @Test
  fun sanitizeBase64FilenameEnforcesLengthTraversalAndControlGuards() {
    assertEquals("coworker.json", LocalLoopbackDownloader.sanitizeBase64Filename("../../coworker.json"))
    assertEquals("notes.md", LocalLoopbackDownloader.sanitizeBase64Filename("C:\\Users\\evil\\notes.md"))
    assertEquals("hydra-download", LocalLoopbackDownloader.sanitizeBase64Filename(""))
    assertEquals("hydra-download", LocalLoopbackDownloader.sanitizeBase64Filename("   "))
    assertEquals("hydra-download", LocalLoopbackDownloader.sanitizeBase64Filename(".."))
    assertEquals("hydra-download", LocalLoopbackDownloader.sanitizeBase64Filename("...."))
    assertEquals("hydra-download", LocalLoopbackDownloader.sanitizeBase64Filename(null))
    assertEquals("hidden", LocalLoopbackDownloader.sanitizeBase64Filename(".hidden"))
    assertEquals("a.b.json", LocalLoopbackDownloader.sanitizeBase64Filename("a...b.json"))
    assertEquals("trailing", LocalLoopbackDownloader.sanitizeBase64Filename("trailing. . "))
    // Windows reserved device stems (case-insensitive before first dot) are neutralized safely.
    assertEquals("hydra-CON.txt", LocalLoopbackDownloader.sanitizeBase64Filename("CON.txt"))
    assertEquals("hydra-nul.json", LocalLoopbackDownloader.sanitizeBase64Filename("nul.json"))
    assertEquals("hydra-LPT9", LocalLoopbackDownloader.sanitizeBase64Filename("LPT9"))
    assertEquals("hydra-com1.tar.gz", LocalLoopbackDownloader.sanitizeBase64Filename("com1.tar.gz"))

    // Explicit invalid MIME fails closed directly to application/octet-stream.
    assertEquals("application/octet-stream", LocalLoopbackDownloader.sanitizeMimeType("*/*", "notes.md"))
    assertEquals("application/octet-stream", LocalLoopbackDownloader.sanitizeMimeType("text/plain\r\nX: 1", "notes.md"))
    assertEquals("application/json", LocalLoopbackDownloader.sanitizeMimeType("APPLICATION/JSON; charset=utf-8", "x.bin"))

    val longName = "🚀".repeat(150) + ".json"
    val truncated = LocalLoopbackDownloader.sanitizeBase64Filename(longName)
    assertTrue(truncated.codePointCount(0, truncated.length) <= LocalLoopbackDownloader.MAX_BASE64_FILENAME_LEN)
    assertTrue(truncated.endsWith(".json"))
    for (i in truncated.indices) {
      val ch = truncated[i]
      if (Character.isHighSurrogate(ch)) {
        assertTrue(i + 1 < truncated.length && Character.isLowSurrogate(truncated[i + 1]))
      } else if (Character.isLowSurrogate(ch)) {
        assertTrue(i > 0 && Character.isHighSurrogate(truncated[i - 1]))
      }
    }
  }

  @Test
  fun decodeStrictBase64BoundedMatchesStandardBase64AndRejectsInvalidOrOversizedPayloads() {
    // Round-trip verification across lengths 1..64 covering 0, 1, and 2 padding bytes.
    for (size in 1..64) {
      val raw = ByteArray(size) { ((it * 37 + 13) and 0xff).toByte() }
      val b64 = Base64.getEncoder().encodeToString(raw)
      assertArrayEquals(raw, LocalLoopbackDownloader.decodeStrictBase64Bounded(b64))
    }

    // Exact 10 MiB boundary succeeds; 10 MiB + 1 byte is rejected (same encoded length, different padding!).
    val exact10MiB = ByteArray(LocalLoopbackDownloader.MAX_BASE64_DECODED_BYTES) { 0x5a.toByte() }
    val exact10MiBB64 = Base64.getEncoder().encodeToString(exact10MiB)
    assertEquals(LocalLoopbackDownloader.MAX_BASE64_ENCODED_LEN, exact10MiBB64.length)
    val decoded10MiB = LocalLoopbackDownloader.decodeStrictBase64Bounded(exact10MiBB64)
    assertEquals(LocalLoopbackDownloader.MAX_BASE64_DECODED_BYTES, decoded10MiB.size)

    val over10MiB = ByteArray(LocalLoopbackDownloader.MAX_BASE64_DECODED_BYTES + 1) { 0x5a.toByte() }
    val over10MiBB64 = Base64.getEncoder().encodeToString(over10MiB)
    try {
      LocalLoopbackDownloader.decodeStrictBase64Bounded(over10MiBB64)
      fail("Expected rejection for 10 MiB + 1 byte payload")
    } catch (_: IllegalArgumentException) {
      // Expected rejection.
    }

    // Huge string exceeding MAX_BASE64_ENCODED_LEN is rejected immediately before allocation.
    val huge = "A".repeat(LocalLoopbackDownloader.MAX_BASE64_ENCODED_LEN + 4)
    try {
      LocalLoopbackDownloader.decodeStrictBase64Bounded(huge)
      fail("Expected pre-decode length rejection for oversized base64 string")
    } catch (_: IllegalArgumentException) {
      // Expected rejection.
    }

    // Empty, data: prefix, whitespace, malformed, bad padding, and non-canonical trailing bits are all rejected.
    val invalidInputs = listOf(
      "",
      "data:text/plain;base64,QUJD",
      " QUJD",
      "QUJD ",
      "====",
      "ABC",
      "A===",
      "AA=A",
      "QU JD",
      "QU\nJD",
      "QU-_",
      "QR==", // non-zero unused low 4 bits in 'R' (17 = 0b010001)
      "QUJ="  // non-zero unused low 2 bits in 'J' (9 = 0b001001)
    )
    for (bad in invalidInputs) {
      try {
        LocalLoopbackDownloader.decodeStrictBase64Bounded(bad)
        fail("Expected rejection for invalid base64: $bad")
      } catch (_: IllegalArgumentException) {
        // Expected rejection.
      }
    }
  }
}
