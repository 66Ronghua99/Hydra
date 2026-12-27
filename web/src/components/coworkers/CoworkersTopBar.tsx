import React from "react";
import { Loader2, Menu, Plus, RefreshCw, ShieldAlert, UserPlus, Users } from "lucide-react";
import type { CoworkersSubView } from "../../lib/workroomState.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface CoworkersTopBarProps {
  t: TranslateFn;
  subView: CoworkersSubView;
  onSubViewChange: (next: CoworkersSubView) => void;
  isMobileImmersive: boolean;
  hasMeasuredContainer: boolean;
  isWorkroomMobileImmersive: boolean;
  showMobileWorkroomsListOnly: boolean;
  showLeftDrawerTrigger: boolean;
  onOpenLeftDrawer: () => void;
  needsBossCount: number;
  runningDraftCount: number;
  failedDraftCount: number;
  untrustedCoworkerCount: number;
  pendingMemoryReviewCount: number;
  loading: boolean;
  isOnline: boolean;
  writesDisabled: boolean;
  isCompactMobile: boolean;
  onRefresh: () => void;
  onOpenNewWorkroom: () => void;
  onOpenRecruit: () => void;
}

export function renderCoworkersTopBar({
  t,
  subView,
  onSubViewChange,
  isMobileImmersive,
  hasMeasuredContainer,
  isWorkroomMobileImmersive,
  showMobileWorkroomsListOnly,
  showLeftDrawerTrigger,
  onOpenLeftDrawer,
  needsBossCount,
  runningDraftCount,
  failedDraftCount,
  untrustedCoworkerCount,
  pendingMemoryReviewCount,
  loading,
  isOnline,
  writesDisabled,
  isCompactMobile,
  onRefresh,
  onOpenNewWorkroom,
  onOpenRecruit,
}: CoworkersTopBarProps) {
  return (
    <header
      data-testid="coworkers-top-bar"
      className={`shrink-0 border-b border-line-subtle bg-surface-subtle px-2.5 sm:px-3 py-1.5 flex-nowrap items-center justify-between gap-1.5 ${
        isMobileImmersive
          ? hasMeasuredContainer || isWorkroomMobileImmersive
            ? "hidden"
            : "hidden lg:flex"
          : "flex"
      }`}
    >
      <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
        {subView === "workrooms" &&
          !showMobileWorkroomsListOnly &&
          (!hasMeasuredContainer || showLeftDrawerTrigger) && (
            <button
              type="button"
              onClick={onOpenLeftDrawer}
              aria-label={t("coworkers.openWorkroomsDrawerAria")}
              data-testid="mobile-workrooms-drawer-btn"
              className={`relative ${
                hasMeasuredContainer ? "inline-flex" : "md:hidden inline-flex"
              } h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-fg-secondary hover:bg-hover transition`}
            >
              <Menu className="h-4 w-4" />
              {needsBossCount > 0 && (
                <span
                  data-testid="mobile-workrooms-needs-boss-badge"
                  className="absolute -top-1 -right-1 min-w-[14px] h-3.5 rounded-full bg-warning-solid px-1 text-[9px] font-bold text-fg dark:text-canvas flex items-center justify-center tabular-nums"
                >
                  {needsBossCount > 9 ? "9+" : needsBossCount}
                </span>
              )}
            </button>
          )}
        <Users className="hidden md:block h-4 w-4 text-accent-text shrink-0" />
        <h1 className="sr-only md:not-sr-only text-sm font-semibold text-fg truncate">
          {t("coworkers.title")}
        </h1>

        <div
          role="tablist"
          aria-label={t("coworkers.sectionsAria")}
          className="inline-flex items-center rounded-lg border border-line-subtle bg-canvas p-0.5 min-w-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === "workrooms"}
            data-testid="coworkers-tab-workrooms"
            onClick={() => onSubViewChange("workrooms")}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 text-xs font-medium transition ${
              subView === "workrooms"
                ? "bg-surface text-fg shadow-xs"
                : "text-fg-muted hover:text-fg-secondary"
            }`}
          >
            <span>{t("coworkers.tab.workrooms")}</span>
            {needsBossCount > 0 && (
              <span
                data-testid="coworkers-subview-needs-boss-badge"
                className="tabular-nums rounded-full bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning"
              >
                {needsBossCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === "roster"}
            data-testid="coworkers-tab-roster"
            onClick={() => onSubViewChange("roster")}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 text-xs font-medium transition ${
              subView === "roster"
                ? "bg-surface text-fg shadow-xs"
                : "text-fg-muted hover:text-fg-secondary"
            }`}
          >
            <span className="hidden sm:inline">{t("coworkers.tab.roster")}</span>
            <span className="sm:hidden">{t("coworkers.tab.rosterShort")}</span>
            {runningDraftCount > 0 && (
              <span className="inline-flex items-center gap-0.5 tabular-nums rounded-full bg-accent-subtle px-1.5 py-0.25 text-[10px] font-semibold text-accent-text">
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                {runningDraftCount}
              </span>
            )}
            {failedDraftCount > 0 && (
              <span
                data-testid="roster-failed-draft-count"
                className="tabular-nums rounded-full bg-danger-subtle px-1.5 py-0.25 text-[10px] font-semibold text-danger"
              >
                {failedDraftCount}
              </span>
            )}
            {untrustedCoworkerCount > 0 && (
              <span className="tabular-nums rounded-full bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning">
                {untrustedCoworkerCount}
              </span>
            )}
            {pendingMemoryReviewCount > 0 && (
              <span
                data-testid="roster-tab-pending-memory-badge"
                className="inline-flex items-center gap-0.5 tabular-nums rounded-full bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning"
              >
                <ShieldAlert className="h-2.5 w-2.5" />
                {pendingMemoryReviewCount}
              </span>
            )}
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          data-testid="coworkers-refresh-btn"
          onClick={onRefresh}
          disabled={loading || !isOnline}
          title={t("coworkers.refreshTitle")}
          aria-label={t("coworkers.refreshAria")}
          className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-fg-secondary transition"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>

        {subView === "workrooms" ? (
          <button
            type="button"
            data-testid="btn-new-workroom"
            onClick={onOpenNewWorkroom}
            disabled={writesDisabled}
            className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-xs font-medium text-accent-fg transition"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>
              {isCompactMobile ? t("coworkers.newRoomShort") : t("coworkers.newWorkroom")}
            </span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="btn-recruit-coworker"
            onClick={onOpenRecruit}
            disabled={writesDisabled}
            className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-xs font-medium text-accent-fg transition"
          >
            <UserPlus className="h-3.5 w-3.5 shrink-0" />
            <span>
              {isCompactMobile ? t("coworkers.recruit") : t("coworkers.recruitCoworker")}
            </span>
          </button>
        )}
      </div>
    </header>
  );
}
