/**
 * Transport-agnostic, React Native / Hermes-safe direct P2P client for
 * `agent-server` `/ws/peer` (`:7331`).
 *
 * Features:
 * - Pluggable `PeerWebSocketFactory` (works with Android OkHttp Ed25519-pinned
 *   WebSocket, browser WebSocket, or in-memory test sockets).
 * - 3-frame mutual Ed25519 handshake (`auth_challenge` -> `auth_response` -> `auth_ok`).
 * - Concurrent UUID `rpc_request` / `rpc_response` multiplexing with per-call timeout.
 * - Automatic Ed25519 `SignedWriteEnvelope` signing for all control write actions.
 * - Streaming `event` frame subscriptions.
 * - `HYB1` binary frame decoding (single-frame & chunked reassembly via `requestRawFile`).
 * - Multi-address failover (LAN <-> Tailscale) with jittered exponential backoff.
 */
import {
  PEER_DEFAULT_HANDSHAKE_TIMEOUT_MS,
  PEER_DEFAULT_RPC_TIMEOUT_MS,
  PEER_RECONNECT_INITIAL_MS,
  PEER_RECONNECT_JITTER_RATIO,
  PEER_RECONNECT_MAX_MS,
  DirectPeerRPCError,
  computePeerBackoffDelay,
  type DirectPeerClientOptions,
  type DirectPeerConnectionState,
  type DirectPeerRPCOptions,
  type DirectPeerRawFileResult,
  type DirectPeerSigner,
  type PeerWebSocketFactory,
  type PeerWebSocketLike,
} from "./directPeerTypes.js";
import {
  MaxRawFilePayloadBytes,
  decodeRawFileFrame,
  type DecodedRawFileFrame,
  type FileReadRawNotModified,
  type FileReadRawRequest,
} from "./hyb1.js";
import {
  defaultRandomBytes,
  generateUUIDv4,
  type RandomBytesProvider,
} from "./p2pSigner.js";
import { validatePeerHostPort } from "./peerQr.js";
import {
  ActionFileReadRaw,
  FrameTypeAuthChallenge,
  FrameTypeAuthOK,
  FrameTypeAuthResponse,
  FrameTypeEvent,
  FrameTypeRPCRequest,
  FrameTypeRPCResponse,
  type PeerAuthChallenge,
  type PeerAuthOK,
  type PeerAuthResponse,
  type RPCError,
  type WireFrame,
} from "./types.js";
import { isControlWriteAction } from "./writeActions.js";

interface PendingRPC {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingRawFile {
  resolve: (result: DirectPeerRawFileResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  expectedSize: number;
  expectedChunks: number;
  receivedChunks: number;
  receivedBytes: number;
  chunks: Map<number, Uint8Array>;
  mimeType: string;
  path: string;
  etag: string;
}

function normalizeAddresses(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const addr of raw) {
    const norm = validatePeerHostPort(addr);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export class DirectPeerClient {
  private readonly machineId: string;
  private readonly machinePubKey: string;
  private readonly controllerId: string;
  private readonly signer: DirectPeerSigner;
  private readonly webSocketFactory: PeerWebSocketFactory;
  private readonly handshakeTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitterRatio: number;
  private readonly randomFn: () => number;
  private readonly randomBytes: RandomBytesProvider;

  private addresses: string[];
  private lastSuccessAddress: string | null = null;
  private activeAddress: string | null = null;
  private peerInfo: PeerAuthOK | null = null;
  private state: DirectPeerConnectionState = "disconnected";
  private desiredConnected = false;

  private ws: PeerWebSocketLike | null = null;
  private connectEpoch = 0;
  private attemptQueue: string[] = [];
  private backoffMs: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly pendingRPCs = new Map<string, PendingRPC>();
  private readonly pendingRawFiles = new Map<string, PendingRawFile>();
  private readonly eventListeners = new Set<(frame: WireFrame) => void>();
  private readonly binaryListeners = new Set<(frame: DecodedRawFileFrame) => void>();
  private readonly stateListeners = new Set<(state: DirectPeerConnectionState) => void>();

  constructor(opts: DirectPeerClientOptions) {
    if (!opts.machineId.trim()) {
      throw new Error("DirectPeerClient requires machineId");
    }
    if (!opts.machinePubKey.trim()) {
      throw new Error("DirectPeerClient requires machinePubKey");
    }
    if (!opts.controllerId.trim()) {
      throw new Error("DirectPeerClient requires controllerId");
    }
    const addrs = normalizeAddresses(opts.addresses);
    if (addrs.length === 0) {
      throw new Error("DirectPeerClient requires at least one valid peer address");
    }

    this.machineId = opts.machineId.trim();
    this.machinePubKey = opts.machinePubKey.trim();
    this.controllerId = opts.controllerId.trim();
    this.addresses = addrs;
    this.signer = opts.signer;
    this.webSocketFactory = opts.webSocketFactory;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? PEER_DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? PEER_DEFAULT_RPC_TIMEOUT_MS;
    this.initialBackoffMs = opts.initialBackoffMs ?? PEER_RECONNECT_INITIAL_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? PEER_RECONNECT_MAX_MS;
    this.jitterRatio = opts.jitterRatio ?? PEER_RECONNECT_JITTER_RATIO;
    this.randomFn = opts.randomFn ?? Math.random;
    this.randomBytes = opts.randomBytes ?? defaultRandomBytes;
    this.backoffMs = this.initialBackoffMs;
  }

  getState(): DirectPeerConnectionState {
    return this.state;
  }

  getActiveAddress(): string | null {
    return this.activeAddress;
  }

  getPeerInfo(): PeerAuthOK | null {
    return this.peerInfo;
  }

  getAddresses(): string[] {
    return [...this.addresses];
  }

  updateAddresses(nextAddresses: string[]): void {
    const norm = normalizeAddresses(nextAddresses);
    if (norm.length === 0) {
      throw new Error("At least one valid peer address is required");
    }
    this.addresses = norm;
  }

  onEvent(listener: (frame: WireFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onBinaryFrame(listener: (frame: DecodedRawFileFrame) => void): () => void {
    this.binaryListeners.add(listener);
    return () => {
      this.binaryListeners.delete(listener);
    };
  }

  onStateChange(listener: (state: DirectPeerConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  connect(): void {
    if (this.desiredConnected && (this.ws !== null || this.reconnectTimer !== null)) {
      return;
    }
    this.desiredConnected = true;
    this.backoffMs = this.initialBackoffMs;
    this.attemptQueue = this.buildOrderedAddressQueue();
    this.dialNextInQueue();
  }

  disconnect(): void {
    this.desiredConnected = false;
    this.connectEpoch++;
    this.clearTimers();
    this.attemptQueue = [];
    this.activeAddress = null;
    this.peerInfo = null;

    const sock = this.ws;
    this.ws = null;
    if (sock) {
      this.detachSocketHandlers(sock);
      try {
        sock.close(1000, "client disconnect");
      } catch {
        // Ignore close errors during teardown.
      }
    }

    this.rejectAllPending(new DirectPeerRPCError("ERR_MACHINE_OFFLINE", "Peer disconnected"));
    this.setState("disconnected");
  }

  async rpc<TResp = unknown, TReq = unknown>(
    action: string,
    payload?: TReq,
    opts?: DirectPeerRPCOptions
  ): Promise<TResp> {
    if (this.state !== "connected" || !this.ws) {
      throw new DirectPeerRPCError("ERR_MACHINE_OFFLINE", "Peer connection is not ready");
    }
    const id = generateUUIDv4(this.randomBytes);
    const shouldSign = opts?.signed ?? isControlWriteAction(action);
    const framePayload = shouldSign
      ? await this.signer.signWriteEnvelope(this.machineId, action, payload ?? {})
      : (payload ?? {});

    // Re-check connection state after async write signing.
    if (this.state !== "connected" || !this.ws) {
      throw new DirectPeerRPCError("ERR_MACHINE_OFFLINE", "Peer disconnected before RPC send");
    }

    const timeoutMs = opts?.timeoutMs ?? this.rpcTimeoutMs;
    const frame: WireFrame = {
      type: FrameTypeRPCRequest,
      id,
      action,
      machine_id: this.machineId,
      payload: framePayload,
    };

    return new Promise<TResp>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRPCs.delete(id);
        reject(new DirectPeerRPCError("ERR_INTERNAL", `RPC "${action}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRPCs.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.ws!.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRPCs.delete(id);
        reject(
          new DirectPeerRPCError(
            "ERR_MACHINE_OFFLINE",
            err instanceof Error ? err.message : String(err)
          )
        );
      }
    });
  }

  /**
   * Requests a read-only binary media file (`ActionFileReadRaw`) and reassembles
   * single-frame or multi-chunk `HYB1` responses (or handles `not_modified` text frames).
   */
  requestRawFile(
    req: FileReadRawRequest,
    timeoutMs: number = this.rpcTimeoutMs
  ): Promise<DirectPeerRawFileResult> {
    if (this.state !== "connected" || !this.ws) {
      return Promise.reject(
        new DirectPeerRPCError("ERR_MACHINE_OFFLINE", "Peer connection is not ready")
      );
    }
    const id = generateUUIDv4(this.randomBytes);
    const frame: WireFrame<FileReadRawRequest> = {
      type: FrameTypeRPCRequest,
      id,
      action: ActionFileReadRaw,
      machine_id: this.machineId,
      payload: { ...req, chunked: req.chunked ?? true },
    };

    return new Promise<DirectPeerRawFileResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRawFiles.delete(id);
        reject(new DirectPeerRPCError("ERR_INTERNAL", `Raw file transfer timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRawFiles.set(id, {
        resolve,
        reject,
        timer,
        expectedSize: -1,
        expectedChunks: 0,
        receivedChunks: 0,
        receivedBytes: 0,
        chunks: new Map(),
        mimeType: "",
        path: req.path,
        etag: "",
      });

      try {
        this.ws!.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRawFiles.delete(id);
        reject(
          new DirectPeerRPCError(
            "ERR_MACHINE_OFFLINE",
            err instanceof Error ? err.message : String(err)
          )
        );
      }
    });
  }

  private setState(next: DirectPeerConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private buildOrderedAddressQueue(): string[] {
    const ordered: string[] = [];
    if (this.lastSuccessAddress && this.addresses.includes(this.lastSuccessAddress)) {
      ordered.push(this.lastSuccessAddress);
    }
    for (const addr of this.addresses) {
      if (!ordered.includes(addr)) {
        ordered.push(addr);
      }
    }
    return ordered;
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private detachSocketHandlers(sock: PeerWebSocketLike): void {
    sock.onopen = null;
    sock.onmessage = null;
    sock.onerror = null;
    sock.onclose = null;
  }

  private dialNextInQueue(): void {
    if (!this.desiredConnected) return;
    this.clearTimers();

    const nextAddr = this.attemptQueue.shift();
    if (!nextAddr) {
      this.scheduleReconnectAfterRound();
      return;
    }

    const epoch = ++this.connectEpoch;
    this.activeAddress = nextAddr;
    this.peerInfo = null;
    this.setState(this.state === "disconnected" ? "connecting" : "reconnecting");

    let sock: PeerWebSocketLike;
    try {
      sock = this.webSocketFactory({
        address: nextAddr,
        url: `wss://${nextAddr}/ws/peer`,
        machineId: this.machineId,
        expectedMachinePubKey: this.machinePubKey,
      });
    } catch {
      this.dialNextInQueue();
      return;
    }

    this.ws = sock;
    let handshakeStage: "await_challenge" | "await_ok" | "done" = "await_challenge";

    const abortAttempt = (reason: string) => {
      if (epoch !== this.connectEpoch) return;
      this.clearTimers();
      this.detachSocketHandlers(sock);
      if (this.ws === sock) {
        this.ws = null;
      }
      try {
        sock.close(1008, reason);
      } catch {
        // Ignore close error.
      }
      this.peerInfo = null;
      this.activeAddress = null;
      this.rejectAllPending(new DirectPeerRPCError("ERR_MACHINE_OFFLINE", reason));
      if (this.desiredConnected) {
        this.dialNextInQueue();
      } else {
        this.setState("disconnected");
      }
    };

    this.handshakeTimer = setTimeout(() => {
      abortAttempt("Peer WebSocket handshake timed out");
    }, this.handshakeTimeoutMs);

    sock.onopen = () => {
      if (epoch !== this.connectEpoch) return;
      this.setState("authenticating");
    };

    sock.onerror = () => {
      // Wait for onclose or fail fast if handshake never finished.
      if (epoch !== this.connectEpoch) return;
      if (handshakeStage !== "done") {
        abortAttempt("Peer WebSocket transport error during handshake");
      }
    };

    sock.onclose = () => {
      if (epoch !== this.connectEpoch) return;
      this.clearTimers();
      this.detachSocketHandlers(sock);
      if (this.ws === sock) {
        this.ws = null;
      }
      const wasConnected = handshakeStage === "done";
      this.peerInfo = null;
      this.activeAddress = null;
      this.rejectAllPending(new DirectPeerRPCError("ERR_MACHINE_OFFLINE", "Peer connection closed"));
      if (!this.desiredConnected) {
        this.setState("disconnected");
        return;
      }
      if (wasConnected) {
        // Connection was healthy before dropping: start fresh failover queue with preferred addr first.
        this.backoffMs = this.initialBackoffMs;
        this.attemptQueue = this.buildOrderedAddressQueue();
        this.scheduleReconnectAfterRound(true);
      } else {
        // Failed during dial/auth: immediately fail over to the next candidate address.
        this.dialNextInQueue();
      }
    };

    sock.onmessage = (ev) => {
      if (epoch !== this.connectEpoch) return;
      if (typeof ev.data !== "string") {
        if (handshakeStage !== "done") {
          abortAttempt("Unexpected binary frame before peer auth completed");
          return;
        }
        const bytes =
          ev.data instanceof Uint8Array ? ev.data : new Uint8Array(ev.data);
        this.handleBinaryFrame(bytes);
        return;
      }

      let frame: WireFrame;
      try {
        frame = JSON.parse(ev.data) as WireFrame;
      } catch {
        if (handshakeStage !== "done") {
          abortAttempt("Malformed JSON frame during peer auth");
        }
        return;
      }

      if (handshakeStage === "await_challenge") {
        if (frame.type !== FrameTypeAuthChallenge || !frame.payload) {
          abortAttempt("Expected auth_challenge frame");
          return;
        }
        const chal = frame.payload as PeerAuthChallenge;
        if (
          chal.machine_id !== this.machineId ||
          !chal.nonce ||
          !Number.isInteger(chal.timestamp) ||
          chal.timestamp <= 0
        ) {
          abortAttempt("Peer auth_challenge machine_id or fields mismatch");
          return;
        }
        let signature: string;
        try {
          signature = this.signer.signPeerAuthChallenge(
            chal.machine_id,
            this.controllerId,
            chal.nonce,
            chal.timestamp
          );
        } catch {
          abortAttempt("Controller signer failed to sign peer auth challenge");
          return;
        }
        const respFrame: WireFrame<PeerAuthResponse> = {
          type: FrameTypeAuthResponse,
          machine_id: this.machineId,
          payload: {
            controller_id: this.controllerId,
            nonce: chal.nonce,
            timestamp: chal.timestamp,
            signature,
          },
        };
        handshakeStage = "await_ok";
        try {
          sock.send(JSON.stringify(respFrame));
        } catch {
          abortAttempt("Failed to send auth_response frame");
        }
        return;
      }

      if (handshakeStage === "await_ok") {
        if (frame.type !== FrameTypeAuthOK || !frame.payload) {
          abortAttempt("Expected auth_ok frame");
          return;
        }
        const ok = frame.payload as PeerAuthOK;
        if (ok.machine_id !== this.machineId) {
          abortAttempt("Peer auth_ok machine_id mismatch");
          return;
        }
        handshakeStage = "done";
        this.clearTimers();
        this.peerInfo = ok;
        this.lastSuccessAddress = nextAddr;
        this.backoffMs = this.initialBackoffMs;
        this.setState("connected");
        return;
      }

      this.handleAuthenticatedTextFrame(frame);
    };
  }

  private scheduleReconnectAfterRound(immediateQueueAlreadyBuilt = false): void {
    if (!this.desiredConnected) return;
    this.setState("reconnecting");
    const delay = computePeerBackoffDelay(
      this.backoffMs,
      this.maxBackoffMs,
      this.jitterRatio,
      this.randomFn
    );
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    if (!immediateQueueAlreadyBuilt) {
      this.attemptQueue = this.buildOrderedAddressQueue();
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.dialNextInQueue();
    }, delay);
  }

  private handleAuthenticatedTextFrame(frame: WireFrame): void {
    if (frame.type === FrameTypeRPCResponse && frame.id) {
      const pendingRaw = this.pendingRawFiles.get(frame.id);
      if (pendingRaw) {
        clearTimeout(pendingRaw.timer);
        this.pendingRawFiles.delete(frame.id);
        if (frame.error) {
          pendingRaw.reject(this.toRPCError(frame.error));
          return;
        }
        const nm = frame.payload as Partial<FileReadRawNotModified> | undefined;
        if (nm?.not_modified) {
          pendingRaw.resolve({
            status: "not_modified",
            path: nm.path ?? pendingRaw.path,
            mimeType: nm.mime_type ?? "",
            size: nm.size ?? 0,
            etag: nm.etag ?? "",
          });
          return;
        }
        pendingRaw.reject(
          new DirectPeerRPCError("ERR_INTERNAL", "Unexpected text RPC response for raw file request")
        );
        return;
      }

      const pending = this.pendingRPCs.get(frame.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRPCs.delete(frame.id);
      if (frame.error) {
        pending.reject(this.toRPCError(frame.error));
      } else {
        pending.resolve(frame.payload);
      }
      return;
    }

    if (frame.type === FrameTypeEvent) {
      for (const listener of this.eventListeners) {
        try {
          listener(frame);
        } catch {
          // Isolate event listener errors.
        }
      }
    }
  }

  private handleBinaryFrame(raw: Uint8Array): void {
    let decoded: DecodedRawFileFrame;
    try {
      decoded = decodeRawFileFrame(raw);
    } catch {
      return;
    }

    for (const listener of this.binaryListeners) {
      try {
        listener(decoded);
      } catch {
        // Isolate subscriber exceptions.
      }
    }

    const pending = this.pendingRawFiles.get(decoded.header.id);
    if (!pending) return;

    const { header, body } = decoded;
    const totalChunks = header.total_chunks ?? 0;
    const chunkIndex = header.chunk_index ?? 0;

    if (totalChunks === 0) {
      clearTimeout(pending.timer);
      this.pendingRawFiles.delete(header.id);
      const copy = new Uint8Array(body.byteLength);
      copy.set(body);
      pending.resolve({
        status: "ok",
        bytes: copy,
        mimeType: header.mime_type,
        size: header.size,
        path: header.path,
        etag: header.etag,
      });
      return;
    }

    if (pending.expectedChunks === 0) {
      pending.expectedChunks = totalChunks;
      pending.expectedSize = header.size;
      pending.mimeType = header.mime_type;
      pending.path = header.path;
      pending.etag = header.etag;
    } else if (
      pending.expectedChunks !== totalChunks ||
      pending.expectedSize !== header.size ||
      pending.mimeType !== header.mime_type
    ) {
      clearTimeout(pending.timer);
      this.pendingRawFiles.delete(header.id);
      pending.reject(new DirectPeerRPCError("ERR_INTERNAL", "Inconsistent HYB1 chunk metadata"));
      return;
    }

    if (!pending.chunks.has(chunkIndex)) {
      const nextBytes = pending.receivedBytes + body.byteLength;
      if (nextBytes > pending.expectedSize || nextBytes > MaxRawFilePayloadBytes) {
        clearTimeout(pending.timer);
        this.pendingRawFiles.delete(header.id);
        pending.reject(
          new DirectPeerRPCError(
            "ERR_INTERNAL",
            `HYB1 cumulative chunk bytes ${nextBytes} exceed declared size ${pending.expectedSize}`
          )
        );
        return;
      }
      const chunkCopy = new Uint8Array(body.byteLength);
      chunkCopy.set(body);
      pending.chunks.set(chunkIndex, chunkCopy);
      pending.receivedChunks++;
      pending.receivedBytes = nextBytes;
    }

    if (pending.receivedChunks === pending.expectedChunks) {
      clearTimeout(pending.timer);
      this.pendingRawFiles.delete(header.id);
      let totalLen = 0;
      for (let i = 0; i < pending.expectedChunks; i++) {
        const part = pending.chunks.get(i);
        if (!part) {
          pending.reject(new DirectPeerRPCError("ERR_INTERNAL", `Missing HYB1 chunk ${i}`));
          return;
        }
        totalLen += part.byteLength;
      }
      if (totalLen !== pending.expectedSize || totalLen > MaxRawFilePayloadBytes) {
        pending.reject(
          new DirectPeerRPCError(
            "ERR_INTERNAL",
            `Reassembled HYB1 size ${totalLen} does not match declared ${pending.expectedSize}`
          )
        );
        return;
      }
      const combined = new Uint8Array(totalLen);
      let offset = 0;
      for (let i = 0; i < pending.expectedChunks; i++) {
        const part = pending.chunks.get(i)!;
        combined.set(part, offset);
        offset += part.byteLength;
      }
      pending.resolve({
        status: "ok",
        bytes: combined,
        mimeType: pending.mimeType,
        size: pending.expectedSize,
        path: pending.path,
        etag: pending.etag,
      });
    }
  }

  private toRPCError(err: RPCError): DirectPeerRPCError {
    return new DirectPeerRPCError(err.code || "ERR_INTERNAL", err.message || "RPC error");
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pendingRPCs) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pendingRPCs.clear();
    for (const [, p] of this.pendingRawFiles) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pendingRawFiles.clear();
  }
}
