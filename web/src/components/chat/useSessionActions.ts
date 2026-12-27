import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionAbortSession,
  ActionCancelQueuedPrompt,
  ActionForkSession,
  ActionInsertQueuedPrompt,
  ActionRenameSession,
  ActionRespondInteraction,
  ActionRewindSession,
  ActionSendPrompt,
  ActionSetSessionConfig,
  ActionSetWatch,
  ActionTakeoverNative,
  type ContentMessage,
  type ForkSessionResponse,
  type HydraClient,
  type MachineInfo,
  type PromptAttachment,
  type QueuedPromptActionResponse,
  type RenameSessionResponse,
  type RewindSessionResponse,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import type { ConfigUpdatePatch } from "../ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../InteractionCard.js";
import type { RewindConfirmOptions } from "../RewindSessionModal.js";
import {
  applyOptimisticAbort,
  applyOptimisticInteractionResolved,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import {
  ABORT_SAFETY_TIMEOUT_MS,
  IDLE_ABORT_STATE,
  beginAbortState,
  isAbortingSession,
  reconcileAbortState,
  type AbortState,
} from "../../utils/abortControl.js";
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

export function useSessionActions({
  client,
  vault,
  session,
  sessionKey,
  machine,
  liveConfig,
  setLiveConfig,
  isActiveTurn,
  messagesRef,
  pendingRewind,
  setPendingRewind,
  abortStateRef,
  activeSessionKeyRef,
  unmountedRef,
  input,
  inputRef,
  setInput,
  attachedImagesRef,
  attachedFilesRef,
  textareaRef,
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
  onSelectSession,
  onCloseTmux,
  t,
}: UseSessionActionsParams): UseSessionActionsResult {
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [watchBusy, setWatchBusy] = useState(false);
  const [abortState, setAbortState] = useState<AbortState>(IDLE_ABORT_STATE);
  abortStateRef.current = abortState;
  const abortTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortReqSeqRef = useRef(0);
  const abortBusy = isAbortingSession(abortState, sessionKey);
  const [submittingInteractionId, setSubmittingInteractionId] = useState<string | null>(null);
  const [ctrlNotice, setCtrlNotice] = useState("");
  const ctrlNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);
  const [titleOverride, setTitleOverride] = useState<{ key: string; title: string } | null>(null);
  const [rewindTarget, setRewindTarget] = useState<ContentMessage | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindErr, setRewindErr] = useState("");
  const [forkBusySeq, setForkBusySeq] = useState<number | null>(null);
  const [undoRestoreCheckpointId, setUndoRestoreCheckpointId] = useState<string | null>(null);
  const [queueBusyIds, setQueueBusyIds] = useState<Set<string>>(() => new Set());
  const queueBusyIdsRef = useRef<Set<string>>(new Set());

  const onSessionChangedRef = useRef(onSessionChanged);
  onSessionChangedRef.current = onSessionChanged;
  const setErrRef = useRef(setErr);
  setErrRef.current = setErr;

  const clearAbortTimer = useCallback(() => {
    if (abortTimerRef.current !== null) {
      clearTimeout(abortTimerRef.current);
      abortTimerRef.current = null;
    }
  }, []);

  const clearAbortState = useCallback(() => {
    abortReqSeqRef.current += 1;
    clearAbortTimer();
    abortStateRef.current = IDLE_ABORT_STATE;
    setAbortState(IDLE_ABORT_STATE);
  }, [abortStateRef, clearAbortTimer]);

  useEffect(() => {
    return () => {
      clearAbortTimer();
      if (ctrlNoticeTimerRef.current !== null) {
        clearTimeout(ctrlNoticeTimerRef.current);
        ctrlNoticeTimerRef.current = null;
      }
    };
  }, [clearAbortTimer]);

  // Reset per-session action state when switching sessions.
  useEffect(() => {
    clearAbortState();
    setErrRef.current("");
    setRewindTarget(null);
    setRewindBusy(false);
    setRewindErr("");
    setEditingTitle(false);
    setRenameBusy(false);
    setWatchBusy(false);
    setConfigBusy(false);
    setTakeoverBusy(false);
    setCtrlNotice("");
    if (ctrlNoticeTimerRef.current !== null) {
      clearTimeout(ctrlNoticeTimerRef.current);
      ctrlNoticeTimerRef.current = null;
    }
    setForkBusySeq(null);
    sendingRef.current = false;
    setSending(false);
    setUndoRestoreCheckpointId(null);
    queueBusyIdsRef.current = new Set();
    setQueueBusyIds(new Set());
  }, [clearAbortState, sessionKey]);

  useEffect(() => {
    setTitleOverride(null);
  }, [sessionKey, session.title]);

  useEffect(() => {
    const next = reconcileAbortState(abortState, {
      sessionKey,
      isActiveTurn,
      sessionStatus: session.status,
      lastUserSeq: session.last_user_seq,
    });
    if (next !== abortState) {
      abortReqSeqRef.current += 1;
      clearAbortTimer();
      abortStateRef.current = next;
      setAbortState(next);
    }
  }, [
    abortState,
    abortStateRef,
    clearAbortTimer,
    isActiveTurn,
    session.last_user_seq,
    session.status,
    sessionKey,
  ]);

  const showCtrlNotice = useCallback(
    (message: string) => {
      setCtrlNotice(message);
      if (ctrlNoticeTimerRef.current !== null) {
        clearTimeout(ctrlNoticeTimerRef.current);
      }
      ctrlNoticeTimerRef.current = setTimeout(() => {
        ctrlNoticeTimerRef.current = null;
        if (!unmountedRef.current) {
          setCtrlNotice("");
        }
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

  const toggleWatch = async (): Promise<boolean> => {
    if (machineOffline) {
      setErr(t("chat.view.machineOffline"));
      return false;
    }
    const startedSessionKey = sessionKey;
    setWatchBusy(true);
    setErr("");
    try {
      const resp = await client.rpc(session.machine_id, ActionSetWatch, {
        agent: session.agent_type,
        session_id: session.session_id,
        watched: !session.watched,
      });
      if (unmountedRef.current) return false;
      const isStillActive = activeSessionKeyRef.current === startedSessionKey;
      if (resp.error) {
        if (isStillActive) {
          setErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return false;
      }
      onSessionChanged();
      return isStillActive;
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errToggleWatch"));
      }
      return false;
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setWatchBusy(false);
      }
    }
  };

  const updateSessionConfig = async (patch: ConfigUpdatePatch): Promise<boolean> => {
    if (machineOffline) {
      setErr(t("chat.view.machineOffline"));
      return false;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    const startedSessionKey = sessionKey;
    setConfigBusy(true);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
        project_path: session.project_path,
      };
      if (patch.permission_mode) payload.permission_mode = patch.permission_mode;
      if (patch.model) payload.model = patch.model;
      if (patch.effort) payload.effort = patch.effort;
      if (patch.agent_mode !== undefined) payload.agent_mode = patch.agent_mode;

      const signed = await vault.signWriteEnvelope(
        session.machine_id,
        "set_session_config",
        payload
      );
      const resp = await client.rpc<SessionConfigState>(
        session.machine_id,
        ActionSetSessionConfig,
        signed
      );
      if (unmountedRef.current) return false;
      const isStillActive = activeSessionKeyRef.current === startedSessionKey;
      if (resp.error) {
        if (isStillActive) {
          setErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return false;
      }
      if (isStillActive && resp.payload) {
        setLiveConfig(resp.payload);
      }
      onSessionChanged();
      return isStillActive;
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errUpdateConfig"));
      }
      return false;
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setConfigBusy(false);
      }
    }
  };

  const takeoverNative = async () => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const startedSessionKey = sessionKey;
    setTakeoverBusy(true);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "takeover_native", {
        agent: session.agent_type,
        session_id: session.session_id,
        project_path: session.project_path,
      });
      const resp = await client.rpc<SessionSummary>(
        session.machine_id,
        ActionTakeoverNative,
        signed
      );
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) {
        return;
      }
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        onCloseTmux();
        onSessionChanged();
        void loadLiveState();
      }
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errTakeover"));
      }
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setTakeoverBusy(false);
      }
    }
  };

  const respondToInteraction = async (answer: InteractionAnswerPayload) => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setSubmittingInteractionId(answer.interaction_id);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
        interaction_id: answer.interaction_id,
      };
      if (answer.decision) payload.decision = answer.decision;
      if (answer.answers) payload.answers = answer.answers;
      if (answer.custom_texts) payload.custom_texts = answer.custom_texts;

      const signed = await vault.signWriteEnvelope(
        session.machine_id,
        "respond_interaction",
        payload
      );
      const resp = await client.rpc(session.machine_id, ActionRespondInteraction, signed);
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        updateProjection((prev) => applyOptimisticInteractionResolved(prev, answer.interaction_id));
        onSessionChanged();
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("chat.view.errRespond"));
    } finally {
      setSubmittingInteractionId(null);
    }
  };

  const handleRenameSession = useCallback(
    async (rawTitle: string): Promise<boolean> => {
      if (renameBusy) return false;
      if (machineOffline) {
        setErr(t("chat.view.machineOffline"));
        return false;
      }
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return false;
      }
      // Allow `/rename ""` to reset to original disk title cleanly.
      const cleanedInput = rawTitle.trim() === '""' || rawTitle.trim() === "''" ? "" : rawTitle;
      const startedSessionKey = sessionKey;
      setRenameBusy(true);
      setErr("");
      try {
        const signed = await vault.signWriteEnvelope(session.machine_id, ActionRenameSession, {
          agent: session.agent_type,
          session_id: session.session_id,
          title: cleanedInput,
        });
        const resp = await client.rpc<RenameSessionResponse>(
          session.machine_id,
          ActionRenameSession,
          signed
        );
        if (unmountedRef.current) return false;
        const isStillActive = activeSessionKeyRef.current === startedSessionKey;
        if (resp.error) {
          if (isStillActive) {
            setErr(`${resp.error.code}: ${resp.error.message}`);
          }
          return false;
        }
        const nextTitle =
          resp.payload?.summary?.title ?? resp.payload?.title ?? cleanedInput.trim();
        onSessionRenamed?.(startedSessionKey, nextTitle, resp.payload?.summary);
        onSessionChanged();
        if (isStillActive) {
          setTitleOverride(nextTitle ? { key: startedSessionKey, title: nextTitle } : null);
          setEditingTitle(false);
          if (resp.payload?.custom_title) {
            showCtrlNotice(t("chat.ctrlCmd.notice.renamed", { title: resp.payload.custom_title }));
          } else if (!cleanedInput.trim()) {
            showCtrlNotice(t("chat.ctrlCmd.notice.renameReset"));
          } else if (nextTitle) {
            showCtrlNotice(t("chat.ctrlCmd.notice.renamed", { title: nextTitle }));
          }
        }
        return true;
      } catch (e) {
        if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
          setErr(e instanceof Error ? e.message : t("chat.ctrlCmd.err.renameFailed"));
        }
        return false;
      } finally {
        if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
          setRenameBusy(false);
        }
      }
    },
    [
      activeSessionKeyRef,
      client,
      machineOffline,
      onRequestUnlock,
      onSessionChanged,
      onSessionRenamed,
      renameBusy,
      session.agent_type,
      session.machine_id,
      session.session_id,
      sessionKey,
      setErr,
      showCtrlNotice,
      t,
      unmountedRef,
      vault,
    ]
  );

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
        if (unmountedRef.current) return;
        if (res.locked) {
          return;
        }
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
    // Intercept unified Hydra control-plane slash commands BEFORE queue/send_prompt
    // so control commands like `/rename ...` never leak as raw prompts to the CLI agent.
    if (await tryExecuteControlSlashCommand(textToSend, attachments.length > 0)) {
      return;
    }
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
      if (attachments.length > 0) {
        payload.attachments = attachments;
      }
      // Only attach permission_mode for legacy headless fallback sessions; native sessions
      // persist authoritative config via set_session_config.
      if (session.control_mode === "managed" && liveConfig.permission_mode) {
        payload.permission_mode = liveConfig.permission_mode;
      }
      const signed = await vault.signWriteEnvelope(session.machine_id, "send_prompt", payload);
      const resp = await client.rpc<SendPromptResponse>(session.machine_id, ActionSendPrompt, signed);
      if (unmountedRef.current || activeSessionKeyRef.current !== sentSessionKey) {
        if (!resp.payload?.queued) {
          onSessionChanged();
        }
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

        if (isAbortingSession(abortStateRef.current, sentSessionKey)) {
          clearAbortState();
        }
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
    if (queueActionsDisabled || queueBusyIdsRef.current.has(queueId)) {
      return;
    }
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
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) {
        return;
      }
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else if (resp.payload) {
        commitQueueActionMutation(mutationToken, resp.payload);
        if (action === ActionInsertQueuedPrompt) {
          if (isAbortingSession(abortStateRef.current, startedSessionKey)) {
            clearAbortState();
          }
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

  const confirmRewind = async (opts: RewindConfirmOptions) => {
    if (!rewindTarget) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const target = rewindTarget;
    setRewindBusy(true);
    setRewindErr("");
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "rewind_session", {
        agent: session.agent_type,
        session_id: session.session_id,
        target_seq: target.seq,
        rewind_conversation: opts.rewindConversation,
        restore_workspace: opts.restoreWorkspace,
      });
      const resp = await client.rpc<RewindSessionResponse>(
        session.machine_id,
        ActionRewindSession,
        signed
      );
      if (resp.error) {
        setRewindErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      const data = resp.payload;
      setRewindErr("");
      setRewindTarget(null);
      clearOptimisticUserMessages();
      if (data?.workspace_restored && data.pre_restore_checkpoint_id) {
        setUndoRestoreCheckpointId(data.pre_restore_checkpoint_id);
      }
      if (data?.conversation_rewound) {
        const promptText = data.restored_prompt_text ?? target.markdown;
        setInput(promptText);
        if (data.pending_rebind) {
          setPendingRewind({ beforeSeq: target.seq, prompt: promptText });
        } else {
          setPendingRewind(null);
        }
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(promptText.length, promptText.length);
          }
        });
      }
      onSessionChanged();
      void loadMessages();
    } catch (e) {
      setRewindErr(e instanceof Error ? e.message : t("chat.view.errRewind"));
    } finally {
      setRewindBusy(false);
    }
  };

  const cancelPendingRewind = async () => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setRewindBusy(true);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "rewind_session", {
        agent: session.agent_type,
        session_id: session.session_id,
        cancel_pending_rewind: true,
      });
      const resp = await client.rpc<RewindSessionResponse>(
        session.machine_id,
        ActionRewindSession,
        signed
      );
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      const currentInput = inputRef ? inputRef.current : (input ?? "");
      if (pendingRewind && currentInput === pendingRewind.prompt) {
        setInput("");
      }
      setPendingRewind(null);
      onSessionChanged();
      void loadMessages();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("chat.view.errCancelRewind"));
    } finally {
      setRewindBusy(false);
    }
  };

  const undoWorkspaceRestore = async () => {
    if (!undoRestoreCheckpointId) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setRewindBusy(true);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "rewind_session", {
        agent: session.agent_type,
        session_id: session.session_id,
        restore_checkpoint_id: undoRestoreCheckpointId,
      });
      const resp = await client.rpc<RewindSessionResponse>(
        session.machine_id,
        ActionRewindSession,
        signed
      );
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      setUndoRestoreCheckpointId(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("chat.view.errUndoRestore"));
    } finally {
      setRewindBusy(false);
    }
  };

  const forkFrom = async (atSeq?: number): Promise<boolean> => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    const startedSessionKey = sessionKey;
    setForkBusySeq(atSeq ?? -1);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
      };
      if (typeof atSeq === "number" && atSeq > 0) {
        payload.at_seq = atSeq;
      }
      const signed = await vault.signWriteEnvelope(session.machine_id, "fork_session", payload);
      const resp = await client.rpc<ForkSessionResponse>(
        session.machine_id,
        ActionForkSession,
        signed
      );
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) {
        return false;
      }
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return false;
      }
      onSessionChanged();
      if (resp.payload?.summary?.session_id) {
        onSelectSession(resp.payload.summary);
      }
      return true;
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errFork"));
      }
      return false;
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setForkBusySeq(null);
      }
    }
  };

  const abortRun = async () => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    if (isAbortingSession(abortStateRef.current, sessionKey)) {
      return;
    }
    const startedSessionKey = sessionKey;
    const abortReqId = ++abortReqSeqRef.current;
    const nextAbortState = beginAbortState(startedSessionKey, session.last_user_seq);
    clearAbortTimer();
    abortStateRef.current = nextAbortState;
    setAbortState(nextAbortState);
    abortTimerRef.current = setTimeout(() => {
      abortTimerRef.current = null;
      if (
        !unmountedRef.current &&
        abortReqSeqRef.current === abortReqId &&
        isAbortingSession(abortStateRef.current, startedSessionKey)
      ) {
        abortStateRef.current = IDLE_ABORT_STATE;
        setAbortState(IDLE_ABORT_STATE);
        onSessionChangedRef.current();
      }
    }, ABORT_SAFETY_TIMEOUT_MS);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "abort_session", {
        agent: session.agent_type,
        session_id: session.session_id,
      });
      const resp = await client.rpc(session.machine_id, ActionAbortSession, signed);
      if (
        unmountedRef.current ||
        activeSessionKeyRef.current !== startedSessionKey ||
        abortReqSeqRef.current !== abortReqId
      ) {
        return;
      }
      if (resp.error) {
        clearAbortState();
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        updateProjection(applyOptimisticAbort);
        clearOptimisticUserMessages();
      }
    } catch (e) {
      if (
        !unmountedRef.current &&
        activeSessionKeyRef.current === startedSessionKey &&
        abortReqSeqRef.current === abortReqId
      ) {
        clearAbortState();
        setErr(e instanceof Error ? e.message : t("chat.view.errAbort"));
      }
    }
  };

  return {
    sending,
    configBusy,
    takeoverBusy,
    watchBusy,
    abortBusy,
    submittingInteractionId,
    ctrlNotice,
    setCtrlNotice,
    showCtrlNotice,
    editingTitle,
    setEditingTitle,
    renameBusy,
    titleOverride,
    rewindTarget,
    setRewindTarget,
    rewindBusy,
    rewindErr,
    setRewindErr,
    forkBusySeq,
    undoRestoreCheckpointId,
    setUndoRestoreCheckpointId,
    queueBusyIds,
    machineReadOnly,
    machineOffline,
    queueActionsDisabled,
    queueDisabledReason,
    customSendAllowsAttachments,
    toggleWatch,
    updateSessionConfig,
    takeoverNative,
    respondToInteraction,
    handleRenameSession,
    sendPrompt,
    insertQueuedPrompt,
    cancelQueuedPrompt,
    confirmRewind,
    cancelPendingRewind,
    undoWorkspaceRestore,
    forkFrom,
    abortRun,
  };
}
