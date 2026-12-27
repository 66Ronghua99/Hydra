import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import { isNonTailscaleRemoteUrl } from "../../utils/companionHelpers";
import { formatFingerprintSegments, redactPairingToken } from "../../utils/enrollParser";

export interface WorkerPasteVerifyCardProps {
  t: DesktopMessages;
  workerHubUrl: string;
  ownerFp: string;
  pairingToken: string;
  tokenFromPaste: boolean;
  manualTokenInput: string;
  fingerprintConfirmed: boolean;
  onManualTokenChange: (val: string) => void;
  onFingerprintConfirmedChange: (checked: boolean) => void;
}

export function WorkerPasteVerifyCard({
  t,
  workerHubUrl,
  ownerFp,
  pairingToken,
  tokenFromPaste,
  manualTokenInput,
  fingerprintConfirmed,
  onManualTokenChange,
  onFingerprintConfirmedChange,
}: WorkerPasteVerifyCardProps) {
  const fpSegments = formatFingerprintSegments(ownerFp);
  const showWorkerNonTsWarning = isNonTailscaleRemoteUrl(workerHubUrl);
  const tokenPreview = redactPairingToken(pairingToken);

  return (
    <div className="verify-card" data-testid="worker-enroll-preview-card">
      <div className="verify-card-header">
        <strong>{t.setup.previewCardTitle}</strong>
      </div>

      <div className="verify-row">
        <span className="label">{t.setup.previewHubLabel}</span>
        <code className="verify-value" data-testid="worker-preview-hub">
          {workerHubUrl || "—"}
        </code>
      </div>

      {showWorkerNonTsWarning && (
        <div
          className="alert alert-warn"
          style={{ marginBottom: 0 }}
          data-testid="worker-non-tailscale-warning"
        >
          {t.status.nonTailscaleWarning}
        </div>
      )}

      <div className="verify-row">
        <span className="label">{t.setup.previewFingerprintLabel}</span>
        <div className="fp-segments" data-testid="worker-preview-fingerprint">
          {fpSegments.length > 0 ? (
            fpSegments.map((seg, i) => (
              <code
                key={`${seg}-${i}`}
                className={i === 0 && seg.endsWith(":") ? "fp-prefix" : "fp-chunk"}
              >
                {seg}
              </code>
            ))
          ) : (
            <span className="muted">—</span>
          )}
        </div>
      </div>

      <div className="verify-row">
        <span className="label">{t.setup.previewTokenLabel}</span>
        {pairingToken ? (
          <span className="pill pill-ok" data-testid="worker-preview-token-status">
            {t.setup.previewTokenDetected} · {tokenPreview}
          </span>
        ) : (
          <span className="pill pill-warn" data-testid="worker-preview-token-status">
            {t.setup.previewTokenMissing}
          </span>
        )}
      </div>

      {!tokenFromPaste && (
        <label>
          {t.setup.tokenLabel}
          <input
            type="password"
            autoComplete="off"
            placeholder={t.setup.previewTokenInlinePlaceholder}
            value={manualTokenInput}
            onChange={(e) => onManualTokenChange(e.target.value)}
            data-testid="worker-inline-token-input"
          />
        </label>
      )}

      <label className="confirm-box" data-testid="worker-confirm-fp-label">
        <input
          type="checkbox"
          checked={fingerprintConfirmed}
          onChange={(e) => onFingerprintConfirmedChange(e.target.checked)}
          data-testid="worker-confirm-fp-checkbox"
        />
        <span>{t.setup.confirmMatchCheckbox}</span>
      </label>
    </div>
  );
}
