import React, { useEffect, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  allCodingClisMissing,
  getBinaryCheck,
  isNonTailscaleRemoteUrl,
  redactProxyUrlForDisplay,
} from "../utils/companionHelpers";
import { isForbiddenWorkspaceRoot } from "../utils/enrollParser";
import {
  getRedactedDiagnostics,
  getSkillsStatus,
  installAgentService,
  installHubService,
  installHydraBinaries,
  manageHubService,
  manageManagedProcess,
  manageUserService,
  openLogsFolder,
  pickWorkspaceDirectory,
  saveCompanionPreferences,
  setPinnedHubUrl,
  stageBundledBinaries,
  syncSkills,
  toggleMachineMode,
  updateAgentConfig,
  type ApplyUpdateResult,
  type CompanionUpdateChannel,
  type EffectiveCompanionMode,
  type EnvironmentSnapshot,
  type HubNetworkMode,
  type UpdateCheckResult,
} from "../utils/tauriApi";
import { UpdateCard } from "./UpdateCard";

const ALL_CLIS = ["agy", "codex", "omp", "kimi-code"] as const;

const WINDOWS_CLI_INSTALL_GUIDES: Array<{ id: (typeof ALL_CLIS)[number]; command: string }> = [
  { id: "codex", command: "npm install -g @openai/codex" },
  { id: "agy", command: "irm https://antigravity.google/install.ps1 | iex" },
  { id: "kimi-code", command: "irm https://code.kimi.com/install.ps1 | iex" },
  { id: "omp", command: "npm install -g @oh-my-pi/pi-coding-agent" },
];

export interface RoleDashboardProps {
  snapshot: EnvironmentSnapshot;
  mode: Exclude<EffectiveCompanionMode, "unconfigured">;
  effectiveHubUrl: string;
  t: DesktopMessages;
  onOpenWorkbench: () => void;
  onOpenQr: () => void;
  onOpenNetworkSwitch: (targetMode: HubNetworkMode) => void;
  onOpenWizard: (branch?: "choose" | "local" | "worker" | "hub") => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
  initialSettingsOpen?: boolean;
  initialUpdateCheck?: UpdateCheckResult | null;
  initialApplyResult?: ApplyUpdateResult | null;
}

export function RoleDashboard({
  snapshot,
  mode,
  effectiveHubUrl,
  t,
  onOpenWorkbench,
  onOpenQr,
  onOpenNetworkSwitch,
  onOpenWizard,
  onRefresh,
  onBanner,
  initialSettingsOpen = false,
  initialUpdateCheck = null,
  initialApplyResult = null,
}: RoleDashboardProps) {
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [channel, setChannel] = useState<CompanionUpdateChannel>(
    (snapshot.companion_prefs?.update_channel as CompanionUpdateChannel) || "auto"
  );
  const [mirrorUrl, setMirrorUrl] = useState(snapshot.companion_prefs?.update_mirror_url ?? "");
  const [proxyInput, setProxyInput] = useState("");
  const [launcherUrlInput, setLauncherUrlInput] = useState(
    snapshot.companion_prefs?.pinned_hub_url ?? effectiveHubUrl
  );

  const [allowedRoots, setAllowedRoots] = useState<string[]>(snapshot.config.allowed_roots);
  const [enabledClis, setEnabledClis] = useState<string[]>(snapshot.config.enabled_clis);
  const [machineMode, setMachineMode] = useState<"control" | "readonly">(
    snapshot.config.mode === "control" ? "control" : "readonly"
  );
  const [skillsOutput, setSkillsOutput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setAllowedRoots(snapshot.config.allowed_roots);
    setEnabledClis(snapshot.config.enabled_clis);
    setMachineMode(snapshot.config.mode === "control" ? "control" : "readonly");
    setChannel(
      (snapshot.companion_prefs?.update_channel as CompanionUpdateChannel) || "auto"
    );
    setMirrorUrl(snapshot.companion_prefs?.update_mirror_url ?? "");
    setLauncherUrlInput(snapshot.companion_prefs?.pinned_hub_url ?? effectiveHubUrl);
  }, [snapshot, effectiveHubUrl]);

  const isManaged = Boolean(snapshot.managed_mode || snapshot.platform === "windows");
  const agentBin = getBinaryCheck(snapshot, "agent-server");
  const hydraBin = getBinaryCheck(snapshot, "hydra");
  const hubBin = getBinaryCheck(snapshot, "hub");
  const hasWorkerOnHost =
    mode === "worker" || ((mode === "hub" || mode === "local") && snapshot.config.config_exists);
  const hubManagedState = snapshot.hub_managed?.state || "stopped";
  const agentManagedState = snapshot.agent_managed?.state || "stopped";
  const hubRunning = isManaged
    ? hubManagedState === "running"
    : Boolean(snapshot.hub_service?.running);
  const hubCrashed = isManaged && hubManagedState === "crashed";
  const agentRunning = isManaged ? agentManagedState === "running" : snapshot.service.running;
  const agentCrashed = isManaged && agentManagedState === "crashed";
  // Local mode hides nonTailscaleWarning (`[L-SW-1]`).
  const showNonTsWarning = mode !== "local" && isNonTailscaleRemoteUrl(effectiveHubUrl);
  const workerConflict =
    mode !== "local" &&
    snapshot.config.config_exists &&
    Boolean(snapshot.companion_prefs?.pinned_hub_url) &&
    Boolean(snapshot.config.hub_url) &&
    snapshot.companion_prefs?.pinned_hub_url !== snapshot.config.hub_url;
  const savedRedactedProxy = redactProxyUrlForDisplay(snapshot.companion_prefs?.update_proxy_url);

  const handleChannelChange = async (next: CompanionUpdateChannel) => {
    setChannel(next);
    try {
      await saveCompanionPreferences({ update_channel: next });
    } catch {
      // Non-fatal in headless preview
    }
  };

  const handleServiceAction = async (action: "start" | "stop" | "restart") => {
    setBusyAction(action);
    try {
      if (isManaged) {
        await manageManagedProcess("agent", action);
      } else {
        await manageUserService(action);
      }
      await onRefresh();
      onBanner("ok", `${t.dashboard.serviceActionDone} ${action}`);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleHubServiceAction = async (action: "start" | "stop" | "restart") => {
    setBusyAction(`hub_${action}`);
    try {
      if (isManaged) {
        await manageManagedProcess("hub", action);
      } else {
        await manageHubService(action);
      }
      await onRefresh();
      onBanner("ok", `${t.dashboard.hubActionDone} ${action}`);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleForceSyncBundled = async () => {
    setBusyAction("force_sync_bundled");
    try {
      const res = await stageBundledBinaries({ force_sync: true });
      await onRefresh();
      const summary = res.items.map((it) => `${it.name}:${it.action}`).join(", ");
      onBanner("ok", `${t.dashboard.bundledSyncDone} ${summary}`);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  };

  const handleCopyDiagnostics = async () => {
    setBusyAction("copy_diag");
    try {
      const summary = await getRedactedDiagnostics();
      await navigator.clipboard.writeText(summary);
      onBanner("ok", t.dashboard.diagnosticsCopiedNotice);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleMode = async () => {
    setBusyAction("toggle_mode");
    try {
      const updated = await toggleMachineMode();
      setMachineMode(updated.mode === "control" ? "control" : "readonly");
      await onRefresh();
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallBins = async (components: Array<"agent" | "hub">) => {
    setBusyAction("install_bins");
    try {
      const res = await installHydraBinaries(components, {
        channel,
        mirrorUrl: mirrorUrl.trim() || undefined,
        proxyUrl: proxyInput.trim() || snapshot.companion_prefs?.update_proxy_url || undefined,
      });
      await onRefresh();
      onBanner(
        "ok",
        `${t.dashboard.installedBinariesDone} ${res.installed.map((i) => i.name).join(", ")} (${res.version_tag})`
      );
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegisterAgentService = async () => {
    setBusyAction("install_agent_svc");
    try {
      const res = await installAgentService();
      await onRefresh();
      onBanner("ok", res.detail);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegisterHubService = async () => {
    if (!effectiveHubUrl) {
      onOpenWizard("hub");
      return;
    }
    setBusyAction("install_hub_svc");
    try {
      const res = await installHubService({ publicUrl: effectiveHubUrl });
      await onRefresh();
      onBanner("ok", res.detail);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveLauncherUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction("save_launcher");
    try {
      const res = await setPinnedHubUrl(launcherUrlInput);
      await onRefresh();
      onBanner(
        "ok",
        res.worker_hub_url_conflict
          ? t.status.workerConflictWarning
          : `${t.dashboard.heroConnectedTo} ${res.pinned_hub_url}`
      );
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveNetworkPrefs = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction("save_net");
    try {
      await saveCompanionPreferences({
        update_channel: channel,
        update_mirror_url: mirrorUrl.trim(),
        ...(proxyInput.trim() ? { update_proxy_url: proxyInput.trim() } : {}),
      });
      setProxyInput("");
      await onRefresh();
      onBanner("ok", t.config.savedNotice);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearProxy = async () => {
    setBusyAction("clear_proxy");
    try {
      await saveCompanionPreferences({ update_proxy_url: "" });
      setProxyInput("");
      await onRefresh();
      onBanner("ok", t.config.savedNotice);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddFolder = async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return;
      if (isForbiddenWorkspaceRoot(picked, snapshot.platform)) {
        onBanner("error", t.config.rootSlashWarning);
        return;
      }
      if (!allowedRoots.includes(picked)) {
        setAllowedRoots([...allowedRoots, picked]);
      }
    } catch (err) {
      onBanner("error", String(err));
    }
  };

  const handleSaveWorkerConfig = async () => {
    setBusyAction("save_worker_cfg");
    try {
      const updated = await updateAgentConfig({
        mode: machineMode,
        allowed_roots: allowedRoots,
        enabled_clis: enabledClis,
      });
      setAllowedRoots(updated.allowed_roots);
      setEnabledClis(updated.enabled_clis);
      setMachineMode(updated.mode === "control" ? "control" : "readonly");
      await onRefresh();
      onBanner("ok", t.config.savedNotice);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSkills = async (sync: boolean) => {
    try {
      const res = sync ? await syncSkills() : await getSkillsStatus();
      setSkillsOutput(res.message);
    } catch (err) {
      onBanner("error", String(err));
    }
  };

  const handleOpenLogs = async () => {
    try {
      await openLogsFolder();
    } catch (err) {
      onBanner("error", String(err));
    }
  };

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
    <div data-testid={`dashboard-mode-${mode}`}>
      {/* Hero Card */}
      <section className="hero-card" data-testid="dashboard-hero-card">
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

      {mode === "local" && (
        <section className="card" data-testid="local-role-card">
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
                  onClick={() => void handleHubServiceAction("start")}
                  data-testid="hub-start-btn"
                >
                  {t.dashboard.startService}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleHubServiceAction("restart")}
                  data-testid="hub-restart-btn"
                >
                  {t.dashboard.restartService}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleHubServiceAction("stop")}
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

          <div className="step-block" data-testid="network-mode-card">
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
      )}

      {/* Role-Specific Health & Controls */}
      {mode === "launcher" && (
        <section className="card" data-testid="launcher-status-card">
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
      )}

      {mode === "hub" && (
        <section className="card" data-testid="hub-role-card">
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
                  onClick={() => void handleHubServiceAction("start")}
                  data-testid="hub-start-btn"
                >
                  {t.dashboard.startService}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleHubServiceAction("restart")}
                  data-testid="hub-restart-btn"
                >
                  {t.dashboard.restartService}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleHubServiceAction("stop")}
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
                    onClick={() => void handleInstallBins(["hub", "agent"])}
                  >
                    {t.dashboard.reinstallBinaries}
                  </button>
                )}
                {!snapshot.hub_service?.installed && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => void handleRegisterHubService()}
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

          <div className="step-block" data-testid="network-mode-card">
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
      )}

      {hasWorkerOnHost && (
        <section className="card" data-testid="worker-role-card">
          <div className="update-row">
            <h2>{t.dashboard.serviceCardTitle}</h2>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void handleToggleMode()}
              >
                {t.dashboard.toggleMode}
              </button>
              {isManaged || snapshot.service.installed ? (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => void handleServiceAction("start")}
                    data-testid="agent-start-btn"
                  >
                    {t.dashboard.startService}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => void handleServiceAction("restart")}
                    data-testid="agent-restart-btn"
                  >
                    {t.dashboard.restartService}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => void handleServiceAction("stop")}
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
                  onClick={() => void handleRegisterAgentService()}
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
                  onClick={() => void handleInstallBins(["agent"])}
                  data-testid="worker-install-bins-btn"
                >
                  {t.dashboard.reinstallBinaries}
                </button>
              )}
            </div>

            <div>
              <h3>{t.dashboard.codingClisTitle}</h3>
              <ul className="check-list" data-testid="coding-clis-list">
                {snapshot.coding_clis.map((cli) => (
                  <li key={cli.id}>
                    <code>{cli.id}</code>
                    <span
                      className={`pill ${cli.installed ? "pill-ok" : "pill-neutral"}`}
                      data-testid={`cli-pill-${cli.id}`}
                    >
                      {cli.installed ? t.status.installed : t.status.optionalNotInstalled}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {allCodingClisMissing(snapshot) && (
            <div className="alert alert-info" style={{ marginTop: 10, marginBottom: 0 }}>
              {t.dashboard.codingClisAllMissingHint}
            </div>
          )}

          {isManaged && (
            <details
              className="advanced-details"
              style={{ marginTop: 10 }}
              data-testid="windows-cli-install-guides"
            >
              <summary>{t.dashboard.windowsCliInstallTitle}</summary>
              <div className="cli-guide-list">
                {WINDOWS_CLI_INSTALL_GUIDES.map((guide) => (
                  <div key={guide.id} className="cmd-box" style={{ margin: 0 }}>
                    <div className="cmd-row">
                      <span>
                        <strong>{guide.id}:</strong> <code>{guide.command}</code>
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => void handleCopyText(`cli-${guide.id}`, guide.command)}
                      >
                        {copiedKey === `cli-${guide.id}` ? t.copied : t.copy}
                      </button>
                    </div>
                    {guide.id === "kimi-code" && (
                      <p className="muted" style={{ marginTop: 4, marginBottom: 0 }}>
                        {t.dashboard.kimiGitBashHint}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </section>
      )}

      {/* Companion Self-Update Card */}
      <UpdateCard
        currentVersion={snapshot.companion_version || "0.1.0"}
        channel={channel}
        mirrorUrl={mirrorUrl}
        proxyUrl={snapshot.companion_prefs?.update_proxy_url}
        t={t}
        onChannelChange={(ch) => void handleChannelChange(ch)}
        onBanner={onBanner}
        initialUpdateCheck={initialUpdateCheck}
        initialApplyResult={initialApplyResult}
      />

      {/* Collapsible Settings / Advanced / Switch Role Drawer */}
      <button
        type="button"
        className="drawer-toggle"
        aria-expanded={settingsOpen}
        onClick={() => setSettingsOpen((v) => !v)}
        data-testid="settings-drawer-toggle"
      >
        <span>{t.dashboard.settingsDrawerToggle}</span>
        <span>{settingsOpen ? "▴" : "▾"}</span>
      </button>

      {settingsOpen && (
        <section className="drawer-panel" data-testid="settings-drawer">
          {/* 1. Launcher Hub URL */}
          <div className="drawer-section">
            <h3>{t.dashboard.launcherUrlSection}</h3>
            <form className="form-grid" onSubmit={handleSaveLauncherUrl}>
              <label>
                {t.wizard.launcherHubUrlLabel}
                <input
                  type="url"
                  required
                  value={launcherUrlInput}
                  onChange={(e) => setLauncherUrlInput(e.target.value)}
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
          {hasWorkerOnHost && (
            <div className="drawer-section">
              <h3>{t.config.rootsTitle}</h3>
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
                      <code>{r}</code>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setAllowedRoots(allowedRoots.filter((x) => x !== r))}
                      >
                        {t.config.remove}
                      </button>
                    </li>
                  ))
                )}
              </ul>
              <button type="button" className="btn btn-secondary" onClick={handleAddFolder}>
                {t.config.addFolder}
              </button>

              <h3>{t.config.clisTitle}</h3>
              <div className="cli-checks">
                {ALL_CLIS.map((cli) => (
                  <label key={cli} className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={enabledClis.includes(cli)}
                      onChange={() =>
                        setEnabledClis((prev) =>
                          prev.includes(cli) ? prev.filter((x) => x !== cli) : [...prev, cli]
                        )
                      }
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
                  onClick={() => void handleSaveWorkerConfig()}
                >
                  {t.config.saveConfig}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleSkills(false)}
                >
                  {t.config.skillsCheck}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleSkills(true)}
                >
                  {t.config.skillsSync}
                </button>
              </div>
              {skillsOutput && <pre className="output-pre">{skillsOutput}</pre>}
            </div>
          )}

          {/* 3. Update channel / mirror / proxy */}
          <div className="drawer-section">
            <h3>{t.dashboard.updatePrefsSection}</h3>
            <form className="form-grid" onSubmit={handleSaveNetworkPrefs}>
              <label>
                {t.wizard.mirrorLabel}
                <input
                  type="url"
                  placeholder="https://mirror.example.com"
                  value={mirrorUrl}
                  onChange={(e) => setMirrorUrl(e.target.value)}
                />
              </label>
              <label>
                {t.wizard.proxyLabel}
                <input
                  type="text"
                  placeholder={savedRedactedProxy || "http://127.0.0.1:7890"}
                  value={proxyInput}
                  onChange={(e) => setProxyInput(e.target.value)}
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
                    onClick={() => void handleClearProxy()}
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
                  onClick={() => void handleForceSyncBundled()}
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
              <button type="button" className="btn btn-secondary" onClick={handleOpenLogs}>
                {t.openLogs}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() => void handleCopyDiagnostics()}
                data-testid="copy-diagnostics-btn"
              >
                {t.dashboard.copyDiagnosticsBtn}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
