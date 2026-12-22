import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type HydraClient,
  type ContentMessage,
  type MachineInfo,
  type ParsedFileLink,
  type PromptAttachment,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import { FileViewerModal } from "../components/FileViewerModal.js";
import { GitDiffModal } from "../components/GitDiffModal.js";
import { RewindSessionModal } from "../components/RewindSessionModal.js";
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
import { useSessionActions } from "../components/chat/useSessionActions.js";
import {
  executeControlSlashCommandAction,
  mergeControlAndCLISlashCommands,
  type ControlCommandExecutionContext,
  type ParsedControlSlashCommand,
} from "../utils/controlSlashCommands.js";
import { useChatComposerKeyboard } from "../utils/composerKeyboard.js";
import { sessionCompositeKey } from "./sorting.js";
import { IDLE_ABORT_STATE, type AbortState } from "../utils/abortControl.js";
import { useTranslation } from "../i18n/index.js";
import { getComposerQueuePresentation } from "../utils/promptQueue.js";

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
  const abortStateRef = useRef<AbortState>(IDLE_ABORT_STATE);
  const [err, setErr] = useState("");
  const [fileModal, setFileModal] = useState<ParsedFileLink | { path?: string } | null>(null);
  const [showDiff, setShowDiff] = useState(false);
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

  const onOpenFileLinkTabRef = useRef(onOpenFileLinkTab);
  onOpenFileLinkTabRef.current = onOpenFileLinkTab;

  const handleOpenFileLink = useCallback((link: ParsedFileLink) => {
    if (onOpenFileLinkTabRef.current) {
      onOpenFileLinkTabRef.current(link);
    } else {
      setFileModal(link);
    }
  }, []);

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
    input,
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
  const hasSendableContent =
    Boolean(onCustomSendPrompt) && !customSendAllowsAttachments
      ? input.trim().length > 0
      : input.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0;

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
