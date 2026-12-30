import { argon2id } from "hash-wasm";
import { canonicalWriteBytes } from "./canonical.js";
import {
  cloneWrappedRecord,
  isEd25519UnsupportedError,
  parseWrappedEd25519Record,
  signWithWrappedKeyCompat,
  verifySeedMatchesPublicKeyCompat,
  verifyWrappedRecordCompat,
  wrapEd25519SeedCompat,
  zeroWrappedRecord,
  type WrappedEd25519KeyRecord,
} from "./ed25519Compat.js";
import type { SignedWriteEnvelope } from "./types.js";
import {
  VAULT_IDB_NAME,
  clearKeyFromIDB,
  isNativeEd25519CryptoKey,
  loadKeyFromIDB,
  saveKeyToIDB,
  toArrayBufferView,
} from "./vaultStorage.js";

// PKCS#8 ASN.1 DER prefix for raw 32-byte Ed25519 seed (RFC 8410)
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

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

function parseExpectedOwnerPubKey(expectedOwnerPubKeyB64: string): Uint8Array<ArrayBuffer> {
  const pubBytes = base64ToBytes(expectedOwnerPubKeyB64);
  if (pubBytes.length !== ED25519_PUBKEY_BYTES) {
    throw new Error("Invalid expected owner public key");
  }
  return pubBytes;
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

export interface WriteSigner {
  isUnlocked(): boolean;
  signWriteEnvelope<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>>;
  lock(clearPersisted?: boolean): Promise<void>;
}

export interface DesktopSignClient {
  desktopSignWrite<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>>;
}

export class DesktopWriteSigner implements WriteSigner {
  private readonly client: DesktopSignClient;

  constructor(client: DesktopSignClient) {
    this.client = client;
  }

  isUnlocked(): boolean {
    return true;
  }

  async signWriteEnvelope<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>> {
    return this.client.desktopSignWrite(machineId, action, payload);
  }

  async lock(): Promise<void> {
    // Desktop local mode signs via the loopback gateway; lock is a no-op.
  }
}

export class VaultKeyManager implements WriteSigner {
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

  private assertEpoch(epoch: number): void {
    if (this.stateEpoch !== epoch) {
      throw new Error(ABORTED_UNLOCK_ERROR);
    }
  }

  private async commitPersistedKey(
    epoch: number,
    persistIndexedDB: boolean,
    persistedValue: CryptoKey | WrappedEd25519KeyRecord
  ): Promise<void> {
    this.assertEpoch(epoch);
    await this.enqueueIDB(async () => {
      this.assertEpoch(epoch);
      if (persistIndexedDB) {
        if (typeof indexedDB !== "undefined") {
          await saveKeyToIDB(persistedValue, VAULT_IDB_NAME);
        }
      } else {
        await clearKeyFromIDB(VAULT_IDB_NAME);
      }
    });
    this.assertEpoch(epoch);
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
      stored = await this.enqueueIDB(() => loadKeyFromIDB(VAULT_IDB_NAME));
    } catch {
      return false;
    }
    if (!stored || this.stateEpoch !== epoch) {
      return false;
    }

    if (isNativeEd25519CryptoKey(stored)) {
      try {
        if (expectedPubBytes) {
          const valid = await verifyNativeKeyMatchesPublicKey(subtle, stored, expectedPubBytes);
          if (!valid) {
            return false;
          }
        } else {
          // Verify native Ed25519 signing is supported in the current browser runtime
          await subtle.sign({ name: "Ed25519" }, stored, new Uint8Array(new ArrayBuffer(1)));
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
      const ok = await verifyWrappedRecordCompat(
        subtle,
        wrapped,
        expectedPubBytes,
        () => this.stateEpoch !== epoch
      );
      if (!ok || this.stateEpoch !== epoch) {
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
      this.assertEpoch(epoch);
      pkcs8.set(ED25519_PKCS8_PREFIX, 0);
      pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);

      let nativeKey: CryptoKey | null = null;
      try {
        // Native Web Crypto Ed25519 path (strictly preferred, extractable: false)
        nativeKey = await subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
        pkcs8.fill(0);
        this.assertEpoch(epoch);

        if (expectedPubBytes) {
          const valid = await verifyNativeKeyMatchesPublicKey(subtle, nativeKey, expectedPubBytes);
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
        await this.commitPersistedKey(epoch, persistIndexedDB, nativeKey);
        this.replaceSigningKey({ kind: "native", key: nativeKey });
        return;
      }

      // Legacy-browser fallback isolated in ./ed25519Compat.ts
      this.assertEpoch(epoch);
      if (expectedPubBytes) {
        const valid = await verifySeedMatchesPublicKeyCompat(seed, expectedPubBytes);
        this.assertEpoch(epoch);
        if (!valid) {
          throw new Error("Invalid vault passphrase");
        }
      }

      const wrapped = await wrapEd25519SeedCompat(subtle, seed);
      seed.fill(0);
      try {
        await this.commitPersistedKey(epoch, persistIndexedDB, cloneWrappedRecord(wrapped));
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
        await clearKeyFromIDB(VAULT_IDB_NAME);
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
    const sigBytes =
      activeKey.kind === "native"
        ? new Uint8Array(
            await subtle.sign({ name: "Ed25519" }, activeKey.key, toArrayBufferView(msg))
          )
        : await signWithWrappedKeyCompat(subtle, activeKey.record, msg);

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
