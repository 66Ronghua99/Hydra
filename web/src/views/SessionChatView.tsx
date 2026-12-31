import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type HydraClient,
  type ContentMessage,
  type MachineInfo,
  type ParsedFileLink,
  type PromptAttachment,
  type SessionSummary,
  type WriteSigner,
} from "@hydra/protocol";
import { SessionChatHeader } from "../components/chat/SessionChatHeader.js";
import { LocalTmuxDrawer } from "../components/chat/LocalTmuxDrawer.js";
import { SessionMessageList } from "../components/chat/SessionMessageList.js";
import {
  SessionComposerContainer,
  type SessionComposerBridge,
} from "../components/chat/SessionComposerContainer.js";
import { SessionChatModals } from "../components/chat/SessionChatModals.js";
import { useSessionScrollNavigation } from "../components/chat/useSessionScrollNavigation.js";
import { type ExternalFileAttachmentRequest } from "../components/chat/useSessionComposerDraft.js";
import { useSessionLiveSync } from "../components/chat/useSessionLiveSync.js";
import { useSessionActions } from "../components/chat/useSessionActions.js";
import {
  buildSessionControlCommandContext,
  useSessionFileLinks,
  useSessionViewCallbacks,
} from "../components/chat/useSessionFileLinks.js";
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
} from "../components/chat/SessionMessageList.js";

export {
  projectSummaryStatus,
  computeAutoMarkReadSeq,
} from "../components/chat/useSessionLiveSync.js";

interface Props {
  client: HydraClient;
  vault: WriteSigner;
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
  machine,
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
  const [showDiff, setShowDiff] = useState(false);
  const [localPendingFile, setLocalPendingFile] =
    useState<ExternalFileAttachmentRequest | null>(null);
  const localFileAttachSeqRef = useRef(0);
  const activeSessionKeyRef = useRef<string>(sessionKey);
  activeSessionKeyRef.current = sessionKey;
  const isTabVisibleRef = useRef<boolean>(isTabVisible);
  isTabVisibleRef.current = isTabVisible;
  const unmountedRef = useRef(false);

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
    machineOnline: machine === undefined ? true : Boolean(machine?.online),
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

  const scroll = useSessionScrollNavigation({
    sessionKey,
    locale,
    messageState,
    messages,
    visibleOptimisticUserMsgs,
    displayTail,
  });

  const {
    fileModal,
    setFileModal,
    fileLinkCandidates,
    setFileLinkCandidates,
    handleSelectFileLinkCandidate,
    handleOpenFileLink,
  } = useSessionFileLinks({
    client,
    session,
    sessionKey,
    isTabVisible,
    isTabVisibleRef,
    activeSessionKeyRef,
    unmountedRef,
    messagesRef,
    delegateFileLinkResolution,
    onOpenFileLinkTab,
    setErr,
    t,
  });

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

  const act = useSessionActions({
    client,
    vault,
    session,
    sessionKey,
    machine: machine ?? null,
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
    markOwnSendScroll: scroll.markOwnSendScroll,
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
    act.titleOverride && act.titleOverride.key === sessionKey
      ? act.titleOverride.title
      : session.title;
  const effectiveSession = useMemo(
    () =>
      summaryStatus === session.status && effectiveTitle === session.title
        ? session
        : { ...session, status: summaryStatus, title: effectiveTitle },
    [effectiveTitle, session, summaryStatus]
  );

  const attachmentsDisabled =
    Boolean(composerDisabled) ||
    (Boolean(onCustomSendPrompt) && !act.customSendAllowsAttachments);

  controlCommandCtxRef.current = buildSessionControlCommandContext({
    session,
    effectiveSession,
    liveConfig,
    messages: messagesRef.current,
    machineReadOnly: act.machineReadOnly,
    machineOffline: act.machineOffline,
    isNativeControl,
    isActiveTurn,
    forkBusy: act.forkBusySeq !== null,
    vaultUnlocked: vault.isUnlocked(),
    onOpenNewSession,
    onOpenDiffTab,
    setShowDiff,
    t,
    setErr,
    showNotice: act.showCtrlNotice,
    requestUnlock: onRequestUnlock,
    setEditingTitle: act.setEditingTitle,
    handleRenameSession: act.handleRenameSession,
    forkFrom: act.forkFrom,
    setRewindErr: act.setRewindErr,
    setRewindTarget: act.setRewindTarget,
    onTogglePin,
    toggleWatch: act.toggleWatch,
    updateSessionConfig: act.updateSessionConfig,
  });

  const cb = useSessionViewCallbacks({
    actions: {
      toggleWatch: act.toggleWatch,
      updateSessionConfig: act.updateSessionConfig,
      takeoverNative: act.takeoverNative,
      respondToInteraction: act.respondToInteraction,
      handleRenameSession: act.handleRenameSession,
      sendPrompt: act.sendPrompt,
      insertQueuedPrompt: act.insertQueuedPrompt,
      cancelQueuedPrompt: act.cancelQueuedPrompt,
      cancelPendingRewind: act.cancelPendingRewind,
      undoWorkspaceRestore: act.undoWorkspaceRestore,
      forkFrom: act.forkFrom,
      abortRun: act.abortRun,
      handleDismissError,
      onOpenFilesPanel,
      onOpenDiffTab,
    },
    setErr,
    setEditingTitle: act.setEditingTitle,
    setFileModal,
    setShowDiff,
    setShowTmux,
    setRewindErr: act.setRewindErr,
    setRewindTarget: act.setRewindTarget,
    setCtrlNotice: act.setCtrlNotice,
    setUndoRestoreCheckpointId: act.setUndoRestoreCheckpointId,
    scrollToBottom: scroll.scrollToBottom,
  });

  useMobileBackLayer({
    id: `session:${sessionKey}:diff-modal`,
    active: !embeddedInTab && isTabVisible && showDiff,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: cb.handleCloseDiffModal,
  });

  useMobileBackLayer({
    id: `session:${sessionKey}:tmux-drawer`,
    active: !embeddedInTab && isTabVisible && showTmux,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: cb.handleCloseTmuxDrawer,
  });

  useMobileBackLayer({
    id: `session:${sessionKey}:rewind-modal`,
    active: !embeddedInTab && isTabVisible && Boolean(act.rewindTarget),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: cb.handleCloseRewindModal,
  });

  const handleAttachFromFileModal = useCallback(
    (filePath: string, startLine?: number, endLine?: number) => {
      setLocalPendingFile({
        id: -(++localFileAttachSeqRef.current),
        path: filePath,
        startLine,
        endLine,
      });
      setFileModal(null);
    },
    [setFileModal]
  );

  const handleConsumeEffectiveExternalFile = useCallback(
    (consumedId?: number) => {
      if (consumedId !== undefined && consumedId < 0) {
        setLocalPendingFile((prev) => (prev && prev.id === consumedId ? null : prev));
        return;
      }
      onConsumeExternalFile?.(consumedId);
    },
    [onConsumeExternalFile]
  );

  useEffect(() => {
    setLocalPendingFile(null);
  }, [sessionKey]);

  // Memoize minimal projection slice for SessionMessageList so high-frequency live_update
  // frames during `thinking` (which only bump liveRevision/activity) never bypass React.memo.
  const messageListProjection = useMemo(
    () => ({ status: projection.status }),
    [projection.status]
  );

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
        watchBusy={act.watchBusy}
        forkBusySeq={act.forkBusySeq}
        abortBusy={act.abortBusy}
        canRename={!onCustomSendPrompt && !act.machineReadOnly && !act.machineOffline}
        renameDisabledReason={
          act.machineOffline
            ? t("chat.view.machineOffline")
            : act.machineReadOnly
              ? t("chat.header.renameReadOnlyTooltip")
              : undefined
        }
        renameBusy={act.renameBusy}
        editingTitle={act.editingTitle}
        onStartEditTitle={onCustomSendPrompt ? undefined : cb.handleStartEditTitle}
        onCancelEditTitle={cb.handleCancelEditTitle}
        onCommitTitle={onCustomSendPrompt ? undefined : cb.handleCommitTitle}
        onBack={onBack}
        onSelectSession={onSelectSession}
        onTogglePin={onTogglePin}
        onToggleWatch={cb.handleToggleWatch}
        onOpenFilesDesktop={cb.handleOpenFilesDesktop}
        onOpenFilesMobile={cb.handleOpenFilesMobile}
        onOpenDiffDesktop={cb.handleOpenDiffDesktop}
        onOpenDiffMobile={cb.handleOpenDiffMobile}
        onForkSession={cb.handleForkSession}
        onToggleTmux={cb.handleToggleTmux}
        onAbort={cb.handleAbort}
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
        projection={messageListProjection}
        loadingMessages={loadingMessages}
        isActiveTurn={isActiveTurn}
        isNativeControl={isNativeControl}
        rewindBusy={act.rewindBusy}
        forkBusySeq={act.forkBusySeq}
        scrollContainerRef={scroll.scrollContainerRef}
        userMsgRefs={scroll.userMsgRefs}
        virtualizerBridgeRef={scroll.virtualizerBridgeRef}
        onVirtualSizeChange={scroll.notifyVirtualSizeChange}
        isStickyFollowingBottom={scroll.isStickyFollowingBottom}
        turnJumpItems={scroll.turnJumpItems}
        activeTurnSeq={scroll.activeTurnSeq}
        highlightedTurnSeq={scroll.highlightedTurnSeq}
        showJumpLatest={scroll.showJumpLatest}
        onScroll={scroll.handleScroll}
        onUserScrollInterrupt={scroll.handleUserScrollInterrupt}
        onOpenFileLink={handleOpenFileLink}
        onSelectRewindTarget={cb.handleSelectRewindTarget}
        onForkFrom={cb.handleForkFromSeq}
        onJumpToTurn={scroll.jumpToTurn}
        onJumpTop={scroll.jumpToTop}
        onJumpBottom={cb.handleJumpBottom}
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
        abortBusy={act.abortBusy}
        pendingInteractions={pendingInteractions}
        submittingInteractionId={act.submittingInteractionId}
        promptQueue={promptQueue}
        queueBusyIds={act.queueBusyIds}
        queueActionsDisabled={act.queueActionsDisabled}
        queueDisabledReason={act.queueDisabledReason}
        configBusy={act.configBusy}
        takeoverBusy={act.takeoverBusy}
        sending={act.sending}
        rewindBusy={act.rewindBusy}
        err={err}
        ctrlNotice={act.ctrlNotice}
        pendingRewind={pendingRewind}
        undoRestoreCheckpointId={act.undoRestoreCheckpointId}
        slashCommands={mergedSlashCommands}
        supportsImages={supportsImages}
        supportsFileContext={supportsFileContext}
        supportsSlashCommands={supportsSlashCommands}
        allowDollarSkill={allowDollarSkill}
        machineOffline={act.machineOffline}
        attachmentsDisabled={attachmentsDisabled}
        composerDisabled={composerDisabled}
        composerPlaceholder={composerPlaceholder}
        hasCustomSendPrompt={Boolean(onCustomSendPrompt)}
        customSendAllowsAttachments={act.customSendAllowsAttachments}
        pendingExternalFile={localPendingFile ?? pendingExternalFile}
        onConsumeExternalFile={handleConsumeEffectiveExternalFile}
        onExecuteControlSlashCommand={onCustomSendPrompt ? undefined : executeControlSlashCommand}
        bridgeRef={composerBridgeRef}
        inputRef={composerInputRef}
        attachedImagesRef={composerAttachedImagesRef}
        attachedFilesRef={composerAttachedFilesRef}
        textareaRef={composerTextareaRef}
        onError={setErr}
        onClearError={cb.handleClearErr}
        onDismissCtrlNotice={cb.handleDismissCtrlNotice}
        onCancelPendingRewind={cb.handleCancelPendingRewind}
        onUndoWorkspaceRestore={cb.handleUndoWorkspaceRestore}
        onDismissUndoRestore={cb.handleDismissUndoRestore}
        onDismissError={cb.handleDismissErrorStable}
        onAbort={cb.handleAbort}
        onRespondInteraction={cb.handleRespondInteractionStable}
        onInsertQueuedPrompt={cb.handleInsertQueuedPromptStable}
        onCancelQueuedPrompt={cb.handleCancelQueuedPromptStable}
        onUpdateConfig={cb.handleUpdateConfigStable}
        onTakeoverNative={cb.handleTakeoverNativeStable}
        onSendPrompt={cb.handleSendPromptStable}
      />

      <SessionChatModals
        client={client}
        vault={vault}
        machine={machine ?? null}
        session={session}
        messages={messages}
        fileModal={fileModal}
        fileLinkCandidates={fileLinkCandidates}
        showDiff={showDiff}
        rewindTarget={act.rewindTarget}
        rewindBusy={act.rewindBusy}
        rewindErr={act.rewindErr}
        onRequestUnlock={onRequestUnlock}
        onAttachToChat={
          supportsFileContext && !attachmentsDisabled ? handleAttachFromFileModal : undefined
        }
        onCloseFileModal={() => setFileModal(null)}
        onSelectFileLinkCandidate={handleSelectFileLinkCandidate}
        onCloseFileLinkCandidates={() => setFileLinkCandidates(null)}
        onCloseDiff={() => setShowDiff(false)}
        onCloseRewind={cb.handleCloseRewindModal}
        onConfirmRewind={(opts) => void act.confirmRewind(opts)}
      />
    </div>
  );
}

export const SessionChatView = React.memo(SessionChatViewInner);
