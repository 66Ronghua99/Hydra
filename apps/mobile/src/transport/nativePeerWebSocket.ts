import {
  decodeBase64Strict,
  encodeBase64,
  type PeerWebSocketCloseEvent,
  type PeerWebSocketConnectParams,
  type PeerWebSocketFactory,
  type PeerWebSocketLike,
  type PeerWebSocketMessageEvent,
} from "@hydra/protocol/p2p";
import {
  getHydraPeerTransport,
  type HydraPeerTransportNative,
  type NativeEventSubscription,
} from "../../modules/hydra-peer-transport";

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

let nextSocketSeq = 1;

export interface DisposablePeerWebSocketFactory extends PeerWebSocketFactory {
  dispose(): void;
}

/**
 * Bridges native OkHttp TLS-1.3 Ed25519-pinned WebSockets (`HydraPeerTransport`)
 * to `@hydra/protocol/p2p`'s `PeerWebSocketFactory` interface, supporting both
 * UTF-8 JSON control frames and raw `HYB1` binary frames.
 */
export function createNativePeerWebSocketFactory(
  nativeModuleOverride?: HydraPeerTransportNative | null
): DisposablePeerWebSocketFactory {
  const nativeMod = nativeModuleOverride !== undefined ? nativeModuleOverride : getHydraPeerTransport();

  const activeSockets = new Map<string, NativeBridgedWebSocket>();
  let subscriptions: NativeEventSubscription[] | null = null;
  let disposed = false;

  const ensureSubscriptions = (mod: HydraPeerTransportNative) => {
    if (subscriptions) return;
    subscriptions = [
      mod.addListener("onWebSocketOpen", (ev) => {
        activeSockets.get(ev.socketId)?.handleOpen();
      }),
      mod.addListener("onWebSocketMessage", (ev) => {
        activeSockets.get(ev.socketId)?.handleMessage(ev.isBinary, ev.data);
      }),
      mod.addListener("onWebSocketError", (ev) => {
        activeSockets.get(ev.socketId)?.handleError(new Error(ev.message || "Peer WebSocket error"));
      }),
      mod.addListener("onWebSocketClose", (ev) => {
        const sock = activeSockets.get(ev.socketId);
        activeSockets.delete(ev.socketId);
        sock?.handleClose(ev.code, ev.reason);
      }),
    ];
  };

  const factory = ((params: PeerWebSocketConnectParams): PeerWebSocketLike => {
    if (disposed) {
      throw new Error("Native peer WebSocket factory has been disposed");
    }
    if (!nativeMod) {
      throw new Error("Native HydraPeerTransport module is unavailable on this platform");
    }
    ensureSubscriptions(nativeMod);
    const socketId = `hws-${nextSocketSeq++}`;
    const socket = new NativeBridgedWebSocket(socketId, nativeMod, () => {
      activeSockets.delete(socketId);
    });
    activeSockets.set(socketId, socket);
    try {
      nativeMod.wsConnect(socketId, params.url, params.expectedMachinePubKey);
    } catch (err) {
      activeSockets.delete(socketId);
      socket.handleError(err);
      socket.handleClose(1006, err instanceof Error ? err.message : String(err));
    }
    return socket;
  }) as DisposablePeerWebSocketFactory;

  factory.dispose = () => {
    if (disposed) return;
    disposed = true;
    const socketsToClose = Array.from(activeSockets.values());
    activeSockets.clear();
    for (const sock of socketsToClose) {
      try {
        sock.close(1000, "factory_disposed");
      } catch {
        // Ignore teardown errors.
      }
    }
    if (subscriptions) {
      for (const sub of subscriptions) {
        try {
          sub.remove();
        } catch {
          // Ignore teardown errors.
        }
      }
      subscriptions = null;
    }
  };

  return factory;
}

class NativeBridgedWebSocket implements PeerWebSocketLike {
  readyState: number = WS_CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: PeerWebSocketMessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: PeerWebSocketCloseEvent) => void) | null = null;

  constructor(
    private readonly socketId: string,
    private readonly nativeMod: HydraPeerTransportNative,
    private readonly onDisposed: () => void
  ) {}

  send(data: string | Uint8Array): void {
    if (this.readyState !== WS_OPEN) {
      throw new Error("Peer WebSocket is not open");
    }
    const ok =
      typeof data === "string"
        ? this.nativeMod.wsSendText(this.socketId, data)
        : this.nativeMod.wsSendBinaryBase64(this.socketId, encodeBase64(data));
    if (!ok) {
      throw new Error("Native peer WebSocket failed to enqueue outbound frame");
    }
  }

  close(code: number = 1000, reason: string = ""): void {
    if (this.readyState === WS_CLOSED || this.readyState === WS_CLOSING) {
      return;
    }
    this.readyState = WS_CLOSING;
    this.onDisposed();
    try {
      this.nativeMod.wsClose(this.socketId, code, reason);
    } finally {
      this.readyState = WS_CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  handleOpen(): void {
    if (this.readyState !== WS_CONNECTING) return;
    this.readyState = WS_OPEN;
    this.onopen?.();
  }

  handleMessage(isBinary: boolean, data: string): void {
    if (this.readyState !== WS_OPEN) return;
    if (isBinary) {
      try {
        const bytes = decodeBase64Strict(data);
        this.onmessage?.({ data: bytes });
      } catch (err) {
        this.onerror?.(err);
      }
      return;
    }
    this.onmessage?.({ data });
  }

  handleError(err: unknown): void {
    this.onerror?.(err);
  }

  handleClose(code: number, reason: string): void {
    if (this.readyState === WS_CLOSED) return;
    this.readyState = WS_CLOSED;
    this.onDisposed();
    this.onclose?.({ code, reason });
  }
}
