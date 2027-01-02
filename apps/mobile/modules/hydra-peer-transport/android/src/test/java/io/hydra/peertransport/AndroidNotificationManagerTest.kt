package io.hydra.peertransport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidNotificationManagerTest {
  @Test
  fun mapPermissionStateHandlesPreAndPostAndroid13Semantics() {
    // API < 33 uses NotificationManagerCompat.areNotificationsEnabled() directly.
    assertEquals(
      AndroidNotificationManager.PERMISSION_GRANTED,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 32,
        notificationsEnabled = true,
        runtimeGranted = false,
        expoStatus = "denied"
      )
    )
    assertEquals(
      AndroidNotificationManager.PERMISSION_DENIED,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 32,
        notificationsEnabled = false,
        runtimeGranted = true,
        expoStatus = "granted"
      )
    )

    // API >= 33 fresh install: runtime not yet granted & undetermined -> "default"
    // even though Android reports areNotificationsEnabled() == false prior to grant.
    assertEquals(
      AndroidNotificationManager.PERMISSION_DEFAULT,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 33,
        notificationsEnabled = false,
        runtimeGranted = false,
        expoStatus = "undetermined"
      )
    )
    assertEquals(
      AndroidNotificationManager.PERMISSION_DEFAULT,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 34,
        notificationsEnabled = false,
        runtimeGranted = false,
        expoStatus = null
      )
    )

    // API >= 33 user denied runtime permission -> "denied".
    assertEquals(
      AndroidNotificationManager.PERMISSION_DENIED,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 33,
        notificationsEnabled = false,
        runtimeGranted = false,
        expoStatus = "denied"
      )
    )

    // API >= 33 granted & OS notifications enabled -> "granted".
    assertEquals(
      AndroidNotificationManager.PERMISSION_GRANTED,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 34,
        notificationsEnabled = true,
        runtimeGranted = true,
        expoStatus = "granted"
      )
    )

    // API >= 33 runtime granted, but user later toggled notifications OFF in OS Settings -> "denied".
    assertEquals(
      AndroidNotificationManager.PERMISSION_DENIED,
      AndroidNotificationManager.mapPermissionState(
        sdkInt = 34,
        notificationsEnabled = false,
        runtimeGranted = true,
        expoStatus = "granted"
      )
    )
  }

  @Test
  fun sanitizeNotificationTextStripsControlsAndTruncatesSafelyOnCodePoints() {
    assertEquals("", AndroidNotificationManager.sanitizeNotificationText(null, 120))
    assertEquals("", AndroidNotificationManager.sanitizeNotificationText("   \r\n\t\u0000\u0007 ", 120))
    assertEquals(
      "Hello Hydra world",
      AndroidNotificationManager.sanitizeNotificationText("  Hello\r\n\tHydra\u0000   world  ", 120)
    )

    // Exact title truncation <= 120 code points.
    val longTitle = "A".repeat(200)
    val sanitizedTitle = AndroidNotificationManager.sanitizeNotificationText(
      longTitle,
      AndroidNotificationManager.MAX_TITLE_CHARS
    )
    assertEquals(AndroidNotificationManager.MAX_TITLE_CHARS, sanitizedTitle.codePointCount(0, sanitizedTitle.length))
    assertTrue(sanitizedTitle.endsWith("..."))

    // Exact body truncation <= 180 code points with 4-byte emoji surrogate pairs (never splits surrogate pairs).
    val emojiBody = "\uD83D\uDE80".repeat(210)
    val sanitizedBody = AndroidNotificationManager.sanitizeNotificationText(
      emojiBody,
      AndroidNotificationManager.MAX_BODY_CHARS
    )
    assertEquals(AndroidNotificationManager.MAX_BODY_CHARS, sanitizedBody.codePointCount(0, sanitizedBody.length))
    assertTrue(sanitizedBody.endsWith("..."))
    for (i in sanitizedBody.indices) {
      val ch = sanitizedBody[i]
      if (Character.isHighSurrogate(ch)) {
        assertTrue("High surrogate at $i must be paired", i + 1 < sanitizedBody.length && Character.isLowSurrogate(sanitizedBody[i + 1]))
      } else if (Character.isLowSurrogate(ch)) {
        assertTrue("Low surrogate at $i must be paired", i > 0 && Character.isHighSurrogate(sanitizedBody[i - 1]))
      }
    }

    // Small maxChars edge case (<= 3).
    assertEquals("AB", AndroidNotificationManager.sanitizeNotificationText("ABCDEF", 2))
  }

  @Test
  fun sanitizeTargetJsonEnforcesObjectFormatControlFreeAnd2KiBByteCap() {
    val valid = """{"kind":"coworkers","machineId":"m1","roomId":"rm-123"}"""
    assertEquals(valid, AndroidNotificationManager.sanitizeTargetJson("  $valid  "))

    // Reject non-objects, empty strings, and control characters.
    assertNull(AndroidNotificationManager.sanitizeTargetJson(null))
    assertNull(AndroidNotificationManager.sanitizeTargetJson(""))
    assertNull(AndroidNotificationManager.sanitizeTargetJson("   "))
    assertNull(AndroidNotificationManager.sanitizeTargetJson("""["coworkers"]"""))
    assertNull(AndroidNotificationManager.sanitizeTargetJson("javascript:alert(1)"))
    assertNull(AndroidNotificationManager.sanitizeTargetJson("{\"a\":\"b\u0000\"}"))
    assertNull(AndroidNotificationManager.sanitizeTargetJson("{\"a\":\"line1\nline2\"}"))

    // Exact UTF-8 2048-byte boundary check (2048 bytes passes, 2049 bytes rejected).
    val prefix = "{\"p\":\""
    val suffix = "\"}"
    val overhead = prefix.toByteArray(Charsets.UTF_8).size + suffix.toByteArray(Charsets.UTF_8).size
    val exact2KiB = prefix + "x".repeat(AndroidNotificationManager.MAX_TARGET_BYTES - overhead) + suffix
    assertEquals(AndroidNotificationManager.MAX_TARGET_BYTES, exact2KiB.toByteArray(Charsets.UTF_8).size)
    assertEquals(exact2KiB, AndroidNotificationManager.sanitizeTargetJson(exact2KiB))

    val over2KiB = prefix + "x".repeat(AndroidNotificationManager.MAX_TARGET_BYTES - overhead + 1) + suffix
    assertEquals(AndroidNotificationManager.MAX_TARGET_BYTES + 1, over2KiB.toByteArray(Charsets.UTF_8).size)
    assertNull(AndroidNotificationManager.sanitizeTargetJson(over2KiB))

    // Multi-byte UTF-8 CJK characters exceed 2048 bytes even with < 1000 chars.
    val multibyteOver = prefix + "通".repeat(700) + suffix
    assertTrue(multibyteOver.length < AndroidNotificationManager.MAX_TARGET_BYTES)
    assertTrue(multibyteOver.toByteArray(Charsets.UTF_8).size > AndroidNotificationManager.MAX_TARGET_BYTES)
    assertNull(AndroidNotificationManager.sanitizeTargetJson(multibyteOver))
  }

  @Test
  fun preparePayloadRejectsEmptyTitleAndSanitizesValidFields() {
    assertNull(AndroidNotificationManager.preparePayload(null, "body", "tag", null))
    assertNull(AndroidNotificationManager.preparePayload("   ", "body", "tag", null))
    assertNull(AndroidNotificationManager.preparePayload("\u0000\u0007\n", "body", "tag", null))

    val target = """{"kind":"session","machineId":"m1","agentType":"agy","sessionId":"s1"}"""
    val payload = AndroidNotificationManager.preparePayload(
      rawTitle = "  [mac · agy] " + "T".repeat(150),
      rawBody = "Need approval " + "B".repeat(220),
      rawTag = " hydra-sessions-1234 ",
      rawTargetJson = target
    )
    assertNotNull(payload)
    assertTrue(payload!!.title.codePointCount(0, payload.title.length) <= AndroidNotificationManager.MAX_TITLE_CHARS)
    assertTrue(payload.body.codePointCount(0, payload.body.length) <= AndroidNotificationManager.MAX_BODY_CHARS)
    assertEquals("hydra-sessions-1234", payload.tag)
    assertEquals(target, payload.targetJson)

    // Oversized targetJson is dropped while notification title/body still succeed safely.
    val hugeTarget = """{"k":"${"z".repeat(3000)}"}"""
    val payloadWithDroppedTarget = AndroidNotificationManager.preparePayload(
      rawTitle = "Hydra Alert",
      rawBody = "Body text",
      rawTag = null,
      rawTargetJson = hugeTarget
    )
    assertNotNull(payloadWithDroppedTarget)
    assertNull(payloadWithDroppedTarget!!.targetJson)
    assertFalse(payloadWithDroppedTarget.title.isEmpty())
  }

  @Test
  fun computeNotificationIdIsStableForTagsAndUniqueForUntagged() {
    val idA1 = AndroidNotificationManager.computeNotificationId("hydra-coworkers-abc")
    val idA2 = AndroidNotificationManager.computeNotificationId("hydra-coworkers-abc")
    val idB = AndroidNotificationManager.computeNotificationId("hydra-sessions-def")
    assertEquals(idA1, idA2)
    assertTrue(idA1 >= 1000)
    assertNotEquals(idA1, idB)

    val untagged1 = AndroidNotificationManager.computeNotificationId(null)
    val untagged2 = AndroidNotificationManager.computeNotificationId(null)
    assertTrue(untagged1 >= 1000)
    assertNotEquals(untagged1, untagged2)
  }

  @Test
  fun verifyAndSanitizeNotificationTargetRequiresMatchingInstallToken() {
    val expectedToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    val forgedToken = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
    val target = """{"kind":"coworkers","machineId":"m1","roomId":"rm-77"}"""

    // 1. Matching 64-hex token passes and returns sanitized target JSON.
    assertTrue(AndroidNotificationManager.verifyIntentToken(expectedToken, expectedToken))
    assertEquals(
      target,
      AndroidNotificationManager.verifyAndSanitizeNotificationTarget(
        rawTarget = "  $target  ",
        providedToken = expectedToken,
        expectedToken = expectedToken
      )
    )

    // 2. Missing token (external app intent without secret) fails closed.
    assertFalse(AndroidNotificationManager.verifyIntentToken(null, expectedToken))
    assertFalse(AndroidNotificationManager.verifyIntentToken("", expectedToken))
    assertNull(
      AndroidNotificationManager.verifyAndSanitizeNotificationTarget(
        rawTarget = target,
        providedToken = null,
        expectedToken = expectedToken
      )
    )
    assertNull(
      AndroidNotificationManager.verifyAndSanitizeNotificationTarget(
        rawTarget = target,
        providedToken = "",
        expectedToken = expectedToken
      )
    )

    // 3. Forged / mismatched / malformed token or uninitialized install token fails closed.
    assertFalse(AndroidNotificationManager.verifyIntentToken(forgedToken, expectedToken))
    assertFalse(AndroidNotificationManager.verifyIntentToken("not-hex", expectedToken))
    assertFalse(AndroidNotificationManager.verifyIntentToken(expectedToken.uppercase(), expectedToken))
    assertFalse(AndroidNotificationManager.verifyIntentToken(expectedToken, null))
    assertNull(
      AndroidNotificationManager.verifyAndSanitizeNotificationTarget(
        rawTarget = target,
        providedToken = forgedToken,
        expectedToken = expectedToken
      )
    )
    assertNull(
      AndroidNotificationManager.verifyAndSanitizeNotificationTarget(
        rawTarget = target,
        providedToken = expectedToken,
        expectedToken = null
      )
    )

    // 4. Matching token still rejects invalid/oversized target payloads.
    assertNull(
      AndroidNotificationManager.verifyAndSanitizeNotificationTarget(
        rawTarget = "javascript:alert(1)",
        providedToken = expectedToken,
        expectedToken = expectedToken
      )
    )
  }
}
