import React from "react";
import { FolderGit2, FolderSearch, Loader2, Search, Share2, Upload } from "lucide-react";
import type { CoworkerScopeSummary } from "@hydra/protocol";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import type { RosterScopeFilter } from "./rosterFilters.js";
import { useTranslation } from "../../i18n/index.js";

export interface RosterScopeBarProps {
  scopeFilter: RosterScopeFilter;
  selectedProjectScope: string;
  search: string;
  populatedProjectScopes: ReadonlyArray<CoworkerScopeSummary>;
  canScanProject: boolean;
  scanningProject: boolean;
  onScopeFilterChange: (scope: RosterScopeFilter) => void;
  onSelectProjectScope: (scopeRoot: string) => void;
  onSearchChange: (val: string) => void;
  onToggleScanPicker: () => void;
}

export function RosterScopeBar({
  scopeFilter,
  selectedProjectScope,
  search,
  populatedProjectScopes,
  canScanProject,
  scanningProject,
  onScopeFilterChange,
  onSelectProjectScope,
  onSearchChange,
  onToggleScanPicker,
}: RosterScopeBarProps) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5">
          {(
            [
              { id: "all", label: t("roster.scopeAll") },
              { id: "global", label: t("roster.scopeGlobal") },
              { id: "repo", label: t("roster.scopeRepo") },
            ] as const
          ).map((tab) => {
            const active = scopeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`roster-scope-tab-${tab.id}`}
                onClick={() => {
                  onScopeFilterChange(tab.id);
                  if (tab.id !== "repo") onSelectProjectScope("");
                }}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  active
                    ? "bg-surface text-fg shadow-xs border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-0">
          <div className="relative flex-1 min-w-[150px] max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-fg-faint" />
            <input
              type="text"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t("roster.filterPlaceholder")}
              aria-label={t("roster.filterAria")}
              className="w-full rounded-lg border border-line bg-input pl-8 pr-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </div>

          {canScanProject && (
            <button
              type="button"
              data-testid="roster-scan-project-btn"
              disabled={scanningProject}
              onClick={onToggleScanPicker}
              title={t("roster.scanProjectTitle")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1.5 text-[11px] font-medium text-fg-secondary hover:text-fg transition shrink-0"
            >
              {scanningProject ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              ) : (
                <FolderSearch className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{t("roster.scanProjectBtn")}</span>
            </button>
          )}
        </div>
      </div>

      {scopeFilter === "repo" && populatedProjectScopes.length > 0 && (
        <div
          data-testid="roster-project-filter-bar"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            data-testid="roster-project-chip-all"
            onClick={() => onSelectProjectScope("")}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
              !selectedProjectScope
                ? "border-accent-line bg-accent-subtle text-accent-text"
                : "border-line-subtle bg-surface-subtle text-fg-muted hover:text-fg"
            }`}
          >
            <span>{t("roster.allProjects")}</span>
          </button>
          {populatedProjectScopes.map((proj) => {
            const active = selectedProjectScope === proj.scope_root;
            return (
              <button
                key={proj.scope_root}
                type="button"
                title={proj.scope_root}
                data-testid={`roster-project-chip-${proj.name}`}
                onClick={() => onSelectProjectScope(proj.scope_root)}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition max-w-[220px] ${
                  active
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line-subtle bg-surface-subtle text-fg-secondary hover:text-fg"
                }`}
              >
                <FolderGit2 className="h-3 w-3 shrink-0" />
                <span className="truncate">{proj.name}</span>
                <span className="text-[10px] opacity-80 tabular-nums">
                  ({proj.coworker_count})
                </span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

export interface MobileRosterFilterSheetProps {
  open: boolean;
  activeFilterCount: number;
  scopeFilter: RosterScopeFilter;
  selectedProjectScope: string;
  populatedProjectScopes: ReadonlyArray<CoworkerScopeSummary>;
  canScanProject: boolean;
  scanningProject: boolean;
  writesDisabled: boolean;
  canImport: boolean;
  canExport: boolean;
  selectMode: boolean;
  onClose: () => void;
  onResetFilters: () => void;
  onScopeFilterChange: (scope: RosterScopeFilter) => void;
  onSelectProjectScope: (scopeRoot: string) => void;
  onToggleScanPicker: () => void;
  onOpenImport?: () => void;
  onToggleSelectMode: () => void;
}

export function MobileRosterFilterSheet({
  open,
  activeFilterCount,
  scopeFilter,
  selectedProjectScope,
  populatedProjectScopes,
  canScanProject,
  scanningProject,
  writesDisabled,
  canImport,
  canExport,
  selectMode,
  onClose,
  onResetFilters,
  onScopeFilterChange,
  onSelectProjectScope,
  onToggleScanPicker,
  onOpenImport,
  onToggleSelectMode,
}: MobileRosterFilterSheetProps) {
  const { t } = useTranslation();

  return (
    <MobileBottomSheet
      open={open}
      title={t("mobile.roster.filterSheetTitle")}
      closeAriaLabel={t("common.close")}
      testId="mobile-roster-filter-sheet"
      onClose={onClose}
      headerExtra={
        activeFilterCount > 0 ? (
          <button
            type="button"
            onClick={onResetFilters}
            className="text-xs font-medium text-accent-text hover:underline"
          >
            {t("mobile.roster.resetFilters")}
          </button>
        ) : undefined
      }
    >
      <div className="space-y-4">
        <section className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
            {t("mobile.roster.scopeSection")}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {(
              [
                { id: "all", label: t("roster.scopeAll") },
                { id: "global", label: t("roster.scopeGlobal") },
                { id: "repo", label: t("roster.scopeRepo") },
              ] as const
            ).map((tab) => {
              const active = scopeFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`roster-scope-tab-${tab.id}`}
                  onClick={() => {
                    onScopeFilterChange(tab.id);
                    if (tab.id !== "repo") onSelectProjectScope("");
                  }}
                  className={`min-h-[38px] rounded-xl border px-2.5 py-1.5 text-xs font-medium transition ${
                    active
                      ? "border-accent-line bg-accent-subtle text-accent-text"
                      : "border-line bg-surface-subtle text-fg-secondary hover:bg-hover"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </section>

        {scopeFilter === "repo" && populatedProjectScopes.length > 0 && (
          <section className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
              {t("mobile.roster.projectSection")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                data-testid="roster-project-chip-all"
                onClick={() => onSelectProjectScope("")}
                className={`min-h-[34px] inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition ${
                  !selectedProjectScope
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line bg-surface-subtle text-fg-muted"
                }`}
              >
                <span>{t("roster.allProjects")}</span>
              </button>
              {populatedProjectScopes.map((proj) => {
                const active = selectedProjectScope === proj.scope_root;
                return (
                  <button
                    key={proj.scope_root}
                    type="button"
                    data-testid={`roster-project-chip-${proj.name}`}
                    onClick={() => onSelectProjectScope(proj.scope_root)}
                    className={`min-h-[34px] inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition max-w-full ${
                      active
                        ? "border-accent-line bg-accent-subtle text-accent-text"
                        : "border-line bg-surface-subtle text-fg-secondary"
                    }`}
                  >
                    <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{proj.name}</span>
                    <span className="text-[10px] opacity-80 tabular-nums">
                      ({proj.coworker_count})
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <section className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
            {t("mobile.roster.actionsSection")}
          </div>
          <div className="space-y-1.5">
            {canScanProject && (
              <button
                type="button"
                data-testid="roster-scan-project-btn"
                disabled={scanningProject}
                onClick={() => {
                  onClose();
                  onToggleScanPicker();
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover disabled:opacity-45 px-3.5 py-2.5 text-left text-xs font-medium text-fg transition"
              >
                <FolderSearch className="h-4 w-4 text-accent-text shrink-0" />
                <span>{t("roster.scanProjectBtn")}</span>
              </button>
            )}
            {canImport && onOpenImport && (
              <button
                type="button"
                data-testid="roster-import-btn"
                disabled={writesDisabled}
                onClick={() => {
                  onClose();
                  onOpenImport();
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover disabled:opacity-45 px-3.5 py-2.5 text-left text-xs font-medium text-fg transition"
              >
                <Upload className="h-4 w-4 text-accent-text shrink-0" />
                <span>{t("transfer.rosterImportBtn")}</span>
              </button>
            )}
            {canExport && (
              <button
                type="button"
                data-testid="roster-export-sync-btn"
                onClick={() => {
                  onClose();
                  onToggleSelectMode();
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover px-3.5 py-2.5 text-left text-xs font-medium text-fg transition"
              >
                <Share2 className="h-4 w-4 text-accent-text shrink-0" />
                <span>
                  {selectMode ? t("transfer.doneBtn") : t("transfer.rosterExportSyncBtn")}
                </span>
              </button>
            )}
          </div>
        </section>
      </div>
    </MobileBottomSheet>
  );
}
