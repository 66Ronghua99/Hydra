import React, { useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  Loader2,
  PauseCircle,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { WorkroomSummary } from "@hydra/protocol";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import type { TranslateFn } from "../../i18n/index.js";

export type WorkroomBannerActionKind =
  | "acknowledge"
  | "resume"
  | "archive"
  | "unarchive"
  | "delete";

export interface RoomFeedBannersProps {
  workroom: WorkroomSummary;
  showActionBanner: boolean;
  isArchived: boolean;
  writesDisabled: boolean;
  bannerBusy: WorkroomBannerActionKind | null;
  bannerError: string;
  isMobile?: boolean;
  t: TranslateFn;
  onBannerAction: (kind: WorkroomBannerActionKind) => void;
  onDismissBannerError: () => void;
}

function RoomFeedBannersInner({
  workroom,
  showActionBanner,
  isArchived,
  writesDisabled,
  bannerBusy,
  bannerError,
  isMobile = false,
  t,
  onBannerAction,
  onDismissBannerError,
}: RoomFeedBannersProps) {
  const [detailsSheetOpen, setDetailsSheetOpen] = useState(false);
  const showContinueAction =
    workroom.status === "paused" || workroom.status === "completed";

  const bannerTitle =
    workroom.status === "completed"
      ? t("feed.banner.completedTitle")
      : workroom.pause_reason === "hard_fuse"
        ? t("feed.banner.hardFuseTitle", {
            current: workroom.autonomous_turns_since_owner,
            max: workroom.max_autonomous_turns,
          })
        : workroom.pause_reason === "owner_paused"
          ? t("feed.banner.pausedTitle")
          : workroom.pause_reason === "readonly_mode"
            ? t("feed.banner.readOnlyTitle")
            : t("feed.banner.needsBossTitle");

  const bannerDescription =
    workroom.status === "completed" && workroom.completion_summary
      ? workroom.completion_summary
      : workroom.pause_reason === "hard_fuse"
        ? t("feed.banner.hardFuseDesc")
        : t("feed.banner.defaultDesc");

  const bannerIcon =
    workroom.status === "completed" ? (
      <CheckCircle2 className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-success shrink-0" />
    ) : workroom.pause_reason === "owner_paused" ? (
      <PauseCircle className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-warning shrink-0" />
    ) : (
      <AlertTriangle className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-warning shrink-0" />
    );

  return (
    <>
      {/* Needs-Boss / Completion / Paused Action Banner */}
      {showActionBanner &&
        (isMobile ? (
          <>
            <div
              data-testid="workroom-action-banner"
              className={`h-10 max-h-11 px-2.5 border-b flex items-center justify-between gap-1.5 shrink-0 min-w-0 overflow-hidden ${
                workroom.status === "completed"
                  ? "border-success-line bg-success-subtle"
                  : "border-warning-line bg-warning-subtle"
              }`}
            >
              <button
                type="button"
                data-testid="workroom-action-banner-text"
                onClick={() => setDetailsSheetOpen(true)}
                className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
              >
                {bannerIcon}
                <span
                  className={`text-xs font-semibold truncate ${
                    workroom.status === "completed" ? "text-success" : "text-warning"
                  }`}
                >
                  {bannerTitle}
                </span>
              </button>

              <div className="flex items-center gap-1 shrink-0">
                {workroom.needs_owner_attention && (
                  <button
                    type="button"
                    data-testid="workroom-acknowledge-btn"
                    disabled={bannerBusy !== null || writesDisabled}
                    onClick={() => onBannerAction("acknowledge")}
                    title={t("feed.banner.acknowledgeTitle")}
                    className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] font-medium text-fg disabled:opacity-50 transition"
                  >
                    {bannerBusy === "acknowledge" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Check className="h-3 w-3" />
                    )}
                    <span>{t("feed.banner.acknowledge")}</span>
                  </button>
                )}
                {showContinueAction && (
                  <button
                    type="button"
                    data-testid="workroom-continue-btn"
                    disabled={bannerBusy !== null || writesDisabled}
                    onClick={() => onBannerAction("resume")}
                    className="h-7 inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover px-2 text-[11px] font-medium text-accent-fg disabled:opacity-50 transition"
                  >
                    {bannerBusy === "resume" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Play className="h-3 w-3" />
                    )}
                    <span>{t("feed.banner.continue")}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="workroom-archive-btn"
                  disabled={bannerBusy !== null || writesDisabled}
                  onClick={() => onBannerAction("archive")}
                  aria-label={t("workroom.action.archive")}
                  title={t("workroom.action.archive")}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-line bg-surface hover:bg-hover text-fg-secondary disabled:opacity-50 transition"
                >
                  {bannerBusy === "archive" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Archive className="h-3 w-3" />
                  )}
                </button>
              </div>
            </div>

            <MobileBottomSheet
              open={detailsSheetOpen}
              title={bannerTitle}
              closeAriaLabel={t("common.close")}
              testId="mobile-banner-details-sheet"
              onClose={() => setDetailsSheetOpen(false)}
            >
              <div className="space-y-3">
                <p className="text-xs text-fg-secondary leading-relaxed break-words">
                  {bannerDescription}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {workroom.needs_owner_attention && (
                    <button
                      type="button"
                      disabled={bannerBusy !== null || writesDisabled}
                      onClick={() => {
                        setDetailsSheetOpen(false);
                        onBannerAction("acknowledge");
                      }}
                      className="h-9 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg disabled:opacity-50 transition"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{t("feed.banner.acknowledge")}</span>
                    </button>
                  )}
                  {showContinueAction && (
                    <button
                      type="button"
                      disabled={bannerBusy !== null || writesDisabled}
                      onClick={() => {
                        setDetailsSheetOpen(false);
                        onBannerAction("resume");
                      }}
                      className="h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{t("feed.banner.continue")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={bannerBusy !== null || writesDisabled}
                    onClick={() => {
                      setDetailsSheetOpen(false);
                      onBannerAction("archive");
                    }}
                    className="h-9 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg-secondary disabled:opacity-50 transition"
                  >
                    <Archive className="h-3.5 w-3.5" />
                    <span>{t("workroom.action.archive")}</span>
                  </button>
                </div>
              </div>
            </MobileBottomSheet>
          </>
        ) : (
          <div
            data-testid="workroom-action-banner"
            className={`px-3 sm:px-4 py-2.5 sm:py-3 border-b flex flex-col gap-2 shrink-0 ${
              workroom.status === "completed"
                ? "border-success-line bg-success-subtle"
                : "border-warning-line bg-warning-subtle"
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-start sm:justify-between gap-2.5">
              <div
                data-testid="workroom-action-banner-text"
                className="flex items-start gap-2 min-w-0 sm:min-w-[220px] flex-1"
              >
                <span className="mt-0.5 shrink-0">{bannerIcon}</span>
                <div className="min-w-0 flex-1">
                  <div
                    className={`text-xs font-semibold ${
                      workroom.status === "completed" ? "text-success" : "text-warning"
                    }`}
                  >
                    {bannerTitle}
                  </div>
                  <p
                    className={`text-[11px] text-fg-secondary mt-0.5 break-words ${
                      workroom.status === "completed" && workroom.completion_summary
                        ? "max-h-24 sm:max-h-32 overflow-y-auto leading-relaxed"
                        : ""
                    }`}
                  >
                    {bannerDescription}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {workroom.needs_owner_attention && (
                  <button
                    type="button"
                    data-testid="workroom-acknowledge-btn"
                    disabled={bannerBusy !== null || writesDisabled}
                    onClick={() => onBannerAction("acknowledge")}
                    title={t("feed.banner.acknowledgeTitle")}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1.5 text-xs font-medium text-fg disabled:opacity-50 transition"
                  >
                    {bannerBusy === "acknowledge" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Check className="h-3 w-3" />
                    )}
                    <span>{t("feed.banner.acknowledge")}</span>
                  </button>
                )}
                {showContinueAction && (
                  <button
                    type="button"
                    data-testid="workroom-continue-btn"
                    disabled={bannerBusy !== null || writesDisabled}
                    onClick={() => onBannerAction("resume")}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover px-2.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
                  >
                    {bannerBusy === "resume" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Play className="h-3 w-3" />
                    )}
                    <span>{t("feed.banner.continue")}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="workroom-archive-btn"
                  disabled={bannerBusy !== null || writesDisabled}
                  onClick={() => onBannerAction("archive")}
                  className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1.5 text-xs font-medium text-fg-secondary disabled:opacity-50 transition"
                >
                  {bannerBusy === "archive" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Archive className="h-3 w-3" />
                  )}
                  <span>{t("workroom.action.archive")}</span>
                </button>
              </div>
            </div>
          </div>
        ))}

      {/* Archived Banner with Unarchive & Delete Permanently Actions */}
      {isArchived && (
        <div
          data-testid="workroom-archived-banner"
          className="px-3 sm:px-4 py-2.5 sm:py-3 border-b border-line bg-surface-subtle flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5 shrink-0"
        >
          <div className="flex items-start gap-2 min-w-0 sm:min-w-[200px] flex-1">
            <Archive className="h-4 w-4 text-fg-muted shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-fg">
                {t("feed.banner.archivedTitle")}
              </div>
              <p className="text-[11px] text-fg-muted mt-0.5 break-words">
                {t("feed.banner.archivedDesc")}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0 self-start sm:self-auto">
            <button
              type="button"
              data-testid="workroom-unarchive-btn"
              disabled={bannerBusy !== null || writesDisabled}
              onClick={() => onBannerAction("unarchive")}
              title={t("feed.banner.unarchiveTitle")}
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1.5 text-xs font-medium text-fg disabled:opacity-50 transition"
            >
              {bannerBusy === "unarchive" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
              <span>{t("workroom.action.unarchive")}</span>
            </button>
            <button
              type="button"
              data-testid="workroom-delete-btn"
              disabled={bannerBusy !== null || writesDisabled}
              onClick={() => onBannerAction("delete")}
              title={t("workroom.action.deletePermanentlyTitle")}
              className="inline-flex items-center gap-1 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 px-2.5 py-1.5 text-xs font-semibold text-danger disabled:opacity-50 transition"
            >
              <Trash2 className="h-3 w-3" />
              <span>{t("workroom.action.deletePermanently")}</span>
            </button>
          </div>
        </div>
      )}

      {/* In-place Top Banner Action Error */}
      {bannerError && (
        <div
          role="alert"
          data-testid="workroom-banner-error"
          className="px-4 py-2 border-b border-danger-line bg-danger-subtle flex items-center justify-between gap-2 text-xs text-danger shrink-0"
        >
          <span className="min-w-0 break-words">{bannerError}</span>
          <button
            type="button"
            onClick={onDismissBannerError}
            aria-label={t("feed.banner.dismissErrorAria")}
            className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-hover shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </>
  );
}

export const RoomFeedBanners = React.memo(RoomFeedBannersInner);
