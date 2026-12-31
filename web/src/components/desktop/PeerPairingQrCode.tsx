import React, { useMemo } from "react";
import { AlertCircle, QrCode, RefreshCw } from "lucide-react";
import {
  PeerPairingURIVersion,
  buildPeerPairingURI,
  validatePeerHostPort,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { encodeQRMatrix, qrMatrixToSvgPath } from "../../utils/qrcode.js";

export interface PeerPairingQrCodeProps {
  code: string;
  machineId: string;
  machinePubKey?: string;
  name?: string;
  addresses: string[];
  onRetry?: () => void;
}

const MAX_QR_ADDRESSES = 4;

function rankPeerAddressForQr(addr: string): number {
  const trimmed = addr.trim();
  if (trimmed.startsWith("[")) {
    return 3; // IPv6: keep available, but after shorter IPv4/Tailscale addresses
  }
  const host = trimmed.split(":")[0] ?? "";
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // Tailscale CGNAT 100.64.0.0/10
    if (a === 100 && b >= 64 && b <= 127) return 0;
    // RFC1918 LAN IPv4
    if (a === 192 && b === 168) return 1;
    if (a === 10) return 1;
    if (a === 172 && b >= 16 && b <= 31) return 1;
    return 2;
  }
  if (host.endsWith(".ts.net")) return 2;
  return 4;
}

function selectValidQrAddresses(rawAddresses: string[]): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawAddresses) {
    try {
      const normalized = validatePeerHostPort(raw);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        deduped.push(normalized);
      }
    } catch {
      // Skip unparseable/wildcard candidate addresses so one bad entry never blanks the QR.
    }
  }
  return deduped
    .map((addr, idx) => ({ addr, rank: rankPeerAddressForQr(addr), idx }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map((entry) => entry.addr);
}

type QrBuildResult =
  | { ok: true; svg: { viewBoxSize: number; pathData: string } }
  | { ok: false; kind: "no_addresses" | "missing_key" | "encode_error"; reason?: string };

export function buildPeerPairingQrSvg(props: {
  code: string;
  machineId: string;
  machinePubKey?: string;
  name?: string;
  addresses: string[];
}): QrBuildResult {
  const { code, machineId, machinePubKey, name, addresses } = props;
  if (!code || !machineId || !machinePubKey) {
    return { ok: false, kind: "missing_key" };
  }
  const validAddresses = selectValidQrAddresses(addresses);
  if (validAddresses.length === 0) {
    return { ok: false, kind: "no_addresses" };
  }

  const maxCount = Math.min(validAddresses.length, MAX_QR_ADDRESSES);
  const nameCandidates: Array<string | undefined> = name
    ? [name, name.slice(0, 24), undefined]
    : [undefined];

  let lastError = "";
  for (let count = maxCount; count >= 1; count--) {
    const slice = validAddresses.slice(0, count);
    for (const candidateName of nameCandidates) {
      try {
        const uri = buildPeerPairingURI({
          version: PeerPairingURIVersion,
          code,
          machine_id: machineId,
          machine_pubkey: machinePubKey,
          name: candidateName,
          addresses: slice,
        });
        const matrix = encodeQRMatrix(uri);
        return { ok: true, svg: qrMatrixToSvgPath(matrix, 4) };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    ok: false,
    kind: "encode_error",
    reason: lastError || "QR capacity exceeded",
  };
}

export function PeerPairingQrCode({
  code,
  machineId,
  machinePubKey,
  name,
  addresses,
  onRetry,
}: PeerPairingQrCodeProps) {
  const { t } = useTranslation();

  const result = useMemo(
    () =>
      buildPeerPairingQrSvg({
        code,
        machineId,
        machinePubKey,
        name,
        addresses,
      }),
    [code, machineId, machinePubKey, name, addresses]
  );

  if (!result.ok) {
    const detail =
      result.kind === "no_addresses"
        ? t("desktopDevices.qrUnavailableNoAddresses")
        : result.kind === "missing_key"
          ? t("desktopDevices.qrUnavailableMissingKey")
          : t("desktopDevices.qrUnavailableEncodeError", {
              reason: result.reason ?? "",
            });
    return (
      <div
        role="alert"
        data-testid="local-pairing-qr-error"
        className="pt-3 border-t border-line-subtle flex flex-col items-center gap-2 text-center"
      >
        <div className="w-full rounded-xl border border-warning-line bg-warning-subtle/50 px-3 py-2.5 text-left space-y-2">
          <div className="flex items-start gap-2 text-xs text-warning">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold">{t("desktopDevices.qrUnavailableTitle")}</div>
              <p className="text-[11px] text-fg-muted leading-relaxed break-words">
                {detail}
              </p>
            </div>
          </div>
          {onRetry && (
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="local-pairing-qr-retry-btn"
                onClick={onRetry}
                className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                <span>{t("desktopDevices.retry")}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="local-pairing-qr-panel"
      className="pt-3 border-t border-line-subtle flex flex-col items-center gap-2"
    >
      <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary">
        <QrCode className="h-3.5 w-3.5 text-accent-text shrink-0" aria-hidden="true" />
        <span>{t("desktopDevices.scanQrWithMobile")}</span>
      </div>
      <div className="rounded-xl bg-white p-2.5 border border-line shadow-xs">
        <svg
          data-testid="local-pairing-qr-svg"
          role="img"
          aria-label={t("desktopDevices.pairingQrAria")}
          viewBox={`0 0 ${result.svg.viewBoxSize} ${result.svg.viewBoxSize}`}
          width={176}
          height={176}
          shapeRendering="crispEdges"
          className="block"
        >
          <rect width={result.svg.viewBoxSize} height={result.svg.viewBoxSize} fill="#ffffff" />
          <path d={result.svg.pathData} fill="#0f172a" />
        </svg>
      </div>
      <p className="text-[10.5px] text-fg-muted leading-relaxed max-w-xs">
        {t("desktopDevices.scanQrHint")}
      </p>
    </div>
  );
}
