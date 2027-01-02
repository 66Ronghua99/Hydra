import React from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  WriteSigner,
} from "@hydra/protocol";
import { NeedsYouBanner } from "../components/tasks/NeedsYouBanner.js";
import { TaskHubDraftJobsStrip } from "../components/tasks/TaskHubDraftJobsStrip.js";
import { TasksGlobalContent } from "../components/tasks/TasksGlobalContent.js";
import { TasksHeaderBar } from "../components/tasks/TasksHeaderBar.js";
import { TasksModalsHost } from "../components/tasks/TasksModalsHost.js";
import {
  filterActiveWorktrees,
  TasksProjectContent,
  type ProjectSubTab,
} from "../components/tasks/TasksProjectContent.js";
import { TasksScopeRail } from "../components/tasks/TasksScopeRail.js";
import {
  readStoredTasksViewMode,
  TASKS_VIEW_MODE_STORAGE_KEY,
  TasksViewModeSwitcher,
  writeStoredTasksViewMode,
  type TasksViewMode,
} from "../components/tasks/TasksViewModeSwitcher.js";
import { useTasksViewState } from "../components/tasks/useTasksViewState.js";
import { useIsCompactMobile } from "../components/mobile/useIsMobile.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import { useTranslation } from "../i18n/index.js";

export {
  filterActiveWorktrees,
  readStoredTasksViewMode,
  TASKS_VIEW_MODE_STORAGE_KEY,
  TasksViewModeSwitcher,
  writeStoredTasksViewMode,
  type TasksViewMode,
};

interface Props {
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  selectedMachineId: string | null;
  onOpenBotSession: (opts: {
    machineId: string;
    agentType: string;
    sessionId: string;
    projectPath: string;
    title: string;
    status?: SessionSummary["status"];
  }) => void;
  onRequestUnlock: () => void;
  onNeedsYouCountChange?: (count: number) => void;
  onOpenMachineSettings?: () => void;
  skillsNeedsUpdate?: boolean;
  syncGeneration?: number;
  defaultScope?: string;
  defaultProjectSubTab?: ProjectSubTab;
  forceMobile?: boolean;
  initialMobileFilterSheetOpen?: boolean;
  initialConfirmArchive?: boolean;
}

export function TasksView({
  client,
  vault,
  machines,
  selectedMachineId,
  onOpenBotSession,
  onRequestUnlock,
  onNeedsYouCountChange,
  onOpenMachineSettings,
  skillsNeedsUpdate = false,
  syncGeneration = 0,
  defaultScope = "",
  defaultProjectSubTab = "tasks",
  forceMobile,
  initialMobileFilterSheetOpen = false,
  initialConfirmArchive = false,
}: Props) {
  const { t, locale } = useTranslation();
  const detectedCompactMobile = useIsCompactMobile();
  const isMobile = forceMobile ?? detectedCompactMobile;
  const isTabVisible = useTabVisibility();

  const state = useTasksViewState({
    client,
    vault,
    machines,
    selectedMachineId,
    isTabVisible,
    syncGeneration,
    defaultScope,
    defaultProjectSubTab,
    initialMobileFilterSheetOpen,
    initialConfirmArchive,
    onRequestUnlock,
    onNeedsYouCountChange,
    locale,
    t,
  });

  const {
    activeMachine,
    machineId,
    isReadOnly,
    isOffline,
    isGlobalView,
    isWorkflowActive,
  } = state;

  if (!activeMachine) {
    return (
      <div className="h-full flex items-center justify-center p-6 text-xs text-fg-muted">
        {t("tasks.noMachines")}
      </div>
    );
  }

  if (!activeMachine.online) {
    return (
      <div className="h-full flex items-center justify-center p-6 text-xs text-fg-muted text-center">
        <span>
          <strong className="text-fg-secondary">{activeMachine.name}</strong>
          {t("tasks.machineOfflineTail")}
        </span>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-canvas text-fg overflow-hidden">
      <TasksHeaderBar
        isMobile={isMobile}
        isGlobalView={isGlobalView}
        selectedScope={state.selectedScope}
        projectSubTab={state.projectSubTab}
        visibleScopes={state.visibleScopes}
        allTasksCount={state.allTasks.length}
        scopedTasksCount={state.scopedTasks.length}
        taskCountByScope={state.taskCountByScope}
        metrics={state.metrics}
        loading={state.loading}
        busyAction={state.busyAction}
        isReadOnly={isReadOnly}
        isOffline={isOffline}
        skillsNeedsUpdate={skillsNeedsUpdate}
        confirmArchive={state.confirmArchive}
        mobileFilterCount={state.mobileFilterCount}
        onSelectScope={state.handleSelectScope}
        onRefresh={() => void state.refreshAll()}
        onOpenAICreate={state.handleOpenAICreate}
        onOpenNewTask={() => state.setNewTaskDefaults({ scopeRoot: state.selectedScope })}
        onOpenMobileFilter={() => state.setMobileFilterOpen(true)}
        onOpenMachineSettings={onOpenMachineSettings}
        onConfirmArchiveChange={state.setConfirmArchive}
        onArchiveTasks={() => state.handleArchiveTasks(false)}
      />

      {state.err && (
        <div className="mx-4 mt-3 rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger shrink-0">
          {state.err}
        </div>
      )}

      {/* Main 2-column layout inside standalone Tasks Tab: Scope Rail + Content */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {/* Left/Top Scope Navigation Rail (Desktop/Tablet; Mobile uses compact top scope dropdown) */}
        {!isMobile && (
          <TasksScopeRail
            visibleScopes={state.visibleScopes}
            selectedScope={state.selectedScope}
            allTasksCount={state.allTasks.length}
            allOpenAsks={state.allOpenAsks}
            taskGroups={state.taskGroups}
            taskCountByScope={state.taskCountByScope}
            pendingGroupsByScope={state.pendingGroupsByScope}
            onSelectScope={state.handleSelectScope}
          />
        )}

        {/* Right Main Content */}
        <div
          data-testid="tasks-main-pane"
          data-view-mode={isWorkflowActive ? "workflow" : "blocks"}
          className={
            isWorkflowActive
              ? "flex-1 min-w-0 flex flex-col min-h-0 overflow-hidden p-4 gap-3"
              : "flex-1 min-w-0 overflow-y-auto p-2.5 sm:p-4 space-y-3 sm:space-y-4"
          }
        >
          <NeedsYouBanner
            asks={state.scopedOpenAsks}
            pendingGroups={state.scopedPendingApprovalGroups}
            allTasks={state.allTasks}
            taskById={state.taskById}
            busyAction={state.busyAction}
            compactCollapsible={isWorkflowActive}
            onSelectTask={state.setDetailTaskId}
            onSignedAction={state.sendSigned}
          />

          <TaskHubDraftJobsStrip
            jobs={state.draftJobs}
            selectedScope={state.selectedScope}
            isReadOnly={isReadOnly}
            busyJobId={state.busyDraftJobId}
            onOpenProgress={(job) => state.setAiDraftIntent({ kind: "progress", job })}
            onOpenPreview={(job) => state.setAiDraftIntent({ kind: "preview", job })}
            onEditAndRetry={(job) => state.setAiDraftIntent({ kind: "retry", job })}
            onCancelJob={state.cancelDraftJob}
            onDismissJob={state.dismissDraftJob}
          />

          {isGlobalView ? (
            <TasksGlobalContent
              isMobile={isMobile}
              isWorkflowActive={isWorkflowActive}
              machineId={machineId}
              selectedScope={state.selectedScope}
              viewMode={state.viewMode}
              statusFilter={state.statusFilter}
              statusFilterOptions={state.statusFilterOptions}
              causalMode={state.causalMode}
              scopedTasks={state.scopedTasks}
              scopedTaskGroups={state.scopedTaskGroups}
              globalTasksByProject={state.globalTasksByProject}
              allBots={state.allBots}
              allTasksCount={state.allTasks.length}
              taskGroupsCount={state.taskGroups.length}
              collapsedTaskGroups={state.collapsedTaskGroups}
              confirmCancelGroupId={state.confirmCancelGroupId}
              globalBotsExpandedOverride={state.globalBotsExpandedOverride}
              copiedPrompt={state.copiedPrompt}
              busyAction={state.busyAction}
              isReadOnly={isReadOnly}
              isOffline={isOffline}
              bulkTrustOpen={state.bulkTrustTarget === "__global"}
              onStatusFilterChange={state.setStatusFilter}
              onViewModeChange={state.handleViewModeChange}
              onSelectScope={state.setSelectedScope}
              onSelectTask={state.setDetailTaskId}
              onOpenBotSession={onOpenBotSession}
              onSignedAction={state.sendSigned}
              onSignedBatchAction={state.sendSignedBatch}
              onCreateTask={state.setNewTaskDefaults}
              onOpenAICreate={state.handleOpenAICreate}
              onClearFilters={state.clearFilters}
              onToggleTaskGroupCollapsed={state.toggleTaskGroupCollapsed}
              onConfirmCancelGroupChange={state.setConfirmCancelGroupId}
              onToggleGlobalBotsExpanded={state.setGlobalBotsExpandedOverride}
              onCopyInitPrompt={state.copyInitPrompt}
              onOpenMemory={state.setMemoryTarget}
              onBulkTrustOpenChange={(open) =>
                state.setBulkTrustTarget(open ? "__global" : null)
              }
            />
          ) : (
            <TasksProjectContent
              isMobile={isMobile}
              isWorkflowActive={isWorkflowActive}
              machineId={machineId}
              selectedScope={state.selectedScope}
              projectSubTab={state.projectSubTab}
              viewMode={state.viewMode}
              statusFilter={state.statusFilter}
              groupFilter={state.groupFilter}
              statusFilterOptions={state.statusFilterOptions}
              causalMode={state.causalMode}
              scopedTasks={state.scopedTasks}
              scopedTaskGroups={state.scopedTaskGroups}
              scopedBots={state.scopedBots}
              scopedGroups={state.scopedGroups}
              botById={state.botById}
              activeWorktrees={state.activeWorktrees}
              collapsedTaskGroups={state.collapsedTaskGroups}
              confirmCancelGroupId={state.confirmCancelGroupId}
              copiedPrompt={state.copiedPrompt}
              busyAction={state.busyAction}
              isReadOnly={isReadOnly}
              isOffline={isOffline}
              bulkTrustTarget={state.bulkTrustTarget}
              onProjectSubTabChange={state.setProjectSubTab}
              onGroupFilterChange={state.setGroupFilter}
              onStatusFilterChange={state.setStatusFilter}
              onToggleCausalMode={state.toggleCausalMode}
              onViewModeChange={state.handleViewModeChange}
              onSelectTask={state.setDetailTaskId}
              onOpenBotSession={onOpenBotSession}
              onSignedAction={state.sendSigned}
              onSignedBatchAction={state.sendSignedBatch}
              onCreateTask={state.setNewTaskDefaults}
              onOpenAICreate={state.handleOpenAICreate}
              onClearFilters={state.clearFilters}
              onToggleTaskGroupCollapsed={state.toggleTaskGroupCollapsed}
              onConfirmCancelGroupChange={state.setConfirmCancelGroupId}
              onCopyInitPrompt={state.copyInitPrompt}
              onOpenMemory={state.setMemoryTarget}
              onBulkTrustTargetChange={state.setBulkTrustTarget}
            />
          )}
        </div>
      </div>

      <TasksModalsHost
        client={client}
        vault={vault}
        machineId={machineId}
        isMobile={isMobile}
        isTabVisible={isTabVisible}
        isGlobalView={isGlobalView}
        isReadOnly={isReadOnly}
        isOffline={isOffline}
        scopes={state.scopes}
        allTaskTypes={state.allTaskTypes}
        taskGroups={state.taskGroups}
        draftJobs={state.draftJobs}
        projectSubTab={state.projectSubTab}
        scopedTasksCount={state.scopedTasks.length}
        scopedGroups={state.scopedGroups}
        activeWorktreesCount={state.activeWorktrees.length}
        statusFilter={state.statusFilter}
        groupFilter={state.groupFilter}
        statusFilterOptions={state.statusFilterOptions}
        viewMode={state.viewMode}
        causalMode={state.causalMode}
        mobileFilterOpen={state.mobileFilterOpen}
        mobileFilterCount={state.mobileFilterCount}
        skillsNeedsUpdate={skillsNeedsUpdate}
        confirmArchive={state.confirmArchive}
        busyAction={state.busyAction}
        detailTaskId={state.detailTaskId}
        newTaskDefaults={state.newTaskDefaults}
        aiDraftIntent={state.aiDraftIntent}
        memoryTarget={state.memoryTarget}
        onSelectTask={state.setDetailTaskId}
        onCloseDetailTask={state.closeDetailTask}
        onOpenBotSession={onOpenBotSession}
        onRequestUnlock={onRequestUnlock}
        onRefreshAll={() => void state.refreshAll()}
        onCloseNewTask={() => state.setNewTaskDefaults(null)}
        onOpenAICreate={state.handleOpenAICreate}
        onCloseAIDraft={() => state.setAiDraftIntent(null)}
        onDraftJobUpdated={state.upsertDraftJob}
        onDraftJobRemoved={state.removeDraftJob}
        onCloseMemory={() => state.setMemoryTarget(null)}
        onCloseMobileFilter={state.closeMobileFilter}
        onResetMobileFilters={state.resetMobileFilters}
        onProjectSubTabChange={state.setProjectSubTab}
        onStatusFilterChange={state.setStatusFilter}
        onGroupFilterChange={state.setGroupFilter}
        onViewModeChange={state.handleViewModeChange}
        onToggleCausalMode={state.toggleCausalMode}
        onOpenMachineSettings={onOpenMachineSettings}
        onConfirmArchiveChange={state.setConfirmArchive}
        onConfirmArchiveSubmit={() => state.handleArchiveTasks(true)}
      />
    </div>
  );
}
