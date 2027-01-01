import { describe, expect, it } from "vitest";
import {
  DEFAULT_DARK_BG,
  DEFAULT_LIGHT_BG,
  buildDispatchBackScript,
  buildEngineOriginWhitelist,
  buildMobileBridgeInitScript,
  buildResolveBridgeCallScript,
  isAllowedWebViewNavigationUrl,
  isSameEngineOrigin,
  parseWebBridgeMessage,
  sanitizeThemeBackgroundColor,
} from "./mobileWebBridge";

describe("mobileWebBridge", () => {
  it("enforces strict loopback-only navigation with https external handoff and blocks unsafe schemes", () => {
    const base = "http://127.0.0.1:45123";
    expect(isAllowedWebViewNavigationUrl(`${base}/`, base)).toBe("allow");
    expect(
      isAllowedWebViewNavigationUrl(`${base}/api/desktop/bootstrap?token=abc`, base)
    ).toBe("allow");
    expect(isAllowedWebViewNavigationUrl("about:blank", base)).toBe("allow");

    // External HTTPS links open in system browser.
    expect(isAllowedWebViewNavigationUrl("https://github.com/66Ronghua99/Hydra", base)).toBe(
      "external"
    );

    // Different loopback port, non-loopback HTTP, file://, javascript:, credentials -> blocked.
    expect(isAllowedWebViewNavigationUrl("http://127.0.0.1:9999/", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("http://evil.example/", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("http://user:pass@127.0.0.1:45123/", base)).toBe(
      "block"
    );
    expect(isAllowedWebViewNavigationUrl("javascript:alert(1)", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("file:///etc/passwd", base)).toBe("block");
    expect(isAllowedWebViewNavigationUrl("data:text/html,<h1>x</h1>", base)).toBe("block");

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
});
