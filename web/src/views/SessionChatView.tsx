import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionCancelQueuedPrompt,
  ActionDismissError,
  ActionInsertQueuedPrompt,
  ActionRenameSession,
  EventSessionQueueUpdated,
  type HydraClient,
  type ContentMessage,
  type ForkSessionResponse,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type MachineInfo,
  type ParsedFileLink,
  type PromptAttachment,
  type RenameSessionResponse,
  type RewindSessionResponse,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionLiveState,
  type SessionLiveUpdateEvent,
  type SessionQueueUpdatedEvent,
  type SessionSummary,
  type SlashCommand,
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
import { computeStallState } from "../utils/stallDetection.js";
import {
  ABORT_SAFETY_TIMEOUT_MS,
  IDLE_ABORT_STATE,
  beginAbortState,
  isAbortingSession,
  reconcileAbortState,
  shouldSuppressLiveUpdateWhileAborting,
  type AbortState,
} from "../utils/abortControl.js";
import {
  appendOptimisticUserMessage,
  countUserMessages,
  formatOptimisticUserMarkdown,
  maxMessageSeq,
  reconcileOptimisticUserMessages,
  type OptimisticUserMessage,
} from "../utils/optimisticMessages.js";
import {
  applyDismissError,
  applyInteractionRequestedEvent,
  applyInteractionResolvedEvent,
  applyLiveStateRPC,
  applyLiveUpdateEvent,
  applyOptimisticAbort,
  applyOptimisticInteractionResolved,
  createInitialLiveProjectionState,
  isAbnormalOutcome,
  isLiveStateRPCFresh,
  isTerminalProjectionStatus,
  reconcileSummaryStatus,
  selectDisplayTail,
  type LiveProjectionState,
} from "../lib/conversationProjection.js";
import { useTranslation } from "../i18n/index.js";
import {
  EMPTY_PROMPT_QUEUE_STATE,
  applyQueueActionResponse,
  applyQueueFromLiveState,
  applyQueueUpdatedEvent,
  applySendPromptQueueResponse,
  beginLiveStateQueueSync,
  beginMutationQueueSync,
  commitLiveStateQueueSync,
  commitMutationQueueSync,
  createPromptQueueSyncCursor,
  executeSignedQueuedPromptAction,
  getComposerQueuePresentation,
  matchesQueueEventSession,
  recordQueueEventSync,
  resetPromptQueueSync,
  type PromptQueueState,
  type PromptQueueSyncCursor,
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

function initialConfigFromSummary(s: SessionSummary): SessionConfigState {
  return {
    permission_mode: s.permission_mode === "full-access" ? "full-access" : "default",
    allow_full_access: false, // fail-closed until get_session_live_state confirms local policy
    current_model: s.model,
    available_models: [],
    current_effort: s.effort,
    available_efforts: [],
    current_agent_mode: s.agent_mode,
    available_agent_modes: [],
    runtime_active: s.control_mode === "native",
  };
}

export function projectSummaryStatus(effectiveStatus: string): SessionSummary["status"] {
  if (
    effectiveStatus === "running" ||
    effectiveStatus === "waiting_input" ||
    effectiveStatus === "error" ||
    effectiveStatus === "idle"
  ) {
    return effectiveStatus;
  }
  if (effectiveStatus === "cancelling" || effectiveStatus === "background_running") {
    return "running";
  }
  return "idle";
}

export function computeAutoMarkReadSeq(params: {
  session: Pick<SessionSummary, "has_unread" | "status" | "last_content_seq" | "last_read_seq">;
  summaryStatus: SessionSummary["status"];
  messages: readonly ContentMessage[];
}): number | null {
  const { session, summaryStatus, messages } = params;
  if (
    !session.has_unread ||
    session.status === "running" ||
    session.status === "waiting_input" ||
    summaryStatus === "running" ||
    summaryStatus === "waiting_input"
  ) {
    return null;
  }
  let lastAssistant: ContentMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!messages[i].pending && messages[i].role === "assistant") {
      lastAssistant = messages[i];
      break;
    }
  }
  if (!lastAssistant) return null;
  const targetSeq = Math.min(lastAssistant.seq, session.last_content_seq);
  if (targetSeq <= 0 || targetSeq <= session.last_read_seq) {
    return null;
  }
  return targetSeq;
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
  const [messageState, setMessageState] = useState<{ key: string; list: ContentMessage[] }>({
    key: sessionKey,
    list: [],
  });
  const messages = messageState.key === sessionKey ? messageState.list : [];
  const messagesRef = useRef<ContentMessage[]>(messages);
  messagesRef.current = messages;
  const [optimisticUserMsgs, setOptimisticUserMsgs] = useState<OptimisticUserMessage[]>([]);
  const optimisticSeqRef = useRef(0);
  const visibleOptimisticUserMsgs = useMemo(
    () => reconcileOptimisticUserMessages(optimisticUserMsgs, sessionKey, messages),
    [optimisticUserMsgs, sessionKey, messages]
  );
  const [loadingMessages, setLoadingMessages] = useState(true);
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
  const [pendingRewind, setPendingRewind] = useState<{ beforeSeq: number; prompt: string } | null>(
    null
  );
  const [undoRestoreCheckpointId, setUndoRestoreCheckpointId] = useState<string | null>(null);
  const activeSessionKeyRef = useRef<string>(sessionKey);
  activeSessionKeyRef.current = sessionKey;

  // Live native interactive state (warm re-attach + real-time WSS events, revision-gated).
  const [liveConfig, setLiveConfig] = useState<SessionConfigState>(() =>
    initialConfigFromSummary(session)
  );
  const [projectionState, setProjectionState] = useState<{
    key: string;
    data: LiveProjectionState;
  }>(() => ({
    key: sessionKey,
    data: createInitialLiveProjectionState(session.status),
  }));
  const projection =
    projectionState.key === sessionKey
      ? projectionState.data
      : createInitialLiveProjectionState(session.status);
  const projectionRef = useRef<LiveProjectionState>(projection);
  projectionRef.current = projection;
  const liveWsEpochRef = useRef<number>(0);
  const sessionStatusRef = useRef<SessionSummary["status"]>(session.status);
  sessionStatusRef.current = session.status;

  const updateProjection = useCallback(
    (updater: (prev: LiveProjectionState) => LiveProjectionState) => {
      setProjectionState((curr) => {
        const base =
          curr.key === sessionKey
            ? curr.data
            : createInitialLiveProjectionState(sessionStatusRef.current);
        const next = updater(base);
        if (curr.key === sessionKey && next === base) {
          return curr;
        }
        return { key: sessionKey, data: next };
      });
    },
    [sessionKey]
  );

  const prevPropStatusRef = useRef<{ key: string; status: SessionSummary["status"] }>({
    key: sessionKey,
    status: session.status,
  });
  const effectiveStatus: string = projection.hasLiveStatus ? projection.status : session.status;
  const summaryStatus = projectSummaryStatus(effectiveStatus);
  const prevEffectiveStatusRef = useRef<{ key: string; status: string }>({
    key: sessionKey,
    status: effectiveStatus,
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
  const pendingInteractions = projection.pendingInteractions;
  const [promptQueue, setPromptQueue] = useState<PromptQueueState>(EMPTY_PROMPT_QUEUE_STATE);
  const [queueBusyIds, setQueueBusyIds] = useState<Set<string>>(() => new Set());
  const queueBusyIdsRef = useRef<Set<string>>(new Set());
  const queueSyncRef = useRef<PromptQueueSyncCursor>(createPromptQueueSyncCursor());
  const liveActivity = projection.activity;
  const liveError = projection.lastError;
  const [dismissedErrorKey, setDismissedErrorKey] = useState("");
  const [dismissBusy, setDismissBusy] = useState(false);
  const [lastSignalAtSec, setLastSignalAtSec] = useState<number>(() =>
    session.status === "running"
      ? session.last_activity_at || session.running_since || Math.floor(Date.now() / 1000)
      : 0
  );
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));
  const displayTail = useMemo(
    () => selectDisplayTail(messages, projection),
    [messages, projection]
  );
  const [availableCommands, setAvailableCommands] = useState<SlashCommand[]>([]);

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

  const lastMarkedRef = useRef<string>("");
  const markInFlightRef = useRef<string>("");
  const reqSeqRef = useRef(0);
  const liveReqSeqRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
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

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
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
      clearRetryTimer();
      clearAbortTimer();
    };
  }, [clearAbortTimer, clearRetryTimer]);

  const loadMessages = useCallback(
    async (isRetry = false) => {
      clearRetryTimer();
      const reqId = ++reqSeqRef.current;
      try {
        const resp = await client.rpc<{ messages: ContentMessage[] }>(
          session.machine_id,
          "read_messages",
          {
            agent: session.agent_type,
            session_id: session.session_id,
            before_seq: 0,
            limit: 80,
          }
        );
        if (unmountedRef.current || reqId !== reqSeqRef.current) return;
        if (resp.error) {
          setErr(`${resp.error.code}: ${resp.error.message}`);
          if (
            !isRetry &&
            resp.error.code !== "ERR_UNAUTHORIZED" &&
            resp.error.code !== "ERR_PATH_FORBIDDEN"
          ) {
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null;
              if (!unmountedRef.current && reqId === reqSeqRef.current) {
                void loadMessages(true);
              }
            }, 1500);
          }
          return;
        }
        const nextList = resp.payload?.messages ?? [];
        setErr("");
        if (activeSessionKeyRef.current === sessionKey) {
          messagesRef.current = nextList;
        }
        setMessageState({ key: sessionKey, list: nextList });
        setOptimisticUserMsgs((prev) =>
          reconcileOptimisticUserMessages(prev, sessionKey, nextList, reqId)
        );
      } catch (e) {
        if (unmountedRef.current || reqId !== reqSeqRef.current) return;
        setErr(e instanceof Error ? e.message : t("chat.view.errLoadMessages"));
        if (!isRetry) {
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (!unmountedRef.current && reqId === reqSeqRef.current) {
              void loadMessages(true);
            }
          }, 1500);
        }
      } finally {
        if (!unmountedRef.current && reqId === reqSeqRef.current) {
          setLoadingMessages(false);
        }
      }
    },
    [clearRetryTimer, client, session.agent_type, session.machine_id, session.session_id, sessionKey, t]
  );

  const loadLiveState = useCallback(async () => {
    const reqId = ++liveReqSeqRef.current;
    const rpcEpoch = liveWsEpochRef.current;
    const liveQueueSync = beginLiveStateQueueSync(queueSyncRef.current);
    queueSyncRef.current = liveQueueSync.cursor;
    try {
      const resp = await client.rpc<SessionLiveState>(
        session.machine_id,
        "get_session_live_state",
        {
          agent: session.agent_type,
          session_id: session.session_id,
        }
      );
      if (unmountedRef.current || reqId !== liveReqSeqRef.current) return;
      if (!resp.error && resp.payload) {
        const payload = resp.payload;
        const aborting = isAbortingSession(abortStateRef.current, sessionKey);
        const payloadStatus: string = payload.status;
        const isTerminalPayload = isTerminalProjectionStatus(payloadStatus);
        setLiveConfig(payload.config);
        const queueCommit = commitLiveStateQueueSync(queueSyncRef.current, liveQueueSync.token);
        queueSyncRef.current = queueCommit.cursor;
        if (queueCommit.applied) {
          setPromptQueue(applyQueueFromLiveState(payload));
        }
        if (!aborting || isTerminalPayload) {
          const isFresh = isLiveStateRPCFresh(
            projectionRef.current,
            payload,
            rpcEpoch,
            liveWsEpochRef.current
          );
          updateProjection((prev) =>
            applyLiveStateRPC(prev, payload, rpcEpoch, liveWsEpochRef.current)
          );
          if (isFresh && payload.activity?.updated_at && payload.activity.updated_at > 0) {
            setLastSignalAtSec((prev) => Math.max(prev, payload.activity!.updated_at));
          }
        }
        if (Array.isArray(payload.available_commands)) {
          setAvailableCommands(payload.available_commands);
        }
        if (payload.pending_rewind_before_seq && payload.pending_rewind_before_seq > 0) {
          const savedPrompt = payload.pending_rewind_prompt ?? "";
          setPendingRewind({
            beforeSeq: payload.pending_rewind_before_seq,
            prompt: savedPrompt,
          });
          if (savedPrompt) {
            setInput((prev) => (prev.trim() === "" ? savedPrompt : prev));
          }
        } else {
          setPendingRewind(null);
        }
      }
    } catch {
      // keep existing fallback config on transient fetch failure
    }
  }, [
    client,
    session.agent_type,
    session.machine_id,
    session.session_id,
    sessionKey,
    updateProjection,
  ]);

  // Reset per-session state when switching sessions.
  useEffect(() => {
    clearRetryTimer();
    clearAbortState();
    setMessageState({ key: sessionKey, list: [] });
    setOptimisticUserMsgs([]);
    setLoadingMessages(true);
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
    setPendingRewind(null);
    setUndoRestoreCheckpointId(null);
    setShowTmux(false);
    setLiveConfig(initialConfigFromSummary(session));
    liveWsEpochRef.current += 1;
    setProjectionState({
      key: sessionKey,
      data: createInitialLiveProjectionState(session.status),
    });
    prevPropStatusRef.current = { key: sessionKey, status: session.status };
    prevEffectiveStatusRef.current = { key: sessionKey, status: session.status };
    queueSyncRef.current = resetPromptQueueSync(queueSyncRef.current);
    setPromptQueue(EMPTY_PROMPT_QUEUE_STATE);
    queueBusyIdsRef.current = new Set();
    setQueueBusyIds(new Set());
    setDismissedErrorKey("");
    setDismissBusy(false);
    setLastSignalAtSec(
      session.status === "running"
        ? session.last_activity_at || session.running_since || Math.floor(Date.now() / 1000)
        : 0
    );
    setNowSec(Math.floor(Date.now() / 1000));
    setAvailableCommands([]);
    lastMarkedRef.current = "";
    markInFlightRef.current = "";
    return () => {
      clearRetryTimer();
    };
  }, [clearAbortState, clearRetryTimer, sessionKey]);

  // Warm re-attach on open, reconnect (syncGeneration), or control_mode transition.
  // Deliberately exclude pending_interaction_count so in-flight RPCs never race/overwrite newer WS events.
  useEffect(() => {
    void loadLiveState();
  }, [loadLiveState, syncGeneration, session.control_mode]);

  // Reconcile summary status when no monotonic live_revision stream governs this session.
  useEffect(() => {
    const prev = prevPropStatusRef.current;
    if (prev.key !== sessionKey || prev.status !== session.status) {
      prevPropStatusRef.current = { key: sessionKey, status: session.status };
      updateProjection((curr) => reconcileSummaryStatus(curr, session.status));
    }
  }, [sessionKey, session.status, updateProjection]);

  // Clear stale optimistic user bubbles when an active turn transitions to idle/error/background_running
  // (e.g., commands like /compact that complete without persisting a user message on disk).
  useEffect(() => {
    const prev = prevEffectiveStatusRef.current;
    const wasActive =
      prev.key === sessionKey &&
      (prev.status === "running" ||
        prev.status === "waiting_input" ||
        prev.status === "cancelling");
    const isTerminal =
      effectiveStatus === "idle" ||
      effectiveStatus === "error" ||
      effectiveStatus === "background_running";
    if (wasActive && isTerminal) {
      setOptimisticUserMsgs([]);
    }
    prevEffectiveStatusRef.current = { key: sessionKey, status: effectiveStatus };
  }, [effectiveStatus, sessionKey]);

  // Keep liveConfig synchronized with cross-device session.updated broadcasts and silence clock.
  useEffect(() => {
    setLiveConfig((prev) => ({
      ...prev,
      ...(session.permission_mode ? { permission_mode: session.permission_mode } : {}),
      ...(session.model ? { current_model: session.model } : {}),
      ...(session.effort ? { current_effort: session.effort } : {}),
      ...(session.agent_mode ? { current_agent_mode: session.agent_mode } : {}),
    }));
    if (
      effectiveStatus === "idle" ||
      effectiveStatus === "error" ||
      effectiveStatus === "background_running"
    ) {
      setLastSignalAtSec(0);
    } else if (effectiveStatus === "running") {
      setDismissedErrorKey("");
      const candidate = session.last_activity_at || session.running_since || 0;
      setLastSignalAtSec((prev) => {
        if (candidate > 0) return Math.max(prev, candidate);
        return prev > 0 ? prev : Math.floor(Date.now() / 1000);
      });
    }
  }, [
    session.permission_mode,
    session.model,
    session.effort,
    session.agent_mode,
    effectiveStatus,
    session.last_activity_at,
    session.running_since,
  ]);

  // Subscribe to real-time interaction & streaming events for this session.
  useEffect(() => {
    return client.subscribeEvent((frame) => {
      if (frame.type !== "event") return;
      if (frame.action === "session.interaction_requested") {
        const ev = frame.payload as InteractionRequestedEvent | undefined;
        const mid = ev?.machine_id || frame.machine_id;
        if (
          mid !== session.machine_id ||
          ev?.agent_type !== session.agent_type ||
          ev?.session_id !== session.session_id
        ) {
          return;
        }
        liveWsEpochRef.current += 1;
        if (isAbortingSession(abortStateRef.current, sessionKey)) {
          return;
        }
        updateProjection((prev) => applyInteractionRequestedEvent(prev, ev));
      } else if (frame.action === "session.interaction_resolved") {
        const ev = frame.payload as InteractionResolvedEvent | undefined;
        const mid = ev?.machine_id || frame.machine_id;
        if (
          mid !== session.machine_id ||
          ev?.agent_type !== session.agent_type ||
          ev?.session_id !== session.session_id
        ) {
          return;
        }
        liveWsEpochRef.current += 1;
        updateProjection((prev) => applyInteractionResolvedEvent(prev, ev));
      } else if (frame.action === "session.live_update") {
        const ev = frame.payload as SessionLiveUpdateEvent | undefined;
        const mid = ev?.machine_id || frame.machine_id;
        if (
          mid !== session.machine_id ||
          ev?.agent_type !== session.agent_type ||
          ev?.session_id !== session.session_id
        ) {
          return;
        }
        liveWsEpochRef.current += 1;
        const isTerminalOrCancelEv =
          ev.status === "idle" ||
          ev.status === "error" ||
          ev.status === "background_running" ||
          ev.status === "cancelling" ||
          Boolean(ev.reset_stream) ||
          Boolean(ev.outcome);
        if (
          !isTerminalOrCancelEv &&
          (shouldSuppressLiveUpdateWhileAborting(abortStateRef.current, sessionKey, ev) ||
            (isAbortingSession(abortStateRef.current, sessionKey) &&
              Array.isArray(ev.live_segments) &&
              ev.live_segments.length > 0))
        ) {
          if (Array.isArray(ev.available_commands)) {
            setAvailableCommands(ev.available_commands);
          }
          return;
        }
        updateProjection((prev) => applyLiveUpdateEvent(prev, ev));
        if (
          ev.activity?.phase === "error" ||
          (Boolean(ev.reset_stream) && isAbnormalOutcome(ev.outcome))
        ) {
          setDismissedErrorKey("");
        }
        if (
          ev.status === "running" ||
          ev.status === "waiting_input" ||
          (ev.activity && ev.activity.phase !== "idle" && ev.activity.phase !== "error") ||
          (Array.isArray(ev.live_segments) && ev.live_segments.length > 0) ||
          (typeof ev.streaming_markdown === "string" && ev.streaming_markdown.length > 0)
        ) {
          setLastSignalAtSec(Math.floor(Date.now() / 1000));
        }
        if (Array.isArray(ev.available_commands)) {
          setAvailableCommands(ev.available_commands);
        }
      } else if (frame.action === EventSessionQueueUpdated) {
        const ev = frame.payload as Partial<SessionQueueUpdatedEvent> | undefined;
        if (!matchesQueueEventSession(frame.machine_id, ev, session)) {
          return;
        }
        queueSyncRef.current = recordQueueEventSync(queueSyncRef.current);
        setPromptQueue(applyQueueUpdatedEvent(ev));
      }
    });
  }, [
    client,
    session.agent_type,
    session.machine_id,
    session.session_id,
    sessionKey,
    updateProjection,
  ]);

  useEffect(() => {
    void loadMessages();
  }, [
    loadMessages,
    session.last_content_seq,
    session.last_user_seq,
    session.content_hash,
    session.status,
    effectiveStatus,
    session.last_completed_at,
    session.preview,
    syncGeneration,
  ]);

  // Reset silence clock when new messages arrive for the active running session.
  const prevMsgSigRef = useRef<string>("");
  useEffect(() => {
    const lastSeq = messages.length > 0 ? messages[messages.length - 1].seq : 0;
    const sig = `${sessionKey}:${messages.length}:${lastSeq}:${session.content_hash ?? ""}`;
    if (prevMsgSigRef.current && prevMsgSigRef.current.startsWith(`${sessionKey}:`) && prevMsgSigRef.current !== sig) {
      if (effectiveStatus === "running") {
        setLastSignalAtSec(Math.floor(Date.now() / 1000));
      }
    }
    prevMsgSigRef.current = sig;
  }, [messages, session.content_hash, effectiveStatus, sessionKey]);

  // Lightweight 1s silence timer while running and not awaiting user input.
  useEffect(() => {
    if (effectiveStatus !== "running" || pendingInteractions.length > 0) {
      return;
    }
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [effectiveStatus, pendingInteractions.length]);

  useEffect(() => {
    if (messageState.key !== sessionKey) return;
    const targetSeq = computeAutoMarkReadSeq({
      session,
      summaryStatus,
      messages: messageState.list,
    });
    if (targetSeq === null) return;

    const markKey = `${sessionKey}:${targetSeq}:${session.content_hash ?? ""}`;
    if (lastMarkedRef.current === markKey || markInFlightRef.current === markKey) {
      return;
    }

    let cancelled = false;
    markInFlightRef.current = markKey;

    void (async () => {
      try {
        const markResp = await client.rpc(session.machine_id, "mark_read", {
          agent: session.agent_type,
          session_id: session.session_id,
          seq: targetSeq,
        });
        if (cancelled) return;
        if (!markResp.error) {
          lastMarkedRef.current = markKey;
          onSessionChangedRef.current();
        }
      } catch {
        // retry cleanly on next render
      } finally {
        if (markInFlightRef.current === markKey) {
          markInFlightRef.current = "";
        }
      }
    })();

    return () => {
      cancelled = true;
      if (markInFlightRef.current === markKey) {
        markInFlightRef.current = "";
      }
    };
  }, [
    client,
    messageState,
    session.agent_type,
    session.content_hash,
    session.has_unread,
    session.last_content_seq,
    session.last_read_seq,
    session.machine_id,
    session.session_id,
    session.status,
    sessionKey,
    summaryStatus,
  ]);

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
      if (patch.agent_mode) payload.agent_mode = patch.agent_mode;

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
    const mutationSync = beginMutationQueueSync(queueSyncRef.current);
    queueSyncRef.current = mutationSync.cursor;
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
          const queueCommit = commitMutationQueueSync(queueSyncRef.current, mutationSync.token);
          queueSyncRef.current = queueCommit.cursor;
          if (queueCommit.applied) {
            const queuedPayload = resp.payload;
            setPromptQueue((prev) => applySendPromptQueueResponse(prev, queuedPayload));
          }
          return;
        }

        if (isAbortingSession(abortStateRef.current, sentSessionKey)) {
          clearAbortState();
        }
        if (resp.payload && Array.isArray(resp.payload.queued_prompts)) {
          const queueCommit = commitMutationQueueSync(queueSyncRef.current, mutationSync.token);
          queueSyncRef.current = queueCommit.cursor;
          if (queueCommit.applied) {
            const immediatePayload = resp.payload;
            setPromptQueue((prev) => applySendPromptQueueResponse(prev, immediatePayload));
          }
        }
        setPendingRewind(null);
        setUndoRestoreCheckpointId(null);
        updateProjection((prev) => ({
          ...prev,
          lastError: null,
          lastOutcome: null,
          unpersistedPartialSegments: [],
        }));
        setDismissedErrorKey("");
        setLastSignalAtSec(Math.floor(Date.now() / 1000));
        markOwnSendScroll(false);
        if (resp.payload?.rebound_session_id && resp.payload.summary) {
          setOptimisticUserMsgs([]);
          onSessionRebound?.(sentSessionKey, resp.payload.summary);
        } else {
          if (optimisticMarkdown) {
            const optId = `opt-${++optimisticSeqRef.current}`;
            const nowUnix = Math.floor(Date.now() / 1000);
            const afterReqSeq = reqSeqRef.current;
            setOptimisticUserMsgs((prev) =>
              reconcileOptimisticUserMessages(
                appendOptimisticUserMessage(prev, {
                  id: optId,
                  sessionKey: sentSessionKey,
                  markdown: optimisticMarkdown,
                  timestamp: nowUnix,
                  baseUserCount,
                  baseLastSeq,
                  afterReqSeq,
                }),
                sentSessionKey,
                messagesRef.current
              )
            );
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
    const mutationSync = beginMutationQueueSync(queueSyncRef.current);
    queueSyncRef.current = mutationSync.cursor;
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
        const queueCommit = commitMutationQueueSync(queueSyncRef.current, mutationSync.token);
        queueSyncRef.current = queueCommit.cursor;
        if (queueCommit.applied) {
          setPromptQueue(applyQueueActionResponse(resp.payload));
        }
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
          setDismissedErrorKey("");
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
      setOptimisticUserMsgs([]);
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
        setOptimisticUserMsgs([]);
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

  const isActiveTurn =
    effectiveStatus === "running" ||
    effectiveStatus === "waiting_input" ||
    effectiveStatus === "cancelling" ||
    pendingInteractions.length > 0;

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

  const hasAbnormalOutcome = isAbnormalOutcome(projection.lastOutcome);
  const effectiveErrorMsg =
    effectiveStatus === "error"
      ? liveError?.message ||
        projection.lastOutcome?.error ||
        session.last_error ||
        t("chat.alert.unexpectedDefault")
      : liveError?.message || projection.lastOutcome?.error || "";
  const effectiveErrorAt =
    effectiveStatus === "error"
      ? liveError?.at || projection.lastOutcome?.occurred_at || session.last_error_at
      : liveError?.at || projection.lastOutcome?.occurred_at;
  const errorInstanceKey = `${sessionKey}:${effectiveErrorAt ?? 0}:${projection.lastOutcome?.state ?? ""}:${projection.lastOutcome?.stop_reason ?? ""}:${effectiveErrorMsg}`;
  const showTerminalError =
    !isActiveTurn &&
    (effectiveStatus === "error" || Boolean(liveError?.message) || hasAbnormalOutcome) &&
    dismissedErrorKey !== errorInstanceKey;

  const stallState = useMemo(
    () =>
      computeStallState({
        status: summaryStatus,
        hasPendingInteractions: pendingInteractions.length > 0,
        lastSignalAtSec,
        nowSec,
      }),
    [summaryStatus, pendingInteractions.length, lastSignalAtSec, nowSec]
  );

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

  const handleDismissError = useCallback(async () => {
    if (dismissBusy) return;
    const capturedKey = sessionKey;
    const prevDismissed = dismissedErrorKey;
    const prevProjection = projectionRef.current;

    liveReqSeqRef.current += 1;
    setDismissBusy(true);
    setErr("");
    setDismissedErrorKey(errorInstanceKey);
    updateProjection(applyDismissError);

    const restoreOnFailure = (msg: string) => {
      if (unmountedRef.current || activeSessionKeyRef.current !== capturedKey) return;
      setDismissedErrorKey(prevDismissed);
      updateProjection(() => prevProjection);
      setErr(msg);
    };

    try {
      if (onDismissError) {
        const errMsg = await onDismissError(session);
        if (typeof errMsg === "string" && errMsg) {
          restoreOnFailure(errMsg);
          return;
        }
      } else {
        const resp =
          typeof client.dismissError === "function"
            ? await client.dismissError(session.machine_id, session.agent_type, session.session_id)
            : await client.rpc<{ ok: boolean }>(session.machine_id, ActionDismissError, {
                agent: session.agent_type,
                session_id: session.session_id,
              });
        if (resp.error) {
          restoreOnFailure(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        onSessionChangedRef.current();
      }
    } catch (e) {
      restoreOnFailure(e instanceof Error ? e.message : t("chat.view.errDismissError"));
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === capturedKey) {
        setDismissBusy(false);
      }
    }
  }, [
    client,
    dismissBusy,
    dismissedErrorKey,
    errorInstanceKey,
    onDismissError,
    session,
    sessionKey,
    t,
    updateProjection,
  ]);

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
