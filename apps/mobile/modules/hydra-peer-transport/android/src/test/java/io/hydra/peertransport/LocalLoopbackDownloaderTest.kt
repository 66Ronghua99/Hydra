package io.hydra.peertransport

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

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
}
