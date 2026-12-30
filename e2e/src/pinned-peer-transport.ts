import crypto from "node:crypto";
import tls from "node:tls";
import type {
  PeerWebSocketCloseEvent,
  PeerWebSocketConnectParams,
  PeerWebSocketFactory,
  PeerWebSocketLike,
  PeerWebSocketMessageEvent,
} from "../../packages/protocol-ts/src/p2p.js";

// Fixed 12-byte RFC 8410 DER prefix for Ed25519 SubjectPublicKeyInfo:
// SEQUENCE (42) { SEQUENCE (5) { OID 1.3.101.112 }, BIT STRING (33, 0 unused bits) }
const ED25519_SPKI_PREFIX = Buffer.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const ED25519_SPKI_TOTAL_BYTES = 44;
const ED25519_PUBKEY_BYTES = 32;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface VerifiedPeerCertInfo {
  pubKeyB64: string;
  serialNumber: string;
  fingerprint256: string;
}

export class PeerTLSPinningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeerTLSPinningError";
  }
}

function splitHostPort(address: string): { host: string; port: number } {
  const trimmed = address.trim();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ":") {
      throw new Error(`Invalid bracketed peer address: ${address}`);
    }
    const host = trimmed.slice(1, closeIdx);
    const port = Number(trimmed.slice(closeIdx + 2));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid peer port in address: ${address}`);
    }
    return { host, port };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) {
    throw new Error(`Invalid peer address: ${address}`);
  }
  const host = trimmed.slice(0, colonIdx);
  const port = Number(trimmed.slice(colonIdx + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid peer port in address: ${address}`);
  }
  return { host, port };
}

/**
 * Verifies the leaf TLS certificate using the exact same Ed25519 SPKI pinning
 * invariants enforced by Go (`internal/discovery/tls.go`) and Android Kotlin
 * (`Ed25519CertVerifier.kt`):
 * 1. Certificate present & valid within [NotBefore, NotAfter]
 * 2. SubjectPublicKeyInfo is exact 44-byte RFC 8410 Ed25519 DER
 * 3. Cryptographic self-signature over TBS verifies against the leaf Ed25519 key
 * 4. Extracted 32-byte raw Ed25519 pubkey matches `expectedPubKeyB64` in constant time
 */
export function verifyPinnedEd25519LeafCert(
  peerCert: tls.DetailedPeerCertificate | null | undefined,
  expectedPubKeyB64: string,
): VerifiedPeerCertInfo {
  const expectedPub = Buffer.from(expectedPubKeyB64.trim(), "base64");
  if (
    expectedPub.length !== ED25519_PUBKEY_BYTES ||
    expectedPub.toString("base64") !== expectedPubKeyB64.trim()
  ) {
    throw new PeerTLSPinningError("Invalid expected Ed25519 public key encoding");
  }
  if (!peerCert || !peerCert.raw || peerCert.raw.length === 0) {
    throw new PeerTLSPinningError("Peer presented no TLS leaf certificate");
  }

  const x509 = new crypto.X509Certificate(peerCert.raw);
  const now = Date.now();
  const notBefore = Date.parse(x509.validFrom);
  const notAfter = Date.parse(x509.validTo);
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter) || now < notBefore || now > notAfter) {
    throw new PeerTLSPinningError("Peer TLS certificate is expired or not yet valid");
  }

  if (x509.publicKey.asymmetricKeyType !== "ed25519") {
    throw new PeerTLSPinningError(
      `Peer TLS certificate key type is not Ed25519 (got ${x509.publicKey.asymmetricKeyType ?? "unknown"})`,
    );
  }

  const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
  if (
    spkiDer.length !== ED25519_SPKI_TOTAL_BYTES ||
    !crypto.timingSafeEqual(spkiDer.subarray(0, ED25519_SPKI_PREFIX.length), ED25519_SPKI_PREFIX)
  ) {
    throw new PeerTLSPinningError("Peer TLS certificate SPKI does not match RFC 8410 Ed25519");
  }

  if (!x509.verify(x509.publicKey)) {
    throw new PeerTLSPinningError("Peer TLS certificate Ed25519 self-signature is invalid");
  }

  const rawPub = spkiDer.subarray(ED25519_SPKI_PREFIX.length, ED25519_SPKI_TOTAL_BYTES);
  if (!crypto.timingSafeEqual(rawPub, expectedPub)) {
    throw new PeerTLSPinningError("Peer TLS certificate Ed25519 public key mismatch (MITM blocked)");
  }

  return {
    pubKeyB64: rawPub.toString("base64"),
    serialNumber: x509.serialNumber,
    fingerprint256: x509.fingerprint256,
  };
}

/**
 * Establishes a TLS 1.3 connection and verifies the leaf Ed25519 SPKI pin
 * strictly BEFORE returning the socket so zero application bytes can ever be
 * transmitted to an unverified peer.
 */
export async function connectPinnedTLS(
  address: string,
  expectedMachinePubKey: string,
  timeoutMs = 10_000,
): Promise<{ socket: tls.TLSSocket; cert: VerifiedPeerCertInfo; tlsProtocol: string }> {
  const { host, port } = splitHostPort(address);
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      rejectUnauthorized: false, // CA verification intentionally replaced by Ed25519 SPKI pinning.
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Pinned TLS handshake to ${address} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.once("error", fail);
    socket.once("close", () => {
      fail(new Error(`TLS socket closed before handshake completed (${address})`));
    });
    socket.once("secureConnect", () => {
      if (settled) return;
      try {
        const proto = socket.getProtocol() ?? "";
        if (proto !== "TLSv1.3") {
          throw new PeerTLSPinningError(`Expected TLSv1.3, negotiated ${proto || "none"}`);
        }
        const cert = verifyPinnedEd25519LeafCert(
          socket.getPeerCertificate(true),
          expectedMachinePubKey,
        );
        settled = true;
        clearTimeout(timer);
        socket.removeListener("error", fail);
        resolve({ socket, cert, tlsProtocol: proto });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

function decodeChunkedHTTPBody(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf("\r\n", offset);
    if (lineEnd < 0) break;
    const sizeHex = raw.subarray(offset, lineEnd).toString("ascii").split(";")[0]!.trim();
    const chunkSize = parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkSize) || chunkSize < 0) {
      throw new Error(`Invalid HTTP chunk size: ${sizeHex}`);
    }
    offset = lineEnd + 2;
    if (chunkSize === 0) break;
    parts.push(raw.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
  return Buffer.concat(parts);
}

/**
 * Executes an HTTPS POST with JSON body over a pre-verified TLS 1.3 Ed25519
 * SPKI-pinned socket. Zero HTTP headers or payload bytes are written unless
 * the server's leaf certificate matches `expectedMachinePubKey`.
 */
export async function pinnedPostJSON<TResp = unknown>(params: {
  address: string;
  path: string;
  expectedMachinePubKey: string;
  body: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; body: TResp; cert: VerifiedPeerCertInfo; tlsProtocol: string }> {
  const timeoutMs = params.timeoutMs ?? 10_000;
  const { socket, cert, tlsProtocol } = await connectPinnedTLS(
    params.address,
    params.expectedMachinePubKey,
    timeoutMs,
  );
  const payload = Buffer.from(JSON.stringify(params.body), "utf8");
  const requestHead =
    `POST ${params.path} HTTP/1.1\r\n` +
    `Host: ${params.address}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${payload.length}\r\n` +
    `Connection: close\r\n\r\n`;

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Pinned POST ${params.path} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", finishErr);
    socket.once("close", () => {
      finishErr(new Error(`Pinned POST ${params.path} closed before response completed`));
    });
    socket.once("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const raw = Buffer.concat(chunks);
        const headerEnd = raw.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          throw new Error("Malformed HTTP response (missing header terminator)");
        }
        const headerText = raw.subarray(0, headerEnd).toString("latin1");
        const headerLines = headerText.split("\r\n");
        const statusMatch = /^HTTP\/1\.\d\s+(\d{3})/.exec(headerLines[0] ?? "");
        if (!statusMatch) {
          throw new Error(`Malformed HTTP status line: ${headerLines[0] ?? ""}`);
        }
        const status = Number(statusMatch[1]);
        const headers = new Map<string, string>();
        for (let i = 1; i < headerLines.length; i++) {
          const colon = headerLines[i]!.indexOf(":");
          if (colon > 0) {
            headers.set(
              headerLines[i]!.slice(0, colon).trim().toLowerCase(),
              headerLines[i]!.slice(colon + 1).trim(),
            );
          }
        }
        let bodyBuf: Buffer = raw.subarray(headerEnd + 4);
        if ((headers.get("transfer-encoding") ?? "").toLowerCase().includes("chunked")) {
          bodyBuf = decodeChunkedHTTPBody(bodyBuf);
        }
        const text = bodyBuf.toString("utf8");
        const parsed = (text ? JSON.parse(text) : null) as TResp;
        resolve({ status, body: parsed, cert, tlsProtocol });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      } finally {
        socket.destroy();
      }
    });

    socket.write(Buffer.concat([Buffer.from(requestHead, "latin1"), payload]));
  });
}

function encodeClientWSFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2 + 4; // FIN+opcode, MASK+len, 4-byte mask key
  if (len >= 126 && len <= 65535) {
    headerLen += 2;
  } else if (len > 65535) {
    headerLen += 8;
  }
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 65535) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  const mask = crypto.randomBytes(4);
  mask.copy(out, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    out[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

class PinnedNodePeerWebSocket implements PeerWebSocketLike {
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onmessage: ((event: PeerWebSocketMessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: PeerWebSocketCloseEvent) => void) | null = null;

  private socket: tls.TLSSocket | null = null;
  private closed = false;
  private rxBuf: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragParts: Buffer[] = [];

  constructor(
    params: PeerWebSocketConnectParams,
    opts?: {
      handshakeTimeoutMs?: number;
      onVerifiedCert?: (cert: VerifiedPeerCertInfo, address: string) => void;
      onPinError?: (err: Error, address: string) => void;
    },
  ) {
    void this.start(params, opts);
  }

  private async start(
    params: PeerWebSocketConnectParams,
    opts?: {
      handshakeTimeoutMs?: number;
      onVerifiedCert?: (cert: VerifiedPeerCertInfo, address: string) => void;
      onPinError?: (err: Error, address: string) => void;
    },
  ): Promise<void> {
    const handshakeTimeoutMs = opts?.handshakeTimeoutMs ?? 10_000;
    let tlsRes: { socket: tls.TLSSocket; cert: VerifiedPeerCertInfo; tlsProtocol: string };
    try {
      tlsRes = await connectPinnedTLS(
        params.address,
        params.expectedMachinePubKey,
        handshakeTimeoutMs,
      );
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (e instanceof PeerTLSPinningError) {
        opts?.onPinError?.(e, params.address);
      }
      this.emitErrorAndClose(e, 1006, e.message);
      return;
    }

    if (this.closed) {
      tlsRes.socket.destroy();
      return;
    }
    this.socket = tlsRes.socket;
    opts?.onVerifiedCert?.(tlsRes.cert, params.address);

    const parsedUrl = new URL(params.url);
    const reqPath = `${parsedUrl.pathname || "/ws/peer"}${parsedUrl.search}`;
    const wsKey = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto
      .createHash("sha1")
      .update(wsKey + WS_GUID, "ascii")
      .digest("base64");

    const upgradeReq =
      `GET ${reqPath} HTTP/1.1\r\n` +
      `Host: ${params.address}\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${wsKey}\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`;

    let upgraded = false;
    let upgradeBuf: Buffer = Buffer.alloc(0);

    tlsRes.socket.on("error", (err: Error) => {
      this.emitErrorAndClose(err, 1006, err.message);
    });
    tlsRes.socket.on("close", () => {
      this.finalizeClose(1006, "socket closed");
    });
    tlsRes.socket.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      if (!upgraded) {
        upgradeBuf = Buffer.concat([upgradeBuf, chunk]);
        const headerEnd = upgradeBuf.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          if (upgradeBuf.length > 16 * 1024) {
            this.emitErrorAndClose(new Error("WebSocket upgrade header too large"), 1002, "header too large");
          }
          return;
        }
        const headerText = upgradeBuf.subarray(0, headerEnd).toString("latin1");
        const lines = headerText.split("\r\n");
        if (!/^HTTP\/1\.1\s+101\b/.test(lines[0] ?? "")) {
          this.emitErrorAndClose(
            new Error(`WebSocket upgrade rejected: ${lines[0] ?? "empty response"}`),
            1006,
            "upgrade rejected",
          );
          return;
        }
        let acceptVal = "";
        for (let i = 1; i < lines.length; i++) {
          const colon = lines[i]!.indexOf(":");
          if (colon > 0 && lines[i]!.slice(0, colon).trim().toLowerCase() === "sec-websocket-accept") {
            acceptVal = lines[i]!.slice(colon + 1).trim();
          }
        }
        if (acceptVal !== expectedAccept) {
          this.emitErrorAndClose(new Error("Sec-WebSocket-Accept mismatch"), 1002, "bad accept");
          return;
        }

        upgraded = true;
        this.readyState = 1; // OPEN
        const leftover = upgradeBuf.subarray(headerEnd + 4);
        upgradeBuf = Buffer.alloc(0);
        this.onopen?.();
        if (leftover.length > 0 && !this.closed) {
          this.onFrameBytes(leftover);
        }
        return;
      }

      this.onFrameBytes(chunk);
    });

    tlsRes.socket.write(upgradeReq, "latin1");
  }

  private onFrameBytes(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);

    while (this.rxBuf.length >= 2 && !this.closed) {
      const b0 = this.rxBuf[0]!;
      const b1 = this.rxBuf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < offset + 2) return;
        payloadLen = this.rxBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < offset + 8) return;
        const bigLen = this.rxBuf.readBigUInt64BE(offset);
        if (bigLen > BigInt(64 * 1024 * 1024)) {
          this.emitErrorAndClose(new Error("WebSocket frame exceeds 64 MiB safety cap"), 1009, "frame too big");
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      let maskKey: Buffer | null = null;
      if (masked) {
        if (this.rxBuf.length < offset + 4) return;
        maskKey = this.rxBuf.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this.rxBuf.length < offset + payloadLen) return;
      const payload = Buffer.from(this.rxBuf.subarray(offset, offset + payloadLen));
      this.rxBuf = this.rxBuf.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ maskKey[i & 3]!;
        }
      }

      // Control frames (may arrive interleaved inside fragmented data messages).
      if (opcode === 0x9) {
        // Ping -> Pong
        if (this.socket && this.readyState === 1) {
          this.socket.write(encodeClientWSFrame(0xa, payload));
        }
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x8) {
        // Close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (this.socket && this.readyState === 1) {
          try {
            this.socket.write(encodeClientWSFrame(0x8, payload.subarray(0, 2)));
          } catch {
            // Ignore write error on remote close.
          }
        }
        this.finalizeClose(code, reason);
        return;
      }

      // Data frames (text 0x1, binary 0x2, continuation 0x0).
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.deliverMessage(opcode, payload);
        } else {
          this.fragOpcode = opcode;
          this.fragParts = [payload];
        }
      } else if (opcode === 0x0 && this.fragOpcode !== null) {
        this.fragParts.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragParts);
          const op = this.fragOpcode;
          this.fragOpcode = null;
          this.fragParts = [];
          this.deliverMessage(op, full);
        }
      }
    }
  }

  private deliverMessage(opcode: number, payload: Buffer): void {
    if (this.closed) return;
    if (opcode === 0x1) {
      this.onmessage?.({ data: payload.toString("utf8") });
    } else if (opcode === 0x2) {
      this.onmessage?.({ data: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength) });
    }
  }

  send(data: string | Uint8Array): void {
    if (this.closed || !this.socket || this.readyState !== 1) {
      throw new Error("Pinned WebSocket is not open");
    }
    const frame =
      typeof data === "string"
        ? encodeClientWSFrame(0x1, Buffer.from(data, "utf8"))
        : encodeClientWSFrame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    this.socket.write(frame);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    if (this.socket && this.readyState === 1) {
      const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      try {
        this.socket.write(encodeClientWSFrame(0x8, body));
      } catch {
        // Ignore write error during teardown.
      }
    }
    this.finalizeClose(code, reason);
  }

  private emitErrorAndClose(err: Error, code: number, reason: string): void {
    if (this.closed) return;
    this.onerror?.(err);
    this.finalizeClose(code, reason);
  }

  private finalizeClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      sock.removeAllListeners();
      sock.destroy();
    }
    this.onclose?.({ code, reason });
  }
}

export function createPinnedNodeWebSocketFactory(opts?: {
  handshakeTimeoutMs?: number;
  onVerifiedCert?: (cert: VerifiedPeerCertInfo, address: string) => void;
  onPinError?: (err: Error, address: string) => void;
}): PeerWebSocketFactory {
  return (params) => new PinnedNodePeerWebSocket(params, opts);
}
