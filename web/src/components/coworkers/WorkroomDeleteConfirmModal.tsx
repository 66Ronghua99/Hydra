import React, { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";
import {
  ActionDeleteWorkroom,
  type DeleteWorkroomResponse,
  type HydraClient,
  type WorkroomSummary,
  type WriteSigner,
} from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { countManagedWorktrees } from "./workroomSettingsHelpers.js";
import { useTranslation } from "../../i18n/index.js";

export interface WorkroomDeleteConfirmModalProps {
  open: boolean;
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  workroom: WorkroomSummary;
  onCancel: () => void;
  onDeleted: (roomId: string) => void;
  onError: (msg: string) => void;
  onRequestUnlock: () => void;
}

export function WorkroomDeleteConfirmModal({
  open,
  client,
  vault,
  machineId,
  workroom,
  onCancel,
  onDeleted,
  onError,
  onRequestUnlock,
}: WorkroomDeleteConfirmModalProps) {
  const { t } = useTranslation();
  const [removeWorktrees, setRemoveWorktrees] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setRemoveWorktrees(false);
      setBusy(false);
    }
  }, [open, workroom.id]);

  const managedWorktreeCount = countManagedWorktrees(workroom.workspaces);
  const spec = buildWorkroomConfirmation(
    { kind: "delete_workroom", workroomTitle: workroom.title },
    t
  );

  const handleConfirm = async () => {
    if (!machineId || busy) return;
    setBusy(true);
    onError("");
    const res = await dispatchSignedCoworkerAction<DeleteWorkroomResponse>({
      client,
      vault,
      machineId,
      action: ActionDeleteWorkroom,
      payload: {
        room_id: workroom.id,
        ...(managedWorktreeCount > 0 && removeWorktrees ? { remove_worktrees: true } : {}),
      },
      onRequestUnlock,
    });
    setBusy(false);
    if (res.locked) return;
    if (!res.ok) {
      onError(res.error ?? t("workroom.settings.errDelete"));
      return;
    }
    onDeleted(workroom.id);
    onCancel();
  };

  return (
    <ConfirmActionModal
      open={open}
      mobileBackLayerId="workroom-delete-confirm-modal"
      title={spec.title}
      description={spec.description}
      confirmLabel={spec.confirmLabel}
      tone={spec.tone}
      busy={busy}
      extraContent={
        managedWorktreeCount > 0 ? (
          <label className="flex items-start gap-2 rounded-lg border border-danger-line/60 bg-danger-subtle/50 px-3 py-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="confirm-delete-remove-worktrees"
              checked={removeWorktrees}
              disabled={busy}
              onChange={(e) => setRemoveWorktrees(e.target.checked)}
              className="mt-0.5 rounded border-line accent-danger shrink-0"
            />
            <span className="min-w-0 flex-1 text-[11px] text-fg-secondary leading-snug">
              <span className="inline-flex items-center gap-1 font-medium text-fg">
                <GitBranch className="h-3 w-3 text-danger shrink-0" />
                <span>
                  {t("workroom.confirm.deleteWorkroom.removeWorktreesLabel", {
                    count: managedWorktreeCount,
                  })}
                </span>
              </span>
              <span className="block text-[10.5px] text-fg-muted mt-0.5">
                {t("workroom.confirm.deleteWorkroom.removeWorktreesHint")}
              </span>
            </span>
          </label>
        ) : undefined
      }
      onCancel={onCancel}
      onConfirm={() => void handleConfirm()}
    />
  );
}
