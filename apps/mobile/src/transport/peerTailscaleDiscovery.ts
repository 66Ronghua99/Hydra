import type {
  DiscoveredPeerRPCEntry,
  DiscoverPeersRPCResponse,
} from "@hydra/protocol/p2p";
import type { PairedPeerRecord } from "../types/peer";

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

export function selectPreferredDiscoveryAddress(addresses: string[]): string {
  const clean = Array.from(
    new Set(addresses.map((a) => a.trim()).filter(Boolean))
  );
  if (clean.length === 0) return "";
  clean.sort((a, b) => {
    const pa = addressPriority(a);
    const pb = addressPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
  return clean[0] ?? "";
}

function sortAddressesForMobile(addresses: string[]): string[] {
  const clean = Array.from(
    new Set(addresses.map((a) => a.trim()).filter(Boolean))
  );
  clean.sort((a, b) => {
    const pa = addressPriority(a);
    const pb = addressPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
  return clean;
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

    for (const peer of resp.peers ?? []) {
      const machineId = (peer.machine_id ?? "").trim();
      if (!machineId || pairedMachineIds.has(machineId)) {
        continue;
      }
      const addresses = (peer.addresses ?? []).map((a) => a.trim()).filter(Boolean);
      if (addresses.length === 0) {
        continue;
      }
      const pubkey = (peer.machine_pubkey ?? "").trim();
      const key = `${machineId}\u0000${pubkey}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, {
          entry: peer,
          addresses: new Set(addresses),
          sources: new Set((peer.sources ?? []).filter(Boolean)),
          viaHostNames: new Set([host.name || host.machine_id]),
          pairable: Boolean(peer.pairable),
        });
      } else {
        for (const a of addresses) existing.addresses.add(a);
        for (const s of peer.sources ?? []) {
          if (s) existing.sources.add(s);
        }
        existing.viaHostNames.add(host.name || host.machine_id);
        if (peer.pairable) existing.pairable = true;
        if (!existing.entry.name && peer.name) existing.entry = peer;
      }
    }
  }

  const peers: PeerAssistedDiscoveredHost[] = [];
  for (const item of merged.values()) {
    const sortedAddrs = sortAddressesForMobile(Array.from(item.addresses));
    const preferredAddress = selectPreferredDiscoveryAddress(sortedAddrs);
    if (!preferredAddress) continue;
    const sources = Array.from(item.sources).sort((a, b) => {
      if (a === "tailscale" && b !== "tailscale") return -1;
      if (b === "tailscale" && a !== "tailscale") return 1;
      return a.localeCompare(b);
    });
    peers.push({
      machineId: item.entry.machine_id,
      name: item.entry.name || item.entry.machine_id,
      os: item.entry.os || "",
      arch: item.entry.arch || "",
      version: item.entry.version || "",
      machinePubKey: item.entry.machine_pubkey || "",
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
