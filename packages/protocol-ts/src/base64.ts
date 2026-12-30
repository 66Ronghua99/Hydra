/**
 * Pure-JS RFC 4648 standard Base64 encoder and strict decoder.
 * Works identically across React Native (Hermes), Node.js, and browsers
 * with zero dependency on `atob`, `btoa`, or Node `Buffer`.
 */

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const B64_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) {
    table[B64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const parts: string[] = [];
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(
      B64_ALPHABET[(n >>> 18) & 63] +
        B64_ALPHABET[(n >>> 12) & 63] +
        B64_ALPHABET[(n >>> 6) & 63] +
        B64_ALPHABET[n & 63]
    );
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    parts.push(B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] + "==");
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    parts.push(
      B64_ALPHABET[(n >>> 18) & 63] +
        B64_ALPHABET[(n >>> 12) & 63] +
        B64_ALPHABET[(n >>> 6) & 63] +
        "="
    );
  }
  return parts.join("");
}

/**
 * Strictly decodes standard padded Base64 (matching Go `base64.StdEncoding.Strict()`).
 * Rejects whitespace, URL-safe variants, missing/extra padding, and non-zero trailing bits.
 */
export function decodeBase64Strict(input: string): Uint8Array {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  if (input.length % 4 !== 0) {
    throw new Error("Invalid base64 length");
  }
  let pad = 0;
  if (input.endsWith("==")) {
    pad = 2;
  } else if (input.endsWith("=")) {
    pad = 1;
  }
  const outLen = (input.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);

  let outIdx = 0;
  const groupCount = input.length / 4;
  for (let g = 0; g < groupCount; g++) {
    const base = g * 4;
    const isLast = g === groupCount - 1;

    const c0 = charToSextet(input, base);
    const c1 = charToSextet(input, base + 1);
    const ch2 = input.charCodeAt(base + 2);
    const ch3 = input.charCodeAt(base + 3);

    if (isLast && pad === 2) {
      if (ch2 !== 61 || ch3 !== 61) {
        throw new Error("Invalid base64 padding");
      }
      if ((c1 & 0x0f) !== 0) {
        throw new Error("Non-canonical base64 trailing bits");
      }
      out[outIdx++] = (c0 << 2) | (c1 >>> 4);
    } else if (isLast && pad === 1) {
      const c2 = charToSextet(input, base + 2);
      if (ch3 !== 61) {
        throw new Error("Invalid base64 padding");
      }
      if ((c2 & 0x03) !== 0) {
        throw new Error("Non-canonical base64 trailing bits");
      }
      out[outIdx++] = (c0 << 2) | (c1 >>> 4);
      out[outIdx++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    } else {
      const c2 = charToSextet(input, base + 2);
      const c3 = charToSextet(input, base + 3);
      out[outIdx++] = (c0 << 2) | (c1 >>> 4);
      out[outIdx++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
      out[outIdx++] = ((c2 & 0x03) << 6) | c3;
    }
  }
  return out;
}

function charToSextet(str: string, idx: number): number {
  const code = str.charCodeAt(idx);
  if (code >= 128) {
    throw new Error("Invalid non-ASCII base64 character");
  }
  const val = B64_DECODE_TABLE[code];
  if (val < 0) {
    throw new Error("Invalid base64 character");
  }
  return val;
}
