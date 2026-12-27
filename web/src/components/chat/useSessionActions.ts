import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionCancelQueuedPrompt,
  ActionInsertQueuedPrompt,
  ActionSendPrompt,
  type ContentMessage,
  type HydraClient,
  type MachineInfo,
  type PromptAttachment,
  type QueuedPromptActionResponse,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import type { ConfigUpdatePatch } from "../ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../InteractionCard.js";
import type { RewindConfirmOptions } from "../RewindSessionModal.js";
import { type LiveProjectionState } from "../../lib/conversationProjection.js";
import { isAbortingSession, type AbortState } from "../../utils/abortControl.js";
import {
  toProtocolAttachments,
  type ComposerFileDraft,
  type ComposerImageDraft,
} from "../../utils/imageAttachment.js";
import {
  countUserMessages,
  formatOptimisticUserMarkdown,
  maxMessageSeq,
} from "../../utils/optimisticMessages.js";
import {
  executeSignedQueuedPromptAction,
  type MutationQueueSyncToken,
} from "../../utils/promptQueue.js";
import type {
  AppendOptimisticUserMessageInput,
  PendingRewindState,
} from "./useSessionLiveSync.js";
import { useSessionRewindForkAbort } from "./useSessionRewindForkAbort.js";
import { useSessionControlActions } from "./useSessionControlActions.js";

export interface UseSessionActionsParams {
  client: HydraClient;
  vault: VaultKeyManager;
  session: SessionSummary;
  sessionKey: string;
  machine: MachineInfo | null;
  liveConfig: SessionConfigState;
  setLiveConfig: React.Dispatch<React.SetStateAction<SessionConfigState>>;
  isActiveTurn: boolean;
  messagesRef: React.RefObject<ContentMessage[]>;
  pendingRewind: PendingRewindState | null;
  setPendingRewind: React.Dispatch<React.SetStateAction<PendingRewindState | null>>;
  abortStateRef: React.RefObject<AbortState>;
  activeSessionKeyRef: React.RefObject<string>;
  unmountedRef: React.RefObject<boolean>;
  input?: string;
  inputRef?: React.RefObject<string>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachedImagesRef: React.RefObject<ComposerImageDraft[]>;
  attachedFilesRef: React.RefObject<ComposerFileDraft[]>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  composerDisabled: boolean;
  onCustomSendPrompt?: (
    text: string,
    attachments?: PromptAttachment[]
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  customSendSupportsAttachments: boolean;
  tryExecuteControlSlashCommand: (text: string, hasAttachments: boolean) => Promise<boolean>;
  clearSentDraft: (
    sentText: string,
    sentImageIds: ReadonlySet<string>,
    sentFileIds: ReadonlySet<string>
  ) => void;
  markOwnSendScroll: (isCustomSend: boolean) => void;
  beginQueueMutationSync: () => MutationQueueSyncToken;
  commitSendPromptQueueMutation: (
    token: MutationQueueSyncToken,
    payload: SendPromptResponse
  ) => void;
  commitQueueActionMutation: (
    token: MutationQueueSyncToken,
    payload: QueuedPromptActionResponse
  ) => void;
  appendOptimisticUserMessageForSend: (input: AppendOptimisticUserMessageInput) => void;
  clearOptimisticUserMessages: () => void;
  updateProjection: (updater: (prev: LiveProjectionState) => LiveProjectionState) => void;
  clearDismissedError: () => void;
  markSignalNow: () => void;
  loadMessages: (isRetry?: boolean) => Promise<void>;
  loadLiveState: () => Promise<void>;
  setErr: React.Dispatch<React.SetStateAction<string>>;
  onRequestUnlock: () => void;
  onSessionChanged: () => void;
  onSessionRebound?: (oldSessionKey: string, nextSummary: SessionSummary) => void;
  onSessionRenamed?: (sessionKey: string, nextTitle: string, summary?: SessionSummary) => void;
  onSelectSession: (s: SessionSummary) => void;
  onCloseTmux: () => void;
  t: TranslateFn;
}

export interface UseSessionActionsResult {
  sending: boolean;
  configBusy: boolean;
  takeoverBusy: boolean;
  watchBusy: boolean;
  abortBusy: boolean;
  submittingInteractionId: string | null;
  ctrlNotice: string;
  setCtrlNotice: React.Dispatch<React.SetStateAction<string>>;
  showCtrlNotice: (message: string) => void;
  editingTitle: boolean;
  setEditingTitle: React.Dispatch<React.SetStateAction<boolean>>;
  renameBusy: boolean;
  titleOverride: { key: string; title: string } | null;
  rewindTarget: ContentMessage | null;
  setRewindTarget: React.Dispatch<React.SetStateAction<ContentMessage | null>>;
  rewindBusy: boolean;
  rewindErr: string;
  setRewindErr: React.Dispatch<React.SetStateAction<string>>;
  forkBusySeq: number | null;
  undoRestoreCheckpointId: string | null;
  setUndoRestoreCheckpointId: React.Dispatch<React.SetStateAction<string | null>>;
  queueBusyIds: Set<string>;
  machineReadOnly: boolean;
  machineOffline: boolean;
  queueActionsDisabled: boolean;
  queueDisabledReason: string | undefined;
  customSendAllowsAttachments: boolean;
  toggleWatch: () => Promise<boolean>;
  updateSessionConfig: (patch: ConfigUpdatePatch) => Promise<boolean>;
  takeoverNative: () => Promise<void>;
  respondToInteraction: (answer: InteractionAnswerPayload) => Promise<void>;
  handleRenameSession: (rawTitle: string) => Promise<boolean>;
  sendPrompt: (textToSend: string) => Promise<void>;
  insertQueuedPrompt: (queueId: string) => Promise<void>;
  cancelQueuedPrompt: (queueId: string) => Promise<void>;
  confirmRewind: (opts: RewindConfirmOptions) => Promise<void>;
  cancelPendingRewind: () => Promise<void>;
  undoWorkspaceRestore: () => Promise<void>;
  forkFrom: (atSeq?: number) => Promise<boolean>;
  abortRun: () => Promise<void>;
}

export function useSessionActions(params: UseSessionActionsParams): UseSessionActionsResult {
  const {
    client,
    vault,
    session,
    sessionKey,
    machine,
    liveConfig,
    setLiveConfig,
    messagesRef,
    setPendingRewind,
    abortStateRef,
    activeSessionKeyRef,
    unmountedRef,
    attachedImagesRef,
    attachedFilesRef,
    composerDisabled,
    onCustomSendPrompt,
    customSendSupportsAttachments,
    tryExecuteControlSlashCommand,
    clearSentDraft,
    markOwnSendScroll,
    beginQueueMutationSync,
    commitSendPromptQueueMutation,
    commitQueueActionMutation,
    appendOptimisticUserMessageForSend,
    clearOptimisticUserMessages,
    updateProjection,
    clearDismissedError,
    markSignalNow,
    loadMessages,
    loadLiveState,
    setErr,
    onRequestUnlock,
    onSessionChanged,
    onSessionRebound,
    onSessionRenamed,
    onCloseTmux,
    t,
  } = params;

  const rfa = useSessionRewindForkAbort(params);
  const { clearAbortState, setUndoRestoreCheckpointId } = rfa;

  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [ctrlNotice, setCtrlNotice] = useState("");
  const ctrlNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [queueBusyIds, setQueueBusyIds] = useState<Set<string>>(() => new Set());
  const queueBusyIdsRef = useRef<Set<string>>(new Set());

  const setErrRef = useRef(setErr);
  setErrRef.current = setErr;

  useEffect(() => {
    return () => {
      if (ctrlNoticeTimerRef.current !== null) {
        clearTimeout(ctrlNoticeTimerRef.current);
        ctrlNoticeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setErrRef.current("");
    setCtrlNotice("");
    if (ctrlNoticeTimerRef.current !== null) {
      clearTimeout(ctrlNoticeTimerRef.current);
      ctrlNoticeTimerRef.current = null;
    }
    sendingRef.current = false;
    setSending(false);
    queueBusyIdsRef.current = new Set();
    setQueueBusyIds(new Set());
  }, [sessionKey]);

  const showCtrlNotice = useCallback(
    (message: string) => {
      setCtrlNotice(message);
      if (ctrlNoticeTimerRef.current !== null) clearTimeout(ctrlNoticeTimerRef.current);
      ctrlNoticeTimerRef.current = setTimeout(() => {
        ctrlNoticeTimerRef.current = null;
        if (!unmountedRef.current) setCtrlNotice("");
      }, 4000);
    },
    [unmountedRef]
  );

  const machineReadOnly = machine?.mode === "readonly";
  const machineOffline = Boolean(machine && !machine.online);
  const queueActionsDisabled = machineReadOnly || machineOffline;
  const queueDisabledReason = machineOffline
    ? t("chat.view.machineOffline")
    : machineReadOnly
      ? t("chat.view.machineReadOnly")
      : undefined;
  const customSendAllowsAttachments = Boolean(onCustomSendPrompt && customSendSupportsAttachments);

  const ctrl = useSessionControlActions({
    client,
    vault,
    session,
    sessionKey,
    machineOffline,
    setLiveConfig,
    activeSessionKeyRef,
    unmountedRef,
    updateProjection,
    loadLiveState,
    setErr,
    showCtrlNotice,
    onRequestUnlock,
    onSessionChanged,
    onSessionRenamed,
    onCloseTmux,
    t,
  });

  const sendPrompt = async (textToSend: string) => {
    if (composerDisabled || sendingRef.current) return;
    const trimmed = textToSend.trim();
    if (onCustomSendPrompt) {
      const sentImages = customSendAllowsAttachments ? attachedImagesRef.current : [];
      const sentFiles = customSendAllowsAttachments ? attachedFilesRef.current : [];
      const attachments = customSendAllowsAttachments
        ? toProtocolAttachments(sentImages, sentFiles)
        : [];
      if (!trimmed && attachments.length === 0) return;
      const sentImageIds = new Set(sentImages.map((img) => img.id));
      const sentFileIds = new Set(sentFiles.map((f) => f.id));
      sendingRef.current = true;
      setSending(true);
      setErr("");
      try {
        const res = await onCustomSendPrompt(
          trimmed,
          attachments.length > 0 ? attachments : undefined
        );
        if (unmountedRef.current || res.locked) return;
        if (!res.ok) {
          setErr(res.error ?? t("chat.view.errSendMessage"));
          return;
        }
        clearSentDraft(textToSend, sentImageIds, sentFileIds);
        markOwnSendScroll(true);
        onSessionChanged();
      } catch (e: unknown) {
        if (!unmountedRef.current) {
          setErr(e instanceof Error ? e.message : t("chat.view.errSendMessage"));
        }
      } finally {
        sendingRef.current = false;
        if (!unmountedRef.current) setSending(false);
      }
      return;
    }
    const sentImages = attachedImagesRef.current;
    const sentFiles = attachedFilesRef.current;
    const attachments = toProtocolAttachments(sentImages, sentFiles);
    if (!trimmed && attachments.length === 0) return;
    if (await tryExecuteControlSlashCommand(textToSend, attachments.length > 0)) return;
    if (queueActionsDisabled) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const sentSessionKey = sessionKey;
    const mutationToken = beginQueueMutationSync();
    const baseUserCount = countUserMessages(messagesRef.current);
    const baseLastSeq = maxMessageSeq(messagesRef.current);
    const optimisticMarkdown = formatOptimisticUserMarkdown(trimmed, sentImages.length, sentFiles);
    const sentImageIds = new Set(sentImages.map((img) => img.id));
    const sentFileIds = new Set(sentFiles.map((f) => f.id));

    sendingRef.current = true;
    setSending(true);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
        project_path: session.project_path,
        text: trimmed,
      };
      if (attachments.length > 0) payload.attachments = attachments;
      if (session.control_mode === "managed" && liveConfig.permission_mode) {
        payload.permission_mode = liveConfig.permission_mode;
      }
      const signed = await vault.signWriteEnvelope(session.machine_id, "send_prompt", payload);
      const resp = await client.rpc<SendPromptResponse>(session.machine_id, ActionSendPrompt, signed);
      if (unmountedRef.current || activeSessionKeyRef.current !== sentSessionKey) {
        if (!resp.payload?.queued) onSessionChanged();
        return;
      }
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        clearSentDraft(textToSend, sentImageIds, sentFileIds);
        if (resp.payload?.queued === true) {
          commitSendPromptQueueMutation(mutationToken, resp.payload);
          return;
        }
        if (isAbortingSession(abortStateRef.current, sentSessionKey)) clearAbortState();
        if (resp.payload && Array.isArray(resp.payload.queued_prompts)) {
          commitSendPromptQueueMutation(mutationToken, resp.payload);
        }
        setPendingRewind(null);
        setUndoRestoreCheckpointId(null);
        updateProjection((prev) => ({
          ...prev,
          lastError: null,
          lastOutcome: null,
          unpersistedPartialSegments: [],
        }));
        clearDismissedError();
        markSignalNow();
        markOwnSendScroll(false);
        if (resp.payload?.rebound_session_id && resp.payload.summary) {
          clearOptimisticUserMessages();
          onSessionRebound?.(sentSessionKey, resp.payload.summary);
        } else {
          if (optimisticMarkdown) {
            appendOptimisticUserMessageForSend({
              sessionKey: sentSessionKey,
              markdown: optimisticMarkdown,
              timestamp: Math.floor(Date.now() / 1000),
              baseUserCount,
              baseLastSeq,
            });
          }
          onSessionChanged();
          void loadMessages();
        }
      }
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === sentSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errSendPrompt"));
      }
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === sentSessionKey) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  const runQueuedPromptAction = async (
    action: typeof ActionInsertQueuedPrompt | typeof ActionCancelQueuedPrompt,
    queueId: string,
    fallbackError: string
  ) => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    if (queueActionsDisabled || queueBusyIdsRef.current.has(queueId)) return;
    const startedSessionKey = sessionKey;
    const mutationToken = beginQueueMutationSync();
    const nextBusy = new Set(queueBusyIdsRef.current);
    nextBusy.add(queueId);
    queueBusyIdsRef.current = nextBusy;
    setQueueBusyIds(nextBusy);
    setErr("");
    try {
      const resp = await executeSignedQueuedPromptAction({
        client,
        vault,
        machineId: session.machine_id,
        agent: session.agent_type,
        sessionId: session.session_id,
        queueId,
        action,
      });
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else if (resp.payload) {
        commitQueueActionMutation(mutationToken, resp.payload);
        if (action === ActionInsertQueuedPrompt) {
          if (isAbortingSession(abortStateRef.current, startedSessionKey)) clearAbortState();
          updateProjection((prev) => ({
            ...prev,
            lastError: null,
            lastOutcome: null,
            unpersistedPartialSegments: [],
          }));
          clearDismissedError();
        }
      }
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : fallbackError);
      }
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        const cleared = new Set(queueBusyIdsRef.current);
        cleared.delete(queueId);
        queueBusyIdsRef.current = cleared;
        setQueueBusyIds(cleared);
      }
    }
  };

  const insertQueuedPrompt = (queueId: string) =>
    runQueuedPromptAction(ActionInsertQueuedPrompt, queueId, t("chat.view.errInsertQueue"));

  const cancelQueuedPrompt = (queueId: string) =>
    runQueuedPromptAction(ActionCancelQueuedPrompt, queueId, t("chat.view.errCancelQueue"));

  return {
    sending,
    configBusy: ctrl.configBusy,
    takeoverBusy: ctrl.takeoverBusy,
    watchBusy: ctrl.watchBusy,
    abortBusy: rfa.abortBusy,
    submittingInteractionId: ctrl.submittingInteractionId,
    ctrlNotice,
    setCtrlNotice,
    showCtrlNotice,
    editingTitle: ctrl.editingTitle,
    setEditingTitle: ctrl.setEditingTitle,
    renameBusy: ctrl.renameBusy,
    titleOverride: ctrl.titleOverride,
    rewindTarget: rfa.rewindTarget,
    setRewindTarget: rfa.setRewindTarget,
    rewindBusy: rfa.rewindBusy,
    rewindErr: rfa.rewindErr,
    setRewindErr: rfa.setRewindErr,
    forkBusySeq: rfa.forkBusySeq,
    undoRestoreCheckpointId: rfa.undoRestoreCheckpointId,
    setUndoRestoreCheckpointId: rfa.setUndoRestoreCheckpointId,
    queueBusyIds,
    machineReadOnly,
    machineOffline,
    queueActionsDisabled,
    queueDisabledReason,
    customSendAllowsAttachments,
    toggleWatch: ctrl.toggleWatch,
    updateSessionConfig: ctrl.updateSessionConfig,
    takeoverNative: ctrl.takeoverNative,
    respondToInteraction: ctrl.respondToInteraction,
    handleRenameSession: ctrl.handleRenameSession,
    sendPrompt,
    insertQueuedPrompt,
    cancelQueuedPrompt,
    confirmRewind: rfa.confirmRewind,
    cancelPendingRewind: rfa.cancelPendingRewind,
    undoWorkspaceRestore: rfa.undoWorkspaceRestore,
    forkFrom: rfa.forkFrom,
    abortRun: rfa.abortRun,
  };
}
