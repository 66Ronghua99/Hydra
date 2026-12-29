import React from "react";
import { AtSign, Check, ChevronDown, ImagePlus, Loader2, Search, Star } from "lucide-react";
import type { WorkroomMember, WorkroomSummary } from "@hydra/protocol";
import { DirectImageFileInput } from "../DirectImageFileInput.js";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import { MAX_PROMPT_FILES, MAX_PROMPT_IMAGES } from "../../utils/imageAttachment.js";
import type { TranslateFn } from "../../i18n/index.js";

export function renderRoomFeedComposerRecipients(opts: {
  t: TranslateFn;
  workroom: WorkroomSummary;
  isMobile: boolean;
  isArchived: boolean;
  isKeyboardOpen: boolean;
  effectiveRecipients: ReadonlyArray<string>;
  recipientsFromMention: boolean;
  mobileRecipientSummary: { text: string; includesLead: boolean };
  busyTargetedMembers: ReadonlyArray<WorkroomMember>;
  onOpenMobileRecipientSheet: () => void;
  onToggleRecipient: (id: string) => void;
}) {
  const {
    t,
    workroom,
    isMobile,
    isArchived,
    isKeyboardOpen,
    effectiveRecipients,
    recipientsFromMention,
    mobileRecipientSummary,
    busyTargetedMembers,
    onOpenMobileRecipientSheet,
    onToggleRecipient,
  } = opts;

  return (
    <>
      {isMobile ? (
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            disabled={isArchived}
            data-testid="mobile-recipient-trigger"
            aria-label={t("mobile.workroom.recipientTriggerAria")}
            onClick={onOpenMobileRecipientSheet}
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
    </>
  );
}

export function renderRoomFeedComposerMobileSheets(opts: {
  t: TranslateFn;
  workroom: WorkroomSummary;
  primaryPath: string;
  imageInputRef?: React.RefObject<HTMLInputElement | null>;
  imageAttachDisabled: boolean;
  processingImages?: boolean;
  fileAttachDisabled: boolean;
  attachedImagesCount: number;
  attachedFilesCount: number;
  effectiveRecipients: ReadonlyArray<string>;
  recipientSheetOpen: boolean;
  recipientQuery: string;
  filteredMobileMembers: ReadonlyArray<WorkroomMember>;
  actionsSheetOpen: boolean;
  onCloseRecipientSheet: () => void;
  onRecipientQueryChange: (q: string) => void;
  onToggleRecipient: (id: string) => void;
  onCloseActionsSheet: () => void;
  onSelectImageFiles: (files: File[]) => void;
  onOpenFilePicker: () => void;
}) {
  const {
    t,
    workroom,
    primaryPath,
    imageInputRef,
    imageAttachDisabled,
    processingImages = false,
    fileAttachDisabled,
    attachedImagesCount,
    attachedFilesCount,
    effectiveRecipients,
    recipientSheetOpen,
    recipientQuery,
    filteredMobileMembers,
    actionsSheetOpen,
    onCloseRecipientSheet,
    onRecipientQueryChange,
    onToggleRecipient,
    onCloseActionsSheet,
    onSelectImageFiles,
    onOpenFilePicker,
  } = opts;

  return (
    <>
      <MobileBottomSheet
        open={recipientSheetOpen}
        title={t("mobile.workroom.recipientSheetTitle")}
        closeAriaLabel={t("common.close")}
        testId="mobile-recipient-sheet"
        onClose={onCloseRecipientSheet}
        headerExtra={
          <button
            type="button"
            onClick={onCloseRecipientSheet}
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
                onChange={(e) => onRecipientQueryChange(e.target.value)}
                placeholder={t("mobile.workroom.recipientSearchPlaceholder")}
                className="w-full rounded-xl border border-line bg-input pl-8 pr-3 py-2 text-[16px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
              />
            </div>
          )}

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
                  {t("mobile.workroom.recipientQuickLead", { id: workroom.lead_coworker_id })}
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
                {t("mobile.workroom.recipientQuickAll", { count: workroom.members.length })}
              </span>
            </button>
          </div>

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

      <MobileBottomSheet
        open={actionsSheetOpen}
        title={t("mobile.workroom.actionsSheetTitle")}
        closeAriaLabel={t("common.close")}
        testId="mobile-composer-actions-sheet"
        onClose={onCloseActionsSheet}
      >
        <div className="space-y-2">
          <DirectImageFileInput
            disabled={imageAttachDisabled}
            ariaLabel={t("mobile.workroom.attachImageAction")}
            containerTestId="mobile-attach-image-label"
            inputTestId="feed-image-input"
            inputRef={imageInputRef}
            onFilesSelected={(files) => {
              onSelectImageFiles(files);
              onCloseActionsSheet();
            }}
            className={`w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle px-3.5 py-3 text-left transition ${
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
                    {t("mobile.workroom.attachImageAction")}
                  </span>
                  <span className="block text-[11px] text-fg-muted truncate">
                    {pickerPending
                      ? t("chat.composer.openingPhotoPicker")
                      : t("mobile.workroom.attachImageHint", {
                          count: attachedImagesCount,
                          max: MAX_PROMPT_IMAGES,
                        })}
                  </span>
                </span>
              </>
            )}
          </DirectImageFileInput>

          <button
            type="button"
            data-testid="mobile-attach-file-btn"
            disabled={fileAttachDisabled}
            onClick={() => {
              onCloseActionsSheet();
              onOpenFilePicker();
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
                      count: attachedFilesCount,
                      max: MAX_PROMPT_FILES,
                    })}
              </span>
            </span>
          </button>
        </div>
      </MobileBottomSheet>
    </>
  );
}
