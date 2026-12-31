import {
  validatePeerHostPort,
  type DiscoveredPeerRPCEntry,
  type DiscoverPeersRPCResponse,
} from "@hydra/protocol/p2p";
import type { PairedPeerRecord } from "../types/peer";

const MAX_DISCOVERED_PEERS_PER_HOST = 64;
const MAX_ADDRESSES_PER_PEER = 8;
const MAX_METADATA_TEXT_LEN = 128;

export interface PeerAssistedDiscoveredHost {
  machineId: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  machinePubKey: string;
  addresses: string[];
  preferredAddress: string;
  sources: string[];
  pairable: boolean;
  viaHostNames: string[];
}

export interface PeerTailscaleDiscoveryResult {
  peers: PeerAssistedDiscoveredHost[];
  tailscaleAvailable: boolean;
  lanAvailable: boolean;
  queriedHostCount: number;
  errors: string[];
}

function sanitizeMetadataText(raw: string | undefined): string {
  if (!raw) return "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  if (cleaned.length > MAX_METADATA_TEXT_LEN) {
    return cleaned.slice(0, MAX_METADATA_TEXT_LEN);
  }
  return cleaned;
}

function addressPriority(addr: string): number {
  const trimmed = addr.trim();
  if (trimmed.startsWith("[")) {
    return 3;
  }
  const host = trimmed.split(":")[0] ?? "";
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 100 && b >= 64 && b <= 127) return 0; // Tailscale IPv4 CGNAT
    if (
      (a === 192 && b === 168) ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31)
    ) {
      return 2; // LAN IPv4
    }
    return 4;
  }
  if (host.endsWith(".ts.net")) return 1; // Tailscale MagicDNS
  return 4;
}

function normalizeValidAddresses(
  addresses: readonly string[],
  limit: number = MAX_ADDRESSES_PER_PEER
): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const raw of addresses) {
    if (typeof raw !== "string") continue;
    try {
      const normalized = validatePeerHostPort(raw);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        valid.push(normalized);
      }
    } catch {
      // Fail-closed: discard malformed, wildcard, scheme/path, CRLF, or invalid-port addresses.
    }
  }
  valid.sort((a, b) => {
    const pa = addressPriority(a);
    const pb = addressPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
  return valid.slice(0, limit);
}

export function selectPreferredDiscoveryAddress(addresses: string[]): string {
  const clean = normalizeValidAddresses(addresses);
  return clean[0] ?? "";
}

export async function discoverTailscalePeersViaOnlineHosts(options: {
  onlinePeers: PairedPeerRecord[];
  pairedMachineIds: ReadonlySet<string>;
  discoverFromHost: (
    machineId: string,
    refresh: boolean
  ) => Promise<DiscoverPeersRPCResponse>;
  refresh?: boolean;
}): Promise<PeerTailscaleDiscoveryResult> {
  const { onlinePeers, pairedMachineIds, discoverFromHost, refresh = true } = options;

  if (onlinePeers.length === 0) {
    return {
      peers: [],
      tailscaleAvailable: false,
      lanAvailable: false,
      queriedHostCount: 0,
      errors: [],
    };
  }

  const settled = await Promise.allSettled(
    onlinePeers.map(async (host) => ({
      host,
      resp: await discoverFromHost(host.machine_id, refresh),
    }))
  );

  let tailscaleAvailable = false;
  let lanAvailable = false;
  const errors: string[] = [];

  // Composite key (machine_id + machine_pubkey) prevents cross-source identity poisoning.
  const merged = new Map<
    string,
    {
      entry: DiscoveredPeerRPCEntry;
      addresses: Set<string>;
      sources: Set<string>;
      viaHostNames: Set<string>;
      pairable: boolean;
    }
  >();

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i]!;
    if (outcome.status === "rejected") {
      const hostName = onlinePeers[i]?.name || onlinePeers[i]?.machine_id || "host";
      const reason =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason);
      errors.push(`${hostName}: ${reason}`);
      continue;
    }

    const { host, resp } = outcome.value;
    if (resp.tailscale_available) tailscaleAvailable = true;
    if (resp.lan_available) lanAvailable = true;

    const hostPeers = (resp.peers ?? []).slice(0, MAX_DISCOVERED_PEERS_PER_HOST);
    for (const peer of hostPeers) {
      const machineId = sanitizeMetadataText(peer.machine_id);
      if (!machineId || pairedMachineIds.has(machineId)) {
        continue;
      }
      const validAddresses = normalizeValidAddresses(
        Array.isArray(peer.addresses) ? peer.addresses : []
      );
      if (validAddresses.length === 0) {
        continue;
      }
      const pubkey = sanitizeMetadataText(peer.machine_pubkey);
      const key = `${machineId}\u0000${pubkey}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, {
          entry: peer,
          addresses: new Set(validAddresses),
          sources: new Set(
            (peer.sources ?? []).map((s) => sanitizeMetadataText(s)).filter(Boolean)
          ),
          viaHostNames: new Set([sanitizeMetadataText(host.name) || host.machine_id]),
          pairable: Boolean(peer.pairable),
        });
      } else {
        for (const a of validAddresses) existing.addresses.add(a);
        for (const s of peer.sources ?? []) {
          const cleanSource = sanitizeMetadataText(s);
          if (cleanSource) existing.sources.add(cleanSource);
        }
        existing.viaHostNames.add(sanitizeMetadataText(host.name) || host.machine_id);
        if (peer.pairable) existing.pairable = true;
        if (!sanitizeMetadataText(existing.entry.name) && sanitizeMetadataText(peer.name)) {
          existing.entry = peer;
        }
      }
    }
  }

  const peers: PeerAssistedDiscoveredHost[] = [];
  for (const item of merged.values()) {
    const sortedAddrs = normalizeValidAddresses(
      Array.from(item.addresses),
      MAX_ADDRESSES_PER_PEER
    );
    const preferredAddress = sortedAddrs[0] ?? "";
    if (!preferredAddress) continue;
    const sources = Array.from(item.sources).sort((a, b) => {
      if (a === "tailscale" && b !== "tailscale") return -1;
      if (b === "tailscale" && a !== "tailscale") return 1;
      return a.localeCompare(b);
    });
    const cleanMachineId = sanitizeMetadataText(item.entry.machine_id);
    const cleanName = sanitizeMetadataText(item.entry.name) || cleanMachineId;
    peers.push({
      machineId: cleanMachineId,
      name: cleanName,
      os: sanitizeMetadataText(item.entry.os),
      arch: sanitizeMetadataText(item.entry.arch),
      version: sanitizeMetadataText(item.entry.version),
      machinePubKey: sanitizeMetadataText(item.entry.machine_pubkey),
      addresses: sortedAddrs,
      preferredAddress,
      sources,
      pairable: item.pairable,
      viaHostNames: Array.from(item.viaHostNames).sort(),
    });
  }

  peers.sort((a, b) => {
    const aTs = a.sources.includes("tailscale") ? 0 : 1;
    const bTs = b.sources.includes("tailscale") ? 0 : 1;
    if (aTs !== bTs) return aTs - bTs;
    return a.name.localeCompare(b.name);
  });

  return {
    peers,
    tailscaleAvailable,
    lanAvailable,
    queriedHostCount: onlinePeers.length,
    errors,
  };
}
