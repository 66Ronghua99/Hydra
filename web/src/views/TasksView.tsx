import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  TaskHubDraftMode,
  VaultKeyManager,
} from "@hydra/protocol";
import { BotMemoryModal } from "../components/BotMemoryModal.js";
import { NewTaskModal } from "../components/NewTaskModal.js";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer.js";
import {
  AIDraftTaskHubModal,
  type AIDraftModalInitialIntent,
} from "../components/tasks/AIDraftTaskHubModal.js";
import { NeedsYouBanner } from "../components/tasks/NeedsYouBanner.js";
import { TaskHubDraftJobsStrip } from "../components/tasks/TaskHubDraftJobsStrip.js";
import { TasksGlobalContent } from "../components/tasks/TasksGlobalContent.js";
import { TasksHeaderBar } from "../components/tasks/TasksHeaderBar.js";
import { TasksMobileFilterSheet } from "../components/tasks/TasksMobileFilterSheet.js";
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
import { useIsCompactMobile } from "../components/mobile/useIsMobile.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import {
  buildPendingGroupsByScope,
  buildTaskCountByScope,
  groupGlobalTasksByProject,
  indexBotsByScopeAndId,
  indexTasksById,
  resolveActiveMachine,
  resolveTaskScopes,
  selectPendingApprovalGroups,
  selectScopedBots,
  selectScopedGroups,
  selectScopedOpenAsks,
  selectScopedTaskGroups,
  selectScopedTasks,
} from "../components/tasks/tasksSelectors.js";
import { useTasksActions } from "../components/tasks/useTasksActions.js";
import { useTasksData } from "../components/tasks/useTasksData.js";
import {
  filterVisibleTaskScopes,
  getTaskStatusFilterOptions,
} from "../components/tasks/tasksUtils.js";
import { useTranslation } from "../i18n/index.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../components/mobile/MobileBackStackContext.js";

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
  vault: VaultKeyManager;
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
  const [mobileFilterOpen, setMobileFilterOpen] = useState(initialMobileFilterSheetOpen);
  const statusFilterOptions = useMemo(() => getTaskStatusFilterOptions(locale), [locale]);
  const activeMachine = useMemo(
    () => resolveActiveMachine(machines, selectedMachineId),
    [machines, selectedMachineId]
  );

  const machineId = activeMachine?.machine_id ?? "";
  const prevMachineIdRef = useRef<string>(machineId);

  useEffect(() => {
    if (!isTabVisible) {
      setMobileFilterOpen(false);
      setConfirmArchive(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (prevMachineIdRef.current !== machineId) {
      prevMachineIdRef.current = machineId;
      setMobileFilterOpen(false);
      setConfirmArchive(false);
    }
  }, [machineId]);

  // "" means Global view; non-empty string means a canonical Project / Git Repo root.
  const [selectedScope, setSelectedScope] = useState<string>(defaultScope);
  const [projectSubTab, setProjectSubTab] = useState<ProjectSubTab>(defaultProjectSubTab);
  const [viewMode, setViewMode] = useState<TasksViewMode>(() => readStoredTasksViewMode());
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [causalMode, setCausalMode] = useState<boolean>(true);

  const handleViewModeChange = useCallback((next: TasksViewMode) => {
    setViewMode(next);
    writeStoredTasksViewMode(next);
  }, []);

  const [collapsedTaskGroups, setCollapsedTaskGroups] = useState<Record<string, boolean>>({});
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [bulkTrustTarget, setBulkTrustTarget] = useState<string | null>(null);

  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const closeTaskDetailDrawer = useCallback(() => setDetailTaskId(null), []);

  useMobileBackLayer({
    id: "tasks:detail-drawer",
    active: isTabVisible && isMobile && Boolean(detailTaskId),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeTaskDetailDrawer,
  });
  const [newTaskDefaults, setNewTaskDefaults] = useState<{
    scopeRoot: string;
    taskType?: string;
    taskGroupId?: string;
  } | null>(null);
  const [aiDraftIntent, setAiDraftIntent] = useState<AIDraftModalInitialIntent | null>(null);
  const [memoryTarget, setMemoryTarget] = useState<{
    scopeRoot: string;
    botId: string;
  } | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(initialConfirmArchive);
  const [confirmCancelGroupId, setConfirmCancelGroupId] = useState<string | null>(null);
  const [globalBotsExpandedOverride, setGlobalBotsExpandedOverride] = useState<boolean | null>(
    null
  );

  const copiedPromptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedPromptTimerRef.current !== null) {
        clearTimeout(copiedPromptTimerRef.current);
      }
    };
  }, []);

  const handleMachineSwitch = useCallback(() => {
    setCollapsedTaskGroups({});
    setSelectedScope("");
    setGroupFilter("all");
    setDetailTaskId(null);
    setNewTaskDefaults(null);
    setAiDraftIntent(null);
    setMemoryTarget(null);
    setConfirmArchive(false);
    setConfirmCancelGroupId(null);
    setGlobalBotsExpandedOverride(null);
  }, []);

  const {
    botsData,
    tasksData,
    taskGroups,
    draftJobs,
    worktrees,
    metrics,
    loading,
    err,
    setErr,
    refreshAll,
    upsertDraftJob,
    removeDraftJob,
  } = useTasksData({
    client,
    machineId,
    machineOnline: Boolean(activeMachine?.online),
    selectedScope,
    syncGeneration,
    onNeedsYouCountChange,
    onMachineSwitch: handleMachineSwitch,
    t,
  });

  const isReadOnly = activeMachine?.mode === "readonly";
  const isOffline = !activeMachine?.online;

  const handleOpenAICreate = useCallback(
    (mode: TaskHubDraftMode, scopeRoot: string) => {
      setAiDraftIntent({ kind: "compose", mode, scopeRoot });
    },
    []
  );

  const activeWorktrees = useMemo(() => filterActiveWorktrees(worktrees), [worktrees]);

  const {
    busyAction,
    busyDraftJobId,
    sendSigned,
    sendSignedBatch,
    cancelDraftJob,
    dismissDraftJob,
  } = useTasksActions({
    client,
    vault,
    machineId,
    refreshAll,
    onRequestUnlock,
    setErr,
    t,
    upsertDraftJob,
    removeDraftJob,
  });

  const scopes = useMemo(() => resolveTaskScopes(botsData), [botsData]);
  const allTasks = tasksData?.tasks ?? [];
  const allOpenAsks = tasksData?.open_asks ?? [];
  const allBots = botsData?.bots ?? [];
  const allGroups = botsData?.groups ?? [];
  const allTaskTypes = botsData?.task_types ?? [];
  const isGlobalView = selectedScope === "";

  const visibleScopes = useMemo(
    () => filterVisibleTaskScopes(scopes, allTasks, taskGroups, selectedScope),
    [scopes, allTasks, taskGroups, selectedScope]
  );
  const taskCountByScope = useMemo(() => buildTaskCountByScope(allTasks), [allTasks]);
  const scopedBots = useMemo(() => selectScopedBots(allBots, selectedScope), [allBots, selectedScope]);
  const scopedGroups = useMemo(() => selectScopedGroups(allGroups, selectedScope), [allGroups, selectedScope]);
  const scopedTaskGroups = useMemo(() => selectScopedTaskGroups(taskGroups, selectedScope), [taskGroups, selectedScope]);
  const allPendingApprovalGroups = useMemo(() => selectPendingApprovalGroups(taskGroups), [taskGroups]);
  const scopedPendingApprovalGroups = useMemo(() => selectPendingApprovalGroups(scopedTaskGroups), [scopedTaskGroups]);
  const pendingGroupsByScope = useMemo(() => buildPendingGroupsByScope(allPendingApprovalGroups), [allPendingApprovalGroups]);
  const scopedTasks = useMemo(
    () => selectScopedTasks(allTasks, selectedScope, statusFilter, groupFilter),
    [allTasks, selectedScope, statusFilter, groupFilter]
  );
  const scopedOpenAsks = useMemo(
    () => selectScopedOpenAsks(allOpenAsks, allTasks, selectedScope),
    [allOpenAsks, allTasks, selectedScope]
  );
  const taskById = useMemo(() => indexTasksById(allTasks), [allTasks]);
  const botById = useMemo(() => indexBotsByScopeAndId(scopedBots), [scopedBots]);
  const globalTasksByProject = useMemo(
    () => groupGlobalTasksByProject(scopedTasks, taskGroups, statusFilter, t("common.global")),
    [scopedTasks, taskGroups, statusFilter, t]
  );

  const copyInitPrompt = () => {
    const text =
      "Use the hydra-bot-init skill to inspect this repository, ask me 2-3 preferences, and generate .hydra/task-types.yaml and .hydra/bots/*/bot.yaml + SOUL.md validated with `hydra bot validate`.";
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(text);
    }
    setCopiedPrompt(true);
    if (copiedPromptTimerRef.current !== null) {
      clearTimeout(copiedPromptTimerRef.current);
    }
    copiedPromptTimerRef.current = setTimeout(() => {
      copiedPromptTimerRef.current = null;
      setCopiedPrompt(false);
    }, 2000);
  };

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

  const handleSelectScope = (scopeRoot: string) => {
    setSelectedScope(scopeRoot);
    setGroupFilter("all");
  };
  const handleArchiveTasks = (closeMobileSheet = false) => {
    setConfirmArchive(false);
    if (closeMobileSheet) setMobileFilterOpen(false);
    void sendSigned("archive_tasks", {
      project_root: selectedScope || undefined,
      older_than_hours: 0,
    });
  };
  const toggleTaskGroupCollapsed = (groupId: string) => {
    setCollapsedTaskGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  };
  const isWorkflowActive = viewMode === "workflow" && (isGlobalView || projectSubTab === "tasks");
  const clearFilters = () => {
    setStatusFilter("all");
    setGroupFilter("all");
  };
  const mobileFilterCount =
    (statusFilter !== "all" ? 1 : 0) +
    (!isGlobalView && groupFilter !== "all" ? 1 : 0) +
    (viewMode !== "blocks" ? 1 : 0) +
    (!isGlobalView && projectSubTab !== "tasks" ? 1 : 0);

  return (
    <div className="h-full flex flex-col bg-canvas text-fg overflow-hidden">
      <TasksHeaderBar
        isMobile={isMobile}
        isGlobalView={isGlobalView}
        selectedScope={selectedScope}
        projectSubTab={projectSubTab}
        visibleScopes={visibleScopes}
        allTasksCount={allTasks.length}
        scopedTasksCount={scopedTasks.length}
        taskCountByScope={taskCountByScope}
        metrics={metrics}
        loading={loading}
        busyAction={busyAction}
        isReadOnly={isReadOnly}
        isOffline={isOffline}
        skillsNeedsUpdate={skillsNeedsUpdate}
        confirmArchive={confirmArchive}
        mobileFilterCount={mobileFilterCount}
        onSelectScope={handleSelectScope}
        onRefresh={() => void refreshAll()}
        onOpenAICreate={handleOpenAICreate}
        onOpenNewTask={() => setNewTaskDefaults({ scopeRoot: selectedScope })}
        onOpenMobileFilter={() => setMobileFilterOpen(true)}
        onOpenMachineSettings={onOpenMachineSettings}
        onConfirmArchiveChange={setConfirmArchive}
        onArchiveTasks={() => handleArchiveTasks(false)}
      />

      {err && (
        <div className="mx-4 mt-3 rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger shrink-0">
          {err}
        </div>
      )}

      {/* Main 2-column layout inside standalone Tasks Tab: Scope Rail + Content */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {/* Left/Top Scope Navigation Rail (Desktop/Tablet; Mobile uses compact top scope dropdown) */}
        {!isMobile && (
          <TasksScopeRail
            visibleScopes={visibleScopes}
            selectedScope={selectedScope}
            allTasksCount={allTasks.length}
            allOpenAsks={allOpenAsks}
            taskGroups={taskGroups}
            taskCountByScope={taskCountByScope}
            pendingGroupsByScope={pendingGroupsByScope}
            onSelectScope={handleSelectScope}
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
            asks={scopedOpenAsks}
            pendingGroups={scopedPendingApprovalGroups}
            allTasks={allTasks}
            taskById={taskById}
            busyAction={busyAction}
            compactCollapsible={isWorkflowActive}
            onSelectTask={setDetailTaskId}
            onSignedAction={sendSigned}
          />

          <TaskHubDraftJobsStrip
            jobs={draftJobs}
            selectedScope={selectedScope}
            isReadOnly={isReadOnly}
            busyJobId={busyDraftJobId}
            onOpenProgress={(job) => setAiDraftIntent({ kind: "progress", job })}
            onOpenPreview={(job) => setAiDraftIntent({ kind: "preview", job })}
            onEditAndRetry={(job) => setAiDraftIntent({ kind: "retry", job })}
            onCancelJob={cancelDraftJob}
            onDismissJob={dismissDraftJob}
          />

          {isGlobalView ? (
            <TasksGlobalContent
              isMobile={isMobile}
              isWorkflowActive={isWorkflowActive}
              machineId={machineId}
              selectedScope={selectedScope}
              viewMode={viewMode}
              statusFilter={statusFilter}
              statusFilterOptions={statusFilterOptions}
              causalMode={causalMode}
              scopedTasks={scopedTasks}
              scopedTaskGroups={scopedTaskGroups}
              globalTasksByProject={globalTasksByProject}
              allBots={allBots}
              allTasksCount={allTasks.length}
              taskGroupsCount={taskGroups.length}
              collapsedTaskGroups={collapsedTaskGroups}
              confirmCancelGroupId={confirmCancelGroupId}
              globalBotsExpandedOverride={globalBotsExpandedOverride}
              copiedPrompt={copiedPrompt}
              busyAction={busyAction}
              isReadOnly={isReadOnly}
              isOffline={isOffline}
              bulkTrustOpen={bulkTrustTarget === "__global"}
              onStatusFilterChange={setStatusFilter}
              onViewModeChange={handleViewModeChange}
              onSelectScope={setSelectedScope}
              onSelectTask={setDetailTaskId}
              onOpenBotSession={onOpenBotSession}
              onSignedAction={sendSigned}
              onSignedBatchAction={sendSignedBatch}
              onCreateTask={setNewTaskDefaults}
              onOpenAICreate={handleOpenAICreate}
              onClearFilters={clearFilters}
              onToggleTaskGroupCollapsed={toggleTaskGroupCollapsed}
              onConfirmCancelGroupChange={setConfirmCancelGroupId}
              onToggleGlobalBotsExpanded={setGlobalBotsExpandedOverride}
              onCopyInitPrompt={copyInitPrompt}
              onOpenMemory={setMemoryTarget}
              onBulkTrustOpenChange={(open) =>
                setBulkTrustTarget(open ? "__global" : null)
              }
            />
          ) : (
            <TasksProjectContent
              isMobile={isMobile}
              isWorkflowActive={isWorkflowActive}
              machineId={machineId}
              selectedScope={selectedScope}
              projectSubTab={projectSubTab}
              viewMode={viewMode}
              statusFilter={statusFilter}
              groupFilter={groupFilter}
              statusFilterOptions={statusFilterOptions}
              causalMode={causalMode}
              scopedTasks={scopedTasks}
              scopedTaskGroups={scopedTaskGroups}
              scopedBots={scopedBots}
              scopedGroups={scopedGroups}
              botById={botById}
              activeWorktrees={activeWorktrees}
              collapsedTaskGroups={collapsedTaskGroups}
              confirmCancelGroupId={confirmCancelGroupId}
              copiedPrompt={copiedPrompt}
              busyAction={busyAction}
              isReadOnly={isReadOnly}
              isOffline={isOffline}
              bulkTrustTarget={bulkTrustTarget}
              onProjectSubTabChange={setProjectSubTab}
              onGroupFilterChange={setGroupFilter}
              onStatusFilterChange={setStatusFilter}
              onToggleCausalMode={() => setCausalMode((v) => !v)}
              onViewModeChange={handleViewModeChange}
              onSelectTask={setDetailTaskId}
              onOpenBotSession={onOpenBotSession}
              onSignedAction={sendSigned}
              onSignedBatchAction={sendSignedBatch}
              onCreateTask={setNewTaskDefaults}
              onOpenAICreate={handleOpenAICreate}
              onClearFilters={clearFilters}
              onToggleTaskGroupCollapsed={toggleTaskGroupCollapsed}
              onConfirmCancelGroupChange={setConfirmCancelGroupId}
              onCopyInitPrompt={copyInitPrompt}
              onOpenMemory={setMemoryTarget}
              onBulkTrustTargetChange={setBulkTrustTarget}
            />
          )}
        </div>
      </div>

      {/* Drawers & Modals */}
      {detailTaskId && (
        <TaskDetailDrawer
          client={client}
          vault={vault}
          machineId={machineId}
          taskId={detailTaskId}
          onClose={() => setDetailTaskId(null)}
          onSelectTask={setDetailTaskId}
          onOpenBotSession={(opts) => {
            setDetailTaskId(null);
            onOpenBotSession(opts);
          }}
          onRequestUnlock={onRequestUnlock}
          onMutated={() => void refreshAll()}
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
          onClose={() => setNewTaskDefaults(null)}
          onCreated={() => void refreshAll()}
          onRequestUnlock={onRequestUnlock}
          onSwitchToAI={(scope) => {
            setNewTaskDefaults(null);
            handleOpenAICreate("task", scope);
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
          onClose={() => setAiDraftIntent(null)}
          onJobUpdated={upsertDraftJob}
          onJobRemoved={removeDraftJob}
          onApplied={() => void refreshAll()}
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
          onClose={() => setMemoryTarget(null)}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Mobile Tasks Filter & View Bottom Sheet */}
      {isMobile && (
        <TasksMobileFilterSheet
          open={mobileFilterOpen && isTabVisible}
          isGlobalView={isGlobalView}
          projectSubTab={projectSubTab}
          scopedTasksCount={scopedTasks.length}
          scopedGroups={scopedGroups}
          activeWorktreesCount={activeWorktrees.length}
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
          onClose={() => {
            setMobileFilterOpen(false);
            setConfirmArchive(false);
          }}
          onResetFilters={() => {
            clearFilters();
            handleViewModeChange("blocks");
            setProjectSubTab("tasks");
          }}
          onProjectSubTabChange={setProjectSubTab}
          onStatusFilterChange={setStatusFilter}
          onGroupFilterChange={setGroupFilter}
          onViewModeChange={handleViewModeChange}
          onToggleCausalMode={() => setCausalMode((v) => !v)}
          onOpenMachineSettings={onOpenMachineSettings}
          onConfirmArchiveChange={setConfirmArchive}
          onConfirmArchiveSubmit={() => handleArchiveTasks(true)}
        />
      )}
    </div>
  );
}
