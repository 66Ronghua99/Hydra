import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HydraClient,
  MachineInfo,
  TaskHubDraftMode,
  WriteSigner,
} from "@hydra/protocol";
import type { Locale, TranslateFn } from "../../i18n/index.js";
import type { AIDraftModalInitialIntent } from "./AIDraftTaskHubModal.js";
import {
  filterActiveWorktrees,
  type ProjectSubTab,
} from "./TasksProjectContent.js";
import {
  readStoredTasksViewMode,
  writeStoredTasksViewMode,
  type TasksViewMode,
} from "./TasksViewModeSwitcher.js";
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
} from "./tasksSelectors.js";
import {
  copyBotInitPrompt,
  filterVisibleTaskScopes,
  getTaskStatusFilterOptions,
} from "./tasksUtils.js";
import { useTasksActions } from "./useTasksActions.js";
import { useTasksData } from "./useTasksData.js";

interface UseTasksViewStateOptions {
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  selectedMachineId: string | null;
  isTabVisible: boolean;
  syncGeneration: number;
  defaultScope: string;
  defaultProjectSubTab: ProjectSubTab;
  initialMobileFilterSheetOpen: boolean;
  initialConfirmArchive: boolean;
  onRequestUnlock: () => void;
  onNeedsYouCountChange?: (count: number) => void;
  locale: Locale;
  t: TranslateFn;
}

export function useTasksViewState({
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
}: UseTasksViewStateOptions) {
  const [mobileFilterOpen, setMobileFilterOpen] = useState(initialMobileFilterSheetOpen);
  const statusFilterOptions = useMemo(() => getTaskStatusFilterOptions(locale), [locale]);
  const activeMachine = useMemo(
    () => resolveActiveMachine(machines, selectedMachineId),
    [machines, selectedMachineId]
  );

  const machineId = activeMachine?.machine_id ?? "";
  const prevMachineIdRef = useRef<string>(machineId);

  // "" means Global view; non-empty string means a canonical Project / Git Repo root.
  const [selectedScope, setSelectedScope] = useState<string>(defaultScope);
  const [projectSubTab, setProjectSubTab] = useState<ProjectSubTab>(defaultProjectSubTab);
  const [viewMode, setViewMode] = useState<TasksViewMode>(() => readStoredTasksViewMode());
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [causalMode, setCausalMode] = useState<boolean>(true);

  const [collapsedTaskGroups, setCollapsedTaskGroups] = useState<Record<string, boolean>>({});
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [bulkTrustTarget, setBulkTrustTarget] = useState<string | null>(null);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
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

  useEffect(() => {
    return () => {
      if (copiedPromptTimerRef.current !== null) {
        clearTimeout(copiedPromptTimerRef.current);
      }
    };
  }, []);

  const handleViewModeChange = useCallback((next: TasksViewMode) => {
    setViewMode(next);
    writeStoredTasksViewMode(next);
  }, []);

  const closeDetailTask = useCallback(() => setDetailTaskId(null), []);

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
  const scopedBots = useMemo(
    () => selectScopedBots(allBots, selectedScope),
    [allBots, selectedScope]
  );
  const scopedGroups = useMemo(
    () => selectScopedGroups(allGroups, selectedScope),
    [allGroups, selectedScope]
  );
  const scopedTaskGroups = useMemo(
    () => selectScopedTaskGroups(taskGroups, selectedScope),
    [taskGroups, selectedScope]
  );
  const allPendingApprovalGroups = useMemo(
    () => selectPendingApprovalGroups(taskGroups),
    [taskGroups]
  );
  const scopedPendingApprovalGroups = useMemo(
    () => selectPendingApprovalGroups(scopedTaskGroups),
    [scopedTaskGroups]
  );
  const pendingGroupsByScope = useMemo(
    () => buildPendingGroupsByScope(allPendingApprovalGroups),
    [allPendingApprovalGroups]
  );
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

  const copyInitPrompt = useCallback(() => {
    void copyBotInitPrompt().then((ok) => {
      if (!ok) return;
      setCopiedPrompt(true);
      if (copiedPromptTimerRef.current !== null) {
        clearTimeout(copiedPromptTimerRef.current);
      }
      copiedPromptTimerRef.current = setTimeout(() => {
        copiedPromptTimerRef.current = null;
        setCopiedPrompt(false);
      }, 2000);
    });
  }, []);

  const handleSelectScope = useCallback((scopeRoot: string) => {
    setSelectedScope(scopeRoot);
    setGroupFilter("all");
  }, []);

  const handleArchiveTasks = useCallback(
    (closeMobileSheet = false) => {
      setConfirmArchive(false);
      if (closeMobileSheet) setMobileFilterOpen(false);
      void sendSigned("archive_tasks", {
        project_root: selectedScope || undefined,
        older_than_hours: 0,
      });
    },
    [selectedScope, sendSigned]
  );

  const toggleTaskGroupCollapsed = useCallback((groupId: string) => {
    setCollapsedTaskGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }, []);

  const clearFilters = useCallback(() => {
    setStatusFilter("all");
    setGroupFilter("all");
  }, []);

  const toggleCausalMode = useCallback(() => {
    setCausalMode((v) => !v);
  }, []);

  const closeMobileFilter = useCallback(() => {
    setMobileFilterOpen(false);
    setConfirmArchive(false);
  }, []);

  const resetMobileFilters = useCallback(() => {
    clearFilters();
    handleViewModeChange("blocks");
    setProjectSubTab("tasks");
  }, [clearFilters, handleViewModeChange]);

  const isWorkflowActive = viewMode === "workflow" && (isGlobalView || projectSubTab === "tasks");
  const mobileFilterCount =
    (statusFilter !== "all" ? 1 : 0) +
    (!isGlobalView && groupFilter !== "all" ? 1 : 0) +
    (viewMode !== "blocks" ? 1 : 0) +
    (!isGlobalView && projectSubTab !== "tasks" ? 1 : 0);

  return {
    activeMachine,
    machineId,
    isReadOnly,
    isOffline,
    isGlobalView,
    isWorkflowActive,
    statusFilterOptions,
    selectedScope,
    setSelectedScope,
    projectSubTab,
    setProjectSubTab,
    viewMode,
    handleViewModeChange,
    statusFilter,
    setStatusFilter,
    groupFilter,
    setGroupFilter,
    causalMode,
    toggleCausalMode,
    collapsedTaskGroups,
    toggleTaskGroupCollapsed,
    copiedPrompt,
    copyInitPrompt,
    bulkTrustTarget,
    setBulkTrustTarget,
    detailTaskId,
    setDetailTaskId,
    closeDetailTask,
    newTaskDefaults,
    setNewTaskDefaults,
    aiDraftIntent,
    setAiDraftIntent,
    memoryTarget,
    setMemoryTarget,
    confirmArchive,
    setConfirmArchive,
    confirmCancelGroupId,
    setConfirmCancelGroupId,
    globalBotsExpandedOverride,
    setGlobalBotsExpandedOverride,
    mobileFilterOpen,
    setMobileFilterOpen,
    mobileFilterCount,
    closeMobileFilter,
    resetMobileFilters,
    scopes,
    visibleScopes,
    allTasks,
    allOpenAsks,
    allBots,
    allTaskTypes,
    taskGroups,
    draftJobs,
    metrics,
    loading,
    err,
    refreshAll,
    upsertDraftJob,
    removeDraftJob,
    activeWorktrees,
    busyAction,
    busyDraftJobId,
    sendSigned,
    sendSignedBatch,
    cancelDraftJob,
    dismissDraftJob,
    taskCountByScope,
    scopedBots,
    scopedGroups,
    scopedTaskGroups,
    scopedPendingApprovalGroups,
    pendingGroupsByScope,
    scopedTasks,
    scopedOpenAsks,
    taskById,
    botById,
    globalTasksByProject,
    handleOpenAICreate,
    handleSelectScope,
    handleArchiveTasks,
    clearFilters,
  };
}
