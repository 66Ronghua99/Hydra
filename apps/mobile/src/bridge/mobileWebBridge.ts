export interface SyncThemeBridgeMessage {
  type: "sync_theme";
  theme: string;
  isDark: boolean;
  backgroundColor: string;
}

export interface ScanQrBridgeMessage {
  type: "scan_qr";
  id: string;
}

export interface DownloadUrlBridgeMessage {
  type: "download_url";
  id: string;
  url: string;
  filename?: string;
}

export interface InstallApkUpdateBridgeMessage {
  type: "install_apk_update";
  id: string;
  downloadUrl: string;
  expectedSha256: string;
  versionLabel?: string;
}

export interface BackResultBridgeMessage {
  type: "back_result";
  id: string;
  handled: boolean;
}

export type MobileWebBridgeMessage =
  | SyncThemeBridgeMessage
  | ScanQrBridgeMessage
  | DownloadUrlBridgeMessage
  | InstallApkUpdateBridgeMessage
  | BackResultBridgeMessage;

export type NavigationDecision = "allow" | "external" | "block";

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const MAX_BRIDGE_ID_LEN = 64;
const MAX_BRIDGE_URL_LEN = 4096;
const MAX_BRIDGE_FILENAME_LEN = 255;
const MAX_BRIDGE_VERSION_LEN = 64;

export const DEFAULT_DARK_BG = "#090a0d";
export const DEFAULT_LIGHT_BG = "#f8fafc";

export function sanitizeThemeBackgroundColor(
  raw: unknown,
  isDark: boolean
): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (HEX_COLOR_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return isDark ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG;
}

export function isSameEngineOrigin(
  rawUrl: string | undefined | null,
  engineBaseUrl: string
): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return false;

  let target: URL;
  let base: URL;
  try {
    target = new URL(trimmed);
    base = new URL(engineBaseUrl);
  } catch {
    return false;
  }

  return (
    target.protocol === "http:" &&
    target.hostname === "127.0.0.1" &&
    base.protocol === "http:" &&
    base.hostname === "127.0.0.1" &&
    target.port !== "" &&
    target.port === base.port &&
    !target.username &&
    !target.password
  );
}

export function buildEngineOriginWhitelist(engineBaseUrl: string): string[] {
  const clean = engineBaseUrl.replace(/\/+$/, "");
  return [clean, `${clean}/*`, "about:blank"];
}

export function isAllowedWebViewNavigationUrl(
  rawUrl: string,
  engineBaseUrl: string
): NavigationDecision {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "block";
  if (trimmed === "about:blank") return "allow";

  if (isSameEngineOrigin(trimmed, engineBaseUrl)) {
    return "allow";
  }

  let target: URL;
  try {
    target = new URL(trimmed);
  } catch {
    return "block";
  }

  if (target.protocol === "https:" && !target.username && !target.password) {
    return "external";
  }

  return "block";
}

function isValidBridgeId(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= MAX_BRIDGE_ID_LEN &&
    /^[A-Za-z0-9_-]+$/.test(raw)
  );
}

export function parseWebBridgeMessage(
  rawData: string
): MobileWebBridgeMessage | null {
  if (!rawData || rawData.length > 16384) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  switch (rec.type) {
    case "sync_theme": {
      const isDark = rec.isDark !== false;
      const theme =
        typeof rec.theme === "string" && rec.theme.trim()
          ? rec.theme.trim().slice(0, 64)
          : isDark
          ? "dark"
          : "light";
      return {
        type: "sync_theme",
        theme,
        isDark,
        backgroundColor: sanitizeThemeBackgroundColor(rec.backgroundColor, isDark),
      };
    }
    case "scan_qr": {
      if (!isValidBridgeId(rec.id)) return null;
      return { type: "scan_qr", id: rec.id };
    }
    case "download_url": {
      if (!isValidBridgeId(rec.id)) return null;
      if (typeof rec.url !== "string" || rec.url.length === 0 || rec.url.length > MAX_BRIDGE_URL_LEN) {
        return null;
      }
      const filename =
        typeof rec.filename === "string" && rec.filename.trim()
          ? rec.filename.trim().slice(0, MAX_BRIDGE_FILENAME_LEN)
          : undefined;
      return {
        type: "download_url",
        id: rec.id,
        url: rec.url,
        filename,
      };
    }
    case "install_apk_update": {
      if (!isValidBridgeId(rec.id)) return null;
      if (
        typeof rec.downloadUrl !== "string" ||
        rec.downloadUrl.trim().length === 0 ||
        rec.downloadUrl.length > MAX_BRIDGE_URL_LEN
      ) {
        return null;
      }
      if (typeof rec.expectedSha256 !== "string" || !SHA256_HEX_RE.test(rec.expectedSha256.trim())) {
        return null;
      }
      const versionLabel =
        typeof rec.versionLabel === "string" && rec.versionLabel.trim()
          ? rec.versionLabel.trim().slice(0, MAX_BRIDGE_VERSION_LEN)
          : undefined;
      return {
        type: "install_apk_update",
        id: rec.id,
        downloadUrl: rec.downloadUrl.trim(),
        expectedSha256: rec.expectedSha256.trim().toLowerCase(),
        versionLabel,
      };
    }
    case "back_result": {
      if (!isValidBridgeId(rec.id)) return null;
      return {
        type: "back_result",
        id: rec.id,
        handled: rec.handled === true,
      };
    }
    default:
      return null;
  }
}

/**
 * Generates the script injected into WebView before page scripts execute so
 * Hydra's Web UI (`web/dist`) immediately sees `window.__HYDRA_MOBILE_BRIDGE__`.
 */
export function buildMobileBridgeInitScript(): string {
  return `(function () {
  if (window.__HYDRA_MOBILE_BRIDGE__) return;
  var pending = Object.create(null);
  var seq = 0;

  function post(msg) {
    if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    }
  }

  function callNative(type, payload) {
    return new Promise(function (resolve, reject) {
      var id = "req_" + (++seq) + "_" + Date.now();
      pending[id] = { resolve: resolve, reject: reject };
      var msg = Object.assign({ type: type, id: id }, payload || {});
      post(msg);
    });
  }

  window.__HYDRA_MOBILE_BRIDGE_RESOLVE__ = function (id, ok, value) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    if (ok) {
      entry.resolve(value);
    } else {
      entry.reject(new Error(typeof value === "string" ? value : "Mobile bridge error"));
    }
  };

  window.__HYDRA_MOBILE_BRIDGE_DISPATCH_BACK__ = function (id) {
    var handled = false;
    try {
      if (typeof window.__HYDRA_MOBILE_BRIDGE_BACK__ === "function") {
        handled = Boolean(window.__HYDRA_MOBILE_BRIDGE_BACK__());
      }
    } catch (_) {
      handled = false;
    }
    post({ type: "back_result", id: id, handled: handled });
  };

  window.__HYDRA_MOBILE_BRIDGE__ = {
    isNativeMobile: true,
    scanQR: function () {
      return callNative("scan_qr");
    },
    syncTheme: function (payload) {
      if (!payload || typeof payload !== "object") return;
      post({
        type: "sync_theme",
        theme: typeof payload.theme === "string" ? payload.theme : "",
        isDark: Boolean(payload.isDark),
        backgroundColor: typeof payload.backgroundColor === "string" ? payload.backgroundColor : ""
      });
    },
    downloadUrl: function (url, filename) {
      if (typeof url !== "string") return false;
      var trimmed = url.trim();
      if (!trimmed || /^(?:blob|data):/i.test(trimmed)) {
        return false;
      }
      var resolved = trimmed;
      if (trimmed.charAt(0) === "/" && trimmed.charAt(1) !== "/") {
        try {
          resolved = new URL(trimmed, window.location.origin).href;
        } catch (_) {
          return false;
        }
      }
      return callNative("download_url", {
        url: resolved,
        filename: typeof filename === "string" ? filename : ""
      });
    },
    installApkUpdate: function (downloadUrl, expectedSha256, versionLabel) {
      if (typeof downloadUrl !== "string" || typeof expectedSha256 !== "string") {
        return Promise.reject(new Error("Invalid APK update parameters"));
      }
      return callNative("install_apk_update", {
        downloadUrl: downloadUrl.trim(),
        expectedSha256: expectedSha256.trim(),
        versionLabel: typeof versionLabel === "string" ? versionLabel.trim() : ""
      });
    }
  };
})(); true;`;
}

export function buildResolveBridgeCallScript(
  id: string,
  ok: boolean,
  value: unknown
): string {
  return `window.__HYDRA_MOBILE_BRIDGE_RESOLVE__ && window.__HYDRA_MOBILE_BRIDGE_RESOLVE__(${JSON.stringify(
    id
  )}, ${ok ? "true" : "false"}, ${JSON.stringify(value)}); true;`;
}

export function buildDispatchBackScript(id: string): string {
  return `window.__HYDRA_MOBILE_BRIDGE_DISPATCH_BACK__ && window.__HYDRA_MOBILE_BRIDGE_DISPATCH_BACK__(${JSON.stringify(
    id
  )}); true;`;
}
