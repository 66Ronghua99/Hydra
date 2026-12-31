package io.hydra.peertransport

import android.content.Context
import android.content.res.AssetManager
import android.os.Build
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files

/**
 * Extracts shared Web UI static assets from APK `assets/hydra-web/` once per
 * content hash (`manifest.sha256`) into `context.cacheDir/hydra-web/<hash>`.
 *
 * Returns an empty string when APK assets are absent (e.g., instrumented tests),
 * allowing Go `mobilebridge` to fall back cleanly to embedded `webui`.
 */
object WebAssetsExtractor {
  private const val ASSET_ROOT = "hydra-web"
  private const val MANIFEST_NAME = "manifest.sha256"
  private const val READY_SENTINEL = ".ready"

  fun ensureExtracted(context: Context): String {
    val assets = context.assets
    val manifestHash = readManifestHash(assets) ?: return ""

    val cacheDirCanonical = context.cacheDir.canonicalPath
    val cacheBase = File(context.cacheDir, ASSET_ROOT)
    ensureNotSymlinkUnder(cacheBase, cacheDirCanonical)

    val targetDir = File(cacheBase, manifestHash)
    val cacheBaseCanonical = if (cacheBase.exists()) cacheBase.canonicalPath else File(cacheDirCanonical, ASSET_ROOT).absolutePath
    ensureNotSymlinkUnder(targetDir, cacheBaseCanonical)

    val readyFile = File(targetDir, READY_SENTINEL)
    if (readyFile.isFile && File(targetDir, "index.html").isFile) {
      return targetDir.absolutePath
    }

    cacheBase.mkdirs()
    ensureNotSymlinkUnder(cacheBase, cacheDirCanonical)
    val verifiedCacheBaseCanonical = cacheBase.canonicalPath

    val tmpDir = File(cacheBase, "$manifestHash.tmp.${System.currentTimeMillis()}")
    ensureNotSymlinkUnder(tmpDir, verifiedCacheBaseCanonical)
    if (tmpDir.exists()) {
      tmpDir.deleteRecursively()
    }
    tmpDir.mkdirs()
    ensureNotSymlinkUnder(tmpDir, verifiedCacheBaseCanonical)

    try {
      copyAssetTree(assets, ASSET_ROOT, tmpDir, tmpDir.canonicalPath)
      if (!File(tmpDir, "index.html").isFile) {
        tmpDir.deleteRecursively()
        return ""
      }
      File(tmpDir, READY_SENTINEL).writeText(manifestHash, Charsets.UTF_8)

      ensureNotSymlinkUnder(targetDir, verifiedCacheBaseCanonical)
      if (targetDir.exists()) {
        targetDir.deleteRecursively()
      }
      if (!tmpDir.renameTo(targetDir)) {
        // Fallback if atomic rename failed on an unusual filesystem.
        tmpDir.copyRecursively(targetDir, overwrite = true)
        tmpDir.deleteRecursively()
      }
      pruneOldVersions(cacheBase, targetDir.name)
      return targetDir.absolutePath
    } catch (e: Exception) {
      tmpDir.deleteRecursively()
      throw e
    }
  }

  private fun ensureNotSymlinkUnder(file: File, expectedParentCanonical: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && Files.isSymbolicLink(file.toPath())) {
      throw SecurityException("Refusing symlink under hydra-web cache: ${file.name}")
    }
    if (!file.exists()) return
    val canonical = file.canonicalPath
    val expectedExact = File(expectedParentCanonical, file.name).absolutePath
    if (canonical != expectedExact) {
      throw SecurityException("Refusing symlink under hydra-web cache: ${file.name}")
    }
  }

  private fun readManifestHash(assets: AssetManager): String? {
    return try {
      assets.open("$ASSET_ROOT/$MANIFEST_NAME").bufferedReader(Charsets.UTF_8).use { reader ->
        val raw = reader.readText().trim()
        if (raw.matches(Regex("^[a-fA-F0-9]{8,64}$"))) raw else null
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun copyAssetTree(
    assets: AssetManager,
    assetPath: String,
    outDir: File,
    canonicalRoot: String
  ) {
    val entries = assets.list(assetPath) ?: return
    for (entry in entries) {
      if (entry.isEmpty() || entry == "." || entry == ".." || entry.contains('/') || entry.contains('\\')) {
        continue
      }
      val childAssetPath = "$assetPath/$entry"
      val subEntries = assets.list(childAssetPath)
      val outChild = File(outDir, entry)
      val canonicalChild = outChild.canonicalPath
      if (!canonicalChild.startsWith("$canonicalRoot${File.separator}")) {
        throw SecurityException("Refusing asset path traversal outside cache root: $childAssetPath")
      }
      if (subEntries != null && subEntries.isNotEmpty()) {
        outChild.mkdirs()
        copyAssetTree(assets, childAssetPath, outChild, canonicalRoot)
      } else {
        outChild.parentFile?.mkdirs()
        assets.open(childAssetPath).use { input ->
          FileOutputStream(outChild).use { output ->
            input.copyTo(output, bufferSize = 32 * 1024)
          }
        }
      }
    }
  }

  private fun pruneOldVersions(cacheBase: File, keepName: String) {
    val children = cacheBase.listFiles() ?: return
    for (child in children) {
      if (child.name != keepName) {
        child.deleteRecursively()
      }
    }
  }
}
