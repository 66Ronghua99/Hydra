import { argon2id } from "hash-wasm";
import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { canonicalWriteBytes } from "./canonical.js";
import type { SignedWriteEnvelope } from "./types.js";

// PKCS#8 ASN.1 DER prefix for raw 32-byte Ed25519 seed (RFC 8410)
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const IDB_NAME = "hydra_vault_v1";
const IDB_STORE = "keys";
const IDB_KEY_ID = "owner_signing_key";

const WRAPPED_ED25519_FORMAT = "aes-gcm-wrapped-ed25519-v1" as const;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const WRAPPED_ED25519_AAD = new TextEncoder().encode(
  "hydra-vault:aes-gcm-wrapped-ed25519-v1"
);

// Argon2id parameters matching Go internal/crypto/ed25519.go
const ARGON2_PARALLELISM = 4;
const ARGON2_ITERATIONS = 3;
const ARGON2_MEMORY_KIB = 64 * 1024;
const ED25519_SEED_BYTES = 32;
const ED25519_PUBKEY_BYTES = 32;
const MIN_SALT_BYTES = 16;
const ABORTED_UNLOCK_ERROR = "Vault unlock aborted: signing key was locked";

export class VaultWebCryptoUnavailableError extends Error {
  readonly code = "WEBCRYPTO_UNAVAILABLE";

  constructor() {
    super(
      "Web Crypto API is unavailable in this insecure context. Open Hydra over HTTPS (or localhost) to unlock the signing key."
    );
    this.name = "VaultWebCryptoUnavailableError";
  }
}

interface WrappedEd25519KeyRecord {
  format: typeof WRAPPED_ED25519_FORMAT;
  wrappingKey: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

type ActiveSigningKey =
  | { kind: "native"; key: CryptoKey }
  | { kind: "wrapped"; record: WrappedEd25519KeyRecord };

function getSubtleCrypto(): SubtleCrypto | null {
  return globalThis.crypto?.subtle ?? null;
}

function requireSubtleCrypto(): SubtleCrypto {
  const subtle = getSubtleCrypto();
  if (!subtle) {
    throw new VaultWebCryptoUnavailableError();
  }
  return subtle;
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function randomHex(nBytes: number): string {
  const buf = new Uint8Array(nBytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function asUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (
    ArrayBuffer.isView(value) &&
    value.constructor?.name === "Uint8Array" &&
    (value as Uint8Array).BYTES_PER_ELEMENT === 1
  ) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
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

function isEd25519UnsupportedError(err: unknown): boolean {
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

function isCryptoKey(value: unknown): value is CryptoKey {
  if (!value || typeof value !== "object") {
    return false;
  }
  if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) {
    return true;
  }
  const candidate = value as Partial<CryptoKey>;
  return (
    typeof candidate.type === "string" &&
    typeof candidate.extractable === "boolean" &&
    typeof candidate.algorithm === "object" &&
    candidate.algorithm !== null &&
    typeof candidate.algorithm.name === "string" &&
    Array.isArray(candidate.usages)
  );
}

function isNativeEd25519CryptoKey(value: unknown): value is CryptoKey {
  return (
    isCryptoKey(value) &&
    !value.extractable &&
    value.type === "private" &&
    value.algorithm.name === "Ed25519" &&
    value.usages.includes("sign")
  );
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

function cloneWrappedRecord(record: WrappedEd25519KeyRecord): WrappedEd25519KeyRecord {
  return {
    format: WRAPPED_ED25519_FORMAT,
    wrappingKey: record.wrappingKey,
    iv: toArrayBufferView(record.iv),
    ciphertext: toArrayBufferView(record.ciphertext),
  };
}

function zeroWrappedRecord(record: WrappedEd25519KeyRecord): void {
  record.iv.fill(0);
  record.ciphertext.fill(0);
}

function parseWrappedEd25519Record(value: unknown): WrappedEd25519KeyRecord | null {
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

function parseExpectedOwnerPubKey(expectedOwnerPubKeyB64: string): Uint8Array<ArrayBuffer> {
  const pubBytes = base64ToBytes(expectedOwnerPubKeyB64);
  if (pubBytes.length !== ED25519_PUBKEY_BYTES) {
    throw new Error("Invalid expected owner public key");
  }
  return pubBytes;
}

function openVaultDB(dbName = IDB_NAME): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open vault IndexedDB"));
  });
}

async function saveKeyToIDB(
  value: CryptoKey | WrappedEd25519KeyRecord,
  dbName = IDB_NAME
): Promise<void> {
  const db = await openVaultDB(dbName);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, IDB_KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to save vault key"));
      tx.onabort = () => reject(tx.error ?? new Error("Vault key transaction aborted"));
    });
  } finally {
    db.close();
  }
}

async function loadKeyFromIDB(dbName = IDB_NAME): Promise<unknown> {
  if (typeof indexedDB === "undefined") return null;
  const db = await openVaultDB(dbName);
  try {
    if (!db.objectStoreNames.contains(IDB_STORE)) {
      return null;
    }
    return await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY_ID);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error ?? new Error("Failed to load vault key"));
    });
  } finally {
    db.close();
  }
}

async function clearKeyFromIDB(dbName = IDB_NAME): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openVaultDB(dbName);
  try {
    if (!db.objectStoreNames.contains(IDB_STORE)) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(IDB_KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to clear vault key"));
      tx.onabort = () => reject(tx.error ?? new Error("Vault key clear transaction aborted"));
    });
  } finally {
    db.close();
  }
}

async function verifyNativeKeyMatchesPublicKey(
  subtle: SubtleCrypto,
  privateKey: CryptoKey,
  pubBytes: Uint8Array<ArrayBuffer>
): Promise<boolean> {
  const pubKey = await subtle.importKey(
    "raw",
    pubBytes,
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  const challenge = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(challenge);
  const sig = await subtle.sign({ name: "Ed25519" }, privateKey, challenge);
  return subtle.verify({ name: "Ed25519" }, pubKey, sig, challenge);
}

async function wrapEd25519Seed(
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

async function signWithWrappedKey(
  subtle: SubtleCrypto,
  record: WrappedEd25519KeyRecord,
  msg: Uint8Array
): Promise<Uint8Array<ArrayBuffer>> {
  const seed = await unwrapEd25519Seed(subtle, record);
  try {
    return await signAsync(msg, seed);
  } finally {
    seed.fill(0);
  }
}

export class VaultKeyManager {
  private signingKey: ActiveSigningKey | null = null;
  private stateEpoch = 0;
  private idbQueue: Promise<void> = Promise.resolve();

  private replaceSigningKey(next: ActiveSigningKey | null): void {
    if (this.signingKey?.kind === "wrapped") {
      zeroWrappedRecord(this.signingKey.record);
    }
    this.signingKey = next;
  }

  private enqueueIDB<T>(op: () => Promise<T>): Promise<T> {
    const run = this.idbQueue.then(op, op);
    this.idbQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  isUnlocked(): boolean {
    return this.signingKey !== null;
  }

  async tryLoadPersisted(expectedOwnerPubKeyB64?: string): Promise<boolean> {
    const epoch = this.stateEpoch;
    const subtle = getSubtleCrypto();
    if (!subtle) {
      return false;
    }
    const expectedPubBytes = expectedOwnerPubKeyB64
      ? parseExpectedOwnerPubKey(expectedOwnerPubKeyB64)
      : null;

    let stored: unknown;
    try {
      stored = await this.enqueueIDB(() => loadKeyFromIDB(IDB_NAME));
    } catch {
      return false;
    }
    if (!stored || this.stateEpoch !== epoch) {
      return false;
    }

    if (isNativeEd25519CryptoKey(stored)) {
      try {
        if (expectedPubBytes) {
          const valid = await verifyNativeKeyMatchesPublicKey(
            subtle,
            stored,
            expectedPubBytes
          );
          if (!valid) {
            return false;
          }
        } else {
          // Verify native Ed25519 signing is supported in the current browser runtime
          await subtle.sign(
            { name: "Ed25519" },
            stored,
            new Uint8Array(new ArrayBuffer(1))
          );
        }
      } catch {
        return false;
      }
      if (this.stateEpoch !== epoch) {
        return false;
      }
      this.replaceSigningKey({ kind: "native", key: stored });
      return true;
    }

    const wrapped = parseWrappedEd25519Record(stored);
    if (wrapped) {
      let seed: Uint8Array<ArrayBuffer> | null = null;
      try {
        seed = await unwrapEd25519Seed(subtle, wrapped);
        if (this.stateEpoch !== epoch) {
          zeroWrappedRecord(wrapped);
          return false;
        }
        if (expectedPubBytes) {
          const derivedPub = await getPublicKeyAsync(seed);
          if (!constantTimeEqual(derivedPub, expectedPubBytes)) {
            zeroWrappedRecord(wrapped);
            return false;
          }
        }
      } catch {
        zeroWrappedRecord(wrapped);
        return false;
      } finally {
        seed?.fill(0);
      }
      if (this.stateEpoch !== epoch) {
        zeroWrappedRecord(wrapped);
        return false;
      }
      this.replaceSigningKey({ kind: "wrapped", record: wrapped });
      return true;
    }

    return false;
  }

  async unlockWithPassphrase(
    passphrase: string,
    vaultSaltB64: string,
    persistIndexedDB: boolean,
    expectedOwnerPubKeyB64?: string
  ): Promise<void> {
    const epoch = ++this.stateEpoch;
    const subtle = requireSubtleCrypto();

    if (!passphrase) {
      throw new Error(
        expectedOwnerPubKeyB64 ? "Invalid vault passphrase" : "Vault passphrase is required"
      );
    }

    const salt = base64ToBytes(vaultSaltB64);
    if (salt.length < MIN_SALT_BYTES) {
      throw new Error("Vault salt must be at least 16 bytes");
    }

    const expectedPubBytes = expectedOwnerPubKeyB64
      ? parseExpectedOwnerPubKey(expectedOwnerPubKeyB64)
      : null;

    const seed = await argon2id({
      password: passphrase,
      salt,
      parallelism: ARGON2_PARALLELISM,
      iterations: ARGON2_ITERATIONS,
      memorySize: ARGON2_MEMORY_KIB,
      hashLength: ED25519_SEED_BYTES,
      outputType: "binary",
    });

    const pkcs8 = new Uint8Array(new ArrayBuffer(ED25519_PKCS8_PREFIX.length + seed.length));
    try {
      if (this.stateEpoch !== epoch) {
        throw new Error(ABORTED_UNLOCK_ERROR);
      }

      pkcs8.set(ED25519_PKCS8_PREFIX, 0);
      pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);

      let nativeKey: CryptoKey | null = null;
      try {
        // Native Web Crypto Ed25519 path (strictly preferred, extractable: false)
        nativeKey = await subtle.importKey(
          "pkcs8",
          pkcs8,
          { name: "Ed25519" },
          false,
          ["sign"]
        );
        pkcs8.fill(0);

        if (this.stateEpoch !== epoch) {
          throw new Error(ABORTED_UNLOCK_ERROR);
        }

        if (expectedPubBytes) {
          const valid = await verifyNativeKeyMatchesPublicKey(
            subtle,
            nativeKey,
            expectedPubBytes
          );
          if (!valid) {
            throw new Error("Invalid vault passphrase");
          }
        }
      } catch (err) {
        pkcs8.fill(0);
        if (!isEd25519UnsupportedError(err)) {
          throw err;
        }
        nativeKey = null;
      }

      if (nativeKey) {
        seed.fill(0);
        if (this.stateEpoch !== epoch) {
          throw new Error(ABORTED_UNLOCK_ERROR);
        }
        await this.enqueueIDB(async () => {
          if (this.stateEpoch !== epoch) {
            throw new Error(ABORTED_UNLOCK_ERROR);
          }
          if (persistIndexedDB) {
            if (typeof indexedDB !== "undefined") {
              await saveKeyToIDB(nativeKey, IDB_NAME);
            }
          } else {
            await clearKeyFromIDB(IDB_NAME);
          }
        });
        if (this.stateEpoch !== epoch) {
          throw new Error(ABORTED_UNLOCK_ERROR);
        }
        this.replaceSigningKey({ kind: "native", key: nativeKey });
        return;
      }

      // Fallback path when SubtleCrypto does not support Ed25519:
      // verify/sign with audited @noble/ed25519 and protect the 32-byte seed at rest
      // under a non-extractable AES-256-GCM CryptoKey.
      if (this.stateEpoch !== epoch) {
        throw new Error(ABORTED_UNLOCK_ERROR);
      }
      if (expectedPubBytes) {
        const derivedPub = await getPublicKeyAsync(seed);
        if (this.stateEpoch !== epoch) {
          throw new Error(ABORTED_UNLOCK_ERROR);
        }
        if (!constantTimeEqual(derivedPub, expectedPubBytes)) {
          throw new Error("Invalid vault passphrase");
        }
      }

      const wrapped = await wrapEd25519Seed(subtle, seed);
      seed.fill(0);
      try {
        if (this.stateEpoch !== epoch) {
          throw new Error(ABORTED_UNLOCK_ERROR);
        }
        await this.enqueueIDB(async () => {
          if (this.stateEpoch !== epoch) {
            throw new Error(ABORTED_UNLOCK_ERROR);
          }
          if (persistIndexedDB) {
            if (typeof indexedDB !== "undefined") {
              await saveKeyToIDB(cloneWrappedRecord(wrapped), IDB_NAME);
            }
          } else {
            await clearKeyFromIDB(IDB_NAME);
          }
        });
        if (this.stateEpoch !== epoch) {
          throw new Error(ABORTED_UNLOCK_ERROR);
        }
      } catch (err) {
        zeroWrappedRecord(wrapped);
        throw err;
      }
      this.replaceSigningKey({ kind: "wrapped", record: wrapped });
    } finally {
      seed.fill(0);
      pkcs8.fill(0);
    }
  }

  async lock(clearPersisted = false): Promise<void> {
    this.stateEpoch += 1;
    this.replaceSigningKey(null);
    if (clearPersisted) {
      await this.enqueueIDB(async () => {
        await clearKeyFromIDB(IDB_NAME);
      });
    }
  }

  async signWriteEnvelope<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>> {
    const epoch = this.stateEpoch;
    const activeKey = this.signingKey;
    if (!activeKey) {
      throw new Error("Vault signing key is locked");
    }
    const subtle = requireSubtleCrypto();
    const unsigned = {
      req_id: crypto.randomUUID(),
      machine_id: machineId,
      action,
      issued_at: Math.floor(Date.now() / 1000),
      nonce: randomHex(16),
      payload,
    };
    const msg = canonicalWriteBytes(unsigned);
    let sigBytes: Uint8Array;
    if (activeKey.kind === "native") {
      const sigBuf = await subtle.sign(
        { name: "Ed25519" },
        activeKey.key,
        toArrayBufferView(msg)
      );
      sigBytes = new Uint8Array(sigBuf);
    } else {
      // Snapshot iv/ciphertext synchronously so a concurrent lock() zeroing the
      // stored record cannot corrupt the in-flight AES-GCM decrypt buffers.
      const snapshot = cloneWrappedRecord(activeKey.record);
      try {
        sigBytes = await signWithWrappedKey(subtle, snapshot, msg);
      } finally {
        zeroWrappedRecord(snapshot);
      }
    }
    if (this.stateEpoch !== epoch || this.signingKey === null) {
      sigBytes.fill(0);
      throw new Error("Vault signing key is locked");
    }
    return {
      ...unsigned,
      owner_sig: bytesToBase64(sigBytes),
    };
  }
}
