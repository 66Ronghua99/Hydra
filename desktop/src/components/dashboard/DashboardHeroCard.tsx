import React from "react";
import type { DesktopMessages } from "../../i18n/en";
import type {
  EffectiveCompanionMode,
  EnvironmentSnapshot,
  HubNetworkMode,
} from "../../utils/tauriApi";

export interface DashboardHeroCardProps {
  snapshot: EnvironmentSnapshot;
  mode: Exclude<EffectiveCompanionMode, "unconfigured">;
  effectiveHubUrl: string;
  t: DesktopMessages;
  hasWorkerOnHost: boolean;
  hubRunning: boolean;
  hubCrashed: boolean;
  agentRunning: boolean;
  agentCrashed: boolean;
  showNonTsWarning: boolean;
  workerConflict: boolean;
  onOpenWorkbench: () => void;
  onOpenQr: () => void;
  onOpenNetworkSwitch: (targetMode: HubNetworkMode) => void;
}

export function DashboardHeroCard({
  snapshot,
  mode,
  effectiveHubUrl,
  t,
  hasWorkerOnHost,
  hubRunning,
  hubCrashed,
  agentRunning,
  agentCrashed,
  showNonTsWarning,
  workerConflict,
  onOpenWorkbench,
  onOpenQr,
  onOpenNetworkSwitch,
}: DashboardHeroCardProps) {
  const roleBadgeLabel =
    mode === "worker" && snapshot.config.machine_name
      ? `${t.roles.worker} · ${snapshot.config.machine_name}`
      : mode === "local" && snapshot.config.machine_name
        ? `${t.roles.local} · ${snapshot.config.machine_name}`
        : t.roles[mode];

  const statusPill = (() => {
    if (mode === "local") {
      if (hubCrashed || agentCrashed) {
        return { cls: "pill-danger", text: t.dashboard.processCrashedBadge };
      }
      const allHealthy = hubRunning && (!snapshot.config.config_exists || agentRunning);
      return allHealthy
        ? { cls: "pill-ok", text: t.status.running }
        : { cls: "pill-warn", text: t.status.stopped };
    }
    if (mode === "hub") {
      if (hubCrashed) {
        return { cls: "pill-danger", text: t.dashboard.processCrashedBadge };
      }
      return hubRunning
        ? { cls: "pill-ok", text: t.status.running }
        : { cls: "pill-neutral", text: t.status.ready };
    }
    if (mode === "worker") {
      if (agentCrashed) {
        return { cls: "pill-danger", text: t.dashboard.processCrashedBadge };
      }
      return agentRunning
        ? { cls: "pill-ok", text: t.status.running }
        : { cls: "pill-warn", text: t.status.stopped };
    }
    return { cls: "pill-ok", text: t.status.ready };
  })();

  const heroSubtitle =
    mode === "local"
      ? t.dashboard.heroLocalHostedAt
      : mode === "hub"
        ? t.dashboard.heroHubHostedAt
        : mode === "worker"
          ? t.dashboard.heroConnectedTo
          : t.dashboard.heroLauncherReady;

  return (
    <section className="hero-card" data-testid="dashboard-hero-card" data-tour="dashboard-hero-card">
      <div className="hero-header">
        <div>
          <div className="hero-badges">
            <span className="pill pill-role" data-testid="dashboard-role-badge">
              {roleBadgeLabel}
            </span>
            <span className={`pill ${statusPill.cls}`}>{statusPill.text}</span>
            {hasWorkerOnHost && (
              <span className="pill pill-neutral">
                {snapshot.config.mode === "control" ? t.status.control : t.status.readonly}
              </span>
            )}
          </div>
          <p className="muted" style={{ marginTop: 6 }}>
            {heroSubtitle}
          </p>
        </div>
      </div>

      <div className="hero-url" data-testid="dashboard-hub-url">
        {effectiveHubUrl || t.status.noPinnedHub}
      </div>

      {showNonTsWarning && (
        <div className="alert alert-warn" style={{ marginBottom: 0 }}>
          {t.status.nonTailscaleWarning}
        </div>
      )}
      {workerConflict && (
        <div className="alert alert-warn" style={{ marginBottom: 0 }}>
          {t.status.workerConflictWarning}
        </div>
      )}

      <div className="hero-actions">
        <button
          type="button"
          className="btn btn-primary btn-hero"
          disabled={!effectiveHubUrl}
          onClick={onOpenWorkbench}
          data-testid="open-workbench-btn"
          data-tour="companion-open-workbench"
        >
          {t.openWorkbench}
        </button>
        {mode === "local" ? (
          <button
            type="button"
            className="btn btn-secondary btn-hero"
            onClick={() => onOpenNetworkSwitch("tailscale")}
            data-testid="enable-remote-access-btn"
          >
            {t.dashboard.enableRemoteAccessBtn}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-secondary btn-hero"
            disabled={!effectiveHubUrl}
            onClick={onOpenQr}
            data-testid="open-qr-btn"
          >
            {t.mobileQrBtn}
          </button>
        )}
      </div>
    </section>
  );
}
