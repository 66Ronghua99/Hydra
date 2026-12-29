import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionAbortWorkroomMember,
  ActionEditWorkroomMessage,
  ActionWithdrawWorkroomMessage,
  type AbortWorkroomMemberResponse,
  type EditWorkroomMessageResponse,
  type HydraClient,
  type VaultKeyManager,
  type WithdrawWorkroomMessageResponse,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import type { WorkroomQueuedMessageItem } from "./workroomQueuedMessages.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface WorkroomWithdrawNotice {
  mode: "refilled" | "preserved" | "empty";
  text: string;
}

export interface UseWorkroomQueuedMessageActionsOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  queuedItems: ReadonlyArray<WorkroomQueuedMessageItem>;
  writesDisabled: boolean;
  isArchived: boolean;
  draftBodyRef: React.RefObject<string>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onDraftBodyChange: (value: string) => void;
  onMessageUpdated?: (resp: EditWorkroomMessageResponse) => void;
  onMessageDeleted?: (resp: WithdrawWorkroomMessageResponse) => void;
  onRequestUnlock: () => void;
  t: TranslateFn;
}

export function useWorkroomQueuedMessageActions({
  client,
  vault,
  machineId,
  workroom,
  queuedItems,
  writesDisabled,
  isArchived,
  draftBodyRef,
  textareaRef,
  onDraftBodyChange,
  onMessageUpdated,
  onMessageDeleted,
  onRequestUnlock,
  t,
}: UseWorkroomQueuedMessageActionsOptions) {
  const [editingMessageId, setEditingMessageId] = useState<number | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [busyIds, setBusyIds] = useState<ReadonlySet<number>>(() => new Set());
  const [dockError, setDockError] = useState("");
  const [withdrawNotice, setWithdrawNotice] = useState<WorkroomWithdrawNotice | null>(null);
  const [interruptConfirmItem, setInterruptConfirmItem] =
    useState<WorkroomQueuedMessageItem | null>(null);
  const [interruptBusy, setInterruptBusy] = useState(false);

  const activeRoomIdRef = useRef(workroom.id);
  activeRoomIdRef.current = workroom.id;
  const unmountedRef = useRef(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearNoticeTimer();
    };
  }, [clearNoticeTimer]);

  useEffect(() => {
    clearNoticeTimer();
    setEditingMessageId(null);
    setEditingDraft("");
    setBusyIds(new Set());
    setDockError("");
    setWithdrawNotice(null);
    setInterruptConfirmItem(null);
    setInterruptBusy(false);
  }, [workroom.id, machineId, clearNoticeTimer]);

  // Close inline editor / confirm modal automatically if the target message is delivered or removed.
  useEffect(() => {
    if (editingMessageId !== null && !queuedItems.some((it) => it.message.id === editingMessageId)) {
      setEditingMessageId(null);
      setEditingDraft("");
    }
    if (
      interruptConfirmItem !== null &&
      !queuedItems.some((it) => it.message.id === interruptConfirmItem.message.id && it.canInterrupt)
    ) {
      setInterruptConfirmItem(null);
    }
  }, [queuedItems, editingMessageId, interruptConfirmItem]);

  useEffect(() => {
    if (isArchived || writesDisabled) {
      setEditingMessageId(null);
      setInterruptConfirmItem(null);
    }
  }, [isArchived, writesDisabled]);

  const setMessageBusy = useCallback((msgId: number, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(msgId);
      else next.delete(msgId);
      return next;
    });
  }, []);

  const showNotice = useCallback(
    (notice: WorkroomWithdrawNotice) => {
      clearNoticeTimer();
      setWithdrawNotice(notice);
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        if (!unmountedRef.current) setWithdrawNotice(null);
      }, 10000);
    },
    [clearNoticeTimer]
  );

  const dismissWithdrawNotice = useCallback(() => {
    clearNoticeTimer();
    setWithdrawNotice(null);
  }, [clearNoticeTimer]);

  const loadWithdrawnIntoDraft = useCallback(() => {
    if (!withdrawNotice?.text) return;
    onDraftBodyChange(withdrawNotice.text);
    clearNoticeTimer();
    setWithdrawNotice(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [withdrawNotice, onDraftBodyChange, clearNoticeTimer, textareaRef]);

  const startEditMessage = useCallback(
    (msg: WorkroomMessage) => {
      if (isArchived || writesDisabled) return;
      setDockError("");
      setEditingMessageId(msg.id);
      setEditingDraft(msg.body_md);
    },
    [isArchived, writesDisabled]
  );

  const cancelEditMessage = useCallback(() => {
    setEditingMessageId(null);
    setEditingDraft("");
    setDockError("");
  }, []);

  const saveEditMessage = useCallback(
    async (msg: WorkroomMessage) => {
      if (isArchived || writesDisabled) return;
      const trimmed = editingDraft.trim();
      const hasAttachments = Boolean(msg.attachments && msg.attachments.length > 0);
      if (!trimmed && !hasAttachments) {
        setDockError(t("feed.queuedDock.errEmptyBody"));
        return;
      }
      const targetRoomId = workroom.id;
      setDockError("");
      setMessageBusy(msg.id, true);
      try {
        const res = await dispatchSignedCoworkerAction<EditWorkroomMessageResponse>({
          client,
          vault,
          machineId,
          action: ActionEditWorkroomMessage,
          payload: {
            room_id: targetRoomId,
            message_id: msg.id,
            body_md: trimmed,
          },
          onRequestUnlock,
        });
        if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) return;
        if (res.locked) return;
        if (!res.ok) {
          setDockError(res.error ?? t("feed.queuedDock.errEdit"));
          return;
        }
        setEditingMessageId(null);
        setEditingDraft("");
        if (res.payload) onMessageUpdated?.(res.payload);
      } finally {
        if (!unmountedRef.current && activeRoomIdRef.current === targetRoomId) {
          setMessageBusy(msg.id, false);
        }
      }
    },
    [
      client,
      editingDraft,
      isArchived,
      machineId,
      onMessageUpdated,
      onRequestUnlock,
      setMessageBusy,
      t,
      vault,
      workroom.id,
      writesDisabled,
    ]
  );

  const withdrawMessage = useCallback(
    async (msg: WorkroomMessage) => {
      if (isArchived || writesDisabled) return;
      const targetRoomId = workroom.id;
      setDockError("");
      setMessageBusy(msg.id, true);
      try {
        const res = await dispatchSignedCoworkerAction<WithdrawWorkroomMessageResponse>({
          client,
          vault,
          machineId,
          action: ActionWithdrawWorkroomMessage,
          payload: {
            room_id: targetRoomId,
            message_id: msg.id,
          },
          onRequestUnlock,
        });
        if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) return;
        if (res.locked) return;
        if (!res.ok) {
          setDockError(res.error ?? t("feed.queuedDock.errWithdraw"));
          return;
        }
        if (editingMessageId === msg.id) {
          setEditingMessageId(null);
          setEditingDraft("");
        }
        if (res.payload) onMessageDeleted?.(res.payload);

        const bodyText = msg.body_md;
        if (!bodyText.trim()) {
          showNotice({ mode: "empty", text: "" });
        } else if (draftBodyRef.current.trim().length === 0) {
          onDraftBodyChange(bodyText);
          showNotice({ mode: "refilled", text: bodyText });
          requestAnimationFrame(() => textareaRef.current?.focus());
        } else {
          showNotice({ mode: "preserved", text: bodyText });
        }
      } finally {
        if (!unmountedRef.current && activeRoomIdRef.current === targetRoomId) {
          setMessageBusy(msg.id, false);
        }
      }
    },
    [
      client,
      draftBodyRef,
      editingMessageId,
      isArchived,
      machineId,
      onDraftBodyChange,
      onMessageDeleted,
      onRequestUnlock,
      setMessageBusy,
      showNotice,
      t,
      textareaRef,
      vault,
      workroom.id,
      writesDisabled,
    ]
  );

  const requestInterruptDeliver = useCallback(
    (item: WorkroomQueuedMessageItem) => {
      if (isArchived || writesDisabled || !item.canInterrupt) return;
      setDockError("");
      setInterruptConfirmItem(item);
    },
    [isArchived, writesDisabled]
  );

  const cancelInterruptDeliver = useCallback(() => {
    if (interruptBusy) return;
    setInterruptConfirmItem(null);
  }, [interruptBusy]);

  const confirmInterruptDeliver = useCallback(async () => {
    const item = interruptConfirmItem;
    if (!item || isArchived || writesDisabled) return;
    const targetRoomId = workroom.id;
    const targetIds = item.busyMembers.map((m) => m.coworker_id);
    if (targetIds.length === 0) {
      setInterruptConfirmItem(null);
      return;
    }
    setInterruptBusy(true);
    setMessageBusy(item.message.id, true);
    setDockError("");
    try {
      let firstError = "";
      for (const coworkerId of targetIds) {
        const res = await dispatchSignedCoworkerAction<AbortWorkroomMemberResponse>({
          client,
          vault,
          machineId,
          action: ActionAbortWorkroomMember,
          payload: {
            room_id: targetRoomId,
            coworker_id: coworkerId,
          },
          onRequestUnlock,
        });
        if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) return;
        if (res.locked) return;
        if (!res.ok && !firstError) {
          firstError = res.error ?? t("feed.queuedDock.errInterrupt");
        }
      }
      setInterruptConfirmItem(null);
      if (firstError) {
        setDockError(firstError);
      }
    } finally {
      if (!unmountedRef.current && activeRoomIdRef.current === targetRoomId) {
        setInterruptBusy(false);
        setMessageBusy(item.message.id, false);
      }
    }
  }, [
    client,
    interruptConfirmItem,
    isArchived,
    machineId,
    onRequestUnlock,
    setMessageBusy,
    t,
    vault,
    workroom.id,
    writesDisabled,
  ]);

  return {
    editingMessageId,
    editingDraft,
    setEditingDraft,
    busyIds,
    dockError,
    dismissDockError: () => setDockError(""),
    withdrawNotice,
    dismissWithdrawNotice,
    loadWithdrawnIntoDraft,
    interruptConfirmItem,
    interruptBusy,
    startEditMessage,
    cancelEditMessage,
    saveEditMessage,
    withdrawMessage,
    requestInterruptDeliver,
    cancelInterruptDeliver,
    confirmInterruptDeliver,
  };
}
