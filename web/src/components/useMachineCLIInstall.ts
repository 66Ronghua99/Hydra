import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionCancelMachineCLIInstall,
  ActionGetMachineCLIStatus,
  ActionInstallMachineCLI,
  EventMachineCLIInstallUpdated,
  type CancelMachineCLIInstallPayload,
  type CancelMachineCLIInstallResponse,
  type CLIInstallJobSnapshot,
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
  findCLIStatusItem,
  isCLIInstallJobEventPayload,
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
  machineConfig: GetMachineConfigResponse | null;
  savingConfig: boolean;
  commitSignedConfigUpdate: (
    payload: UpdateMachineConfigPayload,
    options?: CommitMachineConfigOptions
  ) => Promise<CommitMachineConfigResult>;
  onDiscoveryNeeded: () => Promise<void>;
  onRequestUnlock: () => void;
  initialCliStatus?: GetMachineCLIStatusResponse | null;
  skipInitialFetch?: boolean;
}

export interface UseMachineCLIInstallResult {
  cliStatus: GetMachineCLIStatusResponse | null;
  loadingCliStatus: boolean;
  cliStatusLegacyUnsupported: boolean;
  startingCliInstall: boolean;
  cancellingCliInstall: boolean;
  cliInstallActionErr: string;
  quickEnablingCli: string | null;
  loadCliStatus: (refresh?: boolean) => Promise<void>;
  handleStartCLIInstall: (
    cli: string,
    action: "install" | "update",
    useMachineProxy?: boolean
  ) => Promise<void>;
  handleCancelCLIInstall: (jobId?: string) => Promise<void>;
  handleQuickEnableCLI: (cli: string, job: CLIInstallJobSnapshot) => Promise<void>;
}

export function useMachineCLIInstall({
  client,
  vault,
  machine,
  machineConfig,
  savingConfig,
  commitSignedConfigUpdate,
  onDiscoveryNeeded,
  onRequestUnlock,
  initialCliStatus = null,
  skipInitialFetch = false,
}: UseMachineCLIInstallOptions): UseMachineCLIInstallResult {
  const { t } = useTranslation();

  const [cliStatus, setCliStatus] = useState<GetMachineCLIStatusResponse | null>(
    initialCliStatus
  );
  const [loadingCliStatus, setLoadingCliStatus] = useState(false);
  const [cliStatusLegacyUnsupported, setCliStatusLegacyUnsupported] = useState(false);
  const [startingCliInstall, setStartingCliInstall] = useState(false);
  const [cancellingCliInstall, setCancellingCliInstall] = useState(false);
  const [cliInstallActionErr, setCliInstallActionErr] = useState("");
  const [quickEnablingCli, setQuickEnablingCli] = useState<string | null>(null);

  const cliStatusReqSeqRef = useRef(0);
  const cliActionSeqRef = useRef(0);
  const refreshedSucceededJobIdRef = useRef<string | null>(null);
  const initialCliStatusRef = useRef(initialCliStatus);
  const skipInitialFetchRef = useRef(skipInitialFetch);

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const activeMachineIdRef = useRef<string | null>(machineId);
  activeMachineIdRef.current = machineId;

  useEffect(() => {
    return () => {
      activeMachineIdRef.current = null;
      cliStatusReqSeqRef.current += 1;
      cliActionSeqRef.current += 1;
    };
  }, []);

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
    setLoadingCliStatus(false);
    setStartingCliInstall(false);
    setCancellingCliInstall(false);
    setCliInstallActionErr("");
    setQuickEnablingCli(null);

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
      void loadCliStatus(false);
    }
  }, [machineId, machineOnline, loadCliStatus]);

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
        void onDiscoveryNeeded();
        void loadCliStatus(false);
      }
    });
  }, [client, machineId, onDiscoveryNeeded, loadCliStatus]);

  const handleStartCLIInstall = useCallback(
    async (cli: string, action: "install" | "update", useMachineProxy?: boolean) => {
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
    },
    [client, vault, machine, startingCliInstall, onRequestUnlock, t]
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

  const handleQuickEnableCLI = useCallback(
    async (cli: string, job: CLIInstallJobSnapshot) => {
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
    cliStatusLegacyUnsupported,
    startingCliInstall,
    cancellingCliInstall,
    cliInstallActionErr,
    quickEnablingCli,
    loadCliStatus,
    handleStartCLIInstall,
    handleCancelCLIInstall,
    handleQuickEnableCLI,
  };
}
