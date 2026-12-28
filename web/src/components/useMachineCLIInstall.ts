import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionCancelMachineCLIInstall,
  ActionGetMachineCLIStatus,
  ActionInstallMachineCLI,
  EventMachineCLIInstallUpdated,
  type CancelMachineCLIInstallPayload,
  type CancelMachineCLIInstallResponse,
  type CLIInstallJobSnapshot,
  type GetMachineCLIStatusRequest,
  type GetMachineCLIStatusResponse,
  type GetMachineConfigResponse,
  type HydraClient,
  type InstallMachineCLIPayload,
  type InstallMachineCLIResponse,
  type MachineInfo,
  type UpdateMachineConfigPayload,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  captureCacheEpoch,
  isCacheEpochCurrent,
} from "../cache/cacheLifecycle.js";
import {
  applyCLIInstallJobEventToStatus,
  buildQuickEnableCLIPayload,
  countSkippedMajorUpdates,
  findCLIStatusItem,
  isCLIInstallJobEventPayload,
  isTerminalCLIInstallStatus,
  selectSafeUpdateAllCLIs,
  type BatchCLIUpdateState,
} from "./machineCliHelpers.js";
import { isLegacyUnsupportedError } from "./machineConfigHelpers.js";
import type {
  CommitMachineConfigOptions,
  CommitMachineConfigResult,
} from "./useMachineConfigState.js";
import {
  EMPTY_CLI_INSTALL_ENTRY,
  useCliInstallStore,
} from "../stores/cliInstallStore.js";
import {
  cancelMachineCLIBatchUpdate,
  hasActiveMachineCLIBatchRun,
  notifyBatchRunnerJobSnapshot,
  startMachineCLIBatchUpdate,
  startSingleCLIInstallPoll,
} from "../stores/cliInstallBatchRunner.js";
import { useTranslation } from "../i18n/index.js";

export interface UseMachineCLIInstallOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo | null;
  machineConfig?: GetMachineConfigResponse | null;
  savingConfig?: boolean;
  commitSignedConfigUpdate?: (
    payload: UpdateMachineConfigPayload,
    options?: CommitMachineConfigOptions
  ) => Promise<CommitMachineConfigResult>;
  onDiscoveryNeeded?: () => Promise<void>;
  onRequestUnlock: () => void;
  initialCliStatus?: GetMachineCLIStatusResponse | null;
  skipInitialFetch?: boolean;
  batchPollIntervalMs?: number;
  singlePollIntervalMs?: number;
}

export interface LoadCliStatusOptions {
  refresh?: boolean;
  checkUpdates?: boolean;
}

export interface UseMachineCLIInstallResult {
  cliStatus: GetMachineCLIStatusResponse | null;
  loadingCliStatus: boolean;
  checkingCliUpdates: boolean;
  cliStatusLegacyUnsupported: boolean;
  startingCliInstall: boolean;
  cancellingCliInstall: boolean;
  cliInstallActionErr: string;
  quickEnablingCli: string | null;
  batchUpdate: BatchCLIUpdateState | null;
  loadCliStatus: (opts?: boolean | LoadCliStatusOptions) => Promise<void>;
  handleCheckCLIUpdates: () => Promise<void>;
  handleStartCLIInstall: (
    cli: string,
    action: "install" | "update",
    useMachineProxy?: boolean
  ) => Promise<void>;
  handleCancelCLIInstall: (jobId?: string) => Promise<void>;
  handleQuickEnableCLI: (cli: string, job: CLIInstallJobSnapshot) => Promise<void>;
  handleStartBatchUpdateAll: (useMachineProxy?: boolean) => Promise<void>;
  handleCancelBatchUpdate: () => Promise<void>;
  dismissBatchUpdate: () => void;
}

export function useMachineCLIInstall({
  client,
  vault,
  machine,
  machineConfig = null,
  savingConfig = false,
  commitSignedConfigUpdate,
  onDiscoveryNeeded,
  onRequestUnlock,
  initialCliStatus = null,
  skipInitialFetch = false,
  batchPollIntervalMs = 1200,
  singlePollIntervalMs = 1500,
}: UseMachineCLIInstallOptions): UseMachineCLIInstallResult {
  const { t } = useTranslation();

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const initialStoreEntry = machineId
    ? (useCliInstallStore.getState().byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY)
    : EMPTY_CLI_INSTALL_ENTRY;

  const [cliStatus, setCliStatusLocal] = useState<GetMachineCLIStatusResponse | null>(
    () => initialCliStatus ?? initialStoreEntry.cliStatus
  );
  const [loadingCliStatus, setLoadingCliStatus] = useState(false);
  const [checkingCliUpdates, setCheckingCliUpdates] = useState(false);
  const [cliStatusLegacyUnsupported, setCliStatusLegacyUnsupportedLocal] = useState(
    () => (initialCliStatus ? false : initialStoreEntry.legacyUnsupported)
  );
  const [startingCliInstall, setStartingCliInstall] = useState(false);
  const [cancellingCliInstall, setCancellingCliInstall] = useState(false);
  const [cliInstallActionErr, setCliInstallActionErr] = useState("");
  const [quickEnablingCli, setQuickEnablingCli] = useState<string | null>(null);
  const [batchUpdate, setBatchUpdateLocal] = useState<BatchCLIUpdateState | null>(
    () => initialStoreEntry.batchUpdate
  );

  const cliStatusRef = useRef<GetMachineCLIStatusResponse | null>(cliStatus);
  cliStatusRef.current = cliStatus;
  const cliStatusReqSeqRef = useRef(0);
  const cliActionSeqRef = useRef(0);
  const refreshedSucceededJobIdRef = useRef<string | null>(null);
  const initialCliStatusRef = useRef(initialCliStatus);
  const skipInitialFetchRef = useRef(skipInitialFetch);

  const activeMachineIdRef = useRef<string | null>(machineId);
  activeMachineIdRef.current = machineId;

  const setCliStatusForMachine = useCallback(
    (
      targetMachineId: string | null,
      next:
        | GetMachineCLIStatusResponse
        | null
        | ((prev: GetMachineCLIStatusResponse | null) => GetMachineCLIStatusResponse | null)
    ) => {
      if (!targetMachineId) {
        setCliStatusLocal(next);
        return;
      }
      useCliInstallStore.getState().setCliStatus(targetMachineId, next);
      if (activeMachineIdRef.current === targetMachineId) {
        const latest =
          useCliInstallStore.getState().byMachine[targetMachineId]?.cliStatus ?? null;
        cliStatusRef.current = latest;
        setCliStatusLocal(latest);
      }
    },
    []
  );

  const setLegacyUnsupportedForMachine = useCallback(
    (targetMachineId: string | null, unsupported: boolean) => {
      if (!targetMachineId) {
        setCliStatusLegacyUnsupportedLocal(unsupported);
        return;
      }
      useCliInstallStore.getState().setLegacyUnsupported(targetMachineId, unsupported);
      if (activeMachineIdRef.current === targetMachineId) {
        setCliStatusLegacyUnsupportedLocal(unsupported);
      }
    },
    []
  );

  const setCliStatusForMachineRef = useRef(setCliStatusForMachine);
  setCliStatusForMachineRef.current = setCliStatusForMachine;
  const setLegacyUnsupportedForMachineRef = useRef(setLegacyUnsupportedForMachine);
  setLegacyUnsupportedForMachineRef.current = setLegacyUnsupportedForMachine;
  const onDiscoveryNeededRef = useRef(onDiscoveryNeeded);
  onDiscoveryNeededRef.current = onDiscoveryNeeded;

  // Keep local state synchronized with shared per-machine Zustand store
  // (enables instant sync across Machine & Skills and System Updates tabs,
  // and automatic wipe on executeSessionTeardown without requiring useSyncExternalStore).
  useEffect(() => {
    if (!machineId) return;
    return useCliInstallStore.subscribe((state) => {
      if (activeMachineIdRef.current !== machineId) return;
      const entry = state.byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY;
      cliStatusRef.current = entry.cliStatus;
      setCliStatusLocal(entry.cliStatus);
      setCliStatusLegacyUnsupportedLocal(entry.legacyUnsupported);
      setBatchUpdateLocal(entry.batchUpdate);
    });
  }, [machineId]);

  useEffect(() => {
    return () => {
      activeMachineIdRef.current = null;
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
    };
  }, []);

  const loadCliStatus = useCallback(
    async (opts?: boolean | LoadCliStatusOptions) => {
      if (!machineId || !machineOnline || typeof client.rpc !== "function") return;
      const normalized: LoadCliStatusOptions =
        typeof opts === "boolean" ? { refresh: opts } : (opts ?? {});
      const reqPayload: GetMachineCLIStatusRequest = {
        ...(normalized.refresh ? { refresh: true } : {}),
        ...(normalized.checkUpdates ? { check_updates: true } : {}),
      };
      const targetMachineId = machineId;
      const seq = ++cliStatusReqSeqRef.current;
      const epoch = captureCacheEpoch(targetMachineId);
      setLoadingCliStatus(true);
      if (normalized.checkUpdates) {
        setCheckingCliUpdates(true);
      }
      try {
        const resp = await client.rpc<GetMachineCLIStatusResponse>(
          targetMachineId,
          ActionGetMachineCLIStatus,
          reqPayload
        );
        if (
          seq !== cliStatusReqSeqRef.current ||
          activeMachineIdRef.current !== targetMachineId ||
          !isCacheEpochCurrent(targetMachineId, epoch)
        ) {
          return;
        }
        if (resp.error) {
          if (isLegacyUnsupportedError(resp.error.code, resp.error.message)) {
            setLegacyUnsupportedForMachineRef.current(targetMachineId, true);
            setCliStatusForMachineRef.current(targetMachineId, null);
          }
          return;
        }
        if (resp.payload) {
          setLegacyUnsupportedForMachineRef.current(targetMachineId, false);
          const incoming = resp.payload;
          setCliStatusForMachineRef.current(targetMachineId, (prev) => {
            if (prev && prev.machine_id === incoming.machine_id) {
              let next = incoming;
              if (prev.last_job) {
                next =
                  applyCLIInstallJobEventToStatus(next, prev.last_job, targetMachineId) ??
                  next;
              }
              if (prev.active_job && !next.active_job && !next.last_job) {
                next =
                  applyCLIInstallJobEventToStatus(next, prev.active_job, targetMachineId) ??
                  next;
              }
              return next;
            }
            return incoming;
          });
        }
      } catch {
        // Non-fatal: Phase 1 CLI cards remain usable even if CLI status probing fails
      } finally {
        if (seq === cliStatusReqSeqRef.current && activeMachineIdRef.current === targetMachineId) {
          setLoadingCliStatus(false);
          if (normalized.checkUpdates) {
            setCheckingCliUpdates(false);
          }
        }
      }
    },
    [client, machineId, machineOnline]
  );

  const loadCliStatusRef = useRef(loadCliStatus);
  loadCliStatusRef.current = loadCliStatus;

  const handleCheckCLIUpdates = useCallback(async () => {
    await loadCliStatus({ checkUpdates: true });
  }, [loadCliStatus]);

  useEffect(() => {
    setLoadingCliStatus(false);
    setCheckingCliUpdates(false);
    setStartingCliInstall(false);
    setCancellingCliInstall(false);
    setCliInstallActionErr("");
    setQuickEnablingCli(null);

    if (!machineId) {
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
      setCliStatusLocal(null);
      setCliStatusLegacyUnsupportedLocal(false);
      setBatchUpdateLocal(null);
      return;
    }

    if (initialCliStatusRef.current || skipInitialFetchRef.current) {
      cliStatusReqSeqRef.current += 1;
      const presetCliStatus = initialCliStatusRef.current;
      initialCliStatusRef.current = null;
      skipInitialFetchRef.current = false;
      if (presetCliStatus) {
        setLegacyUnsupportedForMachineRef.current(machineId, false);
        setCliStatusForMachineRef.current(machineId, presetCliStatus);
      } else {
        const cached =
          useCliInstallStore.getState().byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY;
        setCliStatusLocal(cached.cliStatus);
        setCliStatusLegacyUnsupportedLocal(cached.legacyUnsupported);
        setBatchUpdateLocal(cached.batchUpdate);
      }
      return;
    }

    cliStatusReqSeqRef.current += 1;
    cliActionSeqRef.current += 1;
    refreshedSucceededJobIdRef.current = null;

    const cached =
      useCliInstallStore.getState().byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY;
    setCliStatusLocal(cached.cliStatus);
    setCliStatusLegacyUnsupportedLocal(cached.legacyUnsupported);
    setBatchUpdateLocal(cached.batchUpdate);

    if (machineOnline) {
      void loadCliStatusRef.current(false);
    }
  }, [machineId, machineOnline]);

  // Subscribe to live `machine.cli_install_updated` events for the active machine
  useEffect(() => {
    if (!machineId || typeof client.subscribeEvent !== "function") return;
    const subEpoch = captureCacheEpoch(machineId);
    return client.subscribeEvent((frame) => {
      if (frame.type !== "event" || frame.action !== EventMachineCLIInstallUpdated) {
        return;
      }
      if (!isCLIInstallJobEventPayload(frame.payload)) return;
      const evMachineId = frame.payload.machine_id || frame.machine_id || "";
      if (evMachineId && evMachineId !== machineId) return;
      if (activeMachineIdRef.current !== machineId) return;
      if (!isCacheEpochCurrent(machineId, subEpoch)) return;

      const snapshot: CLIInstallJobSnapshot = {
        ...frame.payload,
        machine_id: evMachineId || machineId,
      };
      setCliStatusForMachineRef.current(machineId, (prev) =>
        applyCLIInstallJobEventToStatus(prev, snapshot, machineId)
      );
      notifyBatchRunnerJobSnapshot(machineId, snapshot, isTerminalCLIInstallStatus);

      if (
        snapshot.status === "succeeded" &&
        refreshedSucceededJobIdRef.current !== snapshot.job_id
      ) {
        refreshedSucceededJobIdRef.current = snapshot.job_id;
        void onDiscoveryNeededRef.current?.();
        void loadCliStatusRef.current(false);
      }
    });
  }, [client, machineId]);

  // Lightweight chained-timeout polling fallback with exponential backoff for
  // single-CLI install/update jobs so dropped WS events never leave spinners stuck,
  // while terminal/auth/legacy errors or logout/revocation stop polling immediately.
  const activeSingleJobId =
    cliStatus?.active_job?.status === "running" ? cliStatus.active_job.job_id : null;
  const isBatchRunning = Boolean(batchUpdate?.running);

  useEffect(() => {
    if (
      !machineId ||
      !machineOnline ||
      !activeSingleJobId ||
      isBatchRunning ||
      typeof client.rpc !== "function"
    ) {
      return;
    }

    return startSingleCLIInstallPoll({
      client,
      machineId,
      activeJobId: activeSingleJobId,
      baseIntervalMs: singlePollIntervalMs,
      isMachineStillActive: () => activeMachineIdRef.current === machineId,
      isLegacyUnsupported: isLegacyUnsupportedError,
      isTerminalStatus: isTerminalCLIInstallStatus,
      applyJobEvent: applyCLIInstallJobEventToStatus,
      onJobSucceeded: (jobId) => {
        if (refreshedSucceededJobIdRef.current !== jobId) {
          refreshedSucceededJobIdRef.current = jobId;
          void onDiscoveryNeededRef.current?.();
          void loadCliStatusRef.current(false);
        }
      },
    });
  }, [
    client,
    machineId,
    machineOnline,
    activeSingleJobId,
    isBatchRunning,
    singlePollIntervalMs,
  ]);

  const handleStartCLIInstall = useCallback(
    async (cli: string, action: "install" | "update", useMachineProxy?: boolean) => {
      if (
        !machine ||
        !machine.online ||
        machine.mode === "readonly" ||
        startingCliInstall ||
        batchUpdate?.running ||
        hasActiveMachineCLIBatchRun(machine.machine_id)
      ) {
        return;
      }
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      const targetMachineId = machine.machine_id;
      const actionSeq = ++cliActionSeqRef.current;
      const epoch = captureCacheEpoch(targetMachineId);
      const isStillCurrent = () =>
        activeMachineIdRef.current === targetMachineId &&
        cliActionSeqRef.current === actionSeq &&
        isCacheEpochCurrent(targetMachineId, epoch);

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
          setCliStatusForMachineRef.current(targetMachineId, (prev) =>
            applyCLIInstallJobEventToStatus(prev, resp.payload!.job, targetMachineId)
          );
        }
      } catch (e) {
        if (!isStillCurrent()) return;
        setCliInstallActionErr(
          e instanceof Error ? e.message : t("machineConfig.cliInstallErrStart")
        );
      } finally {
        if (
          activeMachineIdRef.current === targetMachineId &&
          cliActionSeqRef.current === actionSeq
        ) {
          setStartingCliInstall(false);
        }
      }
    },
    [client, vault, machine, startingCliInstall, batchUpdate?.running, onRequestUnlock, t]
  );

  const handleCancelCLIInstall = useCallback(
    async (jobId?: string) => {
      if (!machine || !machine.online || machine.mode === "readonly" || cancellingCliInstall) {
        return;
      }
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      const targetMachineId = machine.machine_id;
      const actionSeq = ++cliActionSeqRef.current;
      const epoch = captureCacheEpoch(targetMachineId);
      const isStillCurrent = () =>
        activeMachineIdRef.current === targetMachineId &&
        cliActionSeqRef.current === actionSeq &&
        isCacheEpochCurrent(targetMachineId, epoch);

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
          setCliStatusForMachineRef.current(targetMachineId, (prev) =>
            applyCLIInstallJobEventToStatus(prev, resp.payload!.job, targetMachineId)
          );
        }
      } catch (e) {
        if (!isStillCurrent()) return;
        setCliInstallActionErr(
          e instanceof Error ? e.message : t("machineConfig.cliInstallErrCancel")
        );
      } finally {
        if (
          activeMachineIdRef.current === targetMachineId &&
          cliActionSeqRef.current === actionSeq
        ) {
          setCancellingCliInstall(false);
        }
      }
    },
    [client, vault, machine, cancellingCliInstall, onRequestUnlock, t]
  );

  const handleStartBatchUpdateAll = useCallback(
    async (useMachineProxy?: boolean) => {
      const currentStatus = cliStatusRef.current;
      if (
        !machine ||
        !machine.online ||
        machine.mode === "readonly" ||
        !currentStatus ||
        startingCliInstall ||
        batchUpdate?.running ||
        hasActiveMachineCLIBatchRun(machine.machine_id) ||
        currentStatus.active_job?.status === "running"
      ) {
        return;
      }
      const targets = selectSafeUpdateAllCLIs(currentStatus.clis);
      if (targets.length === 0) return;

      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }

      const targetMachineId = machine.machine_id;
      setCliInstallActionErr("");

      await startMachineCLIBatchUpdate({
        machineId: targetMachineId,
        queue: targets.map((item) => item.cli),
        skippedMajorCount: countSkippedMajorUpdates(currentStatus.clis),
        useMachineProxy,
        client,
        vault,
        batchPollIntervalMs,
        errStartFallback: t("machineConfig.cliInstallErrStart"),
        errFailedFallback: t("machineConfig.cliJobStatusFailed"),
        onRequestUnlock,
        onActionError: (msg) => {
          if (activeMachineIdRef.current === targetMachineId) {
            setCliInstallActionErr(msg);
          }
        },
        onDiscoveryNeeded: () => onDiscoveryNeededRef.current?.() ?? Promise.resolve(),
        onReloadStatus: () =>
          activeMachineIdRef.current === targetMachineId
            ? loadCliStatusRef.current(false)
            : Promise.resolve(),
        applyJobEvent: applyCLIInstallJobEventToStatus,
        isTerminalStatus: isTerminalCLIInstallStatus,
      });
    },
    [machine, startingCliInstall, batchUpdate?.running, vault, onRequestUnlock, client, batchPollIntervalMs, t]
  );

  const handleCancelBatchUpdate = useCallback(async () => {
    const activeJobId = cancelMachineCLIBatchUpdate(activeMachineIdRef.current);
    if (activeJobId) {
      await handleCancelCLIInstall(activeJobId);
    }
  }, [handleCancelCLIInstall]);

  const dismissBatchUpdate = useCallback(() => {
    const targetMachineId = activeMachineIdRef.current;
    if (!targetMachineId) {
      setBatchUpdateLocal(null);
      return;
    }
    useCliInstallStore.getState().setBatchUpdate(targetMachineId, null);
    setBatchUpdateLocal(null);
  }, []);

  const handleQuickEnableCLI = useCallback(
    async (cli: string, job: CLIInstallJobSnapshot) => {
      if (
        !machine ||
        !machine.online ||
        machine.mode === "readonly" ||
        !machineConfig ||
        !commitSignedConfigUpdate ||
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

      setQuickEnablingCli(cli);
      setCliInstallActionErr("");

      const res = await commitSignedConfigUpdate(payload, {
        getSuccessNotice: () => t("machineConfig.cliQuickEnabledNotice", { cli }),
      });

      if (res.status === "stale") {
        return;
      }
      if (res.status === "error") {
        setCliInstallActionErr(res.message || t("machineConfig.errSave"));
      } else if (res.status === "exception") {
        setCliInstallActionErr(
          res.error instanceof Error ? res.error.message : t("machineConfig.errSave")
        );
      }
      setQuickEnablingCli(null);
    },
    [
      machine,
      machineConfig,
      cliStatus,
      quickEnablingCli,
      savingConfig,
      vault,
      onRequestUnlock,
      commitSignedConfigUpdate,
      t,
    ]
  );

  return {
    cliStatus,
    loadingCliStatus,
    checkingCliUpdates,
    cliStatusLegacyUnsupported,
    startingCliInstall,
    cancellingCliInstall,
    cliInstallActionErr,
    quickEnablingCli,
    batchUpdate,
    loadCliStatus,
    handleCheckCLIUpdates,
    handleStartCLIInstall,
    handleCancelCLIInstall,
    handleQuickEnableCLI,
    handleStartBatchUpdateAll,
    handleCancelBatchUpdate,
    dismissBatchUpdate,
  };
}
