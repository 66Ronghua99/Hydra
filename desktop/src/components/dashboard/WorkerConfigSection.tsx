import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import type { EnvironmentSnapshot } from "../../utils/tauriApi";
import type { WorkerConfigDiff } from "../../utils/workerConfigHelpers";

export interface WorkerConfigSectionProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  isManaged: boolean;
  allowedRoots: string[];
  addedRootSet: Set<string>;
  enabledClis: string[];
  availableCliIds: string[];
  workerConfigDiff: WorkerConfigDiff;
  restartRequired: boolean;
  skillsOutput: string;
  busyAction: string | null;
  onRemoveRoot: (root: string) => void;
  onAddFolder: () => Promise<void>;
  onToggleCli: (cli: string) => void;
  onSaveWorkerConfig: () => Promise<void>;
  onDiscardWorkerConfig: () => void;
  onServiceAction: (action: "start" | "stop" | "restart") => Promise<void>;
  onRegisterAgentService: () => Promise<void>;
  onSkills: (sync: boolean) => Promise<void>;
}

export function WorkerConfigSection({
  snapshot,
  t,
  isManaged,
  allowedRoots,
  addedRootSet,
  enabledClis,
  availableCliIds,
  workerConfigDiff,
  restartRequired,
  skillsOutput,
  busyAction,
  onRemoveRoot,
  onAddFolder,
  onToggleCli,
  onSaveWorkerConfig,
  onDiscardWorkerConfig,
  onServiceAction,
  onRegisterAgentService,
  onSkills,
}: WorkerConfigSectionProps) {
  return (
    <div
      className="drawer-section"
      data-testid="allowed-roots-section"
      data-tour="companion-allowed-roots"
    >
      <div className="section-header-row">
        <h3>{t.config.rootsTitle}</h3>
        {workerConfigDiff.rootsDirty && (
          <span className="pill pill-warn" data-testid="allowed-roots-dirty-badge">
            {t.config.unsavedBadge}
          </span>
        )}
      </div>
      <p className="muted">{t.config.rootsDesc}</p>
      {snapshot.config.has_unrestricted_root && (
        <div className="alert alert-danger">{t.config.rootSlashWarning}</div>
      )}
      <ul className="root-list" style={{ marginBottom: 8 }}>
        {allowedRoots.length === 0 ? (
          <li className="muted">{t.config.noRoots}</li>
        ) : (
          allowedRoots.map((r) => (
            <li key={r} className="root-item">
              <span className="root-item-label">
                <code>{r}</code>
                {addedRootSet.has(r.trim()) && (
                  <span className="pill pill-warn" data-testid="allowed-root-unsaved-tag">
                    {t.config.unsavedRootTag}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => onRemoveRoot(r)}
                data-testid={`remove-root-btn-${r}`}
              >
                {t.config.remove}
              </button>
            </li>
          ))
        )}
      </ul>
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void onAddFolder()}
          data-testid="add-root-folder-btn"
        >
          {t.config.addFolder}
        </button>
      </div>

      {workerConfigDiff.rootsDirty && (
        <div
          className="config-action-bar config-action-bar-dirty"
          role="status"
          data-testid="allowed-roots-dirty-bar"
        >
          <span className="config-action-bar-text">{t.config.unsavedRootsHint}</span>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busyAction !== null}
              onClick={() => void onSaveWorkerConfig()}
              data-testid="allowed-roots-save-btn"
            >
              {busyAction === "save_worker_cfg"
                ? t.config.savingConfigBtn
                : t.config.saveChangesBtn}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={onDiscardWorkerConfig}
              data-testid="allowed-roots-discard-btn"
            >
              {t.config.discardChangesBtn}
            </button>
          </div>
        </div>
      )}

      {restartRequired && (
        <div
          className="config-action-bar config-action-bar-restart"
          role="status"
          data-testid="roots-restart-required-bar"
        >
          <span className="config-action-bar-text">{t.config.restartRequiredBanner}</span>
          <div className="row-actions">
            {isManaged || snapshot.service.installed ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyAction !== null}
                onClick={() => void onServiceAction("restart")}
                data-testid="roots-restart-agent-now-btn"
              >
                {busyAction === "restart"
                  ? t.config.restartingAgentBtn
                  : t.config.restartAgentNowBtn}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyAction !== null}
                onClick={() => void onRegisterAgentService()}
                data-testid="roots-restart-agent-now-btn"
              >
                {t.dashboard.installService}
              </button>
            )}
          </div>
        </div>
      )}

      <div data-testid="companion-clis-section" data-tour="companion-clis-section">
        <div className="section-header-row" style={{ marginTop: 12 }}>
          <h3>{t.config.clisTitle}</h3>
          {workerConfigDiff.clisDirty && (
            <span className="pill pill-warn" data-testid="enabled-clis-dirty-badge">
              {t.config.unsavedBadge}
            </span>
          )}
        </div>
        <div className="cli-checks">
          {availableCliIds.map((cli) => (
            <label key={cli} className="checkbox-row">
              <input
                type="checkbox"
                checked={enabledClis.includes(cli)}
                onChange={() => onToggleCli(cli)}
              />
              <code>{cli}</code>
            </label>
          ))}
        </div>

        <div className="row-actions" style={{ marginTop: 8 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busyAction !== null}
            onClick={() => void onSaveWorkerConfig()}
            data-testid="save-worker-config-btn"
          >
            {busyAction === "save_worker_cfg"
              ? t.config.savingConfigBtn
              : t.config.saveConfig}
          </button>
          {workerConfigDiff.hasUnsavedChanges && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={onDiscardWorkerConfig}
              data-testid="discard-worker-config-btn"
            >
              {t.config.discardChangesBtn}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void onSkills(false)}
          >
            {t.config.skillsCheck}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void onSkills(true)}
          >
            {t.config.skillsSync}
          </button>
        </div>
        {skillsOutput && <pre className="output-pre">{skillsOutput}</pre>}
      </div>
    </div>
  );
}
