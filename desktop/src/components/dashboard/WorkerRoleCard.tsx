import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import type {
  BinaryCheck,
  EffectiveCompanionMode,
  EnvironmentSnapshot,
} from "../../utils/tauriApi";
import type { WorkerConfigDiff } from "../../utils/workerConfigHelpers";

export interface WorkerRoleCardProps {
  snapshot: EnvironmentSnapshot;
  mode: Exclude<EffectiveCompanionMode, "unconfigured">;
  t: DesktopMessages;
  isManaged: boolean;
  agentCrashed: boolean;
  agentBin: BinaryCheck;
  hydraBin: BinaryCheck;
  workerConfigDiff: WorkerConfigDiff;
  restartRequired: boolean;
  busyAction: string | null;
  onToggleMode: () => Promise<void>;
  onServiceAction: (action: "start" | "stop" | "restart") => Promise<void>;
  onRegisterAgentService: () => Promise<void>;
  onSaveWorkerConfig: () => Promise<void>;
  onDiscardWorkerConfig: () => void;
  onInstallBins: (components: Array<"agent" | "hub">) => Promise<void>;
}

export function WorkerRoleCard({
  snapshot,
  mode,
  t,
  isManaged,
  agentCrashed,
  agentBin,
  hydraBin,
  workerConfigDiff,
  restartRequired,
  busyAction,
  onToggleMode,
  onServiceAction,
  onRegisterAgentService,
  onSaveWorkerConfig,
  onDiscardWorkerConfig,
  onInstallBins,
}: WorkerRoleCardProps) {
  return (
    <section
      className="card"
      data-testid="worker-role-card"
      data-tour={mode === "worker" ? "companion-services" : undefined}
    >
      <div className="update-row">
        <h2>{t.dashboard.serviceCardTitle}</h2>
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busyAction !== null}
            onClick={() => void onToggleMode()}
          >
            {t.dashboard.toggleMode}
          </button>
          {isManaged || snapshot.service.installed ? (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onServiceAction("start")}
                data-testid="agent-start-btn"
              >
                {t.dashboard.startService}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onServiceAction("restart")}
                data-testid="agent-restart-btn"
              >
                {t.dashboard.restartService}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onServiceAction("stop")}
                data-testid="agent-stop-btn"
              >
                {t.dashboard.stopService}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busyAction !== null}
              onClick={() => void onRegisterAgentService()}
            >
              {t.dashboard.installService}
            </button>
          )}
        </div>
      </div>

      {agentCrashed && (
        <div className="alert alert-danger" data-testid="agent-managed-crashed-alert">
          <span>
            <strong>{t.dashboard.processCrashedBadge}:</strong>{" "}
            {snapshot.agent_managed?.last_error || "Embedded Agent exited unexpectedly."}
          </span>
        </div>
      )}

      {workerConfigDiff.hasUnsavedChanges && (
        <div
          className="config-action-bar config-action-bar-dirty"
          role="status"
          data-testid="worker-config-dirty-banner"
        >
          <span className="config-action-bar-text">
            <strong>{t.config.unsavedBadge}:</strong> {t.config.unsavedWorkerBanner}
          </span>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busyAction !== null}
              onClick={() => void onSaveWorkerConfig()}
              data-testid="worker-dirty-banner-save-btn"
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
              data-testid="worker-dirty-banner-discard-btn"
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
          data-testid="agent-restart-required-banner"
        >
          <span className="config-action-bar-text">{t.config.restartRequiredBanner}</span>
          <div className="row-actions">
            {isManaged || snapshot.service.installed ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyAction !== null}
                onClick={() => void onServiceAction("restart")}
                data-testid="restart-agent-now-btn"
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
                data-testid="restart-agent-now-btn"
              >
                {t.dashboard.installService}
              </button>
            )}
          </div>
        </div>
      )}

      <p className="muted">
        {isManaged
          ? snapshot.agent_managed?.pid
            ? `${t.wizard.embeddedReadyBadge} (PID ${snapshot.agent_managed.pid})`
            : t.wizard.embeddedReadyBadge
          : snapshot.service.detail}
      </p>

      <div className="health-grid" style={{ marginTop: 10 }}>
        <div>
          <h3>{t.dashboard.binariesCardTitle}</h3>
          <ul className="check-list">
            {(isManaged ? [agentBin] : [agentBin, hydraBin]).map((b) => (
              <li key={b.id}>
                <code>{b.id}</code>
                <span className={`pill ${b.installed ? "pill-ok" : "pill-warn"}`}>
                  {b.installed
                    ? isManaged
                      ? t.wizard.embeddedReadyBadge
                      : t.status.installed
                    : t.status.missing}
                </span>
              </li>
            ))}
          </ul>
          {!isManaged && (!agentBin.installed || !hydraBin.installed) && (
            <button
              type="button"
              className="btn btn-primary"
              style={{ marginTop: 8 }}
              disabled={busyAction !== null}
              onClick={() => void onInstallBins(["agent"])}
              data-testid="worker-install-bins-btn"
            >
              {t.dashboard.reinstallBinaries}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
