import type { DirectPeerConnectionState } from "@hydra/protocol/p2p";

export type MobileTabKey = "inbox" | "sessions" | "workrooms" | "machines";

export type PeerChannelKind = "lan" | "tailscale" | "direct";

export interface PairedPeerRecord {
  machine_id: string;
  name: string;
  machine_pubkey: string;
  addresses: string[];
  os: string;
  arch?: string;
  version?: string;
  mode?: "control" | "readonly";
  paired_at: number;
}

export interface DiscoveredMdnsPeer {
  serviceName: string;
  machineId: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  port: number;
  address: string;
  discoveredAt: number;
}

export interface PeerRuntimeSnapshot {
  machineId: string;
  connectionState: DirectPeerConnectionState;
  activeAddress: string | null;
  channelKind: PeerChannelKind | null;
  version: string;
  mode: "control" | "readonly" | "";
  lastError: string | null;
}

export function classifyPeerChannel(address: string | null | undefined): PeerChannelKind | null {
  if (!address) return null;
  const trimmed = address.trim().toLowerCase();
  if (!trimmed) return null;
  const host = trimmed.startsWith("[")
    ? trimmed.slice(1, Math.max(1, trimmed.indexOf("]")))
    : trimmed.slice(0, trimmed.lastIndexOf(":") > 0 ? trimmed.lastIndexOf(":") : trimmed.length);

  if (
    host.endsWith(".ts.net") ||
    host.startsWith("fd7a:115c:a1e0:") ||
    isCgnatTailscaleIpv4(host)
  ) {
    return "tailscale";
  }
  if (
    host.startsWith("192.168.") ||
    host.startsWith("10.") ||
    host.endsWith(".local") ||
    isPrivate172Ipv4(host)
  ) {
    return "lan";
  }
  return "direct";
}

function isCgnatTailscaleIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && Number.isInteger(b) && b >= 64 && b <= 127;
}

function isPrivate172Ipv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 172 && Number.isInteger(b) && b >= 16 && b <= 31;
}
