import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import type {
  BinaryCheck,
  EffectiveCompanionMode,
  EnvironmentSnapshot,
  HubNetworkMode,
} from "../../utils/tauriApi";

export interface HubRoleCardProps {
  snapshot: EnvironmentSnapshot;
  mode: Exclude<EffectiveCompanionMode, "unconfigured">;
  t: DesktopMessages;
  isManaged: boolean;
  hubRunning: boolean;
  hubCrashed: boolean;
  agentRunning: boolean;
  agentCrashed: boolean;
  hubBin: BinaryCheck;
  hydraBin: BinaryCheck;
  busyAction: string | null;
  onHubServiceAction: (action: "start" | "stop" | "restart") => Promise<void>;
  onInstallBins: (components: Array<"agent" | "hub">) => Promise<void>;
  onRegisterHubService: () => Promise<void>;
  onOpenNetworkSwitch: (targetMode: HubNetworkMode) => void;
  onOpenWizard: (branch?: "choose" | "local" | "worker" | "hub") => void;
}

export function HubRoleCard({
  snapshot,
  mode,
  t,
  isManaged,
  hubRunning,
  hubCrashed,
  agentRunning,
  agentCrashed,
  hubBin,
  hydraBin,
  busyAction,
  onHubServiceAction,
  onInstallBins,
  onRegisterHubService,
  onOpenNetworkSwitch,
  onOpenWizard,
}: HubRoleCardProps) {
  if (mode === "local") {
    return (
      <section className="card" data-testid="local-role-card" data-tour="companion-services">
        <h2>{t.dashboard.localCardTitle}</h2>
        {hubCrashed && (
          <div className="alert alert-danger" data-testid="hub-managed-crashed-alert">
            <span>
              <strong>{t.dashboard.processCrashedBadge}:</strong>{" "}
              {snapshot.hub_managed?.last_error || "Embedded Hub exited unexpectedly."}
            </span>
          </div>
        )}
        <div className="grid-cards">
          <div className="stat-card">
            <span className="label">{t.dashboard.localHubStatusLabel}</span>
            <strong>
              {hubCrashed
                ? t.dashboard.processCrashedBadge
                : hubRunning
                  ? t.status.running
                  : t.status.stopped}
            </strong>
            <span className="muted">
              {isManaged
                ? snapshot.hub_managed?.pid
                  ? `${t.wizard.embeddedReadyBadge} (PID ${snapshot.hub_managed.pid})`
                  : t.wizard.embeddedReadyBadge
                : snapshot.hub_service?.detail || t.status.missing}
            </span>
          </div>
          <div className="stat-card">
            <span className="label">{t.dashboard.localAgentStatusLabel}</span>
            <strong>
              {!snapshot.config.config_exists
                ? t.status.uninitialized
                : agentCrashed
                  ? t.dashboard.processCrashedBadge
                  : agentRunning
                    ? t.status.running
                    : t.status.stopped}
            </strong>
            <span className="muted">
              {!snapshot.config.config_exists
                ? t.config.noRoots
                : isManaged
                  ? snapshot.agent_managed?.pid
                    ? `${t.wizard.embeddedReadyBadge} (PID ${snapshot.agent_managed.pid})`
                    : t.wizard.embeddedReadyBadge
                  : snapshot.service.detail}
            </span>
          </div>
        </div>

        <div className="row-actions" style={{ marginTop: 10 }}>
          {(isManaged || snapshot.hub_service?.installed) && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onHubServiceAction("start")}
                data-testid="hub-start-btn"
              >
                {t.dashboard.startService}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onHubServiceAction("restart")}
                data-testid="hub-restart-btn"
              >
                {t.dashboard.restartService}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onHubServiceAction("stop")}
                data-testid="hub-stop-btn"
              >
                {t.dashboard.stopService}
              </button>
            </>
          )}
          {!snapshot.config.config_exists && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onOpenWizard("local")}
              data-testid="local-add-workspace-btn"
            >
              {t.dashboard.addLocalWorkspaceBtn}
            </button>
          )}
        </div>

        <div className="step-block" data-testid="network-mode-card" data-tour="companion-network-mode">
          <h3>{t.dashboard.networkModeCardTitle}</h3>
          <p className="muted">{t.dashboard.networkModeLocalDesc}</p>
          <div className="row-actions" style={{ marginTop: 6 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenNetworkSwitch("tailscale")}
              data-testid="switch-to-tailscale-btn"
            >
              {t.dashboard.switchToTailscaleBtn}
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (mode === "launcher") {
    return (
      <section className="card" data-testid="launcher-status-card" data-tour="companion-services">
        <h2>{t.dashboard.tailscaleCardTitle}</h2>
        <ul className="check-list">
          <li>
            <span>{t.status.tailscale}</span>
            <span
              className={`pill ${snapshot.tailscale.logged_in ? "pill-ok" : "pill-neutral"}`}
            >
              {snapshot.tailscale.logged_in
                ? t.status.loggedIn
                : snapshot.tailscale.installed
                  ? t.status.loggedOut
                  : t.status.optionalNotInstalled}
            </span>
          </li>
          {snapshot.tailscale.self_node?.dns_name && (
            <li>
              <span>{t.status.magicDns}</span>
              <code>{snapshot.tailscale.self_node.dns_name}</code>
            </li>
          )}
        </ul>
      </section>
    );
  }

  if (mode !== "hub") {
    return null;
  }

  return (
    <section className="card" data-testid="hub-role-card" data-tour="companion-services">
      <h2>{t.dashboard.hubCardTitle}</h2>
      {snapshot.hub_db.is_laptop && (
        <div className="alert alert-warn">{t.setup.laptopWarning}</div>
      )}
      {hubCrashed && (
        <div className="alert alert-danger" data-testid="hub-managed-crashed-alert">
          <span>
            <strong>{t.dashboard.processCrashedBadge}:</strong>{" "}
            {snapshot.hub_managed?.last_error || "Embedded Hub exited unexpectedly."}
          </span>
        </div>
      )}
      <div className="grid-cards">
        <div className="stat-card">
          <span className="label">{t.status.hubDb}</span>
          <strong>
            {snapshot.hub_db.initialized ? t.status.initialized : t.status.uninitialized}
          </strong>
          <span className="muted">{snapshot.hub_db.path}</span>
        </div>
        <div className="stat-card">
          <span className="label">{t.status.hubService}</span>
          <strong>
            {hubCrashed
              ? t.dashboard.processCrashedBadge
              : hubRunning
                ? t.status.running
                : t.status.stopped}
          </strong>
          <span className="muted">
            {isManaged
              ? snapshot.hub_managed?.pid
                ? `${t.wizard.embeddedReadyBadge} (PID ${snapshot.hub_managed.pid})`
                : t.wizard.embeddedReadyBadge
              : snapshot.hub_service?.detail || t.status.missing}
          </span>
        </div>
      </div>

      <div className="health-grid" style={{ marginTop: 10 }}>
        <div>
          <h3>{t.dashboard.hubBinariesCardTitle}</h3>
          <ul className="check-list">
            {(isManaged ? [hubBin] : [hubBin, hydraBin]).map((b) => (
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
        </div>
        <div>
          <h3>{t.dashboard.tailscaleCardTitle}</h3>
          <ul className="check-list">
            <li>
              <span>{t.status.httpsCert}</span>
              <span
                className={`pill ${snapshot.tailscale.https_enabled ? "pill-ok" : "pill-warn"}`}
              >
                {snapshot.tailscale.https_enabled ? t.status.enabled : t.status.disabled}
              </span>
            </li>
            <li>
              <span>{t.status.tailscaleServe}</span>
              <span
                className={`pill ${
                  Object.keys(snapshot.tailscale.serve_targets).length > 0
                    ? "pill-ok"
                    : "pill-warn"
                }`}
              >
                {Object.keys(snapshot.tailscale.serve_targets).length > 0
                  ? t.status.enabled
                  : t.status.disabled}
              </span>
            </li>
          </ul>
        </div>
      </div>

      <div className="row-actions" style={{ marginTop: 12 }}>
        {(isManaged || snapshot.hub_service?.installed) && (
          <>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={() => void onHubServiceAction("start")}
              data-testid="hub-start-btn"
            >
              {t.dashboard.startService}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={() => void onHubServiceAction("restart")}
              data-testid="hub-restart-btn"
            >
              {t.dashboard.restartService}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={() => void onHubServiceAction("stop")}
              data-testid="hub-stop-btn"
            >
              {t.dashboard.stopService}
            </button>
          </>
        )}
        {isManaged ? (
          !snapshot.config.config_exists && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onOpenWizard("worker")}
              data-testid="dashboard-hub-add-worker-btn"
            >
              {t.wizard.embeddedHubAlsoWorkerBtn}
            </button>
          )
        ) : (
          <>
            {(!hubBin.installed || !hydraBin.installed) && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyAction !== null}
                onClick={() => void onInstallBins(["hub", "agent"])}
              >
                {t.dashboard.reinstallBinaries}
              </button>
            )}
            {!snapshot.hub_service?.installed && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void onRegisterHubService()}
              >
                {t.dashboard.installService}
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onOpenWizard("hub")}
        >
          {t.setup.configureServe}
        </button>
      </div>

      <div className="step-block" data-testid="network-mode-card" data-tour="companion-network-mode">
        <h3>{t.dashboard.networkModeCardTitle}</h3>
        <p className="muted">{t.dashboard.networkModeTailscaleDesc}</p>
        <div className="row-actions" style={{ marginTop: 6 }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => onOpenNetworkSwitch("local")}
            data-testid="switch-to-local-btn"
          >
            {t.dashboard.switchToLocalBtn}
          </button>
        </div>
      </div>
    </section>
  );
}
