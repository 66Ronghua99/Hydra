/**
 * Shared types, constants, errors, and reconnect backoff helpers for
 * `DirectPeerClient` (`@hydra/protocol/p2p`).
 */
import type { RandomBytesProvider } from "./p2pSigner.js";
import type { WriteSigner } from "./types.js";

export const PEER_RECONNECT_INITIAL_MS = 1000;
export const PEER_RECONNECT_MAX_MS = 10000;
export const PEER_RECONNECT_JITTER_RATIO = 0.25;
export const PEER_DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000;
export const PEER_DEFAULT_RPC_TIMEOUT_MS = 30000;

export type DirectPeerConnectionState =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting";

export interface PeerWebSocketMessageEvent {
  data: string | ArrayBuffer | Uint8Array;
}

export interface PeerWebSocketCloseEvent {
  code?: number;
  reason?: string;
}

export interface PeerWebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: PeerWebSocketMessageEvent) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: PeerWebSocketCloseEvent) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface PeerWebSocketConnectParams {
  address: string;
  url: string;
  machineId: string;
  expectedMachinePubKey: string;
}

export type PeerWebSocketFactory = (params: PeerWebSocketConnectParams) => PeerWebSocketLike;

export interface DirectPeerSigner extends WriteSigner {
  signPeerAuthChallenge(
    machineId: string,
    controllerId: string,
    nonce: string,
    timestamp: number
  ): string;
}

export interface DirectPeerClientOptions {
  machineId: string;
  machinePubKey: string;
  addresses: string[];
  controllerId: string;
  signer: DirectPeerSigner;
  webSocketFactory: PeerWebSocketFactory;
  handshakeTimeoutMs?: number;
  rpcTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  randomFn?: () => number;
  randomBytes?: RandomBytesProvider;
}

export interface DirectPeerRPCOptions {
  timeoutMs?: number;
  /** Override automatic write-action classification when explicitly needed. */
  signed?: boolean;
}

export type DirectPeerRawFileResult =
  | {
      status: "ok";
      bytes: Uint8Array;
      mimeType: string;
      size: number;
      path: string;
      etag: string;
    }
  | {
      status: "not_modified";
      path: string;
      mimeType: string;
      size: number;
      etag: string;
    };

export class DirectPeerRPCError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DirectPeerRPCError";
    this.code = code;
  }
}

export function computePeerBackoffDelay(
  baseMs: number,
  maxMs: number = PEER_RECONNECT_MAX_MS,
  jitterRatio: number = PEER_RECONNECT_JITTER_RATIO,
  randomFn: () => number = Math.random
): number {
  const clamped = Math.max(0, Math.min(baseMs, maxMs));
  if (clamped === 0) return 0;
  const r = randomFn();
  const norm = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const factor = 1 - jitterRatio + norm * (jitterRatio * 2);
  return Math.max(1, Math.round(clamped * factor));
}
