import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Copy, QrCode, ShieldCheck, Smartphone } from "lucide-react";
import { useTranslation } from "../i18n/index.js";
import {
  encodeQRMatrix,
  inspectHubOriginSecurity,
  qrMatrixToSvgPath,
} from "../utils/qrcode.js";

export interface MobileTailscaleSectionProps {
  /** Optional explicit Hub URL override (used in tests; defaults to window.location.origin). */
  hubOriginOverride?: string;
}

export function MobileTailscaleSection({ hubOriginOverride }: MobileTailscaleSectionProps) {
  const { t } = useTranslation();
  const [copiedUrl, setCopiedUrl] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const rawOrigin =
    hubOriginOverride ??
    (typeof window !== "undefined" && window.location?.origin ? window.location.origin : "");

  const security = useMemo(() => inspectHubOriginSecurity(rawOrigin), [rawOrigin]);

  const qrSvg = useMemo(() => {
    if (!security?.origin) return null;
    try {
      const matrix = encodeQRMatrix(security.origin);
      return qrMatrixToSvgPath(matrix, 4);
    } catch {
      return null;
    }
  }, [security]);

  const copyHubOrigin = () => {
    if (!security?.origin) return;
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) return;
    void clipboard
      .writeText(security.origin)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedUrl(true);
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          if (mountedRef.current) {
            setCopiedUrl(false);
          }
        }, 1600);
      })
      .catch(() => {});
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold tracking-tight text-fg">
            {t("mobileTailscale.headerTitle")}
          </h3>
          <p className="text-xs text-fg-muted mt-0.5 leading-relaxed">
            {t("mobileTailscale.headerDesc")}
          </p>
        </div>
      </div>

      {/* Secure Context Warning for Non-Loopback Plain HTTP */}
      {security && !security.isSecureContext && (
        <div
          role="alert"
          data-testid="mobile-insecure-origin-warning"
          className="rounded-xl border border-warning-line bg-warning-subtle px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-warning"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{t("mobileTailscale.insecureTitle")}</p>
            <p className="text-[11px] leading-relaxed opacity-90">
              {t("mobileTailscale.insecureDesc")}
            </p>
          </div>
        </div>
      )}

      {/* Hub Origin & Local QR Code Card */}
      <div
        data-testid="mobile-tailscale-qr-card"
        className="rounded-xl border border-line bg-surface-subtle p-4 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          {/* Pure-Frontend SVG QR Code inside a high-contrast white quiet zone */}
          <div className="shrink-0 flex flex-col items-center gap-1.5">
            {qrSvg ? (
              <div
                data-testid="hub-origin-qr-wrapper"
                className="rounded-xl border border-line bg-white p-2.5 shadow-xs"
              >
                <svg
                  data-testid="hub-origin-qr-svg"
                  role="img"
                  aria-label={t("mobileTailscale.qrAria", { url: security?.origin ?? "" })}
                  viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                  width={156}
                  height={156}
                  shapeRendering="crispEdges"
                  className="block w-[156px] h-[156px]"
                >
                  <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
                  <path d={qrSvg.pathData} fill="#0b1120" />
                </svg>
              </div>
            ) : (
              <div className="h-[156px] w-[156px] rounded-xl border border-line bg-surface flex flex-col items-center justify-center gap-1.5 text-fg-muted">
                <QrCode className="h-6 w-6" />
                <span className="text-[11px] text-center px-2">
                  {t("mobileTailscale.qrUnavailable")}
                </span>
              </div>
            )}
            <span className="text-[10px] text-fg-faint text-center">
              {t("mobileTailscale.qrLocalOnlyNote")}
            </span>
          </div>

          {/* Hub Origin Details + Status Pill + Copy CTA */}
          <div className="flex-1 min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-fg">
                {t("mobileTailscale.hubUrlLabel")}
              </span>
              {security && (
                <span
                  data-testid="mobile-secure-context-badge"
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    security.isSecureContext
                      ? "border-success-line bg-success-subtle text-success-text"
                      : "border-warning-line bg-warning-subtle text-warning"
                  }`}
                >
                  {security.isSecureContext ? (
                    <ShieldCheck className="h-3 w-3 shrink-0" />
                  ) : (
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                  )}
                  <span>
                    {security.isHTTPS
                      ? security.isTailscaleMagicDNS
                        ? t("mobileTailscale.badgeTailscaleHttps")
                        : t("mobileTailscale.badgeHttps")
                      : security.isLoopback
                        ? t("mobileTailscale.badgeLoopback")
                        : t("mobileTailscale.badgeInsecureHttp")}
                  </span>
                </span>
              )}
            </div>

            <div className="rounded-lg border border-line-subtle bg-code px-3 py-2 font-mono text-xs text-code-fg break-all select-all">
              {security?.origin || t("mobileTailscale.unknownOrigin")}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!security?.origin}
                onClick={copyHubOrigin}
                className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 text-xs font-semibold text-accent-fg transition"
              >
                {copiedUrl ? (
                  <>
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("common.copied")}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("mobileTailscale.copyUrl")}</span>
                  </>
                )}
              </button>
            </div>

            <p className="text-[11px] text-fg-muted leading-relaxed">
              {t("mobileTailscale.qrSecurityNote")}
            </p>
          </div>
        </div>
      </div>

      {/* Add to Home Screen (PWA) Guide */}
      <div className="rounded-xl border border-line bg-surface-subtle p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Smartphone className="h-4 w-4 text-accent-text shrink-0" />
          <h4 className="text-xs font-semibold text-fg">
            {t("mobileTailscale.pwaGuideTitle")}
          </h4>
        </div>
        <p className="text-[11px] text-fg-muted leading-relaxed">
          {t("mobileTailscale.pwaGuideIntro")}
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="rounded-lg border border-line-subtle bg-surface p-3 space-y-1.5">
            <div className="text-xs font-semibold text-fg">
              {t("mobileTailscale.iosTitle")}
            </div>
            <ol className="list-decimal list-inside space-y-1 text-[11px] text-fg-muted leading-relaxed">
              <li>{t("mobileTailscale.iosStep1")}</li>
              <li>{t("mobileTailscale.iosStep2")}</li>
              <li>{t("mobileTailscale.iosStep3")}</li>
            </ol>
          </div>

          <div className="rounded-lg border border-line-subtle bg-surface p-3 space-y-1.5">
            <div className="text-xs font-semibold text-fg">
              {t("mobileTailscale.androidTitle")}
            </div>
            <ol className="list-decimal list-inside space-y-1 text-[11px] text-fg-muted leading-relaxed">
              <li>{t("mobileTailscale.androidStep1")}</li>
              <li>{t("mobileTailscale.androidStep2")}</li>
              <li>{t("mobileTailscale.androidStep3")}</li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
