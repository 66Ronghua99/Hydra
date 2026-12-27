import React, { useCallback, useEffect, useMemo, useState } from "react";
import { AtSign, ImagePlus, Loader2, Send, Star, X } from "lucide-react";
import type {
  FileTreeEntry,
  HydraClient,
  WorkroomMember,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import { ComposerAttachmentBar } from "../ComposerAttachmentBar.js";
import { FeedFilePickerPopover } from "./FeedFilePickerPopover.js";
import { RoomFeedMentionPopover } from "./RoomFeedMentionPopover.js";
import {
  buildComposerMentionMenu,
  detectActiveMentionQuery,
  type ComposerMentionSelectableItem,
  type DetectedMentionToken,
} from "./workroomOrgHelpers.js";
import type { ChatComposerKeyboardHandlers } from "../../utils/composerKeyboard.js";
import {
  ALLOWED_IMAGE_MIMES,
  MAX_PROMPT_FILES,
  MAX_PROMPT_IMAGES,
  type ComposerFileDraft,
  type ComposerImageDraft,
} from "../../utils/imageAttachment.js";
import type { TranslateFn } from "../../i18n/index.js";

const EMPTY_IMAGE_DRAFTS: ReadonlyArray<ComposerImageDraft> = [];
const EMPTY_FILE_DRAFTS: ReadonlyArray<ComposerFileDraft> = [];
const EMPTY_FILE_PATH_SET = new Set<string>();
const NOOP = () => {};

export interface RoomFeedComposerProps {
  client?: HydraClient;
  machineId?: string;
  workroom: WorkroomSummary;
  primaryPath?: string;
  isArchived: boolean;
  writesDisabled: boolean;
  sending: boolean;
  processingImages?: boolean;
  error: string;
  quotedMsg: WorkroomMessage | null;
  draftBody: string;
  attachedImages?: ReadonlyArray<ComposerImageDraft>;
  attachedFiles?: ReadonlyArray<ComposerFileDraft>;
  attachedFilePathSet?: Set<string>;
  filePickerOpen?: boolean;
  dragActive?: boolean;
  hasSendableContent?: boolean;
  effectiveRecipients: ReadonlyArray<string>;
  recipientsFromMention: boolean;
  busyTargetedMembers: ReadonlyArray<WorkroomMember>;
  composerKeyboard: ChatComposerKeyboardHandlers;
  imageInputRef?: React.RefObject<HTMLInputElement | null>;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onDraftBodyChange: (value: string) => void;
  onClearQuote: () => void;
  onToggleRecipient: (id: string) => void;
  onAddImageFiles?: (files: FileList | File[]) => void;
  onRemoveAttachedImage?: (id: string) => void;
  onAddProjectFile?: (entry: FileTreeEntry) => void;
  onRemoveAttachedFile?: (id: string) => void;
  onToggleFilePicker?: () => void;
  onCloseFilePicker?: () => void;
  onDragActiveChange?: (active: boolean) => void;
  onDropNonImageError?: () => void;
  onSend: () => void;
}

export function RoomFeedComposer({
  client,
  machineId = "",
  workroom,
  primaryPath = "",
  isArchived,
  writesDisabled,
  sending,
  processingImages = false,
  error,
  quotedMsg,
  draftBody,
  attachedImages = EMPTY_IMAGE_DRAFTS,
  attachedFiles = EMPTY_FILE_DRAFTS,
  attachedFilePathSet = EMPTY_FILE_PATH_SET,
  filePickerOpen = false,
  dragActive = false,
  hasSendableContent,
  effectiveRecipients,
  recipientsFromMention,
  busyTargetedMembers,
  composerKeyboard,
  imageInputRef,
  textareaRef,
  t,
  onDraftBodyChange,
  onClearQuote,
  onToggleRecipient,
  onAddImageFiles,
  onRemoveAttachedImage,
  onAddProjectFile,
  onRemoveAttachedFile,
  onToggleFilePicker,
  onCloseFilePicker,
  onDragActiveChange,
  onDropNonImageError,
  onSend,
}: RoomFeedComposerProps) {
  const canSend =
    hasSendableContent ??
    (draftBody.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0);

  const [mentionToken, setMentionToken] = useState<DetectedMentionToken | null>(null);
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);

  useEffect(() => {
    if (isArchived || writesDisabled || sending || filePickerOpen) {
      setMentionToken(null);
    }
  }, [isArchived, writesDisabled, sending, filePickerOpen]);

  useEffect(() => {
    if (!draftBody) {
      setMentionToken(null);
    }
  }, [draftBody]);

  const mentionMenu = useMemo(
    () => (mentionToken ? buildComposerMentionMenu(workroom, mentionToken.query) : null),
    [mentionToken, workroom]
  );

  const mentionPopoverOpen = Boolean(
    mentionToken &&
      mentionMenu &&
      (mentionMenu.items.length > 0 || mentionMenu.aliasHints.length > 0) &&
      !isArchived &&
      !writesDisabled &&
      !sending &&
      !filePickerOpen
  );

  const refreshMentionAtCursor = useCallback((text: string, cursor: number | null) => {
    const pos = cursor ?? text.length;
    const detected = detectActiveMentionQuery(text, pos);
    setMentionToken((prev) => {
      if (
        prev &&
        detected &&
        prev.query === detected.query &&
        prev.startIndex === detected.startIndex &&
        prev.endIndex === detected.endIndex
      ) {
        return prev;
      }
      if (detected) {
        setMentionActiveIndex(0);
      }
      return detected;
    });
  }, []);

  const handleSelectMention = useCallback(
    (item: ComposerMentionSelectableItem) => {
      if (!mentionToken) return;
      const before = draftBody.slice(0, mentionToken.startIndex);
      const after = draftBody.slice(mentionToken.endIndex);
      const needsSpace = !after.startsWith(" ");
      const inserted = `${item.token}${needsSpace ? " " : ""}`;
      const nextBody = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      onDraftBodyChange(nextBody);
      setMentionToken(null);
      setMentionActiveIndex(0);
      requestAnimationFrame(() => {
        const el = textareaRef?.current;
        if (el) {
          el.focus();
          try {
            el.setSelectionRange(nextCursor, nextCursor);
          } catch {
            // ignore unsupported selectionRange environments
          }
        }
      });
    },
    [draftBody, mentionToken, onDraftBodyChange, textareaRef]
  );

  const handleTextareaKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (mentionPopoverOpen && mentionMenu && !e.nativeEvent.isComposing) {
        if (e.key === "Escape") {
          e.preventDefault();
          setMentionToken(null);
          return;
        }
        if (mentionMenu.items.length > 0) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setMentionActiveIndex((prev) => (prev + 1) % mentionMenu.items.length);
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            setMentionActiveIndex(
              (prev) => (prev - 1 + mentionMenu.items.length) % mentionMenu.items.length
            );
            return;
          }
          if (
            (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) ||
            e.key === "Tab"
          ) {
            e.preventDefault();
            const safeIdx = Math.min(
              Math.max(0, mentionActiveIndex),
              mentionMenu.items.length - 1
            );
            const selected = mentionMenu.items[safeIdx];
            if (selected) {
              handleSelectMention(selected);
            }
            return;
          }
        }
      }
      composerKeyboard.onKeyDown(e);
    },
    [
      composerKeyboard,
      handleSelectMention,
      mentionActiveIndex,
      mentionMenu,
      mentionPopoverOpen,
    ]
  );

  return (
    <div
      className={`border-t border-line-subtle bg-surface p-3 flex flex-col gap-2 transition ${
        dragActive ? "ring-2 ring-inset ring-accent bg-accent-subtle" : ""
      }`}
      onDragOver={(e) => {
        if (
          isArchived ||
          writesDisabled ||
          sending ||
          !Array.from(e.dataTransfer.types).includes("Files")
        ) {
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        if (!dragActive) onDragActiveChange?.(true);
      }}
      onDragLeave={(e) => {
        if (!dragActive) return;
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onDragActiveChange?.(false);
        }
      }}
      onDrop={(e) => {
        if (
          isArchived ||
          writesDisabled ||
          sending ||
          !Array.from(e.dataTransfer.types).includes("Files")
        ) {
          return;
        }
        e.preventDefault();
        onDragActiveChange?.(false);
        const dropped = Array.from(e.dataTransfer.files).filter((f) =>
          f.type.startsWith("image/")
        );
        if (dropped.length > 0) {
          onAddImageFiles?.(dropped);
        } else {
          onDropNonImageError?.();
        }
      }}
    >
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger"
        >
          {error}
        </div>
      )}

      {quotedMsg && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-accent-line bg-accent-subtle/40 px-2.5 py-1.5 text-[11px]">
          <div className="min-w-0 truncate text-fg-secondary">
            <span className="font-mono font-medium text-accent-text">
              {t("feed.quoting", { id: quotedMsg.id })}
            </span>{" "}
            · {quotedMsg.body_md.slice(0, 100)}
          </div>
          <button
            type="button"
            onClick={onClearQuote}
            aria-label={t("feed.clearQuoteAria")}
            className="h-5 w-5 inline-flex items-center justify-center rounded text-fg-muted hover:text-fg shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Recipient Selector */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-medium text-fg-muted">{t("feed.toLabel")}</span>
        {workroom.members.map((m) => {
          const isLead = workroom.lead_coworker_id === m.coworker_id;
          const selected = effectiveRecipients.includes(m.coworker_id);
          return (
            <button
              key={m.coworker_id}
              type="button"
              disabled={isArchived}
              onClick={() => onToggleRecipient(m.coworker_id)}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] transition disabled:opacity-50 ${
                selected
                  ? "border-accent-line bg-accent-subtle text-accent-text font-medium"
                  : "border-line-subtle bg-surface-subtle text-fg-muted hover:text-fg"
              }`}
            >
              {isLead && <Star className="h-2.5 w-2.5 fill-current" />}
              <span>@{m.coworker_id}</span>
            </button>
          );
        })}
        <button
          type="button"
          disabled={isArchived}
          onClick={() => onToggleRecipient("all")}
          className={`rounded-full border px-2 py-0.5 font-mono text-[11px] transition disabled:opacity-50 ${
            effectiveRecipients.includes("all")
              ? "border-accent-line bg-accent-subtle text-accent-text font-medium"
              : "border-line-subtle bg-surface-subtle text-fg-muted hover:text-fg"
          }`}
        >
          @all
        </button>
        {recipientsFromMention && (
          <span
            data-testid="composer-mention-sync-hint"
            className="text-[10.5px] text-accent-text"
          >
            {t("feed.routedFromMention")}
          </span>
        )}
      </div>

      {busyTargetedMembers.length > 0 && (
        <div
          data-testid="composer-busy-queue-hint"
          className="rounded-lg border border-warning-line bg-warning-subtle/70 px-2.5 py-1.5 text-[11px] text-warning"
        >
          {busyTargetedMembers.length === 1
            ? t("feed.queuedDeliverySingle", {
                members: busyTargetedMembers.map((m) => `@${m.coworker_id}`).join(", "),
                status:
                  busyTargetedMembers[0]?.status === "waiting_input"
                    ? t("feed.memberStatusWaiting")
                    : t("feed.memberStatusRunning"),
              })
            : t("feed.queuedDeliveryMulti", {
                members: busyTargetedMembers.map((m) => `@${m.coworker_id}`).join(", "),
              })}
        </div>
      )}

      {dragActive && (
        <div className="rounded-lg border border-dashed border-accent-line bg-accent-subtle/60 px-2.5 py-1 text-[11px] font-medium text-accent-text">
          {t("feed.dropImagesHint")}
        </div>
      )}

      <ComposerAttachmentBar
        images={attachedImages as ComposerImageDraft[]}
        files={attachedFiles as ComposerFileDraft[]}
        disabled={sending}
        onRemoveImage={onRemoveAttachedImage ?? NOOP}
        onRemoveFile={onRemoveAttachedFile ?? NOOP}
      />

      <input
        ref={imageInputRef}
        type="file"
        data-testid="feed-image-input"
        accept={ALLOWED_IMAGE_MIMES.join(",")}
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onAddImageFiles?.(e.target.files);
          }
          e.target.value = "";
        }}
      />

      {/* Input & Send */}
      <div className="relative flex items-end gap-1.5 sm:gap-2">
        {mentionPopoverOpen && mentionMenu && (
          <RoomFeedMentionPopover
            data={mentionMenu}
            activeIndex={mentionActiveIndex}
            t={t}
            onActiveIndexChange={setMentionActiveIndex}
            onSelect={handleSelectMention}
          />
        )}

        {filePickerOpen && primaryPath && client && machineId && !isArchived && !writesDisabled && (
          <FeedFilePickerPopover
            client={client}
            machineId={machineId}
            projectPath={primaryPath}
            attachedPaths={attachedFilePathSet}
            onSelect={onAddProjectFile ?? NOOP}
            onClose={onCloseFilePicker ?? NOOP}
          />
        )}

        <button
          type="button"
          data-testid="feed-attach-image-btn"
          disabled={
            isArchived ||
            writesDisabled ||
            sending ||
            processingImages ||
            attachedImages.length >= MAX_PROMPT_IMAGES
          }
          onClick={() => imageInputRef?.current?.click()}
          title={t("chat.view.attachImageCount", {
            count: attachedImages.length,
            max: MAX_PROMPT_IMAGES,
          })}
          aria-label={t("chat.view.attachImageAria")}
          className="h-9 w-8 sm:w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-line bg-surface-subtle hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40 transition"
        >
          {processingImages ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <ImagePlus className="h-4 w-4" />
          )}
        </button>

        <button
          type="button"
          data-testid="feed-attach-file-btn"
          disabled={
            !primaryPath ||
            isArchived ||
            writesDisabled ||
            sending ||
            attachedFiles.length >= MAX_PROMPT_FILES
          }
          onClick={onToggleFilePicker}
          title={
            !primaryPath
              ? t("feed.attachFileNoWorkspace")
              : t("chat.view.mentionFileCount", {
                  count: attachedFiles.length,
                  max: MAX_PROMPT_FILES,
                })
          }
          aria-label={t("chat.view.attachFileAria")}
          className={`h-9 w-8 sm:w-9 shrink-0 inline-flex items-center justify-center rounded-xl border text-fg-muted hover:text-fg disabled:opacity-40 transition ${
            filePickerOpen
              ? "border-accent-line bg-accent-subtle text-accent-text"
              : "border-line bg-surface-subtle hover:bg-hover"
          }`}
        >
          <AtSign className="h-4 w-4" />
        </button>

        <textarea
          ref={textareaRef}
          aria-label={t("feed.inputAria")}
          disabled={isArchived || writesDisabled || sending}
          value={draftBody}
          onChange={(e) => {
            const val = e.target.value;
            onDraftBodyChange(val);
            refreshMentionAtCursor(val, e.target.selectionStart);
          }}
          onClick={(e) => {
            refreshMentionAtCursor(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
          onKeyUp={(e) => {
            if (e.key === "Escape" || e.key === "ArrowDown" || e.key === "ArrowUp") return;
            refreshMentionAtCursor(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
          onPaste={(e) => {
            if (isArchived || writesDisabled || sending) return;
            const pasted = Array.from(e.clipboardData?.files ?? []).filter((f) =>
              f.type.startsWith("image/")
            );
            if (pasted.length > 0) {
              e.preventDefault();
              onAddImageFiles?.(pasted);
            }
          }}
          onCompositionStart={composerKeyboard.onCompositionStart}
          onCompositionEnd={composerKeyboard.onCompositionEnd}
          onBlur={(e) => {
            composerKeyboard.onBlur(e);
            setMentionToken(null);
          }}
          onKeyDown={handleTextareaKeyDown}
          rows={2}
          placeholder={
            isArchived ? t("feed.placeholderArchived") : t("feed.placeholderActive")
          }
          className="flex-1 min-w-0 rounded-xl border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-none disabled:opacity-60"
        />
        <button
          type="button"
          disabled={isArchived || writesDisabled || sending || processingImages || !canSend}
          onClick={onSend}
          title={t("feed.sendTitle")}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent hover:bg-accent-hover px-3.5 py-2 text-xs font-medium text-accent-fg disabled:opacity-50 transition shrink-0"
        >
          {sending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Send className="h-3.5 w-3.5" />
          )}
          <span>{t("common.send")}</span>
        </button>
      </div>
    </div>
  );
}
