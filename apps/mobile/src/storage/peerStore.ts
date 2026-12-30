import { validatePeerHostPort } from "@hydra/protocol/p2p";
import type { PairedPeerRecord } from "../types/peer";

const PEERS_STORAGE_KEY = "hydra.mobile.paired_peers.v1";

export interface PlainKVStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

let cachedAsyncStore: PlainKVStore | null = null;

async function getDefaultAsyncStorage(): Promise<PlainKVStore> {
  if (cachedAsyncStore) return cachedAsyncStore;
  const mod = await import("@react-native-async-storage/async-storage");
  const api = mod.default;
  cachedAsyncStore = {
    getItem: (key) => api.getItem(key),
    setItem: (key, value) => api.setItem(key, value),
  };
  return cachedAsyncStore;
}

function normalizePeerAddresses(addresses: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of addresses) {
    try {
      const norm = validatePeerHostPort(raw);
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    } catch {
      // Skip invalid entries cleanly.
    }
  }
  return out;
}

function sanitizeLoadedPeer(item: unknown): PairedPeerRecord | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const machineId = typeof rec.machine_id === "string" ? rec.machine_id.trim() : "";
  const machinePubKey = typeof rec.machine_pubkey === "string" ? rec.machine_pubkey.trim() : "";
  const rawAddrs = Array.isArray(rec.addresses)
    ? rec.addresses.filter((a): a is string => typeof a === "string")
    : [];
  const addresses = normalizePeerAddresses(rawAddrs);
  if (!machineId || !machinePubKey || addresses.length === 0) {
    return null;
  }
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : machineId;
  const os = typeof rec.os === "string" ? rec.os.trim() : "";
  const arch = typeof rec.arch === "string" && rec.arch.trim() ? rec.arch.trim() : undefined;
  const version = typeof rec.version === "string" && rec.version.trim() ? rec.version.trim() : undefined;
  const mode = rec.mode === "control" || rec.mode === "readonly" ? rec.mode : undefined;
  const pairedAt =
    typeof rec.paired_at === "number" && Number.isFinite(rec.paired_at)
      ? rec.paired_at
      : Math.floor(Date.now() / 1000);

  return {
    machine_id: machineId,
    name,
    machine_pubkey: machinePubKey,
    addresses,
    os,
    arch,
    version,
    mode,
    paired_at: pairedAt,
  };
}

export class PairedPeerStore {
  private readonly kvPromise: Promise<PlainKVStore>;

  constructor(kv?: PlainKVStore) {
    this.kvPromise = kv ? Promise.resolve(kv) : getDefaultAsyncStorage();
  }

  async list(): Promise<PairedPeerRecord[]> {
    const kv = await this.kvPromise;
    const raw = await kv.getItem(PEERS_STORAGE_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out: PairedPeerRecord[] = [];
      const seen = new Set<string>();
      for (const item of parsed) {
        const clean = sanitizeLoadedPeer(item);
        if (clean && !seen.has(clean.machine_id)) {
          seen.add(clean.machine_id);
          out.push(clean);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async upsert(peer: PairedPeerRecord): Promise<PairedPeerRecord[]> {
    const clean = sanitizeLoadedPeer(peer);
    if (!clean) {
      throw new Error("Invalid paired peer record");
    }
    const existing = await this.list();
    const idx = existing.findIndex((p) => p.machine_id === clean.machine_id);
    if (idx >= 0) {
      const mergedAddresses = normalizePeerAddresses([
        ...clean.addresses,
        ...existing[idx].addresses,
      ]);
      existing[idx] = {
        ...existing[idx],
        ...clean,
        addresses: mergedAddresses,
      };
    } else {
      existing.unshift(clean);
    }
    await this.save(existing);
    return existing;
  }

  async remove(machineId: string): Promise<PairedPeerRecord[]> {
    const trimmed = machineId.trim();
    const next = (await this.list()).filter((p) => p.machine_id !== trimmed);
    await this.save(next);
    return next;
  }

  private async save(peers: PairedPeerRecord[]): Promise<void> {
    const kv = await this.kvPromise;
    await kv.setItem(PEERS_STORAGE_KEY, JSON.stringify(peers));
  }
}
