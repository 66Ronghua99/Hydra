import { describe, expect, it } from "vitest";
import {
  DEFAULT_DARK_BG,
  DEFAULT_DOWNLOAD_FILENAME,
  DEFAULT_LIGHT_BG,
  MAX_BASE64_FILE_BYTES,
  MAX_BASE64_FILENAME_LEN,
  MAX_BASE64_STRING_LEN,
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TARGET_BYTES,
  MAX_NOTIFICATION_TITLE_CHARS,
  buildDispatchBackScript,
  buildDispatchNotificationScript,
  buildEngineOriginWhitelist,
  buildMobileBridgeInitScript,
  buildResolveBridgeCallScript,
  isAllowedWebViewNavigationUrl,
  isSameEngineOrigin,
  normalizeNativeNotificationPermission,
  parseWebBridgeMessage,
  sanitizeBase64Payload,
  sanitizeDownloadFilename,
  sanitizeDownloadMimeType,
  sanitizeNotificationTargetJson,
  sanitizeNotificationText,
  sanitizeThemeBackgroundColor,
  utf8ByteLength,
} from "./mobileWebBridge";

describe("mobileWebBridge", () => {
  it("enforces strict loopback-only navigation with https external handoff and blocks unsafe schemes", () => {
    const base = "http://127.0.0.1:45123";
    expect(isAllowedWebViewNavigationUrl(`${base}/`, base)).toBe("allow");
    expect(
      isAllowedWebViewNavigationUrl(`${base}/api/desktop/bootstrap?token=abc`, base)
    ).toBe("allow");
    expect(isAllowedWebViewNavigationUrl("about:blank", base)).toBe("allow");

    // External HTTPS and mailto: links (with allowlisted query keys) open via system handler.
    expect(isAllowedWebViewNavigationUrl("https://github.com/66Ronghua99/Hydra", base)).toBe(
      "external"
    );
    expect(isAllowedWebViewNavigationUrl("mailto:support@hydra.dev", base)).toBe("external");
    expect(
      isAllowedWebViewNavigationUrl(
        "mailto:support@hydra.dev?subject=Bug%20Report&body=Details&cc=ops@hydra.dev&bcc=audit@hydra.dev",
        base
      )
    ).toBe("external");

    // Malformed mailto:, non-allowlisted query keys (attach/attachment), percent-encoded CRLF,
    // >2048 length, control characters, different loopback port, non-loopback HTTP,
    // file://, javascript:, data:, blob:, credentials -> blocked.
    expect(isAllowedWebViewNavigationUrl("mailto:", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("mailto://evil.example", base)).toBe("block");
    expect(
      isAllowedWebViewNavigationUrl("mailto:support@hydra.dev?attach=/etc/passwd", base)
    ).toBe("block");
    expect(
      isAllowedWebViewNavigationUrl("mailto:support@hydra.dev?attachment=/data/local/tmp/secret", base)
    ).toBe("block");
    expect(
      isAllowedWebViewNavigationUrl("mailto:support@hydra.dev?subject=hi%0D%0ABcc:evil@x.com", base)
    ).toBe("block");
    expect(
      isAllowedWebViewNavigationUrl("mailto:user@example.com%0D%0ABcc:evil@x.com", base)
    ).toBe("block");
    expect(isAllowedWebViewNavigationUrl("mailto:user@example.com%ZZ", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("mailto:user@example.com#%0D%0A", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("mailto:%20%20?subject=Hi", base)).toBe("block");
    expect(
      isAllowedWebViewNavigationUrl(`mailto:support@hydra.dev?body=${"a".repeat(2050)}`, base)
    ).toBe("block");
    expect(
      isAllowedWebViewNavigationUrl("mailto:user@example.com\r\nBcc:evil@example.com", base)
    ).toBe("block");
    expect(isAllowedWebViewNavigationUrl("http://127.0.0.1:9999/", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("http://evil.example/", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("http://user:pass@127.0.0.1:45123/", base)).toBe(
      "block"
    );
    expect(isAllowedWebViewNavigationUrl("javascript:alert(1)", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("file:///etc/passwd", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("data:text/html,<h1>x</h1>", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("blob:http://127.0.0.1:45123/uuid", base)).toBe("block");

    // Strict origin check for WebView postMessage sender verification (blocks about:blank and port-prefix spoofs).
    expect(isSameEngineOrigin(`${base}/`, base)).toBe(true);
    expect(isSameEngineOrigin(`${base}/m/m1/s/s1`, base)).toBe(true);
    expect(isSameEngineOrigin("about:blank", base)).toBe(false);
    expect(isSameEngineOrigin("http://127.0.0.1:451230/", base)).toBe(false);
    expect(isSameEngineOrigin("http://localhost:45123/", base)).toBe(false);
    expect(isSameEngineOrigin("https://127.0.0.1:45123/", base)).toBe(false);
    expect(isSameEngineOrigin(undefined, base)).toBe(false);

    // Exact origin whitelist avoids port-prefix wildcard matching (:45123* matching :451234).
    expect(buildEngineOriginWhitelist(base)).toEqual([
      "http://127.0.0.1:45123",
      "http://127.0.0.1:45123/*",
      "about:blank",
    ]);
  });

  it("parses and validates WebView -> Native bridge messages strictly", () => {
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "sync_theme",
          theme: "light",
          isDark: false,
          backgroundColor: "#f8fafc",
        })
      )
    ).toEqual({
      type: "sync_theme",
      theme: "light",
      isDark: false,
      backgroundColor: "#f8fafc",
    });

    // Invalid CSS color falls back safely.
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "sync_theme",
          theme: "dark",
          isDark: true,
          backgroundColor: "javascript:alert(1)",
        })
      )
    ).toEqual({
      type: "sync_theme",
      theme: "dark",
      isDark: true,
      backgroundColor: DEFAULT_DARK_BG,
    });
    expect(sanitizeThemeBackgroundColor("bad", false)).toBe(DEFAULT_LIGHT_BG);

    expect(
      parseWebBridgeMessage(JSON.stringify({ type: "scan_qr", id: "req_1_17000" }))
    ).toEqual({
      type: "scan_qr",
      id: "req_1_17000",
    });

    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "download_url",
          id: "req_2",
          url: "http://127.0.0.1:45123/api/machines/m1/files/raw?path=a.pdf",
          filename: "a.pdf",
        })
      )
    ).toEqual({
      type: "download_url",
      id: "req_2",
      url: "http://127.0.0.1:45123/api/machines/m1/files/raw?path=a.pdf",
      filename: "a.pdf",
    });

    expect(
      parseWebBridgeMessage(JSON.stringify({ type: "back_result", id: "back_1", handled: true }))
    ).toEqual({
      type: "back_result",
      id: "back_1",
      handled: true,
    });

    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "install_apk_update",
          id: "req_apk_1",
          downloadUrl:
            "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk",
          expectedSha256:
            "0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef",
          versionLabel: "dev-20270101-abc1234",
        })
      )
    ).toEqual({
      type: "install_apk_update",
      id: "req_apk_1",
      downloadUrl:
        "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk",
      expectedSha256:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      versionLabel: "dev-20270101-abc1234",
    });

    // Reject malformed install_apk_update SHA-256 or empty URL.
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "install_apk_update",
          id: "req_apk_bad",
          downloadUrl: "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk",
          expectedSha256: "not-a-sha256",
        })
      )
    ).toBeNull();

    // Malformed IDs, unknown types, or invalid JSON are rejected cleanly.
    expect(parseWebBridgeMessage("{broken")).toBeNull();
    expect(parseWebBridgeMessage(JSON.stringify({ type: "scan_qr", id: "bad;alert(1)" }))).toBeNull();
    expect(parseWebBridgeMessage(JSON.stringify({ type: "download_url", id: "ok", url: "" }))).toBeNull();
    expect(parseWebBridgeMessage(JSON.stringify({ type: "unknown" }))).toBeNull();
  });

  it("generates valid init, resolve, and back-dispatch bridge scripts with isNativeMobile and downloadUrl normalization", () => {
    const initScript = buildMobileBridgeInitScript();
    expect(initScript).toContain("window.__HYDRA_MOBILE_BRIDGE__");
    expect(initScript).toContain("isNativeMobile: true");
    expect(initScript).toContain("scanQR");
    expect(initScript).toContain("syncTheme");
    expect(initScript).toContain("downloadUrl");
    expect(initScript).toContain("window.__HYDRA_MOBILE_BRIDGE_BACK__");

    // Execute generated init script against a mock window to verify runtime contract.
    const posted: string[] = [];
    const mockWindow: Record<string, unknown> = {
      location: { origin: "http://127.0.0.1:45123" },
      ReactNativeWebView: { postMessage: (data: string) => posted.push(data) },
    };
    const runner = new Function("window", initScript);
    runner(mockWindow);

    const bridge = mockWindow.__HYDRA_MOBILE_BRIDGE__ as {
      isNativeMobile: boolean;
      downloadUrl: (url: string, filename?: string) => boolean | Promise<boolean>;
      installApkUpdate: (
        downloadUrl: string,
        expectedSha256: string,
        versionLabel?: string
      ) => Promise<unknown>;
    };
    expect(bridge.isNativeMobile).toBe(true);

    // blob: and data: URLs return false synchronously (zero unhandled promise rejection).
    expect(bridge.downloadUrl("blob:http://127.0.0.1:45123/abc", "img.png")).toBe(false);
    expect(bridge.downloadUrl("data:text/plain,hello", "hello.txt")).toBe(false);
    expect(posted).toHaveLength(0);

    // Single-slash relative URLs resolve to exact loopback origin before posting to native.
    const pending = bridge.downloadUrl("/api/machines/m1/files/raw?path=a.pdf", "a.pdf");
    expect(pending).toBeInstanceOf(Promise);
    expect(posted).toHaveLength(1);
    const parsedMsg = parseWebBridgeMessage(posted[0]!);
    expect(parsedMsg).toMatchObject({
      type: "download_url",
      url: "http://127.0.0.1:45123/api/machines/m1/files/raw?path=a.pdf",
      filename: "a.pdf",
    });

    // installApkUpdate posts validated install_apk_update bridge message.
    const apkPromise = bridge.installApkUpdate(
      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "v0.2.0"
    );
    expect(apkPromise).toBeInstanceOf(Promise);
    expect(posted).toHaveLength(2);
    expect(parseWebBridgeMessage(posted[1]!)).toMatchObject({
      type: "install_apk_update",
      downloadUrl:
        "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-android.apk",
      expectedSha256:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      versionLabel: "v0.2.0",
    });

    const resolveScript = buildResolveBridgeCallScript("req_1", true, "hydra://pair?v=1");
    expect(resolveScript).toContain('"req_1"');
    expect(resolveScript).toContain('"hydra://pair?v=1"');

    const backScript = buildDispatchBackScript("back_7");
    expect(backScript).toContain('"back_7"');
  });

  it("validates and sanitizes native notification bridge messages, permissions, and 2 KiB target bounds", () => {
    expect(normalizeNativeNotificationPermission("granted")).toBe("granted");
    expect(normalizeNativeNotificationPermission("denied")).toBe("denied");
    expect(normalizeNativeNotificationPermission("default")).toBe("default");
    expect(normalizeNativeNotificationPermission("undetermined")).toBe("unsupported");
    expect(normalizeNativeNotificationPermission(null)).toBe("unsupported");

    expect(
      parseWebBridgeMessage(
        JSON.stringify({ type: "get_notification_permission", id: "req_perm_1" })
      )
    ).toEqual({
      type: "get_notification_permission",
      id: "req_perm_1",
    });

    expect(
      parseWebBridgeMessage(
        JSON.stringify({ type: "request_notification_permission", id: "req_perm_2" })
      )
    ).toEqual({
      type: "request_notification_permission",
      id: "req_perm_2",
    });

    const targetObj = { kind: "coworkers", machineId: "m1", roomId: "rm-42" };
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "send_notification",
          id: "req_notif_1",
          title: "  [mac] Need review\r\n\u0000 ",
          body: "PR #123 ready\tfor approval",
          tag: "hydra-coworkers-00112233",
          targetJson: JSON.stringify(targetObj),
        })
      )
    ).toEqual({
      type: "send_notification",
      id: "req_notif_1",
      title: "[mac] Need review",
      body: "PR #123 ready for approval",
      tag: "hydra-coworkers-00112233",
      targetJson: JSON.stringify(targetObj),
    });

    // Empty / control-only titles are rejected cleanly.
    expect(
      parseWebBridgeMessage(
        JSON.stringify({ type: "send_notification", id: "req_n_empty", title: "   ", body: "x" })
      )
    ).toBeNull();
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "send_notification",
          id: "req_n_ctrl",
          title: "\u0000\u0007\n",
          body: "x",
        })
      )
    ).toBeNull();

    // Long title & body truncate safely on Unicode code points (including 4-byte emoji pairs).
    const emojiTitle = "🚀".repeat(MAX_NOTIFICATION_TITLE_CHARS + 30);
    const longBody = "通".repeat(MAX_NOTIFICATION_BODY_CHARS + 40);
    const parsedLong = parseWebBridgeMessage(
      JSON.stringify({
        type: "send_notification",
        id: "req_n_long",
        title: emojiTitle,
        body: longBody,
      })
    );
    expect(parsedLong?.type).toBe("send_notification");
    if (parsedLong?.type === "send_notification") {
      expect(Array.from(parsedLong.title).length).toBeLessThanOrEqual(MAX_NOTIFICATION_TITLE_CHARS);
      expect(parsedLong.title.endsWith("...")).toBe(true);
      expect(Array.from(parsedLong.body).length).toBeLessThanOrEqual(MAX_NOTIFICATION_BODY_CHARS);
      expect(parsedLong.body.endsWith("...")).toBe(true);
    }
    expect(sanitizeNotificationText("ABCDEF", 2)).toBe("AB");

    // 2 KiB UTF-8 cap on notification targetJson (2048 passes, 2049 dropped).
    const prefix = '{"p":"';
    const suffix = '"}';
    const exact2KiB =
      prefix + "a".repeat(MAX_NOTIFICATION_TARGET_BYTES - prefix.length - suffix.length) + suffix;
    expect(utf8ByteLength(exact2KiB)).toBe(MAX_NOTIFICATION_TARGET_BYTES);
    expect(sanitizeNotificationTargetJson(exact2KiB)).toBe(exact2KiB);

    const over2KiB =
      prefix +
      "a".repeat(MAX_NOTIFICATION_TARGET_BYTES - prefix.length - suffix.length + 1) +
      suffix;
    expect(utf8ByteLength(over2KiB)).toBe(MAX_NOTIFICATION_TARGET_BYTES + 1);
    expect(sanitizeNotificationTargetJson(over2KiB)).toBeUndefined();
    expect(sanitizeNotificationTargetJson(["not-object"])).toBeUndefined();
    expect(sanitizeNotificationTargetJson("not json")).toBeUndefined();
  });

  it("exposes notification methods on window.__HYDRA_MOBILE_BRIDGE__ and safely dispatches click targets with cold-start buffering", async () => {
    const initScript = buildMobileBridgeInitScript();
    const posted: string[] = [];
    const mockWindow: Record<string, unknown> = {
      location: { origin: "http://127.0.0.1:45123" },
      ReactNativeWebView: { postMessage: (data: string) => posted.push(data) },
    };
    new Function("window", initScript)(mockWindow);

    const bridge = mockWindow.__HYDRA_MOBILE_BRIDGE__ as {
      getNotificationPermission: () => Promise<string>;
      requestNotificationPermission: () => Promise<string>;
      sendNotification: (payload: {
        title: string;
        body: string;
        tag?: string;
        target?: unknown;
      }) => Promise<boolean>;
    };

    // 1. Permission query & request resolve through __HYDRA_MOBILE_BRIDGE_RESOLVE__.
    const permPromise = bridge.getNotificationPermission();
    const permMsg = parseWebBridgeMessage(posted[0]!);
    expect(permMsg?.type).toBe("get_notification_permission");
    if (permMsg?.type === "get_notification_permission") {
      new Function("window", buildResolveBridgeCallScript(permMsg.id, true, "default"))(mockWindow);
    }
    expect(await permPromise).toBe("default");

    const reqPermPromise = bridge.requestNotificationPermission();
    const reqPermMsg = parseWebBridgeMessage(posted[1]!);
    expect(reqPermMsg?.type).toBe("request_notification_permission");
    if (reqPermMsg?.type === "request_notification_permission") {
      new Function("window", buildResolveBridgeCallScript(reqPermMsg.id, true, "granted"))(
        mockWindow
      );
    }
    expect(await reqPermPromise).toBe("granted");

    // 2. Empty/control-only title returns false immediately without posting to native.
    expect(await bridge.sendNotification({ title: "  \u0000 ", body: "ignored" })).toBe(false);
    expect(posted).toHaveLength(2);

    // 3. Valid sendNotification serializes target object and resolves boolean.
    const target = { kind: "session", machineId: "m1", agentType: "agy", sessionId: "s-1" };
    const sendPromise = bridge.sendNotification({
      title: "Hydra Session",
      body: "Approval needed",
      tag: "hydra-sessions-1",
      target,
    });
    expect(posted).toHaveLength(3);
    const sendMsg = parseWebBridgeMessage(posted[2]!);
    expect(sendMsg).toMatchObject({
      type: "send_notification",
      title: "Hydra Session",
      body: "Approval needed",
      tag: "hydra-sessions-1",
      targetJson: JSON.stringify(target),
    });
    if (sendMsg?.type === "send_notification") {
      new Function("window", buildResolveBridgeCallScript(sendMsg.id, true, true))(mockWindow);
    }
    expect(await sendPromise).toBe(true);

    // 4. Cold-start click dispatch before Web registers __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__,
    //    including hostile quotes/script-tag/line-separator payloads to prove zero JS injection.
    const hostileTarget = JSON.stringify({
      kind: "coworkers",
      machineId: "m1",
      roomId: `rm-1</script><script>window.__PWNED__=1</script>'"\\\u2028\u2029`,
    });
    const coldScript = buildDispatchNotificationScript(hostileTarget);
    expect(coldScript).not.toContain("</script>");
    new Function("window", coldScript)(mockWindow);
    expect(mockWindow.__PWNED__).toBeUndefined();

    const received: string[] = [];
    mockWindow.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ = (json: string) => {
      received.push(json);
    };
    await Promise.resolve();
    expect(received).toEqual([hostileTarget]);

    // 5. Warm click dispatches synchronously to the already-registered handler.
    const warmTarget = JSON.stringify({ kind: "tasks", machineId: "m2" });
    new Function("window", buildDispatchNotificationScript(warmTarget))(mockWindow);
    expect(received).toEqual([hostileTarget, warmTarget]);

    // 6. Malformed or > 2 KiB targetJson emits a safe no-op script.
    expect(buildDispatchNotificationScript("alert(1)")).toBe("true;");
    expect(buildDispatchNotificationScript(`{"x":"${"a".repeat(3000)}"}`)).toBe("true;");
  });

  it("validates save_file_base64 bridge protocol, 10 MiB boundary, filename traversal, and runtime saveFileBase64", async () => {
    const sampleB64 = Buffer.from("# Hydra transcript\n", "utf8").toString("base64");

    // Helper checks: filename traversal, NUL/control chars, Windows reserved stems, 128-char cap, fallback.
    expect(sanitizeDownloadFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeDownloadFilename("C:\\evil\\dir\\pack..export\u0000\n.json")).toBe(
      "pack.export__.json"
    );
    expect(sanitizeDownloadFilename("..")).toBe(DEFAULT_DOWNLOAD_FILENAME);
    expect(sanitizeDownloadFilename("///")).toBe(DEFAULT_DOWNLOAD_FILENAME);
    expect(sanitizeDownloadFilename("   ")).toBe(DEFAULT_DOWNLOAD_FILENAME);
    expect(sanitizeDownloadFilename(".env")).toBe("env");
    expect(sanitizeDownloadFilename("trailing. . ")).toBe("trailing");
    expect(sanitizeDownloadFilename("CON.txt")).toBe("hydra-CON.txt");
    expect(sanitizeDownloadFilename("nul.json")).toBe("hydra-nul.json");
    expect(sanitizeDownloadFilename("LPT9")).toBe("hydra-LPT9");
    const truncated = sanitizeDownloadFilename(`${"a".repeat(160)}.md`);
    expect(Array.from(truncated).length).toBeLessThanOrEqual(MAX_BASE64_FILENAME_LEN);
    expect(truncated.endsWith(".md")).toBe(true);

    // Helper checks: MIME sanitization.
    expect(sanitizeDownloadMimeType("text/markdown; charset=utf-8")).toBe("text/markdown");
    expect(sanitizeDownloadMimeType("APPLICATION/JSON")).toBe("application/json");
    expect(sanitizeDownloadMimeType("text/plain\r\nX-Evil: 1")).toBeUndefined();
    expect(sanitizeDownloadMimeType("*/*")).toBeUndefined();

    // Helper checks: exact 10 MiB boundary passes; 10 MiB + 1 byte is rejected.
    const exact10MiB = `${"A".repeat(MAX_BASE64_STRING_LEN - 2)}==`;
    const over10MiBByOneByte = `${"A".repeat(MAX_BASE64_STRING_LEN - 1)}=`;
    expect(sanitizeBase64Payload(exact10MiB)).toBe(exact10MiB);
    expect(sanitizeBase64Payload(over10MiBByOneByte)).toBeNull();
    expect(sanitizeBase64Payload("A".repeat(MAX_BASE64_STRING_LEN + 4))).toBeNull();
    expect(sanitizeBase64Payload("")).toBeNull();
    expect(sanitizeBase64Payload(` ${sampleB64}`)).toBeNull();
    expect(sanitizeBase64Payload(`${sampleB64} `)).toBeNull();
    expect(sanitizeBase64Payload(`data:text/plain;base64,${sampleB64}`)).toBeNull();
    expect(sanitizeBase64Payload("====")).toBeNull();
    expect(sanitizeBase64Payload("not-base64!")).toBeNull();
    expect(MAX_BASE64_FILE_BYTES).toBe(10 * 1024 * 1024);

    // parseWebBridgeMessage accepts valid save_file_base64 and sanitizes fields.
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "save_file_base64",
          id: "req_b64_1",
          base64: sampleB64,
          filename: "../../coworker-pack.json",
          mimeType: "application/json; charset=utf-8",
        })
      )
    ).toEqual({
      type: "save_file_base64",
      id: "req_b64_1",
      base64: sampleB64,
      filename: "coworker-pack.json",
      mimeType: "application/json",
    });

    // Reject empty/invalid base64 or oversized non-file messages (> 16 KiB).
    expect(
      parseWebBridgeMessage(
        JSON.stringify({ type: "save_file_base64", id: "req_b64_bad", base64: "", filename: "a.txt" })
      )
    ).toBeNull();
    expect(
      parseWebBridgeMessage(
        JSON.stringify({
          type: "save_file_base64",
          id: "req_b64_over",
          base64: over10MiBByOneByte,
          filename: "big.bin",
        })
      )
    ).toBeNull();
    expect(
      parseWebBridgeMessage(
        JSON.stringify({ type: "scan_qr", id: "req_big", pad: "x".repeat(20000) })
      )
    ).toBeNull();

    // Runtime bridge execution via injected init script.
    const initScript = buildMobileBridgeInitScript();
    const posted: string[] = [];
    const mockWindow: Record<string, unknown> = {
      location: { origin: "http://127.0.0.1:45123" },
      ReactNativeWebView: { postMessage: (data: string) => posted.push(data) },
    };
    new Function("window", initScript)(mockWindow);

    const bridge = mockWindow.__HYDRA_MOBILE_BRIDGE__ as {
      downloadUrl: (url: string, filename?: string) => boolean | Promise<boolean>;
      saveFileBase64: (base64: string, filename: string, mimeType?: string) => Promise<boolean>;
    };

    // downloadUrl MUST continue rejecting blob: and data: URLs synchronously.
    expect(bridge.downloadUrl("blob:http://127.0.0.1:45123/xyz", "a.json")).toBe(false);
    expect(bridge.downloadUrl("data:application/json,{}", "a.json")).toBe(false);
    expect(posted).toHaveLength(0);

    // Invalid base64 / whitespace / data: prefix / >10 MiB / bad args resolve false cleanly without posting.
    expect(await bridge.saveFileBase64("", "a.json")).toBe(false);
    expect(await bridge.saveFileBase64(` ${sampleB64}`, "a.json")).toBe(false);
    expect(await bridge.saveFileBase64(`data:text/plain;base64,${sampleB64}`, "a.json")).toBe(false);
    expect(await bridge.saveFileBase64("not base64!", "a.json")).toBe(false);
    expect(await bridge.saveFileBase64(over10MiBByOneByte, "huge.bin")).toBe(false);
    expect(posted).toHaveLength(0);

    // Valid saveFileBase64 posts save_file_base64 and resolves boolean from native.
    const savePromise = bridge.saveFileBase64(sampleB64, "session-export.md", "text/markdown");
    expect(posted).toHaveLength(1);
    const parsedSave = parseWebBridgeMessage(posted[0]!);
    expect(parsedSave).toMatchObject({
      type: "save_file_base64",
      base64: sampleB64,
      filename: "session-export.md",
      mimeType: "text/markdown",
    });
    if (parsedSave?.type === "save_file_base64") {
      new Function("window", buildResolveBridgeCallScript(parsedSave.id, true, true))(mockWindow);
    }
    expect(await savePromise).toBe(true);
  });
});
