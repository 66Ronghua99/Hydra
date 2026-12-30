import {
  DirectPeerClient,
  DirectPeerRPCError,
  type DirectPeerConnectionState,
  type DirectPeerRPCOptions,
  type DirectPeerRawFileResult,
  type FileReadRawRequest,
  type PeerWebSocketFactory,
  type WireFrame,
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
  unsubEvent: () => void;
  snapshot: PeerRuntimeSnapshot;
}

export type MobileAppState = "active" | "background" | "inactive" | "unknown" | "extension";

export interface AppStateSubscriptionLike {
  remove(): void;
}

export interface AppStateSource {
  currentState?: MobileAppState;
  addEventListener(
    type: "change",
    listener: (nextState: MobileAppState) => void
  ): AppStateSubscriptionLike;
}

export interface PeerEventEnvelope {
  machineId: string;
  frame: WireFrame;
}

export type SnapshotsListener = (snapshots: Record<string, PeerRuntimeSnapshot>) => void;
export type PeerEventListener = (event: PeerEventEnvelope) => void;

/**
 * Coordinates one `DirectPeerClient` per paired host, maintaining live connection
 * snapshots, exposing signed/unsigned RPC & raw-file helpers, dispatching peer
 * events across the app, and managing React Native `AppState` foreground/background
 * battery-friendly lifecycle transitions.
 */
export class PeerConnectionManager {
  private readonly entries = new Map<string, ManagedPeerEntry>();
  private readonly listeners = new Set<SnapshotsListener>();
  private readonly eventListeners = new Set<PeerEventListener>();
  private appStateSub: AppStateSubscriptionLike | null = null;
  private appState: MobileAppState = "active";
  private pausedForBackground = false;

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

  subscribeEvents(listener: PeerEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  attachAppState(source: AppStateSource): () => void {
    this.appStateSub?.remove();
    if (source.currentState) {
      this.appState = source.currentState;
      this.pausedForBackground = source.currentState === "background";
    }
    const sub = source.addEventListener("change", (nextState) => {
      this.handleAppStateChange(nextState);
    });
    this.appStateSub = sub;
    return () => {
      if (this.appStateSub === sub) {
        this.appStateSub = null;
      }
      sub.remove();
    };
  }

  /**
   * Battery-friendly foreground/background lifecycle handler:
   * - Entering `background`: disconnects active sockets to stop reconnect timers
   *   and radio wakeups while preserving paired entries.
   * - Returning to `active`: immediately reconnects paused or non-connected peers.
   */
  handleAppStateChange(nextState: MobileAppState): void {
    const prevState = this.appState;
    this.appState = nextState;

    if (nextState === "background") {
      if (this.pausedForBackground) return;
      this.pausedForBackground = true;
      for (const entry of this.entries.values()) {
        entry.client.disconnect();
      }
      return;
    }

    if (nextState === "active") {
      const wasBackground = this.pausedForBackground || prevState === "background";
      this.pausedForBackground = false;
      for (const entry of this.entries.values()) {
        const st = entry.client.getState();
        if (wasBackground || st === "disconnected" || st === "reconnecting") {
          if (st !== "connected") {
            entry.client.disconnect();
            entry.client.connect();
          }
        }
      }
    }
  }

  getAppState(): MobileAppState {
    return this.appState;
  }

  isPausedForBackground(): boolean {
    return this.pausedForBackground;
  }

  getSnapshots(): Record<string, PeerRuntimeSnapshot> {
    const out: Record<string, PeerRuntimeSnapshot> = {};
    for (const [id, entry] of this.entries) {
      out[id] = entry.snapshot;
    }
    return out;
  }

  getOnlineMachineIds(): string[] {
    const out: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.snapshot.connectionState === "connected") {
        out.push(id);
      }
    }
    return out;
  }

  getClient(machineId: string): DirectPeerClient | null {
    return this.entries.get(machineId)?.client ?? null;
  }

  /**
   * Executes a read or control-write RPC against a connected peer.
   * Control write actions are automatically signed with the device's Ed25519
   * Android Keystore key inside `DirectPeerClient.rpc`.
   */
  async rpc<TResp = unknown, TReq = unknown>(
    machineId: string,
    action: string,
    payload?: TReq,
    opts?: DirectPeerRPCOptions
  ): Promise<TResp> {
    const entry = this.entries.get(machineId);
    if (!entry) {
      throw new DirectPeerRPCError(
        "ERR_MACHINE_OFFLINE",
        `Machine "${machineId}" is not paired.`
      );
    }
    if (entry.client.getState() !== "connected") {
      throw new DirectPeerRPCError(
        "ERR_MACHINE_OFFLINE",
        `Machine "${entry.peer.name || machineId}" is offline.`
      );
    }
    return entry.client.rpc<TResp, TReq>(action, payload, opts);
  }

  async requestRawFile(
    machineId: string,
    req: FileReadRawRequest,
    timeoutMs?: number
  ): Promise<DirectPeerRawFileResult> {
    const entry = this.entries.get(machineId);
    if (!entry || entry.client.getState() !== "connected") {
      throw new DirectPeerRPCError(
        "ERR_MACHINE_OFFLINE",
        `Machine "${machineId}" is offline.`
      );
    }
    return entry.client.requestRawFile(req, timeoutMs);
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
    this.pausedForBackground = false;
    entry.client.disconnect();
    entry.client.connect();
  }

  disconnectPeer(machineId: string): void {
    const entry = this.entries.get(machineId);
    if (!entry) return;
    entry.unsubState();
    entry.unsubEvent();
    entry.client.disconnect();
    this.entries.delete(machineId);
    this.emitSnapshots();
  }

  dispose(): void {
    this.appStateSub?.remove();
    this.appStateSub = null;
    for (const entry of this.entries.values()) {
      entry.unsubState();
      entry.unsubEvent();
      entry.client.disconnect();
    }
    this.entries.clear();
    this.listeners.clear();
    this.eventListeners.clear();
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
      unsubEvent: () => {},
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

    entry.unsubEvent = client.onEvent((frame: WireFrame) => {
      const envelope: PeerEventEnvelope = {
        machineId: peer.machine_id,
        frame,
      };
      for (const listener of this.eventListeners) {
        try {
          listener(envelope);
        } catch {
          // Isolate UI subscriber exceptions from other listeners.
        }
      }
    });

    this.entries.set(peer.machine_id, entry);
    if (!this.pausedForBackground) {
      client.connect();
    }
  }

  private emitSnapshots(): void {
    const snap = this.getSnapshots();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}
