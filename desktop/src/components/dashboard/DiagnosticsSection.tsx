import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import { isNonTailscaleRemoteUrl } from "../../utils/companionHelpers";
import type { EnvironmentSnapshot } from "../../utils/tauriApi";

export interface DiagnosticsSectionProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  isManaged: boolean;
  hasWorkerOnHost: boolean;
  launcherUrlInput: string;
  onLauncherUrlInputChange: (val: string) => void;
  onSaveLauncherUrl: (e: React.FormEvent) => Promise<void>;
  mirrorUrl: string;
  onMirrorUrlChange: (val: string) => void;
  proxyInput: string;
  onProxyInputChange: (val: string) => void;
  savedRedactedProxy: string;
  onSaveNetworkPrefs: (e: React.FormEvent) => Promise<void>;
  onClearProxy: () => Promise<void>;
  onForceSyncBundled: () => Promise<void>;
  onOpenWizard: (branch?: "choose" | "local" | "worker" | "hub") => void;
  onOpenLogs: () => Promise<void>;
  onCopyDiagnostics: () => Promise<void>;
  busyAction: string | null;
  workerConfigSlot?: React.ReactNode;
}

export function DiagnosticsSection({
  snapshot,
  t,
  isManaged,
  hasWorkerOnHost,
  launcherUrlInput,
  onLauncherUrlInputChange,
  onSaveLauncherUrl,
  mirrorUrl,
  onMirrorUrlChange,
  proxyInput,
  onProxyInputChange,
  savedRedactedProxy,
  onSaveNetworkPrefs,
  onClearProxy,
  onForceSyncBundled,
  onOpenWizard,
  onOpenLogs,
  onCopyDiagnostics,
  busyAction,
  workerConfigSlot,
}: DiagnosticsSectionProps) {
  return (
    <section className="drawer-panel" data-testid="settings-drawer">
      {/* 1. Launcher Hub URL */}
      <div className="drawer-section">
        <h3>{t.dashboard.launcherUrlSection}</h3>
        <form className="form-grid" onSubmit={(e) => void onSaveLauncherUrl(e)}>
          <label>
            {t.wizard.launcherHubUrlLabel}
            <input
              type="url"
              required
              value={launcherUrlInput}
              onChange={(e) => onLauncherUrlInputChange(e.target.value)}
            />
          </label>
          {isNonTailscaleRemoteUrl(launcherUrlInput) && (
            <div className="alert alert-warn" style={{ marginBottom: 0 }}>
              {t.status.nonTailscaleWarning}
            </div>
          )}
          <div className="row-actions">
            <button type="submit" className="btn btn-secondary" disabled={busyAction !== null}>
              {t.dashboard.saveLauncherUrl}
            </button>
          </div>
        </form>
      </div>

      {/* 2. Worker workspace roots, CLIs & skills */}
      {workerConfigSlot}

      {/* 3. Update channel / mirror / proxy */}
      <div
        className="drawer-section"
        data-tour={!hasWorkerOnHost ? "companion-clis-section" : undefined}
      >
        <h3>{t.dashboard.updatePrefsSection}</h3>
        <form className="form-grid" onSubmit={(e) => void onSaveNetworkPrefs(e)}>
          <label>
            {t.wizard.mirrorLabel}
            <input
              type="url"
              placeholder="https://mirror.example.com"
              value={mirrorUrl}
              onChange={(e) => onMirrorUrlChange(e.target.value)}
            />
          </label>
          <label>
            {t.wizard.proxyLabel}
            <input
              type="text"
              placeholder={savedRedactedProxy || "http://127.0.0.1:7890"}
              value={proxyInput}
              onChange={(e) => onProxyInputChange(e.target.value)}
            />
          </label>
          {savedRedactedProxy && (
            <div className="row-actions" data-testid="redacted-proxy-display">
              <span className="muted">
                {t.dashboard.currentProxyRedacted} <code>{savedRedactedProxy}</code>
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onClearProxy()}
                data-testid="clear-proxy-btn"
              >
                {t.dashboard.clearProxyBtn}
              </button>
            </div>
          )}
          <div className="row-actions">
            <button type="submit" className="btn btn-secondary" disabled={busyAction !== null}>
              {t.dashboard.saveUpdatePrefs}
            </button>
          </div>
        </form>
      </div>

      {/* 3b. Bundled Runtime Binaries Sync (macOS/Linux) */}
      {!isManaged && (
        <div className="drawer-section" data-testid="bundled-binaries-drawer-section">
          <h3>{t.dashboard.bundledBinariesSection}</h3>
          <p className="muted">{t.dashboard.bundledBinariesDesc}</p>
          {snapshot.bundled_binaries_status && snapshot.bundled_binaries_status.length > 0 && (
            <ul className="check-list" style={{ marginBottom: 8 }}>
              {snapshot.bundled_binaries_status.map((item) => (
                <li key={item.name}>
                  <code>{item.name}</code>
                  <span
                    className={`pill ${
                      item.action === "unavailable" ? "pill-neutral" : "pill-ok"
                    }`}
                  >
                    {item.action}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={() => void onForceSyncBundled()}
              data-testid="force-sync-bundled-btn"
            >
              {busyAction === "force_sync_bundled"
                ? t.dashboard.syncingBundledBtn
                : t.dashboard.forceSyncBundledBtn}
            </button>
          </div>
        </div>
      )}

      {/* 4. Role switching, re-pairing & logs */}
      <div className="drawer-section">
        <h3>{t.dashboard.switchRoleSection}</h3>
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => onOpenWizard("worker")}
            data-testid="drawer-worker-action-btn"
          >
            {hasWorkerOnHost ? t.dashboard.repairWorkerBtn : t.dashboard.addWorkerBtn}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => onOpenWizard("choose")}
            data-testid="switch-role-wizard-btn"
          >
            {t.dashboard.switchRoleBtn}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => void onOpenLogs()}>
            {t.openLogs}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busyAction !== null}
            onClick={() => void onCopyDiagnostics()}
            data-testid="copy-diagnostics-btn"
          >
            {t.dashboard.copyDiagnosticsBtn}
          </button>
        </div>
      </div>
    </section>
  );
}

export interface UnsavedRestartConfirmModalProps {
  t: DesktopMessages;
  busyAction: string | null;
  onCancel: () => void;
  onDecision: (decision: "save_and_restart" | "discard_and_restart") => Promise<void>;
}

export function UnsavedRestartConfirmModal({
  t,
  busyAction,
  onCancel,
  onDecision,
}: UnsavedRestartConfirmModalProps) {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="unsaved-restart-title"
      data-testid="unsaved-restart-confirm-modal"
      onClick={() => {
        if (busyAction === null) onCancel();
      }}
    >
      <div className="modal-sheet" onClick={(ev) => ev.stopPropagation()}>
        <div className="modal-header">
          <strong id="unsaved-restart-title">{t.config.restartGuardTitle}</strong>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busyAction !== null}
            onClick={onCancel}
            aria-label={t.close}
          >
            {t.close}
          </button>
        </div>
        <p className="muted">{t.config.restartGuardDesc}</p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busyAction !== null}
            onClick={onCancel}
            data-testid="unsaved-restart-cancel-btn"
          >
            {t.config.restartGuardCancelBtn}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busyAction !== null}
            onClick={() => void onDecision("discard_and_restart")}
            data-testid="unsaved-restart-discard-btn"
          >
            {busyAction === "discard_and_restart"
              ? t.config.restartingAgentBtn
              : t.config.restartGuardDiscardBtn}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busyAction !== null}
            onClick={() => void onDecision("save_and_restart")}
            data-testid="unsaved-restart-save-btn"
          >
            {busyAction === "save_and_restart"
              ? t.config.savingConfigBtn
              : t.config.restartGuardSaveBtn}
          </button>
        </div>
      </div>
    </div>
  );
}
