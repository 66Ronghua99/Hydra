/**
 * Legacy browser compatibility layer for runtimes whose SubtleCrypto does not
 * implement native Web Crypto Ed25519 (e.g. Chromium < 137, older Edge / Android
 * WebView).
 *
 * Security boundary (AGENTS.md Invariant #6):
 * - Uses audited RFC 8032 `@noble/ed25519` over Web Crypto `SHA-512`.
 * - Never persists plaintext seeds; wraps the 32-byte seed under a non-extractable
 *   (`extractable: false`) AES-256-GCM `CryptoKey` with random 12-byte IV and
 *   domain-separated AAD before storing in RAM or IndexedDB.
 * - Unwraps the 32-byte seed strictly inside local function scope and wipes it
 *   with `fill(0)` in `finally`.
 *
 * Removal path: once all supported browsers ship native Web Crypto Ed25519,
 * delete this file, remove `@noble/ed25519` from `package.json`, and drop the
 * fallback branches in `signer.ts`.
 */
import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { asUint8Array, isCryptoKey, toArrayBufferView } from "./vaultStorage.js";

const WRAPPED_ED25519_FORMAT = "aes-gcm-wrapped-ed25519-v1" as const;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const ED25519_SEED_BYTES = 32;
const WRAPPED_ED25519_AAD = new TextEncoder().encode(
  "hydra-vault:aes-gcm-wrapped-ed25519-v1"
);

export interface WrappedEd25519KeyRecord {
  format: typeof WRAPPED_ED25519_FORMAT;
  wrappingKey: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function isValidAesGcmWrappingKey(value: unknown): value is CryptoKey {
  if (
    !isCryptoKey(value) ||
    value.extractable ||
    value.type !== "secret" ||
    value.algorithm.name !== "AES-GCM" ||
    !value.usages.includes("decrypt")
  ) {
    return false;
  }
  return (value.algorithm as Partial<AesKeyAlgorithm>).length === 256;
}

export function isEd25519UnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = "name" in err && typeof err.name === "string" ? err.name : "";
  if (name === "NotSupportedError") {
    return true;
  }
  const message = "message" in err && typeof err.message === "string" ? err.message : "";
  return /unrecognized name/i.test(message);
}

export function cloneWrappedRecord(record: WrappedEd25519KeyRecord): WrappedEd25519KeyRecord {
  return {
    format: WRAPPED_ED25519_FORMAT,
    wrappingKey: record.wrappingKey,
    iv: toArrayBufferView(record.iv),
    ciphertext: toArrayBufferView(record.ciphertext),
  };
}

export function zeroWrappedRecord(record: WrappedEd25519KeyRecord): void {
  record.iv.fill(0);
  record.ciphertext.fill(0);
}

export function parseWrappedEd25519Record(value: unknown): WrappedEd25519KeyRecord | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const rec = value as Partial<Record<keyof WrappedEd25519KeyRecord, unknown>>;
  if (rec.format !== WRAPPED_ED25519_FORMAT) {
    return null;
  }
  if (!isValidAesGcmWrappingKey(rec.wrappingKey)) {
    return null;
  }
  const iv = asUint8Array(rec.iv);
  const ciphertext = asUint8Array(rec.ciphertext);
  if (
    !iv ||
    iv.byteLength !== AES_GCM_IV_BYTES ||
    !ciphertext ||
    ciphertext.byteLength !== ED25519_SEED_BYTES + AES_GCM_TAG_BYTES
  ) {
    return null;
  }
  return {
    format: WRAPPED_ED25519_FORMAT,
    wrappingKey: rec.wrappingKey,
    iv: toArrayBufferView(iv),
    ciphertext: toArrayBufferView(ciphertext),
  };
}

export async function verifySeedMatchesPublicKeyCompat(
  seed: Uint8Array,
  expectedPubBytes: Uint8Array
): Promise<boolean> {
  const derivedPub = await getPublicKeyAsync(seed);
  return constantTimeEqual(derivedPub, expectedPubBytes);
}

export async function wrapEd25519SeedCompat(
  subtle: SubtleCrypto,
  seed: Uint8Array
): Promise<WrappedEd25519KeyRecord> {
  const wrappingKey = await subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
  const iv = new Uint8Array(new ArrayBuffer(AES_GCM_IV_BYTES));
  crypto.getRandomValues(iv);
  const seedView = toArrayBufferView(seed);
  let cipherBuf: ArrayBuffer;
  try {
    cipherBuf = await subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: WRAPPED_ED25519_AAD,
      },
      wrappingKey,
      seedView
    );
  } finally {
    seedView.fill(0);
  }
  return {
    format: WRAPPED_ED25519_FORMAT,
    wrappingKey,
    iv,
    ciphertext: new Uint8Array(cipherBuf),
  };
}

async function unwrapEd25519Seed(
  subtle: SubtleCrypto,
  record: WrappedEd25519KeyRecord
): Promise<Uint8Array<ArrayBuffer>> {
  const plainBuf = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv: record.iv,
      additionalData: WRAPPED_ED25519_AAD,
    },
    record.wrappingKey,
    record.ciphertext
  );
  const seed = new Uint8Array(plainBuf);
  if (seed.length !== ED25519_SEED_BYTES) {
    seed.fill(0);
    throw new Error("Invalid wrapped Ed25519 key length");
  }
  return seed;
}

export async function verifyWrappedRecordCompat(
  subtle: SubtleCrypto,
  record: WrappedEd25519KeyRecord,
  expectedPubBytes: Uint8Array | null,
  isAborted: () => boolean
): Promise<boolean> {
  let seed: Uint8Array<ArrayBuffer> | null = null;
  try {
    seed = await unwrapEd25519Seed(subtle, record);
    if (isAborted()) {
      return false;
    }
    if (expectedPubBytes) {
      return await verifySeedMatchesPublicKeyCompat(seed, expectedPubBytes);
    }
    return true;
  } catch {
    return false;
  } finally {
    seed?.fill(0);
  }
}

export async function signWithWrappedKeyCompat(
  subtle: SubtleCrypto,
  record: WrappedEd25519KeyRecord,
  msg: Uint8Array
): Promise<Uint8Array<ArrayBuffer>> {
  // Snapshot iv/ciphertext synchronously so a concurrent lock() zeroing the
  // stored record cannot corrupt the in-flight AES-GCM decrypt buffers.
  const snapshot = cloneWrappedRecord(record);
  let seed: Uint8Array<ArrayBuffer> | null = null;
  try {
    seed = await unwrapEd25519Seed(subtle, snapshot);
    return await signAsync(msg, seed);
  } finally {
    seed?.fill(0);
    zeroWrappedRecord(snapshot);
  }
}
