import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionDiscoverCLIBinaries,
  ActionGetMachineConfig,
  ActionUpdateMachineConfig,
  type CLIBinaryDiscoveryItem,
  type DiscoverCLIBinariesResponse,
  type GetMachineConfigResponse,
  type HydraClient,
  type MachineInfo,
  type UpdateMachineConfigPayload,
  type UpdateMachineConfigResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  buildUpdateMachineConfigPayload,
  createMachineConfigDraft,
  hasNewlyAddedBroadRoot,
  isLegacyUnsupportedError,
  isMachineConfigDirty,
  type MachineConfigDraft,
} from "./machineConfigHelpers.js";
import { useTranslation } from "../i18n/index.js";

export type CommitMachineConfigResult =
  | { status: "ok"; payload: UpdateMachineConfigResponse }
  | { status: "empty" }
  | { status: "busy" }
  | { status: "stale" }
  | { status: "locked" }
  | { status: "error"; code?: string; message: string }
  | { status: "exception"; error: unknown };

export interface CommitMachineConfigOptions {
  getSuccessNotice?: (resp: UpdateMachineConfigResponse) => string;
  clearPendingBroadRoots?: boolean;
}

export interface UseMachineConfigStateOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo | null;
  onRequestUnlock: () => void;
  onAfterConfigSaved?: () => void;
  initialMachineConfig?: GetMachineConfigResponse | null;
  initialBinaryDiscovery?: CLIBinaryDiscoveryItem[] | null;
  initialLegacyUnsupported?: boolean;
  skipInitialFetch?: boolean;
}

export interface UseMachineConfigStateResult {
  machineConfig: GetMachineConfigResponse | null;
  configDraft: MachineConfigDraft | null;
  setConfigDraft: React.Dispatch<React.SetStateAction<MachineConfigDraft | null>>;
  binaryDiscovery: CLIBinaryDiscoveryItem[];
  loadingConfig: boolean;
  rescanningBinaries: boolean;
  legacyUnsupported: boolean;
  configLoadErr: string;
  savingConfig: boolean;
  configSaveErr: string;
  configSaveNotice: string;
  configSaveWarnings: string[];
  pendingBroadRoots: string[] | null;
  setPendingBroadRoots: React.Dispatch<React.SetStateAction<string[] | null>>;
  configDirty: boolean;
  loadMachineConfig: () => Promise<void>;
  loadBinaryDiscovery: () => Promise<void>;
  handleResetConfig: () => void;
  handleRequestSaveConfig: () => void;
  executeSaveConfig: (confirmBroadRoot: boolean) => Promise<void>;
  commitSignedConfigUpdate: (
    payload: UpdateMachineConfigPayload,
    options?: CommitMachineConfigOptions
  ) => Promise<CommitMachineConfigResult>;
}

export function useMachineConfigState({
  client,
  vault,
  machine,
  onRequestUnlock,
  onAfterConfigSaved,
  initialMachineConfig = null,
  initialBinaryDiscovery = null,
  initialLegacyUnsupported = false,
  skipInitialFetch = false,
}: UseMachineConfigStateOptions): UseMachineConfigStateResult {
  const { t } = useTranslation();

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

  const configReqSeqRef = useRef(0);
  const configWriteSeqRef = useRef(0);
  const configWriteInFlightRef = useRef(false);
  const discReqSeqRef = useRef(0);
  const onAfterConfigSavedRef = useRef(onAfterConfigSaved);
  onAfterConfigSavedRef.current = onAfterConfigSaved;
  const initialMachineConfigRef = useRef(initialMachineConfig);
  const initialBinaryDiscoveryRef = useRef(initialBinaryDiscovery);
  const initialLegacyUnsupportedRef = useRef(initialLegacyUnsupported);
  const skipInitialFetchRef = useRef(skipInitialFetch);

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const activeMachineIdRef = useRef<string | null>(machineId);
  activeMachineIdRef.current = machineId;

  useEffect(() => {
    return () => {
      activeMachineIdRef.current = null;
      configReqSeqRef.current += 1;
      configWriteSeqRef.current += 1;
      configWriteInFlightRef.current = false;
      discReqSeqRef.current += 1;
    };
  }, []);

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
      if (seq !== discReqSeqRef.current || activeMachineIdRef.current !== machineId) return;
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
      if (seq !== configReqSeqRef.current || activeMachineIdRef.current !== machineId) return;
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
      if (seq !== configReqSeqRef.current || activeMachineIdRef.current !== machineId) return;
      setConfigLoadErr(e instanceof Error ? e.message : t("machineConfig.errLoad"));
    } finally {
      if (seq === configReqSeqRef.current) {
        setLoadingConfig(false);
      }
    }
  }, [client, machineId, machineOnline, t]);

  useEffect(() => {
    setLoadingConfig(false);
    setRescanningBinaries(false);
    setSavingConfig(false);
    configWriteSeqRef.current += 1;
    configWriteInFlightRef.current = false;
    setConfigSaveErr("");
    setConfigSaveNotice("");
    setConfigSaveWarnings([]);
    setPendingBroadRoots(null);

    if (!machineId) {
      configReqSeqRef.current += 1;
      discReqSeqRef.current += 1;
      setMachineConfig(null);
      setConfigDraft(null);
      setBinaryDiscovery([]);
      setLegacyUnsupported(false);
      setConfigLoadErr("");
      return;
    }

    if (
      initialMachineConfigRef.current ||
      initialLegacyUnsupportedRef.current ||
      initialBinaryDiscoveryRef.current ||
      skipInitialFetchRef.current
    ) {
      configReqSeqRef.current += 1;
      discReqSeqRef.current += 1;
      const presetCfg = initialMachineConfigRef.current;
      const presetDisc = initialBinaryDiscoveryRef.current;
      const presetLegacy = initialLegacyUnsupportedRef.current;
      initialMachineConfigRef.current = null;
      initialBinaryDiscoveryRef.current = null;
      initialLegacyUnsupportedRef.current = false;
      skipInitialFetchRef.current = false;
      setLegacyUnsupported(Boolean(presetLegacy));
      if (presetCfg) {
        setMachineConfig(presetCfg);
        setConfigDraft(createMachineConfigDraft(presetCfg));
      }
      if (presetDisc) {
        setBinaryDiscovery(presetDisc);
      }
      return;
    }

    configReqSeqRef.current += 1;
    discReqSeqRef.current += 1;
    setMachineConfig(null);
    setConfigDraft(null);
    setBinaryDiscovery([]);
    setLegacyUnsupported(false);
    setConfigLoadErr("");

    if (machineOnline) {
      void loadMachineConfig();
      void loadBinaryDiscovery();
    }
  }, [machineId, machineOnline, loadMachineConfig, loadBinaryDiscovery]);

  const configDirty = useMemo(
    () => isMachineConfigDirty(machineConfig, configDraft),
    [machineConfig, configDraft]
  );

  const handleResetConfig = useCallback(() => {
    if (!machineConfig) return;
    setConfigDraft(createMachineConfigDraft(machineConfig));
    setConfigSaveErr("");
    setConfigSaveNotice("");
    setConfigSaveWarnings([]);
    setPendingBroadRoots(null);
  }, [machineConfig]);

  const commitSignedConfigUpdate = useCallback(
    async (
      payload: UpdateMachineConfigPayload,
      options?: CommitMachineConfigOptions
    ): Promise<CommitMachineConfigResult> => {
      if (!machine || !machine.online) {
        return { status: "stale" };
      }
      if (configWriteInFlightRef.current) {
        return { status: "busy" };
      }
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return { status: "locked" };
      }

      const targetMachineId = machine.machine_id;
      const writeSeq = ++configWriteSeqRef.current;
      configWriteInFlightRef.current = true;
      configReqSeqRef.current += 1;
      setLoadingConfig(false);
      const isStillCurrent = () =>
        activeMachineIdRef.current === targetMachineId &&
        configWriteSeqRef.current === writeSeq;

      setConfigSaveErr("");
      setConfigSaveNotice("");
      setConfigSaveWarnings([]);

      try {
        const env = await vault.signWriteEnvelope(
          targetMachineId,
          ActionUpdateMachineConfig,
          payload
        );
        if (!isStillCurrent()) return { status: "stale" };
        const resp = await client.rpc<UpdateMachineConfigResponse>(
          targetMachineId,
          ActionUpdateMachineConfig,
          env
        );
        if (!isStillCurrent()) return { status: "stale" };
        if (resp.error) {
          return {
            status: "error",
            code: resp.error.code,
            message: resp.error.message,
          };
        }
        if (resp.payload?.config) {
          configReqSeqRef.current += 1;
          setLoadingConfig(false);
          setMachineConfig(resp.payload.config);
          setConfigDraft(createMachineConfigDraft(resp.payload.config));
          if (options?.clearPendingBroadRoots) {
            setPendingBroadRoots(null);
          }
          if (options?.getSuccessNotice) {
            setConfigSaveNotice(options.getSuccessNotice(resp.payload));
          }
          setConfigSaveWarnings(resp.payload.warnings ?? []);
          void loadBinaryDiscovery();
          onAfterConfigSavedRef.current?.();
          return { status: "ok", payload: resp.payload };
        }
        return { status: "empty" };
      } catch (e) {
        if (!isStillCurrent()) return { status: "stale" };
        return { status: "exception", error: e };
      } finally {
        if (isStillCurrent()) {
          configWriteInFlightRef.current = false;
        }
      }
    },
    [client, vault, machine, onRequestUnlock, loadBinaryDiscovery]
  );

  const executeSaveConfig = useCallback(
    async (confirmBroadRoot: boolean) => {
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

      setSavingConfig(true);
      const res = await commitSignedConfigUpdate(payload, {
        clearPendingBroadRoots: true,
        getSuccessNotice: (respPayload) =>
          respPayload.backup_created
            ? t("machineConfig.savedNoticeWithBackup")
            : t("machineConfig.savedNotice"),
      });

      if (res.status === "stale") {
        return;
      }
      if (res.status === "error") {
        if (isLegacyUnsupportedError(res.code, res.message)) {
          setLegacyUnsupported(true);
        } else {
          setConfigSaveErr(res.message || t("machineConfig.errSave"));
        }
      } else if (res.status === "exception") {
        setConfigSaveErr(
          res.error instanceof Error ? res.error.message : t("machineConfig.errSave")
        );
      }
      setSavingConfig(false);
    },
    [
      machine,
      machineConfig,
      configDraft,
      savingConfig,
      vault,
      onRequestUnlock,
      commitSignedConfigUpdate,
      t,
    ]
  );

  const handleRequestSaveConfig = useCallback(() => {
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
  }, [machine, machineConfig, configDraft, savingConfig, executeSaveConfig, t]);

  return {
    machineConfig,
    configDraft,
    setConfigDraft,
    binaryDiscovery,
    loadingConfig,
    rescanningBinaries,
    legacyUnsupported,
    configLoadErr,
    savingConfig,
    configSaveErr,
    configSaveNotice,
    configSaveWarnings,
    pendingBroadRoots,
    setPendingBroadRoots,
    configDirty,
    loadMachineConfig,
    loadBinaryDiscovery,
    handleResetConfig,
    handleRequestSaveConfig,
    executeSaveConfig,
    commitSignedConfigUpdate,
  };
}
