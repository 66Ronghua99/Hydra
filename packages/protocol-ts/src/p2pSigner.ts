/**
 * React Native / Hermes-safe pure-JS Ed25519 controller signer.
 *
 * Explicitly wires `@noble/hashes/sha2.js` SHA-512 into `@noble/ed25519` v3 so
 * key derivation and signing never touch `crypto.subtle`, `window`, `indexedDB`,
 * or `hash-wasm`.
 */
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import { decodeBase64Strict, encodeBase64 } from "./base64.js";
import { canonicalWriteBytes } from "./canonical.js";
import { buildPeerAuthChallengeMessage } from "./peerAuth.js";
import type { SignedWriteEnvelope, WriteSigner } from "./types.js";

// Wire pure-JS SHA-512 for both synchronous and async @noble/ed25519 APIs (Hermes-safe).
ed.hashes.sha512 = (msg: Uint8Array) => new Uint8Array(sha512(msg));
ed.hashes.sha512Async = (msg: Uint8Array) => Promise.resolve(new Uint8Array(sha512(msg)));

const ED25519_SEED_BYTES = 32;
const ED25519_PUBKEY_BYTES = 32;

export type RandomBytesProvider = (length: number) => Uint8Array;

export interface Ed25519ControllerSignerOptions {
  /**
   * Optional CSPRNG provider (e.g., React Native `SecureRandom` bridge or
   * `react-native-get-random-values`). Falls back to `globalThis.crypto.getRandomValues`.
   */
  randomBytes?: RandomBytesProvider;
  /** Optional clock provider returning Unix epoch seconds (for deterministic testing). */
  nowSeconds?: () => number;
}

export function defaultRandomBytes(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error(`Invalid randomBytes length: ${length}`);
  }
  const out = new Uint8Array(length);
  if (length === 0) return out;
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error(
      "CSPRNG unavailable: provide an explicit randomBytes provider or polyfill crypto.getRandomValues"
    );
  }
  cryptoObj.getRandomValues(out);
  return out;
}

export function generateUUIDv4(randomBytes: RandomBytesProvider = defaultRandomBytes): string {
  const b = randomBytes(16);
  if (b.length !== 16) {
    throw new Error("CSPRNG returned unexpected byte count for UUID");
  }
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = bytesToHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export class Ed25519ControllerSigner implements WriteSigner {
  private seed: Uint8Array | null;
  private readonly publicKey: Uint8Array;
  private readonly publicKeyB64: string;
  private readonly randomBytes: RandomBytesProvider;
  private readonly nowSeconds: () => number;

  private constructor(seed: Uint8Array, opts?: Ed25519ControllerSignerOptions) {
    if (seed.length !== ED25519_SEED_BYTES) {
      throw new Error(`Ed25519 seed must be exactly ${ED25519_SEED_BYTES} bytes`);
    }
    const copy = new Uint8Array(ED25519_SEED_BYTES);
    copy.set(seed);
    this.seed = copy;
    this.publicKey = new Uint8Array(ed.getPublicKey(copy));
    this.publicKeyB64 = encodeBase64(this.publicKey);
    this.randomBytes = opts?.randomBytes ?? defaultRandomBytes;
    this.nowSeconds = opts?.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  static generate(opts?: Ed25519ControllerSignerOptions): Ed25519ControllerSigner {
    const rng = opts?.randomBytes ?? defaultRandomBytes;
    const seed = rng(ED25519_SEED_BYTES);
    try {
      return new Ed25519ControllerSigner(seed, opts);
    } finally {
      seed.fill(0);
    }
  }

  static fromSeed(
    seed: Uint8Array,
    opts?: Ed25519ControllerSignerOptions
  ): Ed25519ControllerSigner {
    return new Ed25519ControllerSigner(seed, opts);
  }

  static fromSeedBase64(
    seedB64: string,
    opts?: Ed25519ControllerSignerOptions
  ): Ed25519ControllerSigner {
    const seed = decodeBase64Strict(seedB64.trim());
    try {
      return new Ed25519ControllerSigner(seed, opts);
    } finally {
      seed.fill(0);
    }
  }

  isUnlocked(): boolean {
    return this.seed !== null;
  }

  getPublicKeyBytes(): Uint8Array {
    return new Uint8Array(this.publicKey);
  }

  getPublicKeyBase64(): string {
    return this.publicKeyB64;
  }

  exportSeedBase64(): string {
    if (!this.seed) {
      throw new Error("Controller signing key is locked");
    }
    return encodeBase64(this.seed);
  }

  signBytes(message: Uint8Array): Uint8Array {
    if (!this.seed) {
      throw new Error("Controller signing key is locked");
    }
    return new Uint8Array(ed.sign(message, this.seed));
  }

  signBytesBase64(message: Uint8Array): string {
    return encodeBase64(this.signBytes(message));
  }

  signPeerAuthChallenge(
    machineId: string,
    controllerId: string,
    nonce: string,
    timestamp: number
  ): string {
    const msg = buildPeerAuthChallengeMessage(machineId, controllerId, nonce, timestamp);
    return this.signBytesBase64(msg);
  }

  async signWriteEnvelope<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>> {
    if (!this.seed) {
      throw new Error("Controller signing key is locked");
    }
    const nonceBytes = this.randomBytes(16);
    if (nonceBytes.length !== 16) {
      throw new Error("CSPRNG returned unexpected byte count for nonce");
    }
    const unsigned = {
      req_id: generateUUIDv4(this.randomBytes),
      machine_id: machineId,
      action,
      issued_at: this.nowSeconds(),
      nonce: bytesToHex(nonceBytes),
      payload,
    };
    const msg = canonicalWriteBytes(unsigned);
    const sigB64 = this.signBytesBase64(msg);
    return {
      ...unsigned,
      owner_sig: sigB64,
    };
  }

  async lock(): Promise<void> {
    if (this.seed) {
      this.seed.fill(0);
      this.seed = null;
    }
  }
}

export function verifyEd25519SignatureBase64(
  publicKeyB64: string,
  message: Uint8Array,
  signatureB64: string
): boolean {
  try {
    const pub = decodeBase64Strict(publicKeyB64);
    const sig = decodeBase64Strict(signatureB64);
    if (pub.length !== ED25519_PUBKEY_BYTES || sig.length !== 64) {
      return false;
    }
    return ed.verify(sig, message, pub);
  } catch {
    return false;
  }
}
