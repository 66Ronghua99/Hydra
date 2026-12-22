import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionCancelQueuedPrompt,
  ActionInsertQueuedPrompt,
  ActionRenameSession,
  type HydraClient,
  type ContentMessage,
  type ForkSessionResponse,
  type MachineInfo,
  type ParsedFileLink,
  type PromptAttachment,
  type RenameSessionResponse,
  type RewindSessionResponse,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import { FileViewerModal } from "../components/FileViewerModal.js";
import { GitDiffModal } from "../components/GitDiffModal.js";
import {
  RewindSessionModal,
  type RewindConfirmOptions,
} from "../components/RewindSessionModal.js";
import { SessionChatHeader } from "../components/chat/SessionChatHeader.js";
import { LocalTmuxDrawer } from "../components/chat/LocalTmuxDrawer.js";
import { SessionMessageList } from "../components/chat/SessionMessageList.js";
import { SessionChatComposerDock } from "../components/chat/SessionChatComposerDock.js";
import { useSessionScrollNavigation } from "../components/chat/useSessionScrollNavigation.js";
import {
  canSubmitComposerDraft,
  useSessionComposerDraft,
  type ExternalFileAttachmentRequest,
} from "../components/chat/useSessionComposerDraft.js";
import { useSessionLiveSync } from "../components/chat/useSessionLiveSync.js";
import type { ConfigUpdatePatch } from "../components/ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../components/InteractionCard.js";
import {
  executeControlSlashCommandAction,
  mergeControlAndCLISlashCommands,
  type ControlCommandExecutionContext,
  type ParsedControlSlashCommand,
} from "../utils/controlSlashCommands.js";
import { useChatComposerKeyboard } from "../utils/composerKeyboard.js";
import { toProtocolAttachments } from "../utils/imageAttachment.js";
import { sessionCompositeKey } from "./sorting.js";
import {
  ABORT_SAFETY_TIMEOUT_MS,
  IDLE_ABORT_STATE,
  beginAbortState,
  isAbortingSession,
  reconcileAbortState,
  type AbortState,
} from "../utils/abortControl.js";
import {
  countUserMessages,
  formatOptimisticUserMarkdown,
  maxMessageSeq,
} from "../utils/optimisticMessages.js";
import {
  applyOptimisticAbort,
  applyOptimisticInteractionResolved,
} from "../lib/conversationProjection.js";
import { useTranslation } from "../i18n/index.js";
import {
  executeSignedQueuedPromptAction,
  getComposerQueuePresentation,
} from "../utils/promptQueue.js";

export {
  SMOOTH_SCROLL_LOCK_MS,
  reconcileChatBottomScrollState,
} from "../components/chat/useSessionScrollNavigation.js";

export {
  COMPOSER_TEXTAREA_MAX_HEIGHT,
  syncComposerTextareaSize,
  type ExternalFileAttachmentRequest,
} from "../components/chat/useSessionComposerDraft.js";

export {
  OptimisticUserMessageBubble,
  LiveStreamTail,
  type OptimisticUserMessageBubbleProps,
  type LiveStreamTailProps,
} from "../components/chat/SessionMessageList.js";

export {
  projectSummaryStatus,
  computeAutoMarkReadSeq,
} from "../components/chat/useSessionLiveSync.js";

interface Props {
  client: HydraClient;
  vault: VaultKeyManager;
  session: SessionSummary;
  machine?: MachineInfo | null;
  pinnedSessions: SessionSummary[];
  embeddedInTab?: boolean;
  hideAbortButton?: boolean;
  hidePinButton?: boolean;
  onBack: () => void;
  onSelectSession: (s: SessionSummary) => void;
  onTogglePin: (s: SessionSummary) => void;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  onRequestUnlock: () => void;
  onSessionChanged: () => void;
  onSessionRebound?: (oldSessionKey: string, nextSummary: SessionSummary) => void;
  syncGeneration?: number;
  onOpenFileLinkTab?: (link: ParsedFileLink) => void;
  onOpenFilesPanel?: () => void;
  onOpenDiffTab?: () => void;
  onOpenNewSession?: (opts?: { machineId?: string; projectPath?: string; agent?: string }) => void;
  onSessionRenamed?: (sessionKey: string, nextTitle: string, summary?: SessionSummary) => void;
  pendingExternalFile?: ExternalFileAttachmentRequest | null;
  onConsumeExternalFile?: () => void;
  onCustomSendPrompt?: (
    text: string,
    attachments?: PromptAttachment[]
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  customSendSupportsAttachments?: boolean;
  composerDisabled?: boolean;
  composerPlaceholder?: string;
}

export function SessionChatView({
  client,
  vault,
  session,
  machine = null,
  pinnedSessions,
  embeddedInTab = false,
  hideAbortButton = false,
  hidePinButton = false,
  onBack,
  onSelectSession,
  onTogglePin,
  onDismissError,
  onRequestUnlock,
  onSessionChanged,
  onSessionRebound,
  syncGeneration = 0,
  onOpenFileLinkTab,
  onOpenFilesPanel,
  onOpenDiffTab,
  onOpenNewSession,
  onSessionRenamed,
  pendingExternalFile,
  onConsumeExternalFile,
  onCustomSendPrompt,
  customSendSupportsAttachments = false,
  composerDisabled = false,
  composerPlaceholder,
}: Props) {
  const { t, locale } = useTranslation();
  const sessionKey = sessionCompositeKey(session);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [watchBusy, setWatchBusy] = useState(false);
  const [abortState, setAbortState] = useState<AbortState>(IDLE_ABORT_STATE);
  const abortStateRef = useRef<AbortState>(IDLE_ABORT_STATE);
  abortStateRef.current = abortState;
  const abortTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortReqSeqRef = useRef(0);
  const abortBusy = isAbortingSession(abortState, sessionKey);
  const [submittingInteractionId, setSubmittingInteractionId] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [ctrlNotice, setCtrlNotice] = useState("");
  const ctrlNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);
  const [titleOverride, setTitleOverride] = useState<{ key: string; title: string } | null>(null);
  const [fileModal, setFileModal] = useState<ParsedFileLink | { path?: string } | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [rewindTarget, setRewindTarget] = useState<ContentMessage | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindErr, setRewindErr] = useState("");
  const [forkBusySeq, setForkBusySeq] = useState<number | null>(null);
  const [undoRestoreCheckpointId, setUndoRestoreCheckpointId] = useState<string | null>(null);
  const [queueBusyIds, setQueueBusyIds] = useState<Set<string>>(() => new Set());
  const queueBusyIdsRef = useRef<Set<string>>(new Set());
  const activeSessionKeyRef = useRef<string>(sessionKey);
  activeSessionKeyRef.current = sessionKey;
  const unmountedRef = useRef(false);
  const restorePendingRewindPromptRef = useRef<(prompt: string) => void>(() => {});
  const handleRestorePendingRewindPrompt = useCallback((prompt: string) => {
    restorePendingRewindPromptRef.current(prompt);
  }, []);

  const {
    messageState,
    messages,
    messagesRef,
    visibleOptimisticUserMsgs,
    loadingMessages,
    loadMessages,
    loadLiveState,
    appendOptimisticUserMessageForSend,
    clearOptimisticUserMessages,
    liveConfig,
    setLiveConfig,
    projection,
    updateProjection,
    effectiveStatus,
    summaryStatus,
    isActiveTurn,
    pendingInteractions,
    liveActivity,
    displayTail,
    availableCommands,
    pendingRewind,
    setPendingRewind,
    promptQueue,
    beginQueueMutationSync,
    commitSendPromptQueueMutation,
    commitQueueActionMutation,
    clearDismissedError,
    markSignalNow,
    showTerminalError,
    effectiveErrorMsg,
    effectiveErrorAt,
    dismissBusy,
    stallState,
    handleDismissError,
  } = useSessionLiveSync({
    client,
    session,
    sessionKey,
    syncGeneration,
    abortStateRef,
    activeSessionKeyRef,
    unmountedRef,
    onSessionChanged,
    onDismissError,
    onRestorePendingRewindPrompt: handleRestorePendingRewindPrompt,
    onError: setErr,
    t,
  });

  const effectiveTitle =
    titleOverride && titleOverride.key === sessionKey ? titleOverride.title : session.title;
  const effectiveSession = useMemo(
    () =>
      summaryStatus === session.status && effectiveTitle === session.title
        ? session
        : { ...session, status: summaryStatus, title: effectiveTitle },
    [effectiveTitle, session, summaryStatus]
  );

  // Local terminal tmux compatibility (user's own personal tmux panes only).
  const hasLocalTmux = session.control_mode === "local_tmux" && Boolean(session.pane_id);
  const [showTmux, setShowTmux] = useState(false);

  const isNativeControl = session.control_mode === "native";
  const externalSourceLabel =
    session.external_source === "orca" ? "Orca" : session.external_source || "";
  const supportsImages =
    isNativeControl &&
    (liveConfig.prompt_capabilities ? liveConfig.prompt_capabilities.image : true);
  const supportsFileContext = isNativeControl && Boolean(session.project_path);
  const mergedSlashCommands = useMemo(
    () =>
      onCustomSendPrompt
        ? availableCommands
        : mergeControlAndCLISlashCommands(availableCommands, locale),
    [availableCommands, locale, onCustomSendPrompt]
  );
  const supportsSlashCommands = onCustomSendPrompt
    ? isNativeControl && availableCommands.length > 0
    : mergedSlashCommands.length > 0;
  const allowDollarSkill = session.agent_type === "codex";

  const controlCommandCtxRef = useRef<ControlCommandExecutionContext<ContentMessage> | null>(null);

  const executeControlSlashCommand = useCallback(async (parsed: ParsedControlSlashCommand) => {
    const ctx = controlCommandCtxRef.current;
    if (!ctx) return { clearInput: false };
    return executeControlSlashCommandAction(parsed, ctx);
  }, []);

  const {
    scrollContainerRef,
    userMsgRefs,
    turnJumpItems,
    activeTurnSeq,
    highlightedTurnSeq,
    showJumpLatest,
    scrollToBottom,
    handleScroll,
    handleUserScrollInterrupt,
    jumpToTurn,
    jumpToTop,
    markOwnSendScroll,
  } = useSessionScrollNavigation({
    sessionKey,
    locale,
    messageState,
    messages,
    visibleOptimisticUserMsgs,
    displayTail,
  });

  const {
    input,
    setInput,
    attachedImages,
    attachedFiles,
    attachedImagesRef,
    attachedFilesRef,
    attachedFilePathSet,
    processingImages,
    dragActive,
    setDragActive,
    activeMention,
    setActiveMention,
    activeSlash,
    setActiveSlash,
    imageInputRef,
    textareaRef,
    mentionPopoverRef,
    slashPopoverRef,
    addImageFiles,
    removeAttachedImage,
    removeAttachedFile,
    handleSelectMention,
    handleSelectSlash,
    isControlCommandInput,
    tryExecuteControlSlashCommand,
    syncComposerTriggers,
    triggerSlashMenu,
    triggerAtMention,
    clearSentDraft,
  } = useSessionComposerDraft({
    sessionKey,
    isNativeControl,
    supportsImages,
    supportsFileContext,
    supportsSlashCommands,
    allowDollarSkill,
    pendingExternalFile,
    onConsumeExternalFile,
    onExecuteControlSlashCommand: onCustomSendPrompt ? undefined : executeControlSlashCommand,
    onError: setErr,
  });

  restorePendingRewindPromptRef.current = (savedPrompt: string) => {
    setInput((prev) => (prev.trim() === "" ? savedPrompt : prev));
  };

  const onSessionChangedRef = useRef(onSessionChanged);
  onSessionChangedRef.current = onSessionChanged;
  const onOpenFileLinkTabRef = useRef(onOpenFileLinkTab);
  onOpenFileLinkTabRef.current = onOpenFileLinkTab;

  const handleOpenFileLink = useCallback((link: ParsedFileLink) => {
    if (onOpenFileLinkTabRef.current) {
      onOpenFileLinkTabRef.current(link);
    } else {
      setFileModal(link);
    }
  }, []);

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
  }, [clearAbortTimer]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearAbortTimer();
    };
  }, [clearAbortTimer]);

  // Reset per-session action & UI state when switching sessions.
  useEffect(() => {
    clearAbortState();
    setErr("");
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
    setShowTmux(false);
    queueBusyIdsRef.current = new Set();
    setQueueBusyIds(new Set());
  }, [clearAbortState, sessionKey]);

  useEffect(() => {
    if (!hasLocalTmux && showTmux) {
      setShowTmux(false);
    }
  }, [hasLocalTmux, showTmux]);

  useEffect(() => {
    return () => {
      if (ctrlNoticeTimerRef.current !== null) {
        clearTimeout(ctrlNoticeTimerRef.current);
        ctrlNoticeTimerRef.current = null;
      }
    };
  }, []);

  const showCtrlNotice = useCallback((message: string) => {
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
  }, []);

  const machineReadOnly = machine?.mode === "readonly";
  const machineOffline = Boolean(machine && !machine.online);

  const toggleWatch = async (): Promise<boolean> => {
    if (machineOffline) {
      setErr(t("chat.view.machineOffline"));
      return false;
    }
    const startedSessionKey = sessionKey;
    setWatchBusy(true);
    setErr("");
    try {
      const resp = await client.rpc(session.machine_id, "set_watch", {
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
        "set_session_config",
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
        "takeover_native",
        signed
      );
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) {
        return;
      }
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        setShowTmux(false);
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
      const resp = await client.rpc(session.machine_id, "respond_interaction", signed);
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

  useEffect(() => {
    setTitleOverride(null);
  }, [sessionKey, session.title]);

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
      showCtrlNotice,
      t,
      vault,
    ]
  );

  const queueActionsDisabled = machineReadOnly || machineOffline;
  const queueDisabledReason = machineOffline
    ? t("chat.view.machineOffline")
    : machineReadOnly
      ? t("chat.view.machineReadOnly")
      : undefined;

  const customSendAllowsAttachments = Boolean(onCustomSendPrompt && customSendSupportsAttachments);
  const attachmentsDisabled =
    Boolean(composerDisabled) || (Boolean(onCustomSendPrompt) && !customSendAllowsAttachments);
  const hasSendableContent =
    Boolean(onCustomSendPrompt) && !customSendAllowsAttachments
      ? input.trim().length > 0
      : input.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0;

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
      const resp = await client.rpc<SendPromptResponse>(session.machine_id, "send_prompt", signed);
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
    runQueuedPromptAction(
      ActionInsertQueuedPrompt,
      queueId,
      t("chat.view.errInsertQueue")
    );

  const cancelQueuedPrompt = (queueId: string) =>
    runQueuedPromptAction(
      ActionCancelQueuedPrompt,
      queueId,
      t("chat.view.errCancelQueue")
    );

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
        "rewind_session",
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
        "rewind_session",
        signed
      );
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      if (pendingRewind && input === pendingRewind.prompt) {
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
        "rewind_session",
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
        "fork_session",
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
      const resp = await client.rpc(session.machine_id, "abort_session", signed);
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

  controlCommandCtxRef.current = {
    session,
    effectiveSession,
    liveConfig,
    messages: messagesRef.current,
    machineReadOnly,
    machineOffline,
    isNativeControl,
    isActiveTurn,
    forkBusy: forkBusySeq !== null,
    vaultUnlocked: vault.isUnlocked(),
    hasOpenNewSession: Boolean(onOpenNewSession),
    t,
    setErr,
    showNotice: showCtrlNotice,
    requestUnlock: onRequestUnlock,
    startEditTitle: () => setEditingTitle(true),
    renameSession: handleRenameSession,
    forkFrom: () => forkFrom(),
    openRewind: (target) => {
      setRewindErr("");
      setRewindTarget(target);
    },
    openNewSession: (opts) => onOpenNewSession?.(opts),
    openDiff: () => {
      if (onOpenDiffTab) {
        onOpenDiffTab();
      } else {
        setShowDiff(true);
      }
    },
    togglePin: onTogglePin,
    toggleWatch,
    updateSessionConfig,
    downloadMarkdown: (filename, markdown) => {
      if (typeof document !== "undefined" && typeof URL !== "undefined") {
        const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        URL.revokeObjectURL(url);
      }
    },
  };

  const composerCanSubmit = canSubmitComposerDraft({
    hasSendableContent,
    sending,
    processingImages,
    queueActionsDisabled,
    isControlCommandInput,
    machineOffline,
    composerDisabled,
    hasPendingInteractions: pendingInteractions.length > 0,
  });

  const composerKeyboard = useChatComposerKeyboard({
    canSubmit: composerCanSubmit,
    onBeforeEnter: (e) => {
      if (activeSlash && slashPopoverRef.current?.handleKeyDown(e)) {
        return true;
      }
      if (activeMention && mentionPopoverRef.current?.handleKeyDown(e)) {
        return true;
      }
      return false;
    },
    onSubmit: () => void sendPrompt(input),
  });

  const composerQueue = getComposerQueuePresentation({
    isActiveTurn,
    hasPendingInteractions: pendingInteractions.length > 0,
    controlMode: session.control_mode,
    supportsSlashCommands,
    allowDollarSkill,
    supportsFileContext,
    queuePaused: promptQueue.paused,
    locale,
  });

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
  }, [abortState, clearAbortTimer, isActiveTurn, session.last_user_seq, session.status, sessionKey]);

  const handleRecoverContinue = useCallback(() => {
    const nextVal = input.trim() === "" ? "Continue" : input;
    if (nextVal !== input) {
      setInput(nextVal);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextVal.length, nextVal.length);
      }
    });
  }, [input]);

  return (
    <div className="flex flex-col h-full min-h-0 bg-canvas">
      <SessionChatHeader
        session={session}
        effectiveSession={effectiveSession}
        sessionKey={sessionKey}
        pinnedSessions={pinnedSessions}
        embeddedInTab={embeddedInTab}
        hideAbortButton={hideAbortButton}
        hidePinButton={hidePinButton}
        externalSourceLabel={externalSourceLabel}
        isActiveTurn={isActiveTurn}
        isNativeControl={isNativeControl}
        hasLocalTmux={hasLocalTmux}
        showTmux={showTmux}
        watchBusy={watchBusy}
        forkBusySeq={forkBusySeq}
        abortBusy={abortBusy}
        canRename={!onCustomSendPrompt && !machineReadOnly && !machineOffline}
        renameDisabledReason={
          machineOffline
            ? t("chat.view.machineOffline")
            : machineReadOnly
              ? t("chat.header.renameReadOnlyTooltip")
              : undefined
        }
        renameBusy={renameBusy}
        editingTitle={editingTitle}
        onStartEditTitle={
          onCustomSendPrompt
            ? undefined
            : () => {
                setErr("");
                setEditingTitle(true);
              }
        }
        onCancelEditTitle={() => setEditingTitle(false)}
        onCommitTitle={
          onCustomSendPrompt ? undefined : (nextTitle) => void handleRenameSession(nextTitle)
        }
        onBack={onBack}
        onSelectSession={onSelectSession}
        onTogglePin={onTogglePin}
        onToggleWatch={() => void toggleWatch()}
        onOpenFilesDesktop={() => (onOpenFilesPanel ? onOpenFilesPanel() : setFileModal({}))}
        onOpenFilesMobile={() => setFileModal({})}
        onOpenDiffDesktop={() => (onOpenDiffTab ? onOpenDiffTab() : setShowDiff(true))}
        onOpenDiffMobile={() => setShowDiff(true)}
        onForkSession={() => void forkFrom()}
        onToggleTmux={() => setShowTmux((v) => !v)}
        onAbort={() => void abortRun()}
      />

      {hasLocalTmux && showTmux && session.pane_id && (
        <LocalTmuxDrawer
          key={`${sessionKey}:${session.pane_id}`}
          client={client}
          vault={vault}
          machineId={session.machine_id}
          paneId={session.pane_id}
          onRequestUnlock={onRequestUnlock}
          onSessionChanged={onSessionChanged}
          onError={setErr}
        />
      )}

      <SessionMessageList
        sessionKey={sessionKey}
        projectPath={session.project_path}
        messages={messages}
        visibleOptimisticUserMsgs={visibleOptimisticUserMsgs}
        displayTail={displayTail}
        projection={projection}
        loadingMessages={loadingMessages}
        isActiveTurn={isActiveTurn}
        isNativeControl={isNativeControl}
        rewindBusy={rewindBusy}
        forkBusySeq={forkBusySeq}
        scrollContainerRef={scrollContainerRef}
        userMsgRefs={userMsgRefs}
        turnJumpItems={turnJumpItems}
        activeTurnSeq={activeTurnSeq}
        highlightedTurnSeq={highlightedTurnSeq}
        showJumpLatest={showJumpLatest}
        onScroll={handleScroll}
        onUserScrollInterrupt={handleUserScrollInterrupt}
        onOpenFileLink={handleOpenFileLink}
        onSelectRewindTarget={(m) => {
          setRewindErr("");
          setRewindTarget(m);
        }}
        onForkFrom={(seq) => void forkFrom(seq)}
        onJumpToTurn={jumpToTurn}
        onJumpTop={jumpToTop}
        onJumpBottom={() => scrollToBottom("smooth", true)}
      />

      <SessionChatComposerDock
        client={client}
        machineId={session.machine_id}
        projectPath={session.project_path}
        controlMode={session.control_mode}
        agentType={session.agent_type}
        paneId={session.pane_id}
        isNativeControl={isNativeControl}
        isActiveTurn={isActiveTurn}
        effectiveStatus={effectiveStatus}
        liveConfig={liveConfig}
        liveActivity={liveActivity}
        lastOutcome={projection.lastOutcome}
        streamTruncated={projection.truncated}
        streamDegraded={projection.degraded}
        streamDegradedReason={projection.degradedReason}
        showTerminalError={showTerminalError}
        effectiveErrorMsg={effectiveErrorMsg}
        effectiveErrorAt={effectiveErrorAt}
        dismissBusy={dismissBusy}
        stallState={stallState}
        abortBusy={abortBusy}
        pendingInteractions={pendingInteractions}
        submittingInteractionId={submittingInteractionId}
        promptQueue={promptQueue}
        queueBusyIds={queueBusyIds}
        queueActionsDisabled={queueActionsDisabled}
        queueDisabledReason={queueDisabledReason}
        configBusy={configBusy}
        takeoverBusy={takeoverBusy}
        sending={sending}
        rewindBusy={rewindBusy}
        err={err}
        ctrlNotice={ctrlNotice}
        pendingRewind={pendingRewind}
        undoRestoreCheckpointId={undoRestoreCheckpointId}
        input={input}
        attachedImages={attachedImages}
        attachedFiles={attachedFiles}
        attachedFilePathSet={attachedFilePathSet}
        processingImages={processingImages}
        dragActive={dragActive}
        activeMention={activeMention}
        activeSlash={activeSlash}
        slashCommands={mergedSlashCommands}
        supportsImages={supportsImages}
        supportsFileContext={supportsFileContext}
        supportsSlashCommands={supportsSlashCommands}
        allowDollarSkill={allowDollarSkill}
        attachmentsDisabled={attachmentsDisabled}
        composerDisabled={composerDisabled}
        composerCanSubmit={composerCanSubmit}
        composerPlaceholder={composerPlaceholder}
        composerQueue={composerQueue}
        composerKeyboard={composerKeyboard}
        imageInputRef={imageInputRef}
        textareaRef={textareaRef}
        mentionPopoverRef={mentionPopoverRef}
        slashPopoverRef={slashPopoverRef}
        onDragActiveChange={setDragActive}
        onAddImageFiles={(files) => void addImageFiles(files)}
        onError={setErr}
        onClearError={() => setErr("")}
        onDismissCtrlNotice={() => setCtrlNotice("")}
        onCancelPendingRewind={() => void cancelPendingRewind()}
        onUndoWorkspaceRestore={() => void undoWorkspaceRestore()}
        onDismissUndoRestore={() => setUndoRestoreCheckpointId(null)}
        onRecoverContinue={handleRecoverContinue}
        onDismissError={() => void handleDismissError()}
        onAbort={() => void abortRun()}
        onRespondInteraction={(ans) => void respondToInteraction(ans)}
        onInsertQueuedPrompt={(queueId) => void insertQueuedPrompt(queueId)}
        onCancelQueuedPrompt={(queueId) => void cancelQueuedPrompt(queueId)}
        onUpdateConfig={(patch) => void updateSessionConfig(patch)}
        onTakeoverNative={() => void takeoverNative()}
        onRemoveImage={removeAttachedImage}
        onRemoveFile={removeAttachedFile}
        onSelectSlash={handleSelectSlash}
        onCloseSlash={() => setActiveSlash(null)}
        onSelectMention={handleSelectMention}
        onCloseMention={() => setActiveMention(null)}
        onTriggerSlashMenu={triggerSlashMenu}
        onTriggerAtMention={triggerAtMention}
        onInputChange={(value, selectionStart) => {
          setInput(value);
          syncComposerTriggers(value, selectionStart);
        }}
        onSyncTriggers={syncComposerTriggers}
        onSubmit={() => void sendPrompt(input)}
      />

      {fileModal && (
        <FileViewerModal
          client={client}
          machineId={session.machine_id}
          projectPath={session.project_path}
          initialPath={fileModal.path}
          highlightStart={"startLine" in fileModal ? fileModal.startLine : undefined}
          highlightEnd={"endLine" in fileModal ? fileModal.endLine : undefined}
          onClose={() => setFileModal(null)}
        />
      )}
      {showDiff && (
        <GitDiffModal
          client={client}
          machineId={session.machine_id}
          projectPath={session.project_path}
          onClose={() => setShowDiff(false)}
        />
      )}
      {rewindTarget && (
        <RewindSessionModal
          client={client}
          session={session}
          targetMessage={rewindTarget}
          subsequentCount={Math.max(
            0,
            messages.length - 1 - messages.findIndex((m) => m.seq === rewindTarget.seq)
          )}
          submitting={rewindBusy}
          errorMsg={rewindErr}
          onClose={() => {
            setRewindErr("");
            setRewindTarget(null);
          }}
          onConfirm={(opts) => void confirmRewind(opts)}
        />
      )}
    </div>
  );
}
