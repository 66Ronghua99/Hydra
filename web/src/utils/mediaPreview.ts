import type { FileContentResponse } from "@hydra/protocol";

export const PREVIEWABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
]);

export const PREVIEWABLE_PDF_MIME = "application/pdf" as const;
export const SVG_MIME = "image/svg+xml" as const;

/**
 * File extensions eligible for direct zero-Base64 binary streaming via
 * GET /api/machines/{id}/files/raw. Strictly excludes .svg (served via UTF-8
 * text + gzip, never raw endpoint [R3-2]).
 */
export const BINARY_MEDIA_CANDIDATE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
]);

/**
 * File extensions eligible for Pure-Relay HTTP Range streaming via
 * GET/HEAD /api/machines/{id}/files/stream (magic-byte verified on agent).
 */
export const VIDEO_MEDIA_CANDIDATE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp4",
  ".m4v",
  ".webm",
  ".mov",
]);

export const PREVIEWABLE_VIDEO_MIMES: ReadonlySet<string> = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

function getLowerExtension(filePath: string): string {
  const lower = filePath.trim().toLowerCase();
  const slashIdx = Math.max(lower.lastIndexOf("/"), lower.lastIndexOf("\\"));
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return "";
  return base.slice(dotIdx);
}

export function isBinaryMediaCandidatePath(filePath: string): boolean {
  const ext = getLowerExtension(filePath);
  return ext !== "" && BINARY_MEDIA_CANDIDATE_EXTENSIONS.has(ext);
}

export function isVideoMediaCandidatePath(filePath: string): boolean {
  const ext = getLowerExtension(filePath);
  return ext !== "" && VIDEO_MEDIA_CANDIDATE_EXTENSIONS.has(ext);
}

export type FilePreviewKind =
  | "image"
  | "pdf"
  | "svg"
  | "markdown"
  | "text"
  | "unsupported_binary";

export type MediaPreviewKind = "image" | "svg" | "pdf";

export interface ScopedFileContent {
  key: string;
  data: FileContentResponse;
  blobUrl?: string;
}

export interface FileViewerState {
  targetKey: string;
  activeFile: FileContentResponse | null;
  previewKind: FilePreviewKind;
  isBinaryMedia: boolean;
  isUnsupportedBinary: boolean;
  isPreviewableText: boolean;
  showMediaPreview: boolean;
}

export function buildFileTargetKey(
  machineId: string,
  projectPath: string,
  filePath: string
): string {
  return `${machineId}\0${projectPath}\0${filePath}`;
}

export function resolveScopedFile(
  loaded: ScopedFileContent | null,
  machineId: string,
  projectPath: string,
  filePath: string
): FileContentResponse | null {
  if (!loaded || !filePath) {
    return null;
  }
  return loaded.key === buildFileTargetKey(machineId, projectPath, filePath)
    ? loaded.data
    : null;
}

export function deriveFileViewerState(params: {
  loadedFile: ScopedFileContent | null;
  machineId: string;
  projectPath: string;
  filePath: string;
  previewMode: boolean;
  suppressWhileLoading?: boolean;
}): FileViewerState {
  const {
    loadedFile,
    machineId,
    projectPath,
    filePath,
    previewMode,
    suppressWhileLoading = false,
  } = params;
  const targetKey = buildFileTargetKey(machineId, projectPath, filePath);
  const activeFile = suppressWhileLoading
    ? null
    : resolveScopedFile(loadedFile, machineId, projectPath, filePath);
  const previewKind = classifyFilePreview(activeFile, filePath);
  const isBinaryMedia = previewKind === "image" || previewKind === "pdf";
  const isUnsupportedBinary = previewKind === "unsupported_binary";
  const isPreviewableText = previewKind === "markdown" || previewKind === "svg";
  const showMediaPreview =
    activeFile !== null && (isBinaryMedia || (previewKind === "svg" && previewMode));

  return {
    targetKey,
    activeFile,
    previewKind,
    isBinaryMedia,
    isUnsupportedBinary,
    isPreviewableText,
    showMediaPreview,
  };
}

export function classifyFilePreview(
  file: FileContentResponse | null,
  filePath: string
): FilePreviewKind {
  const normalizedMime = file?.mime_type?.trim().toLowerCase() ?? "";
  const lowerPath = filePath.trim().toLowerCase();

  if (file?.encoding === "base64" || file?.encoding === "raw") {
    if (PREVIEWABLE_IMAGE_MIMES.has(normalizedMime)) {
      return "image";
    }
    if (normalizedMime === PREVIEWABLE_PDF_MIME) {
      return "pdf";
    }
    return "unsupported_binary";
  }

  if (normalizedMime === SVG_MIME || lowerPath.endsWith(".svg")) {
    return "svg";
  }
  if (lowerPath.endsWith(".md")) {
    return "markdown";
  }
  return "text";
}

export function decodeBase64ToBlob(base64: string, mimeType: string): Blob {
  const cleaned = /\s/.test(base64) ? base64.replace(/\s+/g, "") : base64;
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export function createMediaPreviewBlob(
  file: FileContentResponse,
  kind: MediaPreviewKind
): Blob {
  if (kind === "svg") {
    return new Blob([file.content], { type: SVG_MIME });
  }
  if (kind === "pdf") {
    return decodeBase64ToBlob(file.content, PREVIEWABLE_PDF_MIME);
  }
  const normalizedMime = file.mime_type?.trim().toLowerCase() ?? "";
  if (!PREVIEWABLE_IMAGE_MIMES.has(normalizedMime)) {
    throw new Error(`Unsupported image MIME type: ${normalizedMime || "unknown"}`);
  }
  return decodeBase64ToBlob(file.content, normalizedMime);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

export function getFileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : "download";
}

export function isSymlinkFileContent(
  file: FileContentResponse | null | undefined
): boolean {
  return Boolean(
    file &&
      typeof file === "object" &&
      (file as FileContentResponse & { is_symlink?: unknown }).is_symlink === true
  );
}

export function canDownloadLoadedFile(
  activeFile: FileContentResponse | null | undefined,
  activeErr?: string
): boolean {
  return Boolean(activeFile && !activeErr);
}

/**
 * Recognizes the backend's non-sensitive binary preview rejection messages
 * (e.g. `.zip`, `.docx`, `.xlsx`, `.mp3`, `.wav`) so the viewer can offer
 * safe attachment download (`?download=1`), while strictly returning false for
 * any 403 / `ERR_PATH_FORBIDDEN` / secret / unauthorized / missing-file error.
 */
export function isUnsupportedBinaryReadError(errMsg: string | null | undefined): boolean {
  if (!errMsg) return false;
  const lower = errMsg.toLowerCase();
  if (
    lower.includes("err_path_forbidden") ||
    lower.includes("err_unauthorized") ||
    lower.includes("err_not_found") ||
    lower.includes("forbidden") ||
    lower.includes("secret") ||
    lower.includes("unauthorized") ||
    lower.includes("403")
  ) {
    return false;
  }
  return (
    lower.includes("binary files are not supported") ||
    lower.includes("err_unsupported_media") ||
    lower.includes("unsupported binary")
  );
}

export function buildRawFileDownloadUrl(
  machineId: string,
  projectPath: string,
  filePath: string
): string {
  return `/api/machines/${encodeURIComponent(machineId)}/files/raw?project_path=${encodeURIComponent(projectPath)}&path=${encodeURIComponent(filePath)}&download=1`;
}

export const MAX_NATIVE_BLOB_DOWNLOAD_BYTES = 10 * 1024 * 1024;
/** Maximum encoded length for pure standard Base64 representing <= 10 MiB (ceil(10_485_760 / 3) * 4). */
export const MAX_NATIVE_BLOB_BASE64_LENGTH = 13_981_016;

const STRICT_STANDARD_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const SAFE_NATIVE_MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

export function isStrictStandardBase64(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length <= MAX_NATIVE_BLOB_BASE64_LENGTH &&
    value.length % 4 === 0 &&
    STRICT_STANDARD_BASE64_RE.test(value)
  );
}

/**
 * Strips MIME parameters (e.g. `;charset=utf-8`) and validates against the strict
 * native bridge allowlist regex (`type/subtype`), falling back to `application/octet-stream`.
 */
export function normalizeNativeDownloadMimeType(raw?: string): string {
  const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return SAFE_NATIVE_MIME_RE.test(base) ? base : "application/octet-stream";
}

export interface HydraMobileBridge {
  isNativeMobile?: boolean;
  downloadUrl?: (
    url: string,
    filename: string
  ) => void | boolean | Promise<void | boolean>;
  saveFileBase64?: (
    base64: string,
    filename: string,
    mimeType?: string
  ) => boolean | Promise<boolean>;
}

interface TauriDownloadInternals {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

type NativeDownloadWindow = Window & {
  __HYDRA_MOBILE_BRIDGE__?: HydraMobileBridge;
  __TAURI_INTERNALS__?: TauriDownloadInternals;
};

const MAX_DOWNLOAD_FILENAME_LENGTH = 180;

/**
 * Sanitizes a raw file path or caller-supplied filename down to a safe, single-segment
 * basename suitable for native OS download bridges and `<a download>`.
 */
export function sanitizeDownloadFilename(raw: string): string {
  const normalized = (raw ?? "").replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const base = segments.length > 0 ? segments[segments.length - 1]! : "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[/\\:"*?<>|]/g, "_")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "download";
  }
  const truncated = Array.from(cleaned).slice(0, MAX_DOWNLOAD_FILENAME_LENGTH).join("").trim();
  if (!truncated || truncated === "." || truncated === "..") {
    return "download";
  }
  return truncated;
}

function clickSyntheticDownloadAnchor(href: string, filename: string): void {
  if (typeof document === "undefined") return;
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string | null> {
  if (blob.size > MAX_NATIVE_BLOB_DOWNLOAD_BYTES) {
    return null;
  }
  try {
    let encoded: string | null = null;
    if (typeof blob.arrayBuffer === "function") {
      const buf = await blob.arrayBuffer();
      if (buf.byteLength > MAX_NATIVE_BLOB_DOWNLOAD_BYTES) {
        return null;
      }
      encoded = encodeBytesToBase64(new Uint8Array(buf));
    } else if (typeof FileReader !== "undefined") {
      encoded = await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === "string" ? reader.result : "";
          const commaIdx = result.indexOf(",");
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1).replace(/\s+/g, "") : null);
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    }
    if (encoded === null || !isStrictStandardBase64(encoded)) {
      return null;
    }
    return encoded;
  } catch {
    return null;
  }
}

async function resolveBlobForNativeDownload(blobOrUrl: Blob | string): Promise<Blob | null> {
  if (typeof blobOrUrl !== "string") {
    return blobOrUrl;
  }
  if (!blobOrUrl.startsWith("blob:") || typeof fetch !== "function") {
    return null;
  }
  const currentOrigin = typeof window !== "undefined" ? window.location?.origin : undefined;
  if (currentOrigin && currentOrigin !== "null" && !blobOrUrl.startsWith(`blob:${currentOrigin}/`)) {
    return null;
  }
  try {
    const resp = await fetch(blobOrUrl);
    if (!resp.ok) return null;
    return await resp.blob();
  } catch {
    return null;
  }
}

function triggerAnchorFromBlob(blob: Blob, filename: string): boolean {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return false;
  }
  const blobUrl = URL.createObjectURL(blob);
  try {
    clickSyntheticDownloadAnchor(blobUrl, filename);
    return true;
  } finally {
    if (typeof setTimeout === "function") {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } else {
      URL.revokeObjectURL(blobUrl);
    }
  }
}

export interface TriggerBlobDownloadOptions {
  onTooLarge?: (maxBytes: number) => void;
}

/**
 * Unified three-shell file download router:
 * - Android native shell: streams loopback HTTP URLs via `downloadUrl` and saves
 *   in-memory Blobs (`<= 10 MiB`) as pure standard Base64 via `saveFileBase64`.
 * - Desktop Tauri v2 shell: saves in-memory Blobs (`<= 10 MiB`) as pure standard Base64 via
 *   `invoke("save_desktop_download", { payload: { filename, data_base64, mime_type } })`
 *   (falling back to `<a download>` on older shells); loopback `/api/...?download=1`
 *   URLs use `<a download>` intercepted by Tauri's `.on_download`.
 * - Standard browsers: uses `<a download>`.
 */
export async function triggerBlobDownload(
  blobOrUrl: Blob | string,
  filePath: string,
  mimeType?: string,
  opts?: TriggerBlobDownloadOptions
): Promise<boolean> {
  const filename = sanitizeDownloadFilename(filePath);
  const win = typeof window !== "undefined" ? (window as NativeDownloadWindow) : undefined;
  const bridge = win?.__HYDRA_MOBILE_BRIDGE__;
  const tauri = win?.__TAURI_INTERNALS__;

  // 1. Direct HTTP / relative loopback URL (e.g. /api/.../stream?download=1)
  if (typeof blobOrUrl === "string" && !/^(?:blob|data):/i.test(blobOrUrl)) {
    if (typeof bridge?.downloadUrl === "function") {
      try {
        const handled = await bridge.downloadUrl(blobOrUrl, filename);
        if (handled !== false) {
          return true;
        }
      } catch {
        // Fall back cleanly to browser <a download> if the native bridge throws.
      }
    }
    clickSyntheticDownloadAnchor(blobOrUrl, filename);
    return true;
  }

  // 2. Android native shell for in-memory Blob / blob: URL
  if (bridge) {
    if (typeof bridge.saveFileBase64 === "function") {
      const blob = await resolveBlobForNativeDownload(blobOrUrl);
      if (blob && blob.size > MAX_NATIVE_BLOB_DOWNLOAD_BYTES) {
        opts?.onTooLarge?.(MAX_NATIVE_BLOB_DOWNLOAD_BYTES);
        return false;
      }
      if (blob) {
        const base64 = await blobToBase64(blob);
        if (base64 !== null) {
          const resolvedMime = normalizeNativeDownloadMimeType(mimeType || blob.type);
          try {
            const saved = await bridge.saveFileBase64(base64, filename, resolvedMime);
            if (saved !== false) {
              return true;
            }
          } catch {
            // Fall through cleanly if saveFileBase64 throws.
          }
        }
      }
    }
    if (typeof blobOrUrl === "string" && typeof bridge.downloadUrl === "function") {
      try {
        const handled = await bridge.downloadUrl(blobOrUrl, filename);
        if (handled !== false) {
          return true;
        }
      } catch {
        // Fall back cleanly to browser <a download>.
      }
    }
  }

  // 3. Desktop Tauri v2 shell for in-memory Blob / blob: URL
  if (!bridge && typeof tauri?.invoke === "function") {
    const blob = await resolveBlobForNativeDownload(blobOrUrl);
    if (blob && blob.size > MAX_NATIVE_BLOB_DOWNLOAD_BYTES) {
      opts?.onTooLarge?.(MAX_NATIVE_BLOB_DOWNLOAD_BYTES);
      return false;
    }
    if (blob) {
      const base64 = await blobToBase64(blob);
      if (base64 !== null) {
        const resolvedMime = normalizeNativeDownloadMimeType(mimeType || blob.type);
        try {
          await tauri.invoke("save_desktop_download", {
            payload: {
              filename,
              data_base64: base64,
              mime_type: resolvedMime,
            },
          });
          return true;
        } catch {
          // Older Desktop binary without save_desktop_download falls back to <a download>.
        }
      }
    }
  }

  // 4. Browser (or fallback) <a download>
  if (typeof blobOrUrl === "string") {
    clickSyntheticDownloadAnchor(blobOrUrl, filename);
    return true;
  }
  return triggerAnchorFromBlob(blobOrUrl, filename);
}

/**
 * Downloads any non-sensitive file via the Hub's safe attachment endpoint
 * (`GET /api/machines/{id}/files/raw?project_path=...&path=...&download=1`).
 *
 * - Inside native mobile wrappers (Android WebView), delegates directly to
 *   `window.__HYDRA_MOBILE_BRIDGE__.downloadUrl(url, filename)` so the host can
 *   stream to Downloads / FileProvider without in-memory Blob limits.
 * - In Desktop Tauri / standard browsers, fetches with `credentials: "same-origin"`
 *   and `X-Hydra-Fetch: 1` (required by Hub's `ValidateRawFileFetch` non-navigation
 *   guard), then routes the resulting Blob through `triggerBlobDownload`.
 */
export async function triggerRawFileDownload(
  machineId: string,
  projectPath: string,
  filePath: string,
  filename?: string
): Promise<boolean> {
  const safeName = sanitizeDownloadFilename(filename?.trim() || filePath);
  const url = buildRawFileDownloadUrl(machineId, projectPath, filePath);

  if (typeof window !== "undefined") {
    const bridge = (window as NativeDownloadWindow).__HYDRA_MOBILE_BRIDGE__;
    if (typeof bridge?.downloadUrl === "function") {
      try {
        const handled = await bridge.downloadUrl(url, safeName);
        if (handled !== false) {
          return true;
        }
      } catch {
        // Fall back cleanly to same-origin fetch when native bridge throws or rejects.
      }
    }
  }

  if (typeof fetch !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return false;
  }

  const resp = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "X-Hydra-Fetch": "1" },
  });
  if (resp.status !== 200) {
    return false;
  }
  const blob = await resp.blob();
  const win = typeof window !== "undefined" ? (window as NativeDownloadWindow) : undefined;
  if (!win?.__HYDRA_MOBILE_BRIDGE__ && typeof win?.__TAURI_INTERNALS__?.invoke === "function") {
    return triggerBlobDownload(blob, safeName, blob.type);
  }
  return triggerAnchorFromBlob(blob, safeName);
}
