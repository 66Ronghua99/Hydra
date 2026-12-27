import React from "react";
import {
  Archive,
  BarChart3,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Wand2,
  Workflow,
} from "lucide-react";
import type {
  ProjectScopeSummary,
  TaskHubDraftMode,
  TaskMetricsResponse,
} from "@hydra/protocol";
import { Tooltip } from "../Tooltip.js";
import { useTranslation } from "../../i18n/index.js";
import type { ProjectSubTab } from "./TasksProjectContent.js";
import { formatDuration } from "./tasksUtils.js";

export interface TasksHeaderBarProps {
  isMobile: boolean;
  isGlobalView: boolean;
  selectedScope: string;
  projectSubTab: ProjectSubTab;
  visibleScopes: ReadonlyArray<ProjectScopeSummary>;
  allTasksCount: number;
  scopedTasksCount: number;
  taskCountByScope: ReadonlyMap<string, number>;
  metrics: TaskMetricsResponse | null;
  loading: boolean;
  busyAction: boolean;
  isReadOnly: boolean;
  isOffline: boolean;
  skillsNeedsUpdate: boolean;
  confirmArchive: boolean;
  mobileFilterCount: number;
  onSelectScope: (scopeRoot: string) => void;
  onRefresh: () => void;
  onOpenAICreate: (mode: TaskHubDraftMode, scopeRoot: string) => void;
  onOpenNewTask: () => void;
  onOpenMobileFilter: () => void;
  onOpenMachineSettings?: () => void;
  onConfirmArchiveChange: (open: boolean) => void;
  onArchiveTasks: () => void;
}

export function TasksHeaderBar({
  isMobile,
  isGlobalView,
  selectedScope,
  projectSubTab,
  visibleScopes,
  allTasksCount,
  scopedTasksCount,
  taskCountByScope,
  metrics,
  loading,
  busyAction,
  isReadOnly,
  isOffline,
  skillsNeedsUpdate,
  confirmArchive,
  mobileFilterCount,
  onSelectScope,
  onRefresh,
  onOpenAICreate,
  onOpenNewTask,
  onOpenMobileFilter,
  onOpenMachineSettings,
  onConfirmArchiveChange,
  onArchiveTasks,
}: TasksHeaderBarProps) {
  const { t, locale } = useTranslation();

  if (isMobile) {
    /* Compact Mobile 2-Row Top Chrome (<= 82px total) */
    return (
      <div
        data-testid="mobile-tasks-header"
        className="shrink-0 border-b border-line-subtle bg-surface-subtle"
      >
        {/* Row 1: Scope selector + Refresh + AI Create + New Task */}
        <div className="h-10 px-2.5 flex items-center justify-between gap-1.5 border-b border-line-subtle/60">
          <select
            data-testid="mobile-tasks-scope-select"
            aria-label={t("tasks.mobile.scopeAria")}
            value={selectedScope}
            onChange={(e) => onSelectScope(e.target.value)}
            className="h-7 min-w-0 max-w-[175px] flex-1 rounded-md border border-line bg-input px-2 text-xs font-medium text-fg truncate"
          >
            {visibleScopes.map((sc) => {
              const isGlob = sc.scope_root === "";
              const count = isGlob ? allTasksCount : (taskCountByScope.get(sc.scope_root) ?? 0);
              return (
                <option key={sc.scope_root || "__global"} value={sc.scope_root}>
                  {`${isGlob ? t("common.global") : sc.name} (${count})`}
                </option>
              );
            })}
          </select>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onRefresh}
              aria-label={t("tasks.refreshAria")}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-line bg-surface hover:bg-hover text-fg-secondary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              data-testid="tasks-ai-create-btn"
              disabled={isReadOnly || isOffline}
              title={
                isOffline
                  ? t("tasks.bots.aiOfflineTooltip")
                  : isReadOnly
                    ? t("tasks.bots.aiReadOnlyTooltip")
                    : t("tasks.aiCreateTooltip")
              }
              onClick={() => {
                if (isReadOnly || isOffline) return;
                onOpenAICreate(
                  !isGlobalView && projectSubTab === "groups" ? "workflow" : "task",
                  selectedScope
                );
              }}
              className="h-7 inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover disabled:opacity-40 px-2 text-xs font-medium text-accent-fg"
            >
              <Wand2 className="h-3.5 w-3.5" />
              <span>{t("tasks.aiCreateShort")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-tasks-new-btn"
              disabled={isReadOnly || isOffline}
              title={
                isOffline
                  ? t("tasks.bots.aiOfflineTooltip")
                  : isReadOnly
                    ? t("tasks.bots.aiReadOnlyTooltip")
                    : t("tasks.newTaskTooltip")
              }
              onClick={() => {
                if (isReadOnly || isOffline) return;
                onOpenNewTask();
              }}
              className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2 text-xs font-medium text-fg-secondary"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("tasks.newTaskShort")}</span>
            </button>
          </div>
        </div>

        {/* Row 2: Compact Status Summary + Filter (N) Button */}
        <div className="h-9 px-2.5 bg-surface flex items-center justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted tabular-nums">
            {metrics
              ? t("tasks.mobile.summaryLine", {
                  running: metrics.running_tasks,
                  queued: metrics.queued_tasks,
                  needsYou: metrics.needs_you_tasks,
                })
              : t("tasks.global.taskCount", {
                  count: scopedTasksCount,
                  unit:
                    scopedTasksCount === 1
                      ? t("tasks.scopes.taskSingular")
                      : t("tasks.scopes.taskPlural"),
                })}
          </span>

          <button
            type="button"
            data-testid="mobile-tasks-filter-btn"
            onClick={onOpenMobileFilter}
            className={`h-7 shrink-0 inline-flex items-center gap-1 rounded-md border px-2 text-[11px] font-medium whitespace-nowrap transition ${
              mobileFilterCount > 0
                ? "border-accent-line bg-accent-subtle text-accent-text"
                : "border-line bg-surface-subtle text-fg-secondary hover:bg-hover"
            }`}
          >
            <SlidersHorizontal className="h-3 w-3 shrink-0" />
            <span>
              {mobileFilterCount > 0
                ? t("tasks.mobile.filterBtnCount", { count: mobileFilterCount })
                : t("tasks.mobile.filterBtn")}
            </span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Top Toolbar */}
      <div
        className={`px-3 sm:px-4 py-2 border-b border-line-subtle bg-surface-subtle flex ${
          confirmArchive ? "flex-wrap" : ""
        } items-center justify-between gap-2 shrink-0`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Workflow className="h-4 w-4 text-accent-text shrink-0" />
          <h1 className="text-sm font-semibold text-fg truncate">{t("tasks.title")}</h1>
          <span className="hidden md:inline text-[11px] text-fg-muted truncate">
            {t("tasks.subtitle")}
          </span>
        </div>

        <div
          className={`flex ${
            confirmArchive ? "flex-wrap" : ""
          } items-center gap-1.5 shrink-0 max-w-full`}
        >
          {onOpenMachineSettings && (
            <Tooltip content={t("tasks.skills.title")} side="bottom">
              <button
                type="button"
                onClick={onOpenMachineSettings}
                aria-label={
                  skillsNeedsUpdate
                    ? t("tasks.skills.installOrUpdateAria")
                    : t("tasks.skills.label")
                }
                className={`h-7 inline-flex items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition ${
                  skillsNeedsUpdate
                    ? "border-warning-line bg-warning-subtle text-warning hover:opacity-90"
                    : "border-line bg-surface text-fg-secondary hover:bg-hover"
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">
                  {skillsNeedsUpdate ? t("tasks.skills.installOrUpdate") : t("tasks.skills.label")}
                </span>
              </button>
            </Tooltip>
          )}
          {confirmArchive ? (
            <div className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-2 py-0.5 text-[11px] text-warning">
              <span className="sm:hidden">{t("tasks.archive.shortPrompt")}</span>
              <span className="hidden sm:inline">
                {isGlobalView ? t("tasks.archive.globalPrompt") : t("tasks.archive.projectPrompt")}
              </span>
              <button
                type="button"
                disabled={busyAction}
                onClick={onArchiveTasks}
                className="rounded bg-warning-solid hover:opacity-90 px-1.5 py-0.5 text-[10.5px] font-medium text-accent-fg"
              >
                {t("tasks.archive.confirm")}
              </button>
              <button
                type="button"
                onClick={() => onConfirmArchiveChange(false)}
                className="text-fg-muted hover:text-fg px-1"
              >
                {t("common.cancel")}
              </button>
            </div>
          ) : (
            <Tooltip content={t("tasks.archive.title")} side="bottom">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => onConfirmArchiveChange(true)}
                aria-label={t("tasks.archive.aria")}
                className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-xs text-fg-secondary"
              >
                <Archive className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t("tasks.archive.button")}</span>
              </button>
            </Tooltip>
          )}
          <Tooltip content={t("tasks.refreshAria")} side="bottom">
            <button
              type="button"
              onClick={onRefresh}
              aria-label={t("tasks.refreshAria")}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-line bg-surface hover:bg-hover text-fg-secondary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </Tooltip>
          <Tooltip content={t("tasks.aiCreateTooltip")} side="bottom">
            <button
              type="button"
              data-testid="tasks-ai-create-btn"
              onClick={() =>
                onOpenAICreate(
                  !isGlobalView && projectSubTab === "groups" ? "workflow" : "task",
                  selectedScope
                )
              }
              className="h-7 inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover px-2.5 sm:px-3 text-xs font-medium text-accent-fg"
            >
              <Wand2 className="h-3.5 w-3.5" />
              <span className="sm:hidden">{t("tasks.aiCreateShort")}</span>
              <span className="hidden sm:inline">{t("tasks.aiCreate")}</span>
            </button>
          </Tooltip>
          <Tooltip content={t("tasks.newTaskTooltip")} side="bottom">
            <button
              type="button"
              onClick={onOpenNewTask}
              className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2.5 sm:px-3 text-xs font-medium text-fg-secondary"
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="sm:hidden">{t("tasks.newTaskShort")}</span>
              <span className="hidden sm:inline">{t("tasks.newTask")}</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Phase 3 Insights Metrics Strip */}
      {metrics && (
        <div
          role="region"
          aria-label={t("tasks.insights.regionAria")}
          tabIndex={0}
          className="px-3 sm:px-4 py-1.5 border-b border-line-subtle bg-surface flex flex-nowrap sm:flex-wrap items-center gap-3 sm:gap-4 overflow-x-auto text-[11px] text-fg-muted shrink-0"
        >
          <span className="inline-flex items-center gap-1 text-fg-secondary font-medium shrink-0 whitespace-nowrap">
            <BarChart3 className="h-3.5 w-3.5 text-accent-text" />
            {t("tasks.insights.label")}
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("tasks.insights.running")}{" "}
            <strong className="text-info tabular-nums">{metrics.running_tasks}</strong>
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("tasks.insights.queued")}{" "}
            <strong className="text-fg tabular-nums">{metrics.queued_tasks}</strong>
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("tasks.insights.needsYou")}{" "}
            <strong className="text-warning tabular-nums">{metrics.needs_you_tasks}</strong>
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("tasks.insights.success")}{" "}
            <strong className="text-success tabular-nums">
              {metrics.success_rate_pct.toFixed(0)}%
            </strong>
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("tasks.insights.avgRun")}{" "}
            <strong className="text-fg">{formatDuration(metrics.avg_duration_sec, locale)}</strong>
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("tasks.insights.gateBlock")}{" "}
            <strong className="text-danger tabular-nums">
              {metrics.gate_block_pct.toFixed(0)}%
            </strong>
          </span>
        </div>
      )}
    </>
  );
}
