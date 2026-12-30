import React from "react";
import { FolderGit2, Globe } from "lucide-react";
import type {
  BotSummary,
  SessionSummary,
  TaskGroupSummary,
  TaskHubDraftMode,
  TaskSummary,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { GlobalBotsSection, type SignedActionItem } from "./BotRegistryPanels.js";
import { TaskGroupsAndStandaloneSection } from "./TaskGroupSection.js";
import { TaskList } from "./TaskList.js";
import { TasksViewModeSwitcher, type TasksViewMode } from "./TasksViewModeSwitcher.js";
import type { GlobalProjectTasksSection } from "./tasksSelectors.js";

const LazyWorkflowGraphPanel = React.lazy(() =>
  import("./workflow/WorkflowGraphPanel.js").then((m) => ({
    default: m.WorkflowGraphPanel,
  }))
);

export interface TasksGlobalContentProps {
  isMobile: boolean;
  isWorkflowActive: boolean;
  machineId: string;
  selectedScope: string;
  viewMode: TasksViewMode;
  statusFilter: string;
  statusFilterOptions: ReadonlyArray<{ value: string; label: string }>;
  causalMode: boolean;
  scopedTasks: ReadonlyArray<TaskSummary>;
  scopedTaskGroups: ReadonlyArray<TaskGroupSummary>;
  globalTasksByProject: ReadonlyArray<GlobalProjectTasksSection>;
  allBots: ReadonlyArray<BotSummary>;
  allTasksCount: number;
  taskGroupsCount: number;
  collapsedTaskGroups: Record<string, boolean>;
  confirmCancelGroupId: string | null;
  globalBotsExpandedOverride: boolean | null;
  copiedPrompt: boolean;
  busyAction: boolean;
  isReadOnly: boolean;
  isOffline: boolean;
  bulkTrustOpen: boolean;
  onStatusFilterChange: (status: string) => void;
  onViewModeChange: (mode: TasksViewMode) => void;
  onSelectScope: (scopeRoot: string) => void;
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
  onToggleGlobalBotsExpanded: (expanded: boolean) => void;
  onCopyInitPrompt: () => void;
  onOpenMemory: (target: { scopeRoot: string; botId: string }) => void;
  onBulkTrustOpenChange: (open: boolean) => void;
}

export function TasksGlobalContent({
  isMobile,
  isWorkflowActive,
  machineId,
  selectedScope,
  viewMode,
  statusFilter,
  statusFilterOptions,
  causalMode,
  scopedTasks,
  scopedTaskGroups,
  globalTasksByProject,
  allBots,
  allTasksCount,
  taskGroupsCount,
  collapsedTaskGroups,
  confirmCancelGroupId,
  globalBotsExpandedOverride,
  copiedPrompt,
  busyAction,
  isReadOnly,
  isOffline,
  bulkTrustOpen,
  onStatusFilterChange,
  onViewModeChange,
  onSelectScope,
  onSelectTask,
  onOpenBotSession,
  onSignedAction,
  onSignedBatchAction,
  onCreateTask,
  onOpenAICreate,
  onClearFilters,
  onToggleTaskGroupCollapsed,
  onConfirmCancelGroupChange,
  onToggleGlobalBotsExpanded,
  onCopyInitPrompt,
  onOpenMemory,
  onBulkTrustOpenChange,
}: TasksGlobalContentProps) {
  const { t } = useTranslation();

  return (
    <div
      className={isWorkflowActive ? "flex-1 min-h-0 flex flex-col gap-3" : "space-y-4"}
    >
      {!isMobile && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-2 shrink-0">
          <div className="flex items-center gap-2 text-xs font-semibold text-fg">
            <Globe className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("common.global")}</span>
            <span className="text-fg-muted font-normal">
              {t("tasks.global.taskCount", {
                count: scopedTasks.length,
                unit:
                  scopedTasks.length === 1
                    ? t("tasks.scopes.taskSingular")
                    : t("tasks.scopes.taskPlural"),
              })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label={t("tasks.filter.byStatusAria")}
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
            <TasksViewModeSwitcher value={viewMode} onChange={onViewModeChange} />
          </div>
        </div>
      )}

      {viewMode === "workflow" ? (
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
              key="__global"
              machineId={machineId}
              tasks={scopedTasks as TaskSummary[]}
              groups={scopedTaskGroups as TaskGroupSummary[]}
              bots={allBots as BotSummary[]}
              hasActiveFilter={statusFilter !== "all"}
              includeProjectBadge
              busyAction={busyAction}
              onSelectTask={onSelectTask}
              onOpenBotSession={onOpenBotSession}
              onSignedAction={onSignedAction}
              onCreateTask={() => onCreateTask({ scopeRoot: selectedScope })}
              onAICreate={() =>
                onOpenAICreate(
                  allBots.length === 0 ? "workflow" : "task",
                  selectedScope
                )
              }
              onClearFilters={onClearFilters}
            />
          </React.Suspense>
        </div>
      ) : (
        <>
          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-muted">
                {t("tasks.global.tasksAcrossProjects", { count: scopedTasks.length })}
              </h2>
            </div>

            {globalTasksByProject.length === 0 ? (
              <TaskList tasks={[]} causalMode={causalMode} onSelectTask={onSelectTask} />
            ) : (
              <div className="space-y-3">
                {globalTasksByProject.map((sec) => (
                  <div key={sec.root || "__global"} className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        onClick={() => onSelectScope(sec.root)}
                        className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg hover:text-accent-text"
                      >
                        {sec.root ? (
                          <FolderGit2 className="h-3.5 w-3.5 text-success" />
                        ) : (
                          <Globe className="h-3.5 w-3.5 text-accent-text" />
                        )}
                        <span>{sec.name}</span>
                        <span className="text-fg-muted font-normal">({sec.tasks.length})</span>
                      </button>
                    </div>
                    <TaskGroupsAndStandaloneSection
                      groups={sec.groups}
                      tasks={sec.tasks}
                      hasActiveFilter={statusFilter !== "all"}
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
                  </div>
                ))}
              </div>
            )}
          </section>

          <GlobalBotsSection
            bots={allBots as BotSummary[]}
            hasAnyTasksOrGroups={allTasksCount > 0 || taskGroupsCount > 0}
            expandedOverride={globalBotsExpandedOverride}
            onToggleExpanded={onToggleGlobalBotsExpanded}
            copiedPrompt={copiedPrompt}
            busyAction={busyAction}
            isReadOnly={isReadOnly}
            isOffline={isOffline}
            onCopyInitPrompt={onCopyInitPrompt}
            onOpenMemory={onOpenMemory}
            onSignedAction={onSignedAction}
            onSignedBatchAction={onSignedBatchAction}
            onOpenAICreate={onOpenAICreate}
            bulkTrustOpen={bulkTrustOpen}
            onBulkTrustOpenChange={onBulkTrustOpenChange}
          />
        </>
      )}
    </div>
  );
}
