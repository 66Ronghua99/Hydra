import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FolderSymlink,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldOff,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  ActionCancelMachineCLIInstall,
  ActionDiscoverCLIBinaries,
  ActionGetMachineCLIStatus,
  ActionGetMachineConfig,
  ActionInstallMachineCLI,
  ActionRestartMachineAgent,
  ActionUpdateMachineConfig,
  EventMachineCLIInstallUpdated,
  type AgentSkillsTargetStatus,
  type CancelMachineCLIInstallPayload,
  type CancelMachineCLIInstallResponse,
  type CLIBinaryDiscoveryItem,
  type CLIInstallJobSnapshot,
  type DiscoverCLIBinariesResponse,
  type GetMachineCLIStatusResponse,
  type GetMachineConfigResponse,
  type HydraClient,
  type InstallMachineCLIPayload,
  type InstallMachineCLIResponse,
  type MachineInfo,
  type MachineSkillsStatusResponse,
  type NetworkAccelConfigView,
  type RestartMachineAgentPayload,
  type RestartMachineAgentResponse,
  type UpdateMachineConfigResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { NetworkAccelCard } from "./NetworkAccelCard.js";
import {
  MachineCLIEnginesPanel,
  MachineConfigSaveBar,
  MachineGeneralConfigCard,
} from "./MachineConfigPanels.js";
import {
  RestartAgentButton,
  RestartAgentConfirmDialog,
  RestartAgentStatusBanner,
  type AgentRestartUIState,
} from "./AgentRestartControls.js";
import {
  applyCLIInstallJobEventToStatus,
  buildQuickEnableCLIPayload,
  findCLIStatusItem,
  isCLIInstallJobEventPayload,
} from "./machineCliHelpers.js";
import {
  buildUpdateMachineConfigPayload,
  createMachineConfigDraft,
  hasNewlyAddedBroadRoot,
  isLegacyUnsupportedError,
  isMachineConfigDirty,
  type MachineConfigDraft,
} from "./machineConfigHelpers.js";
import {
  DEFAULT_LOCALE,
  translate,
  useTranslation,
  type Locale,
  type MessageKey,
} from "../i18n/index.js";

const SKILL_STATUS_KEYS: Record<string, MessageKey> = {
  installed: "skills.status.installed",
  outdated: "skills.status.outdated",
  partial: "skills.status.partial",
  conflict: "skills.status.conflict",
  missing: "skills.status.missing",
  not_installed: "skills.status.not_installed",
};

export type MachineSkillsSubTab = "general" | "clis" | "skills";

export interface MachineSkillsSectionProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo | null;
  machines?: MachineInfo[];
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onRequestUnlock: () => void;
  onStatusUpdated?: (machineId: string, status: MachineSkillsStatusResponse) => void;
  onMachineRevoked?: (machineId: string) => void;
  onOpenAccountsTab?: () => void;
  initialSubTab?: MachineSkillsSubTab;
  initialStatus?: MachineSkillsStatusResponse | null;
  initialNetworkConfig?: NetworkAccelConfigView | null;
  initialMachineConfig?: GetMachineConfigResponse | null;
  initialBinaryDiscovery?: CLIBinaryDiscoveryItem[] | null;
  initialCliStatus?: GetMachineCLIStatusResponse | null;
  initialLegacyUnsupported?: boolean;
  initialConfirmRevokeId?: string | null;
  initialRevokeError?: string;
  restartTimeoutMs?: number;
}

export async function executeMachineRevoke(
  client: Pick<HydraClient, "revokeMachine">,
  target: Pick<MachineInfo, "machine_id" | "name">,
  onRevoked?: (machineId: string) => void
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await client.revokeMachine(target.machine_id);
    onRevoked?.(target.machine_id);
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Failed to remove machine",
    };
  }
}

function statusPillClass(status: string): string {
  switch (status) {
    case "installed":
      return "border-success-line bg-success-subtle text-success";
    case "outdated":
    case "partial":
      return "border-warning-line bg-warning-subtle text-warning";
    case "conflict":
      return "border-danger-line bg-danger-subtle text-danger";
    default:
      return "border-line bg-hover text-fg-muted";
  }
}

function statusLabel(status: string, locale: Locale = DEFAULT_LOCALE): string {
  if (Object.hasOwn(SKILL_STATUS_KEYS, status)) {
    return translate(locale, SKILL_STATUS_KEYS[status]!);
  }
  return status;
}

export function defaultSelectedAgents(targets: AgentSkillsTargetStatus[]): string[] {
  const chosen = targets
    .filter(
      (t) =>
        t.enabled ||
        t.status === "installed" ||
        t.status === "outdated" ||
        t.status === "partial"
    )
    .map((t) => t.agent);
  if (chosen.length > 0) return chosen;
  return targets.map((t) => t.agent);
}

export function MachineSkillsSection({
  client,
  vault,
  machine,
  machines,
  onToggleMode,
  onRequestUnlock,
  onStatusUpdated,
  onMachineRevoked,
  onOpenAccountsTab,
  initialSubTab = "general",
  initialStatus = null,
  initialNetworkConfig = null,
  initialMachineConfig = null,
  initialBinaryDiscovery = null,
  initialCliStatus = null,
  initialLegacyUnsupported = false,
  initialConfirmRevokeId = null,
  initialRevokeError = "",
  restartTimeoutMs = 45_000,
}: MachineSkillsSectionProps) {
  const { t, locale } = useTranslation();
  const [subTab, setSubTab] = useState<MachineSkillsSubTab>(initialSubTab);
  const [status, setStatus] = useState<MachineSkillsStatusResponse | null>(initialStatus);
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() =>
    initialStatus ? defaultSelectedAgents(initialStatus.targets) : []
  );
  const [initializedSelection, setInitializedSelection] = useState(Boolean(initialStatus));
  const initializedSelectionRef = useRef(Boolean(initialStatus));
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"sync" | "uninstall" | null>(null);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(initialConfirmRevokeId);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeErr, setRevokeErr] = useState(initialRevokeError);
  const [revokeNotice, setRevokeNotice] = useState("");

  // Hot-reload Machine Configuration & Controlled CLI Binary Discovery state
  const [machineConfig, setMachineConfig] = useState<GetMachineConfigResponse | null>(
    initialMachineConfig
  );
  const [configDraft, setConfigDraft] = useState<MachineConfigDraft | null>(() =>
    initialMachineConfig ? createMachineConfigDraft(initialMachineConfig) : null
  );
  const [binaryDiscovery, setBinaryDiscovery] = useState<CLIBinaryDiscoveryItem[]>(
    () => initialBinaryDiscovery ?? []
  );
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [rescanningBinaries, setRescanningBinaries] = useState(false);
  const [legacyUnsupported, setLegacyUnsupported] = useState(initialLegacyUnsupported);
  const [configLoadErr, setConfigLoadErr] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [configSaveErr, setConfigSaveErr] = useState("");
  const [configSaveNotice, setConfigSaveNotice] = useState("");
  const [configSaveWarnings, setConfigSaveWarnings] = useState<string[]>([]);
  const [pendingBroadRoots, setPendingBroadRoots] = useState<string[] | null>(null);

  // Phase 2: Coding CLI status, proxy-aware async installation & detached agent restart state
  const [cliStatus, setCliStatus] = useState<GetMachineCLIStatusResponse | null>(
    initialCliStatus
  );
  const [loadingCliStatus, setLoadingCliStatus] = useState(false);
  const [cliStatusLegacyUnsupported, setCliStatusLegacyUnsupported] = useState(false);
  const [startingCliInstall, setStartingCliInstall] = useState(false);
  const [cancellingCliInstall, setCancellingCliInstall] = useState(false);
  const [cliInstallActionErr, setCliInstallActionErr] = useState("");
  const [quickEnablingCli, setQuickEnablingCli] = useState<string | null>(null);
  const [confirmRestartOpen, setConfirmRestartOpen] = useState(false);
  const [restartingRequest, setRestartingRequest] = useState(false);
  const [restartState, setRestartState] = useState<AgentRestartUIState | null>(null);

  const reqSeqRef = useRef(0);
  const configReqSeqRef = useRef(0);
  const discReqSeqRef = useRef(0);
  const cliStatusReqSeqRef = useRef(0);
  const cliActionSeqRef = useRef(0);
  const restartSeqRef = useRef(0);
  const restartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshedSucceededJobIdRef = useRef<string | null>(null);
  const onStatusUpdatedRef = useRef(onStatusUpdated);
  onStatusUpdatedRef.current = onStatusUpdated;
  const initialStatusRef = useRef(initialStatus);
  const initialMachineConfigRef = useRef(initialMachineConfig);
  const initialBinaryDiscoveryRef = useRef(initialBinaryDiscovery);
  const initialCliStatusRef = useRef(initialCliStatus);
  const initialLegacyUnsupportedRef = useRef(initialLegacyUnsupported);

  const registeredMachines = useMemo(() => {
    if (machines && machines.length > 0) return machines;
    return machine ? [machine] : [];
  }, [machines, machine]);

  const handleConfirmRevoke = async (target: MachineInfo) => {
    if (revokingId) return;
    setRevokingId(target.machine_id);
    setRevokeErr("");
    setRevokeNotice("");
    try {
      const res = await executeMachineRevoke(client, target, onMachineRevoked);
      if (res.ok) {
        setConfirmRevokeId(null);
        setRevokeNotice(t("machines.noticeRemoved", { name: target.name }));
      } else {
        setRevokeErr(res.error || t("machines.errRemove"));
      }
    } finally {
      setRevokingId(null);
    }
  };

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const activeMachineIdRef = useRef<string | null>(machineId);
  activeMachineIdRef.current = machineId;

  const clearRestartTimer = useCallback(() => {
    if (restartTimeoutRef.current !== null) {
      clearTimeout(restartTimeoutRef.current);
      restartTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      activeMachineIdRef.current = null;
      configReqSeqRef.current += 1;
      discReqSeqRef.current += 1;
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
      restartSeqRef.current += 1;
      clearRestartTimer();
    };
  }, [clearRestartTimer]);

  const loadStatus = useCallback(async () => {
    if (!machineId || !machineOnline) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const resp = await client.rpc<MachineSkillsStatusResponse>(
        machineId,
        "get_machine_skills_status",
        {}
      );
      if (seq !== reqSeqRef.current) return;
      if (resp.error) {
        setErr(resp.error.message);
        return;
      }
      if (resp.payload) {
        setStatus(resp.payload);
        onStatusUpdatedRef.current?.(machineId, resp.payload);
        if (!initializedSelectionRef.current) {
          initializedSelectionRef.current = true;
          setSelectedAgents(defaultSelectedAgents(resp.payload.targets));
          setInitializedSelection(true);
        }
      }
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setErr(e instanceof Error ? e.message : t("skills.errInspect"));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client, machineId, machineOnline, t]);

  useEffect(() => {
    if (!machineId) {
      setStatus(null);
      setSelectedAgents([]);
      initializedSelectionRef.current = false;
      setInitializedSelection(false);
      setNotice("");
      setErr("");
      return;
    }
    if (initialStatusRef.current) {
      const preset = initialStatusRef.current;
      initialStatusRef.current = null;
      setStatus(preset);
      setSelectedAgents(defaultSelectedAgents(preset.targets));
      initializedSelectionRef.current = true;
      setInitializedSelection(true);
      return;
    }
    setStatus(null);
    setSelectedAgents([]);
    initializedSelectionRef.current = false;
    setInitializedSelection(false);
    setNotice("");
    setErr("");
    void loadStatus();
  }, [machineId, loadStatus]);

  const loadBinaryDiscovery = useCallback(async () => {
    if (!machineId || !machineOnline || typeof client.rpc !== "function") return;
    const seq = ++discReqSeqRef.current;
    setRescanningBinaries(true);
    try {
      const resp = await client.rpc<DiscoverCLIBinariesResponse>(
        machineId,
        ActionDiscoverCLIBinaries,
        {}
      );
      if (seq !== discReqSeqRef.current) return;
      if (resp.error) {
        if (isLegacyUnsupportedError(resp.error.code, resp.error.message)) {
          setLegacyUnsupported(true);
        }
        return;
      }
      if (resp.payload?.clis) {
        setBinaryDiscovery(resp.payload.clis);
      }
    } catch {
      // non-fatal; config card shows any primary load error
    } finally {
      if (seq === discReqSeqRef.current) {
        setRescanningBinaries(false);
      }
    }
  }, [client, machineId, machineOnline]);

  const loadMachineConfig = useCallback(async () => {
    if (!machineId || !machineOnline || typeof client.rpc !== "function") return;
    const seq = ++configReqSeqRef.current;
    setLoadingConfig(true);
    setConfigLoadErr("");
    try {
      const resp = await client.rpc<GetMachineConfigResponse>(
        machineId,
        ActionGetMachineConfig,
        {}
      );
      if (seq !== configReqSeqRef.current) return;
      if (resp.error) {
        if (isLegacyUnsupportedError(resp.error.code, resp.error.message)) {
          setLegacyUnsupported(true);
          setMachineConfig(null);
          setConfigDraft(null);
          return;
        }
        setConfigLoadErr(resp.error.message || t("machineConfig.errLoad"));
        return;
      }
      if (resp.payload) {
        setLegacyUnsupported(false);
        setMachineConfig(resp.payload);
        setConfigDraft(createMachineConfigDraft(resp.payload));
      }
    } catch (e) {
      if (seq !== configReqSeqRef.current) return;
      setConfigLoadErr(e instanceof Error ? e.message : t("machineConfig.errLoad"));
    } finally {
      if (seq === configReqSeqRef.current) {
        setLoadingConfig(false);
      }
    }
  }, [client, machineId, machineOnline, t]);

  const loadCliStatus = useCallback(
    async (refresh = false) => {
      if (!machineId || !machineOnline || typeof client.rpc !== "function") return;
      const seq = ++cliStatusReqSeqRef.current;
      setLoadingCliStatus(true);
      try {
        const resp = await client.rpc<GetMachineCLIStatusResponse>(
          machineId,
          ActionGetMachineCLIStatus,
          refresh ? { refresh: true } : {}
        );
        if (seq !== cliStatusReqSeqRef.current || activeMachineIdRef.current !== machineId) {
          return;
        }
        if (resp.error) {
          if (isLegacyUnsupportedError(resp.error.code, resp.error.message)) {
            setCliStatusLegacyUnsupported(true);
            setCliStatus(null);
          }
          return;
        }
        if (resp.payload) {
          setCliStatusLegacyUnsupported(false);
          setCliStatus((prev) => {
            const incoming = resp.payload!;
            // Preserve newer terminal job state if an out-of-order status poll arrives
            if (prev && prev.machine_id === incoming.machine_id) {
              let next = incoming;
              if (prev.last_job) {
                next = applyCLIInstallJobEventToStatus(next, prev.last_job, machineId) ?? next;
              }
              if (prev.active_job && !next.active_job && !next.last_job) {
                next = applyCLIInstallJobEventToStatus(next, prev.active_job, machineId) ?? next;
              }
              return next;
            }
            return incoming;
          });
        }
      } catch {
        // Non-fatal: Phase 1 CLI cards remain usable even if CLI status probing fails
      } finally {
        if (seq === cliStatusReqSeqRef.current) {
          setLoadingCliStatus(false);
        }
      }
    },
    [client, machineId, machineOnline]
  );

  useEffect(() => {
    setSavingConfig(false);
    setConfigSaveErr("");
    setConfigSaveNotice("");
    setConfigSaveWarnings([]);
    setPendingBroadRoots(null);
    setStartingCliInstall(false);
    setCancellingCliInstall(false);
    setCliInstallActionErr("");
    setQuickEnablingCli(null);

    if (!machineId) {
      configReqSeqRef.current += 1;
      discReqSeqRef.current += 1;
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
      setMachineConfig(null);
      setConfigDraft(null);
      setBinaryDiscovery([]);
      setCliStatus(null);
      setCliStatusLegacyUnsupported(false);
      setLegacyUnsupported(false);
      setConfigLoadErr("");
      return;
    }

    if (
      initialMachineConfigRef.current ||
      initialLegacyUnsupportedRef.current ||
      initialBinaryDiscoveryRef.current ||
      initialCliStatusRef.current
    ) {
      configReqSeqRef.current += 1;
      discReqSeqRef.current += 1;
      cliStatusReqSeqRef.current += 1;
      const presetCfg = initialMachineConfigRef.current;
      const presetDisc = initialBinaryDiscoveryRef.current;
      const presetCliStatus = initialCliStatusRef.current;
      const presetLegacy = initialLegacyUnsupportedRef.current;
      initialMachineConfigRef.current = null;
      initialBinaryDiscoveryRef.current = null;
      initialCliStatusRef.current = null;
      initialLegacyUnsupportedRef.current = false;
      setLegacyUnsupported(Boolean(presetLegacy));
      if (presetCfg) {
        setMachineConfig(presetCfg);
        setConfigDraft(createMachineConfigDraft(presetCfg));
      }
      if (presetDisc) {
        setBinaryDiscovery(presetDisc);
      }
      if (presetCliStatus) {
        setCliStatus(presetCliStatus);
      }
      return;
    }

    configReqSeqRef.current += 1;
    discReqSeqRef.current += 1;
    cliStatusReqSeqRef.current += 1;
    cliActionSeqRef.current += 1;
    refreshedSucceededJobIdRef.current = null;
    setMachineConfig(null);
    setConfigDraft(null);
    setBinaryDiscovery([]);
    setCliStatus(null);
    setCliStatusLegacyUnsupported(false);
    setLegacyUnsupported(false);
    setConfigLoadErr("");

    if (machineOnline) {
      void loadMachineConfig();
      void loadBinaryDiscovery();
      void loadCliStatus(false);
    }
  }, [machineId, machineOnline, loadMachineConfig, loadBinaryDiscovery, loadCliStatus]);

  // Reset restart UI state strictly when switching machines (NEVER when machineOnline toggles during restart)
  useEffect(() => {
    clearRestartTimer();
    restartSeqRef.current += 1;
    setConfirmRestartOpen(false);
    setRestartingRequest(false);
    setRestartState(null);
  }, [machineId, clearRestartTimer]);

  // Observe machine.online transitions for an active restart flow
  useEffect(() => {
    if (!machineId || !restartState || restartState.targetMachineId !== machineId) {
      return;
    }
    if (restartState.phase === "scheduled" && !machineOnline) {
      setRestartState((prev) =>
        prev && prev.targetMachineId === machineId && prev.phase === "scheduled"
          ? { ...prev, phase: "reconnecting", sawOffline: true }
          : prev
      );
      return;
    }
    if (restartState.phase === "reconnecting" && machineOnline) {
      clearRestartTimer();
      setRestartState((prev) =>
        prev && prev.targetMachineId === machineId && prev.phase === "reconnecting"
          ? { ...prev, phase: "reconnected" }
          : prev
      );
      void loadMachineConfig();
      void loadBinaryDiscovery();
      void loadCliStatus(true);
      void loadStatus();
    }
  }, [
    machineId,
    machineOnline,
    restartState,
    clearRestartTimer,
    loadMachineConfig,
    loadBinaryDiscovery,
    loadCliStatus,
    loadStatus,
  ]);

  // Subscribe to live `machine.cli_install_updated` events for the active machine
  useEffect(() => {
    if (!machineId || typeof client.subscribeEvent !== "function") return;
    return client.subscribeEvent((frame) => {
      if (frame.type !== "event" || frame.action !== EventMachineCLIInstallUpdated) {
        return;
      }
      if (!isCLIInstallJobEventPayload(frame.payload)) return;
      const evMachineId = frame.payload.machine_id || frame.machine_id || "";
      if (evMachineId && evMachineId !== machineId) return;
      if (activeMachineIdRef.current !== machineId) return;

      const snapshot: CLIInstallJobSnapshot = {
        ...frame.payload,
        machine_id: evMachineId || machineId,
      };
      setCliStatus((prev) => applyCLIInstallJobEventToStatus(prev, snapshot, machineId));

      if (
        snapshot.status === "succeeded" &&
        refreshedSucceededJobIdRef.current !== snapshot.job_id
      ) {
        refreshedSucceededJobIdRef.current = snapshot.job_id;
        void loadBinaryDiscovery();
        void loadCliStatus(false);
      }
    });
  }, [client, machineId, loadBinaryDiscovery, loadCliStatus]);

  const configDirty = useMemo(
    () => isMachineConfigDirty(machineConfig, configDraft),
    [machineConfig, configDraft]
  );

  const handleResetConfig = () => {
    if (!machineConfig) return;
    setConfigDraft(createMachineConfigDraft(machineConfig));
    setConfigSaveErr("");
    setConfigSaveNotice("");
    setConfigSaveWarnings([]);
    setPendingBroadRoots(null);
  };

  const executeSaveConfig = async (confirmBroadRoot: boolean) => {
    if (!machine || !machine.online || !machineConfig || !configDraft || savingConfig) {
      return;
    }
    if (!configDraft.machineName.trim()) {
      setConfigSaveErr(t("machineConfig.errNameRequired"));
      return;
    }
    const payload = buildUpdateMachineConfigPayload(
      machineConfig,
      configDraft,
      confirmBroadRoot
    );
    if (!payload) return;

    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }

    const targetMachineId = machine.machine_id;
    const saveSeq = ++configReqSeqRef.current;
    const isStillCurrent = () =>
      activeMachineIdRef.current === targetMachineId &&
      configReqSeqRef.current === saveSeq;

    setSavingConfig(true);
    setConfigSaveErr("");
    setConfigSaveNotice("");
    setConfigSaveWarnings([]);
    try {
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionUpdateMachineConfig,
        payload
      );
      if (!isStillCurrent()) return;
      const resp = await client.rpc<UpdateMachineConfigResponse>(
        targetMachineId,
        ActionUpdateMachineConfig,
        env
      );
      if (!isStillCurrent()) return;
      if (resp.error) {
        if (isLegacyUnsupportedError(resp.error.code, resp.error.message)) {
          setLegacyUnsupported(true);
        } else {
          setConfigSaveErr(resp.error.message || t("machineConfig.errSave"));
        }
        return;
      }
      if (resp.payload?.config) {
        setMachineConfig(resp.payload.config);
        setConfigDraft(createMachineConfigDraft(resp.payload.config));
        setPendingBroadRoots(null);
        setConfigSaveNotice(
          resp.payload.backup_created
            ? t("machineConfig.savedNoticeWithBackup")
            : t("machineConfig.savedNotice")
        );
        setConfigSaveWarnings(resp.payload.warnings ?? []);
        void loadBinaryDiscovery();
        if (!cliStatusLegacyUnsupported) {
          void loadCliStatus(false);
        }
        void loadStatus();
      }
    } catch (e) {
      if (!isStillCurrent()) return;
      setConfigSaveErr(e instanceof Error ? e.message : t("machineConfig.errSave"));
    } finally {
      if (isStillCurrent()) {
        setSavingConfig(false);
      }
    }
  };

  const handleRequestSaveConfig = () => {
    if (!machine || !machineConfig || !configDraft || savingConfig) return;
    setConfigSaveErr("");
    if (!configDraft.machineName.trim()) {
      setConfigSaveErr(t("machineConfig.errNameRequired"));
      return;
    }
    const newlyAddedBroad = hasNewlyAddedBroadRoot(
      machineConfig.allowed_roots ?? [],
      configDraft.allowedRoots,
      machineConfig.home_dir
    );
    if (newlyAddedBroad.length > 0) {
      setPendingBroadRoots(newlyAddedBroad);
      return;
    }
    void executeSaveConfig(false);
  };

  const handleStartCLIInstall = async (
    cli: string,
    action: "install" | "update",
    useMachineProxy?: boolean
  ) => {
    if (!machine || !machine.online || machine.mode === "readonly" || startingCliInstall) {
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const targetMachineId = machine.machine_id;
    const actionSeq = ++cliActionSeqRef.current;
    const isStillCurrent = () =>
      activeMachineIdRef.current === targetMachineId &&
      cliActionSeqRef.current === actionSeq;

    setStartingCliInstall(true);
    setCliInstallActionErr("");
    try {
      const payload: InstallMachineCLIPayload = {
        cli,
        action,
        ...(typeof useMachineProxy === "boolean"
          ? { use_machine_proxy: useMachineProxy }
          : {}),
      };
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionInstallMachineCLI,
        payload
      );
      if (!isStillCurrent()) return;
      const resp = await client.rpc<InstallMachineCLIResponse>(
        targetMachineId,
        ActionInstallMachineCLI,
        env
      );
      if (!isStillCurrent()) return;
      if (resp.error) {
        setCliInstallActionErr(resp.error.message || t("machineConfig.cliInstallErrStart"));
        return;
      }
      if (resp.payload?.job) {
        setCliStatus((prev) =>
          applyCLIInstallJobEventToStatus(prev, resp.payload!.job, targetMachineId)
        );
      }
    } catch (e) {
      if (!isStillCurrent()) return;
      setCliInstallActionErr(
        e instanceof Error ? e.message : t("machineConfig.cliInstallErrStart")
      );
    } finally {
      if (isStillCurrent()) {
        setStartingCliInstall(false);
      }
    }
  };

  const handleCancelCLIInstall = async (jobId?: string) => {
    if (!machine || !machine.online || machine.mode === "readonly" || cancellingCliInstall) {
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const targetMachineId = machine.machine_id;
    const actionSeq = ++cliActionSeqRef.current;
    const isStillCurrent = () =>
      activeMachineIdRef.current === targetMachineId &&
      cliActionSeqRef.current === actionSeq;

    setCancellingCliInstall(true);
    setCliInstallActionErr("");
    try {
      const payload: CancelMachineCLIInstallPayload = jobId ? { job_id: jobId } : {};
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionCancelMachineCLIInstall,
        payload
      );
      if (!isStillCurrent()) return;
      const resp = await client.rpc<CancelMachineCLIInstallResponse>(
        targetMachineId,
        ActionCancelMachineCLIInstall,
        env
      );
      if (!isStillCurrent()) return;
      if (resp.error) {
        setCliInstallActionErr(resp.error.message || t("machineConfig.cliInstallErrCancel"));
        return;
      }
      if (resp.payload?.job) {
        setCliStatus((prev) =>
          applyCLIInstallJobEventToStatus(prev, resp.payload!.job, targetMachineId)
        );
      }
    } catch (e) {
      if (!isStillCurrent()) return;
      setCliInstallActionErr(
        e instanceof Error ? e.message : t("machineConfig.cliInstallErrCancel")
      );
    } finally {
      if (isStillCurrent()) {
        setCancellingCliInstall(false);
      }
    }
  };

  const handleQuickEnableCLI = async (cli: string, job: CLIInstallJobSnapshot) => {
    if (
      !machine ||
      !machine.online ||
      machine.mode === "readonly" ||
      !machineConfig ||
      quickEnablingCli ||
      savingConfig
    ) {
      return;
    }
    const payload = buildQuickEnableCLIPayload(
      machineConfig,
      cli,
      job,
      findCLIStatusItem(cliStatus, cli)
    );
    if (!payload) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }

    const targetMachineId = machine.machine_id;
    const saveSeq = ++configReqSeqRef.current;
    const isStillCurrent = () =>
      activeMachineIdRef.current === targetMachineId &&
      configReqSeqRef.current === saveSeq;

    setQuickEnablingCli(cli);
    setCliInstallActionErr("");
    setConfigSaveErr("");
    setConfigSaveNotice("");
    setConfigSaveWarnings([]);
    try {
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionUpdateMachineConfig,
        payload
      );
      if (!isStillCurrent()) return;
      const resp = await client.rpc<UpdateMachineConfigResponse>(
        targetMachineId,
        ActionUpdateMachineConfig,
        env
      );
      if (!isStillCurrent()) return;
      if (resp.error) {
        setCliInstallActionErr(resp.error.message || t("machineConfig.errSave"));
        return;
      }
      if (resp.payload?.config) {
        setMachineConfig(resp.payload.config);
        setConfigDraft(createMachineConfigDraft(resp.payload.config));
        setConfigSaveNotice(t("machineConfig.cliQuickEnabledNotice", { cli }));
        setConfigSaveWarnings(resp.payload.warnings ?? []);
        void loadBinaryDiscovery();
        void loadCliStatus(false);
        void loadStatus();
      }
    } catch (e) {
      if (!isStillCurrent()) return;
      setCliInstallActionErr(e instanceof Error ? e.message : t("machineConfig.errSave"));
    } finally {
      if (isStillCurrent()) {
        setQuickEnablingCli(null);
      }
    }
  };

  const handleConfirmRestartAgent = async () => {
    if (!machine || !machine.online || machine.mode === "readonly" || restartingRequest) {
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const targetMachineId = machine.machine_id;
    const seq = ++restartSeqRef.current;
    const isStillCurrent = () =>
      activeMachineIdRef.current === targetMachineId &&
      restartSeqRef.current === seq;

    setRestartingRequest(true);
    try {
      const payload: RestartMachineAgentPayload = { reason: "hub_settings_restart" };
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionRestartMachineAgent,
        payload
      );
      if (!isStillCurrent()) return;
      const resp = await client.rpc<RestartMachineAgentResponse>(
        targetMachineId,
        ActionRestartMachineAgent,
        env
      );
      if (!isStillCurrent()) return;
      setConfirmRestartOpen(false);
      if (resp.error) {
        setRestartState({
          phase: "error",
          targetMachineId,
          errorMessage: resp.error.message || t("machineConfig.restartErrGeneric"),
        });
        return;
      }
      const delaySec = resp.payload?.delay_sec ?? 3;
      setRestartState({
        phase: "scheduled",
        targetMachineId,
        delaySec,
        strategy: resp.payload?.strategy,
        sawOffline: false,
      });
      clearRestartTimer();
      restartTimeoutRef.current = setTimeout(() => {
        if (!isStillCurrent()) return;
        setRestartState((prev) =>
          prev &&
          prev.targetMachineId === targetMachineId &&
          (prev.phase === "scheduled" || prev.phase === "reconnecting")
            ? { ...prev, phase: "timeout" }
            : prev
        );
      }, restartTimeoutMs);
    } catch (e) {
      if (!isStillCurrent()) return;
      setConfirmRestartOpen(false);
      setRestartState({
        phase: "error",
        targetMachineId,
        errorMessage: e instanceof Error ? e.message : t("machineConfig.restartErrGeneric"),
      });
    } finally {
      if (isStillCurrent()) {
        setRestartingRequest(false);
      }
    }
  };

  const toggleAgent = (agent: string) => {
    setSelectedAgents((prev) =>
      prev.includes(agent) ? prev.filter((a) => a !== agent) : [...prev, agent]
    );
  };

  const hasInstalledInSelection = useMemo(() => {
    if (!status) return false;
    return status.targets.some(
      (t) =>
        selectedAgents.includes(t.agent) &&
        (t.status === "installed" || t.status === "outdated" || t.status === "partial")
    );
  }, [status, selectedAgents]);

  const anyUpdateInSelection = useMemo(() => {
    if (!status) return true;
    return status.targets.some(
      (t) =>
        selectedAgents.includes(t.agent) &&
        (t.status === "outdated" || t.status === "partial" || t.status === "not_installed")
    );
  }, [status, selectedAgents]);

  const runSignedAction = async (kind: "sync" | "uninstall") => {
    if (!machine || !machine.online || selectedAgents.length === 0) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setBusy(kind);
    setErr("");
    setNotice("");
    try {
      const action =
        kind === "sync" ? "sync_machine_skills" : "uninstall_machine_skills";
      const env = await vault.signWriteEnvelope(machine.machine_id, action, {
        agents: selectedAgents,
      });
      const resp = await client.rpc<MachineSkillsStatusResponse>(
        machine.machine_id,
        action,
        env
      );
      if (resp.error) {
        setErr(resp.error.message);
        return;
      }
      if (resp.payload) {
        setStatus(resp.payload);
        onStatusUpdatedRef.current?.(machine.machine_id, resp.payload);
        setNotice(
          kind === "sync"
            ? t("skills.noticeSynced", {
                count: resp.payload.skills.length,
                agents: selectedAgents.join(", "),
              })
            : t("skills.noticeUninstalled", { agents: selectedAgents.join(", ") })
        );
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("skills.errUpdate"));
    } finally {
      setBusy(null);
    }
  };

  const renderRegisteredMachinesCard = () => {
    if (registeredMachines.length === 0) return null;
    return (
      <div
        className="space-y-2"
        data-testid="registered-machines-section"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Server className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("machines.registeredHeading")}</span>
          </div>
          <span className="text-[11px] text-fg-muted">
            {t("machines.registeredCount", { count: registeredMachines.length })}
          </span>
        </div>

        {revokeErr && (
          <div
            role="alert"
            data-testid="machine-revoke-error"
            className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
          >
            {revokeErr}
          </div>
        )}

        {revokeNotice && (
          <div
            role="status"
            data-testid="machine-revoke-notice"
            className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{revokeNotice}</span>
          </div>
        )}

        <div className="rounded-xl border border-line-subtle bg-surface-subtle divide-y divide-line-subtle">
          {registeredMachines.map((m) => {
            const isActive = machine?.machine_id === m.machine_id;
            const isConfirming = confirmRevokeId === m.machine_id;
            const isRevoking = revokingId === m.machine_id;
            return (
              <div
                key={m.machine_id}
                data-testid={`registered-machine-row-${m.machine_id}`}
                className="px-3.5 py-2.5 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span
                      className={`h-2 w-2 rounded-full shrink-0 ${
                        m.online ? "bg-success-solid" : "bg-fg-faint"
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-fg truncate">
                          {m.name}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            m.online
                              ? "bg-success-subtle text-success border border-success-line"
                              : "bg-hover text-fg-muted border border-line-subtle"
                          }`}
                        >
                          {m.online ? t("machines.statusOnline") : t("machines.statusOffline")}
                        </span>
                        {isActive && (
                          <span className="rounded bg-accent-subtle border border-accent-line px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                            {t("machines.activeBadge")}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-fg-muted truncate">
                        {m.machine_id}
                        {m.os ? ` · ${m.os}` : ""}
                        {m.arch ? `/${m.arch}` : ""}
                      </div>
                    </div>
                  </div>

                  {!isConfirming && (
                    <button
                      type="button"
                      disabled={revokingId !== null}
                      onClick={() => {
                        setRevokeErr("");
                        setRevokeNotice("");
                        setConfirmRevokeId(m.machine_id);
                      }}
                      data-testid={`revoke-machine-btn-${m.machine_id}`}
                      aria-label={t("machines.removeAria", { name: m.name })}
                      className="h-7 shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2.5 text-[11px] font-medium text-danger transition"
                    >
                      <Trash2 className="h-3 w-3 shrink-0" />
                      <span>{t("machines.removeButton")}</span>
                    </button>
                  )}
                </div>

                {isConfirming && (
                  <div
                    role="alertdialog"
                    aria-label={t("machines.confirmTitle", { name: m.name })}
                    data-testid={`revoke-machine-confirm-${m.machine_id}`}
                    className="rounded-lg border border-danger-line bg-danger-subtle p-3 space-y-2"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 text-danger shrink-0 mt-0.5" />
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-xs font-semibold text-danger">
                          {t("machines.confirmTitle", { name: m.name })}
                        </div>
                        <p className="text-[11px] text-fg-secondary leading-relaxed">
                          {t("machines.confirmDesc")}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={isRevoking}
                        onClick={() => setConfirmRevokeId(null)}
                        data-testid={`revoke-machine-cancel-${m.machine_id}`}
                        className="h-7 rounded-lg border border-line bg-surface px-2.5 text-[11px] font-medium text-fg-secondary hover:bg-hover disabled:opacity-40 transition"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        disabled={isRevoking}
                        onClick={() => void handleConfirmRevoke(m)}
                        data-testid={`revoke-machine-submit-${m.machine_id}`}
                        className="h-7 inline-flex items-center gap-1.5 rounded-lg bg-danger-solid hover:opacity-90 disabled:opacity-40 px-3 text-[11px] font-semibold text-white transition"
                      >
                        <Trash2 className="h-3 w-3 shrink-0" />
                        <span>
                          {isRevoking ? t("machines.removing") : t("machines.confirmRemove")}
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  if (!machine) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-6 space-y-4">
          {revokeNotice && (
            <div
              role="status"
              data-testid="machine-revoke-notice"
              className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{revokeNotice}</span>
            </div>
          )}
          {renderRegisteredMachinesCard()}
          <div className="flex items-center justify-center py-4">
            <div className="max-w-sm text-center space-y-2 rounded-xl border border-dashed border-line bg-surface-subtle p-6">
              <Server className="h-6 w-6 text-fg-muted mx-auto" />
              <div className="text-xs font-semibold text-fg">{t("skills.noMachineTitle")}</div>
              <p className="text-[11.5px] text-fg-muted leading-relaxed">
                {t("skills.noMachineDesc")}
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isRO = machine.mode === "readonly";

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Section sub-header */}
      <div className="shrink-0 flex items-center justify-between gap-3 border-b border-line-subtle px-5 py-3 bg-surface-subtle">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className={`h-2 w-2 rounded-full shrink-0 ${
              machine.online ? "bg-success-solid" : "bg-fg-faint"
            }`}
          />
          <Server className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold tracking-tight text-fg truncate">
              {machine.name}
            </h3>
            <p className="text-[11px] text-fg-muted font-mono truncate">
              {machine.machine_id}
              {machine.os ? ` · ${machine.os}` : ""}
              {machine.arch ? `/${machine.arch}` : ""}
              {machine.version ? ` · ${machine.version}` : ""}
            </p>
          </div>
        </div>

        {machine.online && (
          <button
            type="button"
            disabled={loading || loadingConfig || savingConfig || loadingCliStatus || busy !== null}
            onClick={() => {
              void loadStatus();
              if (!legacyUnsupported) {
                void loadMachineConfig();
                void loadBinaryDiscovery();
              }
              if (!cliStatusLegacyUnsupported) {
                void loadCliStatus(true);
              }
            }}
            title={t("skills.refreshTitle")}
            aria-label={t("skills.refreshTitle")}
            className="h-7 px-2 inline-flex items-center gap-1.5 rounded-lg border border-line text-[11px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition shrink-0"
          >
            <RefreshCw
              className={`h-3 w-3 ${loading || loadingConfig || loadingCliStatus ? "animate-spin" : ""}`}
            />
            <span className="hidden sm:inline">{t("common.refresh")}</span>
          </button>
        )}
      </div>

      {/* Segmented Sub-Tabs: General & Paths | CLI Engines | Skills */}
      <div
        role="tablist"
        aria-label={t("machineConfig.subtabsAria")}
        data-testid="machine-skills-subtabs"
        className="shrink-0 flex flex-wrap items-center gap-1 border-b border-line-subtle bg-surface px-5 py-2"
      >
        {(
          [
            {
              id: "general" as const,
              label: t("machineConfig.tabGeneral"),
              icon: Sliders,
              dot: false,
            },
            {
              id: "clis" as const,
              label: t("machineConfig.tabCLIs"),
              icon: Cpu,
              dot: false,
            },
            {
              id: "skills" as const,
              label: t("machineConfig.tabSkills"),
              icon: Sparkles,
              dot: Boolean(status?.needs_update),
            },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`machine-subtab-${tab.id}`}
              onClick={() => setSubTab(tab.id)}
              className={`h-7 inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition ${
                active
                  ? "border-line bg-elevated text-fg"
                  : "border-transparent text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{tab.label}</span>
              {tab.dot && (
                <span
                  data-testid="machine-subtab-skills-dot"
                  aria-hidden="true"
                  className="h-2 w-2 rounded-full bg-warning-solid shrink-0"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
        {subTab === "general" && (
          <>
            {/* Machine Control & CLI Health */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
                      {t("skills.controlMode")}
                    </div>
                    <div className="text-xs font-medium text-fg mt-0.5">
                      {isRO ? t("skills.modeReadOnlyDesc") : t("skills.modeControlDesc")}
                    </div>
                  </div>
                  {machine.online && (
                    <button
                      type="button"
                      onClick={() =>
                        onToggleMode(machine.machine_id, isRO ? "control" : "readonly")
                      }
                      className={`h-7 shrink-0 inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition ${
                        isRO
                          ? "border-warning-line bg-warning-subtle text-warning hover:opacity-90"
                          : "border-line bg-surface text-fg-secondary hover:bg-elevated hover:text-fg"
                      }`}
                    >
                      {isRO ? (
                        <ShieldOff className="h-3.5 w-3.5" />
                      ) : (
                        <Shield className="h-3.5 w-3.5" />
                      )}
                      <span>{isRO ? t("skills.enableControl") : t("skills.setReadOnly")}</span>
                    </button>
                  )}
                </div>

                {machineConfig?.restart_capability && (
                  <div className="pt-1.5 border-t border-line-subtle">
                    <RestartAgentButton
                      capability={machineConfig.restart_capability}
                      machineOnline={machine.online}
                      isReadOnly={isRO}
                      restartingRequest={restartingRequest}
                      restartState={restartState}
                      onRequestRestart={() => setConfirmRestartOpen(true)}
                    />
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 min-w-0">
                <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
                  <Terminal className="h-3 w-3" />
                  <span>{t("skills.localCli")}</span>
                </div>
                {!machine.online ? (
                  <div className="text-xs text-fg-muted mt-0.5">
                    {t("skills.machineOffline")}
                  </div>
                ) : !status ? (
                  <div className="text-xs text-fg-muted mt-0.5">
                    {loading ? t("skills.checking") : t("skills.unavailable")}
                  </div>
                ) : status.actrl_cli_available ? (
                  <div className="flex items-center gap-1.5 text-xs text-success mt-0.5 truncate">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span className="font-mono truncate" title={status.actrl_cli_path}>
                      {status.actrl_cli_path}
                    </span>
                  </div>
                ) : machine.os?.toLowerCase() === "windows" ? (
                  <div
                    data-testid="windows-managed-cli-note"
                    className="flex items-center gap-1.5 text-xs text-fg-muted mt-0.5"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-fg-faint" />
                    <span>{t("skills.cliManagedByDesktop")}</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-xs text-warning mt-0.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("skills.cliNotFound")}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Restart Agent Progress / Result Banner */}
            <RestartAgentStatusBanner
              restartState={restartState}
              onDismiss={() => {
                clearRestartTimer();
                setRestartState(null);
              }}
              onManualRefresh={() => {
                void loadMachineConfig();
                void loadBinaryDiscovery();
                if (!cliStatusLegacyUnsupported) void loadCliStatus(true);
                void loadStatus();
              }}
            />

            {/* Machine Hot Configuration Card */}
            <MachineGeneralConfigCard
              client={client}
              machine={machine}
              config={machineConfig}
              draft={configDraft}
              loading={loadingConfig}
              legacyUnsupported={legacyUnsupported}
              loadError={configLoadErr}
              isReadOnly={isRO}
              saving={savingConfig}
              onChangeDraft={setConfigDraft}
            />

            {machine.online && !legacyUnsupported && machineConfig && configDraft && (
              <MachineConfigSaveBar
                dirty={configDirty}
                saving={savingConfig}
                isReadOnly={isRO}
                saveError={configSaveErr}
                saveNotice={configSaveNotice}
                saveWarnings={configSaveWarnings}
                onReset={handleResetConfig}
                onSave={handleRequestSaveConfig}
              />
            )}

            {/* Per-Machine Network & Proxy Acceleration */}
            <NetworkAccelCard
              key={machine.machine_id}
              target="machine"
              client={client}
              vault={vault}
              machine={machine}
              onRequestUnlock={onRequestUnlock}
              initialConfig={initialNetworkConfig}
              onConfigSaved={() => {
                if (!cliStatusLegacyUnsupported) {
                  void loadCliStatus(true);
                }
              }}
            />

            {/* Registered Fleet Machines (Remove / Revoke) */}
            {renderRegisteredMachinesCard()}
          </>
        )}

        {subTab === "clis" && (
          <>
            <MachineCLIEnginesPanel
              machine={machine}
              config={machineConfig}
              draft={configDraft}
              discovery={binaryDiscovery}
              cliStatus={cliStatusLegacyUnsupported ? null : cliStatus}
              cliActionError={cliInstallActionErr}
              startingInstall={startingCliInstall}
              cancellingJob={cancellingCliInstall}
              quickEnablingCli={quickEnablingCli}
              loadingConfig={loadingConfig}
              rescanning={rescanningBinaries || loadingCliStatus}
              legacyUnsupported={legacyUnsupported}
              loadError={configLoadErr}
              isReadOnly={isRO}
              saving={savingConfig}
              onRescan={() => {
                void loadBinaryDiscovery();
                if (!cliStatusLegacyUnsupported) {
                  void loadCliStatus(true);
                }
              }}
              onChangeDraft={setConfigDraft}
              onStartInstall={(cli, action, useProxy) =>
                void handleStartCLIInstall(cli, action, useProxy)
              }
              onCancelInstall={(jobId) => void handleCancelCLIInstall(jobId)}
              onQuickEnableCLI={(cli, job) => void handleQuickEnableCLI(cli, job)}
              onOpenGeneralTab={() => setSubTab("general")}
              onOpenAccountsTab={onOpenAccountsTab}
            />

            {machine.online && !legacyUnsupported && machineConfig && configDraft && (
              <MachineConfigSaveBar
                dirty={configDirty}
                saving={savingConfig}
                isReadOnly={isRO}
                saveError={configSaveErr}
                saveNotice={configSaveNotice}
                saveWarnings={configSaveWarnings}
                onReset={handleResetConfig}
                onSave={handleRequestSaveConfig}
              />
            )}
          </>
        )}

        {subTab === "skills" && (
          <>
            {err && (
              <div
                role="alert"
                className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
              >
                {err}
              </div>
            )}

            {notice && (
              <div className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span>{notice}</span>
              </div>
            )}

            {!machine.online ? (
              <div className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted">
                {t("skills.offlinePromptPrefix")}
                <strong>{machine.name}</strong>
                {t("skills.offlinePromptSuffix")}
              </div>
            ) : !status ? (
              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-6 text-center text-xs text-fg-muted">
                {loading ? t("skills.inspecting") : t("skills.noStatus")}
              </div>
            ) : (
              <>
                {/* Bundled Platform Skills */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                      <Sparkles className="h-3.5 w-3.5 text-accent-text" />
                      <span>{t("skills.bundledHeading")}</span>
                    </div>
                    <span className="text-[10.5px] font-mono text-fg-muted truncate">
                      {status.managed_dir} · #{status.bundle_hash.slice(0, 8)}
                    </span>
                  </div>

                  <div className="rounded-xl border border-line-subtle bg-surface-subtle divide-y divide-line-subtle">
                    {status.skills.map((sk) => (
                      <div
                        key={sk.name}
                        className="px-3.5 py-2.5 flex items-start justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs font-semibold text-fg">
                              {sk.name}
                            </span>
                            <span className="font-mono text-[10px] text-fg-faint">
                              {sk.sha256.slice(0, 7)}
                            </span>
                          </div>
                          {sk.description && (
                            <p className="text-[11px] text-fg-muted mt-0.5 leading-relaxed">
                              {sk.description}
                            </p>
                          )}
                        </div>
                        <span
                          className={`shrink-0 rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${statusPillClass(
                            sk.managed_status
                          )}`}
                        >
                          {statusLabel(sk.managed_status, locale)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Target Agent Directories */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-fg">
                      {t("skills.targetDirsHeading")}
                    </div>
                    <span className="text-[11px] text-fg-muted">
                      {t("skills.linksIntoPrefix")}
                      <code className="font-mono text-fg-secondary">~/.hydra/skills/</code>
                    </span>
                  </div>

                  <div className="space-y-2">
                    {status.targets.map((tg) => {
                      const checked = selectedAgents.includes(tg.agent);
                      const conflicts = tg.skills.filter((s) => s.status === "conflict");
                      return (
                        <label
                          key={tg.agent}
                          className={`block rounded-xl border p-3 transition cursor-pointer ${
                            checked
                              ? "border-accent-line bg-accent-subtle"
                              : "border-line-subtle bg-surface-subtle hover:border-line"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex items-start gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleAgent(tg.agent)}
                                className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
                              />
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-semibold text-fg">
                                    {tg.label}
                                  </span>
                                  {tg.enabled && (
                                    <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary">
                                      {t("skills.enabledBadge")}
                                    </span>
                                  )}
                                  {tg.shared_with && tg.shared_with.length > 0 && (
                                    <span className="inline-flex items-center gap-1 rounded bg-info-subtle border border-info-line px-1.5 py-0.5 text-[10px] text-info">
                                      <FolderSymlink className="h-2.5 w-2.5" />
                                      <span>
                                        {t("skills.sharesDirWith", {
                                          agents: tg.shared_with.join(", "),
                                        })}
                                      </span>
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] font-mono text-fg-muted mt-1 break-all">
                                  {tg.skills_dir}
                                  {!tg.dir_exists && (
                                    <span className="text-fg-faint ml-1.5">
                                      {t("skills.willBeCreated")}
                                    </span>
                                  )}
                                </div>
                                {tg.is_symlink_dir && tg.resolved_dir !== tg.skills_dir && (
                                  <div className="text-[10.5px] font-mono text-info mt-0.5 break-all">
                                    → {tg.resolved_dir}
                                  </div>
                                )}
                              </div>
                            </div>

                            <span
                              className={`shrink-0 rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${statusPillClass(
                                tg.status
                              )}`}
                            >
                              {statusLabel(tg.status, locale)}
                            </span>
                          </div>

                          {conflicts.length > 0 && (
                            <div className="mt-2 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger space-y-0.5">
                              {conflicts.map((c) => (
                                <div key={c.skill} className="font-mono break-all">
                                  {t("skills.skippedConflict", {
                                    skill: c.skill,
                                    target: c.existing_target || t("skills.existingNonManaged"),
                                  })}
                                </div>
                              ))}
                            </div>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Section Footer (Skills sync/uninstall actions on Skills tab) */}
      {subTab === "skills" && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle bg-surface-subtle px-5 py-3">
          <div className="text-[11px] text-fg-muted">
            {isRO ? t("skills.footerRO") : t("skills.footerControl")}
          </div>

          <div className="flex items-center gap-2">
            {machine.online && hasInstalledInSelection && (
              <button
                type="button"
                disabled={busy !== null || isRO || selectedAgents.length === 0}
                onClick={() => void runSignedAction("uninstall")}
                className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-3 text-xs font-medium text-danger transition"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{busy === "uninstall" ? t("skills.removing") : t("skills.uninstall")}</span>
              </button>
            )}
            {machine.online && (
              <button
                type="button"
                disabled={busy !== null || isRO || selectedAgents.length === 0 || !initializedSelection}
                onClick={() => void runSignedAction("sync")}
                className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3.5 text-xs font-semibold text-accent-fg transition"
              >
                <Download className="h-3.5 w-3.5" />
                <span>
                  {busy === "sync"
                    ? t("skills.syncing")
                    : anyUpdateInSelection
                    ? t("skills.installOrUpdate")
                    : t("skills.resync")}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* High-risk Detached Agent Restart Confirmation Dialog */}
      <RestartAgentConfirmDialog
        open={confirmRestartOpen}
        machineName={machine.name}
        capability={machineConfig?.restart_capability}
        submitting={restartingRequest}
        onCancel={() => setConfirmRestartOpen(false)}
        onConfirm={() => void handleConfirmRestartAgent()}
      />

      {/* High-risk Broad Root Confirmation Dialog (confirm_broad_root: true) */}
      {pendingBroadRoots && pendingBroadRoots.length > 0 && (
        <div
          data-testid="machine-broad-root-confirm-backdrop"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
          onClick={() => {
            if (!savingConfig) setPendingBroadRoots(null);
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            data-testid="machine-broad-root-confirm-dialog"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-danger-line bg-surface shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="h-8 w-8 rounded-lg border border-danger-line bg-danger-subtle text-danger shrink-0 flex items-center justify-center">
                <ShieldAlert className="h-4 w-4" />
              </div>
              <div className="min-w-0 space-y-1">
                <h3 className="text-sm font-semibold text-fg">
                  {t("machineConfig.broadRootConfirmTitle")}
                </h3>
                <p className="text-xs text-fg-secondary leading-relaxed break-words">
                  {t("machineConfig.broadRootConfirmDesc", {
                    roots: pendingBroadRoots.join(", "),
                  })}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="machine-broad-root-cancel-btn"
                disabled={savingConfig}
                onClick={() => setPendingBroadRoots(null)}
                className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary disabled:opacity-40 transition"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-testid="machine-broad-root-confirm-btn"
                disabled={savingConfig}
                onClick={() => void executeSaveConfig(true)}
                className="h-8 rounded-lg bg-danger-solid hover:opacity-90 disabled:opacity-40 px-3.5 text-xs font-semibold text-white transition"
              >
                {t("machineConfig.broadRootConfirmBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
