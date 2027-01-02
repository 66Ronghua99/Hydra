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

export type NativeNotificationPermissionStatus =
  | "granted"
  | "denied"
  | "default"
  | "unsupported";

export interface GetNotificationPermissionBridgeMessage {
  type: "get_notification_permission";
  id: string;
}

export interface RequestNotificationPermissionBridgeMessage {
  type: "request_notification_permission";
  id: string;
}

export interface SendNotificationBridgeMessage {
  type: "send_notification";
  id: string;
  title: string;
  body: string;
  tag?: string;
  targetJson?: string;
}

export type MobileWebBridgeMessage =
  | SyncThemeBridgeMessage
  | ScanQrBridgeMessage
  | DownloadUrlBridgeMessage
  | InstallApkUpdateBridgeMessage
  | BackResultBridgeMessage
  | GetNotificationPermissionBridgeMessage
  | RequestNotificationPermissionBridgeMessage
  | SendNotificationBridgeMessage;

export type NavigationDecision = "allow" | "external" | "block";

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const MAX_BRIDGE_ID_LEN = 64;
const MAX_BRIDGE_URL_LEN = 4096;
const MAX_BRIDGE_FILENAME_LEN = 255;
const MAX_BRIDGE_VERSION_LEN = 64;

export const MAX_NOTIFICATION_TITLE_CHARS = 120;
export const MAX_NOTIFICATION_BODY_CHARS = 180;
export const MAX_NOTIFICATION_TAG_CHARS = 128;
export const MAX_NOTIFICATION_TARGET_BYTES = 2048;

export const DEFAULT_DARK_BG = "#090a0d";
export const DEFAULT_LIGHT_BG = "#f8fafc";

export function normalizeNativeNotificationPermission(
  raw: unknown
): NativeNotificationPermissionStatus {
  if (raw === "granted" || raw === "denied" || raw === "default") {
    return raw;
  }
  return "unsupported";
}

export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function sanitizeNotificationText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string" || maxChars <= 0) return "";
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const runes = Array.from(cleaned);
  if (runes.length <= maxChars) return cleaned;
  if (maxChars <= 3) return runes.slice(0, maxChars).join("");
  return `${runes.slice(0, maxChars - 3).join("").trimEnd()}...`;
}

export function sanitizeNotificationTargetJson(raw: unknown): string | undefined {
  let candidate: string | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return undefined;
      }
      candidate = JSON.stringify(parsed);
    } catch {
      return undefined;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    try {
      candidate = JSON.stringify(raw);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }

  if (!candidate || !candidate.startsWith("{") || !candidate.endsWith("}")) {
    return undefined;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(candidate)) {
    return undefined;
  }
  if (utf8ByteLength(candidate) > MAX_NOTIFICATION_TARGET_BYTES) {
    return undefined;
  }
  return candidate;
}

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
    case "get_notification_permission": {
      if (!isValidBridgeId(rec.id)) return null;
      return { type: "get_notification_permission", id: rec.id };
    }
    case "request_notification_permission": {
      if (!isValidBridgeId(rec.id)) return null;
      return { type: "request_notification_permission", id: rec.id };
    }
    case "send_notification": {
      if (!isValidBridgeId(rec.id)) return null;
      if (typeof rec.title !== "string" || rec.title.length > 4096) return null;
      if (rec.body !== undefined && (typeof rec.body !== "string" || rec.body.length > 8192)) {
        return null;
      }
      const title = sanitizeNotificationText(rec.title, MAX_NOTIFICATION_TITLE_CHARS);
      if (!title) return null;
      const body = sanitizeNotificationText(rec.body ?? "", MAX_NOTIFICATION_BODY_CHARS);
      const tagRaw = sanitizeNotificationText(rec.tag, MAX_NOTIFICATION_TAG_CHARS);
      const tag = tagRaw || undefined;
      const targetJson = sanitizeNotificationTargetJson(
        rec.targetJson !== undefined ? rec.targetJson : rec.target
      );
      return {
        type: "send_notification",
        id: rec.id,
        title,
        body,
        tag,
        targetJson,
      };
    }
    default:
      return null;
  }
}

function safeJsonLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/<\/script/gi, "<\\/script");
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

  function utf8Bytes(str) {
    var bytes = 0;
    for (var i = 0; i < str.length; i += 1) {
      var c = str.charCodeAt(i);
      if (c <= 0x7f) {
        bytes += 1;
      } else if (c <= 0x7ff) {
        bytes += 2;
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function sanitizeText(raw, maxChars) {
    if (typeof raw !== "string" || maxChars <= 0) return "";
    var cleaned = raw
      .replace(/[\\r\\n\\t]+/g, " ")
      .replace(/[\\u0000-\\u001F\\u007F-\\u009F]/g, "")
      .replace(/\\s+/g, " ")
      .trim();
    if (!cleaned) return "";
    var runes = Array.from(cleaned);
    if (runes.length <= maxChars) return cleaned;
    if (maxChars <= 3) return runes.slice(0, maxChars).join("");
    return runes.slice(0, maxChars - 3).join("").trimEnd() + "...";
  }

  function serializeTarget(raw) {
    var compact = "";
    try {
      if (typeof raw === "string") {
        var trimmed = raw.trim();
        if (!trimmed) return undefined;
        var parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
        compact = JSON.stringify(parsed);
      } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        compact = JSON.stringify(raw);
      } else {
        return undefined;
      }
    } catch (_) {
      return undefined;
    }
    if (!compact || compact.charAt(0) !== "{" || compact.charAt(compact.length - 1) !== "}") {
      return undefined;
    }
    if (/[\\u0000-\\u001F\\u007F]/.test(compact)) return undefined;
    if (utf8Bytes(compact) > ${MAX_NOTIFICATION_TARGET_BYTES}) return undefined;
    return compact;
  }

  var notificationNavHandler =
    typeof window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ === "function"
      ? window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__
      : undefined;
  var queuedNotificationTarget = null;

  function invokeNotificationNavHandler(handler, targetJson) {
    try {
      handler(targetJson);
    } catch (_) {}
  }

  try {
    Object.defineProperty(window, "__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__", {
      configurable: true,
      enumerable: true,
      get: function () {
        return notificationNavHandler;
      },
      set: function (fn) {
        notificationNavHandler = fn;
        if (typeof fn === "function" && queuedNotificationTarget !== null) {
          var pendingTarget = queuedNotificationTarget;
          queuedNotificationTarget = null;
          Promise.resolve().then(function () {
            if (notificationNavHandler === fn) {
              invokeNotificationNavHandler(fn, pendingTarget);
            }
          });
        }
      }
    });
  } catch (_) {}

  window.__HYDRA_MOBILE_BRIDGE_DISPATCH_NOTIFICATION__ = function (targetJson) {
    if (typeof targetJson !== "string" || !targetJson) return;
    var handler =
      typeof notificationNavHandler === "function"
        ? notificationNavHandler
        : typeof window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ === "function"
          ? window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__
          : null;
    if (handler) {
      queuedNotificationTarget = null;
      invokeNotificationNavHandler(handler, targetJson);
    } else {
      queuedNotificationTarget = targetJson;
    }
  };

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
    },
    getNotificationPermission: function () {
      return callNative("get_notification_permission");
    },
    requestNotificationPermission: function () {
      return callNative("request_notification_permission");
    },
    sendNotification: function (payload) {
      if (!payload || typeof payload !== "object" || typeof payload.title !== "string") {
        return Promise.resolve(false);
      }
      var title = sanitizeText(payload.title, ${MAX_NOTIFICATION_TITLE_CHARS});
      if (!title) {
        return Promise.resolve(false);
      }
      var body = sanitizeText(typeof payload.body === "string" ? payload.body : "", ${MAX_NOTIFICATION_BODY_CHARS});
      var tag = sanitizeText(typeof payload.tag === "string" ? payload.tag : "", ${MAX_NOTIFICATION_TAG_CHARS});
      var targetJson = serializeTarget(payload.target);
      var req = {
        title: title,
        body: body
      };
      if (tag) req.tag = tag;
      if (targetJson) req.targetJson = targetJson;
      return callNative("send_notification", req);
    }
  };
})(); true;`;
}

export function buildResolveBridgeCallScript(
  id: string,
  ok: boolean,
  value: unknown
): string {
  return `window.__HYDRA_MOBILE_BRIDGE_RESOLVE__ && window.__HYDRA_MOBILE_BRIDGE_RESOLVE__(${safeJsonLiteral(
    id
  )}, ${ok ? "true" : "false"}, ${safeJsonLiteral(value)}); true;`;
}

export function buildDispatchBackScript(id: string): string {
  return `window.__HYDRA_MOBILE_BRIDGE_DISPATCH_BACK__ && window.__HYDRA_MOBILE_BRIDGE_DISPATCH_BACK__(${safeJsonLiteral(
    id
  )}); true;`;
}

export function buildDispatchNotificationScript(targetJson: string): string {
  const safeTarget = sanitizeNotificationTargetJson(targetJson);
  if (!safeTarget) {
    return "true;";
  }
  const literal = safeJsonLiteral(safeTarget);
  return `(function () {
  var targetJson = ${literal};
  if (typeof window.__HYDRA_MOBILE_BRIDGE_DISPATCH_NOTIFICATION__ === "function") {
    window.__HYDRA_MOBILE_BRIDGE_DISPATCH_NOTIFICATION__(targetJson);
  } else if (typeof window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ === "function") {
    window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__(targetJson);
  }
})(); true;`;
}
