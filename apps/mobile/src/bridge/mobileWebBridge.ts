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

export interface SaveFileBase64BridgeMessage {
  type: "save_file_base64";
  id: string;
  base64: string;
  filename: string;
  mimeType?: string;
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
  | SaveFileBase64BridgeMessage
  | InstallApkUpdateBridgeMessage
  | BackResultBridgeMessage
  | GetNotificationPermissionBridgeMessage
  | RequestNotificationPermissionBridgeMessage
  | SendNotificationBridgeMessage;

export type NavigationDecision = "allow" | "external" | "block";

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const WINDOWS_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const ALLOWED_MAILTO_QUERY_KEYS = new Set(["subject", "body", "cc", "bcc"]);
const SAFE_MIME_TYPE_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const MAX_BRIDGE_ID_LEN = 64;
const MAX_BRIDGE_URL_LEN = 4096;
const MAX_BRIDGE_FILENAME_LEN = 255;
const MAX_BRIDGE_VERSION_LEN = 64;
const MAX_SMALL_BRIDGE_MSG_LEN = 16384;

export const MAX_BASE64_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_BASE64_STRING_LEN = Math.ceil(MAX_BASE64_FILE_BYTES / 3) * 4;
export const MAX_BASE64_FILENAME_LEN = 128;
export const DEFAULT_DOWNLOAD_FILENAME = "hydra-download";
const MAX_SAVE_FILE_BASE64_MSG_LEN = MAX_BASE64_STRING_LEN + 4096;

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

export function sanitizeBase64Payload(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_BASE64_STRING_LEN ||
    raw.length % 4 !== 0
  ) {
    return null;
  }
  if (!STRICT_BASE64_RE.test(raw)) {
    return null;
  }
  const padding = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
  const decodedBytes = (raw.length / 4) * 3 - padding;
  if (decodedBytes <= 0 || decodedBytes > MAX_BASE64_FILE_BYTES) {
    return null;
  }
  return raw;
}

export function sanitizeDownloadFilename(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_DOWNLOAD_FILENAME;
  const leaf = raw
    .trim()
    .split("/")
    .pop()!
    .split("\\")
    .pop()!;
  let cleaned = leaf
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F"*:<>?|/\\]/g, "_")
    .trim();
  while (cleaned.includes("..")) {
    cleaned = cleaned.replace(/\.\./g, ".");
  }
  cleaned = cleaned.replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return DEFAULT_DOWNLOAD_FILENAME;
  }
  const firstStem = cleaned.split(".")[0] ?? "";
  if (WINDOWS_RESERVED_STEM_RE.test(firstStem)) {
    cleaned = `hydra-${cleaned}`;
  }
  const runes = Array.from(cleaned);
  if (runes.length <= MAX_BASE64_FILENAME_LEN) {
    return cleaned;
  }
  const dotIdx = cleaned.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < cleaned.length - 1) {
    const ext = cleaned.slice(dotIdx + 1);
    const extRunes = Array.from(ext);
    if (extRunes.length >= 1 && extRunes.length <= 12 && extRunes.length + 2 <= MAX_BASE64_FILENAME_LEN) {
      const stemRunes = Array.from(cleaned.slice(0, dotIdx));
      const stemBudget = MAX_BASE64_FILENAME_LEN - extRunes.length - 1;
      const stem = stemRunes.slice(0, stemBudget).join("").replace(/[. ]+$/, "");
      if (stem) {
        return `${stem}.${ext}`;
      }
    }
  }
  const truncated = runes.slice(0, MAX_BASE64_FILENAME_LEN).join("").replace(/[. ]+$/, "");
  return truncated || DEFAULT_DOWNLOAD_FILENAME;
}

export function sanitizeDownloadMimeType(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const candidate = raw.split(";")[0]!.trim().toLowerCase();
  if (!candidate || !SAFE_MIME_TYPE_RE.test(candidate)) {
    return undefined;
  }
  return candidate;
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
  // Reject control characters (including CRLF) before trimming so header/intent injection is blocked.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(rawUrl)) {
    return "block";
  }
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

  if (
    target.protocol === "mailto:" &&
    !target.username &&
    !target.password &&
    trimmed.length <= 2048
  ) {
    if (target.hash) {
      return "block";
    }
    const rest = trimmed.slice("mailto:".length).trim();
    if (rest.length === 0 || rest.startsWith("//")) {
      return "block";
    }
    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(target.pathname);
    } catch {
      return "block";
    }
    // eslint-disable-next-line no-control-regex
    if (!decodedPathname.trim() || /[\u0000-\u001F\u007F]/.test(decodedPathname)) {
      return "block";
    }
    for (const [rawKey, rawVal] of target.searchParams.entries()) {
      const key = rawKey.toLowerCase();
      if (!ALLOWED_MAILTO_QUERY_KEYS.has(key)) {
        return "block";
      }
      // Block decoded CRLF / control chars (e.g. %0D%0A header injection in mailto params).
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001F\u007F]/.test(rawVal)) {
        return "block";
      }
    }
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
  if (!rawData || rawData.length > MAX_SAVE_FILE_BASE64_MSG_LEN) return null;
  if (
    rawData.length > MAX_SMALL_BRIDGE_MSG_LEN &&
    !rawData.slice(0, 256).includes('"save_file_base64"') &&
    !rawData.slice(-256).includes('"save_file_base64"')
  ) {
    return null;
  }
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
  if (rec.type !== "save_file_base64" && rawData.length > MAX_SMALL_BRIDGE_MSG_LEN) {
    return null;
  }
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
    case "save_file_base64": {
      if (!isValidBridgeId(rec.id)) return null;
      if (typeof rec.filename !== "string" || rec.filename.length > 1024) {
        return null;
      }
      if (rec.mimeType !== undefined && (typeof rec.mimeType !== "string" || rec.mimeType.length > 256)) {
        return null;
      }
      const base64 = sanitizeBase64Payload(rec.base64);
      if (!base64) return null;
      return {
        type: "save_file_base64",
        id: rec.id,
        base64,
        filename: sanitizeDownloadFilename(rec.filename),
        mimeType: sanitizeDownloadMimeType(rec.mimeType),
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
    saveFileBase64: function (base64, filename, mimeType) {
      if (typeof base64 !== "string" || typeof filename !== "string") {
        return Promise.resolve(false);
      }
      if (
        !base64 ||
        base64.length > ${MAX_BASE64_STRING_LEN} ||
        base64.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
      ) {
        return Promise.resolve(false);
      }
      var pad = base64.slice(-2) === "==" ? 2 : base64.slice(-1) === "=" ? 1 : 0;
      var decodedBytes = (base64.length / 4) * 3 - pad;
      if (decodedBytes <= 0 || decodedBytes > ${MAX_BASE64_FILE_BYTES}) {
        return Promise.resolve(false);
      }
      var req = {
        base64: base64,
        filename: filename.slice(0, 512)
      };
      if (typeof mimeType === "string" && mimeType.trim()) {
        req.mimeType = mimeType.trim().slice(0, 128);
      }
      return callNative("save_file_base64", req);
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
