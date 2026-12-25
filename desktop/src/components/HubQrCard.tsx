import React, { useMemo, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import { isLoopbackOrigin } from "../utils/companionHelpers";
import { encodeQRMatrix, normalizeHubOriginForQR, qrMatrixToSvgPath } from "../utils/qrcode";

export interface HubQrCardProps {
  hubUrl: string;
  t: DesktopMessages;
  hideTitle?: boolean;
  onSwitchToRemote?: () => void;
}

export function HubQrCard({
  hubUrl,
  t,
  hideTitle = false,
  onSwitchToRemote,
}: HubQrCardProps) {
  const [copied, setCopied] = useState(false);

  const isLoopback = useMemo(() => isLoopbackOrigin(hubUrl), [hubUrl]);
  const normalizedOrigin = useMemo(
    () => (isLoopback ? null : normalizeHubOriginForQR(hubUrl)),
    [hubUrl, isLoopback]
  );
  const qrSvg = useMemo(() => {
    if (!normalizedOrigin) return null;
    try {
      return qrMatrixToSvgPath(encodeQRMatrix(normalizedOrigin), 4);
    } catch {
      return null;
    }
  }, [normalizedOrigin]);

  const handleCopy = async () => {
    if (!normalizedOrigin) return;
    try {
      await navigator.clipboard.writeText(normalizedOrigin);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  };

  // Defense-in-depth (`[L-SW-2]`): NEVER render a scannable QR code for local loopback origins.
  if (isLoopback) {
    return (
      <section className="card" data-testid="mobile-qr-loopback-guide">
        {!hideTitle && <h2>{t.mobile.title}</h2>}
        <h3 style={{ marginTop: 0 }}>{t.mobile.loopbackTitle}</h3>
        <p className="muted">{t.mobile.loopbackDesc}</p>
        {onSwitchToRemote && (
          <div className="row-actions" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={onSwitchToRemote}
              data-testid="mobile-qr-switch-remote-btn"
            >
              {t.mobile.switchToRemoteBtn}
            </button>
          </div>
        )}
      </section>
    );
  }

  if (!normalizedOrigin || !qrSvg) {
    return (
      <section className="card">
        {!hideTitle && <h2>{t.mobile.title}</h2>}
        <p className="muted">{t.mobile.noOrigin}</p>
      </section>
    );
  }

  return (
    <section className="card" data-testid="desktop-mobile-qr-card">
      {!hideTitle && <h2>{t.mobile.title}</h2>}
      <p className="muted">{t.mobile.desc}</p>
      <div className="qr-layout">
        <div className="qr-frame">
          <svg
            width="172"
            height="172"
            viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
            role="img"
            aria-label={normalizedOrigin}
            shapeRendering="crispEdges"
          >
            <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
            <path d={qrSvg.pathData} fill="#0f172a" />
          </svg>
        </div>
        <div className="qr-meta">
          <div className="label">{t.status.pinnedHubLabel}</div>
          <code className="code-inline" data-testid="desktop-qr-origin">
            {normalizedOrigin}
          </code>
          <div className="row-actions">
            <button type="button" className="btn btn-secondary" onClick={handleCopy}>
              {copied ? t.copied : t.copy}
            </button>
          </div>
          <ul className="steps-list">
            <li>{t.mobile.iosStep}</li>
            <li>{t.mobile.androidStep}</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
