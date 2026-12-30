import {
  decodeBase64Strict,
  parsePeerPairingURI,
  validatePeerHostPort,
  type PeerInfoResponse,
  type PeerPairRequest,
  type PeerPairResponse,
} from "@hydra/protocol/p2p";
import {
  getHydraPeerTransport,
  type HydraPeerTransportNative,
} from "../../modules/hydra-peer-transport";
import type { MobileControllerIdentity } from "../security/controllerIdentity";
import type { PairedPeerRecord } from "../types/peer";

const DEFAULT_PEER_PORT = 7331;
const PAIRING_CODE_RE = /^[0-9]{6}$/;

export class PeerPairingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PeerPairingError";
    this.code = code;
  }
}

export function normalizeManualAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PeerPairingError("ERR_INVALID_ADDRESS", "Please enter a peer IP or hostname.");
  }
  const hasPort = trimmed.startsWith("[")
    ? /\]:\d+$/.test(trimmed)
    : /:\d+$/.test(trimmed);
  const candidate = hasPort
    ? trimmed
    : trimmed.includes(":") && !trimmed.startsWith("[")
      ? `[${trimmed}]:${DEFAULT_PEER_PORT}`
      : `${trimmed}:${DEFAULT_PEER_PORT}`;
  try {
    return validatePeerHostPort(candidate);
  } catch (err) {
    throw new PeerPairingError(
      "ERR_INVALID_ADDRESS",
      err instanceof Error ? err.message : "Invalid peer address."
    );
  }
}

export function sanitizeSixDigitCode(raw: string): string {
  return raw.replace(/[^0-9]/g, "").slice(0, 6);
}

function constantTimeEqualPubKey(aB64: string, bB64: string): boolean {
  try {
    const a = decodeBase64Strict(aB64.trim());
    const b = decodeBase64Strict(bB64.trim());
    if (a.length !== 32 || b.length !== 32) return false;
    let diff = 0;
    for (let i = 0; i < 32; i++) {
      diff |= a[i] ^ b[i];
    }
    return diff === 0;
  } catch {
    return false;
  }
}

function mapPairHttpFailure(status: number, body: string): PeerPairingError {
  let code = "ERR_PAIR_FAILED";
  let msg = `Pairing failed (HTTP ${status})`;
  try {
    const parsed = JSON.parse(body) as { code?: string; error?: string };
    if (typeof parsed.code === "string" && parsed.code.trim()) {
      code = parsed.code.trim();
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      msg = parsed.error.trim();
    }
  } catch {
    // Keep fallback status message.
  }

  if (code === "ERR_PAIRING_LOCKED") {
    return new PeerPairingError(code, "Too many failed pairing attempts. Please generate a new code on the host.");
  }
  if (code === "ERR_RATE_LIMITED") {
    return new PeerPairingError(code, "Too many requests. Please wait a moment and try again.");
  }
  if (code === "ERR_CODE_EXPIRED" || /expired/i.test(msg)) {
    return new PeerPairingError("ERR_CODE_EXPIRED", "Pairing code has expired. Generate a fresh 6-digit code on the host.");
  }
  if (status === 403 || code === "ERR_UNAUTHORIZED" || code === "ERR_INVALID_CODE") {
    return new PeerPairingError("ERR_INVALID_CODE", "Invalid or expired 6-digit pairing code.");
  }
  return new PeerPairingError(code, msg);
}

function parsePeerPairResponse(body: string): PeerPairResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new PeerPairingError("ERR_INVALID_RESPONSE", "Peer returned malformed JSON during pairing.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PeerPairingError("ERR_INVALID_RESPONSE", "Peer returned unexpected pairing payload.");
  }
  const rec = parsed as Record<string, unknown>;
  const machineId = typeof rec.machine_id === "string" ? rec.machine_id.trim() : "";
  const machinePubKey = typeof rec.machine_pubkey === "string" ? rec.machine_pubkey.trim() : "";
  if (!machineId || !machinePubKey) {
    throw new PeerPairingError("ERR_INVALID_RESPONSE", "Peer response missing machine_id or machine_pubkey.");
  }
  return {
    machine_id: machineId,
    name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : machineId,
    machine_pubkey: machinePubKey,
    os: typeof rec.os === "string" ? rec.os.trim() : "",
    arch: typeof rec.arch === "string" ? rec.arch.trim() : undefined,
    version: typeof rec.version === "string" ? rec.version.trim() : undefined,
    mode: rec.mode === "control" || rec.mode === "readonly" ? rec.mode : undefined,
  };
}

export class PeerPairingService {
  private readonly nativeMod: HydraPeerTransportNative | null;

  constructor(nativeModuleOverride?: HydraPeerTransportNative | null) {
    this.nativeMod =
      nativeModuleOverride !== undefined ? nativeModuleOverride : getHydraPeerTransport();
  }

  async probePeerInfo(address: string, expectedPubKeyB64: string | null = null): Promise<PeerInfoResponse> {
    const mod = this.requireNative();
    const normAddr = normalizeManualAddress(address);
    const res = await mod.peerInfo(normAddr, expectedPubKeyB64, 8_000);
    if (res.status === 404) {
      throw new PeerPairingError(
        "ERR_NOT_DISCOVERABLE",
        "This host is not discoverable. Enable 'Allow Discovery' or pair using a QR code."
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw mapPairHttpFailure(res.status, res.body);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new PeerPairingError(
        "ERR_INVALID_RESPONSE",
        "Peer returned malformed JSON from /peer/info."
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PeerPairingError(
        "ERR_INVALID_RESPONSE",
        "Peer returned unexpected /peer/info payload."
      );
    }
    const info = parsed as Partial<PeerInfoResponse>;
    if (typeof info.machine_pubkey !== "string" || !info.machine_pubkey.trim()) {
      throw new PeerPairingError(
        "ERR_INVALID_RESPONSE",
        "Peer /peer/info response missing machine_pubkey."
      );
    }
    if (!constantTimeEqualPubKey(res.certPubKeyB64, info.machine_pubkey)) {
      throw new PeerPairingError(
        "ERR_PUBKEY_MISMATCH",
        "TLS certificate public key did not match peer identity (channel binding failed)."
      );
    }
    return info as PeerInfoResponse;
  }

  /**
   * Pairs via a `hydra://pair?v=1&...` QR URI. Every candidate LAN/Tailscale address
   * is dialed with strict Ed25519 SPKI TLS 1.3 pinning to `payload.machine_pubkey`.
   */
  async pairWithQrUri(
    rawUri: string,
    identity: MobileControllerIdentity
  ): Promise<PairedPeerRecord> {
    const mod = this.requireNative();
    let payload;
    try {
      payload = parsePeerPairingURI(rawUri);
    } catch (err) {
      throw new PeerPairingError(
        "ERR_INVALID_QR",
        err instanceof Error ? err.message : "Invalid Hydra pairing QR code."
      );
    }

    const reqBody: PeerPairRequest = {
      code: payload.code,
      controller_id: identity.controllerId,
      controller_name: identity.controllerName,
      controller_pubkey: identity.publicKeyBase64,
    };
    const bodyJson = JSON.stringify(reqBody);

    let lastErr: Error | null = null;
    for (const addr of payload.addresses) {
      try {
        const res = await mod.peerPair(addr, bodyJson, payload.machine_pubkey, 10_000);
        if (res.status < 200 || res.status >= 300) {
          throw mapPairHttpFailure(res.status, res.body);
        }
        const pairResp = parsePeerPairResponse(res.body);
        if (
          !constantTimeEqualPubKey(res.certPubKeyB64, payload.machine_pubkey) ||
          !constantTimeEqualPubKey(pairResp.machine_pubkey, payload.machine_pubkey)
        ) {
          throw new PeerPairingError(
            "ERR_PUBKEY_MISMATCH",
            "Peer public key mismatch against QR code (possible MITM)."
          );
        }
        if (pairResp.machine_id !== payload.machine_id) {
          throw new PeerPairingError(
            "ERR_IDENTITY_MISMATCH",
            "Peer machine_id did not match QR code identity."
          );
        }

        // Prioritize the address that succeeded first while retaining all QR fallback addresses.
        const orderedAddresses = [addr, ...payload.addresses.filter((a) => a !== addr)];
        return {
          machine_id: pairResp.machine_id,
          name: pairResp.name || payload.name || pairResp.machine_id,
          machine_pubkey: pairResp.machine_pubkey,
          addresses: orderedAddresses,
          os: pairResp.os,
          arch: pairResp.arch,
          version: pairResp.version,
          mode: pairResp.mode,
          paired_at: Math.floor(Date.now() / 1000),
        };
      } catch (err) {
        if (
          err instanceof PeerPairingError &&
          err.code !== "ERR_PEER_UNREACHABLE" &&
          err.code !== "ERR_PAIR_FAILED"
        ) {
          // Cryptographic mismatch or invalid/locked code fails immediately without trying other addresses.
          throw err;
        }
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw new PeerPairingError(
      "ERR_PEER_UNREACHABLE",
      lastErr?.message || "Could not reach peer on any advertised LAN or Tailscale address."
    );
  }

  /**
   * Pairs via manually entered host:port + 6-digit code.
   * Performs TLS 1.3 Ed25519 self-signed certificate verification and binds the
   * handshake's 32-byte Ed25519 public key to `PeerPairResponse.machine_pubkey`
   * in constant time (channel binding).
   */
  async pairManually(
    address: string,
    rawCode: string,
    identity: MobileControllerIdentity
  ): Promise<PairedPeerRecord> {
    const mod = this.requireNative();
    const normAddr = normalizeManualAddress(address);
    const code = sanitizeSixDigitCode(rawCode);
    if (!PAIRING_CODE_RE.test(code)) {
      throw new PeerPairingError("ERR_INVALID_CODE", "Pairing code must be 6 digits.");
    }

    const reqBody: PeerPairRequest = {
      code,
      controller_id: identity.controllerId,
      controller_name: identity.controllerName,
      controller_pubkey: identity.publicKeyBase64,
    };

    let res;
    try {
      res = await mod.peerPair(normAddr, JSON.stringify(reqBody), null, 10_000);
    } catch (err) {
      throw new PeerPairingError(
        "ERR_PEER_UNREACHABLE",
        err instanceof Error ? err.message : "Unable to connect to peer."
      );
    }

    if (res.status < 200 || res.status >= 300) {
      throw mapPairHttpFailure(res.status, res.body);
    }

    const pairResp = parsePeerPairResponse(res.body);
    if (!constantTimeEqualPubKey(res.certPubKeyB64, pairResp.machine_pubkey)) {
      throw new PeerPairingError(
        "ERR_PUBKEY_MISMATCH",
        "TLS certificate public key did not match peer pairing response (channel binding failed)."
      );
    }

    return {
      machine_id: pairResp.machine_id,
      name: pairResp.name,
      machine_pubkey: pairResp.machine_pubkey,
      addresses: [normAddr],
      os: pairResp.os,
      arch: pairResp.arch,
      version: pairResp.version,
      mode: pairResp.mode,
      paired_at: Math.floor(Date.now() / 1000),
    };
  }

  private requireNative(): HydraPeerTransportNative {
    if (!this.nativeMod) {
      throw new PeerPairingError(
        "ERR_NATIVE_UNAVAILABLE",
        "Native HydraPeerTransport module is unavailable on this platform."
      );
    }
    return this.nativeMod;
  }
}
