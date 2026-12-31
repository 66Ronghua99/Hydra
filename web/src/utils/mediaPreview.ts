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

export interface HydraMobileBridge {
  downloadUrl?: (
    url: string,
    filename: string
  ) => void | boolean | Promise<void | boolean>;
}

type HydraMobileBridgeWindow = Window & {
  __HYDRA_MOBILE_BRIDGE__?: HydraMobileBridge;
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

export function triggerBlobDownload(blobUrl: string, filePath: string): void {
  const filename = sanitizeDownloadFilename(filePath);
  if (typeof window !== "undefined") {
    const bridge = (window as HydraMobileBridgeWindow).__HYDRA_MOBILE_BRIDGE__;
    if (typeof bridge?.downloadUrl === "function") {
      try {
        const handled = bridge.downloadUrl(blobUrl, filename);
        if (handled !== false) {
          return;
        }
      } catch {
        // Fall back cleanly to browser <a download> if the native bridge throws.
      }
    }
  }
  clickSyntheticDownloadAnchor(blobUrl, filename);
}

/**
 * Downloads any non-sensitive file via the Hub's safe attachment endpoint
 * (`GET /api/machines/{id}/files/raw?project_path=...&path=...&download=1`).
 *
 * - Inside native mobile wrappers (Android WebView), delegates directly to
 *   `window.__HYDRA_MOBILE_BRIDGE__.downloadUrl(url, filename)` so the host can
 *   stream to Downloads / FileProvider without in-memory Blob limits.
 * - In standard browsers, fetches with `credentials: "same-origin"` and
 *   `X-Hydra-Fetch: 1` (required by Hub's `ValidateRawFileFetch` non-navigation
 *   guard), then saves the resulting Blob via a synthetic `<a download>`.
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
    const bridge = (window as HydraMobileBridgeWindow).__HYDRA_MOBILE_BRIDGE__;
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
  const blobUrl = URL.createObjectURL(blob);
  try {
    clickSyntheticDownloadAnchor(blobUrl, safeName);
  } finally {
    if (typeof setTimeout === "function") {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } else {
      URL.revokeObjectURL(blobUrl);
    }
  }
  return true;
}
