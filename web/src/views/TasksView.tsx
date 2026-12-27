import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  BarChart3,
  FolderGit2,
  GitBranch,
  GitFork,
  Globe,
  LayoutList,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
  Workflow,
} from "lucide-react";
import {
  ActionCancelTaskHubDraft,
  ActionDismissTaskHubDraft,
  type CancelTaskHubDraftResponse,
  type DismissTaskHubDraftResponse,
  type HydraClient,
  type MachineInfo,
  type SessionSummary,
  type TaskHubDraftMode,
  type VaultKeyManager,
  type WorktreeInfo,
} from "@hydra/protocol";
import { BotMemoryModal } from "../components/BotMemoryModal.js";
import { NewTaskModal } from "../components/NewTaskModal.js";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer.js";
import { Tooltip } from "../components/Tooltip.js";
import {
  AIDraftTaskHubModal,
  type AIDraftModalInitialIntent,
} from "../components/tasks/AIDraftTaskHubModal.js";
import {
  BotGroupCard,
  ColdStartCard,
  GlobalBotsSection,
} from "../components/tasks/BotRegistryPanels.js";
import { NeedsYouBanner } from "../components/tasks/NeedsYouBanner.js";
import { TaskHubDraftJobsStrip } from "../components/tasks/TaskHubDraftJobsStrip.js";
import { TaskGroupsAndStandaloneSection } from "../components/tasks/TaskGroupSection.js";
import { TaskList } from "../components/tasks/TaskList.js";
import { TasksScopeRail } from "../components/tasks/TasksScopeRail.js";
import { MobileBottomSheet } from "../components/mobile/MobileBottomSheet.js";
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
const LazyWorkflowGraphPanel = React.lazy(() =>
  import("../components/tasks/workflow/WorkflowGraphPanel.js").then((m) => ({
    default: m.WorkflowGraphPanel,
  }))
);
import {
  filterVisibleTaskScopes,
  formatDuration,
  formatTaskStatus,
  getTaskStatusFilterOptions,
  statusBadgeClass,
} from "../components/tasks/tasksUtils.js";
import { useTranslation } from "../i18n/index.js";

export type TasksViewMode = "blocks" | "workflow";
export const TASKS_VIEW_MODE_STORAGE_KEY = "actrls.tasks.viewMode";

export function readStoredTasksViewMode(
  storage?: Pick<Storage, "getItem"> | null
): TasksViewMode {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!store) return "blocks";
    return store.getItem(TASKS_VIEW_MODE_STORAGE_KEY) === "workflow"
      ? "workflow"
      : "blocks";
  } catch {
    return "blocks";
  }
}

export function writeStoredTasksViewMode(
  mode: TasksViewMode,
  storage?: Pick<Storage, "setItem"> | null
): void {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    store?.setItem(TASKS_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore restricted/unavailable storage (SSR, private mode, quota)
  }
}

export function TasksViewModeSwitcher({
  value,
  onChange,
}: {
  value: TasksViewMode;
  onChange: (mode: TasksViewMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="group"
      aria-label={t("tasks.viewMode.groupAria")}
      data-testid="tasks-view-mode-switcher"
      className="inline-flex items-center rounded-lg border border-line bg-surface p-0.5 shrink-0"
    >
      <Tooltip content={t("tasks.viewMode.blocksTooltip")} side="bottom">
        <button
          type="button"
          data-testid="tasks-view-mode-blocks"
          aria-pressed={value === "blocks"}
          onClick={() => onChange("blocks")}
          className={`h-6 inline-flex items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition ${
            value === "blocks"
              ? "bg-accent-subtle text-accent-text border border-accent-line"
              : "text-fg-muted hover:text-fg-secondary border border-transparent"
          }`}
        >
          <LayoutList className="h-3.5 w-3.5 shrink-0" />
          <span>{t("tasks.viewMode.blocks")}</span>
        </button>
      </Tooltip>
      <Tooltip content={t("tasks.viewMode.graphTooltip")} side="bottom">
        <button
          type="button"
          data-testid="tasks-view-mode-workflow"
          aria-pressed={value === "workflow"}
          onClick={() => onChange("workflow")}
          className={`h-6 inline-flex items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition ${
            value === "workflow"
              ? "bg-accent-subtle text-accent-text border border-accent-line"
              : "text-fg-muted hover:text-fg-secondary border border-transparent"
          }`}
        >
          <GitFork className="h-3.5 w-3.5 shrink-0" />
          <span>{t("tasks.viewMode.graph")}</span>
        </button>
      </Tooltip>
    </div>
  );
}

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

type ProjectSubTab = "tasks" | "groups" | "worktrees";

export function filterActiveWorktrees(worktrees: WorktreeInfo[]): WorktreeInfo[] {
  return worktrees.filter((wt) => wt.exists_on_disk);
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
  const [newTaskDefaults, setNewTaskDefaults] = useState<{
    scopeRoot: string;
    taskType?: string;
    taskGroupId?: string;
  } | null>(null);
  const [aiDraftIntent, setAiDraftIntent] = useState<AIDraftModalInitialIntent | null>(null);
  const [busyDraftJobId, setBusyDraftJobId] = useState<string | null>(null);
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
    setBusyDraftJobId(null);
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

  const handleCancelDraftJob = useCallback(
    async (jobId: string) => {
      if (!machineId) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      setBusyDraftJobId(jobId);
      setErr("");
      try {
        const env = await vault.signWriteEnvelope(machineId, ActionCancelTaskHubDraft, {
          job_id: jobId,
        });
        const resp = await client.rpc<CancelTaskHubDraftResponse>(
          machineId,
          ActionCancelTaskHubDraft,
          env
        );
        if (resp.error) {
          setErr(resp.error.message);
          return;
        }
        if (resp.payload?.job) {
          upsertDraftJob(resp.payload.job);
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : t("tasks.aiDraft.preview.cancelFailed"));
      } finally {
        setBusyDraftJobId(null);
      }
    },
    [client, machineId, onRequestUnlock, setErr, t, upsertDraftJob, vault]
  );

  const handleDismissDraftJob = useCallback(
    async (jobId: string) => {
      if (!machineId) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return;
      }
      setBusyDraftJobId(jobId);
      setErr("");
      try {
        const env = await vault.signWriteEnvelope(machineId, ActionDismissTaskHubDraft, {
          job_id: jobId,
        });
        const resp = await client.rpc<DismissTaskHubDraftResponse>(
          machineId,
          ActionDismissTaskHubDraft,
          env
        );
        if (resp.error) {
          setErr(resp.error.message);
          return;
        }
        removeDraftJob(jobId);
      } catch (e) {
        setErr(e instanceof Error ? e.message : t("tasks.aiDraft.preview.dismissFailed"));
      } finally {
        setBusyDraftJobId(null);
      }
    },
    [client, machineId, onRequestUnlock, removeDraftJob, setErr, t, vault]
  );

  const activeWorktrees = useMemo(() => filterActiveWorktrees(worktrees), [worktrees]);

  const { busyAction, sendSigned, sendSignedBatch } = useTasksActions({
    client,
    vault,
    machineId,
    refreshAll,
    onRequestUnlock,
    setErr,
    t,
  });

  const scopes = useMemo(() => resolveTaskScopes(botsData), [botsData]);

  const allTasks = tasksData?.tasks ?? [];
  const allOpenAsks = tasksData?.open_asks ?? [];
  const allBots = botsData?.bots ?? [];
  const allGroups = botsData?.groups ?? [];
  const allTaskTypes = botsData?.task_types ?? [];

  const visibleScopes = useMemo(
    () => filterVisibleTaskScopes(scopes, allTasks, taskGroups, selectedScope),
    [scopes, allTasks, taskGroups, selectedScope]
  );

  const taskCountByScope = useMemo(() => buildTaskCountByScope(allTasks), [allTasks]);

  const isGlobalView = selectedScope === "";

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
      {isMobile ? (
        /* Compact Mobile 2-Row Top Chrome (<= 82px total) */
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
              onChange={(e) => {
                setSelectedScope(e.target.value);
                setGroupFilter("all");
              }}
              className="h-7 min-w-0 max-w-[175px] flex-1 rounded-md border border-line bg-input px-2 text-xs font-medium text-fg truncate"
            >
              {visibleScopes.map((sc) => {
                const isGlob = sc.scope_root === "";
                const count = isGlob ? allTasks.length : (taskCountByScope.get(sc.scope_root) ?? 0);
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
                onClick={() => void refreshAll()}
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
                  handleOpenAICreate(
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
                  setNewTaskDefaults({ scopeRoot: selectedScope });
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
                    count: scopedTasks.length,
                    unit:
                      scopedTasks.length === 1
                        ? t("tasks.scopes.taskSingular")
                        : t("tasks.scopes.taskPlural"),
                  })}
            </span>

            <button
              type="button"
              data-testid="mobile-tasks-filter-btn"
              onClick={() => setMobileFilterOpen(true)}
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
      ) : (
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
                onClick={() => {
                  setConfirmArchive(false);
                  void sendSigned("archive_tasks", {
                    project_root: selectedScope || undefined,
                    older_than_hours: 0,
                  });
                }}
                className="rounded bg-warning-solid hover:opacity-90 px-1.5 py-0.5 text-[10.5px] font-medium text-accent-fg"
              >
                {t("tasks.archive.confirm")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmArchive(false)}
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
                onClick={() => setConfirmArchive(true)}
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
              onClick={() => void refreshAll()}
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
                handleOpenAICreate(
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
              onClick={() => setNewTaskDefaults({ scopeRoot: selectedScope })}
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
      )}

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
            onSelectScope={(scopeRoot) => {
              setSelectedScope(scopeRoot);
              setGroupFilter("all");
            }}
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
            onCancelJob={handleCancelDraftJob}
            onDismissJob={handleDismissDraftJob}
          />

          {isGlobalView ? (
            /* ---- GLOBAL VIEW: Task-first cross-project overview + collapsible Bots below | Workflow DAG ---- */
            <div
              className={
                isWorkflowActive ? "flex-1 min-h-0 flex flex-col gap-3" : "space-y-4"
              }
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
                    onChange={(e) => setStatusFilter(e.target.value)}
                    className="rounded-md border border-line bg-input px-2 py-1 text-xs text-fg"
                  >
                    {statusFilterOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <TasksViewModeSwitcher value={viewMode} onChange={handleViewModeChange} />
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
                      tasks={scopedTasks}
                      groups={scopedTaskGroups}
                      hasActiveFilter={statusFilter !== "all"}
                      includeProjectBadge
                      busyAction={busyAction}
                      onSelectTask={setDetailTaskId}
                      onOpenBotSession={onOpenBotSession}
                      onSignedAction={sendSigned}
                      onCreateTask={() => setNewTaskDefaults({ scopeRoot: selectedScope })}
                      onAICreate={() =>
                        handleOpenAICreate(
                          allBots.length === 0 ? "workflow" : "task",
                          selectedScope
                        )
                      }
                      onClearFilters={clearFilters}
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
                      <TaskList tasks={[]} causalMode={causalMode} onSelectTask={setDetailTaskId} />
                    ) : (
                      <div className="space-y-3">
                        {globalTasksByProject.map((sec) => (
                          <div key={sec.root || "__global"} className="space-y-1.5">
                            <div className="flex items-center justify-between">
                              <button
                                type="button"
                                onClick={() => setSelectedScope(sec.root)}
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
                              onConfirmCancelGroupChange={setConfirmCancelGroupId}
                              busyAction={busyAction}
                              onToggleCollapse={toggleTaskGroupCollapsed}
                              onSignedAction={sendSigned}
                              onAddTaskToGroup={(g) =>
                                setNewTaskDefaults({
                                  scopeRoot: g.project_root,
                                  taskGroupId: g.id,
                                })
                              }
                              renderTasks={(items) => (
                                <TaskList
                                  tasks={items}
                                  causalMode={causalMode}
                                  onSelectTask={setDetailTaskId}
                                />
                              )}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <GlobalBotsSection
                    bots={allBots}
                    hasAnyTasksOrGroups={allTasks.length > 0 || taskGroups.length > 0}
                    expandedOverride={globalBotsExpandedOverride}
                    onToggleExpanded={setGlobalBotsExpandedOverride}
                    copiedPrompt={copiedPrompt}
                    busyAction={busyAction}
                    isReadOnly={isReadOnly}
                    isOffline={isOffline}
                    onCopyInitPrompt={copyInitPrompt}
                    onOpenMemory={setMemoryTarget}
                    onSignedAction={sendSigned}
                    onSignedBatchAction={sendSignedBatch}
                    onOpenAICreate={handleOpenAICreate}
                    bulkTrustOpen={bulkTrustTarget === "__global"}
                    onBulkTrustOpenChange={(open) =>
                      setBulkTrustTarget(open ? "__global" : null)
                    }
                  />
                </>
              )}
            </div>
          ) : (
            /* ---- PROJECT / GIT REPO VIEW: Tasks | Bot Groups | Worktrees ---- */
            <div
              className={
                isWorkflowActive ? "flex-1 min-h-0 flex flex-col gap-3" : "space-y-4"
              }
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
                      onClick={() => setProjectSubTab(tab.id)}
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
                        onChange={(e) => setGroupFilter(e.target.value)}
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
                      onChange={(e) => setStatusFilter(e.target.value)}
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
                          onClick={() => setCausalMode((v) => !v)}
                          className="h-7 rounded-md border border-line bg-input px-2.5 text-xs text-fg-secondary hover:bg-hover"
                        >
                          {causalMode ? t("tasks.viewCausal") : t("tasks.viewFlat")}
                        </button>
                      </Tooltip>
                    )}
                    <TasksViewModeSwitcher value={viewMode} onChange={handleViewModeChange} />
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
                        tasks={scopedTasks}
                        groups={scopedTaskGroups}
                        hasActiveFilter={statusFilter !== "all" || groupFilter !== "all"}
                        busyAction={busyAction}
                        onSelectTask={setDetailTaskId}
                        onOpenBotSession={onOpenBotSession}
                        onSignedAction={sendSigned}
                        onCreateTask={() => setNewTaskDefaults({ scopeRoot: selectedScope })}
                        onAICreate={() =>
                          handleOpenAICreate(
                            scopedBots.length === 0 ? "workflow" : "task",
                            selectedScope
                          )
                        }
                        onClearFilters={clearFilters}
                      />
                    </React.Suspense>
                  </div>
                ) : (
                  <TaskGroupsAndStandaloneSection
                    groups={scopedTaskGroups}
                    tasks={scopedTasks}
                    hasActiveFilter={statusFilter !== "all" || groupFilter !== "all"}
                    collapsedGroups={collapsedTaskGroups}
                    confirmCancelGroupId={confirmCancelGroupId}
                    onConfirmCancelGroupChange={setConfirmCancelGroupId}
                    busyAction={busyAction}
                    onToggleCollapse={toggleTaskGroupCollapsed}
                    onSignedAction={sendSigned}
                    onAddTaskToGroup={(g) =>
                      setNewTaskDefaults({
                        scopeRoot: g.project_root,
                        taskGroupId: g.id,
                      })
                    }
                    renderTasks={(items) => (
                      <TaskList
                        tasks={items}
                        causalMode={causalMode}
                        onSelectTask={setDetailTaskId}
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
                    onCopyInitPrompt={copyInitPrompt}
                    onSignedAction={sendSigned}
                    onOpenAICreate={handleOpenAICreate}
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
                        onClick={() => handleOpenAICreate("workflow", selectedScope)}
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
                        onDispatchEntry={setNewTaskDefaults}
                        onOpenMemory={setMemoryTarget}
                        onSignedAction={sendSigned}
                        onSignedBatchAction={sendSignedBatch}
                        bulkTrustOpen={bulkTrustTarget === `${g.scope_root}|${g.id}`}
                        onBulkTrustOpenChange={(open) =>
                          setBulkTrustTarget(open ? `${g.scope_root}|${g.id}` : null)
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
                              void sendSigned("cleanup_worktree", {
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
        <MobileBottomSheet
          open={mobileFilterOpen && isTabVisible}
          title={t("tasks.mobile.filterSheetTitle")}
          closeAriaLabel={t("common.close")}
          testId="mobile-tasks-filter-sheet"
          onClose={() => {
            setMobileFilterOpen(false);
            setConfirmArchive(false);
          }}
          headerExtra={
            mobileFilterCount > 0 ? (
              <button
                type="button"
                onClick={() => {
                  clearFilters();
                  handleViewModeChange("blocks");
                  setProjectSubTab("tasks");
                }}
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
                      data-testid={`mobile-tasks-subtab-${tab.id}`}
                      onClick={() => setProjectSubTab(tab.id)}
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
                onChange={(e) => setStatusFilter(e.target.value)}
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
                  onChange={(e) => setGroupFilter(e.target.value)}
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
                <TasksViewModeSwitcher value={viewMode} onChange={handleViewModeChange} />
                {!isGlobalView && viewMode === "blocks" && (
                  <button
                    type="button"
                    onClick={() => setCausalMode((v) => !v)}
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
                      setMobileFilterOpen(false);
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
                        onClick={() => setConfirmArchive(false)}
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
                          setConfirmArchive(false);
                          setMobileFilterOpen(false);
                          void sendSigned("archive_tasks", {
                            project_root: selectedScope || undefined,
                            older_than_hours: 0,
                          });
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
                      setConfirmArchive(true);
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
      )}
    </div>
  );
}
