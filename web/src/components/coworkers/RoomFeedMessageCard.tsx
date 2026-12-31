import React, { useMemo, useState } from "react";
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerUpRight,
  FileCode2,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Network,
  Pencil,
  Play,
  RefreshCw,
  Star,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  extractMessageFileReferences,
  type ExtractedFileReference,
  type FileRefMediaKind,
  type ParsedFileLink,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { MarkdownContent } from "../MarkdownContent.js";
import { formatAttachmentBytes } from "../../utils/imageAttachment.js";
import {
  formatRelativeTime,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import { isMessageAddressedToOwner, isOwnerRecipientToken } from "./roomFeedNavigation.js";
import {
  formatRecipientBadge,
  getMessageDeliveryStatus,
  kindBadgeLabel,
  resolveSenderLabel,
} from "./roomFeedHelpers.js";
import {
  formatRosterEventCopy,
  isRosterSystemNoticeMessage,
} from "./workGroupHelpers.js";
import { isEditableQueuedWorkroomMessage } from "./workroomQueuedMessages.js";
import type { Locale, TranslateFn } from "../../i18n/index.js";

const NOOP_OPEN_FILE_LINK = (_link: ParsedFileLink, _preferredWorkspaceId?: string) => {};
const MAX_VISIBLE_FILE_CHIPS = 6;
const EMPTY_FILE_REFS: ReadonlyArray<ExtractedFileReference> = [];

function fileRefChipVisual(kind: FileRefMediaKind): {
  icon: React.ReactNode;
  chipClass: string;
} {
  switch (kind) {
    case "pdf":
      return {
        icon: <FileText className="h-3.5 w-3.5 shrink-0 text-danger" />,
        chipClass:
          "border-danger-line/60 bg-danger-subtle/35 hover:border-danger-line hover:bg-danger-subtle/60 text-fg",
      };
    case "image":
      return {
        icon: <ImageIcon className="h-3.5 w-3.5 shrink-0 text-info" />,
        chipClass:
          "border-info-line/60 bg-info-subtle/35 hover:border-info-line hover:bg-info-subtle/60 text-fg",
      };
    case "video":
      return {
        icon: <Film className="h-3.5 w-3.5 shrink-0 text-accent-text" />,
        chipClass:
          "border-accent-line/60 bg-accent-subtle/35 hover:border-accent-line hover:bg-accent-subtle/60 text-fg",
      };
    case "markdown":
      return {
        icon: <FileCode2 className="h-3.5 w-3.5 shrink-0 text-success" />,
        chipClass:
          "border-success-line/60 bg-success-subtle/35 hover:border-success-line hover:bg-success-subtle/60 text-fg",
      };
    case "code":
      return {
        icon: <FileCode2 className="h-3.5 w-3.5 shrink-0 text-fg-muted" />,
        chipClass:
          "border-line bg-surface-subtle hover:border-accent-line hover:bg-hover text-fg",
      };
    default:
      return {
        icon: <FileText className="h-3.5 w-3.5 shrink-0 text-fg-muted" />,
        chipClass:
          "border-line bg-surface-subtle hover:border-accent-line hover:bg-hover text-fg",
      };
  }
}

interface FeedReferencedFilesBarProps {
  msgId: number;
  bodyMd: string;
  primaryPath: string;
  workspaces: WorkroomSummary["workspaces"];
  t: TranslateFn;
  onOpenFileLink: (link: ParsedFileLink, preferredWorkspaceId?: string) => void;
}

const FeedReferencedFilesBar = React.memo(function FeedReferencedFilesBar({
  msgId,
  bodyMd,
  primaryPath,
  workspaces,
  t,
  onOpenFileLink,
}: FeedReferencedFilesBarProps) {
  const [showAllRefs, setShowAllRefs] = useState(false);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState("");

  const referencedFiles = useMemo(() => {
    if (!bodyMd.trim()) return EMPTY_FILE_REFS;
    return extractMessageFileReferences(bodyMd, primaryPath, {
      allowRelative: Boolean(primaryPath.trim()),
    });
  }, [bodyMd, primaryPath]);

  if (referencedFiles.length === 0) return null;

  const hasRelativeRef = referencedFiles.some(
    (r) => !r.isAbsolute && !r.isExternal && !r.isHomeRelative
  );
  const hiddenCount = Math.max(0, referencedFiles.length - MAX_VISIBLE_FILE_CHIPS);
  const visibleRefs =
    showAllRefs || hiddenCount === 0
      ? referencedFiles
      : referencedFiles.slice(0, MAX_VISIBLE_FILE_CHIPS);
  const showWorkspaceSelect = workspaces.length > 1 && hasRelativeRef;

  return (
    <div
      data-testid={`feed-referenced-files-${msgId}`}
      className="pt-1.5 border-t border-line-subtle/70 flex flex-col gap-1.5 min-w-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-fg-muted">
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span>{t("feed.referencedFilesTitle")}</span>
          <span className="tabular-nums opacity-80">({referencedFiles.length})</span>
        </span>

        {showWorkspaceSelect && (
          <label className="inline-flex items-center gap-1 text-[10.5px] text-fg-muted">
            <span>{t("feed.openInWorkspaceLabel")}</span>
            <select
              aria-label={t("feed.openInWorkspaceAria")}
              data-testid={`feed-file-workspace-select-${msgId}`}
              value={selectedWorkspaceId}
              onChange={(e) => setSelectedWorkspaceId(e.target.value)}
              className="rounded-md border border-line bg-input px-1.5 py-0.5 text-[10.5px] text-fg focus:outline-none focus:border-accent-line max-w-[140px]"
            >
              <option value="">{t("feed.openInWorkspaceAuto")}</option>
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.label || ws.id}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        {visibleRefs.map((ref) => {
          const visual = fileRefChipVisual(ref.mediaKind);
          const isExt = Boolean(ref.isExternal || ref.isAbsolute || ref.isHomeRelative);
          const lineTag =
            ref.link.startLine !== undefined
              ? ref.link.endLine !== undefined && ref.link.endLine > ref.link.startLine
                ? `:L${ref.link.startLine}-L${ref.link.endLine}`
                : `:L${ref.link.startLine}`
              : "";
          return (
            <button
              key={ref.link.path}
              type="button"
              data-testid="feed-file-chip"
              data-file-kind={ref.mediaKind}
              data-file-path={ref.link.path}
              data-file-external={isExt ? "true" : undefined}
              title={`${ref.link.path}${lineTag}`}
              onClick={() => onOpenFileLink(ref.link, selectedWorkspaceId || undefined)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] max-w-full min-w-0 cursor-pointer transition ${visual.chipClass}`}
            >
              {visual.icon}
              <span className="font-mono font-medium truncate min-w-0 max-w-[180px] sm:max-w-[220px]">
                {ref.displayName}
              </span>
              {isExt && (
                <span
                  data-testid="feed-file-external-badge"
                  className="rounded border border-warning-line/70 bg-warning-subtle px-1 py-0.25 text-[9.5px] font-medium text-warning shrink-0"
                >
                  {t("files.externalPathBadge")}
                </span>
              )}
              {lineTag && (
                <span className="font-mono text-[10px] text-accent-text shrink-0 tabular-nums">
                  {lineTag}
                </span>
              )}
              {isExt ? (
                <span className="font-mono text-[10px] text-fg-muted truncate max-w-[180px] hidden sm:inline">
                  {ref.link.path}
                </span>
              ) : (
                ref.dirHint && (
                  <span className="font-mono text-[10px] text-fg-muted truncate max-w-[120px] hidden sm:inline">
                    {ref.dirHint}
                  </span>
                )
              )}
            </button>
          );
        })}

        {hiddenCount > 0 && (
          <button
            type="button"
            data-testid={`feed-referenced-files-toggle-${msgId}`}
            onClick={() => setShowAllRefs((prev) => !prev)}
            className="inline-flex items-center rounded-lg border border-line-subtle bg-canvas hover:bg-hover px-2 py-1 text-[10.5px] font-medium text-fg-muted hover:text-fg transition"
          >
            {showAllRefs
              ? t("feed.referencedFilesLess")
              : t("feed.referencedFilesMore", { count: hiddenCount })}
          </button>
        )}
      </div>
    </div>
  );
});

export interface RoomFeedMessageCardProps {
  msg: WorkroomMessage;
  workroom: WorkroomSummary;
  primaryPath: string;
  isArchived: boolean;
  writesDisabled?: boolean;
  expanded: boolean;
  cycleNumber?: number;
  referencedMsg?: WorkroomMessage;
  isJumpHighlighted: boolean;
  locale: Locale;
  t: TranslateFn;
  onToggleRefreshMarker: (msgId: number) => void;
  onQuoteForward: (msg: WorkroomMessage) => void;
  onEditQueuedMessage?: (msg: WorkroomMessage) => void;
  onWithdrawQueuedMessage?: (msg: WorkroomMessage) => void;
  onJumpToRef?: (refMsgId: number) => void;
  onOpenFileLink?: (link: ParsedFileLink, preferredWorkspaceId?: string) => void;
  registerMessageNode: (msgId: number, node: HTMLElement | null) => void;
}

function RoomFeedMessageCardInner({
  msg,
  workroom,
  primaryPath,
  isArchived,
  writesDisabled = false,
  expanded,
  cycleNumber,
  referencedMsg,
  isJumpHighlighted,
  locale,
  t,
  onToggleRefreshMarker,
  onQuoteForward,
  onEditQueuedMessage,
  onWithdrawQueuedMessage,
  onJumpToRef,
  onOpenFileLink,
  registerMessageNode,
}: RoomFeedMessageCardProps) {
  const safeOpenFileLink = onOpenFileLink ?? NOOP_OPEN_FILE_LINK;
  if (msg.kind === "context_refresh") {
    if (msg.sender_type === "system") {
      const noteText = msg.body_md.trim();
      const hasNote = noteText.length > 0;
      const dividerLabel = t("feed.epoch.divider", {
        num: cycleNumber ?? Math.max(1, workroom.feed_epoch_count ?? 1),
      });
      return (
        <div
          ref={(node) => registerMessageNode(msg.id, node)}
          data-testid={`epoch-divider-${msg.id}`}
          data-workroom-msg-id={msg.id}
          className="hydra-card-contain py-1.5 flex flex-col gap-1.5"
        >
          <div className="flex items-center gap-2.5">
            <div className="h-px flex-1 bg-line-subtle" />
            {hasNote ? (
              <button
                type="button"
                onClick={() => onToggleRefreshMarker(msg.id)}
                aria-expanded={expanded}
                className="inline-flex items-center gap-1.5 rounded-full border border-line-subtle bg-surface-subtle hover:bg-hover px-2.5 py-0.5 text-[11px] font-medium text-fg-secondary transition shrink-0"
              >
                <RefreshCw className="h-3 w-3 text-info shrink-0" />
                <span>{dividerLabel}</span>
                <span className="text-[10px] text-fg-muted font-normal">
                  · {formatRelativeTime(msg.created_at, Date.now(), locale)}
                </span>
                {expanded ? (
                  <ChevronDown className="h-3 w-3 text-fg-muted" />
                ) : (
                  <ChevronRight className="h-3 w-3 text-fg-muted" />
                )}
              </button>
            ) : (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-line-subtle bg-surface-subtle px-2.5 py-0.5 text-[11px] font-medium text-fg-secondary shrink-0">
                <RefreshCw className="h-3 w-3 text-info shrink-0" />
                <span>{dividerLabel}</span>
                <span className="text-[10px] text-fg-muted font-normal">
                  · {formatRelativeTime(msg.created_at, Date.now(), locale)}
                </span>
              </div>
            )}
            <div className="h-px flex-1 bg-line-subtle" />
          </div>
          {hasNote && expanded && (
            <div className="min-w-0 overflow-hidden rounded-xl border border-line-subtle bg-surface-subtle px-3 py-2 text-xs text-fg-secondary [overflow-wrap:anywhere]">
              <MarkdownContent
                markdown={noteText}
                projectPath={primaryPath}
                onOpenFileLink={safeOpenFileLink}
              />
            </div>
          )}
        </div>
      );
    }
    const sender = resolveSenderLabel(msg, workroom, locale);
    return (
      <div
        ref={(node) => registerMessageNode(msg.id, node)}
        data-testid={`context-refresh-marker-${msg.id}`}
        data-workroom-msg-id={msg.id}
        className="hydra-card-contain rounded-xl border border-line-subtle bg-surface-subtle px-3 py-2 flex flex-col gap-1.5"
      >
        <button
          type="button"
          onClick={() => onToggleRefreshMarker(msg.id)}
          aria-expanded={expanded}
          className="flex items-center justify-between gap-2 text-left w-full"
        >
          <div className="flex items-center gap-1.5 min-w-0 text-[11px] font-medium text-fg-secondary">
            <RefreshCw className="h-3 w-3 text-info shrink-0" />
            <span>{t("feed.contextRefreshed")}</span>
            <span className="text-fg-muted font-normal truncate">· {sender.label}</span>
          </div>
          <div className="flex items-center gap-1.5 text-[10.5px] text-fg-muted shrink-0">
            <span>{formatRelativeTime(msg.created_at, Date.now(), locale)}</span>
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </div>
        </button>
        {expanded && (
          <div className="min-w-0 overflow-hidden pt-1.5 border-t border-line-subtle text-xs text-fg-secondary [overflow-wrap:anywhere]">
            <MarkdownContent
              markdown={msg.body_md || t("feed.noHandoffSummary")}
              projectPath={primaryPath}
              onOpenFileLink={safeOpenFileLink}
            />
          </div>
        )}
      </div>
    );
  }

  if (msg.kind === "system_notice" && isRosterSystemNoticeMessage(msg)) {
    const copy = formatRosterEventCopy(msg, t);
    const icon = (() => {
      switch (copy.kind) {
        case "member_left":
          return <UserMinus className="h-3 w-3 text-warning shrink-0" />;
        case "group_imported":
          return <Users className="h-3 w-3 text-accent-text shrink-0" />;
        case "group_synced":
          return <RefreshCw className="h-3 w-3 text-info shrink-0" />;
        case "lead_changed":
          return <Star className="h-3 w-3 text-accent-text fill-current shrink-0" />;
        case "org_updated":
          return <Network className="h-3 w-3 text-accent-text shrink-0" />;
        default:
          return <UserPlus className="h-3 w-3 text-success shrink-0" />;
      }
    })();

    return (
      <div
        ref={(node) => registerMessageNode(msg.id, node)}
        data-testid={`roster-notice-card-${msg.id}`}
        data-workroom-msg-id={msg.id}
        data-roster-event-kind={copy.kind}
        className="hydra-card-contain py-1 flex items-center gap-2.5"
      >
        <div className="h-px flex-1 bg-line-subtle" />
        <div className="inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full border border-line-subtle bg-surface-subtle px-3 py-1 text-[11px] text-fg-secondary max-w-[90%]">
          {icon}
          <span className="font-medium text-fg break-words">{copy.headline}</span>
          {copy.notifiedLead && (
            <span
              data-testid={`roster-notice-notified-lead-${msg.id}`}
              className="inline-flex items-center gap-0.5 rounded-full border border-accent-line/70 bg-accent-subtle/60 px-1.5 py-0.25 text-[10px] font-medium text-accent-text"
            >
              <Star className="h-2.5 w-2.5 fill-current shrink-0" />
              <span>{t("groups.rosterEvent.notifiedLead", { lead: `@${copy.notifiedLead}` })}</span>
            </span>
          )}
          <span className="text-[10px] text-fg-muted">
            · {formatRelativeTime(msg.created_at, Date.now(), locale)}
          </span>
        </div>
        <div className="h-px flex-1 bg-line-subtle" />
      </div>
    );
  }

  const sender = resolveSenderLabel(msg, workroom, locale);
  const senderToken = getCoworkerColorToken(sender.color, msg.sender_id);
  const kindBadge = kindBadgeLabel(msg.kind, locale);
  const deliveryStatus = getMessageDeliveryStatus(msg, workroom, locale);
  const canModifyQueued =
    !isArchived && !writesDisabled && isEditableQueuedWorkroomMessage(msg, workroom);
  const isOwner = msg.sender_type === "owner";
  const isSchedule = msg.sender_type === "schedule";
  const isToOwner = isMessageAddressedToOwner(msg);

  const cardToneClass = isOwner
    ? "border-accent-line bg-accent-subtle/30"
    : isSchedule
      ? "border-info-line border-l-[3px] border-l-info-solid bg-info-subtle/30"
      : isToOwner
        ? msg.kind === "escalation"
          ? "border-warning-line border-l-[3px] border-l-warning-solid bg-warning-subtle/35"
          : msg.kind === "completion"
            ? "border-success-line border-l-[3px] border-l-success-solid bg-success-subtle/35"
            : "border-info-line border-l-[3px] border-l-info-solid bg-info-subtle/30"
        : "border-line bg-surface";

  const jumpHighlightClass = isJumpHighlighted
    ? msg.kind === "escalation"
      ? "ring-2 ring-warning-solid/80 ring-offset-1 ring-offset-canvas"
      : msg.kind === "completion"
        ? "ring-2 ring-success-solid/80 ring-offset-1 ring-offset-canvas"
        : "ring-2 ring-info-solid/80 ring-offset-1 ring-offset-canvas"
    : "";

  const leadToYouToneClass =
    msg.kind === "escalation"
      ? "border-warning-line bg-warning-subtle text-warning"
      : msg.kind === "completion"
        ? "border-success-line bg-success-subtle text-success"
        : "border-info-line bg-info-subtle text-info";

  return (
    <article
      ref={(node) => registerMessageNode(msg.id, node)}
      data-testid={`workroom-message-${msg.id}`}
      data-workroom-msg-id={msg.id}
      data-sender-type={msg.sender_type}
      data-addressed-to-owner={isToOwner ? "true" : undefined}
      className={`hydra-card-contain min-w-0 rounded-xl border p-3.5 flex flex-col gap-2 transition-shadow ${cardToneClass} ${jumpHighlightClass}`}
    >
      {/* From -> To Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {isSchedule ? (
            <>
              <span
                data-testid={`schedule-msg-badge-${msg.id}`}
                title={
                  msg.meta?.cron_expr
                    ? `${msg.meta.cron_expr}${msg.meta.timezone ? ` · ${msg.meta.timezone}` : ""}`
                    : undefined
                }
                className="inline-flex items-center gap-1 rounded-md border border-info-line bg-info-subtle px-2 py-0.5 text-[11px] font-semibold text-info"
              >
                <Clock className="h-3 w-3 shrink-0" />
                <span>{t("schedules.feedBadge", { name: sender.label })}</span>
              </span>
              {msg.meta?.manual_trigger && (
                <span
                  data-testid={`schedule-msg-manual-badge-${msg.id}`}
                  className="inline-flex items-center gap-0.5 rounded-md border border-accent-line bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent-text"
                >
                  <Play className="h-2.5 w-2.5 fill-current shrink-0" />
                  <span>{t("schedules.manualTriggerBadge")}</span>
                </span>
              )}
            </>
          ) : (
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${senderToken.badge}`}
            >
              {sender.isLead && <Star className="h-2.5 w-2.5 fill-current" />}
              <span>{sender.avatar || getCoworkerInitials(sender.label, msg.sender_id)}</span>
              <span>{sender.label}</span>
            </span>
          )}

          <ArrowRight className="h-3 w-3 text-fg-faint shrink-0" />

          <div className="flex flex-wrap items-center gap-1">
            {(msg.recipients && msg.recipients.length > 0 ? msg.recipients : ["all"]).map(
              (r, idx) => {
                const formatted = formatRecipientBadge(r, workroom);
                const isOwnerRecipient = isOwnerRecipientToken(r);
                const ownerPillClass =
                  msg.kind === "escalation"
                    ? "border-warning-line bg-warning-subtle text-warning font-semibold"
                    : msg.kind === "completion"
                      ? "border-success-line bg-success-subtle text-success font-semibold"
                      : "border-info-line bg-info-subtle text-info font-semibold";
                return (
                  <span
                    key={`${r}-${idx}`}
                    data-recipient={isOwnerRecipient ? "owner" : undefined}
                    className={`inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] ${
                      isOwnerRecipient
                        ? ownerPillClass
                        : "border-line-subtle bg-surface-subtle text-fg-secondary"
                    }`}
                  >
                    {formatted.isLead && (
                      <Star className="h-2.5 w-2.5 text-accent-text fill-current" />
                    )}
                    <span>{formatted.label}</span>
                  </span>
                );
              }
            )}
          </div>

          {isToOwner && sender.isLead && (
            <span
              data-testid={`lead-to-owner-badge-${msg.id}`}
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${leadToYouToneClass}`}
            >
              <Star className="h-2.5 w-2.5 fill-current" />
              <span>{t("feed.leadToYou")}</span>
            </span>
          )}

          {kindBadge && (
            <span
              className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${kindBadge.className}`}
            >
              {kindBadge.label}
            </span>
          )}

          {deliveryStatus && (
            <span
              data-testid={`msg-delivery-status-${msg.id}`}
              className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
                deliveryStatus.state === "delivered"
                  ? "border-success-line/60 bg-success-subtle/60 text-success"
                  : deliveryStatus.state === "queued"
                    ? "border-warning-line bg-warning-subtle text-warning"
                    : "border-line bg-elevated text-fg-muted"
              }`}
            >
              {deliveryStatus.label}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="font-mono text-[10px] text-fg-faint">#{msg.id}</span>
          <span className="text-[10.5px] text-fg-muted">
            {formatRelativeTime(msg.created_at, Date.now(), locale)}
          </span>
          {Boolean(msg.meta?.edited_at) && (
            <span
              data-testid={`msg-edited-badge-${msg.id}`}
              className="text-[10px] text-fg-muted"
            >
              ({t("feed.editedBadge")})
            </span>
          )}
          {canModifyQueued && onEditQueuedMessage && (
            <button
              type="button"
              data-testid={`msg-card-edit-${msg.id}`}
              onClick={() => onEditQueuedMessage(msg)}
              aria-label={t("feed.queuedDock.editAria", { id: msg.id })}
              title={t("feed.queuedDock.edit")}
              className="inline-flex items-center gap-0.5 rounded-md border border-line-subtle bg-canvas hover:bg-hover px-1.5 py-0.5 text-[10.5px] text-fg-muted hover:text-fg transition"
            >
              <Pencil className="h-2.5 w-2.5" />
              <span className="hidden sm:inline">{t("feed.queuedDock.edit")}</span>
            </button>
          )}
          {canModifyQueued && onWithdrawQueuedMessage && (
            <button
              type="button"
              data-testid={`msg-card-withdraw-${msg.id}`}
              onClick={() => onWithdrawQueuedMessage(msg)}
              aria-label={t("feed.queuedDock.withdrawAria", { id: msg.id })}
              title={t("feed.queuedDock.withdraw")}
              className="inline-flex items-center gap-0.5 rounded-md border border-line-subtle bg-canvas hover:bg-danger-subtle hover:border-danger-line hover:text-danger px-1.5 py-0.5 text-[10.5px] text-fg-muted transition"
            >
              <X className="h-2.5 w-2.5" />
              <span className="hidden sm:inline">{t("feed.queuedDock.withdraw")}</span>
            </button>
          )}
          {!isArchived && (
            <button
              type="button"
              onClick={() => onQuoteForward(msg)}
              title={t("feed.quoteForwardTitle")}
              className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-canvas hover:bg-hover px-1.5 py-0.5 text-[10.5px] text-fg-muted hover:text-fg transition"
            >
              <CornerUpRight className="h-3 w-3" />
              <span>{t("feed.quoteForward")}</span>
            </button>
          )}
        </div>
      </div>

      {/* Quoted ref_msg_id block */}
      {msg.ref_msg_id !== undefined && msg.ref_msg_id > 0 && (
        <div
          data-testid={`quoted-ref-${msg.id}`}
          role={onJumpToRef ? "button" : undefined}
          tabIndex={onJumpToRef ? 0 : undefined}
          onClick={onJumpToRef ? () => onJumpToRef(msg.ref_msg_id!) : undefined}
          onKeyDown={
            onJumpToRef
              ? (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onJumpToRef(msg.ref_msg_id!);
                  }
                }
              : undefined
          }
          className={`rounded-lg border-l-2 border-accent-line bg-surface-subtle px-2.5 py-1.5 text-[11px] text-fg-muted ${
            onJumpToRef ? "cursor-pointer hover:bg-hover/60 transition" : ""
          }`}
        >
          <div className="font-mono text-[10px] text-fg-secondary">
            Re: #{msg.ref_msg_id}
            {referencedMsg
              ? ` · ${resolveSenderLabel(referencedMsg, workroom, locale).label}`
              : ""}
          </div>
          {referencedMsg && (
            <p className="line-clamp-2 text-fg-muted mt-0.5">{referencedMsg.body_md}</p>
          )}
        </div>
      )}

      {/* Markdown Body */}
      {msg.body_md.trim().length > 0 && (
        <div className="min-w-0 overflow-hidden text-xs text-fg leading-relaxed [overflow-wrap:anywhere]">
          <MarkdownContent
            markdown={msg.body_md}
            projectPath={primaryPath}
            allowRelativeFileLinks={Boolean(primaryPath.trim())}
            onOpenFileLink={safeOpenFileLink}
          />
        </div>
      )}

      {/* Referenced Files Chip Bar (memoized per body_md + primaryPath; skipped on empty / context_refresh) */}
      {msg.body_md.trim().length > 0 && (
        <FeedReferencedFilesBar
          msgId={msg.id}
          bodyMd={msg.body_md}
          primaryPath={primaryPath}
          workspaces={workroom.workspaces}
          t={t}
          onOpenFileLink={safeOpenFileLink}
        />
      )}

      {/* Lightweight Message Attachments (never depends on data_base64) */}
      {msg.attachments && msg.attachments.length > 0 && (
        <div
          data-testid={`workroom-msg-attachments-${msg.id}`}
          aria-label={t("feed.attachmentsAria")}
          className="flex flex-wrap items-center gap-1.5"
        >
          {msg.attachments.map((att, attIdx) => {
            if (att.type === "image") {
              const label = att.name?.trim() || t("feed.attachmentImageFallback");
              const sizeText =
                typeof att.size_bytes === "number" && att.size_bytes > 0
                  ? formatAttachmentBytes(att.size_bytes)
                  : "";
              return (
                <span
                  key={`img-${attIdx}-${label}`}
                  data-testid={`workroom-msg-image-${msg.id}-${attIdx}`}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2 py-1 text-[11px] text-fg-secondary max-w-[240px]"
                  title={sizeText ? `${label} (${sizeText})` : label}
                >
                  <ImageIcon className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                  <span className="truncate font-medium text-fg">{label}</span>
                  {sizeText && (
                    <span className="text-[10px] text-fg-muted tabular-nums shrink-0">
                      {sizeText}
                    </span>
                  )}
                </span>
              );
            }
            if (att.type === "project_file") {
              const lineLabel =
                att.start_line && att.start_line > 0
                  ? att.end_line && att.end_line > att.start_line
                    ? `:L${att.start_line}-L${att.end_line}`
                    : `:L${att.start_line}`
                  : "";
              return (
                <button
                  key={`file-${attIdx}-${att.path}`}
                  type="button"
                  data-testid={`workroom-msg-file-${msg.id}-${attIdx}`}
                  onClick={() =>
                    onOpenFileLink?.({
                      path: att.path,
                      startLine: att.start_line,
                      endLine: att.end_line,
                    })
                  }
                  title={t("feed.openAttachedFileTitle", {
                    path: `${att.path}${lineLabel}`,
                  })}
                  className="inline-flex items-center gap-1 rounded-lg border border-accent-line bg-accent-subtle hover:opacity-90 px-2 py-1 font-mono text-[11px] text-accent-text max-w-[260px] transition"
                >
                  <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    @{att.path}
                    {lineLabel && <span className="opacity-80">{lineLabel}</span>}
                  </span>
                </button>
              );
            }
            return null;
          })}
        </div>
      )}
    </article>
  );
}

export const RoomFeedMessageCard = React.memo(RoomFeedMessageCardInner);
