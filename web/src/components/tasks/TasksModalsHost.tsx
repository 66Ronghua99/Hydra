import React from "react";
import type {
  BotGroupSummary,
  HydraClient,
  ProjectScopeSummary,
  SessionSummary,
  TaskGroupSummary,
  TaskHubDraftJob,
  TaskHubDraftMode,
  TaskTypeSummary,
  WriteSigner,
} from "@hydra/protocol";
import { BotMemoryModal } from "../BotMemoryModal.js";
import { NewTaskModal } from "../NewTaskModal.js";
import { TaskDetailDrawer } from "../TaskDetailDrawer.js";
import {
  AIDraftTaskHubModal,
  type AIDraftModalInitialIntent,
} from "./AIDraftTaskHubModal.js";
import { TasksMobileFilterSheet } from "./TasksMobileFilterSheet.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../mobile/MobileBackStackContext.js";
import type { ProjectSubTab } from "./TasksProjectContent.js";
import type { TasksViewMode } from "./TasksViewModeSwitcher.js";

interface TasksModalsHostProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  isMobile: boolean;
  isTabVisible: boolean;
  isGlobalView: boolean;
  isReadOnly: boolean;
  isOffline: boolean;
  scopes: ProjectScopeSummary[];
  allTaskTypes: TaskTypeSummary[];
  taskGroups: TaskGroupSummary[];
  draftJobs: TaskHubDraftJob[];
  projectSubTab: ProjectSubTab;
  scopedTasksCount: number;
  scopedGroups: ReadonlyArray<BotGroupSummary>;
  activeWorktreesCount: number;
  statusFilter: string;
  groupFilter: string;
  statusFilterOptions: ReadonlyArray<{ value: string; label: string }>;
  viewMode: TasksViewMode;
  causalMode: boolean;
  mobileFilterOpen: boolean;
  mobileFilterCount: number;
  skillsNeedsUpdate: boolean;
  confirmArchive: boolean;
  busyAction: boolean;
  detailTaskId: string | null;
  newTaskDefaults: {
    scopeRoot: string;
    taskType?: string;
    taskGroupId?: string;
  } | null;
  aiDraftIntent: AIDraftModalInitialIntent | null;
  memoryTarget: {
    scopeRoot: string;
    botId: string;
  } | null;
  onSelectTask: (taskId: string | null) => void;
  onCloseDetailTask: () => void;
  onOpenBotSession: (opts: {
    machineId: string;
    agentType: string;
    sessionId: string;
    projectPath: string;
    title: string;
    status?: SessionSummary["status"];
  }) => void;
  onRequestUnlock: () => void;
  onRefreshAll: () => void;
  onCloseNewTask: () => void;
  onOpenAICreate: (mode: TaskHubDraftMode, scopeRoot: string) => void;
  onCloseAIDraft: () => void;
  onDraftJobUpdated: (job: TaskHubDraftJob) => void;
  onDraftJobRemoved: (jobId: string) => void;
  onCloseMemory: () => void;
  onCloseMobileFilter: () => void;
  onResetMobileFilters: () => void;
  onProjectSubTabChange: (tab: ProjectSubTab) => void;
  onStatusFilterChange: (status: string) => void;
  onGroupFilterChange: (group: string) => void;
  onViewModeChange: (mode: TasksViewMode) => void;
  onToggleCausalMode: () => void;
  onOpenMachineSettings?: () => void;
  onConfirmArchiveChange: (open: boolean) => void;
  onConfirmArchiveSubmit: () => void;
}

export function TasksModalsHost({
  client,
  vault,
  machineId,
  isMobile,
  isTabVisible,
  isGlobalView,
  isReadOnly,
  isOffline,
  scopes,
  allTaskTypes,
  taskGroups,
  draftJobs,
  projectSubTab,
  scopedTasksCount,
  scopedGroups,
  activeWorktreesCount,
  statusFilter,
  groupFilter,
  statusFilterOptions,
  viewMode,
  causalMode,
  mobileFilterOpen,
  mobileFilterCount,
  skillsNeedsUpdate,
  confirmArchive,
  busyAction,
  detailTaskId,
  newTaskDefaults,
  aiDraftIntent,
  memoryTarget,
  onSelectTask,
  onCloseDetailTask,
  onOpenBotSession,
  onRequestUnlock,
  onRefreshAll,
  onCloseNewTask,
  onOpenAICreate,
  onCloseAIDraft,
  onDraftJobUpdated,
  onDraftJobRemoved,
  onCloseMemory,
  onCloseMobileFilter,
  onResetMobileFilters,
  onProjectSubTabChange,
  onStatusFilterChange,
  onGroupFilterChange,
  onViewModeChange,
  onToggleCausalMode,
  onOpenMachineSettings,
  onConfirmArchiveChange,
  onConfirmArchiveSubmit,
}: TasksModalsHostProps) {
  useMobileBackLayer({
    id: "tasks:detail-drawer",
    active: isTabVisible && Boolean(detailTaskId),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: onCloseDetailTask,
  });

  return (
    <>
      {detailTaskId && (
        <TaskDetailDrawer
          client={client}
          vault={vault}
          machineId={machineId}
          taskId={detailTaskId}
          onClose={onCloseDetailTask}
          onSelectTask={onSelectTask}
          onOpenBotSession={(opts) => {
            onCloseDetailTask();
            onOpenBotSession(opts);
          }}
          onRequestUnlock={onRequestUnlock}
          onMutated={onRefreshAll}
        />
      )}

      {newTaskDefaults && (
        <NewTaskModal
          client={client}
          vault={vault}
          machineId={machineId}
          scopes={scopes}
          taskTypes={allTaskTypes}
          taskGroups={taskGroups}
          defaultScopeRoot={newTaskDefaults.scopeRoot}
          defaultTaskType={newTaskDefaults.taskType}
          defaultTaskGroupId={newTaskDefaults.taskGroupId}
          onClose={onCloseNewTask}
          onCreated={onRefreshAll}
          onRequestUnlock={onRequestUnlock}
          onSwitchToAI={(scope) => {
            onCloseNewTask();
            onOpenAICreate("task", scope);
          }}
        />
      )}

      {aiDraftIntent && (
        <AIDraftTaskHubModal
          client={client}
          vault={vault}
          machineId={machineId}
          isReadOnly={isReadOnly}
          scopes={scopes}
          draftJobs={draftJobs}
          initialIntent={aiDraftIntent}
          onClose={onCloseAIDraft}
          onJobUpdated={onDraftJobUpdated}
          onJobRemoved={onDraftJobRemoved}
          onApplied={onRefreshAll}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {memoryTarget && (
        <BotMemoryModal
          client={client}
          vault={vault}
          machineId={machineId}
          scopeRoot={memoryTarget.scopeRoot}
          botId={memoryTarget.botId}
          onClose={onCloseMemory}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {isMobile && (
        <TasksMobileFilterSheet
          open={mobileFilterOpen && isTabVisible}
          isGlobalView={isGlobalView}
          projectSubTab={projectSubTab}
          scopedTasksCount={scopedTasksCount}
          scopedGroups={scopedGroups}
          activeWorktreesCount={activeWorktreesCount}
          statusFilter={statusFilter}
          groupFilter={groupFilter}
          statusFilterOptions={statusFilterOptions}
          viewMode={viewMode}
          causalMode={causalMode}
          mobileFilterCount={mobileFilterCount}
          skillsNeedsUpdate={skillsNeedsUpdate}
          confirmArchive={confirmArchive}
          busyAction={busyAction}
          isReadOnly={isReadOnly}
          isOffline={isOffline}
          onClose={onCloseMobileFilter}
          onResetFilters={onResetMobileFilters}
          onProjectSubTabChange={onProjectSubTabChange}
          onStatusFilterChange={onStatusFilterChange}
          onGroupFilterChange={onGroupFilterChange}
          onViewModeChange={onViewModeChange}
          onToggleCausalMode={onToggleCausalMode}
          onOpenMachineSettings={onOpenMachineSettings}
          onConfirmArchiveChange={onConfirmArchiveChange}
          onConfirmArchiveSubmit={onConfirmArchiveSubmit}
        />
      )}
    </>
  );
}
