import React from "react";
import { Archive, Sparkles } from "lucide-react";
import type { BotGroupSummary } from "@hydra/protocol";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import { useTranslation } from "../../i18n/index.js";
import type { ProjectSubTab } from "./TasksProjectContent.js";
import { TasksViewModeSwitcher, type TasksViewMode } from "./TasksViewModeSwitcher.js";

export interface TasksMobileFilterSheetProps {
  open: boolean;
  isGlobalView: boolean;
  projectSubTab: ProjectSubTab;
  scopedTasksCount: number;
  scopedGroups: ReadonlyArray<BotGroupSummary>;
  activeWorktreesCount: number;
  statusFilter: string;
  groupFilter: string;
  statusFilterOptions: ReadonlyArray<{ value: string; label: string }>;
  viewMode: TasksViewMode;
  causalMode: boolean;
  mobileFilterCount: number;
  skillsNeedsUpdate: boolean;
  confirmArchive: boolean;
  busyAction: boolean;
  isReadOnly: boolean;
  isOffline: boolean;
  onClose: () => void;
  onResetFilters: () => void;
  onProjectSubTabChange: (tab: ProjectSubTab) => void;
  onStatusFilterChange: (status: string) => void;
  onGroupFilterChange: (group: string) => void;
  onViewModeChange: (mode: TasksViewMode) => void;
  onToggleCausalMode: () => void;
  onOpenMachineSettings?: () => void;
  onConfirmArchiveChange: (open: boolean) => void;
  onConfirmArchiveSubmit: () => void;
}

export function TasksMobileFilterSheet({
  open,
  isGlobalView,
  projectSubTab,
  scopedTasksCount,
  scopedGroups,
  activeWorktreesCount,
  statusFilter,
  groupFilter,
  statusFilterOptions,
  viewMode,
  causalMode,
  mobileFilterCount,
  skillsNeedsUpdate,
  confirmArchive,
  busyAction,
  isReadOnly,
  isOffline,
  onClose,
  onResetFilters,
  onProjectSubTabChange,
  onStatusFilterChange,
  onGroupFilterChange,
  onViewModeChange,
  onToggleCausalMode,
  onOpenMachineSettings,
  onConfirmArchiveChange,
  onConfirmArchiveSubmit,
}: TasksMobileFilterSheetProps) {
  const { t } = useTranslation();

  return (
    <MobileBottomSheet
      open={open}
      title={t("tasks.mobile.filterSheetTitle")}
      closeAriaLabel={t("common.close")}
      testId="mobile-tasks-filter-sheet"
      onClose={onClose}
      headerExtra={
        mobileFilterCount > 0 ? (
          <button
            type="button"
            onClick={onResetFilters}
            className="text-xs font-medium text-accent-text hover:underline"
          >
            {t("tasks.mobile.resetFilters")}
          </button>
        ) : undefined
      }
    >
      <div className="space-y-4">
        {/* Project Sub-Tabs (Tasks | Bot Pipelines | Worktrees) */}
        {!isGlobalView && (
          <section className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
              {t("tasks.mobile.sectionSubtab")}
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "tasks", label: t("tasks.subtab.tasks", { count: scopedTasksCount }) },
                  {
                    id: "groups",
                    label: t("tasks.subtab.botPipelines", { count: scopedGroups.length }),
                  },
                  {
                    id: "worktrees",
                    label: t("tasks.subtab.worktrees", { count: activeWorktreesCount }),
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`mobile-tasks-subtab-${tab.id}`}
                  onClick={() => onProjectSubTabChange(tab.id)}
                  className={`min-h-[38px] rounded-xl border px-2 py-1.5 text-xs font-medium transition truncate ${
                    projectSubTab === tab.id
                      ? "border-accent-line bg-accent-subtle text-accent-text"
                      : "border-line bg-surface-subtle text-fg-secondary hover:bg-hover"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Status Filter */}
        <section className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
            {t("tasks.mobile.sectionStatus")}
          </div>
          <select
            data-testid="mobile-tasks-status-filter"
            aria-label={t("tasks.filter.byStatusAria")}
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value)}
            className="w-full min-h-[40px] rounded-xl border border-line bg-input px-3 py-2 text-xs text-fg"
          >
            {statusFilterOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </section>

        {/* Bot Pipeline Filter */}
        {!isGlobalView && scopedGroups.length > 0 && (
          <section className="space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
              {t("tasks.mobile.sectionPipeline")}
            </div>
            <select
              data-testid="mobile-tasks-group-filter"
              value={groupFilter}
              onChange={(e) => onGroupFilterChange(e.target.value)}
              className="w-full min-h-[40px] rounded-xl border border-line bg-input px-3 py-2 text-xs text-fg"
            >
              <option value="all">{t("tasks.filter.allBotPipelines")}</option>
              {scopedGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </section>
        )}

        {/* View Mode */}
        <section className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
            {t("tasks.mobile.sectionView")}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <TasksViewModeSwitcher value={viewMode} onChange={onViewModeChange} />
            {!isGlobalView && viewMode === "blocks" && (
              <button
                type="button"
                onClick={onToggleCausalMode}
                className="h-8 rounded-lg border border-line bg-surface-subtle hover:bg-hover px-3 text-xs text-fg-secondary"
              >
                {causalMode ? t("tasks.viewCausal") : t("tasks.viewFlat")}
              </button>
            )}
          </div>
        </section>

        {/* Actions */}
        <section className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
            {t("tasks.mobile.sectionActions")}
          </div>
          <div className="space-y-1.5">
            {onOpenMachineSettings && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenMachineSettings();
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover px-3.5 py-2.5 text-left text-xs font-medium text-fg"
              >
                <Sparkles className="h-4 w-4 text-accent-text shrink-0" />
                <span>
                  {skillsNeedsUpdate
                    ? t("tasks.skills.installOrUpdate")
                    : t("tasks.skills.label")}
                </span>
              </button>
            )}
            {confirmArchive ? (
              <div
                data-testid="mobile-tasks-archive-confirm"
                className="rounded-xl border border-warning-line bg-warning-subtle p-3 space-y-2 text-xs text-warning"
              >
                <p className="leading-snug">
                  {isGlobalView
                    ? t("tasks.archive.globalPrompt")
                    : t("tasks.archive.projectPrompt")}
                </p>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    data-testid="mobile-tasks-archive-cancel-btn"
                    onClick={() => onConfirmArchiveChange(false)}
                    className="h-8 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg-secondary"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    data-testid="mobile-tasks-archive-confirm-btn"
                    disabled={busyAction || isReadOnly || isOffline}
                    onClick={() => {
                      if (busyAction || isReadOnly || isOffline) return;
                      onConfirmArchiveSubmit();
                    }}
                    className="h-8 rounded-lg bg-warning-solid hover:opacity-90 disabled:opacity-45 px-3 text-xs font-semibold text-accent-fg"
                  >
                    {t("tasks.archive.confirm")}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="mobile-tasks-archive-btn"
                disabled={busyAction || isReadOnly || isOffline}
                title={
                  isOffline
                    ? t("tasks.bots.aiOfflineTooltip")
                    : isReadOnly
                      ? t("tasks.bots.aiReadOnlyTooltip")
                      : t("tasks.archive.title")
                }
                onClick={() => {
                  if (busyAction || isReadOnly || isOffline) return;
                  onConfirmArchiveChange(true);
                }}
                className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover disabled:opacity-45 px-3.5 py-2.5 text-left text-xs font-medium text-fg"
              >
                <Archive className="h-4 w-4 text-fg-muted shrink-0" />
                <span>{t("tasks.archive.button")}</span>
              </button>
            )}
          </div>
        </section>
      </div>
    </MobileBottomSheet>
  );
}
