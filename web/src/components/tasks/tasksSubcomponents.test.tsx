import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  BotGroupSummary,
  BotSummary,
  ProjectScopeSummary,
  TaskGroupSummary,
  TaskMetricsResponse,
  TaskSummary,
  WorktreeInfo,
} from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { TasksGlobalContent } from "./TasksGlobalContent.js";
import { TasksHeaderBar } from "./TasksHeaderBar.js";
import { TasksMobileFilterSheet } from "./TasksMobileFilterSheet.js";
import {
  filterActiveWorktrees,
  TasksProjectContent,
} from "./TasksProjectContent.js";
import { getTaskStatusFilterOptions } from "./tasksUtils.js";

const statusOpts = getTaskStatusFilterOptions("en");

const scopes: ProjectScopeSummary[] = [
  {
    scope_root: "",
    name: "Global",
    is_git_repo: false,
    bot_count: 1,
    running_tasks: 1,
    needs_you_count: 0,
  },
  {
    scope_root: "/repo/hydra",
    name: "hydra",
    is_git_repo: true,
    bot_count: 2,
    running_tasks: 0,
    needs_you_count: 1,
  },
];

const sampleMetrics: TaskMetricsResponse = {
  running_tasks: 2,
  queued_tasks: 3,
  needs_you_tasks: 1,
  success_rate_pct: 92,
  avg_duration_sec: 125,
  gate_block_pct: 8,
} as TaskMetricsResponse;

const sampleTask: TaskSummary = {
  id: "tsk-1",
  type: "dev.code",
  title: "Refactor TasksView",
  status: "running",
  project_root: "/repo/hydra",
  project_name: "hydra",
  created_at: 1700000000,
  updated_at: 1700000000,
} as TaskSummary;

const sampleBot: BotSummary = {
  id: "dev-bot",
  name: "Dev Bot",
  scope_root: "/repo/hydra",
  trusted: true,
  accepts: ["dev.code"],
  emits: ["code.review"],
} as unknown as BotSummary;

const sampleBotGroup: BotGroupSummary = {
  id: "dev-pipeline",
  name: "Dev Pipeline",
  scope_root: "/repo/hydra",
  bot_ids: ["dev-bot"],
  entry_types: ["dev.code"],
  edges: [],
};

const sampleTaskGroup: TaskGroupSummary = {
  id: "tg-1",
  title: "Refactor Group",
  project_root: "/repo/hydra",
  project_name: "hydra",
  status: "active",
  counts: { total: 1, running: 1 },
} as unknown as TaskGroupSummary;

const sampleWorktrees: WorktreeInfo[] = [
  {
    task_id: "tsk-active",
    task_title: "Active WT",
    task_status: "running",
    bot_id: "dev-bot",
    project_root: "/repo/hydra",
    worktree_path: "/tmp/wt/tsk-active",
    branch_name: "hydra/dev-bot/tsk-active",
    exists_on_disk: true,
    created_at: 1700000000,
  },
  {
    task_id: "tsk-cleaned",
    task_title: "Cleaned WT",
    task_status: "completed",
    bot_id: "dev-bot",
    project_root: "/repo/hydra",
    worktree_path: "/tmp/wt/tsk-cleaned",
    branch_name: "hydra/dev-bot/tsk-cleaned",
    exists_on_disk: false,
    created_at: 1699900000,
  },
];

describe("TasksHeaderBar", () => {
  const baseProps = {
    isMobile: false,
    isGlobalView: true,
    selectedScope: "",
    projectSubTab: "tasks" as const,
    visibleScopes: scopes,
    allTasksCount: 4,
    scopedTasksCount: 4,
    taskCountByScope: new Map([["/repo/hydra", 3]]),
    metrics: sampleMetrics,
    loading: false,
    busyAction: false,
    isReadOnly: false,
    isOffline: false,
    skillsNeedsUpdate: false,
    confirmArchive: false,
    mobileFilterCount: 0,
    onSelectScope: vi.fn(),
    onRefresh: vi.fn(),
    onOpenAICreate: vi.fn(),
    onOpenNewTask: vi.fn(),
    onOpenMobileFilter: vi.fn(),
    onOpenMachineSettings: vi.fn(),
    onConfirmArchiveChange: vi.fn(),
    onArchiveTasks: vi.fn(),
  };

  it("renders desktop toolbar, archive confirmation, and accessible Insights metrics strip", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksHeaderBar {...baseProps} confirmArchive={true} />
      </I18nProvider>
    );

    expect(html).toContain("Workflow");
    expect(html).toContain("flex-wrap");
    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("92%");
    expect(html).toContain("8%");
  });

  it("renders compact mobile 2-row header with readonly/offline gating and filter badge", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksHeaderBar
          {...baseProps}
          isMobile={true}
          isReadOnly={true}
          mobileFilterCount={2}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="mobile-tasks-header"');
    expect(html).toContain('data-testid="mobile-tasks-scope-select"');
    expect(html).toMatch(/<button[^>]*data-testid="tasks-ai-create-btn"[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*data-testid="mobile-tasks-new-btn"[^>]*disabled=""/);
    expect(html).toContain('data-testid="mobile-tasks-filter-btn"');
    expect(html).toContain("(2)");
  });
});

describe("TasksMobileFilterSheet", () => {
  const baseProps = {
    open: true,
    isGlobalView: false,
    projectSubTab: "tasks" as const,
    scopedTasksCount: 2,
    scopedGroups: [sampleBotGroup],
    activeWorktreesCount: 1,
    statusFilter: "all",
    groupFilter: "all",
    statusFilterOptions: statusOpts,
    viewMode: "blocks" as const,
    causalMode: true,
    mobileFilterCount: 1,
    skillsNeedsUpdate: false,
    confirmArchive: false,
    busyAction: false,
    isReadOnly: false,
    isOffline: false,
    onClose: vi.fn(),
    onResetFilters: vi.fn(),
    onProjectSubTabChange: vi.fn(),
    onStatusFilterChange: vi.fn(),
    onGroupFilterChange: vi.fn(),
    onViewModeChange: vi.fn(),
    onToggleCausalMode: vi.fn(),
    onOpenMachineSettings: vi.fn(),
    onConfirmArchiveChange: vi.fn(),
    onConfirmArchiveSubmit: vi.fn(),
  };

  it("renders project sub-tabs, pipeline filter, view switcher, and suppresses when closed", () => {
    const openHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksMobileFilterSheet {...baseProps} />
      </I18nProvider>
    );

    expect(openHtml).toContain('data-testid="mobile-tasks-filter-sheet"');
    expect(openHtml).toContain('data-testid="mobile-tasks-subtab-tasks"');
    expect(openHtml).toContain('data-testid="mobile-tasks-subtab-groups"');
    expect(openHtml).toContain('data-testid="mobile-tasks-subtab-worktrees"');
    expect(openHtml).toContain('data-testid="mobile-tasks-group-filter"');
    expect(openHtml).toContain("Dev Pipeline");

    const closedHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksMobileFilterSheet {...baseProps} open={false} />
      </I18nProvider>
    );
    expect(closedHtml).not.toContain('data-testid="mobile-tasks-filter-sheet"');
  });

  it("gates archive button and two-step confirmation when readonly or offline", () => {
    const roHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksMobileFilterSheet {...baseProps} isReadOnly={true} />
      </I18nProvider>
    );
    expect(roHtml).toMatch(/<button[^>]*data-testid="mobile-tasks-archive-btn"[^>]*disabled=""/);

    const confirmOfflineHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksMobileFilterSheet {...baseProps} isOffline={true} confirmArchive={true} />
      </I18nProvider>
    );
    expect(confirmOfflineHtml).toContain('data-testid="mobile-tasks-archive-confirm"');
    expect(confirmOfflineHtml).toMatch(
      /<button[^>]*data-testid="mobile-tasks-archive-confirm-btn"[^>]*disabled=""/
    );
  });
});

describe("TasksGlobalContent", () => {
  const baseProps = {
    isMobile: false,
    isWorkflowActive: false,
    machineId: "m-1",
    selectedScope: "",
    viewMode: "blocks" as const,
    statusFilter: "all",
    statusFilterOptions: statusOpts,
    causalMode: true,
    scopedTasks: [sampleTask],
    scopedTaskGroups: [sampleTaskGroup],
    globalTasksByProject: [
      {
        name: "hydra",
        root: "/repo/hydra",
        tasks: [sampleTask],
        groups: [sampleTaskGroup],
      },
    ],
    allBots: [sampleBot],
    allTasksCount: 1,
    taskGroupsCount: 1,
    collapsedTaskGroups: {},
    confirmCancelGroupId: null,
    globalBotsExpandedOverride: null,
    copiedPrompt: false,
    busyAction: false,
    isReadOnly: false,
    isOffline: false,
    bulkTrustOpen: false,
    onStatusFilterChange: vi.fn(),
    onViewModeChange: vi.fn(),
    onSelectScope: vi.fn(),
    onSelectTask: vi.fn(),
    onOpenBotSession: vi.fn(),
    onSignedAction: vi.fn(async () => {}),
    onSignedBatchAction: vi.fn(async () => {}),
    onCreateTask: vi.fn(),
    onOpenAICreate: vi.fn(),
    onClearFilters: vi.fn(),
    onToggleTaskGroupCollapsed: vi.fn(),
    onConfirmCancelGroupChange: vi.fn(),
    onToggleGlobalBotsExpanded: vi.fn(),
    onCopyInitPrompt: vi.fn(),
    onOpenMemory: vi.fn(),
    onBulkTrustOpenChange: vi.fn(),
  };

  it("renders cross-project task sections and view switcher in blocks mode", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksGlobalContent {...baseProps} />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="tasks-view-mode-switcher"');
    expect(html).toContain("hydra");
    expect(html).toContain("Refactor TasksView");
  });

  it("renders workflow graph suspense container in workflow mode", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksGlobalContent {...baseProps} viewMode="workflow" isWorkflowActive={true} />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="workflow-graph-panel"');
  });
});

describe("TasksProjectContent", () => {
  const activeWorktrees = filterActiveWorktrees(sampleWorktrees);

  const baseProps = {
    isMobile: false,
    isWorkflowActive: false,
    machineId: "m-1",
    selectedScope: "/repo/hydra",
    projectSubTab: "tasks" as const,
    viewMode: "blocks" as const,
    statusFilter: "all",
    groupFilter: "all",
    statusFilterOptions: statusOpts,
    causalMode: true,
    scopedTasks: [sampleTask],
    scopedTaskGroups: [sampleTaskGroup],
    scopedBots: [sampleBot],
    scopedGroups: [sampleBotGroup],
    botById: new Map([[`${sampleBot.scope_root}|${sampleBot.id}`, sampleBot]]),
    activeWorktrees,
    collapsedTaskGroups: {},
    confirmCancelGroupId: null,
    copiedPrompt: false,
    busyAction: false,
    isReadOnly: false,
    isOffline: false,
    bulkTrustTarget: null,
    onProjectSubTabChange: vi.fn(),
    onGroupFilterChange: vi.fn(),
    onStatusFilterChange: vi.fn(),
    onToggleCausalMode: vi.fn(),
    onViewModeChange: vi.fn(),
    onSelectTask: vi.fn(),
    onOpenBotSession: vi.fn(),
    onSignedAction: vi.fn(async () => {}),
    onSignedBatchAction: vi.fn(async () => {}),
    onCreateTask: vi.fn(),
    onOpenAICreate: vi.fn(),
    onClearFilters: vi.fn(),
    onToggleTaskGroupCollapsed: vi.fn(),
    onConfirmCancelGroupChange: vi.fn(),
    onCopyInitPrompt: vi.fn(),
    onOpenMemory: vi.fn(),
    onBulkTrustTargetChange: vi.fn(),
  };

  it("filters out cleaned worktrees and renders only active on-disk worktrees", () => {
    expect(activeWorktrees).toHaveLength(1);
    expect(activeWorktrees[0]?.worktree_path).toBe("/tmp/wt/tsk-active");

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksProjectContent {...baseProps} projectSubTab="worktrees" />
      </I18nProvider>
    );

    expect(html).toContain("hydra/dev-bot/tsk-active");
    expect(html).toContain("/tmp/wt/tsk-active");
    expect(html).not.toContain("/tmp/wt/tsk-cleaned");
  });

  it("gates Bot Pipelines AI workflow CTA when readonly or offline", () => {
    const roHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksProjectContent {...baseProps} projectSubTab="groups" isReadOnly={true} />
      </I18nProvider>
    );
    expect(roHtml).toMatch(/<button[^>]*data-testid="bots-ai-create-btn"[^>]*disabled=""/);

    const offlineHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksProjectContent {...baseProps} projectSubTab="groups" isOffline={true} />
      </I18nProvider>
    );
    expect(offlineHtml).toMatch(/<button[^>]*data-testid="bots-ai-create-btn"[^>]*disabled=""/);
  });
});
