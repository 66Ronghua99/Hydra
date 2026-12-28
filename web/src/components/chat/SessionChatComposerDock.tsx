import React, { useEffect, useId, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  History,
  ImagePlus,
  Loader2,
  Plus,
  RotateCcw,
  Slash,
} from "lucide-react";
import type {
  FileTreeEntry,
  HydraClient,
  LiveActivity,
  PendingInteraction,
  SessionConfigState,
  SessionSummary,
  SlashCommand,
  TurnOutcome,
} from "@hydra/protocol";
import { ComposerAttachmentBar } from "../ComposerAttachmentBar.js";
import { ComposerControlStrip, type ConfigUpdatePatch } from "../ComposerControlStrip.js";
import { DirectImageFileInput } from "../DirectImageFileInput.js";
import {
  FileMentionPopover,
  type FileMentionPopoverHandle,
} from "../FileMentionPopover.js";
import { InteractionCard, type InteractionAnswerPayload } from "../InteractionCard.js";
import { QueuedPromptsDock } from "../QueuedPromptsDock.js";
import { SessionAlertBanners } from "../SessionAlertBanners.js";
import {
  SlashCommandPopover,
  type SlashCommandPopoverHandle,
  type SlashSelectMode,
} from "../SlashCommandPopover.js";
import { Tooltip } from "../Tooltip.js";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import { useIsCompactMobile } from "../mobile/useIsMobile.js";
import { useMobileKeyboard } from "../mobile/useMobileKeyboard.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { useTranslation } from "../../i18n/index.js";
import type { useChatComposerKeyboard } from "../../utils/composerKeyboard.js";
import type { ActiveFileMention } from "../../utils/fileMention.js";
import {
  IMAGE_FILE_INPUT_ACCEPT,
  MAX_PROMPT_FILES,
  MAX_PROMPT_IMAGES,
  isSelectableImageFile,
  type ComposerFileDraft,
  type ComposerImageDraft,
} from "../../utils/imageAttachment.js";
import type {
  PromptQueueState,
  getComposerQueuePresentation,
} from "../../utils/promptQueue.js";
import type { ActiveSlashTrigger } from "../../utils/slashCommand.js";
import type { computeStallState } from "../../utils/stallDetection.js";

function useSafeSessionImageInputId(): string {
  try {
    return `hydra-session-image-input-${useId()}`;
  } catch {
    return "hydra-session-image-input-fallback";
  }
}

function useSafeCompactMobile(): boolean {
  try {
    return useIsCompactMobile();
  } catch {
    return false;
  }
}

function useSafeMobileKeyboard(): { isKeyboardOpen: boolean; viewportHeight: number } {
  try {
    return useMobileKeyboard();
  } catch {
    return { isKeyboardOpen: false, viewportHeight: 0 };
  }
}

function useSafeBooleanState(
  initial: boolean
): [boolean, React.Dispatch<React.SetStateAction<boolean>>] {
  try {
    return useState<boolean>(initial);
  } catch {
    return [initial, () => {}];
  }
}

function useSafeTabVisibility(): boolean {
  try {
    return useTabVisibility();
  } catch {
    return true;
  }
}

function useSafeRef<T>(initial: T): React.MutableRefObject<T> {
  try {
    return useRef<T>(initial);
  } catch {
    return { current: initial };
  }
}

function useSafeEffect(effect: React.EffectCallback, deps?: React.DependencyList): void {
  try {
    useEffect(effect, deps);
  } catch {
    // Graceful no-op when invoked outside a React render dispatcher in direct-call tests.
  }
}

export interface SessionChatComposerDockProps {
  client: HydraClient;
  sessionKey?: string;
  machineId: string;
  projectPath: string;
  controlMode: SessionSummary["control_mode"];
  agentType?: string;
  paneId?: string;
  isNativeControl: boolean;
  isActiveTurn: boolean;
  effectiveStatus: string;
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
  stallState?: ReturnType<typeof computeStallState>;
  summaryStatus?: SessionSummary["status"];
  lastSignalAtSec?: number;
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
  input: string;
  attachedImages: ComposerImageDraft[];
  attachedFiles: ComposerFileDraft[];
  attachedFilePathSet: Set<string>;
  processingImages: boolean;
  dragActive: boolean;
  activeMention: ActiveFileMention | null;
  activeSlash: ActiveSlashTrigger | null;
  slashCommands: SlashCommand[];
  supportsImages: boolean;
  supportsFileContext: boolean;
  supportsSlashCommands: boolean;
  allowDollarSkill: boolean;
  attachmentsDisabled: boolean;
  composerDisabled: boolean;
  composerCanSubmit: boolean;
  composerPlaceholder?: string;
  composerQueue: ReturnType<typeof getComposerQueuePresentation>;
  composerKeyboard: ReturnType<typeof useChatComposerKeyboard>;
  forceMobile?: boolean;
  initialActionsSheetOpen?: boolean;
  imageInputRef: React.RefObject<HTMLInputElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  mentionPopoverRef: React.RefObject<FileMentionPopoverHandle | null>;
  slashPopoverRef: React.RefObject<SlashCommandPopoverHandle | null>;
  onDragActiveChange: (active: boolean) => void;
  onAddImageFiles: (files: FileList | File[]) => void;
  onError: (msg: string) => void;
  onClearError: () => void;
  onDismissCtrlNotice?: () => void;
  onCancelPendingRewind: () => void;
  onUndoWorkspaceRestore: () => void;
  onDismissUndoRestore: () => void;
  onRecoverContinue: () => void;
  onDismissError: () => void;
  onAbort: () => void;
  onRespondInteraction: (answer: InteractionAnswerPayload) => void;
  onInsertQueuedPrompt: (queueId: string) => void;
  onCancelQueuedPrompt: (queueId: string) => void;
  onUpdateConfig: (patch: ConfigUpdatePatch) => void;
  onTakeoverNative: () => void;
  onRemoveImage: (id: string) => void;
  onRemoveFile: (id: string) => void;
  onSelectSlash: (cmd: SlashCommand, mode?: SlashSelectMode) => void;
  onCloseSlash: () => void;
  onSelectMention: (entry: FileTreeEntry) => void;
  onCloseMention: () => void;
  onTriggerSlashMenu: () => void;
  onTriggerAtMention: () => void;
  onInputChange: (value: string, selectionStart: number | null) => void;
  onSyncTriggers: (value: string, selectionStart: number | null) => void;
  onSubmit: () => void;
}

export function SessionChatComposerDock({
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
  stallState,
  summaryStatus,
  lastSignalAtSec,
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
  input,
  attachedImages,
  attachedFiles,
  attachedFilePathSet,
  processingImages,
  dragActive,
  activeMention,
  activeSlash,
  slashCommands,
  supportsImages,
  supportsFileContext,
  supportsSlashCommands,
  allowDollarSkill,
  attachmentsDisabled,
  composerDisabled,
  composerCanSubmit,
  composerPlaceholder,
  composerQueue,
  composerKeyboard,
  forceMobile,
  initialActionsSheetOpen = false,
  imageInputRef,
  textareaRef,
  mentionPopoverRef,
  slashPopoverRef,
  onDragActiveChange,
  onAddImageFiles,
  onError,
  onClearError,
  onDismissCtrlNotice,
  onCancelPendingRewind,
  onUndoWorkspaceRestore,
  onDismissUndoRestore,
  onRecoverContinue,
  onDismissError,
  onAbort,
  onRespondInteraction,
  onInsertQueuedPrompt,
  onCancelQueuedPrompt,
  onUpdateConfig,
  onTakeoverNative,
  onRemoveImage,
  onRemoveFile,
  onSelectSlash,
  onCloseSlash,
  onSelectMention,
  onCloseMention,
  onTriggerSlashMenu,
  onTriggerAtMention,
  onInputChange,
  onSyncTriggers,
  onSubmit,
}: SessionChatComposerDockProps) {
  const { t } = useTranslation();

  const imageInputId = useSafeSessionImageInputId();
  const detectedCompactMobile = useSafeCompactMobile();
  const isMobile = forceMobile ?? detectedCompactMobile;
  const { isKeyboardOpen } = useSafeMobileKeyboard();
  const isTabVisible = useSafeTabVisibility();
  const [actionsSheetOpen, setActionsSheetOpen] = useSafeBooleanState(initialActionsSheetOpen);

  const shouldSuppressActionsSheet =
    !isTabVisible || Boolean(composerDisabled) || pendingInteractions.length > 0;
  const targetKey = `${machineId}::${sessionKey ?? ""}`;
  const prevTargetKeyRef = useSafeRef<string>(targetKey);

  useSafeEffect(() => {
    if (shouldSuppressActionsSheet) {
      setActionsSheetOpen(false);
    }
  }, [shouldSuppressActionsSheet]);

  useSafeEffect(() => {
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey;
      setActionsSheetOpen(false);
    }
  }, [targetKey]);

  const imageAttachDisabled =
    !supportsImages ||
    attachmentsDisabled ||
    sending ||
    processingImages ||
    pendingInteractions.length > 0 ||
    attachedImages.length >= MAX_PROMPT_IMAGES;

  const fileAttachDisabled =
    !supportsFileContext ||
    attachmentsDisabled ||
    sending ||
    pendingInteractions.length > 0 ||
    attachedFiles.length >= MAX_PROMPT_FILES;

  const slashDisabled =
    !supportsSlashCommands ||
    Boolean(composerDisabled) ||
    sending ||
    pendingInteractions.length > 0;

  const resolvedPlaceholder =
    pendingInteractions.length > 0
      ? composerQueue.placeholder
      : composerPlaceholder ??
        (isMobile ? t("chat.composer.mobilePlaceholder") : composerQueue.placeholder);

  return (
    <div
      className={`shrink-0 border-t border-line-subtle bg-surface-subtle transition ${
        isMobile
          ? `px-2.5 pt-1.5 ${isKeyboardOpen ? "pb-1.5" : "safe-pb"}`
          : "px-3 pt-2 safe-pb"
      } ${dragActive ? "ring-2 ring-inset ring-accent bg-accent-subtle" : ""}`}
      onDragOver={(e) => {
        if (
          sending ||
          attachmentsDisabled ||
          !supportsImages ||
          !Array.from(e.dataTransfer.types).includes("Files")
        )
          return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        if (!dragActive) onDragActiveChange(true);
      }}
      onDragLeave={(e) => {
        if (!dragActive) return;
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onDragActiveChange(false);
        }
      }}
      onDrop={(e) => {
        if (
          sending ||
          attachmentsDisabled ||
          !supportsImages ||
          !Array.from(e.dataTransfer.types).includes("Files")
        )
          return;
        e.preventDefault();
        onDragActiveChange(false);
        const dropped = Array.from(e.dataTransfer.files).filter((f) =>
          isSelectableImageFile(f)
        );
        if (dropped.length > 0) {
          onAddImageFiles(dropped);
        } else {
          onError(t("chat.view.errOnlyImagesDrop"));
        }
      }}
    >
      <div className={`max-w-3xl mx-auto ${isMobile ? "space-y-1.5" : "space-y-2"}`}>
        {err && (
          <div
            role="alert"
            className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-1.5 text-xs text-danger flex items-center justify-between gap-2"
          >
            <span className="font-mono break-all">{err}</span>
            <button
              type="button"
              onClick={onClearError}
              className="text-[11px] text-danger/80 hover:text-danger shrink-0 transition"
            >
              {t("common.dismiss")}
            </button>
          </div>
        )}

        {pendingRewind && (
          <div className="rounded-lg border border-info-line bg-info-subtle px-3 py-1.5 text-[11.5px] text-info flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 truncate">
              <RotateCcw className="h-3.5 w-3.5 text-info shrink-0" />
              <span className="truncate">{t("chat.view.rewoundBanner")}</span>
            </span>
            <button
              type="button"
              disabled={rewindBusy || sending}
              onClick={onCancelPendingRewind}
              className="shrink-0 rounded-md border border-info-line bg-surface hover:bg-hover disabled:opacity-40 px-2 py-0.5 text-[11px] font-medium text-info transition"
            >
              {t("common.cancel")}
            </button>
          </div>
        )}

        {undoRestoreCheckpointId && (
          <div className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-1.5 text-[11.5px] text-warning flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 truncate">
              <History className="h-3.5 w-3.5 text-warning shrink-0" />
              <span className="truncate">{t("chat.view.workspaceRestoredBanner")}</span>
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={rewindBusy}
                onClick={onUndoWorkspaceRestore}
                className="rounded-md border border-warning-line bg-surface hover:bg-hover disabled:opacity-40 px-2 py-0.5 text-[11px] font-medium text-warning transition"
              >
                {t("chat.view.undoRestore")}
              </button>
              <button
                type="button"
                onClick={onDismissUndoRestore}
                className="text-[11px] text-warning/80 hover:text-warning transition"
              >
                {t("common.dismiss")}
              </button>
            </div>
          </div>
        )}

        <SessionAlertBanners
          showTerminalError={showTerminalError}
          errorMessage={effectiveErrorMsg}
          errorAt={effectiveErrorAt}
          lastOutcome={lastOutcome}
          status={effectiveStatus}
          streamTruncated={streamTruncated}
          streamDegraded={streamDegraded}
          streamDegradedReason={streamDegradedReason}
          onContinue={onRecoverContinue}
          onDismissError={onDismissError}
          dismissBusy={dismissBusy}
          hasPendingInteractions={pendingInteractions.length > 0}
          liveActivity={liveActivity}
          stallState={stallState}
          summaryStatus={summaryStatus}
          lastSignalAtSec={lastSignalAtSec}
          abortBusy={abortBusy}
          onAbort={onAbort}
        />

        {/* Structured approval / ask_user_question card (always visible without scrolling) */}
        {pendingInteractions.length > 0 && (
          <InteractionCard
            interactions={pendingInteractions}
            submittingId={submittingInteractionId}
            onRespond={onRespondInteraction}
          />
        )}

        <QueuedPromptsDock
          items={promptQueue.items}
          paused={promptQueue.paused}
          pauseReason={promptQueue.pauseReason}
          isActiveTurn={isActiveTurn}
          busyIds={queueBusyIds}
          disabled={queueActionsDisabled}
          disabledReason={queueDisabledReason}
          onInsert={onInsertQueuedPrompt}
          onCancel={onCancelQueuedPrompt}
        />

        {ctrlNotice && !(isMobile && isKeyboardOpen) && (
          <div
            role="status"
            data-testid="session-control-notice"
            className="rounded-lg border border-accent-line bg-accent-subtle px-3 py-1.5 text-xs text-accent-text flex items-center justify-between gap-2"
          >
            <span className="truncate">{ctrlNotice}</span>
            <button
              type="button"
              onClick={onDismissCtrlNotice}
              className="text-[11px] opacity-80 hover:opacity-100 shrink-0"
            >
              {t("common.dismiss")}
            </button>
          </div>
        )}

        {/* Direct Permission / Model / Effort / Mode strip (Desktop & Mobile unified) */}
        <ComposerControlStrip
          controlMode={controlMode}
          agentType={agentType}
          paneId={paneId}
          sessionKey={sessionKey}
          machineId={machineId}
          config={liveConfig}
          busy={configBusy || sending}
          writesDisabled={queueActionsDisabled || Boolean(composerDisabled)}
          takeoverBusy={takeoverBusy}
          forceMobile={forceMobile}
          onUpdateConfig={onUpdateConfig}
          onTakeoverNative={onTakeoverNative}
        />

        <ComposerAttachmentBar
          images={attachedImages}
          files={attachedFiles}
          disabled={sending}
          compact={isMobile}
          onRemoveImage={onRemoveImage}
          onRemoveFile={onRemoveFile}
        />

        {!isMobile && (
          <input
            id={imageInputId}
            data-testid="session-image-input"
            ref={imageInputRef}
            type="file"
            accept={IMAGE_FILE_INPUT_ACCEPT}
            multiple
            disabled={imageAttachDisabled}
            aria-hidden="true"
            tabIndex={-1}
            className="sr-only"
            onChange={(e) => {
              const picked = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = "";
              if (picked.length > 0) {
                onAddImageFiles(picked);
              }
            }}
          />
        )}

        <div className="relative flex items-end gap-1.5">
          {activeSlash && supportsSlashCommands && (
            <SlashCommandPopover
              ref={slashPopoverRef}
              commands={slashCommands}
              trigger={activeSlash.trigger}
              query={activeSlash.query}
              onSelect={onSelectSlash}
              onClose={onCloseSlash}
            />
          )}
          {!activeSlash && activeMention && supportsFileContext && !attachmentsDisabled && (
            <FileMentionPopover
              ref={mentionPopoverRef}
              client={client}
              machineId={machineId}
              projectPath={projectPath}
              query={activeMention.query}
              attachedPaths={attachedFilePathSet}
              onSelect={onSelectMention}
              onClose={onCloseMention}
            />
          )}
          {isMobile ? (
            <button
              type="button"
              data-testid="mobile-session-plus-btn"
              disabled={Boolean(composerDisabled) || sending || pendingInteractions.length > 0}
              onClick={() => {
                textareaRef.current?.blur();
                setActionsSheetOpen(true);
              }}
              aria-label={t("chat.composer.mobileMoreActionsAria")}
              className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full border border-line bg-surface hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-40 transition"
            >
              {processingImages ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4.5 w-4.5" />
              )}
            </button>
          ) : (
            <>
              <Tooltip
                content={
                  !supportsSlashCommands
                    ? !isNativeControl
                      ? t("chat.view.slashRequiresNative")
                      : t("chat.view.noSlashReported")
                    : allowDollarSkill && isNativeControl
                      ? t("chat.view.slashAndDollarTitle")
                      : t("chat.view.slashTitle")
                }
                side="top"
              >
                <button
                  type="button"
                  disabled={slashDisabled}
                  onClick={onTriggerSlashMenu}
                  aria-label={t("chat.view.slashAria")}
                  className="h-11 w-8 sm:w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-line bg-surface hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40 transition"
                >
                  <Slash className="h-4 w-4" />
                </button>
              </Tooltip>
              <Tooltip
                content={
                  !isNativeControl
                    ? t("chat.view.imageRequiresNative")
                    : !supportsImages
                      ? t("chat.view.imageUnsupported")
                      : t("chat.view.attachImageCount", {
                          count: attachedImages.length,
                          max: MAX_PROMPT_IMAGES,
                        })
                }
                side="top"
              >
                <label
                  htmlFor={imageAttachDisabled ? undefined : imageInputId}
                  role="button"
                  tabIndex={imageAttachDisabled ? -1 : 0}
                  aria-disabled={imageAttachDisabled || undefined}
                  aria-label={t("chat.view.attachImageAria")}
                  onClick={(e) => {
                    if (imageAttachDisabled) e.preventDefault();
                  }}
                  onKeyDown={(e) => {
                    if (!imageAttachDisabled && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      imageInputRef.current?.click();
                    }
                  }}
                  className={`h-11 w-8 sm:w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-line bg-surface text-fg-muted transition ${
                    imageAttachDisabled
                      ? "opacity-40 cursor-not-allowed"
                      : "cursor-pointer hover:bg-hover hover:text-fg"
                  }`}
                >
                  {processingImages ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ImagePlus className="h-4 w-4" />
                  )}
                </label>
              </Tooltip>
              <Tooltip
                content={
                  !supportsFileContext
                    ? t("chat.view.fileRequiresNative")
                    : t("chat.view.mentionFileCount", {
                        count: attachedFiles.length,
                        max: MAX_PROMPT_FILES,
                      })
                }
                side="top"
              >
                <button
                  type="button"
                  disabled={fileAttachDisabled}
                  onClick={onTriggerAtMention}
                  aria-label={t("chat.view.attachFileAria")}
                  className="h-11 w-8 sm:w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-line bg-surface hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40 transition"
                >
                  <AtSign className="h-4 w-4" />
                </button>
              </Tooltip>
            </>
          )}
          <div
            className={`flex-1 min-w-0 flex ${
              isMobile ? "rounded-2xl" : "rounded-xl"
            } border border-line bg-input overflow-hidden focus-within:border-line-strong ${
              pendingInteractions.length > 0 || composerDisabled ? "opacity-50" : ""
            }`}
          >
            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              disabled={pendingInteractions.length > 0 || composerDisabled}
              onChange={(e) => onInputChange(e.target.value, e.target.selectionStart)}
              onClick={(e) =>
                onSyncTriggers(e.currentTarget.value, e.currentTarget.selectionStart)
              }
              onKeyUp={(e) => {
                if (
                  e.key === "ArrowLeft" ||
                  e.key === "ArrowRight" ||
                  e.key === "Home" ||
                  e.key === "End"
                ) {
                  onSyncTriggers(e.currentTarget.value, e.currentTarget.selectionStart);
                }
              }}
              onPaste={(e) => {
                if (sending || attachmentsDisabled) return;
                const items = Array.from(e.clipboardData?.files ?? []).filter((f) =>
                  isSelectableImageFile(f)
                );
                if (items.length > 0) {
                  e.preventDefault();
                  onAddImageFiles(items);
                }
              }}
              onCompositionStart={composerKeyboard.onCompositionStart}
              onCompositionEnd={composerKeyboard.onCompositionEnd}
              onBlur={composerKeyboard.onBlur}
              onKeyDown={composerKeyboard.onKeyDown}
              placeholder={resolvedPlaceholder}
              className={`w-full min-w-0 resize-none border-0 bg-transparent text-[16px] md:text-sm text-fg placeholder:text-fg-faint focus:outline-none leading-snug overflow-y-hidden composer-textarea-scrollbar ${
                isMobile ? "px-3 py-2 min-h-[40px]" : "px-3.5 py-2.5"
              }`}
            />
          </div>
          <Tooltip content={queueDisabledReason ?? composerQueue.submitTitle} side="top">
            <button
              type="button"
              data-testid="composer-submit-button"
              disabled={!composerCanSubmit}
              onClick={onSubmit}
              aria-label={composerQueue.submitLabel}
              className={`shrink-0 inline-flex items-center justify-center gap-1 font-medium transition ${
                isMobile
                  ? `h-10 w-10 rounded-full ${
                      composerQueue.willQueue
                        ? "bg-info-solid hover:opacity-90 disabled:bg-hover disabled:text-fg-faint text-accent-fg text-xs"
                        : "bg-accent hover:bg-accent-hover disabled:bg-hover disabled:text-fg-faint text-accent-fg"
                    }`
                  : `h-11 rounded-xl ${
                      composerQueue.willQueue
                        ? "w-11 sm:w-auto sm:px-3 bg-info-solid hover:opacity-90 disabled:bg-hover disabled:text-fg-faint text-accent-fg text-xs"
                        : "w-11 bg-accent hover:bg-accent-hover disabled:bg-hover disabled:text-fg-faint text-accent-fg"
                    }`
              }`}
            >
              <ArrowUp className="h-4 w-4 stroke-[2.25] shrink-0" />
              {!isMobile && composerQueue.willQueue && (
                <span className="hidden sm:inline">{t("chat.composer.queueLabel")}</span>
              )}
            </button>
          </Tooltip>
        </div>

        {/* Mobile `+` Composer Actions Bottom Sheet */}
        {isMobile && (
          <MobileBottomSheet
            open={actionsSheetOpen && !shouldSuppressActionsSheet}
            title={t("chat.composer.mobileActionsTitle")}
            closeAriaLabel={t("common.close")}
            testId="mobile-session-actions-sheet"
            onClose={() => setActionsSheetOpen(false)}
          >
            <div className="space-y-2">
              <DirectImageFileInput
                disabled={imageAttachDisabled}
                ariaLabel={t("chat.composer.mobileAttachImage")}
                containerTestId="mobile-session-attach-image-label"
                inputTestId="session-image-input"
                inputRef={imageInputRef}
                onFilesSelected={(files) => {
                  onAddImageFiles(files);
                  setActionsSheetOpen(false);
                }}
                className={`w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle px-3.5 py-2.5 text-left transition ${
                  imageAttachDisabled
                    ? "opacity-45 cursor-not-allowed"
                    : "hover:bg-hover active:bg-active"
                }`}
              >
                {({ pickerPending }) => (
                  <>
                    <span className="pointer-events-none h-9 w-9 rounded-lg border border-line bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                      {pickerPending || processingImages ? (
                        <Loader2 className="h-4.5 w-4.5 animate-spin" />
                      ) : (
                        <ImagePlus className="h-4.5 w-4.5" />
                      )}
                    </span>
                    <span className="pointer-events-none min-w-0 flex-1">
                      <span className="block text-xs font-semibold text-fg">
                        {t("chat.composer.mobileAttachImage")}
                      </span>
                      <span className="block text-[11px] text-fg-muted truncate">
                        {pickerPending
                          ? t("chat.composer.openingPhotoPicker")
                          : !isNativeControl
                            ? t("chat.view.imageRequiresNative")
                            : !supportsImages
                              ? t("chat.view.imageUnsupported")
                              : t("chat.composer.mobileAttachImageHint", {
                                  count: attachedImages.length,
                                  max: MAX_PROMPT_IMAGES,
                                })}
                      </span>
                    </span>
                  </>
                )}
              </DirectImageFileInput>

              <button
                type="button"
                data-testid="mobile-session-attach-file-btn"
                disabled={fileAttachDisabled}
                onClick={() => {
                  setActionsSheetOpen(false);
                  onTriggerAtMention();
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover active:bg-active disabled:opacity-45 px-3.5 py-2.5 text-left transition"
              >
                <span className="h-9 w-9 rounded-lg border border-line bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                  <AtSign className="h-4.5 w-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-semibold text-fg">
                    {t("chat.composer.mobileAttachFile")}
                  </span>
                  <span className="block text-[11px] text-fg-muted truncate">
                    {!supportsFileContext
                      ? t("chat.view.fileRequiresNative")
                      : t("chat.composer.mobileAttachFileHint", {
                          count: attachedFiles.length,
                          max: MAX_PROMPT_FILES,
                        })}
                  </span>
                </span>
              </button>

              <button
                type="button"
                data-testid="mobile-session-slash-btn"
                disabled={slashDisabled}
                onClick={() => {
                  setActionsSheetOpen(false);
                  onTriggerSlashMenu();
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover active:bg-active disabled:opacity-45 px-3.5 py-2.5 text-left transition"
              >
                <span className="h-9 w-9 rounded-lg border border-line bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                  <Slash className="h-4.5 w-4.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-semibold text-fg">
                    {t("chat.composer.mobileSlashCommands")}
                  </span>
                  <span className="block text-[11px] text-fg-muted truncate">
                    {!supportsSlashCommands
                      ? !isNativeControl
                        ? t("chat.view.slashRequiresNative")
                        : t("chat.view.noSlashReported")
                      : t("chat.composer.mobileSlashHint")}
                  </span>
                </span>
              </button>
            </div>
          </MobileBottomSheet>
        )}
      </div>
    </div>
  );
}
