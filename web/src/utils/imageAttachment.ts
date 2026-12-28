import type {
  PromptAttachment,
  PromptImageAttachment,
  PromptProjectFileAttachment,
} from "@hydra/protocol";

export const ALLOWED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

/**
 * Use broad `image/*` on `<input type="file">` so mobile OS pickers (Android Photo Picker /
 * iOS Photos) open natively instead of falling back to slow generic DocumentsUI browsers
 * triggered by comma-separated MIME lists.
 */
export const IMAGE_FILE_INPUT_ACCEPT = "image/*";

export const MAX_PROMPT_IMAGES = 4;
export const MAX_SINGLE_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_PROMPT_FILES = 10;

const IMAGE_COMPRESS_THRESHOLD_BYTES = Math.floor(1.5 * 1024 * 1024);
const IMAGE_MAX_EDGE_PX = 2048;

const KNOWN_RASTER_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".jpe",
  ".jfif",
  ".webp",
  ".gif",
  ".heic",
  ".heif",
  ".hif",
  ".avif",
  ".bmp",
  ".dib",
  ".tif",
  ".tiff",
  ".ico",
]);

const BLOCKED_IMAGE_MIMES = new Set(["image/svg+xml", "image/svg"]);

const BLOCKED_EXTENSIONS = new Set([
  ".svg",
  ".svgz",
  ".html",
  ".htm",
  ".xhtml",
  ".xml",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".json",
  ".txt",
  ".md",
  ".csv",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".mp4",
  ".mov",
  ".webm",
  ".mp3",
  ".wav",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
]);

const TRANSCODABLE_EXTENSION_RE = /\.(heic|heif|hif|avif|bmp|dib|tif|tiff|ico)$/i;

export interface ComposerImageDraft {
  id: string;
  name: string;
  mimeType: AllowedImageMime;
  dataBase64: string;
  sizeBytes: number;
  previewUrl: string;
}

export interface ComposerFileDraft {
  id: string;
  path: string;
  startLine?: number;
  endLine?: number;
}

export function isAllowedImageMime(mime: string): mime is AllowedImageMime {
  const norm = mime.trim().toLowerCase();
  return (ALLOWED_IMAGE_MIMES as readonly string[]).includes(norm);
}

function getFileExtension(name: string): string {
  const clean = name.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) return "";
  return clean.slice(dot);
}

/**
 * Checks whether a dropped/pasted File is a plausible raster image candidate
 * (accepts `image/*` excluding SVG, plus empty-MIME files with known raster extensions).
 */
export function isSelectableImageFile(file: Pick<File, "type" | "name">): boolean {
  const rawMime = (file.type || "").trim().toLowerCase();
  const ext = getFileExtension(file.name || "");
  if (BLOCKED_IMAGE_MIMES.has(rawMime) || ext === ".svg" || ext === ".svgz") {
    return false;
  }
  if (rawMime) {
    return rawMime.startsWith("image/");
  }
  return KNOWN_RASTER_IMAGE_EXTENSIONS.has(ext);
}

/**
 * Sniffs PNG, JPEG, WebP, or GIF from leading file magic bytes.
 */
export function sniffAllowedImageMime(bytes: Uint8Array): AllowedImageMime | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function looksLikeMarkupPayload(bytes: Uint8Array): boolean {
  let text = "";
  const len = Math.min(bytes.length, 64);
  for (let i = 0; i < len; i += 1) {
    text += String.fromCharCode(bytes[i]!);
  }
  const trimmed = text.replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return (
    trimmed.startsWith("<svg") ||
    trimmed.startsWith("<?xml") ||
    trimmed.startsWith("<!doctype") ||
    trimmed.startsWith("<html")
  );
}

async function readFileHeaderBytes(file: File, maxBytes = 64): Promise<Uint8Array> {
  try {
    const slice = typeof file.slice === "function" ? file.slice(0, maxBytes) : file;
    const buf = await slice.arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return new Uint8Array(0);
  }
}

export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileDraftKey(path: string, startLine?: number, endLine?: number): string {
  const clean = path.trim();
  if (startLine && startLine > 0) {
    return endLine && endLine > startLine
      ? `${clean}#L${startLine}-L${endLine}`
      : `${clean}#L${startLine}`;
  }
  return clean;
}

export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function revokeImageDraft(draft: ComposerImageDraft): void {
  if (draft.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(draft.previewUrl);
  }
}

export function revokeImageDrafts(drafts: ComposerImageDraft[]): void {
  for (const d of drafts) {
    revokeImageDraft(d);
  }
}

export function toProtocolAttachments(
  images: ComposerImageDraft[],
  files: ComposerFileDraft[]
): PromptAttachment[] {
  const out: PromptAttachment[] = [];
  for (const img of images) {
    const item: PromptImageAttachment = {
      type: "image",
      mime_type: img.mimeType,
      data_base64: img.dataBase64,
      ...(img.name ? { name: img.name } : {}),
    };
    out.push(item);
  }
  for (const f of files) {
    const item: PromptProjectFileAttachment = {
      type: "project_file",
      path: f.path,
      ...(f.startLine && f.startLine > 0 ? { start_line: f.startLine } : {}),
      ...(f.startLine && f.endLine && f.endLine >= f.startLine ? { end_line: f.endLine } : {}),
    };
    out.push(item);
  }
  return out;
}

async function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to decode image"));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: AllowedImageMime,
  quality?: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

function preferJpegTranscode(rawMime: string, fileName: string): boolean {
  const lowerMime = rawMime.toLowerCase();
  const ext = getFileExtension(fileName);
  return (
    lowerMime === "image/jpeg" ||
    lowerMime === "image/jpg" ||
    lowerMime === "image/pjpeg" ||
    lowerMime.includes("heic") ||
    lowerMime.includes("heif") ||
    ext === ".heic" ||
    ext === ".heif" ||
    ext === ".hif" ||
    ext === ".jpg" ||
    ext === ".jpeg"
  );
}

function normalizeTranscodedFileName(name: string, mimeType: AllowedImageMime): string {
  const ext = mimeType === "image/jpeg" ? ".jpg" : `.${mimeType.split("/")[1] || "png"}`;
  const trimmed = name.trim();
  if (!trimmed) return `image${ext}`;
  if (TRANSCODABLE_EXTENSION_RE.test(trimmed)) {
    return trimmed.replace(TRANSCODABLE_EXTENSION_RE, ext);
  }
  return trimmed;
}

async function maybeCompressOrTranscodeImage(
  file: File,
  resolvedMime: AllowedImageMime | null,
  rawMime: string
): Promise<{ blob: Blob; mimeType: AllowedImageMime; transcoded: boolean }> {
  const needsTranscode = resolvedMime === null;

  // Preserve animated/small GIFs as-is when within the 2 MiB hard cap.
  if (!needsTranscode && resolvedMime === "image/gif") {
    if (file.size <= MAX_SINGLE_IMAGE_BYTES) {
      return { blob: file, mimeType: "image/gif", transcoded: false };
    }
    throw new Error(`GIF "${file.name || "image"}" exceeds the 2 MB single-image limit.`);
  }

  if (typeof document === "undefined") {
    if (needsTranscode) {
      throw new Error(
        `Unsupported image format "${file.type || file.name}". Allowed: PNG, JPEG, WebP, GIF.`
      );
    }
    if (file.size > MAX_SINGLE_IMAGE_BYTES) {
      throw new Error(`Image "${file.name || "image"}" exceeds the 2 MB single-image limit.`);
    }
    return { blob: file, mimeType: resolvedMime, transcoded: false };
  }

  let img: HTMLImageElement;
  try {
    img = await loadImageElement(file);
  } catch {
    throw new Error(
      `Could not decode image "${file.name || file.type || "file"}". Please choose a PNG, JPEG, WebP, or GIF image.`
    );
  }

  const maxDim = Math.max(img.naturalWidth, img.naturalHeight);
  if (maxDim <= 0) {
    throw new Error(
      `Could not decode image "${file.name || file.type || "file"}". Please choose a PNG, JPEG, WebP, or GIF image.`
    );
  }
  const needsResize = maxDim > IMAGE_MAX_EDGE_PX;
  const needsCompress = file.size > IMAGE_COMPRESS_THRESHOLD_BYTES;

  if (!needsTranscode && !needsResize && !needsCompress && file.size <= MAX_SINGLE_IMAGE_BYTES) {
    return { blob: file, mimeType: resolvedMime, transcoded: false };
  }

  const scale = needsResize ? IMAGE_MAX_EDGE_PX / maxDim : 1;
  const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
  const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    if (!needsTranscode && file.size <= MAX_SINGLE_IMAGE_BYTES) {
      return { blob: file, mimeType: resolvedMime, transcoded: false };
    }
    throw new Error("Canvas 2D context unavailable for image compression.");
  }
  ctx.drawImage(img, 0, 0, targetW, targetH);

  // Prefer JPEG for photo-oriented formats (JPEG/HEIC/HEIF) and WebP first for alpha-capable
  // sources, falling back across both to stay strictly within protocol-allowed MIME types.
  const targetMimes: AllowedImageMime[] = preferJpegTranscode(
    resolvedMime ?? rawMime,
    file.name || ""
  )
    ? ["image/jpeg", "image/webp"]
    : ["image/webp", "image/jpeg"];
  const qualities = [0.85, 0.72, 0.6];

  let smallest: { blob: Blob; mimeType: AllowedImageMime } | null = null;
  for (const candidateMime of targetMimes) {
    for (const q of qualities) {
      const encoded = await canvasToBlob(canvas, candidateMime, q);
      if (!encoded) continue;
      // Verify browser actually encoded a protocol-allowed MIME (some browsers fall back to PNG for WebP).
      const actualMime = isAllowedImageMime(encoded.type) ? encoded.type : candidateMime;
      if (!smallest || encoded.size < smallest.blob.size) {
        smallest = { blob: encoded, mimeType: actualMime };
      }
      if (encoded.size <= MAX_SINGLE_IMAGE_BYTES) {
        return { blob: encoded, mimeType: actualMime, transcoded: needsTranscode };
      }
    }
  }

  if (smallest && smallest.blob.size <= MAX_SINGLE_IMAGE_BYTES) {
    return { ...smallest, transcoded: needsTranscode };
  }
  throw new Error(
    `Image "${file.name || "image"}" is still over 2 MB after compression. Try a smaller image.`
  );
}

/**
 * Validates and optionally downscales/compresses/transcodes an image File for inline base64
 * transmission. Guarantees the emitted MIME type is strictly one of PNG, JPEG, WebP, or GIF
 * and respects the 2 MiB single-image cap, while tolerating mobile gallery formats (HEIC,
 * HEIF, AVIF, BMP, `image/jpg`, or empty `file.type`) whenever the browser can decode them.
 */
export async function processImageFile(file: File): Promise<ComposerImageDraft> {
  if (file.size === 0) {
    throw new Error(`Image "${file.name || "image"}" is empty.`);
  }

  const rawMime = (file.type || "").trim().toLowerCase();
  const ext = getFileExtension(file.name || "");

  // Reject SVG and explicit non-image MIME types/extensions up front (never decode SVG on canvas).
  if (BLOCKED_IMAGE_MIMES.has(rawMime) || ext === ".svg" || ext === ".svgz") {
    throw new Error(
      `Unsupported image format "${file.type || file.name}". Allowed: PNG, JPEG, WebP, GIF.`
    );
  }
  if (rawMime && !rawMime.startsWith("image/")) {
    throw new Error(
      `Unsupported image format "${file.type || file.name}". Allowed: PNG, JPEG, WebP, GIF.`
    );
  }
  if (!rawMime && ext && BLOCKED_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported image format "${file.name || "file"}". Allowed: PNG, JPEG, WebP, GIF.`
    );
  }

  const headerBytes = await readFileHeaderBytes(file, 64);
  if (looksLikeMarkupPayload(headerBytes)) {
    throw new Error(
      `Unsupported image format "${file.type || file.name}". Allowed: PNG, JPEG, WebP, GIF.`
    );
  }

  const sniffedMime = sniffAllowedImageMime(headerBytes);
  let resolvedMime: AllowedImageMime | null = null;
  if (isAllowedImageMime(rawMime)) {
    resolvedMime = rawMime;
  } else if (rawMime === "image/jpg" || rawMime === "image/pjpeg") {
    resolvedMime = sniffedMime === "image/jpeg" || headerBytes.length === 0 ? "image/jpeg" : sniffedMime;
  } else if (sniffedMime) {
    resolvedMime = sniffedMime;
  }

  const { blob, mimeType, transcoded } = await maybeCompressOrTranscodeImage(
    file,
    resolvedMime,
    rawMime
  );
  if (!isAllowedImageMime(mimeType)) {
    throw new Error(
      `Unsupported image format "${file.type || file.name}". Allowed: PNG, JPEG, WebP, GIF.`
    );
  }
  if (blob.size > MAX_SINGLE_IMAGE_BYTES) {
    throw new Error(`Image "${file.name || "image"}" exceeds the 2 MB limit.`);
  }
  const buf = await blob.arrayBuffer();
  const dataBase64 = arrayBufferToBase64(buf);
  const previewUrl =
    typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? URL.createObjectURL(blob)
      : "";
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const resolvedName = transcoded
    ? normalizeTranscodedFileName(file.name || "", mimeType)
    : file.name || `image.${mimeType.split("/")[1] || "png"}`;

  return {
    id,
    name: resolvedName,
    mimeType,
    dataBase64,
    sizeBytes: blob.size,
    previewUrl,
  };
}
