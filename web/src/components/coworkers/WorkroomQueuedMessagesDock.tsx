import React, { useEffect, useRef } from "react";
import {
  Check,
  FileCode2,
  Image as ImageIcon,
  ListOrdered,
  Loader2,
  Pencil,
  Star,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import type { WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { formatRecipientBadge } from "./roomFeedHelpers.js";
import {
  formatInterruptTargetsLabel,
  summarizeQueuedMessageAttachments,
  type WorkroomQueuedMessageItem,
} from "./workroomQueuedMessages.js";
import type { WorkroomWithdrawNotice } from "./useWorkroomQueuedMessageActions.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface WorkroomQueuedMessagesDockProps {
  workroom: WorkroomSummary;
  items: ReadonlyArray<WorkroomQueuedMessageItem>;
  editingMessageId: number | null;
  editingDraft: string;
  busyIds: ReadonlySet<number>;
  dockError: string;
  withdrawNotice: WorkroomWithdrawNotice | null;
  interruptConfirmItem: WorkroomQueuedMessageItem | null;
  interruptBusy: boolean;
  writesDisabled: boolean;
  isMobile?: boolean;
  t: TranslateFn;
  onEditingDraftChange: (value: string) => void;
  onStartEdit: (msg: WorkroomMessage) => void;
  onCancelEdit: () => void;
  onSaveEdit: (msg: WorkroomMessage) => void;
  onWithdraw: (msg: WorkroomMessage) => void;
  onRequestInterrupt: (item: WorkroomQueuedMessageItem) => void;
  onCancelInterrupt: () => void;
  onConfirmInterrupt: () => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
  onLoadWithdrawnIntoDraft: () => void;
}

export function WorkroomQueuedMessagesDock({
  workroom,
  items,
  editingMessageId,
  editingDraft,
  busyIds,
  dockError,
  withdrawNotice,
  interruptConfirmItem,
  interruptBusy,
  writesDisabled,
  isMobile = false,
  t,
  onEditingDraftChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onWithdraw,
  onRequestInterrupt,
  onCancelInterrupt,
  onConfirmInterrupt,
  onDismissError,
  onDismissNotice,
  onLoadWithdrawnIntoDraft,
}: WorkroomQueuedMessagesDockProps) {
  const scrollListRef = useRef<HTMLDivElement | null>(null);
  const editingItemRef = useRef<HTMLDivElement | null>(null);
  const editInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (editingMessageId === null) return;
    const rafId = requestAnimationFrame(() => {
      const el = editInputRef.current;
      if (el) {
        try {
          el.focus({ preventScroll: true });
        } catch {
          el.focus();
        }
        const len = el.value.length;
        try {
          el.setSelectionRange(len, len);
        } catch {
          // ignore unsupported environments
        }
      }
      const itemEl = editingItemRef.current;
      const listEl = scrollListRef.current;
      if (itemEl && listEl) {
        const itemRect = itemEl.getBoundingClientRect();
        const listRect = listEl.getBoundingClientRect();
        if (itemRect.bottom > listRect.bottom) {
          listEl.scrollTop += itemRect.bottom - listRect.bottom;
        } else if (itemRect.top < listRect.top) {
          listEl.scrollTop -= listRect.top - itemRect.top;
        }
      } else if (itemEl && typeof itemEl.scrollIntoView === "function") {
        itemEl.scrollIntoView({ block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [editingMessageId]);

  if (items.length === 0 && !withdrawNotice && !dockError) {
    return null;
  }

  const interruptSpec = interruptConfirmItem
    ? buildWorkroomConfirmation(
        {
          kind: "interrupt_deliver_queued",
          targetLabels: formatInterruptTargetsLabel(interruptConfirmItem.busyMembers),
        },
        t
      )
    : null;

  return (
    <div
      className={`border-t border-line-subtle bg-surface flex flex-col gap-1.5 ${
        isMobile ? "px-2.5 pt-1.5 pb-0.5" : "px-3 pt-2 pb-0.5"
      }`}
    >
      {dockError && (
        <div
          role="alert"
          data-testid="workroom-queued-dock-error"
          className="flex items-center justify-between gap-2 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger"
        >
          <span className="min-w-0 break-words">{dockError}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t("feed.queuedDock.dismissNoticeAria")}
            className="h-5 w-5 shrink-0 inline-flex items-center justify-center rounded hover:bg-danger/10"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {withdrawNotice && (
        <div
          role="status"
          data-testid="workroom-withdraw-notice"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info-line bg-info-subtle px-2.5 py-1.5 text-[11px] text-info"
        >
          <span className="min-w-0">
            {withdrawNotice.mode === "refilled"
              ? t("feed.queuedDock.withdrawnRefilled")
              : withdrawNotice.mode === "preserved"
                ? t("feed.queuedDock.withdrawnPreserved")
                : t("feed.queuedDock.withdrawnEmpty")}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {withdrawNotice.mode === "preserved" && withdrawNotice.text.trim().length > 0 && (
              <button
                type="button"
                data-testid="workroom-withdraw-load-btn"
                onClick={onLoadWithdrawnIntoDraft}
                className="inline-flex items-center gap-1 rounded-md border border-info-line bg-surface hover:bg-hover px-2 py-0.5 text-[11px] font-medium text-info transition"
              >
                <Undo2 className="h-3 w-3" />
                <span>{t("feed.queuedDock.loadIntoInput")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onDismissNotice}
              aria-label={t("feed.queuedDock.dismissNoticeAria")}
              className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-info/10 text-info"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <section
          aria-label={t("feed.queuedDock.aria")}
          data-testid="workroom-queued-dock"
          className="rounded-xl border border-warning-line/70 bg-surface overflow-hidden"
        >
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-line-subtle bg-warning-subtle/45">
            <div className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-warning">
              <ListOrdered className="h-3.5 w-3.5 shrink-0" />
              <span>{t("feed.queuedDock.count", { count: items.length })}</span>
            </div>
          </div>

          <div
            ref={scrollListRef}
            data-testid="workroom-queued-list"
            className="divide-y divide-line-subtle max-h-44 overflow-y-auto"
          >
            {items.map((item, idx) => {
              const { message, canInterrupt } = item;
              const isEditing = editingMessageId === message.id;
              const isBusy = busyIds.has(message.id);
              const actionDisabled = writesDisabled || isBusy;
              const attSummary = summarizeQueuedMessageAttachments(message);
              const hasAttachments =
                attSummary.imageCount > 0 || attSummary.filePaths.length > 0;
              const recipients =
                message.recipients && message.recipients.length > 0
                  ? message.recipients
                  : ["all"];

              return (
                <div
                  key={message.id}
                  ref={isEditing ? editingItemRef : undefined}
                  data-testid={`workroom-queued-item-${message.id}`}
                  className="px-2.5 sm:px-3 py-2 bg-surface hover:bg-hover/60 transition flex flex-col gap-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1 min-w-0">
                        <span className="inline-flex items-center rounded border border-line bg-elevated px-1.5 py-0.5 text-[10px] font-mono text-fg-muted tabular-nums shrink-0">
                          #{idx + 1}
                        </span>
                        {recipients.map((r, rIdx) => {
                          const badge = formatRecipientBadge(r, workroom);
                          return (
                            <span
                              key={`${r}-${rIdx}`}
                              className="inline-flex items-center gap-0.5 rounded border border-line-subtle bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary"
                            >
                              {badge.isLead && (
                                <Star className="h-2.5 w-2.5 text-accent-text fill-current" />
                              )}
                              <span>{badge.label}</span>
                            </span>
                          );
                        })}
                        {Boolean(message.meta?.edited_at) && (
                          <span className="text-[10px] text-fg-muted">
                            ({t("feed.editedBadge")})
                          </span>
                        )}
                      </div>

                      {!isEditing && (
                        <>
                          {message.body_md.trim().length > 0 ? (
                            <p className="text-xs text-fg line-clamp-2 break-words leading-snug">
                              {message.body_md}
                            </p>
                          ) : (
                            <p className="text-xs italic text-fg-muted leading-snug">
                              {t("feed.queuedDock.attachmentOnly")}
                            </p>
                          )}

                          {hasAttachments && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {attSummary.imageCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-1.5 py-0.5 text-[10.5px] text-fg-secondary">
                                  <ImageIcon className="h-3 w-3 text-info shrink-0" />
                                  <span>
                                    {attSummary.imageCount === 1
                                      ? t("feed.queuedDock.oneImage")
                                      : t("feed.queuedDock.manyImages", {
                                          count: attSummary.imageCount,
                                        })}
                                  </span>
                                </span>
                              )}
                              {attSummary.filePaths.map((fp, fpIdx) => (
                                <span
                                  key={`${fp}-${fpIdx}`}
                                  title={`@${fp}`}
                                  className="inline-flex items-center gap-1 rounded-md border border-info-line bg-info-subtle px-1.5 py-0.5 text-[10.5px] font-mono text-info max-w-[180px]"
                                >
                                  <FileCode2 className="h-3 w-3 shrink-0" />
                                  <span className="truncate">@{fp}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    {!isEditing && (
                      <div className="flex items-center gap-1 shrink-0">
                        {canInterrupt && (
                          <button
                            type="button"
                            data-testid={`workroom-queued-interrupt-${message.id}`}
                            disabled={actionDisabled}
                            onClick={() => onRequestInterrupt(item)}
                            title={t("feed.queuedDock.interruptSendTitle")}
                            className={`inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle hover:opacity-90 text-warning font-medium disabled:opacity-40 transition ${
                              isMobile
                                ? "min-h-[30px] px-2 text-[11px]"
                                : "px-2 py-1 text-[11px]"
                            }`}
                          >
                            {isBusy ? (
                              <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                            ) : (
                              <Zap className="h-3 w-3 shrink-0" />
                            )}
                            <span>{t("feed.queuedDock.interruptSend")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`workroom-queued-edit-${message.id}`}
                          disabled={actionDisabled}
                          onClick={() => onStartEdit(message)}
                          aria-label={t("feed.queuedDock.editAria", { id: message.id })}
                          title={t("feed.queuedDock.edit")}
                          className={`inline-flex items-center justify-center rounded-md border border-line bg-elevated hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-40 transition ${
                            isMobile ? "h-8 w-8" : "h-6.5 w-6.5"
                          }`}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          data-testid={`workroom-queued-withdraw-${message.id}`}
                          disabled={actionDisabled}
                          onClick={() => onWithdraw(message)}
                          aria-label={t("feed.queuedDock.withdrawAria", { id: message.id })}
                          title={t("feed.queuedDock.withdraw")}
                          className={`inline-flex items-center justify-center rounded-md border border-line bg-elevated hover:bg-danger-subtle hover:border-danger-line hover:text-danger text-fg-muted disabled:opacity-40 transition ${
                            isMobile ? "h-8 w-8" : "h-6.5 w-6.5"
                          }`}
                        >
                          {isBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <X className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    )}
                  </div>

                  {isEditing && (
                    <div
                      data-testid={`workroom-queued-edit-form-${message.id}`}
                      className="flex flex-col gap-1.5"
                    >
                      <textarea
                        ref={editInputRef}
                        data-testid={`workroom-queued-edit-input-${message.id}`}
                        aria-label={t("feed.queuedDock.editAria", { id: message.id })}
                        value={editingDraft}
                        disabled={isBusy}
                        onChange={(e) => onEditingDraftChange(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === "Escape") {
                            e.preventDefault();
                            onCancelEdit();
                            return;
                          }
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            onSaveEdit(message);
                          }
                        }}
                        rows={2}
                        placeholder={t("feed.queuedDock.editPlaceholder")}
                        className="w-full rounded-lg border border-accent-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none resize-none disabled:opacity-60"
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          data-testid={`workroom-queued-edit-cancel-${message.id}`}
                          disabled={isBusy}
                          onClick={onCancelEdit}
                          className={`inline-flex items-center gap-1 rounded-md border border-line bg-elevated hover:bg-hover font-medium text-fg-secondary disabled:opacity-40 transition ${
                            isMobile ? "min-h-[32px] px-3 text-xs" : "px-2 py-1 text-[11px]"
                          }`}
                        >
                          <span>{t("feed.queuedDock.cancel")}</span>
                        </button>
                        <button
                          type="button"
                          data-testid={`workroom-queued-edit-save-${message.id}`}
                          disabled={
                            isBusy ||
                            (editingDraft.trim().length === 0 && !hasAttachments)
                          }
                          onClick={() => onSaveEdit(message)}
                          className={`inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover font-medium text-accent-fg disabled:opacity-45 transition ${
                            isMobile ? "min-h-[32px] px-3 text-xs" : "px-2.5 py-1 text-[11px]"
                          }`}
                        >
                          {isBusy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Check className="h-3 w-3" />
                          )}
                          <span>{t("feed.queuedDock.save")}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {interruptSpec && (
        <ConfirmActionModal
          open={true}
          title={interruptSpec.title}
          description={interruptSpec.description}
          confirmLabel={interruptSpec.confirmLabel}
          tone={interruptSpec.tone}
          busy={interruptBusy}
          onCancel={onCancelInterrupt}
          onConfirm={onConfirmInterrupt}
        />
      )}
    </div>
  );
}
