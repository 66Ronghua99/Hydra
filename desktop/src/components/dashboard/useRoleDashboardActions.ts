import type React from "react";
import type { DesktopMessages } from "../../i18n/en";
import { isForbiddenWorkspaceRoot } from "../../utils/enrollParser";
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
  type CompanionUpdateChannel,
  type EnvironmentSnapshot,
} from "../../utils/tauriApi";
import {
  runAgentRestartWithDirtyGuard,
  runSaveWorkerConfig,
  type WorkerConfigDiff,
  type WorkerConfigDraft,
} from "../../utils/workerConfigHelpers";

export interface UseRoleDashboardActionsParams {
  snapshot: EnvironmentSnapshot;
  effectiveHubUrl: string;
  t: DesktopMessages;
  isManaged: boolean;
  channel: CompanionUpdateChannel;
  mirrorUrl: string;
  proxyInput: string;
  launcherUrlInput: string;
  allowedRoots: string[];
  workerConfigDiff: WorkerConfigDiff;
  draftRef: React.MutableRefObject<WorkerConfigDraft>;
  baselineRef: React.MutableRefObject<WorkerConfigDraft>;
  applySyncedWorkerConfig: (cfg: {
    allowed_roots: string[];
    enabled_clis: string[];
    mode: string;
  }) => void;
  setChannel: (ch: CompanionUpdateChannel) => void;
  setProxyInput: (val: string) => void;
  setAllowedRoots: (roots: string[]) => void;
  setMachineMode: (mode: "control" | "readonly") => void;
  setBaselineConfig: React.Dispatch<React.SetStateAction<WorkerConfigDraft>>;
  setRestartRequired: (v: boolean) => void;
  setUnsavedRestartConfirmOpen: (v: boolean) => void;
  setSkillsOutput: (v: string) => void;
  setBusyAction: (v: string | null) => void;
  onOpenWizard: (branch?: "choose" | "local" | "worker" | "hub") => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function createRoleDashboardActions(p: UseRoleDashboardActionsParams) {
  const {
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
  } = p;

  const handleChannelChange = async (next: CompanionUpdateChannel) => {
    setChannel(next);
    try {
      await saveCompanionPreferences({ update_channel: next });
    } catch {
      // Non-fatal in headless preview
    }
  };

  const handleServiceAction = async (action: "start" | "stop" | "restart") => {
    if (action === "restart" && workerConfigDiff.hasUnsavedChanges) {
      setUnsavedRestartConfirmOpen(true);
      return;
    }
    setBusyAction(action);
    try {
      if (isManaged) {
        await manageManagedProcess("agent", action);
      } else {
        await manageUserService(action);
      }
      if (action === "restart") setRestartRequired(false);
      await onRefresh();
      onBanner("ok", `${t.dashboard.serviceActionDone} ${action}`);
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnsavedRestartDecision = async (
    decision: "save_and_restart" | "discard_and_restart"
  ) => {
    setBusyAction(decision);
    try {
      const outcome = await runAgentRestartWithDirtyGuard({
        decision,
        draft: draftRef.current,
        baseline: baselineRef.current,
        isManaged,
        platform: snapshot.platform,
        t,
      });
      if (outcome.saved) {
        applySyncedWorkerConfig(outcome.saved);
      } else if (outcome.discarded) {
        applySyncedWorkerConfig(snapshot.config);
      }
      if (!outcome.ok) {
        if (outcome.needsRestartAfter) {
          setRestartRequired(true);
          setUnsavedRestartConfirmOpen(false);
        }
        onBanner("error", outcome.error || "Failed to restart agent service");
        return;
      }
      setUnsavedRestartConfirmOpen(false);
      setRestartRequired(false);
      await onRefresh();
      onBanner("ok", outcome.notice);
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
      const nextMode: "control" | "readonly" = updated.mode === "control" ? "control" : "readonly";
      baselineRef.current = { ...baselineRef.current, machineMode: nextMode };
      setBaselineConfig((prev) => ({ ...prev, machineMode: nextMode }));
      setMachineMode(nextMode);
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
      setRestartRequired(false);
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

  const handleDiscardWorkerConfig = () => {
    applySyncedWorkerConfig(snapshot.config);
    onBanner("ok", t.config.discardedNotice);
  };

  const handleSaveWorkerConfig = async () => {
    setBusyAction("save_worker_cfg");
    try {
      const res = await runSaveWorkerConfig({
        draft: draftRef.current,
        baseline: baselineRef.current,
        platform: snapshot.platform,
        t,
      });
      if (!res.ok || !res.updated) {
        onBanner("error", res.error || "Failed to save worker config");
        return;
      }
      applySyncedWorkerConfig(res.updated);
      if (res.needsRestart) setRestartRequired(true);
      await onRefresh();
      onBanner("ok", res.notice);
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

  return {
    handleChannelChange,
    handleServiceAction,
    handleUnsavedRestartDecision,
    handleHubServiceAction,
    handleForceSyncBundled,
    handleCopyDiagnostics,
    handleToggleMode,
    handleInstallBins,
    handleRegisterAgentService,
    handleRegisterHubService,
    handleSaveLauncherUrl,
    handleSaveNetworkPrefs,
    handleClearProxy,
    handleAddFolder,
    handleDiscardWorkerConfig,
    handleSaveWorkerConfig,
    handleSkills,
    handleOpenLogs,
  };
}
