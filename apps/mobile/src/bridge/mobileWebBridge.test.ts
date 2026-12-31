import { describe, expect, it } from "vitest";
import {
  DEFAULT_DARK_BG,
  DEFAULT_LIGHT_BG,
  buildDispatchBackScript,
  buildMobileBridgeInitScript,
  buildResolveBridgeCallScript,
  isAllowedWebViewNavigationUrl,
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

    // Malformed IDs, unknown types, or invalid JSON are rejected cleanly.
    expect(parseWebBridgeMessage("{broken")).toBeNull();
    expect(parseWebBridgeMessage(JSON.stringify({ type: "scan_qr", id: "bad;alert(1)" }))).toBeNull();
    expect(parseWebBridgeMessage(JSON.stringify({ type: "download_url", id: "ok", url: "" }))).toBeNull();
    expect(parseWebBridgeMessage(JSON.stringify({ type: "unknown" }))).toBeNull();
  });

  it("generates valid init, resolve, and back-dispatch bridge scripts", () => {
    const initScript = buildMobileBridgeInitScript();
    expect(initScript).toContain("window.__HYDRA_MOBILE_BRIDGE__");
    expect(initScript).toContain("scanQR");
    expect(initScript).toContain("syncTheme");
    expect(initScript).toContain("downloadUrl");
    expect(initScript).toContain("window.__HYDRA_MOBILE_BRIDGE_BACK__");

    const resolveScript = buildResolveBridgeCallScript("req_1", true, "hydra://pair?v=1");
    expect(resolveScript).toContain('"req_1"');
    expect(resolveScript).toContain('"hydra://pair?v=1"');

    const backScript = buildDispatchBackScript("back_7");
    expect(backScript).toContain('"back_7"');
  });
});
