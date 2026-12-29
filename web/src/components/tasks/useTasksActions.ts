import { useCallback, useEffect, useState } from "react";
import {
  ActionCancelTaskHubDraft,
  ActionDismissTaskHubDraft,
  type CancelTaskHubDraftResponse,
  type DismissTaskHubDraftResponse,
  type HydraClient,
  type TaskHubDraftJob,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import type { SignedActionItem } from "./BotRegistryPanels.js";
import { dispatchSignedTaskAction } from "./tasksUtils.js";

export interface UseTasksActionsOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  refreshAll: () => Promise<void>;
  onRequestUnlock: () => void;
  setErr: (err: string) => void;
  t: TranslateFn;
  upsertDraftJob?: (job: TaskHubDraftJob) => void;
  removeDraftJob?: (jobId: string) => void;
}

export interface UseTasksActionsResult {
  busyAction: boolean;
  busyDraftJobId: string | null;
  sendSigned: (action: string, payload: unknown) => Promise<void>;
  sendSignedBatch: (actions: SignedActionItem[]) => Promise<void>;
  cancelDraftJob: (jobId: string) => Promise<void>;
  dismissDraftJob: (jobId: string) => Promise<void>;
}

export function useTasksActions({
  client,
  vault,
  machineId,
  refreshAll,
  onRequestUnlock,
  setErr,
  t,
  upsertDraftJob,
  removeDraftJob,
}: UseTasksActionsOptions): UseTasksActionsResult {
  const [busyAction, setBusyAction] = useState(false);
  const [busyDraftJobId, setBusyDraftJobId] = useState<string | null>(null);

  useEffect(() => {
    setBusyDraftJobId(null);
  }, [machineId]);

  const sendSigned = useCallback(
    async (action: string, payload: unknown) => {
      if (!machineId) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      setBusyAction(true);
      setErr("");
      try {
        const res = await dispatchSignedTaskAction({
          client,
          vault,
          machineId,
          action,
          payload,
          onRequestUnlock,
        });
        if (!res.ok) {
          if (res.error) setErr(res.error);
          return;
        }
        await refreshAll();
      } finally {
        setBusyAction(false);
      }
    },
    [client, vault, machineId, refreshAll, onRequestUnlock, setErr]
  );

  const sendSignedBatch = useCallback(
    async (actions: SignedActionItem[]) => {
      if (!machineId || actions.length === 0) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      setBusyAction(true);
      setErr("");
      const failures: string[] = [];
      let succeeded = 0;
      try {
        for (const item of actions) {
          const res = await dispatchSignedTaskAction({
            client,
            vault,
            machineId,
            action: item.action,
            payload: item.payload,
            onRequestUnlock,
          });
          if (res.ok) {
            succeeded++;
          } else {
            if (!vault.isUnlocked()) break;
            if (res.error) failures.push(res.error);
          }
        }
        if (failures.length > 0) {
          setErr(
            failures.length === 1
              ? failures[0]!
              : t("tasks.batchFailed", {
                  failed: failures.length,
                  total: actions.length,
                  first: failures[0]!,
                })
          );
        }
        if (succeeded > 0 || failures.length === 0) {
          await refreshAll();
        }
      } finally {
        setBusyAction(false);
      }
    },
    [client, vault, machineId, refreshAll, onRequestUnlock, setErr, t]
  );

  const cancelDraftJob = useCallback(
    async (jobId: string) => {
      if (!machineId) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      setBusyDraftJobId(jobId);
      setErr("");
      try {
        const env = await vault.signWriteEnvelope(machineId, ActionCancelTaskHubDraft, {
          job_id: jobId,
        });
        const resp = await client.rpc<CancelTaskHubDraftResponse>(
          machineId,
          ActionCancelTaskHubDraft,
          env
        );
        if (resp.error) {
          setErr(resp.error.message);
          return;
        }
        if (resp.payload?.job) {
          upsertDraftJob?.(resp.payload.job);
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : t("tasks.aiDraft.preview.cancelFailed"));
      } finally {
        setBusyDraftJobId(null);
      }
    },
    [client, machineId, onRequestUnlock, setErr, t, upsertDraftJob, vault]
  );

  const dismissDraftJob = useCallback(
    async (jobId: string) => {
      if (!machineId) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      setBusyDraftJobId(jobId);
      setErr("");
      try {
        const env = await vault.signWriteEnvelope(machineId, ActionDismissTaskHubDraft, {
          job_id: jobId,
        });
        const resp = await client.rpc<DismissTaskHubDraftResponse>(
          machineId,
          ActionDismissTaskHubDraft,
          env
        );
        if (resp.error) {
          setErr(resp.error.message);
          return;
        }
        removeDraftJob?.(jobId);
      } catch (e) {
        setErr(e instanceof Error ? e.message : t("tasks.aiDraft.preview.dismissFailed"));
      } finally {
        setBusyDraftJobId(null);
      }
    },
    [client, machineId, onRequestUnlock, removeDraftJob, setErr, t, vault]
  );

  return {
    busyAction,
    busyDraftJobId,
    sendSigned,
    sendSignedBatch,
    cancelDraftJob,
    dismissDraftJob,
  };
}
