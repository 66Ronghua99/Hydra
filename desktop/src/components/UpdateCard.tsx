import React, { useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  applyCompanionUpdate,
  checkCompanionUpdate,
  type ApplyUpdateResult,
  type CompanionUpdateChannel,
  type InstallNetworkOptions,
  type UpdateCheckResult,
} from "../utils/tauriApi";

export interface UpdateCardProps {
  currentVersion: string;
  channel: CompanionUpdateChannel;
  mirrorUrl?: string;
  proxyUrl?: string;
  t: DesktopMessages;
  onChannelChange: (channel: CompanionUpdateChannel) => void;
  onBanner: (kind: "ok" | "error", text: string) => void;
  initialUpdateCheck?: UpdateCheckResult | null;
  initialApplyResult?: ApplyUpdateResult | null;
}

export function UpdateCard({
  currentVersion,
  channel,
  mirrorUrl,
  proxyUrl,
  t,
  onChannelChange,
  onBanner,
  initialUpdateCheck = null,
  initialApplyResult = null,
}: UpdateCardProps) {
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(initialUpdateCheck);
  const [applyResult, setApplyResult] = useState<ApplyUpdateResult | null>(initialApplyResult);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const netOpts = (): InstallNetworkOptions => ({
    channel,
    mirrorUrl: mirrorUrl?.trim() || undefined,
    proxyUrl: proxyUrl?.trim() || undefined,
  });

  const handleCheck = async () => {
    setChecking(true);
    setApplyResult(null);
    try {
      const res = await checkCompanionUpdate(netOpts());
      setCheckResult(res);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setChecking(false);
    }
  };

  const handleApply = async () => {
    setApplying(true);
    try {
      const res = await applyCompanionUpdate(netOpts());
      setApplyResult(res);
      onBanner("ok", res.message);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setApplying(false);
    }
  };

  const handleCopyDebCmd = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  };

  const applyButtonLabel = (strategy: string): string => {
    if (strategy === "macos_self_replace") return t.update.applySelfReplace;
    if (strategy === "macos_dmg_download") return t.update.applyDmgDownload;
    if (strategy === "windows_nsis_installer") return t.update.applyWindowsNsis;
    return t.update.applyDebDownload;
  };

  return (
    <section className="card" data-testid="companion-update-card">
      <div className="update-row">
        <div>
          <h2>{t.update.title}</h2>
          <p className="muted">
            {t.update.currentVersion}: <code>v{currentVersion || "0.1.0"}</code>
          </p>
        </div>
        <div className="row-actions">
          <select
            aria-label={t.wizard.channelLabel}
            value={channel}
            onChange={(e) => onChannelChange(e.target.value as CompanionUpdateChannel)}
          >
            <option value="auto">auto</option>
            <option value="release">release</option>
            <option value="dev">dev</option>
          </select>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={checking || applying}
            onClick={() => void handleCheck()}
            data-testid="check-update-btn"
          >
            {checking ? t.update.checking : t.update.checkBtn}
          </button>
        </div>
      </div>

      {checkResult && !checkResult.update_available && (
        <div className="alert alert-ok" data-testid="update-up-to-date">
          {t.update.upToDate} ({checkResult.release_tag})
        </div>
      )}

      {checkResult && checkResult.update_available && (
        <div className="cmd-box" data-testid="update-available-box">
          <div className="update-row">
            <div>
              <strong>
                {t.update.updateAvailable}: {checkResult.release_tag}
              </strong>
              <p className="muted">
                <code>{checkResult.asset_name}</code> · {t.update.shaLabel}:{" "}
                <code data-testid="update-sha256">{checkResult.expected_sha256.slice(0, 16)}…</code>
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={applying}
              onClick={() => void handleApply()}
              data-testid="apply-update-btn"
            >
              {applying ? t.update.applying : applyButtonLabel(checkResult.strategy)}
            </button>
          </div>
          {checkResult.strategy === "windows_nsis_installer" && (
            <p
              className="muted"
              style={{ marginTop: 8, marginBottom: 0 }}
              data-testid="windows-smartscreen-note"
            >
              {t.update.windowsSmartScreenNote}
            </p>
          )}
        </div>
      )}

      {applyResult && (
        <div className="cmd-box" data-testid="update-apply-result">
          <p className="muted">
            {t.update.savedToLabel} <code>{applyResult.target_path}</code>
          </p>
          {applyResult.restarted && applyResult.message && (
            <p className="muted" style={{ marginTop: 6, marginBottom: 0 }} data-testid="update-restarting-note">
              {applyResult.message}
            </p>
          )}
          {applyResult.install_command && (
            <div>
              <p className="muted">{t.update.debCommandLabel}</p>
              <div className="cmd-row">
                <code data-testid="linux-deb-install-cmd">{applyResult.install_command}</code>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleCopyDebCmd(applyResult.install_command!)}
                >
                  {copiedCmd ? t.copied : t.copy}
                </button>
              </div>
            </div>
          )}
          {applyResult.strategy === "windows_nsis_installer" && (
            <p className="muted" style={{ marginTop: 8, marginBottom: 0 }}>
              {t.update.windowsSmartScreenNote}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
