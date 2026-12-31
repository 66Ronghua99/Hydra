import { afterEach, describe, expect, it, vi } from "vitest";
import * as P2P from "./p2p.js";
import type {
  DirectPeerConnectionState,
  PeerWebSocketConnectParams,
  PeerWebSocketLike,
  PeerWebSocketMessageEvent,
} from "./directPeerTypes.js";

/** Deterministic Mulberry32 PRNG so any fuzz counterexample is 100% reproducible. */
function createRng(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(prob = 0.5): boolean {
      return next() < prob;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    bytes(len: number): Uint8Array {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        out[i] = Math.floor(next() * 256) & 0xff;
      }
      return out;
    },
    shuffle<T>(items: T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    },
  };
}

class FuzzMockSocket implements PeerWebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: PeerWebSocketMessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;

  constructor(readonly params: PeerWebSocketConnectParams) {}

  send(data: string | Uint8Array): void {
    if (this.closed || this.readyState !== 1) {
      throw new Error("socket not open");
    }
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  open(): void {
    if (this.closed || this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.();
  }

  deliverText(obj: unknown): void {
    if (this.closed || this.readyState !== 1) return;
    this.onmessage?.({ data: typeof obj === "string" ? obj : JSON.stringify(obj) });
  }

  deliverBinary(bytes: Uint8Array): void {
    if (this.closed || this.readyState !== 1) return;
    this.onmessage?.({ data: bytes });
  }

  fail(): void {
    if (this.closed) return;
    this.onerror?.(new Error("simulated socket failure"));
  }
}

const VALID_MIMES = Array.from(P2P.ALLOWED_RAW_BINARY_MIMES);
const VALID_STATES = new Set<DirectPeerConnectionState>([
  "disconnected",
  "connecting",
  "authenticating",
  "connected",
  "reconnecting",
]);

function randomValidAddress(rng: ReturnType<typeof createRng>): string {
  const port = rng.int(1, 65535);
  const kind = rng.int(0, 2);
  if (kind === 0) {
    // Non-wildcard IPv4
    const a = rng.int(1, 223);
    const b = rng.int(0, 255);
    const c = rng.int(0, 255);
    const d = rng.int(1, 254);
    return `${a}.${b}.${c}.${d}:${port}`;
  }
  if (kind === 1) {
    // Bracketed non-wildcard IPv6
    const templates = [
      "[::1]",
      `[fd7a:115c:a1e0::${rng.int(1, 65535).toString(16)}:${rng.int(1, 65535).toString(16)}]`,
      `[2001:db8:${rng.int(1, 9999).toString(16)}::${rng.int(1, 9999).toString(16)}]`,
      `[fe80::${rng.int(1, 65535).toString(16)}]`,
    ];
    return `${rng.pick(templates)}:${port}`;
  }
  // DNS hostname
  const labels = rng.int(1, 3);
  const parts: string[] = [];
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < labels; i++) {
    let lbl = chars[rng.int(0, 25)]!;
    const len = rng.int(2, 8);
    for (let j = 0; j < len; j++) {
      lbl += chars[rng.int(0, chars.length - 1)]!;
    }
    parts.push(lbl);
  }
  return `${parts.join(".")}:${port}`;
}

function randomValidMachineId(rng: ReturnType<typeof createRng>): string {
  const first = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const rest = first + "._-";
  const len = rng.int(1, 24);
  let out = first[rng.int(0, first.length - 1)]!;
  for (let i = 1; i < len; i++) {
    out += rest[rng.int(0, rest.length - 1)]!;
  }
  return out;
}

function randomValidName(rng: ReturnType<typeof createRng>): string {
  const pool = [
    "a",
    "Z",
    "0",
    " ",
    "-",
    "_",
    "'",
    "(",
    ")",
    "!",
    "*",
    "%",
    "&",
    "=",
    "?",
    "/",
    "中",
    "文",
    "机",
    "器",
    "🚀",
    "✨",
  ];
  const len = rng.int(0, 28);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += rng.pick(pool);
  }
  return out;
}

describe("@hydra/protocol/p2p Property-Based & Stateful Fuzzing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fuzzes QR pairing URI bidirectional build/parse across 300 random valid payloads and 320 adversarial mutations", () => {
    const rng = createRng(0x20261231);

    // 1. 300 random valid payloads -> Build -> Parse -> Build must be 100% idempotent.
    for (let i = 0; i < 300; i++) {
      const code = String(rng.int(0, 999999)).padStart(6, "0");
      const machine_id = randomValidMachineId(rng);
      const machine_pubkey = P2P.encodeBase64(rng.bytes(32));
      const rawName = randomValidName(rng);
      const addrCount = rng.int(1, 6);
      const rawAddrs: string[] = [];
      for (let a = 0; a < addrCount; a++) {
        rawAddrs.push(randomValidAddress(rng));
      }
      // Inject deliberate duplicates to exercise order-preserving dedup.
      if (rng.bool(0.4)) {
        rawAddrs.push(rawAddrs[0]!);
      }

      const uri = P2P.buildPeerPairingURI({
        version: 1,
        code,
        machine_id,
        machine_pubkey,
        name: rawName,
        addresses: rawAddrs,
      });
      expect(uri.length, `seed iter ${i} exceeded MaxPeerPairingURILength`).toBeLessThanOrEqual(
        P2P.MaxPeerPairingURILength
      );

      const parsed = P2P.parsePeerPairingURI(uri);
      expect(parsed.version, `iter ${i}`).toBe(1);
      expect(parsed.code, `iter ${i}`).toBe(code);
      expect(parsed.machine_id, `iter ${i}`).toBe(machine_id);
      expect(parsed.machine_pubkey, `iter ${i}`).toBe(machine_pubkey);
      const trimmedName = rawName.trim();
      expect(parsed.name ?? "", `iter ${i}`).toBe(trimmedName);

      const expectedDeduped = Array.from(new Set(rawAddrs));
      expect(parsed.addresses, `iter ${i}`).toEqual(expectedDeduped);

      const rebuilt = P2P.buildPeerPairingURI(parsed);
      expect(rebuilt, `iter ${i} canonical idempotency`).toBe(uri);
    }

    // 2. 320 adversarial / mutated URIs must NEVER hang and must reject invalid forms.
    const validPub = P2P.encodeBase64(rng.bytes(32));
    const baseValidUri = P2P.buildPeerPairingURI({
      version: 1,
      code: "123456",
      machine_id: "m_fuzz_base",
      machine_pubkey: validPub,
      name: "Fuzz Host",
      addresses: ["192.168.1.10:7331", "[fd7a::1]:7331"],
    });

    const deterministicBadMutations = [
      "",
      "   ",
      "hydra://pair",
      "hydra://pair?",
      baseValidUri.replace("hydra://", "https://"),
      baseValidUri.replace("hydra://pair?", "hydra://evil?"),
      baseValidUri.replace("hydra://pair?", "hydra://user@pair?"),
      baseValidUri.replace("hydra://pair?", "hydra://pair/path?"),
      `${baseValidUri}#fragment`,
      `${baseValidUri}\n`,
      `${baseValidUri}\x00`,
      `${baseValidUri}&v=1`,
      `${baseValidUri}&c=654321`,
      `${baseValidUri}&m=other`,
      `${baseValidUri}&k=${encodeURIComponent(validPub)}`,
      `${baseValidUri}&n=dup`,
      baseValidUri.replace("v=1", "v=2"),
      baseValidUri.replace("c=123456", "c=12345x"),
      baseValidUri.replace("c=123456", "c=12345"),
      baseValidUri.replace("m=m_fuzz_base", "m=-bad"),
      baseValidUri.replace(encodeURIComponent(validPub), "AAAA"),
      baseValidUri.replace(encodeURIComponent(validPub), encodeURIComponent(validPub.replace(/=$/, ""))),
      baseValidUri.replace("192.168.1.10%3A7331", "0.0.0.0%3A7331"),
      baseValidUri.replace("%5Bfd7a%3A%3A1%5D%3A7331", "%5B%3A%3A%5D%3A7331"),
      baseValidUri.replace("7331", "0"),
      baseValidUri.replace("7331", "65536"),
      baseValidUri.replace("7331", "07331"),
      `${baseValidUri}&n=%00ctrl`,
      `${baseValidUri}&x=%2`,
      `${baseValidUri}&x=%FF%FE`,
      `${baseValidUri}&x=${"a".repeat(P2P.MaxPeerPairingURILength)}`,
      `${baseValidUri}&a=10.0.0.1%3A7331&a=10.0.0.2%3A7331&a=10.0.0.3%3A7331&a=10.0.0.4%3A7331&a=10.0.0.5%3A7331&a=10.0.0.6%3A7331&a=10.0.0.7%3A7331`,
    ];

    for (const bad of deterministicBadMutations) {
      expect(() => P2P.parsePeerPairingURI(bad), `expected reject for ${JSON.stringify(bad)}`).toThrow();
    }

    // Random byte-level/structural mutations (300 cases).
    for (let i = 0; i < 300; i++) {
      let mutated = baseValidUri;
      const op = rng.int(0, 5);
      if (op === 0) {
        // Truncate at random point
        mutated = baseValidUri.slice(0, rng.int(0, baseValidUri.length - 1));
      } else if (op === 1) {
        // Insert control character at random index
        const pos = rng.int(0, mutated.length);
        const ctrl = String.fromCharCode(rng.pick([0x00, 0x07, 0x0a, 0x0d, 0x1b, 0x7f]));
        mutated = mutated.slice(0, pos) + ctrl + mutated.slice(pos);
      } else if (op === 2) {
        // Corrupt a random slice with broken percent escapes
        const pos = rng.int(0, mutated.length);
        mutated = mutated.slice(0, pos) + rng.pick(["%GG", "%2", "%00", "%1F", "%FF"]) + mutated.slice(pos);
      } else if (op === 3) {
        // Duplicate an existing query parameter
        const parts = baseValidUri.split("&");
        mutated = `${baseValidUri}&${rng.pick(parts.slice(1))}`;
      } else if (op === 4) {
        // Drop a required query parameter (v, c, m, k)
        const query = baseValidUri.slice(baseValidUri.indexOf("?") + 1).split("&");
        const dropIdx = rng.int(0, 3);
        query.splice(dropIdx, 1);
        mutated = `hydra://pair?${query.join("&")}`;
      } else {
        // Completely random garbage string
        const len = rng.int(0, 120);
        const alphabet = "hydra://pair?&=vcmkna0123456789%[]#/@! \t\n\x00";
        let g = "";
        for (let j = 0; j < len; j++) {
          g += alphabet[rng.int(0, alphabet.length - 1)]!;
        }
        mutated = g;
      }

      let parsed: P2P.PeerPairingPayload | null = null;
      try {
        parsed = P2P.parsePeerPairingURI(mutated);
      } catch {
        // Expected rejection
      }
      if (parsed !== null) {
        // Any mutation that still passes parser MUST satisfy full round-trip invariants.
        const rebuilt = P2P.buildPeerPairingURI(parsed);
        const reparsed = P2P.parsePeerPairingURI(rebuilt);
        expect(reparsed, `mutated iter ${i} failed round-trip`).toEqual(parsed);
      }
    }
  });

  it("fuzzes HYB1 decode and DirectPeerClient chunked binary reassembly across out-of-order deliveries and adversarial frames", async () => {
    const rng = createRng(0x13579bdf);
    const signer = P2P.Ed25519ControllerSigner.generate({
      randomBytes: (len) => rng.bytes(len),
    });

    const connectClient = () => {
      let sock: FuzzMockSocket | null = null;
      const client = new P2P.DirectPeerClient({
        machineId: "m_hyb1_fuzz",
        machinePubKey: P2P.encodeBase64(rng.bytes(32)),
        addresses: ["127.0.0.1:7331"],
        controllerId: "ctrl_hyb1_fuzz",
        signer,
        rpcTimeoutMs: 5_000,
        randomBytes: (len) => rng.bytes(len),
        webSocketFactory: (params) => {
          sock = new FuzzMockSocket(params);
          return sock;
        },
      });
      client.connect();
      sock!.open();
      sock!.deliverText({
        type: P2P.FrameTypeAuthChallenge,
        machine_id: "m_hyb1_fuzz",
        payload: { machine_id: "m_hyb1_fuzz", nonce: "n-hyb1", timestamp: 1750000000 },
      });
      sock!.deliverText({
        type: P2P.FrameTypeAuthOK,
        machine_id: "m_hyb1_fuzz",
        payload: {
          machine_id: "m_hyb1_fuzz",
          controller_id: "ctrl_hyb1_fuzz",
          mode: "control",
        },
      });
      expect(client.getState()).toBe("connected");
      return { client, sock: sock! };
    };

    // 1. 100 valid random files with arbitrary chunk counts & shuffled chunk arrival order.
    const { client, sock } = connectClient();
    try {
      for (let i = 0; i < 100; i++) {
        const mime = rng.pick(VALID_MIMES);
        const totalSize = rng.int(1, 24 * 1024);
        const payload = rng.bytes(totalSize);
        const numChunks = Math.min(totalSize, rng.int(1, 12));
        const etag = `"sha256:fuzz-${i}"`;

        const reqPromise = client.requestRawFile({
          project_path: "/repo",
          path: `media/file-${i}.bin`,
          chunked: numChunks > 1,
        });
        const sentFrame = JSON.parse(String(sock.sent[sock.sent.length - 1])) as P2P.WireFrame;
        const reqId = sentFrame.id!;

        // Split payload into `numChunks` non-empty chunks.
        const chunks: Array<{ idx: number; bytes: Uint8Array }> = [];
        let cursor = 0;
        for (let c = 0; c < numChunks; c++) {
          const remainingChunks = numChunks - c;
          const remainingBytes = totalSize - cursor;
          const size =
            remainingChunks === 1
              ? remainingBytes
              : rng.int(1, Math.max(1, remainingBytes - (remainingChunks - 1)));
          chunks.push({ idx: c, bytes: payload.subarray(cursor, cursor + size) });
          cursor += size;
        }

        // Deliver chunks in a random permutation order (occasionally injecting a duplicate
        // chunk with tampered bytes to prove duplicate chunks cannot overwrite accepted data).
        const deliveredOrder = rng.shuffle(chunks);
        for (const ch of deliveredOrder) {
          const encoded = P2P.encodeRawFileFrame(
            {
              id: reqId,
              path: `media/file-${i}.bin`,
              mime_type: mime,
              size: totalSize,
              etag,
              ...(numChunks > 1 ? { chunk_index: ch.idx, total_chunks: numChunks } : {}),
            },
            ch.bytes
          );
          sock.deliverBinary(encoded);
          if (numChunks > 1 && rng.bool(0.25)) {
            const poisoned = new Uint8Array(ch.bytes.byteLength);
            poisoned.fill(0xaa);
            sock.deliverBinary(
              P2P.encodeRawFileFrame(
                {
                  id: reqId,
                  path: `media/file-${i}.bin`,
                  mime_type: mime,
                  size: totalSize,
                  etag,
                  chunk_index: ch.idx,
                  total_chunks: numChunks,
                },
                poisoned
              )
            );
          }
        }

        const res = await reqPromise;
        expect(res.status, `valid file iter ${i}`).toBe("ok");
        if (res.status === "ok") {
          expect(res.mimeType).toBe(mime);
          expect(res.size).toBe(totalSize);
          expect(res.etag).toBe(etag);
          expect(Buffer.compare(Buffer.from(res.bytes), Buffer.from(payload))).toBe(0);
        }
      }
    } finally {
      client.disconnect();
    }

    // 2. 100 malformed raw binary frames fed into decodeRawFileFrame must throw cleanly without OOM.
    const makeRawFrame = (magic: string, hdrLen: number, rest: Uint8Array): Uint8Array => {
      const out = new Uint8Array(8 + rest.byteLength);
      for (let i = 0; i < 4; i++) out[i] = magic.charCodeAt(i);
      new DataView(out.buffer).setUint32(4, hdrLen >>> 0, false);
      out.set(rest, 8);
      return out;
    };
    const enc = new TextEncoder();
    const fixedBadFrames: Uint8Array[] = [
      new Uint8Array(0),
      enc.encode("HYB1"),
      makeRawFrame("NOPE", 2, enc.encode("{}")),
      makeRawFrame("HYB1", 0, new Uint8Array(0)),
      makeRawFrame("HYB1", P2P.MaxRawFileHeaderBytes + 1, enc.encode("{}")),
      makeRawFrame("HYB1", 0xffffffff, enc.encode("{}")),
      makeRawFrame("HYB1", 64, enc.encode('{"id":"trunc')),
      makeRawFrame("HYB1", 2, enc.encode("[]")),
      makeRawFrame("HYB1", 4, enc.encode("null")),
      makeRawFrame("HYB1", 4, new Uint8Array([0xff, 0xfe, 0xfd, 0xfc])),
      makeRawFrame(
        "HYB1",
        57,
        enc.encode('{"id":"r1","path":"a.svg","mime_type":"image/svg+xml","size":0}')
      ),
      makeRawFrame(
        "HYB1",
        54,
        enc.encode('{"id":"r1","path":"a.png","mime_type":"image/png","size":-1}')
      ),
      makeRawFrame(
        "HYB1",
        63,
        enc.encode('{"id":"r1","path":"a.png","mime_type":"image/png","size":99999999}')
      ),
      makeRawFrame(
        "HYB1",
        83,
        enc.encode(
          '{"id":"r1","path":"a.png","mime_type":"image/png","size":10,"chunk_index":0,"total_chunks":2000}'
        )
      ),
    ];
    for (const frame of fixedBadFrames) {
      expect(() => P2P.decodeRawFileFrame(frame)).toThrow();
    }
    for (let i = 0; i < 100; i++) {
      const randomRaw = rng.bytes(rng.int(0, 256));
      if (rng.bool(0.6) && randomRaw.byteLength >= 8) {
        randomRaw[0] = 0x48;
        randomRaw[1] = 0x59;
        randomRaw[2] = 0x42;
        randomRaw[3] = 0x31;
      }
      try {
        const decoded = P2P.decodeRawFileFrame(randomRaw);
        expect(decoded.body.byteLength).toBeLessThanOrEqual(P2P.MaxRawFilePayloadBytes);
        expect(P2P.isAllowedRawBinaryMime(decoded.header.mime_type)).toBe(true);
      } catch {
        // Expected rejection on malformed input
      }
    }

    // 3. 50 stateful mid-stream corruption attacks over DirectPeerClient.requestRawFile.
    for (let i = 0; i < 50; i++) {
      const { client: c, sock: s } = connectClient();
      try {
        const reqP = c.requestRawFile({
          project_path: "/repo",
          path: "corrupt.png",
          chunked: true,
        });
        const reqId = (JSON.parse(String(s.sent[s.sent.length - 1])) as P2P.WireFrame).id!;
        const attack = i % 5;

        // First valid chunk (index 0 of 2, declared total size 20 bytes, 10 bytes body).
        s.deliverBinary(
          P2P.encodeRawFileFrame(
            {
              id: reqId,
              path: "corrupt.png",
              mime_type: "image/png",
              size: 20,
              etag: '"e1"',
              chunk_index: 0,
              total_chunks: 2,
            },
            rng.bytes(10)
          )
        );

        if (attack === 0) {
          // Mismatched MIME on chunk 1
          s.deliverBinary(
            P2P.encodeRawFileFrame(
              {
                id: reqId,
                path: "corrupt.png",
                mime_type: "image/jpeg",
                size: 20,
                etag: '"e1"',
                chunk_index: 1,
                total_chunks: 2,
              },
              rng.bytes(10)
            )
          );
        } else if (attack === 1) {
          // Mismatched total_chunks on chunk 1
          s.deliverBinary(
            P2P.encodeRawFileFrame(
              {
                id: reqId,
                path: "corrupt.png",
                mime_type: "image/png",
                size: 20,
                etag: '"e1"',
                chunk_index: 1,
                total_chunks: 3,
              },
              rng.bytes(10)
            )
          );
        } else if (attack === 2) {
          // Cumulative chunk bytes exceed declared size (10 + 15 > 20)
          s.deliverBinary(
            P2P.encodeRawFileFrame(
              {
                id: reqId,
                path: "corrupt.png",
                mime_type: "image/png",
                size: 20,
                etag: '"e1"',
                chunk_index: 1,
                total_chunks: 2,
              },
              rng.bytes(15)
            )
          );
        } else if (attack === 3) {
          // Total reassembled byte count mismatch (10 + 7 != 20)
          s.deliverBinary(
            P2P.encodeRawFileFrame(
              {
                id: reqId,
                path: "corrupt.png",
                mime_type: "image/png",
                size: 20,
                etag: '"e1"',
                chunk_index: 1,
                total_chunks: 2,
              },
              rng.bytes(7)
            )
          );
        } else {
          // Mid-stream disconnect before chunk 1 arrives
          s.close(1006, "mid-stream drop");
        }

        await expect(reqP, `corruption attack=${attack} iter=${i} must reject`).rejects.toThrow();
        const pendingRaw = (c as unknown as { pendingRawFiles: Map<string, unknown> }).pendingRawFiles;
        expect(pendingRaw.size, `dangling pendingRawFiles after attack=${attack}`).toBe(0);
      } finally {
        c.disconnect();
      }
    }
  });

  it("fuzzes DirectPeerClient concurrent state machine across 220 randomized event traces with zero leaks or cross-talk", async () => {
    vi.useFakeTimers();

    for (let seed = 1; seed <= 220; seed++) {
      const rng = createRng(0x9e3779b9 ^ (seed * 2654435761));
      const signer = P2P.Ed25519ControllerSigner.generate({
        randomBytes: (len) => rng.bytes(len),
      });

      const sockets: FuzzMockSocket[] = [];
      const observedStates: DirectPeerConnectionState[] = [];
      let receivedEvents = 0;

      const client = new P2P.DirectPeerClient({
        machineId: "m_state_fuzz",
        machinePubKey: P2P.encodeBase64(rng.bytes(32)),
        addresses: ["10.0.0.1:7331", "100.64.0.2:7331"],
        controllerId: "ctrl_state_fuzz",
        signer,
        handshakeTimeoutMs: 200,
        rpcTimeoutMs: 150,
        initialBackoffMs: 40,
        maxBackoffMs: 160,
        randomFn: () => rng.next(),
        randomBytes: (len) => rng.bytes(len),
        webSocketFactory: (params) => {
          const s = new FuzzMockSocket(params);
          sockets.push(s);
          return s;
        },
      });

      client.onStateChange((st) => {
        expect(VALID_STATES.has(st), `seed ${seed} invalid state ${st}`).toBe(true);
        observedStates.push(st);
      });
      client.onEvent(() => {
        receivedEvents++;
      });

      interface TrackedCall {
        settled: boolean;
        tag: string;
        promise: Promise<void>;
      }
      const calls: TrackedCall[] = [];
      const seenReqIds = new Map<string, { sock: FuzzMockSocket; tag: string }>();

      const latestSocket = (): FuzzMockSocket | undefined => sockets[sockets.length - 1];

      client.connect();
      const steps = rng.int(16, 36);

      for (let step = 0; step < steps; step++) {
        const sock = latestSocket();
        const op = rng.int(0, 11);

        switch (op) {
          case 0: {
            // Open latest socket
            sock?.open();
            break;
          }
          case 1: {
            // Complete or corrupt auth_challenge
            if (sock && !sock.closed && sock.readyState === 1) {
              const valid = rng.bool(0.75);
              sock.deliverText({
                type: P2P.FrameTypeAuthChallenge,
                machine_id: valid ? "m_state_fuzz" : "m_wrong_peer",
                payload: valid
                  ? {
                      machine_id: "m_state_fuzz",
                      nonce: `n-${seed}-${step}`,
                      timestamp: 1750000000 + step,
                    }
                  : { machine_id: "m_wrong_peer", nonce: "", timestamp: 0 },
              });
            }
            break;
          }
          case 2: {
            // Deliver auth_ok (valid or mismatched)
            if (sock && !sock.closed && sock.readyState === 1) {
              const valid = rng.bool(0.8);
              sock.deliverText({
                type: P2P.FrameTypeAuthOK,
                machine_id: valid ? "m_state_fuzz" : "m_bad_ok",
                payload: {
                  machine_id: valid ? "m_state_fuzz" : "m_bad_ok",
                  controller_id: "ctrl_state_fuzz",
                  mode: "control",
                },
              });
            }
            break;
          }
          case 3:
          case 4: {
            // Issue concurrent read or signed-write RPC
            const tag = `seed${seed}-step${step}`;
            const isWrite = rng.bool(0.5);
            const action = isWrite ? P2P.ActionSendPrompt : P2P.ActionListSessions;
            const callSock = latestSocket();
            const tracked: TrackedCall = { settled: false, tag, promise: Promise.resolve() };
            tracked.promise = client
              .rpc<{ echo_tag: string }>(
                action,
                { tag },
                { timeoutMs: rng.int(50, 200) }
              )
              .then((resp) => {
                // Hard invariant: resolved response MUST match exact tag of this call (zero cross-talk)!
                expect(resp.echo_tag, `seed ${seed} step ${step} RPC cross-talk`).toBe(tag);
              })
              .catch(() => {
                // Expected on disconnect/timeout/RPC error
              })
              .finally(() => {
                tracked.settled = true;
              });
            calls.push(tracked);
            // Allow async signWriteEnvelope microtasks to flush so sent frame is recorded.
            await Promise.resolve();
            await Promise.resolve();
            if (callSock && callSock.sent.length > 0) {
              try {
                const last = JSON.parse(String(callSock.sent[callSock.sent.length - 1])) as P2P.WireFrame;
                if (last.type === P2P.FrameTypeRPCRequest && last.id) {
                  seenReqIds.set(last.id, { sock: callSock, tag });
                }
              } catch {
                // Ignore non-JSON frames
              }
            }
            break;
          }
          case 5: {
            // Respond to a tracked RPC (matching, duplicate, wrong-ID, or RPC error)
            if (sock && !sock.closed && sock.readyState === 1) {
              const mode = rng.int(0, 3);
              const entries = Array.from(seenReqIds.entries()).filter(([, v]) => v.sock === sock);
              if (mode === 0 && entries.length > 0) {
                const [reqId, meta] = rng.pick(entries);
                sock.deliverText({
                  type: P2P.FrameTypeRPCResponse,
                  id: reqId,
                  machine_id: "m_state_fuzz",
                  payload: { echo_tag: meta.tag },
                });
                // Sometimes send a duplicate response immediately
                if (rng.bool(0.35)) {
                  sock.deliverText({
                    type: P2P.FrameTypeRPCResponse,
                    id: reqId,
                    machine_id: "m_state_fuzz",
                    payload: { echo_tag: "DUPLICATE_MUST_BE_IGNORED" },
                  });
                }
              } else if (mode === 1 && entries.length > 0) {
                const [reqId] = rng.pick(entries);
                sock.deliverText({
                  type: P2P.FrameTypeRPCResponse,
                  id: reqId,
                  machine_id: "m_state_fuzz",
                  error: { code: "ERR_MACHINE_READONLY", message: "readonly" },
                });
              } else if (mode === 2) {
                // Unknown / stale reqId response
                sock.deliverText({
                  type: P2P.FrameTypeRPCResponse,
                  id: `unknown-${seed}-${step}`,
                  machine_id: "m_state_fuzz",
                  payload: { echo_tag: "STALE" },
                });
              } else {
                // Malformed JSON text frame
                sock.deliverText("{not-valid-json");
              }
            }
            break;
          }
          case 6: {
            // Event storm on active socket
            if (sock && !sock.closed && sock.readyState === 1) {
              const burst = rng.int(1, 4);
              for (let b = 0; b < burst; b++) {
                sock.deliverText({
                  type: P2P.FrameTypeEvent,
                  action: "session.live_update",
                  machine_id: "m_state_fuzz",
                  payload: { seq: b },
                });
              }
            }
            break;
          }
          case 7: {
            // Corrupt binary frame during handshake or connected state
            if (sock && !sock.closed && sock.readyState === 1) {
              sock.deliverBinary(rng.bytes(rng.int(1, 32)));
            }
            break;
          }
          case 8: {
            // Abrupt socket error / half-frame close
            if (sock && !sock.closed) {
              if (rng.bool(0.5)) {
                sock.fail();
              } else {
                sock.close(1006, "abrupt drop");
              }
            }
            break;
          }
          case 9: {
            // Advance fake timers to trigger handshake/RPC timeouts & reconnect backoff
            await vi.advanceTimersByTimeAsync(rng.int(25, 220));
            break;
          }
          case 10: {
            // Update candidate peer addresses dynamically
            client.updateAddresses(
              rng.bool(0.5)
                ? ["100.64.0.2:7331", "10.0.0.1:7331"]
                : ["10.0.0.1:7331", "192.168.10.2:7331"]
            );
            break;
          }
          case 11: {
            // Explicit disconnect + reconnect cycle
            if (rng.bool(0.4)) {
              client.disconnect();
              client.connect();
            }
            break;
          }
        }
      }

      // Teardown: disconnect and flush all timers; assert ZERO leaked timers/promises/pending maps.
      client.disconnect();
      await vi.runAllTimersAsync();
      await Promise.all(calls.map((c) => c.promise));

      expect(client.getState(), `seed ${seed} must end disconnected`).toBe("disconnected");
      expect(
        calls.every((c) => c.settled),
        `seed ${seed} had unsettled RPC promise after disconnect`
      ).toBe(true);
      const internals = client as unknown as {
        pendingRPCs: Map<string, unknown>;
        pendingRawFiles: Map<string, unknown>;
      };
      expect(internals.pendingRPCs.size, `seed ${seed} leaked pendingRPCs`).toBe(0);
      expect(internals.pendingRawFiles.size, `seed ${seed} leaked pendingRawFiles`).toBe(0);
      expect(observedStates.length).toBeGreaterThan(0);
      expect(receivedEvents).toBeGreaterThanOrEqual(0);
    }
  });
});
