import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isAbsoluteFilePath,
  type HydraClient,
  type ContentMessage,
  type MachineInfo,
  type ParsedFileLink,
  type PromptAttachment,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import { FileViewerModal } from "../components/FileViewerModal.js";
import {
  FileLinkCandidatesModal,
  type FileLinkCandidatesModalState,
} from "../components/FileLinkCandidatesModal.js";
import { GitDiffModal } from "../components/GitDiffModal.js";
import { RewindSessionModal } from "../components/RewindSessionModal.js";
import { SessionChatHeader } from "../components/chat/SessionChatHeader.js";
import { LocalTmuxDrawer } from "../components/chat/LocalTmuxDrawer.js";
import { SessionMessageList } from "../components/chat/SessionMessageList.js";
import {
  SessionComposerContainer,
  type SessionComposerBridge,
} from "../components/chat/SessionComposerContainer.js";
import { useSessionScrollNavigation } from "../components/chat/useSessionScrollNavigation.js";
import { type ExternalFileAttachmentRequest } from "../components/chat/useSessionComposerDraft.js";
import { useSessionLiveSync } from "../components/chat/useSessionLiveSync.js";
import { useSessionActions } from "../components/chat/useSessionActions.js";
import type { ConfigUpdatePatch } from "../components/ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../components/InteractionCard.js";
import {
  executeControlSlashCommandAction,
  mergeControlAndCLISlashCommands,
  type ControlCommandExecutionContext,
  type ParsedControlSlashCommand,
} from "../utils/controlSlashCommands.js";
import type { ComposerFileDraft, ComposerImageDraft } from "../utils/imageAttachment.js";
import { sessionCompositeKey } from "./sorting.js";
import { IDLE_ABORT_STATE, type AbortState } from "../utils/abortControl.js";
import { useTranslation } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../components/mobile/MobileBackStackContext.js";
import {
  extractContextHintPaths,
  resolveProjectFileLink,
  type FileLinkCandidate,
} from "../utils/resolveProjectFileLink.js";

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
  /** When true, delegates raw file links directly to `onOpenFileLinkTab` (e.g. Workroom multi-workspace resolver). */
  delegateFileLinkResolution?: boolean;
  onOpenFilesPanel?: () => void;
  onOpenDiffTab?: () => void;
  onOpenNewSession?: (opts?: { machineId?: string; projectPath?: string; agent?: string }) => void;
  onSessionRenamed?: (sessionKey: string, nextTitle: string, summary?: SessionSummary) => void;
  pendingExternalFile?: ExternalFileAttachmentRequest | null;
  onConsumeExternalFile?: (consumedId?: number) => void;
  onCustomSendPrompt?: (
    text: string,
    attachments?: PromptAttachment[]
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  customSendSupportsAttachments?: boolean;
  composerDisabled?: boolean;
  composerPlaceholder?: string;
}

function SessionChatViewInner({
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
  delegateFileLinkResolution = false,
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
  const isTabVisible = useTabVisibility();
  const sessionKey = sessionCompositeKey(session);
  const abortStateRef = useRef<AbortState>(IDLE_ABORT_STATE);
  const [err, setErr] = useState("");
  const [fileModal, setFileModal] = useState<ParsedFileLink | { path?: string } | null>(null);
  const [fileLinkCandidates, setFileLinkCandidates] =
    useState<FileLinkCandidatesModalState | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const activeSessionKeyRef = useRef<string>(sessionKey);
  activeSessionKeyRef.current = sessionKey;
  const isTabVisibleRef = useRef<boolean>(isTabVisible);
  isTabVisibleRef.current = isTabVisible;
  const fileLinkResolveSeqRef = useRef(0);
  const unmountedRef = useRef(false);

  useEffect(() => {
    fileLinkResolveSeqRef.current += 1;
    setFileLinkCandidates(null);
  }, [sessionKey]);

  useEffect(() => {
    if (!isTabVisible) {
      fileLinkResolveSeqRef.current += 1;
      setFileLinkCandidates(null);
    }
  }, [isTabVisible]);

  // Imperative refs bridged to `SessionComposerContainer` so typing never re-renders SessionChatView.
  const composerBridgeRef = useRef<SessionComposerBridge | null>(null);
  const composerInputRef = useRef<string>("");
  const composerAttachedImagesRef = useRef<ComposerImageDraft[]>([]);
  const composerAttachedFilesRef = useRef<ComposerFileDraft[]>([]);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const handleRestorePendingRewindPrompt = useCallback((prompt: string) => {
    composerBridgeRef.current?.restorePromptIfEmpty(prompt);
  }, []);

  const setComposerInputProxy = useCallback<React.Dispatch<React.SetStateAction<string>>>(
    (next) => {
      composerBridgeRef.current?.setInput(next);
    },
    []
  );

  const tryExecuteControlSlashCommandProxy = useCallback(
    async (textToSend: string, hasAttachments: boolean): Promise<boolean> => {
      const bridge = composerBridgeRef.current;
      if (!bridge) return false;
      return bridge.tryExecuteControlSlashCommand(textToSend, hasAttachments);
    },
    []
  );

  const clearSentDraftProxy = useCallback(
    (
      textToSend: string,
      sentImageIds: ReadonlySet<string>,
      sentFileIds: ReadonlySet<string>
    ) => {
      composerBridgeRef.current?.clearSentDraft(textToSend, sentImageIds, sentFileIds);
    },
    []
  );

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
    lastSignalAtSec,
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
    virtualizerBridgeRef,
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
    notifyVirtualSizeChange,
    isStickyFollowingBottom,
  } = useSessionScrollNavigation({
    sessionKey,
    locale,
    messageState,
    messages,
    visibleOptimisticUserMsgs,
    displayTail,
  });

  const onOpenFileLinkTabRef = useRef(onOpenFileLinkTab);
  onOpenFileLinkTabRef.current = onOpenFileLinkTab;

  const openSessionResolvedFile = useCallback((resolvedLink: ParsedFileLink) => {
    if (onOpenFileLinkTabRef.current) {
      onOpenFileLinkTabRef.current(resolvedLink);
    } else {
      setFileModal(resolvedLink);
    }
  }, []);

  const handleSelectFileLinkCandidate = useCallback(
    (candidate: FileLinkCandidate, link: ParsedFileLink) => {
      setFileLinkCandidates(null);
      setErr("");
      openSessionResolvedFile({ ...link, path: candidate.filePath });
    },
    [openSessionResolvedFile]
  );

  const handleOpenFileLink = useCallback(
    (link: ParsedFileLink) => {
      if (
        (delegateFileLinkResolution && onOpenFileLinkTabRef.current) ||
        !session.project_path ||
        isAbsoluteFilePath(link.path)
      ) {
        fileLinkResolveSeqRef.current += 1;
        setFileLinkCandidates(null);
        openSessionResolvedFile(link);
        return;
      }
      const reqId = ++fileLinkResolveSeqRef.current;
      const reqSessionKey = activeSessionKeyRef.current;
      const contextHintPaths = extractContextHintPaths(
        messagesRef.current.map((m) => m.markdown),
        session.project_path
      );
      void resolveProjectFileLink({
        client,
        machineId: session.machine_id,
        link,
        roots: [
          {
            projectPath: session.project_path,
            projectName: session.project_name || session.project_id,
            isPrimary: true,
          },
        ],
        directFallback: {
          projectPath: session.project_path,
          projectName: session.project_name || session.project_id,
          filePath: link.path,
          isPrimary: true,
        },
        contextHintPaths,
      }).then((outcome) => {
        if (
          unmountedRef.current ||
          !isTabVisibleRef.current ||
          reqId !== fileLinkResolveSeqRef.current ||
          reqSessionKey !== activeSessionKeyRef.current
        ) {
          return;
        }
        if (outcome.kind === "open") {
          setFileLinkCandidates(null);
          setErr("");
          openSessionResolvedFile(outcome.link);
          return;
        }
        if (outcome.kind === "ambiguous") {
          setErr("");
          setFileLinkCandidates({
            requestedPath: outcome.requestedPath,
            link: outcome.link,
            candidates: outcome.candidates,
          });
          return;
        }
        setFileLinkCandidates(null);
        setErr(t("files.linkNotFound", { path: outcome.requestedPath }));
      });
    },
    [
      client,
      delegateFileLinkResolution,
      messagesRef,
      openSessionResolvedFile,
      session.machine_id,
      session.project_id,
      session.project_name,
      session.project_path,
      t,
    ]
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    setShowTmux(false);
  }, [sessionKey]);

  useEffect(() => {
    if (!isTabVisible) {
      setFileModal(null);
      setShowDiff(false);
      setShowTmux(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (!hasLocalTmux && showTmux) {
      setShowTmux(false);
    }
  }, [hasLocalTmux, showTmux]);

  const handleCloseTmux = useCallback(() => {
    setShowTmux(false);
  }, []);

  const {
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
  } = useSessionActions({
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
    inputRef: composerInputRef,
    setInput: setComposerInputProxy,
    attachedImagesRef: composerAttachedImagesRef,
    attachedFilesRef: composerAttachedFilesRef,
    textareaRef: composerTextareaRef,
    composerDisabled,
    onCustomSendPrompt,
    customSendSupportsAttachments,
    tryExecuteControlSlashCommand: tryExecuteControlSlashCommandProxy,
    clearSentDraft: clearSentDraftProxy,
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
    onCloseTmux: handleCloseTmux,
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

  const attachmentsDisabled =
    Boolean(composerDisabled) || (Boolean(onCustomSendPrompt) && !customSendAllowsAttachments);

  // Keep latest action refs so memoized children receive referentially stable callbacks
  // without stale closures across session/config updates.
  const actionsRef = useRef({
    toggleWatch,
    updateSessionConfig,
    takeoverNative,
    respondToInteraction,
    handleRenameSession,
    sendPrompt,
    insertQueuedPrompt,
    cancelQueuedPrompt,
    cancelPendingRewind,
    undoWorkspaceRestore,
    forkFrom,
    abortRun,
    handleDismissError,
    onOpenFilesPanel,
    onOpenDiffTab,
  });
  actionsRef.current = {
    toggleWatch,
    updateSessionConfig,
    takeoverNative,
    respondToInteraction,
    handleRenameSession,
    sendPrompt,
    insertQueuedPrompt,
    cancelQueuedPrompt,
    cancelPendingRewind,
    undoWorkspaceRestore,
    forkFrom,
    abortRun,
    handleDismissError,
    onOpenFilesPanel,
    onOpenDiffTab,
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

  // Stable memoized callbacks for `SessionChatHeader`, `SessionMessageList`, and `SessionComposerContainer`.
  const handleStartEditTitle = useCallback(() => {
    setErr("");
    setEditingTitle(true);
  }, [setEditingTitle]);
  const handleCancelEditTitle = useCallback(() => setEditingTitle(false), [setEditingTitle]);
  const handleCommitTitle = useCallback((nextTitle: string) => {
    void actionsRef.current.handleRenameSession(nextTitle);
  }, []);
  const handleToggleWatch = useCallback(() => {
    void actionsRef.current.toggleWatch();
  }, []);
  const handleOpenFilesDesktop = useCallback(() => {
    if (actionsRef.current.onOpenFilesPanel) {
      actionsRef.current.onOpenFilesPanel();
    } else {
      setFileModal({});
    }
  }, []);

  const handleCloseFileModal = useCallback(() => setFileModal(null), []);
  const handleCloseDiffModal = useCallback(() => setShowDiff(false), []);
  const handleCloseTmuxDrawer = useCallback(() => setShowTmux(false), []);
  const handleCloseRewindModal = useCallback(() => {
    setRewindErr("");
    setRewindTarget(null);
  }, [setRewindErr, setRewindTarget]);

  useMobileBackLayer({
    id: `session:${sessionKey}:file-modal`,
    active: !embeddedInTab && isTabVisible && Boolean(fileModal),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseFileModal,
  });

  useMobileBackLayer({
    id: `session:${sessionKey}:diff-modal`,
    active: !embeddedInTab && isTabVisible && showDiff,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseDiffModal,
  });

  useMobileBackLayer({
    id: `session:${sessionKey}:tmux-drawer`,
    active: !embeddedInTab && isTabVisible && showTmux,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseTmuxDrawer,
  });

  useMobileBackLayer({
    id: `session:${sessionKey}:rewind-modal`,
    active: !embeddedInTab && isTabVisible && Boolean(rewindTarget),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseRewindModal,
  });
  const handleOpenFilesMobile = useCallback(() => setFileModal({}), []);
  const handleOpenDiffDesktop = useCallback(() => {
    if (actionsRef.current.onOpenDiffTab) {
      actionsRef.current.onOpenDiffTab();
    } else {
      setShowDiff(true);
    }
  }, []);
  const handleOpenDiffMobile = useCallback(() => setShowDiff(true), []);
  const handleForkSession = useCallback(() => {
    void actionsRef.current.forkFrom();
  }, []);
  const handleToggleTmux = useCallback(() => setShowTmux((v) => !v), []);
  const handleAbort = useCallback(() => {
    void actionsRef.current.abortRun();
  }, []);

  const handleSelectRewindTarget = useCallback(
    (m: ContentMessage) => {
      setRewindErr("");
      setRewindTarget(m);
    },
    [setRewindErr, setRewindTarget]
  );
  const handleForkFromSeq = useCallback((seq: number) => {
    void actionsRef.current.forkFrom(seq);
  }, []);
  const handleJumpBottom = useCallback(() => {
    scrollToBottom("smooth", true);
  }, [scrollToBottom]);

  const handleClearErr = useCallback(() => setErr(""), []);
  const handleDismissCtrlNotice = useCallback(() => setCtrlNotice(""), [setCtrlNotice]);
  const handleCancelPendingRewind = useCallback(() => {
    void actionsRef.current.cancelPendingRewind();
  }, []);
  const handleUndoWorkspaceRestore = useCallback(() => {
    void actionsRef.current.undoWorkspaceRestore();
  }, []);
  const handleDismissUndoRestore = useCallback(
    () => setUndoRestoreCheckpointId(null),
    [setUndoRestoreCheckpointId]
  );
  const handleDismissErrorStable = useCallback(() => {
    void actionsRef.current.handleDismissError();
  }, []);
  const handleRespondInteractionStable = useCallback((ans: InteractionAnswerPayload) => {
    void actionsRef.current.respondToInteraction(ans);
  }, []);
  const handleInsertQueuedPromptStable = useCallback((queueId: string) => {
    void actionsRef.current.insertQueuedPrompt(queueId);
  }, []);
  const handleCancelQueuedPromptStable = useCallback((queueId: string) => {
    void actionsRef.current.cancelQueuedPrompt(queueId);
  }, []);
  const handleUpdateConfigStable = useCallback((patch: ConfigUpdatePatch) => {
    void actionsRef.current.updateSessionConfig(patch);
  }, []);
  const handleTakeoverNativeStable = useCallback(() => {
    void actionsRef.current.takeoverNative();
  }, []);
  const handleSendPromptStable = useCallback((text: string) => {
    void actionsRef.current.sendPrompt(text);
  }, []);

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
        onStartEditTitle={onCustomSendPrompt ? undefined : handleStartEditTitle}
        onCancelEditTitle={handleCancelEditTitle}
        onCommitTitle={onCustomSendPrompt ? undefined : handleCommitTitle}
        onBack={onBack}
        onSelectSession={onSelectSession}
        onTogglePin={onTogglePin}
        onToggleWatch={handleToggleWatch}
        onOpenFilesDesktop={handleOpenFilesDesktop}
        onOpenFilesMobile={handleOpenFilesMobile}
        onOpenDiffDesktop={handleOpenDiffDesktop}
        onOpenDiffMobile={handleOpenDiffMobile}
        onForkSession={handleForkSession}
        onToggleTmux={handleToggleTmux}
        onAbort={handleAbort}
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
        virtualizerBridgeRef={virtualizerBridgeRef}
        onVirtualSizeChange={notifyVirtualSizeChange}
        isStickyFollowingBottom={isStickyFollowingBottom}
        turnJumpItems={turnJumpItems}
        activeTurnSeq={activeTurnSeq}
        highlightedTurnSeq={highlightedTurnSeq}
        showJumpLatest={showJumpLatest}
        onScroll={handleScroll}
        onUserScrollInterrupt={handleUserScrollInterrupt}
        onOpenFileLink={handleOpenFileLink}
        onSelectRewindTarget={handleSelectRewindTarget}
        onForkFrom={handleForkFromSeq}
        onJumpToTurn={jumpToTurn}
        onJumpTop={jumpToTop}
        onJumpBottom={handleJumpBottom}
      />

      <SessionComposerContainer
        client={client}
        sessionKey={sessionKey}
        machineId={session.machine_id}
        projectPath={session.project_path}
        controlMode={session.control_mode}
        agentType={session.agent_type}
        paneId={session.pane_id}
        isNativeControl={isNativeControl}
        isActiveTurn={isActiveTurn}
        effectiveStatus={effectiveStatus}
        summaryStatus={summaryStatus}
        lastSignalAtSec={lastSignalAtSec}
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
        slashCommands={mergedSlashCommands}
        supportsImages={supportsImages}
        supportsFileContext={supportsFileContext}
        supportsSlashCommands={supportsSlashCommands}
        allowDollarSkill={allowDollarSkill}
        machineOffline={machineOffline}
        attachmentsDisabled={attachmentsDisabled}
        composerDisabled={composerDisabled}
        composerPlaceholder={composerPlaceholder}
        hasCustomSendPrompt={Boolean(onCustomSendPrompt)}
        customSendAllowsAttachments={customSendAllowsAttachments}
        pendingExternalFile={pendingExternalFile}
        onConsumeExternalFile={onConsumeExternalFile}
        onExecuteControlSlashCommand={onCustomSendPrompt ? undefined : executeControlSlashCommand}
        bridgeRef={composerBridgeRef}
        inputRef={composerInputRef}
        attachedImagesRef={composerAttachedImagesRef}
        attachedFilesRef={composerAttachedFilesRef}
        textareaRef={composerTextareaRef}
        onError={setErr}
        onClearError={handleClearErr}
        onDismissCtrlNotice={handleDismissCtrlNotice}
        onCancelPendingRewind={handleCancelPendingRewind}
        onUndoWorkspaceRestore={handleUndoWorkspaceRestore}
        onDismissUndoRestore={handleDismissUndoRestore}
        onDismissError={handleDismissErrorStable}
        onAbort={handleAbort}
        onRespondInteraction={handleRespondInteractionStable}
        onInsertQueuedPrompt={handleInsertQueuedPromptStable}
        onCancelQueuedPrompt={handleCancelQueuedPromptStable}
        onUpdateConfig={handleUpdateConfigStable}
        onTakeoverNative={handleTakeoverNativeStable}
        onSendPrompt={handleSendPromptStable}
      />

      {fileModal && (
        <FileViewerModal
          client={client}
          vault={vault}
          machine={machine}
          machineId={session.machine_id}
          projectPath={session.project_path}
          initialPath={fileModal.path}
          highlightStart={"startLine" in fileModal ? fileModal.startLine : undefined}
          highlightEnd={"endLine" in fileModal ? fileModal.endLine : undefined}
          onRequestUnlock={onRequestUnlock}
          onClose={() => setFileModal(null)}
        />
      )}
      {fileLinkCandidates && (
        <FileLinkCandidatesModal
          state={fileLinkCandidates}
          onSelect={handleSelectFileLinkCandidate}
          onClose={() => setFileLinkCandidates(null)}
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

export const SessionChatView = React.memo(SessionChatViewInner);
