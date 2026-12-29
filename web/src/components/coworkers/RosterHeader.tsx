import React from "react";
import {
  Loader2,
  Plus,
  Search,
  Share2,
  ShieldAlert,
  SlidersHorizontal,
  Upload,
  Users,
} from "lucide-react";
import type { TranslateFn } from "../../i18n/index.js";
import type { TeamRosterSectionTab } from "./rosterFilters.js";

export interface RosterHeaderProps {
  t: TranslateFn;
  isMobile: boolean;
  groupsSupported: boolean;
  effectiveRosterTab: TeamRosterSectionTab;
  coworkersCount: number;
  groupsCount: number;
  untrustedCount: number;
  pendingMemoryReviewCount: number;
  runningDraftCount: number;
  writesDisabled: boolean;
  selectMode: boolean;
  hideHeaderRecruitButton: boolean;
  search: string;
  mobileActiveFilterCount: number;
  canExport: boolean;
  canImport: boolean;
  hasCreateGroup: boolean;
  onSelectTab: (tab: TeamRosterSectionTab) => void;
  onSearchChange: (val: string) => void;
  onOpenMobileFilter: () => void;
  onCreateGroupClick?: () => void;
  onEnterSelectMode: () => void;
  onOpenImport?: () => void;
  onRecruitClick: () => void;
}

export function renderRosterHeader({
  t,
  isMobile,
  groupsSupported,
  effectiveRosterTab,
  coworkersCount,
  groupsCount,
  untrustedCount,
  pendingMemoryReviewCount,
  runningDraftCount,
  writesDisabled,
  selectMode,
  hideHeaderRecruitButton,
  search,
  mobileActiveFilterCount,
  canExport,
  canImport,
  hasCreateGroup,
  onSelectTab,
  onSearchChange,
  onOpenMobileFilter,
  onCreateGroupClick,
  onEnterSelectMode,
  onOpenImport,
  onRecruitClick,
}: RosterHeaderProps) {
  if (isMobile) {
    return (
      <div
        data-testid="mobile-roster-toolbar"
        className="h-11 shrink-0 border-b border-line-subtle bg-surface-subtle px-2.5 flex items-center gap-1.5 min-w-0"
      >
        {groupsSupported && (
          <div
            role="tablist"
            aria-label={t("groups.rosterTabsAria")}
            className="inline-flex items-center rounded-lg border border-line-subtle bg-canvas p-0.5 shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveRosterTab === "coworkers"}
              data-testid="roster-tab-coworkers"
              onClick={() => onSelectTab("coworkers")}
              className={`rounded-md px-2 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                effectiveRosterTab === "coworkers"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {t("groups.tabCoworkers", { count: coworkersCount })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveRosterTab === "groups"}
              data-testid="roster-tab-groups"
              onClick={() => onSelectTab("groups")}
              className={`rounded-md px-2 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                effectiveRosterTab === "groups"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {t("groups.tabGroups", { count: groupsCount })}
            </button>
          </div>
        )}

        {effectiveRosterTab === "groups" ? (
          <div className="flex-1 flex items-center justify-end min-w-0">
            {hasCreateGroup && onCreateGroupClick && (
              <button
                type="button"
                data-testid="btn-new-group"
                disabled={writesDisabled}
                onClick={onCreateGroupClick}
                className="h-7 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-xs font-medium text-accent-fg transition shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("groups.newGroupBtn")}</span>
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="relative flex-1 min-w-0">
              <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-fg-faint" />
              <input
                type="text"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder={t("roster.filterPlaceholder")}
                aria-label={t("roster.filterAria")}
                className="h-8 w-full min-w-0 rounded-lg border border-line bg-input pl-7 pr-2 text-[16px] leading-none text-fg placeholder:text-xs placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
              />
            </div>

            <button
              type="button"
              data-testid="mobile-roster-filter-btn"
              onClick={onOpenMobileFilter}
              className={`h-8 shrink-0 inline-flex items-center gap-1 rounded-lg border px-2 text-[11px] font-medium whitespace-nowrap transition ${
                mobileActiveFilterCount > 0
                  ? "border-accent-line bg-accent-subtle text-accent-text"
                  : "border-line bg-surface text-fg-secondary hover:bg-hover"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
              <span>
                {mobileActiveFilterCount > 0
                  ? t("mobile.roster.filterBtnCount", { count: mobileActiveFilterCount })
                  : t("mobile.roster.filterBtn")}
              </span>
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <Users className="h-4 w-4 text-accent-text shrink-0" />
        <h2 className="text-sm font-semibold text-fg truncate">{t("roster.title")}</h2>
        {groupsSupported ? (
          <div
            role="tablist"
            aria-label={t("groups.rosterTabsAria")}
            className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveRosterTab === "coworkers"}
              data-testid="roster-tab-coworkers"
              onClick={() => onSelectTab("coworkers")}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                effectiveRosterTab === "coworkers"
                  ? "bg-surface text-fg shadow-xs border border-line-subtle"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {t("groups.tabCoworkers", { count: coworkersCount })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveRosterTab === "groups"}
              data-testid="roster-tab-groups"
              onClick={() => onSelectTab("groups")}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                effectiveRosterTab === "groups"
                  ? "bg-surface text-fg shadow-xs border border-line-subtle"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {t("groups.tabGroups", { count: groupsCount })}
            </button>
          </div>
        ) : (
          <span className="rounded-full border border-line bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg-secondary">
            {coworkersCount}
          </span>
        )}
        {untrustedCount > 0 && (
          <span
            data-testid="roster-untrusted-count"
            className="inline-flex items-center gap-1 rounded-full border border-warning-line bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning"
          >
            <ShieldAlert className="h-3 w-3" />
            {t("roster.needsTrustCount", { count: untrustedCount })}
          </span>
        )}
        {pendingMemoryReviewCount > 0 && (
          <span
            data-testid="roster-pending-memory-count"
            className="inline-flex items-center gap-1 rounded-full border border-warning-line bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning"
          >
            <ShieldAlert className="h-3 w-3" />
            {t("roster.pendingMemoryCount", { count: pendingMemoryReviewCount })}
          </span>
        )}
        {runningDraftCount > 0 && (
          <span
            data-testid="roster-generating-count"
            className="inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent-text"
          >
            <Loader2 className="h-3 w-3 animate-spin" />
            {t("roster.generatingCount", { count: runningDraftCount })}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        {effectiveRosterTab === "groups" ? (
          hasCreateGroup &&
          onCreateGroupClick && (
            <button
              type="button"
              data-testid="btn-new-group"
              disabled={writesDisabled}
              onClick={onCreateGroupClick}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("groups.newGroupBtn")}</span>
            </button>
          )
        ) : (
          <>
            {!selectMode && canExport && (
              <button
                type="button"
                data-testid="roster-export-sync-btn"
                onClick={onEnterSelectMode}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:text-fg transition shrink-0"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>{t("transfer.rosterExportSyncBtn")}</span>
              </button>
            )}
            {!selectMode && canImport && onOpenImport && (
              <button
                type="button"
                data-testid="roster-import-btn"
                disabled={writesDisabled}
                onClick={onOpenImport}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:text-fg transition shrink-0"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>{t("transfer.rosterImportBtn")}</span>
              </button>
            )}
            {!hideHeaderRecruitButton && (
              <button
                type="button"
                data-testid="roster-header-recruit-btn"
                disabled={writesDisabled}
                onClick={onRecruitClick}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("coworkers.recruitCoworker")}</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
