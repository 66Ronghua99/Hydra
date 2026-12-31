import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as P2P from "./p2p.js";
import type {
  PeerWebSocketConnectParams,
  PeerWebSocketLike,
  PeerWebSocketMessageEvent,
} from "./directPeerTypes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.resolve(
  __dirname,
  "../../../internal/protocol/testdata/golden_vectors.json"
);

interface GoldenVectors {
  ed25519_test_vector: {
    seed_hex: string;
    public_key_b64: string;
  };
  canonical_write_vectors: Array<{
    name: string;
    envelope: {
      req_id: string;
      machine_id: string;
      action: string;
      issued_at: number;
      nonce: string;
      payload: unknown;
    };
    expected_canonical_json: string;
    expected_ed25519_sig_b64: string;
  }>;
}

const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf8")) as GoldenVectors;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function makeDeterministicRng(seed = 1): P2P.RandomBytesProvider {
  let state = seed >>> 0;
  return (len: number) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      out[i] = (state >>> 24) & 0xff;
    }
    return out;
  };
}

class MockPeerWebSocket implements PeerWebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: PeerWebSocketMessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  simulateServerText(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  simulateServerBinary(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }

  simulateTransportError(): void {
    this.onerror?.(new Error("connect failed"));
  }
}

describe("@hydra/protocol/p2p Hermes-safe runtime guarantees", () => {
  it("never statically imports hash-wasm, signer.js, client.js, or browser storage in p2p.ts graph", () => {
    const p2pModules = [
      "p2p.ts",
      "base64.ts",
      "peerQr.ts",
      "peerAuth.ts",
      "p2pSigner.ts",
      "hyb1.ts",
      "writeActions.ts",
      "directPeerTypes.ts",
      "directPeerClient.ts",
      "canonical.ts",
    ];
    for (const file of p2pModules) {
      const rawSrc = fs.readFileSync(path.join(__dirname, file), "utf8");
      const src = rawSrc
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(src, `${file} must not import hash-wasm`).not.toMatch(/from\s+["']hash-wasm["']/);
      expect(src, `${file} must not reference indexedDB`).not.toMatch(/\bindexedDB\b/);
      expect(src, `${file} must not reference window`).not.toMatch(/\bwindow\./);
      expect(src, `${file} must not reference crypto.subtle`).not.toMatch(/crypto\.subtle/);
      expect(src, `${file} must not import browser signer.js`).not.toMatch(/from\s+["']\.\/signer\.js["']/);
      expect(src, `${file} must not import browser client.js`).not.toMatch(/from\s+["']\.\/client\.js["']/);
    }
  });

  it("signs Go golden vectors and peer auth challenges without window, indexedDB, or crypto.subtle", async () => {
    const origCrypto = globalThis.crypto;
    // Simulate React Native Hermes: no window, no indexedDB, no crypto.subtle!
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(typeof (globalThis as Record<string, unknown>).window).toBe("undefined");
      expect(typeof (globalThis as Record<string, unknown>).indexedDB).toBe("undefined");
      expect(globalThis.crypto).toBeUndefined();

      const rng = makeDeterministicRng(42);
      const seedBytes = hexToBytes(golden.ed25519_test_vector.seed_hex);
      const signer = P2P.Ed25519ControllerSigner.fromSeed(seedBytes, {
        randomBytes: rng,
        nowSeconds: () => 1735600000,
      });

      expect(signer.isUnlocked()).toBe(true);
      expect(signer.getPublicKeyBase64()).toBe(golden.ed25519_test_vector.public_key_b64);

      // Verify byte-for-byte match against every Go Ed25519 canonical write golden vector
      for (const vec of golden.canonical_write_vectors) {
        const msg = P2P.canonicalWriteBytes(vec.envelope);
        const sigB64 = signer.signBytesBase64(msg);
        expect(sigB64, `Hermes Ed25519 mismatch on ${vec.name}`).toBe(vec.expected_ed25519_sig_b64);
        expect(P2P.verifyEd25519SignatureBase64(signer.getPublicKeyBase64(), msg, sigB64)).toBe(
          true
        );
      }

      // Verify buildPeerAuthChallengeMessage matches Go PeerAuthChallengeMessage byte-for-byte
      const chalBytes = P2P.buildPeerAuthChallengeMessage(
        "m_mac_studio_01",
        "ctrl_android_01",
        "nonce_abc123",
        1735600000
      );
      expect(new TextDecoder().decode(chalBytes)).toBe(
        "hydra-peer-ws-auth-v1|m_mac_studio_01|ctrl_android_01|nonce_abc123|1735600000"
      );
      const chalSig = signer.signPeerAuthChallenge(
        "m_mac_studio_01",
        "ctrl_android_01",
        "nonce_abc123",
        1735600000
      );
      expect(P2P.verifyEd25519SignatureBase64(signer.getPublicKeyBase64(), chalBytes, chalSig)).toBe(
        true
      );

      // Signed write envelope generated via injected CSPRNG (no crypto.randomUUID / subtle)
      const env = await signer.signWriteEnvelope("m_mac_studio_01", P2P.ActionSendPrompt, {
        text: "hello from android",
      });
      expect(env.req_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(env.nonce).toMatch(/^[0-9a-f]{32}$/);
      expect(env.issued_at).toBe(1735600000);
      const { owner_sig, ...unsigned } = env;
      expect(
        P2P.verifyEd25519SignatureBase64(
          signer.getPublicKeyBase64(),
          P2P.canonicalWriteBytes(unsigned),
          owner_sig
        )
      ).toBe(true);

      // Locking zeroes seed and blocks further signing/export
      await signer.lock();
      expect(signer.isUnlocked()).toBe(false);
      expect(() => signer.exportSeedBase64()).toThrow(/locked/i);
      await expect(
        signer.signWriteEnvelope("m_mac_studio_01", P2P.ActionSendPrompt, {})
      ).rejects.toThrow(/locked/i);
    } finally {
      Object.defineProperty(globalThis, "crypto", {
        value: origCrypto,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe("DirectPeerClient (/ws/peer handshake, RPC, signing, HYB1, failover)", () => {
  it("fails over across addresses, authenticates, multiplexes read+signed-write RPCs, events, and chunked HYB1", async () => {
    const rng = makeDeterministicRng(99);
    const signer = P2P.Ed25519ControllerSigner.generate({
      randomBytes: rng,
      nowSeconds: () => 1735600123,
    });
    const machinePub = P2P.encodeBase64(new Uint8Array(32).fill(7));

    const dialed: Array<{ params: PeerWebSocketConnectParams; ws: MockPeerWebSocket }> = [];
    const client = new P2P.DirectPeerClient({
      machineId: "m_host_a",
      machinePubKey: machinePub,
      addresses: ["100.94.247.66:7331", "192.168.3.33:7331"],
      controllerId: "ctrl_pixel_9",
      signer,
      randomBytes: rng,
      initialBackoffMs: 20,
      maxBackoffMs: 80,
      randomFn: () => 0.5,
      webSocketFactory: (params) => {
        const ws = new MockPeerWebSocket();
        dialed.push({ params, ws });
        return ws;
      },
    });

    const states: P2P.DirectPeerConnectionState[] = [];
    client.onStateChange((st) => states.push(st));

    // 1. Connect -> first address (Tailscale) fails -> immediately fails over to LAN address
    client.connect();
    expect(dialed).toHaveLength(1);
    expect(dialed[0].params.address).toBe("100.94.247.66:7331");
    expect(dialed[0].params.expectedMachinePubKey).toBe(machinePub);
    dialed[0].ws.simulateTransportError();

    expect(dialed).toHaveLength(2);
    expect(dialed[1].params.address).toBe("192.168.3.33:7331");
    const ws = dialed[1].ws;
    ws.simulateOpen();
    expect(client.getState()).toBe("authenticating");

    // 2. 3-frame mutual Ed25519 handshake
    ws.simulateServerText({
      type: P2P.FrameTypeAuthChallenge,
      machine_id: "m_host_a",
      payload: {
        machine_id: "m_host_a",
        nonce: "server_nonce_xyz",
        timestamp: 1735600123,
      },
    });

    expect(ws.sent).toHaveLength(1);
    const authRespFrame = JSON.parse(ws.sent[0] as string) as P2P.WireFrame<P2P.PeerAuthResponse>;
    expect(authRespFrame.type).toBe(P2P.FrameTypeAuthResponse);
    expect(authRespFrame.payload?.controller_id).toBe("ctrl_pixel_9");
    const expectedChalMsg = P2P.buildPeerAuthChallengeMessage(
      "m_host_a",
      "ctrl_pixel_9",
      "server_nonce_xyz",
      1735600123
    );
    expect(
      P2P.verifyEd25519SignatureBase64(
        signer.getPublicKeyBase64(),
        expectedChalMsg,
        authRespFrame.payload!.signature
      )
    ).toBe(true);

    ws.simulateServerText({
      type: P2P.FrameTypeAuthOK,
      machine_id: "m_host_a",
      payload: {
        machine_id: "m_host_a",
        name: "Mac Studio",
        os: "darwin",
        arch: "arm64",
        mode: "control",
      },
    });

    expect(client.getState()).toBe("connected");
    expect(client.getActiveAddress()).toBe("192.168.3.33:7331");
    expect(client.getPeerInfo()?.name).toBe("Mac Studio");

    // 3. Concurrent read RPC (unsigned) + write RPC (auto-signed with valid Ed25519 envelope)
    const readPromise = client.rpc<{ sessions: string[] }>(P2P.ActionListSessions, {});
    const writePromise = client.rpc<{ ok: boolean }>(P2P.ActionSendPrompt, {
      session_id: "s1",
      text: "run tests",
    });

    // Wait a microtask for async signWriteEnvelope to send the second frame
    await Promise.resolve();
    await Promise.resolve();
    expect(ws.sent).toHaveLength(3);

    const readFrame = JSON.parse(ws.sent[1] as string) as P2P.WireFrame;
    const writeFrame = JSON.parse(ws.sent[2] as string) as P2P.WireFrame<P2P.SignedWriteEnvelope>;
    expect(readFrame.action).toBe(P2P.ActionListSessions);
    expect((readFrame.payload as Record<string, unknown>).owner_sig).toBeUndefined();

    expect(writeFrame.action).toBe(P2P.ActionSendPrompt);
    const { owner_sig, ...unsignedWrite } = writeFrame.payload!;
    expect(
      P2P.verifyEd25519SignatureBase64(
        signer.getPublicKeyBase64(),
        P2P.canonicalWriteBytes(unsignedWrite),
        owner_sig
      )
    ).toBe(true);

    // Respond out-of-order to verify UUID multiplexing
    ws.simulateServerText({
      type: P2P.FrameTypeRPCResponse,
      id: writeFrame.id,
      payload: { ok: true },
    });
    ws.simulateServerText({
      type: P2P.FrameTypeRPCResponse,
      id: readFrame.id,
      payload: { sessions: ["s1"] },
    });

    expect(await writePromise).toEqual({ ok: true });
    expect(await readPromise).toEqual({ sessions: ["s1"] });

    // 4. Event subscription
    const events: P2P.WireFrame[] = [];
    client.onEvent((ev) => events.push(ev));
    ws.simulateServerText({
      type: P2P.FrameTypeEvent,
      action: P2P.EventSessionQueueUpdated,
      machine_id: "m_host_a",
      payload: { session_id: "s1" },
    });
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe(P2P.EventSessionQueueUpdated);

    // 5. HYB1 multi-chunk PDF reassembly & 64 MiB alignment
    expect(P2P.MaxRawFilePayloadBytes).toBe(64 * 1024 * 1024);
    expect(P2P.MaxRawFileChunks).toBe(4096);
    const rawPromise = client.requestRawFile({
      project_path: "/repo",
      path: "spec.pdf",
    });
    const rawReqFrame = JSON.parse(ws.sent[3] as string) as P2P.WireFrame;
    const part0 = new TextEncoder().encode("%PDF-1.7\n");
    const part1 = new TextEncoder().encode("%%EOF");
    const totalSize = part0.byteLength + part1.byteLength;

    ws.simulateServerBinary(
      P2P.encodeRawFileFrame(
        {
          id: rawReqFrame.id!,
          path: "spec.pdf",
          mime_type: "application/pdf",
          size: totalSize,
          etag: "sha256:abc",
          chunk_index: 0,
          total_chunks: 2,
        },
        part0
      )
    );
    ws.simulateServerBinary(
      P2P.encodeRawFileFrame(
        {
          id: rawReqFrame.id!,
          path: "spec.pdf",
          mime_type: "application/pdf",
          size: totalSize,
          etag: "sha256:abc",
          chunk_index: 1,
          total_chunks: 2,
        },
        part1
      )
    );

    const rawRes = await rawPromise;
    expect(rawRes.status).toBe("ok");
    if (rawRes.status === "ok") {
      expect(rawRes.mimeType).toBe("application/pdf");
      expect(new TextDecoder().decode(rawRes.bytes)).toBe("%PDF-1.7\n%%EOF");
    }

    // 6. Disallowed HYB1 MIME (SVG) rejected fail-closed by decoder
    const svgHdr = new TextEncoder().encode(
      JSON.stringify({ id: "r1", path: "x.svg", mime_type: "image/svg+xml", size: 5, etag: "e" })
    );
    const fakeSvg = new Uint8Array(8 + svgHdr.byteLength + 5);
    fakeSvg.set([0x48, 0x59, 0x42, 0x31], 0);
    new DataView(fakeSvg.buffer).setUint32(4, svgHdr.byteLength, false);
    fakeSvg.set(svgHdr, 8);
    expect(() => P2P.decodeRawFileFrame(fakeSvg)).toThrow(/Disallowed raw binary mime/i);

    // 7. Reconnect after drop prioritizes lastSuccessAddress ("192.168.3.33:7331") first
    vi.useFakeTimers();
    try {
      ws.close(1006, "network drop");
      expect(client.getState()).toBe("reconnecting");
      await vi.advanceTimersByTimeAsync(25);
      expect(dialed).toHaveLength(3);
      expect(dialed[2].params.address).toBe("192.168.3.33:7331");
    } finally {
      client.disconnect();
      vi.useRealTimers();
    }
    expect(client.getState()).toBe("disconnected");
  });
});
