import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionGetMachineSkillsStatus,
  type AgentSkillsTargetStatus,
  type HydraClient,
  type MachineInfo,
  type MachineSkillsStatusResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { useTranslation } from "../i18n/index.js";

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

export interface UseMachineSkillsStateOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo | null;
  onRequestUnlock: () => void;
  onStatusUpdated?: (machineId: string, status: MachineSkillsStatusResponse) => void;
  initialStatus?: MachineSkillsStatusResponse | null;
}

export interface UseMachineSkillsStateResult {
  status: MachineSkillsStatusResponse | null;
  selectedAgents: string[];
  initializedSelection: boolean;
  loading: boolean;
  busy: "sync" | "uninstall" | null;
  err: string;
  notice: string;
  hasInstalledInSelection: boolean;
  anyUpdateInSelection: boolean;
  loadStatus: () => Promise<void>;
  toggleAgent: (agent: string) => void;
  runSignedAction: (kind: "sync" | "uninstall") => Promise<void>;
}

export function useMachineSkillsState({
  client,
  vault,
  machine,
  onRequestUnlock,
  onStatusUpdated,
  initialStatus = null,
}: UseMachineSkillsStateOptions): UseMachineSkillsStateResult {
  const { t } = useTranslation();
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

  const reqSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const onStatusUpdatedRef = useRef(onStatusUpdated);
  onStatusUpdatedRef.current = onStatusUpdated;
  const initialStatusRef = useRef(initialStatus);

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const activeMachineIdRef = useRef<string | null>(machineId);
  activeMachineIdRef.current = machineId;

  useEffect(() => {
    return () => {
      activeMachineIdRef.current = null;
      reqSeqRef.current += 1;
      actionSeqRef.current += 1;
      actionInFlightRef.current = false;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    if (!machineId || !machineOnline) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const resp = await client.rpc<MachineSkillsStatusResponse>(
        machineId,
        ActionGetMachineSkillsStatus,
        {}
      );
      if (seq !== reqSeqRef.current || activeMachineIdRef.current !== machineId) return;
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
      if (seq !== reqSeqRef.current || activeMachineIdRef.current !== machineId) return;
      setErr(e instanceof Error ? e.message : t("skills.errInspect"));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client, machineId, machineOnline, t]);

  useEffect(() => {
    setLoading(false);
    setBusy(null);
    actionSeqRef.current += 1;
    actionInFlightRef.current = false;
    if (!machineId) {
      reqSeqRef.current += 1;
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
    reqSeqRef.current += 1;
    setStatus(null);
    setSelectedAgents([]);
    initializedSelectionRef.current = false;
    setInitializedSelection(false);
    setNotice("");
    setErr("");
    void loadStatus();
  }, [machineId, loadStatus]);

  const toggleAgent = useCallback((agent: string) => {
    setSelectedAgents((prev) =>
      prev.includes(agent) ? prev.filter((a) => a !== agent) : [...prev, agent]
    );
  }, []);

  const hasInstalledInSelection = useMemo(() => {
    if (!status) return false;
    return status.targets.some(
      (tg) =>
        selectedAgents.includes(tg.agent) &&
        (tg.status === "installed" || tg.status === "outdated" || tg.status === "partial")
    );
  }, [status, selectedAgents]);

  const anyUpdateInSelection = useMemo(() => {
    if (!status) return true;
    return status.targets.some(
      (tg) =>
        selectedAgents.includes(tg.agent) &&
        (tg.status === "outdated" || tg.status === "partial" || tg.status === "not_installed")
    );
  }, [status, selectedAgents]);

  const runSignedAction = useCallback(
    async (kind: "sync" | "uninstall") => {
      if (
        !machine ||
        !machine.online ||
        selectedAgents.length === 0 ||
        busy !== null ||
        actionInFlightRef.current
      ) {
        return;
      }
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      const targetMachineId = machine.machine_id;
      const agentsSnapshot = [...selectedAgents];
      const actionSeq = ++actionSeqRef.current;
      actionInFlightRef.current = true;
      reqSeqRef.current += 1;
      setLoading(false);
      const isStillCurrent = () =>
        activeMachineIdRef.current === targetMachineId &&
        actionSeqRef.current === actionSeq;

      setBusy(kind);
      setErr("");
      setNotice("");
      try {
        const action =
          kind === "sync" ? "sync_machine_skills" : "uninstall_machine_skills";
        const env = await vault.signWriteEnvelope(targetMachineId, action, {
          agents: agentsSnapshot,
        });
        if (!isStillCurrent()) return;
        const resp = await client.rpc<MachineSkillsStatusResponse>(
          targetMachineId,
          action,
          env
        );
        if (!isStillCurrent()) return;
        if (resp.error) {
          setErr(resp.error.message);
          return;
        }
        if (resp.payload) {
          reqSeqRef.current += 1;
          setLoading(false);
          setStatus(resp.payload);
          onStatusUpdatedRef.current?.(targetMachineId, resp.payload);
          setNotice(
            kind === "sync"
              ? t("skills.noticeSynced", {
                  count: resp.payload.skills.length,
                  agents: agentsSnapshot.join(", "),
                })
              : t("skills.noticeUninstalled", { agents: agentsSnapshot.join(", ") })
          );
        }
      } catch (e) {
        if (!isStillCurrent()) return;
        setErr(e instanceof Error ? e.message : t("skills.errUpdate"));
      } finally {
        if (isStillCurrent()) {
          actionInFlightRef.current = false;
          setBusy(null);
        }
      }
    },
    [client, vault, machine, selectedAgents, busy, onRequestUnlock, t]
  );

  return {
    status,
    selectedAgents,
    initializedSelection,
    loading,
    busy,
    err,
    notice,
    hasInstalledInSelection,
    anyUpdateInSelection,
    loadStatus,
    toggleAgent,
    runSignedAction,
  };
}
