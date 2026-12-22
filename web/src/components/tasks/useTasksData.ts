import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  ActionListTaskGroups,
  type HydraClient,
  type ListBotsResponse,
  type ListTaskGroupsResponse,
  type ListTasksResponse,
  type ListWorktreesResponse,
  type TaskGroupSummary,
  type TaskMetricsResponse,
  type WorktreeInfo,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import { computeNeedsYouCount, shouldRefreshTasksOnEvent } from "./tasksUtils.js";

export interface UseTasksDataOptions {
  client: HydraClient;
  machineId: string;
  machineOnline: boolean;
  selectedScope: string;
  onNeedsYouCountChange?: (count: number) => void;
  onMachineSwitch?: () => void;
  t: TranslateFn;
}

export interface UseTasksDataResult {
  botsData: ListBotsResponse | null;
  tasksData: ListTasksResponse | null;
  taskGroups: TaskGroupSummary[];
  worktrees: WorktreeInfo[];
  metrics: TaskMetricsResponse | null;
  loading: boolean;
  err: string;
  setErr: Dispatch<SetStateAction<string>>;
  refreshAll: () => Promise<void>;
}

export function useTasksData({
  client,
  machineId,
  machineOnline,
  selectedScope,
  onNeedsYouCountChange,
  onMachineSwitch,
  t,
}: UseTasksDataOptions): UseTasksDataResult {
  const [botsData, setBotsData] = useState<ListBotsResponse | null>(null);
  const [tasksData, setTasksData] = useState<ListTasksResponse | null>(null);
  const [taskGroups, setTaskGroups] = useState<TaskGroupSummary[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [metrics, setMetrics] = useState<TaskMetricsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const reqSeqRef = useRef(0);
  const prevMachineIdRef = useRef(machineId);
  const onMachineSwitchRef = useRef(onMachineSwitch);
  onMachineSwitchRef.current = onMachineSwitch;

  // Reset scoped state cleanly when switching machines so Machine A data never leaks into Machine B.
  useEffect(() => {
    if (prevMachineIdRef.current === machineId) return;
    prevMachineIdRef.current = machineId;
    reqSeqRef.current++;
    setBotsData(null);
    setTasksData(null);
    setTaskGroups([]);
    setWorktrees([]);
    setMetrics(null);
    setLoading(false);
    setErr("");
    onMachineSwitchRef.current?.();
  }, [machineId]);

  const refreshAll = useCallback(async () => {
    if (!machineId || !machineOnline) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const [bResp, tResp, tgResp, mResp, wResp] = await Promise.all([
        client.rpc<ListBotsResponse>(machineId, "list_bots", {}),
        client.rpc<ListTasksResponse>(machineId, "list_tasks", { scope: "all", limit: 300 }),
        client.rpc<ListTaskGroupsResponse>(machineId, ActionListTaskGroups, { scope: "all" }),
        client.rpc<TaskMetricsResponse>(machineId, "get_task_metrics", {
          project_root: selectedScope || undefined,
        }),
        client.rpc<ListWorktreesResponse>(machineId, "list_worktrees", {
          project_root: selectedScope || undefined,
        }),
      ]);
      if (seq !== reqSeqRef.current) return;
      if (bResp.error) setErr(bResp.error.message);
      else if (bResp.payload) setBotsData(bResp.payload);

      if (tResp.error) setErr(tResp.error.message);
      else if (tResp.payload) setTasksData(tResp.payload);

      if (tgResp.error) setErr(tgResp.error.message);
      else if (tgResp.payload) setTaskGroups(tgResp.payload.groups ?? []);

      if (tResp.payload && tgResp.payload) {
        onNeedsYouCountChange?.(
          computeNeedsYouCount(tResp.payload.open_asks ?? [], tgResp.payload.groups ?? [])
        );
      }

      if (mResp.payload) setMetrics(mResp.payload);
      if (wResp.payload) setWorktrees(wResp.payload.worktrees ?? []);
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setErr(e instanceof Error ? e.message : t("tasks.loadFailed"));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client, machineId, machineOnline, selectedScope, onNeedsYouCountChange, t]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Debounced live refresh scoped strictly to the active machine's ephemeral task.* / task_group.updated / bot.registry events.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = client.subscribeEvent((frame) => {
      if (frame.type !== "event") return;
      if (frame.machine_id && frame.machine_id !== machineId) return;
      if (shouldRefreshTasksOnEvent(frame.action)) {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          void refreshAll();
        }, 250);
      }
    });
    return () => {
      unsub();
      if (timer !== null) clearTimeout(timer);
    };
  }, [client, machineId, refreshAll]);

  return {
    botsData,
    tasksData,
    taskGroups,
    worktrees,
    metrics,
    loading,
    err,
    setErr,
    refreshAll,
  };
}
