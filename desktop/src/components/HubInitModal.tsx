import React, { useEffect, useMemo, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import { encodeQRMatrix, qrMatrixToSvgPath } from "../utils/qrcode";
import {
  initializeEmbeddedHub,
  type HubInitResponse,
} from "../utils/tauriApi";

export const MIN_HUB_SECRET_BYTES = 8;
export const MAX_HUB_SECRET_BYTES = 1024;

export interface HubInitModalProps {
  open: boolean;
  t: DesktopMessages;
  onClose: () => void;
  onInitialized: () => Promise<void> | void;
  /** Optional initial result strictly for deterministic rendering tests. */
  initialResult?: HubInitResponse | null;
  /** Optional injectable initializer for unit tests. */
  initFn?: (password: string, vaultPassphrase: string) => Promise<HubInitResponse>;
}

/**
 * Pure client-side credential validator mirroring Rust & Go `[H-INIT-5]`:
 * byte length 8..=1024, non-whitespace, zero NUL bytes, confirmation match.
 */
export function validateHubInitForm(
  password: string,
  confirmPassword: string,
  vaultPassphrase: string,
  confirmVault: string,
  t: DesktopMessages
): string | null {
  const enc = new TextEncoder();
  const pwBytes = enc.encode(password).length;
  const vaultBytes = enc.encode(vaultPassphrase).length;

  if (pwBytes < MIN_HUB_SECRET_BYTES || pwBytes > MAX_HUB_SECRET_BYTES) {
    return t.hubInit.passwordLengthError;
  }
  if (!password.trim() || password.includes("\0")) {
    return t.hubInit.passwordInvalidError;
  }
  if (password !== confirmPassword) {
    return t.hubInit.passwordMismatchError;
  }

  if (vaultBytes < MIN_HUB_SECRET_BYTES || vaultBytes > MAX_HUB_SECRET_BYTES) {
    return t.hubInit.vaultLengthError;
  }
  if (!vaultPassphrase.trim() || vaultPassphrase.includes("\0")) {
    return t.hubInit.vaultInvalidError;
  }
  if (vaultPassphrase !== confirmVault) {
    return t.hubInit.vaultMismatchError;
  }

  return null;
}

/**
 * Plan A Zero-Terminal Hub Initialization Modal (`#1053 [H-INIT-1..6]`):
 * - Password & Vault Passphrase are piped anonymously via Rust stdin JSON and cleared immediately.
 * - Returned TOTP secret, `otpauth://` QR (rendered 100% offline via `qrcode.ts`), and 8 single-use
 *   recovery codes live STRICTLY in local React component state (ZERO localStorage/sessionStorage/IndexedDB).
 * - Closing, unmounting, or confirming "Saved" immediately wipes all secret state.
 */
export function HubInitModal({
  open,
  t,
  onClose,
  onInitialized,
  initialResult = null,
  initFn,
}: HubInitModalProps) {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [vaultPassphrase, setVaultPassphrase] = useState("");
  const [confirmVault, setConfirmVault] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HubInitResponse | null>(initialResult);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const wipeAllSecrets = () => {
    setPassword("");
    setConfirmPassword("");
    setVaultPassphrase("");
    setConfirmVault("");
    setResult(null);
    setSavedConfirmed(false);
    setError(null);
  };

  useEffect(() => {
    if (!open) {
      wipeAllSecrets();
    }
    return () => {
      wipeAllSecrets();
    };
  }, [open]);

  const qrSvg = useMemo(() => {
    const uri = result?.otpauth_uri?.trim() ?? "";
    if (!uri || !uri.startsWith("otpauth://totp/")) return null;
    try {
      return qrMatrixToSvgPath(encodeQRMatrix(uri), 4);
    } catch {
      return null;
    }
  }, [result?.otpauth_uri]);

  if (!open) return null;

  const copyOnce = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const validationErr = validateHubInitForm(
      password,
      confirmPassword,
      vaultPassphrase,
      confirmVault,
      t
    );
    if (validationErr) {
      setError(validationErr);
      return;
    }

    const pw = password;
    const vault = vaultPassphrase;
    // Immediately clear controlled secret inputs before awaiting IPC ([H-INIT-3]).
    setPassword("");
    setConfirmPassword("");
    setVaultPassphrase("");
    setConfirmVault("");
    setSubmitting(true);

    try {
      const fn = initFn ?? ((p: string, v: string) => initializeEmbeddedHub({ password: p, vault_passphrase: v }));
      const resp = await fn(pw, vault);
      setResult(resp);
      setSavedConfirmed(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleComplete = async () => {
    wipeAllSecrets();
    await onInitialized();
    onClose();
  };

  const handleCancel = () => {
    const hadResult = result !== null;
    wipeAllSecrets();
    if (hadResult) {
      void onInitialized();
    }
    onClose();
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t.hubInit.modalTitle}
      data-testid="hub-init-modal"
    >
      <div className="modal-sheet">
        <div className="modal-header">
          <strong>{t.hubInit.modalTitle}</strong>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={handleCancel}
            data-testid="hub-init-close-btn"
          >
            {t.close}
          </button>
        </div>

        {error && (
          <div className="alert alert-danger" role="alert" data-testid="hub-init-error">
            <span>{error}</span>
          </div>
        )}

        {!result ? (
          <form className="form-grid" onSubmit={handleSubmit} data-testid="hub-init-form">
            <p className="muted" style={{ marginTop: 0 }}>
              {t.hubInit.modalDesc}
            </p>
            <label>
              {t.hubInit.passwordLabel}
              <input
                type="password"
                required
                minLength={MIN_HUB_SECRET_BYTES}
                maxLength={MAX_HUB_SECRET_BYTES}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                data-testid="hub-init-password-input"
              />
            </label>
            <label>
              {t.hubInit.confirmPasswordLabel}
              <input
                type="password"
                required
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                data-testid="hub-init-confirm-password-input"
              />
            </label>
            <label>
              {t.hubInit.vaultLabel}
              <input
                type="password"
                required
                minLength={MIN_HUB_SECRET_BYTES}
                maxLength={MAX_HUB_SECRET_BYTES}
                autoComplete="new-password"
                value={vaultPassphrase}
                onChange={(e) => setVaultPassphrase(e.target.value)}
                data-testid="hub-init-vault-input"
              />
            </label>
            <label>
              {t.hubInit.confirmVaultLabel}
              <input
                type="password"
                required
                autoComplete="new-password"
                value={confirmVault}
                onChange={(e) => setConfirmVault(e.target.value)}
                data-testid="hub-init-confirm-vault-input"
              />
            </label>
            <div className="alert alert-info" style={{ marginBottom: 4 }}>
              {t.hubInit.securityNote}
            </div>
            <div className="row-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={submitting}
                data-testid="hub-init-submit-btn"
              >
                {submitting ? t.hubInit.initializingBtn : t.hubInit.submitBtn}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={submitting}
                onClick={handleCancel}
              >
                {t.close}
              </button>
            </div>
          </form>
        ) : (
          <div className="form-grid" data-testid="hub-init-secrets-panel">
            <div className="alert alert-warn" style={{ marginBottom: 4 }}>
              {t.hubInit.oneTimeNotice}
            </div>

            <div className="qr-layout" style={{ marginTop: 4 }}>
              {qrSvg && (
                <div className="qr-frame" data-testid="hub-init-totp-qr">
                  <svg
                    width="172"
                    height="172"
                    viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
                    role="img"
                    aria-label={t.hubInit.totpQrAria}
                    shapeRendering="crispEdges"
                  >
                    <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
                    <path d={qrSvg.pathData} fill="#0f172a" />
                  </svg>
                </div>
              )}
              <div className="qr-meta">
                <div>
                  <div className="label">{t.hubInit.totpSecretLabel}</div>
                  <div className="cmd-row" style={{ marginTop: 4 }}>
                    <code className="code-inline" data-testid="hub-init-totp-secret">
                      {result.totp_secret}
                    </code>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void copyOnce("totp", result.totp_secret)}
                    >
                      {copiedKey === "totp" ? t.copied : t.copy}
                    </button>
                  </div>
                </div>
                <div>
                  <div className="label">{t.hubInit.fingerprintLabel}</div>
                  <code className="code-inline" data-testid="hub-init-owner-fp">
                    {result.owner_fingerprint}
                  </code>
                </div>
              </div>
            </div>

            <div className="cmd-box">
              <div className="update-row" style={{ marginBottom: 6 }}>
                <strong>{t.hubInit.recoveryCodesLabel}</strong>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void copyOnce("codes", result.recovery_codes.join("\n"))}
                  data-testid="hub-init-copy-codes-btn"
                >
                  {copiedKey === "codes" ? t.copied : t.hubInit.copyAllCodes}
                </button>
              </div>
              <div className="recovery-grid" data-testid="hub-init-recovery-codes">
                {result.recovery_codes.map((code) => (
                  <code key={code} className="recovery-code-item">
                    {code}
                  </code>
                ))}
              </div>
            </div>

            <label className="confirm-box" data-testid="hub-init-saved-checkbox-label">
              <input
                type="checkbox"
                checked={savedConfirmed}
                onChange={(e) => setSavedConfirmed(e.target.checked)}
                data-testid="hub-init-saved-checkbox"
              />
              <span>{t.hubInit.savedConfirmCheckbox}</span>
            </label>

            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!savedConfirmed}
                onClick={() => void handleComplete()}
                data-testid="hub-init-done-btn"
              >
                {t.hubInit.doneAndClearBtn}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
