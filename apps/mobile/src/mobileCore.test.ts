import { describe, expect, it, vi } from "vitest";
import {
  ActionListSessions,
  Ed25519ControllerSigner,
  FrameTypeAuthChallenge,
  FrameTypeAuthOK,
  FrameTypeAuthResponse,
  FrameTypeRPCRequest,
  FrameTypeRPCResponse,
  buildPeerPairingURI,
  encodeBase64,
  encodeRawFileFrame,
  type WireFrame,
} from "@hydra/protocol/p2p";
import type {
  HydraPeerTransportNative,
  NativeMdnsPeerFoundEvent,
  NativeMdnsPeerLostEvent,
  NativePeerHttpResult,
  NativeWebSocketCloseEvent,
  NativeWebSocketErrorEvent,
  NativeWebSocketMessageEvent,
  NativeWebSocketOpenEvent,
} from "../modules/hydra-peer-transport";
import {
  loadOrCreateControllerIdentity,
  type SecureKVStore,
} from "./security/controllerIdentity";
import { PeerConnectionManager } from "./state/peerConnectionManager";
import { PairedPeerStore, type PlainKVStore } from "./storage/peerStore";
import { MobileMdnsBrowser } from "./transport/mdnsDiscovery";
import { createNativePeerWebSocketFactory } from "./transport/nativePeerWebSocket";
import {
  PeerPairingError,
  PeerPairingService,
  normalizeManualAddress,
  sanitizeSixDigitCode,
} from "./transport/pairingService";
import { classifyPeerChannel } from "./types/peer";

function makeDeterministicRng(seedByte: number): (len: number) => Uint8Array {
  let ctr = seedByte;
  return (len: number) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = (ctr++ * 37 + 11) & 0xff;
    }
    return out;
  };
}

function makeMemorySecureStore(): { store: SecureKVStore; map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    store: {
      getItemAsync: async (k) => map.get(k) ?? null,
      setItemAsync: async (k, v) => {
        map.set(k, v);
      },
      deleteItemAsync: async (k) => {
        map.delete(k);
      },
    },
  };
}

function makeMemoryPlainStore(): { store: PlainKVStore; map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    store: {
      getItem: async (k) => map.get(k) ?? null,
      setItem: async (k, v) => {
        map.set(k, v);
      },
    },
  };
}

class MockNativePeerTransport implements HydraPeerTransportNative {
  readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  readonly peerPairCalls: Array<{
    address: string;
    bodyJson: string;
    expectedPubKeyB64: string | null;
  }> = [];
  readonly wsConnectCalls: Array<{
    socketId: string;
    url: string;
    expectedPubKeyB64: string;
  }> = [];
  readonly sentTextFrames: Array<{ socketId: string; text: string }> = [];
  readonly sentBinaryFrames: Array<{ socketId: string; base64Data: string }> = [];
  mdnsStarted = false;
  mdnsStopCount = 0;

  peerInfoHandler: (
    address: string,
    expectedPubKeyB64: string | null
  ) => Promise<NativePeerHttpResult> = async () => {
    throw new Error("peerInfoHandler not configured");
  };

  peerPairHandler: (
    address: string,
    bodyJson: string,
    expectedPubKeyB64: string | null
  ) => Promise<NativePeerHttpResult> = async () => {
    throw new Error("peerPairHandler not configured");
  };

  onWsConnect?: (socketId: string, url: string, expectedPubKeyB64: string) => void;
  onWsSendText?: (socketId: string, text: string) => void;

  async peerInfo(
    address: string,
    expectedPubKeyB64: string | null
  ): Promise<NativePeerHttpResult> {
    return this.peerInfoHandler(address, expectedPubKeyB64);
  }

  async peerPair(
    address: string,
    bodyJson: string,
    expectedPubKeyB64: string | null
  ): Promise<NativePeerHttpResult> {
    this.peerPairCalls.push({ address, bodyJson, expectedPubKeyB64 });
    return this.peerPairHandler(address, bodyJson, expectedPubKeyB64);
  }

  wsConnect(socketId: string, url: string, expectedPubKeyB64: string): void {
    this.wsConnectCalls.push({ socketId, url, expectedPubKeyB64 });
    this.onWsConnect?.(socketId, url, expectedPubKeyB64);
  }

  wsSendText(socketId: string, text: string): boolean {
    this.sentTextFrames.push({ socketId, text });
    this.onWsSendText?.(socketId, text);
    return true;
  }

  wsSendBinaryBase64(socketId: string, base64Data: string): boolean {
    this.sentBinaryFrames.push({ socketId, base64Data });
    return true;
  }

  wsClose(socketId: string, code: number = 1000, reason: string = ""): void {
    this.emit("onWebSocketClose", { socketId, code, reason });
  }

  async startMdnsDiscovery(): Promise<void> {
    this.mdnsStarted = true;
  }

  stopMdnsDiscovery(): void {
    this.mdnsStarted = false;
    this.mdnsStopCount++;
  }

  addListener(eventName: "onWebSocketOpen", listener: (ev: NativeWebSocketOpenEvent) => void): { remove(): void };
  addListener(eventName: "onWebSocketMessage", listener: (ev: NativeWebSocketMessageEvent) => void): { remove(): void };
  addListener(eventName: "onWebSocketError", listener: (ev: NativeWebSocketErrorEvent) => void): { remove(): void };
  addListener(eventName: "onWebSocketClose", listener: (ev: NativeWebSocketCloseEvent) => void): { remove(): void };
  addListener(eventName: "onMdnsPeerFound", listener: (ev: NativeMdnsPeerFoundEvent) => void): { remove(): void };
  addListener(eventName: "onMdnsPeerLost", listener: (ev: NativeMdnsPeerLostEvent) => void): { remove(): void };
  addListener(eventName: "onMdnsDiscoveryStopped", listener: () => void): { remove(): void };
  addListener(eventName: string, listener: (ev: any) => void): { remove(): void } {
    let set = this.listeners.get(eventName);
    if (!set) {
      set = new Set();
      this.listeners.set(eventName, set);
    }
    set.add(listener);
    return {
      remove: () => {
        set?.delete(listener);
      },
    };
  }

  emit(eventName: string, payload: unknown): void {
    for (const fn of this.listeners.get(eventName) ?? []) {
      fn(payload);
    }
  }
}

describe("Controller identity (Android Keystore SecureStore)", () => {
  it("generates a persistent 32-byte Ed25519 identity in SecureStore and reloads identically", async () => {
    const { store, map } = makeMemorySecureStore();
    const id1 = await loadOrCreateControllerIdentity({
      secureStore: store,
      randomBytes: makeDeterministicRng(7),
      defaultControllerName: "Pixel 9",
    });
    expect(id1.controllerId).toMatch(/^ctrl-mobile-[0-9a-f]{16}$/);
    expect(id1.controllerName).toBe("Pixel 9");
    expect(id1.signer.getPublicKeyBytes()).toHaveLength(32);
    expect(map.size).toBe(3);

    const id2 = await loadOrCreateControllerIdentity({
      secureStore: store,
      randomBytes: makeDeterministicRng(99),
    });
    expect(id2.controllerId).toBe(id1.controllerId);
    expect(id2.publicKeyBase64).toBe(id1.publicKeyBase64);
    expect(id2.controllerName).toBe("Pixel 9");
  });
});

describe("PairedPeerStore & channel classification", () => {
  it("persists, merges addresses on upsert, removes peers, and tolerates corrupt storage", async () => {
    const { store, map } = makeMemoryPlainStore();
    map.set("hydra.mobile.paired_peers.v1", "{not valid json");
    const peerStore = new PairedPeerStore(store);
    expect(await peerStore.list()).toEqual([]);

    const peerPub = Ed25519ControllerSigner.generate({
      randomBytes: makeDeterministicRng(3),
    }).getPublicKeyBase64();

    await peerStore.upsert({
      machine_id: "m_mac",
      name: "MacBook Pro",
      machine_pubkey: peerPub,
      addresses: ["192.168.1.20:7331"],
      os: "darwin",
      arch: "arm64",
      version: "v0.1.0",
      paired_at: 1700000000,
    });
    const merged = await peerStore.upsert({
      machine_id: "m_mac",
      name: "MacBook Pro",
      machine_pubkey: peerPub,
      addresses: ["100.64.0.10:7331", "192.168.1.20:7331"],
      os: "darwin",
      arch: "arm64",
      version: "v0.1.1",
      paired_at: 1700000100,
    });

    expect(merged).toHaveLength(1);
    expect(merged[0].addresses).toEqual(["100.64.0.10:7331", "192.168.1.20:7331"]);
    expect(merged[0].version).toBe("v0.1.1");
    expect(await peerStore.remove("m_mac")).toEqual([]);
  });

  it("classifies LAN, Tailscale, and direct addresses", () => {
    expect(classifyPeerChannel("192.168.1.12:7331")).toBe("lan");
    expect(classifyPeerChannel("10.0.0.5:7331")).toBe("lan");
    expect(classifyPeerChannel("172.20.1.8:7331")).toBe("lan");
    expect(classifyPeerChannel("100.64.0.10:7331")).toBe("tailscale");
    expect(classifyPeerChannel("devbox.tailnet.ts.net:7331")).toBe("tailscale");
    expect(classifyPeerChannel("[fd7a:115c:a1e0::1]:7331")).toBe("tailscale");
    expect(classifyPeerChannel("203.0.113.5:7331")).toBe("direct");
  });
});

describe("PeerPairingService (QR pinned + manual channel-bound)", () => {
  it("pairs via hydra://pair QR with Ed25519 pubkey pinning and address failover", async () => {
    const { store } = makeMemorySecureStore();
    const identity = await loadOrCreateControllerIdentity({
      secureStore: store,
      randomBytes: makeDeterministicRng(15),
    });
    const hostPub = Ed25519ControllerSigner.generate({
      randomBytes: makeDeterministicRng(21),
    }).getPublicKeyBase64();

    const qrUri = buildPeerPairingURI({
      version: 1,
      code: "482917",
      machine_id: "m_linux_gpu",
      machine_pubkey: hostPub,
      name: "Linux GPU",
      addresses: ["192.168.1.99:7331", "100.64.0.22:7331"],
    });

    const native = new MockNativePeerTransport();
    native.peerPairHandler = async (addr, _body, expectedPubKey) => {
      expect(expectedPubKey).toBe(hostPub);
      if (addr === "192.168.1.99:7331") {
        throw new Error("connect timed out");
      }
      return {
        status: 200,
        certPubKeyB64: hostPub,
        body: JSON.stringify({
          machine_id: "m_linux_gpu",
          name: "Linux GPU",
          machine_pubkey: hostPub,
          os: "linux",
          arch: "amd64",
          version: "v0.1.0",
          mode: "control",
        }),
      };
    };

    const svc = new PeerPairingService(native);
    const paired = await svc.pairWithQrUri(qrUri, identity);
    expect(paired.machine_id).toBe("m_linux_gpu");
    expect(paired.machine_pubkey).toBe(hostPub);
    // Successful Tailscale address moves to front; LAN address preserved as fallback.
    expect(paired.addresses).toEqual(["100.64.0.22:7331", "192.168.1.99:7331"]);
    expect(native.peerPairCalls).toHaveLength(2);
  });

  it("rejects manual pairing when TLS cert pubkey fails channel binding against JSON body", async () => {
    const { store } = makeMemorySecureStore();
    const identity = await loadOrCreateControllerIdentity({
      secureStore: store,
      randomBytes: makeDeterministicRng(31),
    });
    const certPub = Ed25519ControllerSigner.generate({
      randomBytes: makeDeterministicRng(41),
    }).getPublicKeyBase64();
    const bodyPub = Ed25519ControllerSigner.generate({
      randomBytes: makeDeterministicRng(51),
    }).getPublicKeyBase64();

    const native = new MockNativePeerTransport();
    native.peerPairHandler = async () => ({
      status: 200,
      certPubKeyB64: certPub,
      body: JSON.stringify({
        machine_id: "m_spoof",
        name: "Spoof",
        machine_pubkey: bodyPub,
        os: "linux",
      }),
    });

    const svc = new PeerPairingService(native);
    await expect(svc.pairManually("100.64.0.55", "123 456", identity)).rejects.toMatchObject({
      name: "PeerPairingError",
      code: "ERR_PUBKEY_MISMATCH",
    });
    expect(native.peerPairCalls[0].address).toBe("100.64.0.55:7331");
  });

  it("maps pairing errors and normalizes addresses/codes", async () => {
    expect(normalizeManualAddress("macbook.tail.ts.net")).toBe("macbook.tail.ts.net:7331");
    expect(normalizeManualAddress("100.64.0.2:8443")).toBe("100.64.0.2:8443");
    expect(sanitizeSixDigitCode("482 917abc")).toBe("482917");

    const { store } = makeMemorySecureStore();
    const identity = await loadOrCreateControllerIdentity({
      secureStore: store,
      randomBytes: makeDeterministicRng(61),
    });
    const native = new MockNativePeerTransport();
    native.peerPairHandler = async () => ({
      status: 429,
      certPubKeyB64: identity.publicKeyBase64,
      body: JSON.stringify({ code: "ERR_PAIRING_LOCKED", error: "locked" }),
    });

    const svc = new PeerPairingService(native);
    let caught: unknown;
    try {
      await svc.pairManually("100.64.0.2", "111222", identity);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PeerPairingError);
    expect((caught as PeerPairingError).code).toBe("ERR_PAIRING_LOCKED");

    // probePeerInfo rejects malformed JSON and missing machine_pubkey safely.
    native.peerInfoHandler = async () => ({
      status: 200,
      certPubKeyB64: identity.publicKeyBase64,
      body: "{bad json",
    });
    await expect(svc.probePeerInfo("100.64.0.2")).rejects.toMatchObject({
      name: "PeerPairingError",
      code: "ERR_INVALID_RESPONSE",
    });

    native.peerInfoHandler = async () => ({
      status: 200,
      certPubKeyB64: identity.publicKeyBase64,
      body: JSON.stringify({ machine_id: "m1" }),
    });
    await expect(svc.probePeerInfo("100.64.0.2")).rejects.toMatchObject({
      name: "PeerPairingError",
      code: "ERR_INVALID_RESPONSE",
    });
  });
});

describe("Native WebSocket bridge + DirectPeerClient + PeerConnectionManager", () => {
  it("completes mutual Ed25519 handshake, RPC, binary HYB1 delivery, and live snapshot updates", async () => {
    const { store } = makeMemorySecureStore();
    const identity = await loadOrCreateControllerIdentity({
      secureStore: store,
      randomBytes: makeDeterministicRng(71),
    });
    const peerPub = Ed25519ControllerSigner.generate({
      randomBytes: makeDeterministicRng(81),
    }).getPublicKeyBase64();

    const native = new MockNativePeerTransport();
    let activeSocketId = "";

    native.onWsConnect = (socketId) => {
      activeSocketId = socketId;
      queueMicrotask(() => {
        native.emit("onWebSocketOpen", { socketId });
        const challenge: WireFrame = {
          type: FrameTypeAuthChallenge,
          payload: {
            machine_id: "m_host_1",
            nonce: "nonce-xyz",
            timestamp: Math.floor(Date.now() / 1000),
          },
        };
        native.emit("onWebSocketMessage", {
          socketId,
          isBinary: false,
          data: JSON.stringify(challenge),
        });
      });
    };

    native.onWsSendText = (socketId, text) => {
      const frame = JSON.parse(text) as WireFrame;
      if (frame.type === FrameTypeAuthResponse) {
        const authOk: WireFrame = {
          type: FrameTypeAuthOK,
          payload: {
            machine_id: "m_host_1",
            machine_name: "Studio Mac",
            mode: "control",
            version: "v0.1.0",
          },
        };
        queueMicrotask(() => {
          native.emit("onWebSocketMessage", {
            socketId,
            isBinary: false,
            data: JSON.stringify(authOk),
          });
        });
      } else if (frame.type === FrameTypeRPCRequest && frame.action === ActionListSessions) {
        const rpcResp: WireFrame = {
          type: FrameTypeRPCResponse,
          id: frame.id,
          action: frame.action,
          payload: { sessions: [] },
        };
        queueMicrotask(() => {
          native.emit("onWebSocketMessage", {
            socketId,
            isBinary: false,
            data: JSON.stringify(rpcResp),
          });
        });
      }
    };

    const wsFactory = createNativePeerWebSocketFactory(native);
    const mgr = new PeerConnectionManager(identity, wsFactory);
    const latestSnapshots: Array<Record<string, unknown>> = [];
    mgr.subscribe((snaps) => {
      latestSnapshots.push(snaps);
    });

    mgr.syncPeers([
      {
        machine_id: "m_host_1",
        name: "Studio Mac",
        machine_pubkey: peerPub,
        addresses: ["100.64.0.10:7331"],
        os: "darwin",
        arch: "arm64",
        version: "v0.1.0",
        paired_at: 1700000000,
      },
    ]);

    // Flush microtasks for handshake.
    await new Promise((r) => setTimeout(r, 20));

    const snap = mgr.getSnapshots()["m_host_1"];
    expect(snap.connectionState).toBe("connected");
    expect(snap.channelKind).toBe("tailscale");
    expect(snap.activeAddress).toBe("100.64.0.10:7331");
    expect(native.wsConnectCalls[0].expectedPubKeyB64).toBe(peerPub);

    const client = mgr.getClient("m_host_1")!;
    const rpcRes = await client.rpc<{ sessions: unknown[] }>(ActionListSessions, {});
    expect(rpcRes.sessions).toEqual([]);

    // Verify HYB1 binary frame pass-through from native base64 event.
    const binaryFrames: Uint8Array[] = [];
    client.onBinaryFrame((decoded) => {
      binaryFrames.push(decoded.body);
    });
    const hyb1Bytes = encodeRawFileFrame(
      {
        id: "req-bin-1",
        path: "preview.png",
        mime_type: "image/png",
        size: 5,
        etag: "e1",
      },
      new Uint8Array([137, 80, 78, 71, 13])
    );
    native.emit("onWebSocketMessage", {
      socketId: activeSocketId,
      isBinary: true,
      data: encodeBase64(hyb1Bytes),
    });
    expect(binaryFrames).toHaveLength(1);
    expect(Array.from(binaryFrames[0])).toEqual([137, 80, 78, 71, 13]);

    mgr.dispose();
    wsFactory.dispose();
    expect(Object.keys(mgr.getSnapshots())).toHaveLength(0);
    // All 4 native WebSocket event listeners must be cleanly detached after dispose().
    expect(native.listeners.get("onWebSocketOpen")?.size ?? 0).toBe(0);
    expect(native.listeners.get("onWebSocketMessage")?.size ?? 0).toBe(0);
    expect(native.listeners.get("onWebSocketError")?.size ?? 0).toBe(0);
    expect(native.listeners.get("onWebSocketClose")?.size ?? 0).toBe(0);
  });
});

describe("MobileMdnsBrowser lifecycle", () => {
  it("tracks discovered and lost LAN peers, rejects untrusted addresses, syncs native stop, and releases on stop", async () => {
    const native = new MockNativePeerTransport();
    const browser = new MobileMdnsBrowser(native);
    const updates: number[] = [];
    const onStopped = vi.fn();

    await browser.start({
      onPeersChange: (list) => updates.push(list.length),
      onStopped,
      onError: vi.fn(),
    });
    expect(native.mdnsStarted).toBe(true);
    expect(browser.isScanning()).toBe(true);

    // Malformed/untrusted LAN mDNS address must be ignored.
    native.emit("onMdnsPeerFound", {
      serviceName: "hydra-evil",
      machineId: "m_evil",
      name: "Evil Host",
      os: "linux",
      arch: "amd64",
      version: "v0.1.0",
      port: 7331,
      address: "https://evil.example/ws?foo=bar",
    });
    expect(updates).toEqual([0]);

    native.emit("onMdnsPeerFound", {
      serviceName: "hydra-mac",
      machineId: "m_mac",
      name: "Cory MacBook",
      os: "darwin",
      arch: "arm64",
      version: "v0.1.0",
      port: 7331,
      address: "192.168.1.44:7331",
    });
    native.emit("onMdnsPeerLost", { serviceName: "hydra-mac" });

    expect(updates).toEqual([0, 1, 0]);

    // Simulate native watchdog stopping discovery; UI callback must fire and subscriptions detach.
    native.emit("onMdnsDiscoveryStopped", {});
    expect(browser.isScanning()).toBe(false);
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(native.listeners.get("onMdnsPeerFound")?.size ?? 0).toBe(0);

    browser.stop();
    expect(native.mdnsStarted).toBe(false);
    expect(native.mdnsStopCount).toBeGreaterThanOrEqual(1);
  });
});
