import type {
  PromptAttachment,
  PromptImageAttachment,
  PromptProjectFileAttachment,
} from "@hydra/protocol";
import {
  getFileExtension,
  inspectImageFileSecurity,
  isAllowedImageMime,
  isSelectableImageFile,
  normalizeMimeType,
  sniffAllowedImageMime,
  type AllowedImageMime,
} from "./imageSecuritySniff.js";

export {
  isAllowedImageMime,
  isSelectableImageFile,
  sniffAllowedImageMime,
  type AllowedImageMime,
};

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

/**
 * Hard safety ceilings before image decode / canvas allocation to protect mobile
 * browsers against OOM and decompression bombs.
 */
export const MAX_RAW_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_DECODED_IMAGE_DIMENSION = 16_384;
export const MAX_DECODED_IMAGE_PIXELS = 64_000_000;

const IMAGE_COMPRESS_THRESHOLD_BYTES = Math.floor(1.5 * 1024 * 1024);
const IMAGE_MAX_EDGE_PX = 2048;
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
  const lowerMime = normalizeMimeType(rawMime);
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
  verifiedMagicMime: AllowedImageMime | null,
  rawMime: string
): Promise<{ blob: Blob; mimeType: AllowedImageMime; transcoded: boolean }> {
  const needsTranscode = verifiedMagicMime === null;

  // Preserve animated/small GIFs as-is ONLY when verified by genuine GIF87a/GIF89a magic bytes.
  if (!needsTranscode && verifiedMagicMime === "image/gif") {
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
    return { blob: file, mimeType: verifiedMagicMime, transcoded: false };
  }

  let img: HTMLImageElement;
  try {
    img = await loadImageElement(file);
  } catch {
    throw new Error(
      `Could not decode image "${file.name || file.type || "file"}". Please choose a PNG, JPEG, WebP, or GIF image.`
    );
  }

  const width = img.naturalWidth;
  const height = img.naturalHeight;
  const maxDim = Math.max(width, height);
  if (width <= 0 || height <= 0 || !Number.isFinite(maxDim)) {
    throw new Error(
      `Could not decode image "${file.name || file.type || "file"}". Please choose a PNG, JPEG, WebP, or GIF image.`
    );
  }
  if (maxDim > MAX_DECODED_IMAGE_DIMENSION || width * height > MAX_DECODED_IMAGE_PIXELS) {
    throw new Error(
      `Image "${file.name || "image"}" dimensions (${width}×${height}) exceed the maximum supported size.`
    );
  }

  const needsResize = maxDim > IMAGE_MAX_EDGE_PX;
  const needsCompress = file.size > IMAGE_COMPRESS_THRESHOLD_BYTES;

  if (!needsTranscode && !needsResize && !needsCompress && file.size <= MAX_SINGLE_IMAGE_BYTES) {
    return { blob: file, mimeType: verifiedMagicMime, transcoded: false };
  }

  const scale = needsResize ? IMAGE_MAX_EDGE_PX / maxDim : 1;
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    if (!needsTranscode && file.size <= MAX_SINGLE_IMAGE_BYTES) {
      return { blob: file, mimeType: verifiedMagicMime, transcoded: false };
    }
    throw new Error("Canvas 2D context unavailable for image compression.");
  }
  ctx.drawImage(img, 0, 0, targetW, targetH);

  // Prefer JPEG for photo-oriented formats (JPEG/HEIC/HEIF) and WebP first for alpha-capable
  // sources, falling back across both to stay strictly within protocol-allowed MIME types.
  const targetMimes: AllowedImageMime[] = preferJpegTranscode(
    verifiedMagicMime ?? rawMime,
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
 * (verified by magic bytes or canvas re-encoding, never trusting spoofed `file.type`) and
 * respects raw/decoded/output limits, while tolerating mobile gallery formats (HEIC, HEIF,
 * AVIF, BMP, `image/jpg`, or empty `file.type`) whenever the browser can decode them.
 */
export async function processImageFile(file: File): Promise<ComposerImageDraft> {
  if (file.size === 0) {
    throw new Error(`Image "${file.name || "image"}" is empty.`);
  }
  if (file.size > MAX_RAW_IMAGE_INPUT_BYTES) {
    throw new Error(`Image "${file.name || "image"}" exceeds the 25 MB maximum upload size.`);
  }

  const { rawMime, verifiedMagicMime } = await inspectImageFileSecurity(file);

  const { blob, mimeType, transcoded } = await maybeCompressOrTranscodeImage(
    file,
    verifiedMagicMime,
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
