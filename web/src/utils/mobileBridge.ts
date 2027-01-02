import {
  HydraAPIError,
  parsePeerPairingURI,
  type HydraClient,
  type KnownPeerRecord,
  type PairPeerRequest,
  type PeerPairingPayload,
} from "@hydra/protocol";
import type { HydraMobileBridge } from "../theme/storage.js";

export type { HydraMobileBridge };

export interface NativeApkInstallResult {
  status: "installer_launched" | "permission_required";
  sha256?: string;
}

declare module "../theme/storage.js" {
  interface HydraMobileBridge {
    isNativeMobile?: boolean;
    scanQR?: () => Promise<string | null>;
    downloadUrl?: (url: string, filename: string) => Promise<boolean> | boolean;
    saveFileBase64?: (
      base64: string,
      filename: string,
      mimeType?: string
    ) => Promise<boolean> | boolean;
    installApkUpdate?: (
      downloadUrl: string,
      expectedSha256: string,
      versionLabel?: string
    ) => Promise<NativeApkInstallResult>;
    getNotificationPermission?: () => Promise<string>;
    requestNotificationPermission?: () => Promise<string>;
    sendNotification?: (payload: {
      title: string;
      body: string;
      tag?: string;
      target?: unknown;
    }) => Promise<boolean>;
  }
}

export interface NativeBackWindow {
  __HYDRA_MOBILE_BRIDGE__?: HydraMobileBridge;
  __HYDRA_MOBILE_BRIDGE_BACK__?: () => boolean;
  __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: (targetJson: unknown) => boolean;
}

declare global {
  interface Window {
    __HYDRA_MOBILE_BRIDGE_BACK__?: () => boolean;
    __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: (targetJson: unknown) => boolean;
  }
}

export type QrPairingErrorKind = "invalid_uri" | "pubkey_mismatch";

export class QrPairingError extends Error {
  readonly kind: QrPairingErrorKind;

  constructor(kind: QrPairingErrorKind, message: string) {
    super(message);
    this.name = "QrPairingError";
    this.kind = kind;
  }
}

export interface PairPeerWithExpectedPubKeyRequest extends PairPeerRequest {
  expected_pubkey?: string;
}

export interface QrPairProgress {
  address: string;
  index: number;
  total: number;
  peerName?: string;
}

export interface QrPairResult {
  peer: KnownPeerRecord;
  payload: PeerPairingPayload;
  matchedAddress: string;
}

const TERMINAL_PAIR_ERROR_CODES = new Set([
  "ERR_INVALID_CODE",
  "ERR_CODE_EXPIRED",
  "ERR_PAIRING_LOCKED",
  "ERR_RATE_LIMITED",
  "ERR_INVALID_ADDRESS",
  "ERR_PUBKEY_MISMATCH",
]);

function getBridgeHost(targetWin?: NativeBackWindow | null): NativeBackWindow | null {
  if (targetWin !== undefined) {
    return targetWin;
  }
  return typeof window !== "undefined" ? window : null;
}

function getMobileBridge(targetWin?: NativeBackWindow | null): HydraMobileBridge | null {
  const host = getBridgeHost(targetWin);
  if (!host) return null;
  try {
    const raw = host.__HYDRA_MOBILE_BRIDGE__;
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Returns true when running inside the native Hydra Mobile shell WebView.
 */
export function isNativeMobileApp(targetWin?: NativeBackWindow | null): boolean {
  return Boolean(getMobileBridge(targetWin)?.isNativeMobile);
}

/**
 * Returns true when the native shell exposes a camera QR scanner callback.
 */
export function hasNativeQRScan(targetWin?: NativeBackWindow | null): boolean {
  return typeof getMobileBridge(targetWin)?.scanQR === "function";
}

export async function requestNativeApkUpdateInstall(
  downloadUrl: string,
  expectedSha256: string,
  versionLabel?: string,
  targetWin?: NativeBackWindow | null
): Promise<NativeApkInstallResult> {
  const bridge = getMobileBridge(targetWin);
  if (!bridge || typeof bridge.installApkUpdate !== "function") {
    throw new Error("Native Android APK installer bridge is unavailable");
  }
  return bridge.installApkUpdate(downloadUrl, expectedSha256, versionLabel);
}

/**
 * Invokes the native camera QR scanner when available.
 * Isolated against missing bridge or native exceptions; returns null on cancel/error.
 */
export async function requestNativeQRScan(
  targetWin?: NativeBackWindow | null
): Promise<string | null> {
  const bridge = getMobileBridge(targetWin);
  if (!bridge || typeof bridge.scanQR !== "function") {
    return null;
  }
  try {
    const raw = await bridge.scanQR();
    if (typeof raw !== "string") {
      return null;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Registers an exception-safe Android/native hardware back-gesture handler on
 * `window.__HYDRA_MOBILE_BRIDGE_BACK__`. Returns an idempotent cleanup callback
 * that restores any previously registered handler.
 */
export function registerNativeBackHandler(
  fn: () => boolean,
  targetWin?: NativeBackWindow | null
): () => void {
  const host = getBridgeHost(targetWin);
  if (!host) {
    return () => {};
  }
  const previous = host.__HYDRA_MOBILE_BRIDGE_BACK__;
  const wrapper = (): boolean => {
    try {
      return Boolean(fn());
    } catch {
      return false;
    }
  };
  try {
    host.__HYDRA_MOBILE_BRIDGE_BACK__ = wrapper;
  } catch {
    return () => {};
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (host.__HYDRA_MOBILE_BRIDGE_BACK__ === wrapper) {
        if (previous !== undefined) {
          host.__HYDRA_MOBILE_BRIDGE_BACK__ = previous;
        } else {
          delete host.__HYDRA_MOBILE_BRIDGE_BACK__;
        }
      }
    } catch {
      // Ignore restricted window teardown errors.
    }
  };
}

export function isHydraPairingUriInput(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith("hydra://");
}

function isTerminalPairError(err: unknown): boolean {
  if (err instanceof QrPairingError) return true;
  if (err instanceof HydraAPIError) {
    if (err.code && TERMINAL_PAIR_ERROR_CODES.has(err.code)) {
      return true;
    }
    if (
      err.status === 400 ||
      err.status === 401 ||
      err.status === 403 ||
      err.status === 409 ||
      err.status === 410 ||
      err.status === 429
    ) {
      return true;
    }
  }
  return false;
}

function createAbortError(): Error {
  const err = new Error("Pairing cancelled");
  err.name = "AbortError";
  return err;
}

/**
 * Strictly parses a `hydra://pair?v=1&...` QR URI and pairs by trying candidate
 * addresses sequentially with pinned `expected_pubkey` anti-MITM verification.
 */
export async function pairPeerFromQrUri(
  client: HydraClient,
  rawUri: string,
  opts?: {
    onAttempt?: (progress: QrPairProgress) => void;
    signal?: AbortSignal;
  }
): Promise<QrPairResult> {
  let payload: PeerPairingPayload;
  try {
    payload = parsePeerPairingURI(rawUri);
  } catch (err) {
    throw new QrPairingError(
      "invalid_uri",
      err instanceof Error ? err.message : "Invalid Hydra pairing QR code"
    );
  }

  let lastErr: unknown = new Error("Could not reach peer");
  const total = payload.addresses.length;

  for (let i = 0; i < total; i += 1) {
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }
    const address = payload.addresses[i]!;
    opts?.onAttempt?.({
      address,
      index: i + 1,
      total,
      peerName: payload.name,
    });

    try {
      const req: PairPeerWithExpectedPubKeyRequest = {
        address,
        addresses: payload.addresses,
        code: payload.code,
        expected_pubkey: payload.machine_pubkey,
      };
      const res = await client.pairPeer(req);

      const returnedPubKey = (res.peer.machine_pubkey ?? "").trim();
      const returnedMachineId = (res.peer.machine_id ?? "").trim();
      if (
        !returnedPubKey ||
        returnedPubKey !== payload.machine_pubkey ||
        !returnedMachineId ||
        returnedMachineId !== payload.machine_id
      ) {
        if (returnedMachineId) {
          await client.removePeer(returnedMachineId).catch(() => {});
        }
        throw new QrPairingError(
          "pubkey_mismatch",
          "Target device identity did not match the scanned QR code"
        );
      }

      if (opts?.signal?.aborted) {
        throw createAbortError();
      }

      return {
        peer: res.peer,
        payload,
        matchedAddress: address,
      };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      if (isTerminalPairError(err)) {
        throw err;
      }
      lastErr = err;
    }
  }

  throw lastErr;
}
