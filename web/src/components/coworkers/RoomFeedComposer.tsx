import React, { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  AtSign,
  Check,
  ChevronDown,
  ImagePlus,
  Loader2,
  Plus,
  Search,
  Send,
  Star,
  X,
} from "lucide-react";
import type {
  FileTreeEntry,
  HydraClient,
  WorkroomMember,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import { ComposerAttachmentBar } from "../ComposerAttachmentBar.js";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import { useMobileKeyboard } from "../mobile/useMobileKeyboard.js";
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

export function formatMobileRecipientSummary(
  workroom: WorkroomSummary,
  effectiveRecipients: ReadonlyArray<string>,
  t: TranslateFn
): { text: string; includesLead: boolean } {
  if (effectiveRecipients.includes("all")) {
    return {
      text: t("mobile.workroom.recipientSummaryAll", {
        count: workroom.members.length,
      }),
      includesLead: false,
    };
  }
  const clean = effectiveRecipients.filter(Boolean);
  if (clean.length === 0) {
    return {
      text: t("mobile.workroom.recipientSummaryAll", {
        count: workroom.members.length,
      }),
      includesLead: false,
    };
  }
  const first = clean[0]!;
  const isFirstLead = workroom.lead_coworker_id === first;
  const firstLabel = `@${first}`;
  if (clean.length === 1) {
    return { text: firstLabel, includesLead: isFirstLead };
  }
  return {
    text: t("mobile.workroom.recipientSummaryMore", {
      first: firstLabel,
      rest: clean.length - 1,
    }),
    includesLead: isFirstLead,
  };
}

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
  isMobile?: boolean;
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
  isMobile = false,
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
  const imageInputId = `hydra-feed-image-input-${useId()}`;
  const { isKeyboardOpen } = useMobileKeyboard();
  const [recipientSheetOpen, setRecipientSheetOpen] = useState(false);
  const [recipientQuery, setRecipientQuery] = useState("");
  const [actionsSheetOpen, setActionsSheetOpen] = useState(false);

  const canSend =
    hasSendableContent ??
    (draftBody.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0);

  const imageAttachDisabled =
    isArchived ||
    writesDisabled ||
    sending ||
    processingImages ||
    attachedImages.length >= MAX_PROMPT_IMAGES;

  const fileAttachDisabled =
    !primaryPath ||
    isArchived ||
    writesDisabled ||
    sending ||
    attachedFiles.length >= MAX_PROMPT_FILES;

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

  // Reset mobile sheets when switching workrooms
  useEffect(() => {
    setRecipientSheetOpen(false);
    setRecipientQuery("");
    setActionsSheetOpen(false);
  }, [workroom.id]);

  // Auto-grow mobile 1-row textarea cleanly up to 4 lines (~104px)
  useEffect(() => {
    if (!isMobile) return;
    const el = textareaRef?.current;
    if (!el) return;
    el.style.height = "auto";
    const maxPx = 104;
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
  }, [draftBody, isMobile, textareaRef]);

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

  // Sorted members for mobile recipient bottom sheet (Lead first, then sub-leads/assistants/members)
  const sortedMembers = useMemo(() => {
    const roleRank = (m: WorkroomMember): number => {
      if (workroom.lead_coworker_id === m.coworker_id) return 0;
      if (m.role_tag === "sub_lead") return 1;
      if (m.role_tag === "assistant") return 2;
      return 3;
    };
    return [...workroom.members].sort((a, b) => roleRank(a) - roleRank(b));
  }, [workroom.lead_coworker_id, workroom.members]);

  const filteredMobileMembers = useMemo(() => {
    const q = recipientQuery.trim().toLowerCase();
    if (!q) return sortedMembers;
    return sortedMembers.filter(
      (m) =>
        m.coworker_id.toLowerCase().includes(q) ||
        (m.display_name && m.display_name.toLowerCase().includes(q)) ||
        (m.title && m.title.toLowerCase().includes(q))
    );
  }, [recipientQuery, sortedMembers]);

  const mobileRecipientSummary = useMemo(
    () => formatMobileRecipientSummary(workroom, effectiveRecipients, t),
    [workroom, effectiveRecipients, t]
  );

  return (
    <div
      data-testid="room-feed-composer"
      className={`border-t border-line-subtle bg-surface flex flex-col transition ${
        isMobile
          ? `px-2.5 py-1.5 gap-1.5 ${isKeyboardOpen ? "" : "safe-pb"}`
          : "p-3 gap-2"
      } ${dragActive ? "ring-2 ring-inset ring-accent bg-accent-subtle" : ""}`}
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
        <div className="flex items-center justify-between gap-2 rounded-lg border border-accent-line bg-accent-subtle/40 px-2.5 py-1 text-[11px]">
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

      {/* Recipient Selector: Constant single-row trigger on Mobile vs wrap pills on Desktop */}
      {isMobile ? (
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            disabled={isArchived}
            data-testid="mobile-recipient-trigger"
            aria-label={t("mobile.workroom.recipientTriggerAria")}
            onClick={() => {
              setRecipientQuery("");
              setRecipientSheetOpen(true);
            }}
            className="h-8 max-h-9 flex-1 min-w-0 inline-flex items-center justify-between gap-1.5 rounded-lg border border-line-subtle bg-surface-subtle hover:bg-hover px-2.5 text-xs text-fg disabled:opacity-50 transition"
          >
            <span className="inline-flex items-center gap-1 min-w-0">
              <span className="text-[11px] font-medium text-fg-muted shrink-0">
                {t("feed.toLabel")}
              </span>
              {mobileRecipientSummary.includesLead && (
                <Star className="h-3 w-3 text-accent-text fill-current shrink-0" />
              )}
              <span className="font-mono text-xs font-medium text-accent-text truncate">
                {mobileRecipientSummary.text}
              </span>
            </span>
            <span className="inline-flex items-center gap-1 shrink-0 text-fg-muted">
              {recipientsFromMention && (
                <span
                  data-testid="composer-mention-sync-hint"
                  className="text-[10px] text-accent-text"
                >
                  @
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5" />
            </span>
          </button>
        </div>
      ) : (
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
      )}

      {busyTargetedMembers.length > 0 && !isKeyboardOpen && (
        <div
          data-testid="composer-busy-queue-hint"
          className="rounded-lg border border-warning-line bg-warning-subtle/70 px-2.5 py-1 text-[11px] text-warning truncate"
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
        compact={isMobile}
        onRemoveImage={onRemoveAttachedImage ?? NOOP}
        onRemoveFile={onRemoveAttachedFile ?? NOOP}
      />

      {/* iOS WebKit Safe File Input: ALWAYS sr-only (NEVER display:none / hidden) */}
      <input
        id={imageInputId}
        ref={imageInputRef}
        type="file"
        data-testid="feed-image-input"
        accept={ALLOWED_IMAGE_MIMES.join(",")}
        multiple
        disabled={imageAttachDisabled}
        aria-hidden="true"
        tabIndex={-1}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onAddImageFiles?.(e.target.files);
            setActionsSheetOpen(false);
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

        {isMobile ? (
          <button
            type="button"
            data-testid="mobile-composer-plus-btn"
            disabled={isArchived || writesDisabled || sending}
            onClick={() => setActionsSheetOpen(true)}
            aria-label={t("mobile.workroom.moreActionsAria")}
            title={t("mobile.workroom.moreActionsAria")}
            className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full border border-line bg-surface-subtle hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            {processingImages ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" />
            ) : (
              <Plus className="h-5 w-5" />
            )}
          </button>
        ) : (
          <>
            <label
              htmlFor={imageAttachDisabled ? undefined : imageInputId}
              role="button"
              tabIndex={imageAttachDisabled ? -1 : 0}
              data-testid="feed-attach-image-btn"
              aria-disabled={imageAttachDisabled || undefined}
              title={t("chat.view.attachImageCount", {
                count: attachedImages.length,
                max: MAX_PROMPT_IMAGES,
              })}
              aria-label={t("chat.view.attachImageAria")}
              onClick={(e) => {
                if (imageAttachDisabled) e.preventDefault();
              }}
              onKeyDown={(e) => {
                if (!imageAttachDisabled && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  imageInputRef?.current?.click();
                }
              }}
              className={`h-9 w-8 sm:w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-line bg-surface-subtle text-fg-muted transition ${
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

            <button
              type="button"
              data-testid="feed-attach-file-btn"
              disabled={fileAttachDisabled}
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
          </>
        )}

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
          rows={isMobile ? 1 : 2}
          placeholder={
            isArchived
              ? t("feed.placeholderArchived")
              : isMobile
                ? t("mobile.workroom.composerPlaceholder")
                : t("feed.placeholderActive")
          }
          className={
            isMobile
              ? "flex-1 min-w-0 min-h-[40px] max-h-[104px] overflow-y-auto rounded-2xl border border-line bg-input px-3 py-2 text-[16px] leading-snug text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-none disabled:opacity-60"
              : "flex-1 min-w-0 rounded-xl border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-none disabled:opacity-60"
          }
        />

        {isMobile ? (
          <button
            type="button"
            data-testid="feed-send-btn"
            aria-label={t("common.send")}
            disabled={isArchived || writesDisabled || sending || processingImages || !canSend}
            onClick={onSend}
            title={t("feed.sendTitle")}
            className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full bg-accent hover:bg-accent-hover text-accent-fg disabled:opacity-45 transition"
          >
            {sending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
          </button>
        ) : (
          <button
            type="button"
            data-testid="feed-send-btn"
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
        )}
      </div>

      {/* Mobile Recipient Selector Bottom Sheet */}
      {isMobile && (
        <MobileBottomSheet
          open={recipientSheetOpen}
          title={t("mobile.workroom.recipientSheetTitle")}
          closeAriaLabel={t("common.close")}
          testId="mobile-recipient-sheet"
          onClose={() => setRecipientSheetOpen(false)}
          headerExtra={
            <button
              type="button"
              onClick={() => setRecipientSheetOpen(false)}
              className="h-7 px-2.5 rounded-lg bg-accent text-accent-fg text-xs font-semibold"
            >
              {t("mobile.workroom.doneBtn")}
            </button>
          }
        >
          <div className="space-y-3">
            {workroom.members.length > 5 && (
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-fg-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  data-testid="mobile-recipient-search"
                  value={recipientQuery}
                  onChange={(e) => setRecipientQuery(e.target.value)}
                  placeholder={t("mobile.workroom.recipientSearchPlaceholder")}
                  className="w-full rounded-xl border border-line bg-input pl-8 pr-3 py-2 text-[16px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                />
              </div>
            )}

            {/* Quick picks: @lead and @all */}
            <div className="flex flex-wrap gap-2">
              {workroom.lead_coworker_id && (
                <button
                  type="button"
                  data-testid="mobile-recipient-quick-lead"
                  onClick={() => onToggleRecipient(workroom.lead_coworker_id!)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                    effectiveRecipients.includes(workroom.lead_coworker_id) &&
                    !effectiveRecipients.includes("all")
                      ? "border-accent-line bg-accent-subtle text-accent-text"
                      : "border-line bg-surface-subtle text-fg-secondary"
                  }`}
                >
                  <Star className="h-3 w-3 fill-current" />
                  <span>
                    {t("mobile.workroom.recipientQuickLead", {
                      id: workroom.lead_coworker_id,
                    })}
                  </span>
                </button>
              )}
              <button
                type="button"
                data-testid="mobile-recipient-quick-all"
                onClick={() => onToggleRecipient("all")}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                  effectiveRecipients.includes("all")
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line bg-surface-subtle text-fg-secondary"
                }`}
              >
                <span>
                  {t("mobile.workroom.recipientQuickAll", {
                    count: workroom.members.length,
                  })}
                </span>
              </button>
            </div>

            {/* Full Member List */}
            {filteredMobileMembers.length === 0 ? (
              <p className="py-4 text-center text-xs text-fg-muted">
                {t("mobile.workroom.recipientEmptyFilter")}
              </p>
            ) : (
              <div className="space-y-1">
                {filteredMobileMembers.map((m) => {
                  const isLead = workroom.lead_coworker_id === m.coworker_id;
                  const selected =
                    effectiveRecipients.includes("all") ||
                    effectiveRecipients.includes(m.coworker_id);
                  const statusDotClass =
                    m.status === "running"
                      ? "bg-info-solid"
                      : m.status === "waiting_input"
                        ? "bg-warning-solid"
                        : "bg-fg-faint";
                  return (
                    <button
                      key={m.coworker_id}
                      type="button"
                      data-testid={`mobile-recipient-option-${m.coworker_id}`}
                      onClick={() => onToggleRecipient(m.coworker_id)}
                      className={`w-full flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                        selected
                          ? "border-accent-line bg-accent-subtle/50"
                          : "border-line-subtle bg-surface-subtle hover:bg-hover"
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={`h-2 w-2 rounded-full shrink-0 ${statusDotClass}`} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {isLead && (
                              <Star className="h-3 w-3 text-accent-text fill-current shrink-0" />
                            )}
                            <span className="font-mono text-xs font-semibold text-fg truncate">
                              @{m.coworker_id}
                            </span>
                            {m.display_name && m.display_name !== m.coworker_id && (
                              <span className="text-[11px] text-fg-muted truncate">
                                {m.display_name}
                              </span>
                            )}
                          </div>
                          {m.title && (
                            <div className="text-[10.5px] text-fg-muted truncate">{m.title}</div>
                          )}
                        </div>
                      </div>
                      <span
                        className={`h-5 w-5 rounded-full border inline-flex items-center justify-center shrink-0 ${
                          selected
                            ? "border-accent bg-accent text-accent-fg"
                            : "border-line bg-surface text-transparent"
                        }`}
                      >
                        <Check className="h-3 w-3" />
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </MobileBottomSheet>
      )}

      {/* Mobile Composer `+` Attachment Actions Bottom Sheet */}
      {isMobile && (
        <MobileBottomSheet
          open={actionsSheetOpen}
          title={t("mobile.workroom.actionsSheetTitle")}
          closeAriaLabel={t("common.close")}
          testId="mobile-composer-actions-sheet"
          onClose={() => setActionsSheetOpen(false)}
        >
          <div className="space-y-2">
            {/* Direct native <label htmlFor> so iOS Safari opens photo picker with zero programmatic .click() */}
            <label
              htmlFor={imageAttachDisabled ? undefined : imageInputId}
              data-testid="mobile-attach-image-label"
              aria-disabled={imageAttachDisabled || undefined}
              onClick={(e) => {
                if (imageAttachDisabled) e.preventDefault();
              }}
              className={`w-full flex items-center gap-3 rounded-xl border border-line bg-surface-subtle px-3.5 py-3 text-left transition ${
                imageAttachDisabled
                  ? "opacity-45 cursor-not-allowed"
                  : "cursor-pointer hover:bg-hover active:bg-active"
              }`}
            >
              <span className="h-9 w-9 rounded-lg border border-line bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                <ImagePlus className="h-4.5 w-4.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-fg">
                  {t("mobile.workroom.attachImageAction")}
                </span>
                <span className="block text-[11px] text-fg-muted truncate">
                  {t("mobile.workroom.attachImageHint", {
                    count: attachedImages.length,
                    max: MAX_PROMPT_IMAGES,
                  })}
                </span>
              </span>
            </label>

            <button
              type="button"
              data-testid="mobile-attach-file-btn"
              disabled={fileAttachDisabled}
              onClick={() => {
                setActionsSheetOpen(false);
                onToggleFilePicker?.();
              }}
              className="w-full flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover active:bg-active disabled:opacity-45 px-3.5 py-3 text-left transition"
            >
              <span className="h-9 w-9 rounded-lg border border-line bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                <AtSign className="h-4.5 w-4.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-fg">
                  {t("mobile.workroom.attachFileAction")}
                </span>
                <span className="block text-[11px] text-fg-muted truncate">
                  {!primaryPath
                    ? t("feed.attachFileNoWorkspace")
                    : t("mobile.workroom.attachFileHint", {
                        count: attachedFiles.length,
                        max: MAX_PROMPT_FILES,
                      })}
                </span>
              </span>
            </button>
          </div>
        </MobileBottomSheet>
      )}
    </div>
  );
}
