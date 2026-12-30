import React, { useMemo } from "react";
import { QrCode } from "lucide-react";
import {
  PeerPairingURIVersion,
  buildPeerPairingURI,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { encodeQRMatrix, qrMatrixToSvgPath } from "../../utils/qrcode.js";

export interface PeerPairingQrCodeProps {
  code: string;
  machineId: string;
  machinePubKey?: string;
  name?: string;
  addresses: string[];
}

const MAX_QR_ADDRESSES = 4;

export function PeerPairingQrCode({
  code,
  machineId,
  machinePubKey,
  name,
  addresses,
}: PeerPairingQrCodeProps) {
  const { t } = useTranslation();

  const svg = useMemo(() => {
    if (!code || !machineId || !machinePubKey || addresses.length === 0) {
      return null;
    }
    try {
      const uri = buildPeerPairingURI({
        version: PeerPairingURIVersion,
        code,
        machine_id: machineId,
        machine_pubkey: machinePubKey,
        name,
        addresses: addresses.slice(0, MAX_QR_ADDRESSES),
      });
      const matrix = encodeQRMatrix(uri);
      return qrMatrixToSvgPath(matrix, 4);
    } catch {
      return null;
    }
  }, [code, machineId, machinePubKey, name, addresses]);

  if (!svg) return null;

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
          viewBox={`0 0 ${svg.viewBoxSize} ${svg.viewBoxSize}`}
          width={176}
          height={176}
          shapeRendering="crispEdges"
          className="block"
        >
          <rect width={svg.viewBoxSize} height={svg.viewBoxSize} fill="#ffffff" />
          <path d={svg.pathData} fill="#0f172a" />
        </svg>
      </div>
      <p className="text-[10.5px] text-fg-muted leading-relaxed max-w-xs">
        {t("desktopDevices.scanQrHint")}
      </p>
    </div>
  );
}
