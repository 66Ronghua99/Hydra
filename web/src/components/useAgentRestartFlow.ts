import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionRestartMachineAgent,
  type HydraClient,
  type MachineInfo,
  type RestartMachineAgentPayload,
  type RestartMachineAgentResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { AgentRestartUIState } from "./AgentRestartControls.js";
import { useTranslation } from "../i18n/index.js";

export interface UseAgentRestartFlowOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo | null;
  restartTimeoutMs: number;
  onRequestUnlock: () => void;
  onReconnected?: () => void;
}

export interface UseAgentRestartFlowResult {
  confirmRestartOpen: boolean;
  setConfirmRestartOpen: React.Dispatch<React.SetStateAction<boolean>>;
  restartingRequest: boolean;
  restartState: AgentRestartUIState | null;
  handleConfirmRestartAgent: () => Promise<void>;
  dismissRestartState: () => void;
}

export function useAgentRestartFlow({
  client,
  vault,
  machine,
  restartTimeoutMs,
  onRequestUnlock,
  onReconnected,
}: UseAgentRestartFlowOptions): UseAgentRestartFlowResult {
  const { t } = useTranslation();

  const [confirmRestartOpen, setConfirmRestartOpen] = useState(false);
  const [restartingRequest, setRestartingRequest] = useState(false);
  const [restartState, setRestartState] = useState<AgentRestartUIState | null>(null);

  const restartSeqRef = useRef(0);
  const restartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onReconnectedRef = useRef(onReconnected);
  onReconnectedRef.current = onReconnected;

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
      restartSeqRef.current += 1;
      clearRestartTimer();
    };
  }, [clearRestartTimer]);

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
      onReconnectedRef.current?.();
    }
  }, [machineId, machineOnline, restartState, clearRestartTimer]);

  const handleConfirmRestartAgent = useCallback(async () => {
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
  }, [client, vault, machine, restartingRequest, restartTimeoutMs, onRequestUnlock, clearRestartTimer, t]);

  const dismissRestartState = useCallback(() => {
    clearRestartTimer();
    setRestartState(null);
  }, [clearRestartTimer]);

  return {
    confirmRestartOpen,
    setConfirmRestartOpen,
    restartingRequest,
    restartState,
    handleConfirmRestartAgent,
    dismissRestartState,
  };
}
