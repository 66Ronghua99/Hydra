import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HydraClient, WriteSigner } from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY } from "../mobile/MobileBackStackContext.js";
import { getTaskStatusFilterOptions } from "./tasksUtils.js";
import { TasksModalsHost } from "./TasksModalsHost.js";

const mockBackLayers: Array<{
  id: string;
  active: boolean;
  priority: number;
  onBack: () => void;
}> = [];

vi.mock("../mobile/MobileBackStackContext.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mobile/MobileBackStackContext.js")>();
  return {
    ...actual,
    useMobileBackLayer: (cfg: {
      id: string;
      active: boolean;
      priority: number;
      onBack: () => void;
    }) => {
      mockBackLayers.push(cfg);
    },
  };
});

function baseProps(): React.ComponentProps<typeof TasksModalsHost> {
  return {
    client: {
      rpc: vi.fn(async () => ({})),
      onEvent: vi.fn(() => () => {}),
    } as unknown as HydraClient,
    vault: {
      isUnlocked: () => true,
      sign: vi.fn(),
    } as unknown as WriteSigner,
    machineId: "m-1",
    isMobile: false,
    isTabVisible: true,
    isGlobalView: true,
    isReadOnly: false,
    isOffline: false,
    scopes: [],
    allTaskTypes: [],
    taskGroups: [],
    draftJobs: [],
    projectSubTab: "tasks",
    scopedTasksCount: 0,
    scopedGroups: [],
    activeWorktreesCount: 0,
    statusFilter: "all",
    groupFilter: "all",
    statusFilterOptions: getTaskStatusFilterOptions("en"),
    viewMode: "blocks",
    causalMode: true,
    mobileFilterOpen: false,
    mobileFilterCount: 0,
    skillsNeedsUpdate: false,
    confirmArchive: false,
    busyAction: false,
    detailTaskId: null,
    newTaskDefaults: null,
    aiDraftIntent: null,
    memoryTarget: null,
    onSelectTask: vi.fn(),
    onCloseDetailTask: vi.fn(),
    onOpenBotSession: vi.fn(),
    onRequestUnlock: vi.fn(),
    onRefreshAll: vi.fn(),
    onCloseNewTask: vi.fn(),
    onOpenAICreate: vi.fn(),
    onCloseAIDraft: vi.fn(),
    onDraftJobUpdated: vi.fn(),
    onDraftJobRemoved: vi.fn(),
    onCloseMemory: vi.fn(),
    onCloseMobileFilter: vi.fn(),
    onResetMobileFilters: vi.fn(),
    onProjectSubTabChange: vi.fn(),
    onStatusFilterChange: vi.fn(),
    onGroupFilterChange: vi.fn(),
    onViewModeChange: vi.fn(),
    onToggleCausalMode: vi.fn(),
    onConfirmArchiveChange: vi.fn(),
    onConfirmArchiveSubmit: vi.fn(),
  };
}

describe("TasksModalsHost", () => {
  it("registers tasks:detail-drawer back layer only when tab is visible and detailTaskId is set", () => {
    mockBackLayers.length = 0;
    const onCloseDetailTask = vi.fn();
    renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksModalsHost
          {...baseProps()}
          isTabVisible={true}
          detailTaskId="tsk-42"
          onCloseDetailTask={onCloseDetailTask}
        />
      </I18nProvider>
    );

    expect(mockBackLayers).toHaveLength(1);
    expect(mockBackLayers[0]).toMatchObject({
      id: "tasks:detail-drawer",
      active: true,
      priority: MOBILE_BACK_PRIORITY.drawer,
    });
    mockBackLayers[0]!.onBack();
    expect(onCloseDetailTask).toHaveBeenCalledTimes(1);

    mockBackLayers.length = 0;
    renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksModalsHost
          {...baseProps()}
          isTabVisible={false}
          detailTaskId="tsk-42"
        />
      </I18nProvider>
    );
    expect(mockBackLayers[0]?.active).toBe(false);
  });

  it("renders mobile filter sheet when isMobile, mobileFilterOpen, and isTabVisible are true", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksModalsHost
          {...baseProps()}
          isMobile={true}
          mobileFilterOpen={true}
          isTabVisible={true}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="mobile-tasks-filter-sheet"');
  });
});
