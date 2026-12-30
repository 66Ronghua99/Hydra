import React from "react";
import { GitBranch, Trash2, Wand2 } from "lucide-react";
import type {
  BotGroupSummary,
  BotSummary,
  SessionSummary,
  TaskGroupSummary,
  TaskHubDraftMode,
  TaskSummary,
  WorktreeInfo,
} from "@hydra/protocol";
import { Tooltip } from "../Tooltip.js";
import { useTranslation } from "../../i18n/index.js";
import {
  BotGroupCard,
  ColdStartCard,
  type SignedActionItem,
} from "./BotRegistryPanels.js";
import { TaskGroupsAndStandaloneSection } from "./TaskGroupSection.js";
import { TaskList } from "./TaskList.js";
import { TasksViewModeSwitcher, type TasksViewMode } from "./TasksViewModeSwitcher.js";
import { formatTaskStatus, statusBadgeClass } from "./tasksUtils.js";

const LazyWorkflowGraphPanel = React.lazy(() =>
  import("./workflow/WorkflowGraphPanel.js").then((m) => ({
    default: m.WorkflowGraphPanel,
  }))
);

export type ProjectSubTab = "tasks" | "groups" | "worktrees";

export function filterActiveWorktrees(worktrees: WorktreeInfo[]): WorktreeInfo[] {
  return worktrees.filter((wt) => wt.exists_on_disk);
}

export interface TasksProjectContentProps {
  isMobile: boolean;
  isWorkflowActive: boolean;
  machineId: string;
  selectedScope: string;
  projectSubTab: ProjectSubTab;
  viewMode: TasksViewMode;
  statusFilter: string;
  groupFilter: string;
  statusFilterOptions: ReadonlyArray<{ value: string; label: string }>;
  causalMode: boolean;
  scopedTasks: ReadonlyArray<TaskSummary>;
  scopedTaskGroups: ReadonlyArray<TaskGroupSummary>;
  scopedBots: ReadonlyArray<BotSummary>;
  scopedGroups: ReadonlyArray<BotGroupSummary>;
  botById: Map<string, BotSummary>;
  activeWorktrees: ReadonlyArray<WorktreeInfo>;
  collapsedTaskGroups: Record<string, boolean>;
  confirmCancelGroupId: string | null;
  copiedPrompt: boolean;
  busyAction: boolean;
  isReadOnly: boolean;
  isOffline: boolean;
  bulkTrustTarget: string | null;
  onProjectSubTabChange: (tab: ProjectSubTab) => void;
  onGroupFilterChange: (group: string) => void;
  onStatusFilterChange: (status: string) => void;
  onToggleCausalMode: () => void;
  onViewModeChange: (mode: TasksViewMode) => void;
  onSelectTask: (taskId: string) => void;
  onOpenBotSession: (opts: {
    machineId: string;
    agentType: string;
    sessionId: string;
    projectPath: string;
    title: string;
    status?: SessionSummary["status"];
  }) => void;
  onSignedAction: (action: string, payload: unknown) => Promise<void>;
  onSignedBatchAction: (actions: SignedActionItem[]) => Promise<void>;
  onCreateTask: (defaults: {
    scopeRoot: string;
    taskType?: string;
    taskGroupId?: string;
  }) => void;
  onOpenAICreate: (mode: TaskHubDraftMode, scopeRoot: string) => void;
  onClearFilters: () => void;
  onToggleTaskGroupCollapsed: (groupId: string) => void;
  onConfirmCancelGroupChange: (groupId: string | null) => void;
  onCopyInitPrompt: () => void;
  onOpenMemory: (target: { scopeRoot: string; botId: string }) => void;
  onBulkTrustTargetChange: (target: string | null) => void;
}

export function TasksProjectContent({
  isMobile,
  isWorkflowActive,
  machineId,
  selectedScope,
  projectSubTab,
  viewMode,
  statusFilter,
  groupFilter,
  statusFilterOptions,
  causalMode,
  scopedTasks,
  scopedTaskGroups,
  scopedBots,
  scopedGroups,
  botById,
  activeWorktrees,
  collapsedTaskGroups,
  confirmCancelGroupId,
  copiedPrompt,
  busyAction,
  isReadOnly,
  isOffline,
  bulkTrustTarget,
  onProjectSubTabChange,
  onGroupFilterChange,
  onStatusFilterChange,
  onToggleCausalMode,
  onViewModeChange,
  onSelectTask,
  onOpenBotSession,
  onSignedAction,
  onSignedBatchAction,
  onCreateTask,
  onOpenAICreate,
  onClearFilters,
  onToggleTaskGroupCollapsed,
  onConfirmCancelGroupChange,
  onCopyInitPrompt,
  onOpenMemory,
  onBulkTrustTargetChange,
}: TasksProjectContentProps) {
  const { t, locale } = useTranslation();

  return (
    <div
      className={isWorkflowActive ? "flex-1 min-h-0 flex flex-col gap-3" : "space-y-4"}
    >
      {!isMobile && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-2 shrink-0">
          <div className="flex items-center gap-1">
            {(
              [
                { id: "tasks", label: t("tasks.subtab.tasks", { count: scopedTasks.length }) },
                {
                  id: "groups",
                  label: t("tasks.subtab.botPipelines", { count: scopedGroups.length }),
                },
                {
                  id: "worktrees",
                  label: t("tasks.subtab.worktrees", { count: activeWorktrees.length }),
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => onProjectSubTabChange(tab.id)}
                className={`h-7 rounded-lg px-3 text-xs font-medium transition ${
                  projectSubTab === tab.id
                    ? "bg-active text-fg"
                    : "text-fg-muted hover:bg-hover hover:text-fg-secondary"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {projectSubTab === "tasks" && (
            <div className="flex flex-wrap items-center gap-1.5">
              {scopedGroups.length > 0 && (
                <select
                  value={groupFilter}
                  onChange={(e) => onGroupFilterChange(e.target.value)}
                  className="rounded-md border border-line bg-input px-2 py-1 text-xs text-fg"
                >
                  <option value="all">{t("tasks.filter.allBotPipelines")}</option>
                  {scopedGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              )}
              <select
                value={statusFilter}
                onChange={(e) => onStatusFilterChange(e.target.value)}
                className="rounded-md border border-line bg-input px-2 py-1 text-xs text-fg"
              >
                {statusFilterOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {viewMode === "blocks" && (
                <Tooltip
                  content={
                    causalMode ? t("tasks.viewCausalTooltip") : t("tasks.viewFlatTooltip")
                  }
                  side="bottom"
                >
                  <button
                    type="button"
                    onClick={onToggleCausalMode}
                    className="h-7 rounded-md border border-line bg-input px-2.5 text-xs text-fg-secondary hover:bg-hover"
                  >
                    {causalMode ? t("tasks.viewCausal") : t("tasks.viewFlat")}
                  </button>
                </Tooltip>
              )}
              <TasksViewModeSwitcher value={viewMode} onChange={onViewModeChange} />
            </div>
          )}
        </div>
      )}

      {projectSubTab === "tasks" &&
        (viewMode === "workflow" ? (
          <div className="flex-1 min-h-0 flex flex-col">
            <React.Suspense
              fallback={
                <div
                  data-testid="workflow-graph-panel"
                  className="flex-1 min-h-0 flex items-center justify-center text-xs text-fg-muted"
                >
                  {t("common.loading")}
                </div>
              }
            >
              <LazyWorkflowGraphPanel
                key={selectedScope}
                machineId={machineId}
                tasks={scopedTasks as TaskSummary[]}
                groups={scopedTaskGroups as TaskGroupSummary[]}
                bots={scopedBots as BotSummary[]}
                hasActiveFilter={statusFilter !== "all" || groupFilter !== "all"}
                busyAction={busyAction}
                onSelectTask={onSelectTask}
                onOpenBotSession={onOpenBotSession}
                onSignedAction={onSignedAction}
                onCreateTask={() => onCreateTask({ scopeRoot: selectedScope })}
                onAICreate={() =>
                  onOpenAICreate(
                    scopedBots.length === 0 ? "workflow" : "task",
                    selectedScope
                  )
                }
                onClearFilters={onClearFilters}
              />
            </React.Suspense>
          </div>
        ) : (
          <TaskGroupsAndStandaloneSection
            groups={scopedTaskGroups as TaskGroupSummary[]}
            tasks={scopedTasks as TaskSummary[]}
            hasActiveFilter={statusFilter !== "all" || groupFilter !== "all"}
            collapsedGroups={collapsedTaskGroups}
            confirmCancelGroupId={confirmCancelGroupId}
            onConfirmCancelGroupChange={onConfirmCancelGroupChange}
            busyAction={busyAction}
            onToggleCollapse={onToggleTaskGroupCollapsed}
            onSignedAction={onSignedAction}
            onAddTaskToGroup={(g) =>
              onCreateTask({
                scopeRoot: g.project_root,
                taskGroupId: g.id,
              })
            }
            renderTasks={(items) => (
              <TaskList
                tasks={items}
                causalMode={causalMode}
                onSelectTask={onSelectTask}
              />
            )}
          />
        ))}

      {projectSubTab === "groups" &&
        (scopedGroups.length === 0 ? (
          <ColdStartCard
            targetScope={selectedScope}
            copiedPrompt={copiedPrompt}
            busyAction={busyAction}
            isReadOnly={isReadOnly}
            isOffline={isOffline}
            onCopyInitPrompt={onCopyInitPrompt}
            onSignedAction={onSignedAction}
            onOpenAICreate={onOpenAICreate}
          />
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-fg-muted">
                {t("tasks.subtab.botPipelines", { count: scopedGroups.length })}
              </span>
              <button
                type="button"
                data-testid="bots-ai-create-btn"
                disabled={busyAction || isReadOnly || isOffline}
                title={
                  isOffline
                    ? t("tasks.bots.aiOfflineTooltip")
                    : isReadOnly
                      ? t("tasks.bots.aiReadOnlyTooltip")
                      : undefined
                }
                onClick={() => onOpenAICreate("workflow", selectedScope)}
                className="h-7 inline-flex items-center gap-1.5 rounded-md border border-accent-line bg-accent-subtle hover:opacity-90 px-2.5 text-xs font-medium text-accent-text disabled:opacity-50"
              >
                <Wand2 className="h-3.5 w-3.5" />
                <span>{t("tasks.bots.aiBotWorkflowBtn")}</span>
              </button>
            </div>
            {scopedGroups.map((g) => (
              <BotGroupCard
                key={`${g.scope_root}|${g.id}`}
                group={g}
                botById={botById}
                busyAction={busyAction}
                onDispatchEntry={onCreateTask}
                onOpenMemory={onOpenMemory}
                onSignedAction={onSignedAction}
                onSignedBatchAction={onSignedBatchAction}
                bulkTrustOpen={bulkTrustTarget === `${g.scope_root}|${g.id}`}
                onBulkTrustOpenChange={(open) =>
                  onBulkTrustTargetChange(open ? `${g.scope_root}|${g.id}` : null)
                }
              />
            ))}
          </div>
        ))}

      {projectSubTab === "worktrees" && (
        <div className="space-y-2">
          {activeWorktrees.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line p-8 text-center text-xs text-fg-muted">
              {t("tasks.worktrees.empty")}
            </div>
          ) : (
            activeWorktrees.map((wt) => (
              <div
                key={wt.worktree_path}
                className="rounded-xl border border-line-subtle bg-surface p-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
              >
                <div className="w-full sm:w-auto min-w-0 sm:flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 text-xs min-w-0">
                    <GitBranch className="h-3.5 w-3.5 text-info shrink-0" />
                    <span className="font-mono text-info truncate">{wt.branch_name}</span>
                    {wt.task_status && (
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] ${statusBadgeClass(
                          wt.task_status
                        )}`}
                      >
                        {formatTaskStatus(wt.task_status, locale)}
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[10.5px] text-fg-muted truncate">
                    {wt.worktree_path}
                  </div>
                </div>
                <Tooltip content={t("tasks.worktrees.cleanupTooltip")} side="left">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() =>
                      void onSignedAction("cleanup_worktree", {
                        worktree_path: wt.worktree_path,
                        project_root: wt.project_root,
                      })
                    }
                    className="h-7 inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 px-2.5 text-xs text-danger disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>{t("tasks.worktrees.cleanup")}</span>
                  </button>
                </Tooltip>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
