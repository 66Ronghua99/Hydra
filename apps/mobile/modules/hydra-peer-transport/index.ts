import { requireOptionalNativeModule } from "expo";

export interface NativePeerHttpResult {
  status: number;
  body: string;
  certPubKeyB64: string;
}

export interface NativeWebSocketOpenEvent {
  socketId: string;
}

export interface NativeWebSocketMessageEvent {
  socketId: string;
  isBinary: boolean;
  data: string;
}

export interface NativeWebSocketErrorEvent {
  socketId: string;
  message: string;
}

export interface NativeWebSocketCloseEvent {
  socketId: string;
  code: number;
  reason: string;
}

export interface NativeMdnsPeerFoundEvent {
  serviceName: string;
  machineId: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  port: number;
  address: string;
}

export interface NativeMdnsPeerLostEvent {
  serviceName: string;
}

export interface NativeEventSubscription {
  remove(): void;
}

export interface HydraPeerTransportNative {
  peerInfo(
    address: string,
    expectedPubKeyB64: string | null,
    timeoutMs?: number
  ): Promise<NativePeerHttpResult>;
  peerPair(
    address: string,
    bodyJson: string,
    expectedPubKeyB64: string | null,
    timeoutMs?: number
  ): Promise<NativePeerHttpResult>;
  wsConnect(socketId: string, url: string, expectedPubKeyB64: string): void;
  wsSendText(socketId: string, text: string): boolean;
  wsSendBinaryBase64(socketId: string, base64Data: string): boolean;
  wsClose(socketId: string, code?: number, reason?: string): void;
  startMdnsDiscovery(maxDurationMs?: number): Promise<void>;
  stopMdnsDiscovery(): void;
  addListener(
    eventName: "onWebSocketOpen",
    listener: (ev: NativeWebSocketOpenEvent) => void
  ): NativeEventSubscription;
  addListener(
    eventName: "onWebSocketMessage",
    listener: (ev: NativeWebSocketMessageEvent) => void
  ): NativeEventSubscription;
  addListener(
    eventName: "onWebSocketError",
    listener: (ev: NativeWebSocketErrorEvent) => void
  ): NativeEventSubscription;
  addListener(
    eventName: "onWebSocketClose",
    listener: (ev: NativeWebSocketCloseEvent) => void
  ): NativeEventSubscription;
  addListener(
    eventName: "onMdnsPeerFound",
    listener: (ev: NativeMdnsPeerFoundEvent) => void
  ): NativeEventSubscription;
  addListener(
    eventName: "onMdnsPeerLost",
    listener: (ev: NativeMdnsPeerLostEvent) => void
  ): NativeEventSubscription;
  addListener(
    eventName: "onMdnsDiscoveryStopped",
    listener: () => void
  ): NativeEventSubscription;
}

let cachedModule: HydraPeerTransportNative | null | undefined;

export function getHydraPeerTransport(): HydraPeerTransportNative | null {
  if (cachedModule !== undefined) {
    return cachedModule ?? null;
  }
  try {
    cachedModule = requireOptionalNativeModule<HydraPeerTransportNative>("HydraPeerTransport");
  } catch {
    cachedModule = null;
  }
  return cachedModule ?? null;
}
