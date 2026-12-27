import React, { useCallback, useEffect } from "react";
import type {
  HydraClient,
  LiveActivity,
  PendingInteraction,
  PromptAttachment,
  SessionConfigState,
  SessionSummary,
  SlashCommand,
  TurnOutcome,
} from "@hydra/protocol";
import type { ConfigUpdatePatch } from "../ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../InteractionCard.js";
import { SessionChatComposerDock } from "./SessionChatComposerDock.js";
import {
  canSubmitComposerDraft,
  useSessionComposerDraft,
  type ExternalFileAttachmentRequest,
} from "./useSessionComposerDraft.js";
import { useChatComposerKeyboard } from "../../utils/composerKeyboard.js";
import type { ParsedControlSlashCommand } from "../../utils/controlSlashCommands.js";
import type { ComposerFileDraft, ComposerImageDraft } from "../../utils/imageAttachment.js";
import {
  getComposerQueuePresentation,
  type PromptQueueState,
} from "../../utils/promptQueue.js";
import { useTranslation } from "../../i18n/index.js";

export interface SessionComposerBridge {
  setInput: React.Dispatch<React.SetStateAction<string>>;
  restorePromptIfEmpty: (savedPrompt: string) => void;
  tryExecuteControlSlashCommand: (textToSend: string, hasAttachments: boolean) => Promise<boolean>;
  clearSentDraft: (
    textToSend: string,
    sentImageIds: ReadonlySet<string>,
    sentFileIds: ReadonlySet<string>
  ) => void;
}

export interface SessionComposerContainerProps {
  client: HydraClient;
  sessionKey: string;
  machineId: string;
  projectPath: string;
  controlMode: SessionSummary["control_mode"];
  agentType: string;
  paneId?: string;
  isNativeControl: boolean;
  isActiveTurn: boolean;
  effectiveStatus: string;
  summaryStatus: SessionSummary["status"];
  lastSignalAtSec: number;
  liveConfig: SessionConfigState;
  liveActivity: LiveActivity | null;
  lastOutcome: TurnOutcome | null;
  streamTruncated: boolean;
  streamDegraded: boolean;
  streamDegradedReason?: string;
  showTerminalError: boolean;
  effectiveErrorMsg: string;
  effectiveErrorAt?: number;
  dismissBusy: boolean;
  abortBusy: boolean;
  pendingInteractions: PendingInteraction[];
  submittingInteractionId: string | null;
  promptQueue: PromptQueueState;
  queueBusyIds: Set<string>;
  queueActionsDisabled: boolean;
  queueDisabledReason?: string;
  configBusy: boolean;
  takeoverBusy: boolean;
  sending: boolean;
  rewindBusy: boolean;
  err: string;
  ctrlNotice?: string;
  pendingRewind: { beforeSeq: number; prompt: string } | null;
  undoRestoreCheckpointId: string | null;
  slashCommands: SlashCommand[];
  supportsImages: boolean;
  supportsFileContext: boolean;
  supportsSlashCommands: boolean;
  allowDollarSkill: boolean;
  machineOffline: boolean;
  attachmentsDisabled: boolean;
  composerDisabled: boolean;
  composerPlaceholder?: string;
  hasCustomSendPrompt: boolean;
  customSendAllowsAttachments: boolean;
  pendingExternalFile?: ExternalFileAttachmentRequest | null;
  onConsumeExternalFile?: (consumedId?: number) => void;
  onExecuteControlSlashCommand?: (
    parsed: ParsedControlSlashCommand
  ) => Promise<{ clearInput: boolean }>;
  bridgeRef: React.MutableRefObject<SessionComposerBridge | null>;
  inputRef: React.MutableRefObject<string>;
  attachedImagesRef: React.MutableRefObject<ComposerImageDraft[]>;
  attachedFilesRef: React.MutableRefObject<ComposerFileDraft[]>;
  textareaRef: React.MutableRefObject<HTMLTextAreaElement | null>;
  onError: (msg: string) => void;
  onClearError: () => void;
  onDismissCtrlNotice: () => void;
  onCancelPendingRewind: () => void;
  onUndoWorkspaceRestore: () => void;
  onDismissUndoRestore: () => void;
  onDismissError: () => void;
  onAbort: () => void;
  onRespondInteraction: (answer: InteractionAnswerPayload) => void;
  onInsertQueuedPrompt: (queueId: string) => void;
  onCancelQueuedPrompt: (queueId: string) => void;
  onUpdateConfig: (patch: ConfigUpdatePatch) => void;
  onTakeoverNative: () => void;
  onSendPrompt: (text: string, attachments?: PromptAttachment[]) => void;
}

/**
 * Isolates all high-frequency composer draft / attachment / popover state from
 * `SessionChatView` so typing in the textarea triggers 0 renders of `SessionChatHeader`,
 * `SessionMessageList`, or `TurnJumpRail`.
 */
export const SessionComposerContainer = React.memo(function SessionComposerContainer({
  client,
  sessionKey,
  machineId,
  projectPath,
  controlMode,
  agentType,
  paneId,
  isNativeControl,
  isActiveTurn,
  effectiveStatus,
  summaryStatus,
  lastSignalAtSec,
  liveConfig,
  liveActivity,
  lastOutcome,
  streamTruncated,
  streamDegraded,
  streamDegradedReason,
  showTerminalError,
  effectiveErrorMsg,
  effectiveErrorAt,
  dismissBusy,
  abortBusy,
  pendingInteractions,
  submittingInteractionId,
  promptQueue,
  queueBusyIds,
  queueActionsDisabled,
  queueDisabledReason,
  configBusy,
  takeoverBusy,
  sending,
  rewindBusy,
  err,
  ctrlNotice,
  pendingRewind,
  undoRestoreCheckpointId,
  slashCommands,
  supportsImages,
  supportsFileContext,
  supportsSlashCommands,
  allowDollarSkill,
  machineOffline,
  attachmentsDisabled,
  composerDisabled,
  composerPlaceholder,
  hasCustomSendPrompt,
  customSendAllowsAttachments,
  pendingExternalFile,
  onConsumeExternalFile,
  onExecuteControlSlashCommand,
  bridgeRef,
  inputRef,
  attachedImagesRef: sharedImagesRef,
  attachedFilesRef: sharedFilesRef,
  textareaRef: sharedTextareaRef,
  onError,
  onClearError,
  onDismissCtrlNotice,
  onCancelPendingRewind,
  onUndoWorkspaceRestore,
  onDismissUndoRestore,
  onDismissError,
  onAbort,
  onRespondInteraction,
  onInsertQueuedPrompt,
  onCancelQueuedPrompt,
  onUpdateConfig,
  onTakeoverNative,
  onSendPrompt,
}: SessionComposerContainerProps) {
  const { locale } = useTranslation();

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
    onExecuteControlSlashCommand,
    onError,
  });

  // Synchronously mirror draft refs & imperative bridge for `useSessionActions` / rewind restore.
  inputRef.current = input;
  sharedImagesRef.current = attachedImagesRef.current;
  sharedFilesRef.current = attachedFilesRef.current;
  sharedTextareaRef.current = textareaRef.current;

  useEffect(() => {
    sharedTextareaRef.current = textareaRef.current;
  });

  bridgeRef.current = {
    setInput,
    restorePromptIfEmpty: (savedPrompt: string) => {
      setInput((prev) => (prev.trim() === "" ? savedPrompt : prev));
    },
    tryExecuteControlSlashCommand,
    clearSentDraft,
  };

  useEffect(() => {
    return () => {
      bridgeRef.current = null;
      sharedTextareaRef.current = null;
    };
  }, [bridgeRef, sharedTextareaRef]);

  const hasSendableContent =
    hasCustomSendPrompt && !customSendAllowsAttachments
      ? input.trim().length > 0
      : input.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0;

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
    onSubmit: () => onSendPrompt(input),
  });

  const composerQueue = getComposerQueuePresentation({
    isActiveTurn,
    hasPendingInteractions: pendingInteractions.length > 0,
    controlMode,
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
  }, [input, setInput, textareaRef]);

  const handleAddImageFiles = useCallback(
    (files: FileList | File[]) => {
      void addImageFiles(files);
    },
    [addImageFiles]
  );

  const handleCloseSlash = useCallback(() => setActiveSlash(null), [setActiveSlash]);
  const handleCloseMention = useCallback(() => setActiveMention(null), [setActiveMention]);

  const handleInputChange = useCallback(
    (value: string, selectionStart: number | null) => {
      setInput(value);
      syncComposerTriggers(value, selectionStart);
    },
    [setInput, syncComposerTriggers]
  );

  const handleSubmit = useCallback(() => {
    onSendPrompt(input);
  }, [input, onSendPrompt]);

  return (
    <SessionChatComposerDock
      client={client}
      sessionKey={sessionKey}
      machineId={machineId}
      projectPath={projectPath}
      controlMode={controlMode}
      agentType={agentType}
      paneId={paneId}
      isNativeControl={isNativeControl}
      isActiveTurn={isActiveTurn}
      effectiveStatus={effectiveStatus}
      summaryStatus={summaryStatus}
      lastSignalAtSec={lastSignalAtSec}
      liveConfig={liveConfig}
      liveActivity={liveActivity}
      lastOutcome={lastOutcome}
      streamTruncated={streamTruncated}
      streamDegraded={streamDegraded}
      streamDegradedReason={streamDegradedReason}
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
      input={input}
      attachedImages={attachedImages}
      attachedFiles={attachedFiles}
      attachedFilePathSet={attachedFilePathSet}
      processingImages={processingImages}
      dragActive={dragActive}
      activeMention={activeMention}
      activeSlash={activeSlash}
      slashCommands={slashCommands}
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
      onAddImageFiles={handleAddImageFiles}
      onError={onError}
      onClearError={onClearError}
      onDismissCtrlNotice={onDismissCtrlNotice}
      onCancelPendingRewind={onCancelPendingRewind}
      onUndoWorkspaceRestore={onUndoWorkspaceRestore}
      onDismissUndoRestore={onDismissUndoRestore}
      onRecoverContinue={handleRecoverContinue}
      onDismissError={onDismissError}
      onAbort={onAbort}
      onRespondInteraction={onRespondInteraction}
      onInsertQueuedPrompt={onInsertQueuedPrompt}
      onCancelQueuedPrompt={onCancelQueuedPrompt}
      onUpdateConfig={onUpdateConfig}
      onTakeoverNative={onTakeoverNative}
      onRemoveImage={removeAttachedImage}
      onRemoveFile={removeAttachedFile}
      onSelectSlash={handleSelectSlash}
      onCloseSlash={handleCloseSlash}
      onSelectMention={handleSelectMention}
      onCloseMention={handleCloseMention}
      onTriggerSlashMenu={triggerSlashMenu}
      onTriggerAtMention={triggerAtMention}
      onInputChange={handleInputChange}
      onSyncTriggers={syncComposerTriggers}
      onSubmit={handleSubmit}
    />
  );
});
