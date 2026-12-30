import {
  DirectPeerClient,
  type DirectPeerConnectionState,
  type PeerWebSocketFactory,
} from "@hydra/protocol/p2p";
import type { MobileControllerIdentity } from "../security/controllerIdentity";
import {
  classifyPeerChannel,
  type PairedPeerRecord,
  type PeerRuntimeSnapshot,
} from "../types/peer";

interface ManagedPeerEntry {
  peer: PairedPeerRecord;
  client: DirectPeerClient;
  unsubState: () => void;
  snapshot: PeerRuntimeSnapshot;
}

export type SnapshotsListener = (snapshots: Record<string, PeerRuntimeSnapshot>) => void;

/**
 * Coordinates one `DirectPeerClient` per paired host, maintaining live connection
 * snapshots (`Online / Connecting / Reconnecting / Offline`, active LAN/Tailscale
 * address, version & mode) for the Machines tab and future M3 tabs.
 */
export class PeerConnectionManager {
  private readonly entries = new Map<string, ManagedPeerEntry>();
  private readonly listeners = new Set<SnapshotsListener>();

  constructor(
    private readonly identity: MobileControllerIdentity,
    private readonly webSocketFactory: PeerWebSocketFactory
  ) {}

  subscribe(listener: SnapshotsListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshots());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshots(): Record<string, PeerRuntimeSnapshot> {
    const out: Record<string, PeerRuntimeSnapshot> = {};
    for (const [id, entry] of this.entries) {
      out[id] = entry.snapshot;
    }
    return out;
  }

  getClient(machineId: string): DirectPeerClient | null {
    return this.entries.get(machineId)?.client ?? null;
  }

  syncPeers(peers: PairedPeerRecord[]): void {
    const wantedIds = new Set(peers.map((p) => p.machine_id));

    for (const [id] of this.entries) {
      if (!wantedIds.has(id)) {
        this.disconnectPeer(id);
      }
    }

    for (const peer of peers) {
      const existing = this.entries.get(peer.machine_id);
      if (existing) {
        const pubKeyChanged = existing.peer.machine_pubkey !== peer.machine_pubkey;
        if (pubKeyChanged) {
          this.disconnectPeer(peer.machine_id);
        } else {
          existing.peer = peer;
          existing.client.updateAddresses(peer.addresses);
          continue;
        }
      }
      this.attachPeer(peer);
    }

    this.emitSnapshots();
  }

  reconnectPeer(machineId: string): void {
    const entry = this.entries.get(machineId);
    if (!entry) return;
    entry.client.disconnect();
    entry.client.connect();
  }

  disconnectPeer(machineId: string): void {
    const entry = this.entries.get(machineId);
    if (!entry) return;
    entry.unsubState();
    entry.client.disconnect();
    this.entries.delete(machineId);
    this.emitSnapshots();
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      entry.unsubState();
      entry.client.disconnect();
    }
    this.entries.clear();
    this.listeners.clear();
  }

  private attachPeer(peer: PairedPeerRecord): void {
    const client = new DirectPeerClient({
      machineId: peer.machine_id,
      machinePubKey: peer.machine_pubkey,
      addresses: peer.addresses,
      controllerId: this.identity.controllerId,
      signer: this.identity.signer,
      webSocketFactory: this.webSocketFactory,
    });

    const initialSnapshot: PeerRuntimeSnapshot = {
      machineId: peer.machine_id,
      connectionState: client.getState(),
      activeAddress: client.getActiveAddress(),
      channelKind: classifyPeerChannel(client.getActiveAddress()),
      version: peer.version ?? "",
      mode: peer.mode ?? "",
      lastError: null,
    };

    const entry: ManagedPeerEntry = {
      peer,
      client,
      unsubState: () => {},
      snapshot: initialSnapshot,
    };

    entry.unsubState = client.onStateChange((state: DirectPeerConnectionState) => {
      const activeAddr = client.getActiveAddress();
      const info = client.getPeerInfo();
      entry.snapshot = {
        machineId: peer.machine_id,
        connectionState: state,
        activeAddress: activeAddr,
        channelKind: classifyPeerChannel(activeAddr),
        version: info?.version || peer.version || "",
        mode: (info?.mode as "control" | "readonly" | undefined) || peer.mode || "",
        lastError: state === "connected" ? null : entry.snapshot.lastError,
      };
      this.emitSnapshots();
    });

    this.entries.set(peer.machine_id, entry);
    client.connect();
  }

  private emitSnapshots(): void {
    const snap = this.getSnapshots();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}
