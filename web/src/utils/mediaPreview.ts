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

export interface HydraMobileBridge {
  downloadUrl?: (url: string, filename: string) => void | boolean;
}

type HydraMobileBridgeWindow = Window & {
  __HYDRA_MOBILE_BRIDGE__?: HydraMobileBridge;
};

export function triggerBlobDownload(blobUrl: string, filePath: string): void {
  const filename = getFileBasename(filePath);
  if (typeof window !== "undefined") {
    const bridge = (window as HydraMobileBridgeWindow).__HYDRA_MOBILE_BRIDGE__;
    if (typeof bridge?.downloadUrl === "function") {
      const handled = bridge.downloadUrl(blobUrl, filename);
      if (handled !== false) {
        return;
      }
    }
  }
  if (typeof document === "undefined") return;
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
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
