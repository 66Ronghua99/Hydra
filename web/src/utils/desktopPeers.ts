import {
  HydraAPIError,
  type MachineInfo,
  type PairingCodeState,
  type PeerAPIErrorCode,
} from "@hydra/protocol";
import type { MessageKey } from "../i18n/locales/en/index.js";

const PEER_ERROR_KEY_MAP: Record<PeerAPIErrorCode, MessageKey> = {
  ERR_INVALID_CODE: "desktopDevices.errInvalidCode",
  ERR_CODE_EXPIRED: "desktopDevices.errCodeExpired",
  ERR_PAIRING_LOCKED: "desktopDevices.errPairingLocked",
  ERR_RATE_LIMITED: "desktopDevices.errRateLimited",
  ERR_PEER_UNREACHABLE: "desktopDevices.errPeerUnreachable",
  ERR_INVALID_ADDRESS: "desktopDevices.errInvalidAddress",
  ERR_NOT_DISCOVERABLE: "desktopDevices.errNotDiscoverable",
  ERR_CANNOT_REMOVE_LOCAL: "desktopDevices.errCannotRemoveLocal",
  ERR_CANNOT_REVOKE_LOCAL: "desktopDevices.errCannotRevokeLocal",
};

const PEER_ERROR_CODE_RE = /\b(ERR_[A-Z0-9_]+)\b/;

/**
 * Pins the local machine (`is_local: true`) to the top of the selector list
 * in desktop_local mode while keeping remaining machines in stable order.
 */
export function sortDesktopMachines(machines: readonly MachineInfo[]): MachineInfo[] {
  if (machines.length <= 1) {
    return [...machines];
  }
  const locals: MachineInfo[] = [];
  const remotes: MachineInfo[] = [];
  for (const m of machines) {
    if (m.is_local) {
      locals.push(m);
    } else {
      remotes.push(m);
    }
  }
  return [...locals, ...remotes];
}

/**
 * Extracts up to 6 ASCII digits from typed or pasted pairing code input
 * (e.g. "482 917", "482-917", "482917" -> "482917").
 */
export function sanitizePairingCodeInput(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 6);
}

/**
 * Formats a 6-digit pairing code as "123 456" for legibility.
 */
export function formatPairingCodeDisplay(code: string): string {
  const digits = sanitizePairingCodeInput(code);
  if (digits.length <= 3) return digits;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/**
 * Formats non-negative seconds as MM:SS (e.g. 295 -> "04:55").
 */
export function formatCountdownSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Computes live remaining seconds for an ephemeral pairing code window.
 */
export function computeRemainingSeconds(
  pairing: PairingCodeState | null | undefined,
  nowMs = Date.now()
): number {
  if (!pairing?.active) return 0;
  if (typeof pairing.expires_at === "number" && pairing.expires_at > 0) {
    return Math.max(0, Math.ceil(pairing.expires_at - nowMs / 1000));
  }
  return Math.max(0, Math.floor(pairing.remaining_seconds ?? 0));
}

/**
 * Maps a peer/local REST API error to a localized i18n key when a known
 * structured PeerAPIErrorCode is present, falling back cleanly otherwise.
 */
export function mapPeerErrorToMessage(
  err: unknown,
  t: (key: MessageKey) => string
): string {
  let code: string | undefined;
  let fallback = "";

  if (err instanceof HydraAPIError) {
    code = err.code;
    fallback = err.rawError || err.message;
  } else if (err instanceof Error) {
    fallback = err.message;
    const match = PEER_ERROR_CODE_RE.exec(err.message);
    if (match) {
      code = match[1];
    }
  } else if (typeof err === "string") {
    fallback = err;
  }

  if (code && code in PEER_ERROR_KEY_MAP) {
    return t(PEER_ERROR_KEY_MAP[code as PeerAPIErrorCode]);
  }
  return fallback.trim() || t("desktopDevices.errGeneric");
}

export function formatPeerOSLabel(osName?: string, arch?: string): string {
  const norm = (osName ?? "").trim().toLowerCase();
  const osLabel =
    norm === "darwin" || norm === "macos"
      ? "macOS"
      : norm === "linux"
        ? "Linux"
        : norm === "windows"
          ? "Windows"
          : (osName ?? "").trim();
  const cleanArch = (arch ?? "").trim();
  if (osLabel && cleanArch) return `${osLabel} · ${cleanArch}`;
  return osLabel || cleanArch;
}

export interface AbortableLatestGate {
  begin(): { seq: number; signal: AbortSignal };
  isCurrent(candidateSeq: number, signal: AbortSignal): boolean;
  cancel(): void;
}

/**
 * Coordinates abortable async requests so only the latest non-aborted request
 * may commit state updates, preventing stale responses from hijacking UI state.
 */
export function createAbortableLatestGate(): AbortableLatestGate {
  let seq = 0;
  let controller: AbortController | null = null;
  return {
    begin() {
      controller?.abort();
      seq += 1;
      controller = new AbortController();
      return { seq, signal: controller.signal };
    },
    isCurrent(candidateSeq: number, signal: AbortSignal) {
      return candidateSeq === seq && !signal.aborted;
    },
    cancel() {
      seq += 1;
      controller?.abort();
      controller = null;
    },
  };
}
