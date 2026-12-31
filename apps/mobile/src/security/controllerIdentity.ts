const SEED_STORAGE_KEY = "hydra.mobile.controller.seed.v1";
const CONTROLLER_NAME_STORAGE_KEY = "hydra.mobile.controller.name.v1";
const DEFAULT_CONTROLLER_NAME = "Hydra Android";
const ED25519_SEED_BYTES = 32;

export interface SecureKVStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
}

export type RandomBytesFn = (length: number) => Uint8Array;

export interface ControllerSeedBundle {
  seedHex: string;
  controllerName: string;
}

export interface LoadControllerSeedOptions {
  secureStore?: SecureKVStore;
  randomBytes?: RandomBytesFn;
  defaultControllerName?: string;
}

let cachedDefaultSecureStore: SecureKVStore | null = null;

async function getDefaultExpoSecureStore(): Promise<SecureKVStore> {
  if (cachedDefaultSecureStore) {
    return cachedDefaultSecureStore;
  }
  const mod = await import("expo-secure-store");
  cachedDefaultSecureStore = {
    getItemAsync: (key) => mod.getItemAsync(key),
    setItemAsync: (key, value) =>
      mod.setItemAsync(key, value, {
        keychainAccessible: mod.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      }),
  };
  return cachedDefaultSecureStore;
}

function defaultRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } })
    .crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("Secure random generator (crypto.getRandomValues) is unavailable");
  }
  cryptoObj.getRandomValues(out);
  return out;
}

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triple >> 18) & 63];
    out += B64_ALPHABET[(triple >> 12) & 63];
    out += has1 ? B64_ALPHABET[(triple >> 6) & 63] : "=";
    out += has2 ? B64_ALPHABET[triple & 63] : "=";
  }
  return out;
}

export function base64ToBytes(raw: string): Uint8Array {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error("Invalid base64 seed encoding");
  }
  const pad = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const outLen = (cleaned.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const v0 = B64_ALPHABET.indexOf(cleaned[i]!);
    const v1 = B64_ALPHABET.indexOf(cleaned[i + 1]!);
    const c2 = cleaned[i + 2]!;
    const c3 = cleaned[i + 3]!;
    const v2 = c2 === "=" ? 0 : B64_ALPHABET.indexOf(c2);
    const v3 = c3 === "=" ? 0 : B64_ALPHABET.indexOf(c3);
    if (v0 < 0 || v1 < 0 || (c2 !== "=" && v2 < 0) || (c3 !== "=" && v3 < 0)) {
      throw new Error("Invalid base64 seed character");
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Loads or generates the persistent 32-byte Ed25519 controller seed strictly
 * inside Android Keystore-backed SecureStore (`expo-secure-store`) and returns
 * its in-memory hex representation for `HydraMobileEngine.startEngine`.
 *
 * Preserves backward compatibility with existing base64 seeds stored under
 * `hydra.mobile.controller.seed.v1` so upgrades keep paired machine trust.
 */
export async function loadOrCreateControllerSeed(
  opts: LoadControllerSeedOptions = {}
): Promise<ControllerSeedBundle> {
  const store = opts.secureStore ?? (await getDefaultExpoSecureStore());
  const rng = opts.randomBytes ?? defaultRandomBytes;

  let seedBytes: Uint8Array;
  const existing = (await store.getItemAsync(SEED_STORAGE_KEY))?.trim() ?? "";
  if (existing) {
    const decoded = base64ToBytes(existing);
    if (decoded.length !== ED25519_SEED_BYTES) {
      throw new Error(`Stored controller seed has invalid length (${decoded.length})`);
    }
    seedBytes = decoded;
  } else {
    const fresh = rng(ED25519_SEED_BYTES);
    if (fresh.length !== ED25519_SEED_BYTES) {
      throw new Error(`CSPRNG returned ${fresh.length} bytes (expected ${ED25519_SEED_BYTES})`);
    }
    await store.setItemAsync(SEED_STORAGE_KEY, bytesToBase64(fresh));
    seedBytes = fresh;
  }

  let controllerName = (await store.getItemAsync(CONTROLLER_NAME_STORAGE_KEY))?.trim() ?? "";
  if (!controllerName) {
    controllerName =
      (opts.defaultControllerName ?? DEFAULT_CONTROLLER_NAME).trim() ||
      DEFAULT_CONTROLLER_NAME;
    await store.setItemAsync(CONTROLLER_NAME_STORAGE_KEY, controllerName);
  }

  const seedHex = bytesToHex(seedBytes);
  seedBytes.fill(0);
  return { seedHex, controllerName };
}
