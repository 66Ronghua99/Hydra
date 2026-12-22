import { useCallback, useState } from "react";
import type { HydraClient, VaultKeyManager } from "@hydra/protocol";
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
}

export interface UseTasksActionsResult {
  busyAction: boolean;
  sendSigned: (action: string, payload: unknown) => Promise<void>;
  sendSignedBatch: (actions: SignedActionItem[]) => Promise<void>;
}

export function useTasksActions({
  client,
  vault,
  machineId,
  refreshAll,
  onRequestUnlock,
  setErr,
  t,
}: UseTasksActionsOptions): UseTasksActionsResult {
  const [busyAction, setBusyAction] = useState(false);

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

  return {
    busyAction,
    sendSigned,
    sendSignedBatch,
  };
}
