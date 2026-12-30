import type {
  DirectPeerRawFileResult,
  DirectPeerRPCOptions,
  FileReadRawRequest,
  WireFrame,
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
 * without duplicating per-socket event listeners.
 */
export function createPeerBridgeFromManager(
  manager: PeerConnectionManager,
  getPeers: () => ReadonlyArray<PairedPeerRecord>
): MobilePeerBridge {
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
      return manager.rpc<TResp, TReq>(machineId, action, payload, opts);
    },

    requestRawFile(
      machineId: string,
      req: FileReadRawRequest,
      timeoutMs?: number
    ): Promise<DirectPeerRawFileResult> {
      return manager.requestRawFile(machineId, req, timeoutMs);
    },

    subscribeEvents(listener: (machineId: string, frame: WireFrame) => void): () => void {
      return manager.subscribeEvents(({ machineId, frame }) => {
        listener(machineId, frame);
      });
    },
  };
}
