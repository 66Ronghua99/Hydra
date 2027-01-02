import { afterEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, MachineInfo, WriteSigner } from "@hydra/protocol";
import { translate, type TranslateFn } from "../../i18n/index.js";
import { useTasksViewState } from "./useTasksViewState.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>,
  cleanups: new Map<number, () => void>(),
  lastDataOpts: null as { onMachineSwitch?: () => void } | null,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useRef = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { val: fn(), deps };
    }
    return (hookState.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps };
    }
    return (hookState.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { deps };
      hookState.effects.push({ idx, fn, deps });
    }
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

vi.mock("./useTasksData.js", () => ({
  useTasksData: (opts: { onMachineSwitch?: () => void }) => {
    hookState.lastDataOpts = opts;
    return {
      botsData: null,
      tasksData: null,
      taskGroups: [],
      draftJobs: [],
      worktrees: [],
      metrics: null,
      loading: false,
      err: null,
      setErr: vi.fn(),
      refreshAll: vi.fn(async () => {}),
      upsertDraftJob: vi.fn(),
      removeDraftJob: vi.fn(),
    };
  },
}));

vi.mock("./useTasksActions.js", () => ({
  useTasksActions: () => ({
    busyAction: false,
    busyDraftJobId: null,
    sendSigned: vi.fn(async () => true),
    sendSignedBatch: vi.fn(async () => true),
    cancelDraftJob: vi.fn(async () => {}),
    dismissDraftJob: vi.fn(async () => {}),
  }),
}));

const t: TranslateFn = (key, params) => translate("en", key, params);

const machines: MachineInfo[] = [
  {
    machine_id: "m-1",
    name: "Mac-1",
    online: true,
    mode: "rw",
    last_seen: 1700000000,
    capabilities: [],
  } as unknown as MachineInfo,
  {
    machine_id: "m-2",
    name: "Mac-2",
    online: true,
    mode: "rw",
    last_seen: 1700000000,
    capabilities: [],
  } as unknown as MachineInfo,
];

function resetHarness() {
  for (const cleanup of hookState.cleanups.values()) {
    cleanup();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.cleanups.clear();
  hookState.lastDataOpts = null;
}

function renderHook(overrides: Partial<Parameters<typeof useTasksViewState>[0]> = {}) {
  const opts: Parameters<typeof useTasksViewState>[0] = {
    client: {} as HydraClient,
    vault: {} as WriteSigner,
    machines,
    selectedMachineId: "m-1",
    isTabVisible: true,
    syncGeneration: 0,
    defaultScope: "",
    defaultProjectSubTab: "tasks",
    initialMobileFilterSheetOpen: false,
    initialConfirmArchive: false,
    onRequestUnlock: vi.fn(),
    locale: "en",
    t,
    ...overrides,
  };

  let result!: ReturnType<typeof useTasksViewState>;
  for (let pass = 0; pass < 6; pass++) {
    hookState.cursor = 0;
    hookState.dirty = false;
    hookState.effects = [];
    result = useTasksViewState(opts);
    const pending = hookState.effects.splice(0);
    for (const eff of pending) {
      const prevCleanup = hookState.cleanups.get(eff.idx);
      if (prevCleanup) prevCleanup();
      const nextCleanup = eff.fn();
      if (typeof nextCleanup === "function") {
        hookState.cleanups.set(eff.idx, nextCleanup);
      } else {
        hookState.cleanups.delete(eff.idx);
      }
    }
    if (!hookState.dirty) break;
  }
  return result;
}

describe("useTasksViewState", () => {
  afterEach(() => {
    resetHarness();
    vi.restoreAllMocks();
  });

  it("resets mobileFilterOpen and confirmArchive when tab becomes hidden", () => {
    let state = renderHook({
      initialMobileFilterSheetOpen: true,
      initialConfirmArchive: true,
      isTabVisible: true,
    });
    expect(state.mobileFilterOpen).toBe(true);
    expect(state.confirmArchive).toBe(true);

    state = renderHook({
      initialMobileFilterSheetOpen: true,
      initialConfirmArchive: true,
      isTabVisible: false,
    });
    expect(state.mobileFilterOpen).toBe(false);
    expect(state.confirmArchive).toBe(false);
  });

  it("resets mobileFilterOpen, confirmArchive, and transient modal/filter state on machine switch", () => {
    let state = renderHook({
      selectedMachineId: "m-1",
      defaultScope: "/repo/a",
      initialMobileFilterSheetOpen: true,
      initialConfirmArchive: true,
    });
    state.setDetailTaskId("tsk-1");
    state.setNewTaskDefaults({ scopeRoot: "/repo/a" });
    state.setMemoryTarget({ scopeRoot: "/repo/a", botId: "dev-bot" });
    state.setConfirmCancelGroupId("tg-1");
    state.setGlobalBotsExpandedOverride(true);
    state.setGroupFilter("g-1");
    state.toggleTaskGroupCollapsed("tg-1");

    state = renderHook({ selectedMachineId: "m-1", defaultScope: "/repo/a" });
    expect(state.detailTaskId).toBe("tsk-1");
    expect(state.groupFilter).toBe("g-1");
    expect(state.collapsedTaskGroups["tg-1"]).toBe(true);

    // Switch machine and trigger useTasksData's onMachineSwitch callback
    state = renderHook({ selectedMachineId: "m-2", defaultScope: "/repo/a" });
    hookState.lastDataOpts?.onMachineSwitch?.();
    state = renderHook({ selectedMachineId: "m-2", defaultScope: "/repo/a" });

    expect(state.mobileFilterOpen).toBe(false);
    expect(state.confirmArchive).toBe(false);
    expect(state.selectedScope).toBe("");
    expect(state.groupFilter).toBe("all");
    expect(state.detailTaskId).toBeNull();
    expect(state.newTaskDefaults).toBeNull();
    expect(state.aiDraftIntent).toBeNull();
    expect(state.memoryTarget).toBeNull();
    expect(state.confirmCancelGroupId).toBeNull();
    expect(state.globalBotsExpandedOverride).toBeNull();
    expect(state.collapsedTaskGroups).toEqual({});
  });

  it("computes mobileFilterCount, isWorkflowActive, and clearFilters accurately", () => {
    let state = renderHook({ defaultScope: "/repo/a", defaultProjectSubTab: "tasks" });
    expect(state.mobileFilterCount).toBe(0);
    expect(state.isWorkflowActive).toBe(false);

    state.setStatusFilter("running");
    state.setGroupFilter("grp-1");
    state.handleViewModeChange("workflow");
    state = renderHook({ defaultScope: "/repo/a", defaultProjectSubTab: "tasks" });
    expect(state.mobileFilterCount).toBe(3);
    expect(state.isWorkflowActive).toBe(true);

    // Switching to non-tasks project subtab disables workflow mode and adds 1 mobile filter badge
    state.setProjectSubTab("groups");
    state = renderHook({ defaultScope: "/repo/a", defaultProjectSubTab: "tasks" });
    expect(state.isWorkflowActive).toBe(false);
    expect(state.mobileFilterCount).toBe(4);

    // clearFilters resets statusFilter and groupFilter back to "all"
    state.clearFilters();
    state = renderHook({ defaultScope: "/repo/a", defaultProjectSubTab: "tasks" });
    expect(state.statusFilter).toBe("all");
    expect(state.groupFilter).toBe("all");
    expect(state.mobileFilterCount).toBe(2);
  });
});
