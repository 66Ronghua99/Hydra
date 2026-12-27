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
  applyCLIInstallJobEventToStatus,
  buildQuickEnableCLIPayload,
  countSkippedMajorUpdates,
  findCLIStatusItem,
  isCLIInstallJobEventPayload,
  isTerminalCLIInstallStatus,
  selectSafeUpdateAllCLIs,
  type BatchCLIUpdateFailure,
  type BatchCLIUpdateState,
} from "./machineCliHelpers.js";
import { isLegacyUnsupportedError } from "./machineConfigHelpers.js";
import type {
  CommitMachineConfigOptions,
  CommitMachineConfigResult,
} from "./useMachineConfigState.js";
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

interface PendingJobWaiter {
  jobId: string;
  resolve: (job: CLIInstallJobSnapshot | null) => void;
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
}: UseMachineCLIInstallOptions): UseMachineCLIInstallResult {
  const { t } = useTranslation();

  const [cliStatus, setCliStatus] = useState<GetMachineCLIStatusResponse | null>(
    initialCliStatus
  );
  const [loadingCliStatus, setLoadingCliStatus] = useState(false);
  const [checkingCliUpdates, setCheckingCliUpdates] = useState(false);
  const [cliStatusLegacyUnsupported, setCliStatusLegacyUnsupported] = useState(false);
  const [startingCliInstall, setStartingCliInstall] = useState(false);
  const [cancellingCliInstall, setCancellingCliInstall] = useState(false);
  const [cliInstallActionErr, setCliInstallActionErr] = useState("");
  const [quickEnablingCli, setQuickEnablingCli] = useState<string | null>(null);
  const [batchUpdate, setBatchUpdate] = useState<BatchCLIUpdateState | null>(null);

  const cliStatusRef = useRef<GetMachineCLIStatusResponse | null>(initialCliStatus);
  cliStatusRef.current = cliStatus;
  const cliStatusReqSeqRef = useRef(0);
  const cliActionSeqRef = useRef(0);
  const refreshedSucceededJobIdRef = useRef<string | null>(null);
  const initialCliStatusRef = useRef(initialCliStatus);
  const skipInitialFetchRef = useRef(skipInitialFetch);

  // Batch serial update orchestrator refs (strictly scoped to active machine + runId)
  const batchRunIdRef = useRef(0);
  const batchCancelRequestedRef = useRef(false);
  const batchActiveJobIdRef = useRef<string | null>(null);
  const pendingJobWaiterRef = useRef<PendingJobWaiter | null>(null);
  const batchPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const activeMachineIdRef = useRef<string | null>(machineId);
  activeMachineIdRef.current = machineId;

  const clearBatchWaiter = useCallback((resolvedJob: CLIInstallJobSnapshot | null = null) => {
    if (batchPollTimerRef.current !== null) {
      clearInterval(batchPollTimerRef.current);
      batchPollTimerRef.current = null;
    }
    const waiter = pendingJobWaiterRef.current;
    pendingJobWaiterRef.current = null;
    waiter?.resolve(resolvedJob);
  }, []);

  const clearBatchWaiterRef = useRef(clearBatchWaiter);
  clearBatchWaiterRef.current = clearBatchWaiter;
  const onDiscoveryNeededRef = useRef(onDiscoveryNeeded);
  onDiscoveryNeededRef.current = onDiscoveryNeeded;

  useEffect(() => {
    return () => {
      activeMachineIdRef.current = null;
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
      batchRunIdRef.current += 1;
      batchCancelRequestedRef.current = true;
      batchActiveJobIdRef.current = null;
      clearBatchWaiterRef.current(null);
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
        if (seq !== cliStatusReqSeqRef.current || activeMachineIdRef.current !== targetMachineId) {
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
          const incoming = resp.payload;
          setCliStatus((prev) => {
            if (prev && prev.machine_id === incoming.machine_id) {
              let next = incoming;
              if (prev.last_job) {
                next = applyCLIInstallJobEventToStatus(next, prev.last_job, targetMachineId) ?? next;
              }
              if (prev.active_job && !next.active_job && !next.last_job) {
                next = applyCLIInstallJobEventToStatus(next, prev.active_job, targetMachineId) ?? next;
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
    batchRunIdRef.current += 1;
    batchCancelRequestedRef.current = true;
    batchActiveJobIdRef.current = null;
    clearBatchWaiterRef.current(null);
    setBatchUpdate(null);

    if (!machineId) {
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
      setCliStatus(null);
      setCliStatusLegacyUnsupported(false);
      return;
    }

    if (initialCliStatusRef.current || skipInitialFetchRef.current) {
      cliStatusReqSeqRef.current += 1;
      const presetCliStatus = initialCliStatusRef.current;
      initialCliStatusRef.current = null;
      skipInitialFetchRef.current = false;
      if (presetCliStatus) {
        setCliStatus(presetCliStatus);
      }
      return;
    }

    cliStatusReqSeqRef.current += 1;
    cliActionSeqRef.current += 1;
    refreshedSucceededJobIdRef.current = null;
    setCliStatus(null);
    setCliStatusLegacyUnsupported(false);

    if (machineOnline) {
      void loadCliStatusRef.current(false);
    }
  }, [machineId, machineOnline]);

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
        pendingJobWaiterRef.current &&
        pendingJobWaiterRef.current.jobId === snapshot.job_id &&
        isTerminalCLIInstallStatus(snapshot.status)
      ) {
        clearBatchWaiterRef.current(snapshot);
      }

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

  const waitForJobTerminal = useCallback(
    (
      targetMachineId: string,
      runId: number,
      initialJob: CLIInstallJobSnapshot
    ): Promise<CLIInstallJobSnapshot | null> => {
      if (isTerminalCLIInstallStatus(initialJob.status)) {
        return Promise.resolve(initialJob);
      }
      return new Promise((resolve) => {
        pendingJobWaiterRef.current = {
          jobId: initialJob.job_id,
          resolve,
        };
        if (batchPollTimerRef.current !== null) {
          clearInterval(batchPollTimerRef.current);
        }
        batchPollTimerRef.current = setInterval(() => {
          if (
            activeMachineIdRef.current !== targetMachineId ||
            batchRunIdRef.current !== runId ||
            batchCancelRequestedRef.current
          ) {
            clearBatchWaiter(null);
            return;
          }
          if (typeof client.rpc !== "function") return;
          void client
            .rpc<GetMachineCLIStatusResponse>(targetMachineId, ActionGetMachineCLIStatus, {})
            .then((resp) => {
              if (
                activeMachineIdRef.current !== targetMachineId ||
                batchRunIdRef.current !== runId
              ) {
                return;
              }
              const payload = resp.payload;
              if (!payload) return;
              const matched =
                payload.last_job?.job_id === initialJob.job_id
                  ? payload.last_job
                  : payload.active_job?.job_id === initialJob.job_id
                    ? payload.active_job
                    : null;
              if (matched) {
                setCliStatus((prev) =>
                  applyCLIInstallJobEventToStatus(prev, matched, targetMachineId)
                );
                if (isTerminalCLIInstallStatus(matched.status)) {
                  clearBatchWaiter(matched);
                }
              }
            })
            .catch(() => {
              // Transient poll error; WS or next poll tick will resolve
            });
        }, batchPollIntervalMs);
      });
    },
    [client, batchPollIntervalMs, clearBatchWaiter]
  );

  const handleStartCLIInstall = useCallback(
    async (cli: string, action: "install" | "update", useMachineProxy?: boolean) => {
      if (
        !machine ||
        !machine.online ||
        machine.mode === "readonly" ||
        startingCliInstall ||
        batchUpdate?.running
      ) {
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
      const runId = ++batchRunIdRef.current;
      batchCancelRequestedRef.current = false;
      batchActiveJobIdRef.current = null;
      const skippedMajorCount = countSkippedMajorUpdates(currentStatus.clis);
      const queue = targets.map((item) => item.cli);
      const succeeded: string[] = [];
      const failed: BatchCLIUpdateFailure[] = [];
      let cancelled = false;

      const isRunCurrent = () =>
        activeMachineIdRef.current === targetMachineId && batchRunIdRef.current === runId;

      setCliInstallActionErr("");
      setBatchUpdate({
        running: true,
        queue,
        total: queue.length,
        currentIndex: 0,
        currentCli: queue[0] ?? null,
        succeeded: [],
        failed: [],
        cancelled: false,
        skippedMajorCount,
        finished: false,
      });

      for (let i = 0; i < queue.length; i++) {
        if (!isRunCurrent() || batchCancelRequestedRef.current) {
          cancelled = true;
          break;
        }
        const cli = queue[i]!;
        setBatchUpdate({
          running: true,
          queue,
          total: queue.length,
          currentIndex: i,
          currentCli: cli,
          succeeded: [...succeeded],
          failed: [...failed],
          cancelled: false,
          skippedMajorCount,
          finished: false,
        });

        if (!vault.isUnlocked()) {
          onRequestUnlock();
          cancelled = true;
          break;
        }

        try {
          const payload: InstallMachineCLIPayload = {
            cli,
            action: "update",
            ...(typeof useMachineProxy === "boolean"
              ? { use_machine_proxy: useMachineProxy }
              : {}),
          };
          const env = await vault.signWriteEnvelope(
            targetMachineId,
            ActionInstallMachineCLI,
            payload
          );
          if (!isRunCurrent() || batchCancelRequestedRef.current) {
            cancelled = true;
            break;
          }
          const resp = await client.rpc<InstallMachineCLIResponse>(
            targetMachineId,
            ActionInstallMachineCLI,
            env
          );
          if (!isRunCurrent() || batchCancelRequestedRef.current) {
            cancelled = true;
            break;
          }
          if (resp.error) {
            const errMsg = resp.error.message || t("machineConfig.cliInstallErrStart");
            if (resp.error.code === "ERR_MACHINE_READONLY") {
              setCliInstallActionErr(errMsg);
              failed.push({ cli, error: errMsg });
              cancelled = true;
              break;
            }
            failed.push({ cli, error: errMsg });
            continue;
          }
          const job = resp.payload?.job;
          if (!job) {
            failed.push({ cli, error: t("machineConfig.cliInstallErrStart") });
            continue;
          }
          batchActiveJobIdRef.current = job.job_id;
          setCliStatus((prev) =>
            applyCLIInstallJobEventToStatus(prev, job, targetMachineId)
          );

          const finalJob = await waitForJobTerminal(targetMachineId, runId, job);
          batchActiveJobIdRef.current = null;
          if (!isRunCurrent() || batchCancelRequestedRef.current) {
            cancelled = true;
            break;
          }
          if (!finalJob || finalJob.status === "cancelled") {
            cancelled = true;
            break;
          }
          if (finalJob.status === "succeeded") {
            succeeded.push(cli);
          } else {
            failed.push({
              cli,
              error: finalJob.error || t("machineConfig.cliJobStatusFailed"),
            });
          }
        } catch (e) {
          batchActiveJobIdRef.current = null;
          if (!isRunCurrent() || batchCancelRequestedRef.current) {
            cancelled = true;
            break;
          }
          failed.push({
            cli,
            error: e instanceof Error ? e.message : t("machineConfig.cliInstallErrStart"),
          });
        }
      }

      batchActiveJobIdRef.current = null;
      if (!isRunCurrent()) return;

      setBatchUpdate({
        running: false,
        queue,
        total: queue.length,
        currentIndex: queue.length,
        currentCli: null,
        succeeded,
        failed,
        cancelled,
        skippedMajorCount,
        finished: true,
      });

      void onDiscoveryNeeded?.();
      void loadCliStatus(false);
    },
    [
      machine,
      startingCliInstall,
      batchUpdate?.running,
      vault,
      onRequestUnlock,
      client,
      t,
      waitForJobTerminal,
      onDiscoveryNeeded,
      loadCliStatus,
    ]
  );

  const handleCancelBatchUpdate = useCallback(async () => {
    batchCancelRequestedRef.current = true;
    const activeJobId = batchActiveJobIdRef.current ?? cliStatusRef.current?.active_job?.job_id;
    clearBatchWaiter(null);
    setBatchUpdate((prev) =>
      prev
        ? {
            ...prev,
            running: false,
            currentCli: null,
            cancelled: true,
            finished: true,
          }
        : null
    );
    if (activeJobId) {
      await handleCancelCLIInstall(activeJobId);
    }
  }, [clearBatchWaiter, handleCancelCLIInstall]);

  const dismissBatchUpdate = useCallback(() => {
    setBatchUpdate(null);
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
