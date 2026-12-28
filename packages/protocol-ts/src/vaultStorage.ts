export const VAULT_IDB_NAME = "hydra_vault_v1";
const IDB_STORE = "keys";
const IDB_KEY_ID = "owner_signing_key";

export function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function asUint8Array(value: unknown): Uint8Array | null {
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

export function isCryptoKey(value: unknown): value is CryptoKey {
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

export function isNativeEd25519CryptoKey(value: unknown): value is CryptoKey {
  return (
    isCryptoKey(value) &&
    !value.extractable &&
    value.type === "private" &&
    value.algorithm.name === "Ed25519" &&
    value.usages.includes("sign")
  );
}

function openVaultDB(dbName = VAULT_IDB_NAME): Promise<IDBDatabase> {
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

export async function saveKeyToIDB(
  value: unknown,
  dbName = VAULT_IDB_NAME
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

export async function loadKeyFromIDB(dbName = VAULT_IDB_NAME): Promise<unknown> {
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

export async function clearKeyFromIDB(dbName = VAULT_IDB_NAME): Promise<void> {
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
