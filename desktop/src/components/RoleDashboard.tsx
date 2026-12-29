import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  getBinaryCheck,
  isNonTailscaleRemoteUrl,
  redactProxyUrlForDisplay,
} from "../utils/companionHelpers";
import type {
  ApplyUpdateResult,
  CompanionUpdateChannel,
  EffectiveCompanionMode,
  EnvironmentSnapshot,
  HubNetworkMode,
  UpdateCheckResult,
} from "../utils/tauriApi";
import {
  ALL_CLIS,
  computeWorkerConfigDiff,
  normalizeWorkerConfigDraft,
  reconcileDraftOnSnapshotRefresh,
  WINDOWS_CLI_INSTALL_GUIDES,
  type WorkerConfigDraft,
} from "../utils/workerConfigHelpers";
import { CodingClisCard } from "./CodingClisCard";
import { DashboardHeroCard } from "./dashboard/DashboardHeroCard";
import { DiagnosticsSection, UnsavedRestartConfirmModal } from "./dashboard/DiagnosticsSection";
import { HubRoleCard } from "./dashboard/HubRoleCard";
import { createRoleDashboardActions } from "./dashboard/useRoleDashboardActions";
import { WorkerConfigSection } from "./dashboard/WorkerConfigSection";
import { WorkerRoleCard } from "./dashboard/WorkerRoleCard";
import { UpdateCard } from "./UpdateCard";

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
  onDirtyStateChange?: (dirty: boolean) => void;
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  initialSettingsOpen?: boolean;
  initialUpdateCheck?: UpdateCheckResult | null;
  initialApplyResult?: ApplyUpdateResult | null;
  initialDraftAllowedRoots?: string[];
  initialDraftEnabledClis?: string[];
  initialRestartRequired?: boolean;
  initialUnsavedRestartConfirmOpen?: boolean;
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
  onDirtyStateChange,
  settingsOpen: controlledSettingsOpen,
  onSettingsOpenChange,
  initialSettingsOpen = false,
  initialUpdateCheck = null,
  initialApplyResult = null,
  initialDraftAllowedRoots,
  initialDraftEnabledClis,
  initialRestartRequired = false,
  initialUnsavedRestartConfirmOpen = false,
}: RoleDashboardProps) {
  const [internalSettingsOpen, setInternalSettingsOpen] = useState(initialSettingsOpen);
  const settingsOpen =
    controlledSettingsOpen !== undefined ? controlledSettingsOpen : internalSettingsOpen;
  const setSettingsOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(settingsOpen) : next;
    if (controlledSettingsOpen === undefined) {
      setInternalSettingsOpen(resolved);
    }
    onSettingsOpenChange?.(resolved);
  };
  const [channel, setChannel] = useState<CompanionUpdateChannel>(
    (snapshot.companion_prefs?.update_channel as CompanionUpdateChannel) || "auto"
  );
  const [mirrorUrl, setMirrorUrl] = useState(snapshot.companion_prefs?.update_mirror_url ?? "");
  const [proxyInput, setProxyInput] = useState("");
  const [launcherUrlInput, setLauncherUrlInput] = useState(
    snapshot.companion_prefs?.pinned_hub_url ?? effectiveHubUrl
  );

  const initialBaseline = normalizeWorkerConfigDraft(snapshot.config);
  const [baselineConfig, setBaselineConfig] = useState<WorkerConfigDraft>(initialBaseline);
  const baselineRef = useRef<WorkerConfigDraft>(initialBaseline);

  const [allowedRoots, setAllowedRoots] = useState<string[]>(
    initialDraftAllowedRoots ?? initialBaseline.allowedRoots
  );
  const [enabledClis, setEnabledClis] = useState<string[]>(
    initialDraftEnabledClis ?? initialBaseline.enabledClis
  );
  const [machineMode, setMachineMode] = useState<"control" | "readonly">(
    initialBaseline.machineMode
  );
  const draftRef = useRef<WorkerConfigDraft>({ allowedRoots, enabledClis, machineMode });
  draftRef.current = { allowedRoots, enabledClis, machineMode };

  const [restartRequired, setRestartRequired] = useState<boolean>(initialRestartRequired);
  const [unsavedRestartConfirmOpen, setUnsavedRestartConfirmOpen] = useState<boolean>(
    initialUnsavedRestartConfirmOpen
  );
  const [skillsOutput, setSkillsOutput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const workerConfigDiff = useMemo(
    () => computeWorkerConfigDiff({ allowedRoots, enabledClis, machineMode }, baselineConfig),
    [allowedRoots, enabledClis, machineMode, baselineConfig]
  );

  const availableCliIds = useMemo<string[]>(() => {
    if (snapshot.cli_specs && snapshot.cli_specs.length > 0) {
      return snapshot.cli_specs.map((spec) => spec.id);
    }
    return [...ALL_CLIS];
  }, [snapshot.cli_specs]);

  const windowsInstallGuides = useMemo<
    Array<{ id: string; command: string; requiresGitBash: boolean }>
  >(() => {
    if (snapshot.cli_specs && snapshot.cli_specs.length > 0) {
      return snapshot.cli_specs
        .filter((spec) => Boolean(spec.windows_install_command))
        .map((spec) => ({
          id: spec.id,
          command: spec.windows_install_command,
          requiresGitBash: Boolean(spec.requires_git_bash_on_windows),
        }));
    }
    return WINDOWS_CLI_INSTALL_GUIDES;
  }, [snapshot.cli_specs]);

  const addedRootSet = useMemo(
    () => new Set(workerConfigDiff.addedRoots),
    [workerConfigDiff.addedRoots]
  );

  useEffect(() => {
    onDirtyStateChange?.(workerConfigDiff.hasUnsavedChanges);
  }, [workerConfigDiff.hasUnsavedChanges, onDirtyStateChange]);

  useEffect(() => {
    return () => {
      onDirtyStateChange?.(false);
    };
  }, [onDirtyStateChange]);

  const firstSnapshotEffectRef = useRef(true);
  useEffect(() => {
    if (firstSnapshotEffectRef.current) {
      firstSnapshotEffectRef.current = false;
      return;
    }
    const incoming = normalizeWorkerConfigDraft(snapshot.config);
    const reconciled = reconcileDraftOnSnapshotRefresh({
      draft: draftRef.current,
      baseline: baselineRef.current,
      incoming,
    });
    baselineRef.current = reconciled.nextBaseline;
    setBaselineConfig(reconciled.nextBaseline);
    setAllowedRoots(reconciled.nextDraft.allowedRoots);
    setEnabledClis(reconciled.nextDraft.enabledClis);
    setMachineMode(reconciled.nextDraft.machineMode);
    setChannel(
      (snapshot.companion_prefs?.update_channel as CompanionUpdateChannel) || "auto"
    );
    setMirrorUrl(snapshot.companion_prefs?.update_mirror_url ?? "");
    setLauncherUrlInput(snapshot.companion_prefs?.pinned_hub_url ?? effectiveHubUrl);
  }, [snapshot, effectiveHubUrl]);

  useEffect(() => {
    if (!unsavedRestartConfirmOpen || typeof window === "undefined") return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && busyAction === null) {
        ev.preventDefault();
        setUnsavedRestartConfirmOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [unsavedRestartConfirmOpen, busyAction]);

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
  const showNonTsWarning = mode !== "local" && isNonTailscaleRemoteUrl(effectiveHubUrl);
  const workerConflict =
    mode !== "local" &&
    snapshot.config.config_exists &&
    Boolean(snapshot.companion_prefs?.pinned_hub_url) &&
    Boolean(snapshot.config.hub_url) &&
    snapshot.companion_prefs?.pinned_hub_url !== snapshot.config.hub_url;
  const savedRedactedProxy = redactProxyUrlForDisplay(snapshot.companion_prefs?.update_proxy_url);

  const applySyncedWorkerConfig = (cfg: {
    allowed_roots: string[];
    enabled_clis: string[];
    mode: string;
  }) => {
    const synced = normalizeWorkerConfigDraft(cfg);
    baselineRef.current = synced;
    draftRef.current = synced;
    setBaselineConfig(synced);
    setAllowedRoots(synced.allowedRoots);
    setEnabledClis(synced.enabledClis);
    setMachineMode(synced.machineMode);
  };

  const actions = createRoleDashboardActions({
    snapshot,
    effectiveHubUrl,
    t,
    isManaged,
    channel,
    mirrorUrl,
    proxyInput,
    launcherUrlInput,
    allowedRoots,
    workerConfigDiff,
    draftRef,
    baselineRef,
    applySyncedWorkerConfig,
    setChannel,
    setProxyInput,
    setAllowedRoots,
    setMachineMode,
    setBaselineConfig,
    setRestartRequired,
    setUnsavedRestartConfirmOpen,
    setSkillsOutput,
    setBusyAction,
    onOpenWizard,
    onRefresh,
    onBanner,
  });

  return (
    <div data-testid={`dashboard-mode-${mode}`}>
      <DashboardHeroCard
        snapshot={snapshot}
        mode={mode}
        effectiveHubUrl={effectiveHubUrl}
        t={t}
        hasWorkerOnHost={hasWorkerOnHost}
        hubRunning={hubRunning}
        hubCrashed={hubCrashed}
        agentRunning={agentRunning}
        agentCrashed={agentCrashed}
        showNonTsWarning={showNonTsWarning}
        workerConflict={workerConflict}
        onOpenWorkbench={onOpenWorkbench}
        onOpenQr={onOpenQr}
        onOpenNetworkSwitch={onOpenNetworkSwitch}
      />

      <HubRoleCard
        snapshot={snapshot}
        mode={mode}
        t={t}
        isManaged={isManaged}
        hubRunning={hubRunning}
        hubCrashed={hubCrashed}
        agentRunning={agentRunning}
        agentCrashed={agentCrashed}
        hubBin={hubBin}
        hydraBin={hydraBin}
        busyAction={busyAction}
        onHubServiceAction={actions.handleHubServiceAction}
        onInstallBins={actions.handleInstallBins}
        onRegisterHubService={actions.handleRegisterHubService}
        onOpenNetworkSwitch={onOpenNetworkSwitch}
        onOpenWizard={onOpenWizard}
      />

      {hasWorkerOnHost && (
        <WorkerRoleCard
          snapshot={snapshot}
          mode={mode}
          t={t}
          isManaged={isManaged}
          agentCrashed={agentCrashed}
          agentBin={agentBin}
          hydraBin={hydraBin}
          workerConfigDiff={workerConfigDiff}
          restartRequired={restartRequired}
          busyAction={busyAction}
          onToggleMode={actions.handleToggleMode}
          onServiceAction={actions.handleServiceAction}
          onRegisterAgentService={actions.handleRegisterAgentService}
          onSaveWorkerConfig={actions.handleSaveWorkerConfig}
          onDiscardWorkerConfig={actions.handleDiscardWorkerConfig}
          onInstallBins={actions.handleInstallBins}
        />
      )}

      {hasWorkerOnHost && (
        <CodingClisCard
          snapshot={snapshot}
          isManaged={isManaged}
          windowsInstallGuides={windowsInstallGuides}
          t={t}
          onBanner={onBanner}
          onRefresh={onRefresh}
        />
      )}

      <UpdateCard
        currentVersion={snapshot.companion_version || "0.1.0"}
        channel={channel}
        mirrorUrl={mirrorUrl}
        proxyUrl={snapshot.companion_prefs?.update_proxy_url}
        t={t}
        onChannelChange={(ch) => void actions.handleChannelChange(ch)}
        onBanner={onBanner}
        initialUpdateCheck={initialUpdateCheck}
        initialApplyResult={initialApplyResult}
      />

      <button
        type="button"
        className="drawer-toggle"
        aria-expanded={settingsOpen}
        onClick={() => setSettingsOpen((v) => !v)}
        data-testid="settings-drawer-toggle"
      >
        <span className="drawer-toggle-label">
          <span>{t.dashboard.settingsDrawerToggle}</span>
          {hasWorkerOnHost && workerConfigDiff.hasUnsavedChanges && (
            <span className="pill pill-warn" data-testid="settings-drawer-dirty-pill">
              {t.config.unsavedBadge}
            </span>
          )}
        </span>
        <span>{settingsOpen ? "▴" : "▾"}</span>
      </button>

      {settingsOpen && (
        <DiagnosticsSection
          snapshot={snapshot}
          t={t}
          isManaged={isManaged}
          hasWorkerOnHost={hasWorkerOnHost}
          launcherUrlInput={launcherUrlInput}
          onLauncherUrlInputChange={setLauncherUrlInput}
          onSaveLauncherUrl={actions.handleSaveLauncherUrl}
          mirrorUrl={mirrorUrl}
          onMirrorUrlChange={setMirrorUrl}
          proxyInput={proxyInput}
          onProxyInputChange={setProxyInput}
          savedRedactedProxy={savedRedactedProxy}
          onSaveNetworkPrefs={actions.handleSaveNetworkPrefs}
          onClearProxy={actions.handleClearProxy}
          onForceSyncBundled={actions.handleForceSyncBundled}
          onOpenWizard={onOpenWizard}
          onOpenLogs={actions.handleOpenLogs}
          onCopyDiagnostics={actions.handleCopyDiagnostics}
          busyAction={busyAction}
          workerConfigSlot={
            hasWorkerOnHost ? (
              <WorkerConfigSection
                snapshot={snapshot}
                t={t}
                isManaged={isManaged}
                allowedRoots={allowedRoots}
                addedRootSet={addedRootSet}
                enabledClis={enabledClis}
                availableCliIds={availableCliIds}
                workerConfigDiff={workerConfigDiff}
                restartRequired={restartRequired}
                skillsOutput={skillsOutput}
                busyAction={busyAction}
                onRemoveRoot={(root) =>
                  setAllowedRoots(allowedRoots.filter((x) => x !== root))
                }
                onAddFolder={actions.handleAddFolder}
                onToggleCli={(cli) =>
                  setEnabledClis((prev) =>
                    prev.includes(cli) ? prev.filter((x) => x !== cli) : [...prev, cli]
                  )
                }
                onSaveWorkerConfig={actions.handleSaveWorkerConfig}
                onDiscardWorkerConfig={actions.handleDiscardWorkerConfig}
                onServiceAction={actions.handleServiceAction}
                onRegisterAgentService={actions.handleRegisterAgentService}
                onSkills={actions.handleSkills}
              />
            ) : null
          }
        />
      )}

      {unsavedRestartConfirmOpen && (
        <UnsavedRestartConfirmModal
          t={t}
          busyAction={busyAction}
          onCancel={() => setUnsavedRestartConfirmOpen(false)}
          onDecision={actions.handleUnsavedRestartDecision}
        />
      )}
    </div>
  );
}
