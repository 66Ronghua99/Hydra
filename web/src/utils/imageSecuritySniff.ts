/**
 * Security boundary for raster image attachments:
 * - Strict MIME normalization and SVG/XML/non-image rejection.
 * - Authoritative leading-header magic-byte sniffing (PNG/JPEG/WebP/GIF).
 * - UTF-8 / UTF-16 BOM decoding and markup/polyglot payload rejection.
 */
const ALLOWED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

const HEADER_SNIFF_BYTES = 1024;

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

export function normalizeMimeType(mime: string): string {
  return (mime || "").split(";")[0]!.trim().toLowerCase();
}

function isBlockedImageMime(normMime: string): boolean {
  return (
    BLOCKED_IMAGE_MIMES.has(normMime) ||
    normMime.includes("svg") ||
    normMime.includes("xml")
  );
}

export function isAllowedImageMime(mime: string): mime is AllowedImageMime {
  const norm = normalizeMimeType(mime);
  return (ALLOWED_IMAGE_MIMES as readonly string[]).includes(norm);
}

export function getFileExtension(name: string): string {
  const clean = name.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) return "";
  return clean.slice(dot);
}

/**
 * Checks whether a dropped/pasted File is a plausible raster image candidate
 * (accepts `image/*` excluding SVG/XML, plus empty-MIME files with known raster extensions).
 */
export function isSelectableImageFile(file: Pick<File, "type" | "name">): boolean {
  const rawMime = normalizeMimeType(file.type || "");
  const ext = getFileExtension(file.name || "");
  if (isBlockedImageMime(rawMime) || ext === ".svg" || ext === ".svgz") {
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

function decodeHeaderPrefixForMarkupCheck(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let slice = bytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    slice = bytes.subarray(3);
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
    }
    return out;
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  }
  let out = "";
  for (let i = 0; i < slice.length; i += 1) {
    out += String.fromCharCode(slice[i]!);
  }
  return out;
}

function looksLikeMarkupPayload(bytes: Uint8Array): boolean {
  const decoded = decodeHeaderPrefixForMarkupCheck(bytes);
  const rest = decoded.replace(/^\uFEFF/, "").trimStart().toLowerCase();

  // Reject HTML/XML comments, SVG/XML/HTML/script declarations, or pure-whitespace
  // header padding (>= 64B of leading whitespace before markup).
  if (
    rest.startsWith("<!--") ||
    rest.startsWith("<svg") ||
    rest.startsWith("<?xml") ||
    rest.startsWith("<!doctype") ||
    rest.startsWith("<html") ||
    rest.startsWith("<script") ||
    rest.startsWith("<!entity")
  ) {
    return true;
  }
  return bytes.length >= 64 && rest.length === 0;
}

async function readFileHeaderBytes(
  file: File,
  maxBytes = HEADER_SNIFF_BYTES
): Promise<Uint8Array> {
  try {
    const slice = typeof file.slice === "function" ? file.slice(0, maxBytes) : file;
    const buf = await slice.arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return new Uint8Array(0);
  }
}

/**
 * Runs all fail-closed pre-decode security checks (MIME/extension blocklist,
 * markup/polyglot header inspection, and authoritative magic-byte sniffing)
 * before any browser image decode or canvas allocation occurs.
 */
export async function inspectImageFileSecurity(
  file: File
): Promise<{ rawMime: string; verifiedMagicMime: AllowedImageMime | null }> {
  const rawMime = normalizeMimeType(file.type || "");
  const ext = getFileExtension(file.name || "");

  // Reject SVG/XML and explicit non-image MIME types/extensions up front (never decode SVG on canvas).
  if (isBlockedImageMime(rawMime) || ext === ".svg" || ext === ".svgz") {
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

  const headerBytes = await readFileHeaderBytes(file, HEADER_SNIFF_BYTES);
  if (looksLikeMarkupPayload(headerBytes)) {
    throw new Error(
      `Unsupported image format "${file.type || file.name}". Allowed: PNG, JPEG, WebP, GIF.`
    );
  }

  // Magic bytes are authoritative (fail-closed): never trust a spoofed `file.type`
  // (e.g. `image/gif` or `image/jpeg` on non-matching bytes) to bypass decoding or transcoding.
  return {
    rawMime,
    verifiedMagicMime: sniffAllowedImageMime(headerBytes),
  };
}
