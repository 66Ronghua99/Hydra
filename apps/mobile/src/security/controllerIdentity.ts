import {
  Ed25519ControllerSigner,
  defaultRandomBytes,
  type RandomBytesProvider,
} from "@hydra/protocol/p2p";

const SEED_STORAGE_KEY = "hydra.mobile.controller.seed.v1";
const CONTROLLER_ID_STORAGE_KEY = "hydra.mobile.controller.id.v1";
const CONTROLLER_NAME_STORAGE_KEY = "hydra.mobile.controller.name.v1";
const DEFAULT_CONTROLLER_NAME = "Hydra Android";

export interface SecureKVStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export interface MobileControllerIdentity {
  controllerId: string;
  controllerName: string;
  publicKeyBase64: string;
  signer: Ed25519ControllerSigner;
}

export interface LoadControllerIdentityOptions {
  secureStore?: SecureKVStore;
  randomBytes?: RandomBytesProvider;
  defaultControllerName?: string;
}

let cachedDefaultSecureStore: SecureKVStore | null = null;
let cachedActivePublicKeyBase64: string | null = null;

/**
 * Returns the active device's non-secret Ed25519 public key (base64) once
 * initialized, for read-only fingerprint display in Settings & Diagnostics.
 * Private seed material is NEVER cached or exposed here.
 */
export function getActiveControllerPublicKeyBase64(): string | null {
  return cachedActivePublicKeyBase64;
}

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
    deleteItemAsync: (key) => mod.deleteItemAsync(key),
  };
  return cachedDefaultSecureStore;
}

function randomControllerId(rng: RandomBytesProvider): string {
  const bytes = rng(8);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `ctrl-mobile-${hex}`;
}

/**
 * Loads or generates the device's persistent 32-byte Ed25519 signing seed strictly
 * inside Android Keystore-backed SecureStore. Private seed bytes are NEVER stored
 * in AsyncStorage or written to logs.
 */
export async function loadOrCreateControllerIdentity(
  opts: LoadControllerIdentityOptions = {}
): Promise<MobileControllerIdentity> {
  const store = opts.secureStore ?? (await getDefaultExpoSecureStore());
  const rng = opts.randomBytes ?? defaultRandomBytes;

  let seedB64 = await store.getItemAsync(SEED_STORAGE_KEY);
  let signer: Ed25519ControllerSigner;
  if (seedB64 && seedB64.trim()) {
    signer = Ed25519ControllerSigner.fromSeedBase64(seedB64.trim(), {
      randomBytes: rng,
    });
  } else {
    signer = Ed25519ControllerSigner.generate({ randomBytes: rng });
    seedB64 = signer.exportSeedBase64();
    await store.setItemAsync(SEED_STORAGE_KEY, seedB64);
  }

  let controllerId = (await store.getItemAsync(CONTROLLER_ID_STORAGE_KEY))?.trim() ?? "";
  if (!controllerId) {
    controllerId = randomControllerId(rng);
    await store.setItemAsync(CONTROLLER_ID_STORAGE_KEY, controllerId);
  }

  let controllerName = (await store.getItemAsync(CONTROLLER_NAME_STORAGE_KEY))?.trim() ?? "";
  if (!controllerName) {
    controllerName = (opts.defaultControllerName ?? DEFAULT_CONTROLLER_NAME).trim() || DEFAULT_CONTROLLER_NAME;
    await store.setItemAsync(CONTROLLER_NAME_STORAGE_KEY, controllerName);
  }

  const publicKeyBase64 = signer.getPublicKeyBase64();
  cachedActivePublicKeyBase64 = publicKeyBase64;

  return {
    controllerId,
    controllerName,
    publicKeyBase64,
    signer,
  };
}
