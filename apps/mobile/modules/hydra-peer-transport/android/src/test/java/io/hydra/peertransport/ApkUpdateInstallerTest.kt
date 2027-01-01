package io.hydra.peertransport

import com.sun.net.httpserver.HttpServer
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.net.URI
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class ApkUpdateInstallerTest {
  @Test
  fun validateApkDownloadUrlAllowsOnlyOfficialGitHubReleaseApk() {
    val valid = listOf(
      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
      "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk"
    )
    for (raw in valid) {
      val uri = ApkUpdateInstaller.validateApkDownloadUrl(raw)
      assertEquals("https", uri.scheme)
      assertEquals("github.com", uri.host)
    }

    val rejected = listOf(
      "",
      "http://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
      "https://evil.example/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
      "https://github.com/evil/Hydra/releases/download/v0.2.0/hydra-android.apk",
      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/not-an-apk.zip",
      "https://github.com/66Ronghua99/Hydra/releases/download/../../evil/hydra-android.apk",
      "https://user:pass@github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk\r\nX-Inject: 1",
      "file:///tmp/hydra-android.apk"
    )
    for (raw in rejected) {
      try {
        ApkUpdateInstaller.validateApkDownloadUrl(raw)
        fail("Expected rejection for URL: $raw")
      } catch (_: Exception) {
        // Expected rejection.
      }
    }
  }

  @Test
  fun validateRedirectUrlAllowsOnlyGitHubAssetHostsOverHttps() {
    val base = URI("https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk")
    val ok1 = ApkUpdateInstaller.validateRedirectUrl(
      base,
      "https://objects.githubusercontent.com/github-production-release-asset/12345/hydra-android.apk"
    )
    assertEquals("objects.githubusercontent.com", ok1.host)

    val ok2 = ApkUpdateInstaller.validateRedirectUrl(
      base,
      "https://release-assets.githubusercontent.com/github-production-release-asset/12345/hydra-android.apk"
    )
    assertEquals("release-assets.githubusercontent.com", ok2.host)

    val badRedirects = listOf(
      "http://objects.githubusercontent.com/a.apk",
      "https://evil.example/hydra-android.apk",
      "https://127.0.0.1/hydra-android.apk",
      "https://user:pass@objects.githubusercontent.com/a.apk"
    )
    for (loc in badRedirects) {
      try {
        ApkUpdateInstaller.validateRedirectUrl(base, loc)
        fail("Expected redirect rejection for: $loc")
      } catch (_: SecurityException) {
        // Expected rejection.
      }
    }
  }

  @Test
  fun validateExpectedSha256AndSanitizeVersionLabel() {
    val good = "0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef"
    assertEquals(good.lowercase(), ApkUpdateInstaller.validateExpectedSha256(good))

    for (bad in listOf("", "abc", "g".repeat(64), "0".repeat(63), "0".repeat(65))) {
      try {
        ApkUpdateInstaller.validateExpectedSha256(bad)
        fail("Expected SHA-256 rejection for: $bad")
      } catch (_: SecurityException) {
        // Expected rejection.
      }
    }

    assertEquals("dev-20270101-abc1234", ApkUpdateInstaller.sanitizeVersionLabel("dev-20270101-abc1234"))
    assertEquals("____etc_passwd", ApkUpdateInstaller.sanitizeVersionLabel("../../etc/passwd"))
    assertEquals("latest", ApkUpdateInstaller.sanitizeVersionLabel(".."))
    assertEquals("latest", ApkUpdateInstaller.sanitizeVersionLabel(null))
  }

  @Test
  fun downloadAndVerifyToFileSucceedsOnMatchAndDeletesPartFileOnMismatch() {
    val payload = "PK\u0003\u0004hydra-verified-apk-test-bytes".toByteArray(Charsets.UTF_8)
    val expectedSha = sha256Hex(payload)
    val wrongSha = "f".repeat(64)

    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.createContext("/apk") { exchange ->
      exchange.sendResponseHeaders(200, payload.size.toLong())
      exchange.responseBody.use { it.write(payload) }
    }
    server.start()

    val tempDir = Files.createTempDirectory("hydra-apk-test-").toFile()
    try {
      val client = OkHttpClient.Builder().followRedirects(false).build()
      val uri = URI("http://127.0.0.1:${server.address.port}/apk")

      // 1. Mismatched SHA-256 MUST fail closed and leave zero .part or .apk files behind.
      try {
        ApkUpdateInstaller.downloadAndVerifyToFile(
          client = client,
          initialUri = uri,
          expectedSha256Hex = wrongSha,
          downloadsDir = tempDir,
          versionLabel = "v0.2.0",
          validateRedirects = false
        )
        fail("Expected SecurityException on SHA-256 mismatch")
      } catch (_: SecurityException) {
        // Expected fail-closed rejection.
      }
      val leftover = tempDir.listFiles()?.toList().orEmpty()
      assertTrue("Expected zero leftover files after SHA-256 mismatch, got $leftover", leftover.isEmpty())

      // 2. Matching SHA-256 succeeds and writes the verified APK file.
      val verified = ApkUpdateInstaller.downloadAndVerifyToFile(
        client = client,
        initialUri = uri,
        expectedSha256Hex = expectedSha,
        downloadsDir = tempDir,
        versionLabel = "v0.2.0",
        validateRedirects = false
      )
      assertTrue(verified.isFile)
      assertEquals("hydra-update-v0.2.0.apk", verified.name)
      assertEquals(expectedSha, sha256Hex(verified.readBytes()))

      // 3. Oversized APK rejected before keeping any file on disk.
      val smallCapDir = File(tempDir, "smallcap")
      try {
        ApkUpdateInstaller.downloadAndVerifyToFile(
          client = client,
          initialUri = uri,
          expectedSha256Hex = expectedSha,
          downloadsDir = smallCapDir,
          versionLabel = "v0.2.0",
          maxBytes = 8L,
          validateRedirects = false
        )
        fail("Expected IOException when APK exceeds maxBytes")
      } catch (_: Exception) {
        // Expected size cap rejection.
      }
      assertFalse(File(smallCapDir, "hydra-update-v0.2.0.apk").exists())
    } finally {
      server.stop(0)
      tempDir.deleteRecursively()
    }
  }

  @Test
  fun concurrentInstallReentryFailsFastAndReleasesSingleFlightLock() {
    val payload = "PK\u0003\u0004hydra-single-flight-apk".toByteArray(Charsets.UTF_8)
    val expectedSha = sha256Hex(payload)
    val enteredHandler = CountDownLatch(1)
    val releaseHandler = CountDownLatch(1)

    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.executor = Executors.newCachedThreadPool()
    server.createContext("/apk") { exchange ->
      enteredHandler.countDown()
      releaseHandler.await(5, TimeUnit.SECONDS)
      exchange.sendResponseHeaders(200, payload.size.toLong())
      exchange.responseBody.use { it.write(payload) }
    }
    server.start()

    val tempDir = Files.createTempDirectory("hydra-apk-lock-test-").toFile()
    val pool = Executors.newSingleThreadExecutor()
    try {
      val client = OkHttpClient.Builder().followRedirects(false).build()
      val uri = URI("http://127.0.0.1:${server.address.port}/apk")

      val firstFuture = pool.submit<File> {
        ApkUpdateInstaller.downloadAndVerifyToFile(
          client = client,
          initialUri = uri,
          expectedSha256Hex = expectedSha,
          downloadsDir = tempDir,
          versionLabel = "v0.3.0",
          validateRedirects = false
        )
      }

      assertTrue("First download did not reach server", enteredHandler.await(5, TimeUnit.SECONDS))

      // Re-entrant call while first download is active MUST fail fast.
      try {
        ApkUpdateInstaller.downloadAndVerifyToFile(
          client = client,
          initialUri = uri,
          expectedSha256Hex = expectedSha,
          downloadsDir = tempDir,
          versionLabel = "v0.3.0",
          validateRedirects = false
        )
        fail("Expected IllegalStateException on concurrent APK update download")
      } catch (e: IllegalStateException) {
        assertTrue(e.message?.contains("already in progress") == true)
      }

      releaseHandler.countDown()
      val firstFile = firstFuture.get(5, TimeUnit.SECONDS)
      assertTrue(firstFile.isFile)

      // Lock must be released after completion so subsequent calls succeed.
      val secondFile = ApkUpdateInstaller.downloadAndVerifyToFile(
        client = client,
        initialUri = uri,
        expectedSha256Hex = expectedSha,
        downloadsDir = tempDir,
        versionLabel = "v0.3.0",
        validateRedirects = false
      )
      assertEquals(firstFile.absolutePath, secondFile.absolutePath)
    } finally {
      releaseHandler.countDown()
      pool.shutdownNow()
      server.stop(0)
      tempDir.deleteRecursively()
    }
  }

  private fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    return digest.joinToString("") { "%02x".format(it) }
  }
}
