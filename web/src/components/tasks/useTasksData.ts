import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  ActionListTaskGroups,
  ActionListTaskHubDrafts,
  EventTaskHubDraftJobUpdated,
  type HydraClient,
  type ListBotsResponse,
  type ListTaskGroupsResponse,
  type ListTaskHubDraftsResponse,
  type ListTasksResponse,
  type ListWorktreesResponse,
  type TaskGroupSummary,
  type TaskHubDraftJob,
  type TaskHubDraftJobEvent,
  type TaskMetricsResponse,
  type WorktreeInfo,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  applyTaskHubDraftJobEvent,
  computeNeedsYouCount,
  removeTaskHubDraftJob,
  shouldRefreshTasksOnEvent,
  sortTaskHubDraftJobs,
  upsertTaskHubDraftJob,
} from "./tasksUtils.js";

export interface UseTasksDataOptions {
  client: HydraClient;
  machineId: string;
  machineOnline: boolean;
  selectedScope: string;
  syncGeneration?: number;
  onNeedsYouCountChange?: (count: number) => void;
  onMachineSwitch?: () => void;
  t: TranslateFn;
}

export interface UseTasksDataResult {
  botsData: ListBotsResponse | null;
  tasksData: ListTasksResponse | null;
  taskGroups: TaskGroupSummary[];
  draftJobs: TaskHubDraftJob[];
  worktrees: WorktreeInfo[];
  metrics: TaskMetricsResponse | null;
  loading: boolean;
  err: string;
  setErr: Dispatch<SetStateAction<string>>;
  refreshAll: () => Promise<void>;
  upsertDraftJob: (job: TaskHubDraftJob) => void;
  removeDraftJob: (jobId: string) => void;
}

export function useTasksData({
  client,
  machineId,
  machineOnline,
  selectedScope,
  syncGeneration = 0,
  onNeedsYouCountChange,
  onMachineSwitch,
  t,
}: UseTasksDataOptions): UseTasksDataResult {
  const [botsData, setBotsData] = useState<ListBotsResponse | null>(null);
  const [tasksData, setTasksData] = useState<ListTasksResponse | null>(null);
  const [taskGroups, setTaskGroups] = useState<TaskGroupSummary[]>([]);
  const [draftJobs, setDraftJobs] = useState<TaskHubDraftJob[]>([]);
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
    setDraftJobs([]);
    setWorktrees([]);
    setMetrics(null);
    setLoading(false);
    setErr("");
    onMachineSwitchRef.current?.();
  }, [machineId]);

  const upsertDraftJob = useCallback((job: TaskHubDraftJob) => {
    setDraftJobs((prev) => upsertTaskHubDraftJob(prev, job));
  }, []);

  const removeDraftJob = useCallback((jobId: string) => {
    setDraftJobs((prev) => removeTaskHubDraftJob(prev, jobId));
  }, []);

  const refreshAll = useCallback(async () => {
    if (!machineId || !machineOnline) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const [bResp, tResp, tgResp, mResp, wResp, dResp] = await Promise.all([
        client.rpc<ListBotsResponse>(machineId, "list_bots", {}),
        client.rpc<ListTasksResponse>(machineId, "list_tasks", { scope: "all", limit: 300 }),
        client.rpc<ListTaskGroupsResponse>(machineId, ActionListTaskGroups, { scope: "all" }),
        client.rpc<TaskMetricsResponse>(machineId, "get_task_metrics", {
          project_root: selectedScope || undefined,
        }),
        client.rpc<ListWorktreesResponse>(machineId, "list_worktrees", {
          project_root: selectedScope || undefined,
        }),
        client
          .rpc<ListTaskHubDraftsResponse>(machineId, ActionListTaskHubDrafts, {})
          .catch(() => ({ payload: undefined, error: undefined })),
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
      if (dResp.payload && Array.isArray(dResp.payload.jobs)) {
        setDraftJobs((prev) => {
          // Preserve already-fetched preview/validation for unchanged completed jobs across refreshes
          const byId = new Map(prev.map((j) => [j.job_id, j]));
          const next = dResp.payload!.jobs.map((incoming) => {
            const existing = byId.get(incoming.job_id);
            if (
              existing &&
              incoming.status === "completed" &&
              existing.status === "completed" &&
              existing.attempt === incoming.attempt
            ) {
              return {
                ...incoming,
                preview: incoming.preview ?? existing.preview,
                validation: incoming.validation ?? existing.validation,
                apply_result: incoming.apply_result ?? existing.apply_result,
              };
            }
            return incoming;
          });
          return sortTaskHubDraftJobs(next);
        });
      }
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
  }, [refreshAll, syncGeneration]);

  // Debounced live refresh scoped strictly to the active machine's ephemeral task.* / task_group.updated / bot.registry events,
  // while taskhub.draft_job_updated mutates draftJobs in place without triggering full list_bots/list_tasks reloads.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = client.subscribeEvent((frame) => {
      if (frame.type !== "event") return;
      if (frame.machine_id && frame.machine_id !== machineId) return;
      if (frame.action === EventTaskHubDraftJobUpdated) {
        const ev = frame.payload as Partial<TaskHubDraftJobEvent> | undefined;
        if (!ev || (ev.machine_id && ev.machine_id !== machineId)) return;
        setDraftJobs((prev) => applyTaskHubDraftJobEvent(prev, ev));
        return;
      }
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
    draftJobs,
    worktrees,
    metrics,
    loading,
    err,
    setErr,
    refreshAll,
    upsertDraftJob,
    removeDraftJob,
  };
}
