import {
  DirectPeerRPCError,
  type DirectPeerClient,
  type DirectPeerRawFileResult,
  type DirectPeerRPCOptions,
  type FileReadRawRequest,
  type WireFrame,
} from "@hydra/protocol/p2p";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import type { PairedPeerRecord } from "../types/peer";

export interface OnlinePeerSummary {
  machineId: string;
  machineName: string;
  activeAddress: string | null;
  mode: "control" | "readonly" | "";
  version: string;
}

/**
 * Thin transport-agnostic bridge decoupling mobile feature modules
 * (`workrooms`, `files`, etc.) from `PeerConnectionManager` internals.
 */
export interface MobilePeerBridge {
  listOnlinePeers(): OnlinePeerSummary[];
  rpc<TResp = unknown, TReq = unknown>(
    machineId: string,
    action: string,
    payload?: TReq,
    opts?: DirectPeerRPCOptions
  ): Promise<TResp>;
  requestRawFile(
    machineId: string,
    req: FileReadRawRequest,
    timeoutMs?: number
  ): Promise<DirectPeerRawFileResult>;
  subscribeEvents(listener: (machineId: string, frame: WireFrame) => void): () => void;
}

/**
 * Adapts `PeerConnectionManager` + paired peer metadata to `MobilePeerBridge`
 * while keeping per-machine event subscriptions automatically synced as peers
 * connect, reconnect, or are removed.
 */
export function createPeerBridgeFromManager(
  manager: PeerConnectionManager,
  getPeers: () => ReadonlyArray<PairedPeerRecord>
): MobilePeerBridge {
  const requireClient = (machineId: string): DirectPeerClient => {
    const client = manager.getClient(machineId);
    if (!client) {
      throw new DirectPeerRPCError("ERR_MACHINE_OFFLINE", `Machine ${machineId} is not connected`);
    }
    return client;
  };

  return {
    listOnlinePeers(): OnlinePeerSummary[] {
      const snapshots = manager.getSnapshots();
      const peerById = new Map(getPeers().map((p) => [p.machine_id, p]));
      const out: OnlinePeerSummary[] = [];
      for (const snap of Object.values(snapshots)) {
        if (snap.connectionState !== "connected") continue;
        const peer = peerById.get(snap.machineId);
        out.push({
          machineId: snap.machineId,
          machineName: peer?.name || snap.machineId,
          activeAddress: snap.activeAddress,
          mode: snap.mode,
          version: snap.version,
        });
      }
      return out.sort((a, b) => a.machineName.localeCompare(b.machineName));
    },

    rpc<TResp = unknown, TReq = unknown>(
      machineId: string,
      action: string,
      payload?: TReq,
      opts?: DirectPeerRPCOptions
    ): Promise<TResp> {
      return requireClient(machineId).rpc<TResp, TReq>(action, payload, opts);
    },

    requestRawFile(
      machineId: string,
      req: FileReadRawRequest,
      timeoutMs?: number
    ): Promise<DirectPeerRawFileResult> {
      return requireClient(machineId).requestRawFile(req, timeoutMs);
    },

    subscribeEvents(listener: (machineId: string, frame: WireFrame) => void): () => void {
      const unsubByMachine = new Map<
        string,
        { client: DirectPeerClient; unsub: () => void }
      >();

      const reconcile = () => {
        const activeIds = new Set(Object.keys(manager.getSnapshots()));
        for (const [id, entry] of unsubByMachine) {
          const currentClient = manager.getClient(id);
          if (!activeIds.has(id) || currentClient !== entry.client) {
            entry.unsub();
            unsubByMachine.delete(id);
          }
        }
        for (const id of activeIds) {
          if (unsubByMachine.has(id)) continue;
          const client = manager.getClient(id);
          if (!client) continue;
          const unsub = client.onEvent((frame) => {
            listener(id, frame);
          });
          unsubByMachine.set(id, { client, unsub });
        }
      };

      const unsubManager = manager.subscribe(() => {
        reconcile();
      });
      reconcile();

      return () => {
        unsubManager();
        for (const entry of unsubByMachine.values()) {
          entry.unsub();
        }
        unsubByMachine.clear();
      };
    },
  };
}
