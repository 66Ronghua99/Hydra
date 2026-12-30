export const RawFileFrameMagic = "HYB1" as const;
export const MaxRawFileHeaderBytes = 16 * 1024;
export const MaxRawFilePayloadBytes = 10 * 1024 * 1024;
export const MaxRawFileChunks = 1024;

export interface FileReadRawRequest {
  project_path: string;
  path: string;
  if_none_match?: string;
  chunked?: boolean;
}

export interface FileReadRawNotModified {
  path: string;
  mime_type: string;
  size: number;
  etag: string;
  not_modified: boolean;
}

export interface RawFileFrameHeader {
  id: string;
  path: string;
  mime_type: string;
  size: number;
  etag: string;
  chunk_index?: number;
  total_chunks?: number;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export const ALLOWED_RAW_BINARY_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
  "application/pdf",
]);

export interface DecodedRawFileFrame {
  header: RawFileFrameHeader;
  body: Uint8Array;
}

export function isAllowedRawBinaryMime(mimeType: string): boolean {
  return ALLOWED_RAW_BINARY_MIMES.has(mimeType);
}

function validateRawFileFrameBounds(hdr: RawFileFrameHeader, bodyLen: number): void {
  if (bodyLen > MaxRawFilePayloadBytes) {
    throw new Error(`Raw file payload exceeds ${MaxRawFilePayloadBytes} byte limit`);
  }
  const totalChunks = hdr.total_chunks ?? 0;
  const chunkIndex = hdr.chunk_index ?? 0;
  if (!Number.isInteger(totalChunks) || totalChunks < 0) {
    throw new Error(`Raw file total_chunks ${String(hdr.total_chunks)} must be non-negative`);
  }
  if (!Number.isInteger(chunkIndex)) {
    throw new Error(`Raw file chunk_index ${String(hdr.chunk_index)} must be an integer`);
  }
  if (!Number.isInteger(hdr.size)) {
    throw new Error(`Raw file size ${String(hdr.size)} must be an integer`);
  }
  if (totalChunks === 0) {
    if (chunkIndex !== 0) {
      throw new Error(`Raw file single frame must have chunk_index 0, got ${chunkIndex}`);
    }
    if (hdr.size < 0 || bodyLen !== hdr.size) {
      throw new Error(`Raw file body length ${bodyLen} does not match header size ${hdr.size}`);
    }
    return;
  }
  if (totalChunks > MaxRawFileChunks) {
    throw new Error(`Raw file total_chunks ${totalChunks} exceeds max ${MaxRawFileChunks}`);
  }
  if (chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new Error(`Raw file chunk_index ${chunkIndex} out of range [0, ${totalChunks})`);
  }
  if (hdr.size <= 0 || hdr.size > MaxRawFilePayloadBytes) {
    throw new Error(`Raw file total size ${hdr.size} out of bounds (0, ${MaxRawFilePayloadBytes}]`);
  }
  if (bodyLen <= 0 || bodyLen > hdr.size) {
    throw new Error(`Raw file chunk length ${bodyLen} out of bounds (0, ${hdr.size}]`);
  }
  if (totalChunks === 1 && bodyLen !== hdr.size) {
    throw new Error(
      `Raw file single-chunk body length ${bodyLen} does not match declared size ${hdr.size}`
    );
  }
}

/**
 * Encodes an HYB1 binary tunnel frame:
 * `[4B "HYB1"] [4B headerLen uint32 BE] [headerLen bytes UTF-8 JSON] [raw bytes]`
 */
export function encodeRawFileFrame(header: RawFileFrameHeader, body: Uint8Array): Uint8Array {
  if (!header.id || !header.id.trim()) {
    throw new Error("Raw file frame id is required");
  }
  if (!isAllowedRawBinaryMime(header.mime_type)) {
    throw new Error(`Disallowed raw binary mime type "${header.mime_type}"`);
  }
  validateRawFileFrameBounds(header, body.byteLength);

  const hdrBytes = TEXT_ENCODER.encode(JSON.stringify(header));
  if (hdrBytes.byteLength === 0 || hdrBytes.byteLength > MaxRawFileHeaderBytes) {
    throw new Error(`Raw file frame header length ${hdrBytes.byteLength} out of range`);
  }

  const out = new Uint8Array(8 + hdrBytes.byteLength + body.byteLength);
  for (let i = 0; i < 4; i++) {
    out[i] = RawFileFrameMagic.charCodeAt(i);
  }
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, hdrBytes.byteLength, false);
  out.set(hdrBytes, 8);
  out.set(body, 8 + hdrBytes.byteLength);
  return out;
}

/**
 * Validates and decodes an HYB1 binary tunnel frame, returning the parsed header
 * alongside a zero-copy `Uint8Array` view into `raw`.
 */
export function decodeRawFileFrame(raw: Uint8Array): DecodedRawFileFrame {
  if (raw.byteLength < 8) {
    throw new Error("Raw file frame too short");
  }
  if (
    raw[0] !== 0x48 || // 'H'
    raw[1] !== 0x59 || // 'Y'
    raw[2] !== 0x42 || // 'B'
    raw[3] !== 0x31 // '1'
  ) {
    throw new Error("Invalid raw file frame magic");
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const headerLen = view.getUint32(4, false);
  if (headerLen === 0 || headerLen > MaxRawFileHeaderBytes) {
    throw new Error(`Raw file frame header length ${headerLen} out of bounds`);
  }
  const headerEnd = 8 + headerLen;
  if (headerEnd > raw.byteLength) {
    throw new Error("Raw file frame truncated header");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(raw.subarray(8, headerEnd)));
  } catch (err) {
    throw new Error(
      `Decode raw file frame header: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Raw file frame header must be a JSON object");
  }
  const hdr = parsed as RawFileFrameHeader;
  if (typeof hdr.id !== "string" || !hdr.id.trim()) {
    throw new Error("Raw file frame missing request id");
  }
  if (typeof hdr.mime_type !== "string" || !isAllowedRawBinaryMime(hdr.mime_type)) {
    throw new Error(`Disallowed raw binary mime type "${String(hdr.mime_type)}"`);
  }

  const body = raw.subarray(headerEnd);
  validateRawFileFrameBounds(hdr, body.byteLength);
  return { header: hdr, body };
}
