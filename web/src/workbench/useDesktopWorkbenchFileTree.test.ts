import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MachineInfo,
  SessionSummary,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  ResolvedRightFileTreeContext,
  WorkbenchState,
} from "./types.js";
import {
  useDesktopWorkbenchFileTree,
  type UseDesktopWorkbenchFileTreeOptions,
} from "./useDesktopWorkbenchFileTree.js";
import {
  coworkersTab,
  createInitialWorkbenchState,
  openWorkbenchTab,
  projectTab,
  sessionTabFromSummary,
} from "./workbenchState.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{
    deps?: unknown[];
    fn?: () => void | (() => void);
    cleanup?: () => void;
  }>,
  effectCursor: 0,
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

  const useMemo = ((factory: () => unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { value: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { value: factory(), deps };
    }
    return (hookState.slots[idx] as { value: unknown }).value;
  }) as unknown as typeof actual.useMemo;

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps };
    }
    return (hookState.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useCallback,
      useEffect,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

function resetHarness() {
  for (const entry of hookState.effects) {
    entry.cleanup?.();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
}

function flushEffects() {
  for (const entry of hookState.effects) {
    if (entry.fn) {
      entry.cleanup?.();
      const cleanup = entry.fn();
      entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      entry.fn = undefined;
    }
  }
}

function makeMachine(id: string, name = id): MachineInfo {
  return {
    machine_id: id,
    name,
    os: "darwin",
    online: true,
    mode: "control",
    last_seen_at: 1700000000,
    agents: ["agy"],
  } as MachineInfo;
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    machine_id: "m1",
    agent_type: "agy",
    session_id: "s1",
    project_id: "p1",
    project_name: "Alpha",
    project_path: "/repo/alpha",
    title: "Session 1",
    status: "idle",
    control_mode: "native",
    updated_at: "2026-01-02T00:00:00Z",
    ...overrides,
  } as SessionSummary;
}

function makeMount(overrides: Partial<WorkroomWorkspaceMount> = {}): WorkroomWorkspaceMount {
  return {
    id: "mnt-1",
    label: "Main Repo",
    path: "/repo/workroom",
    access: "rw",
    ...overrides,
  } as WorkroomWorkspaceMount;
}

function makeWorkroom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "room-1",
    title: "Room One",
    status: "active",
    ...overrides,
  } as WorkroomSummary;
}

function createHarness(initialOverrides: Partial<UseDesktopWorkbenchFileTreeOptions> = {}) {
  let wb: WorkbenchState =
    initialOverrides.wb ?? createInitialWorkbenchState({ machineId: "m1", machineName: "M1" });

  const rightFileTreeResolvedRef: React.MutableRefObject<ResolvedRightFileTreeContext> =
    initialOverrides.rightFileTreeResolvedRef ?? {
      current: {
        project: null,
        autoProject: null,
        source: null,
        autoSource: null,
        activeWorkroom: null,
        emptyReason: null,
      },
    };

  const openFileInWorkbench = vi.fn();
  const attachFileToVisibleSession = vi.fn();
  const openDiffInWorkbench = vi.fn();
  const findVisibleNativeSessionKey = vi.fn(() => null as string | null);

  let opts: UseDesktopWorkbenchFileTreeOptions = {
    wb,
    setWb: (next) => {
      wb = typeof next === "function" ? next(wb) : next;
      opts = { ...opts, wb };
    },
    machines: [makeMachine("m1", "M1")],
    sessions: [],
    focusedTabMachineId: "m1",
    workroomsByMachine: {},
    rightFileTreeResolvedRef,
    openFileInWorkbench,
    attachFileToVisibleSession,
    openDiffInWorkbench,
    findVisibleNativeSessionKey,
    ...initialOverrides,
  };

  let latest: ReturnType<typeof useDesktopWorkbenchFileTree>;

  const render = (nextOverrides?: Partial<UseDesktopWorkbenchFileTreeOptions>) => {
    if (nextOverrides) {
      if (nextOverrides.wb) wb = nextOverrides.wb;
      opts = { ...opts, ...nextOverrides, wb };
    }
    for (let pass = 0; pass < 6; pass++) {
      hookState.cursor = 0;
      hookState.effectCursor = 0;
      hookState.dirty = false;
      latest = useDesktopWorkbenchFileTree(opts);
      flushEffects();
      if (!hookState.dirty) break;
    }
    return latest!;
  };

  return {
    render,
    getWb: () => wb,
    rightFileTreeResolvedRef,
    openFileInWorkbench,
    attachFileToVisibleSession,
    openDiffInWorkbench,
    findVisibleNativeSessionKey,
  };
}

describe("useDesktopWorkbenchFileTree", () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it("enforces read-only mountAccess for archived workrooms and syncs rightFileTreeResolvedRef", () => {
    const cwTab = coworkersTab({ machineId: "m1", machineName: "M1" });
    const initialWb = {
      ...openWorkbenchTab(createInitialWorkbenchState(), cwTab, "active"),
      rightSidebarOpen: true,
    };

    const h = createHarness({
      wb: initialWb,
      workroomsByMachine: {
        m1: [makeWorkroom({ id: "room-1", status: "archived" })],
      },
    });

    let res = h.render();
    const mount = makeMount({ id: "mnt-rw", path: "/repo/archived-room", access: "rw" });
    const snap: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "workrooms",
      roomId: "room-1",
      roomTitle: "Archived Room",
      primaryMountId: "mnt-rw",
      mounts: [mount],
    };
    res.handleTabActiveWorkspaceChange(cwTab.id, snap);
    res = h.render();

    expect(res.rightFileTreeResolved.source).toBe("workroom");
    expect(res.rightFileTreeResolved.project?.roomId).toBe("room-1");
    expect(res.rightFileTreeResolved.project?.mountAccess).toBe("ro");
    expect(h.rightFileTreeResolvedRef.current).toBe(res.rightFileTreeResolved);
    expect(res.activeCoworkersMountId).toBe("mnt-rw");
    expect(res.activeCoworkersMachineId).toBe("m1");
  });

  it("clears manualProjectCtx when focusContextKey changes", () => {
    const s1 = makeSession({
      session_id: "s1",
      project_id: "p1",
      project_name: "Alpha",
      project_path: "/repo/alpha",
    });
    const s2 = makeSession({
      session_id: "s2",
      project_id: "p2",
      project_name: "Beta",
      project_path: "/repo/beta",
    });
    const wb1 = openWorkbenchTab(
      createInitialWorkbenchState(),
      sessionTabFromSummary(s1),
      "active"
    );

    const h = createHarness({ wb: wb1, sessions: [s1, s2] });
    let res = h.render();
    expect(res.rightFileTreeResolved.source).toBe("session");
    expect(res.rightFileTreeResolved.project?.projectPath).toBe("/repo/alpha");

    const manualProj: ActiveProjectContext = {
      machineId: "m1",
      projectId: "p2",
      projectName: "Beta",
      projectPath: "/repo/beta",
    };
    res.handleSelectRightTreeProject(manualProj);
    res = h.render();
    expect(res.rightFileTreeResolved.source).toBe("manual");
    expect(res.rightFileTreeResolved.project?.projectPath).toBe("/repo/beta");

    // Switching active tab changes focusContextKey and clears the manual override.
    const wb2 = openWorkbenchTab(wb1, projectTab({
      machineId: "m1",
      projectId: "p3",
      projectName: "Gamma",
      projectPath: "/repo/gamma",
    }), "active");
    res = h.render({ wb: wb2 });
    expect(res.rightFileTreeResolved.source).toBe("tab");
    expect(res.rightFileTreeResolved.project?.projectPath).toBe("/repo/gamma");
  });

  it("prunes stale coworkers workspace snapshots on tab close and machine removal", () => {
    const cwTab = coworkersTab({ machineId: "m1", machineName: "M1" });
    const wbWithCw = openWorkbenchTab(createInitialWorkbenchState(), cwTab, "active");
    const h = createHarness({
      wb: wbWithCw,
      machines: [makeMachine("m1", "M1"), makeMachine("m2", "M2")],
    });

    let res = h.render();
    const mount = makeMount({ id: "mnt-1", path: "/repo/room1" });
    res.handleTabActiveWorkspaceChange(cwTab.id, {
      machineId: "m1",
      subView: "workrooms",
      roomId: "room-1",
      roomTitle: "Room One",
      primaryMountId: "mnt-1",
      mounts: [mount],
    });
    res = h.render();
    expect(res.rightFileTreeResolved.source).toBe("workroom");

    // Removing machine m1 prunes its coworkers context snapshot.
    res = h.render({ machines: [makeMachine("m2", "M2")] });
    expect(res.rightFileTreeResolved.source).not.toBe("workroom");

    // Re-add machine m1 & snapshot, then close the coworkers tab to verify tab-close pruning.
    res = h.render({ machines: [makeMachine("m1", "M1"), makeMachine("m2", "M2")] });
    res.handleTabActiveWorkspaceChange(cwTab.id, {
      machineId: "m1",
      subView: "workrooms",
      roomId: "room-1",
      roomTitle: "Room One",
      primaryMountId: "mnt-1",
      mounts: [mount],
    });
    res = h.render();
    expect(res.rightFileTreeResolved.source).toBe("workroom");

    const wbWithoutCw = createInitialWorkbenchState({ machineId: "m1", machineName: "M1" });
    res = h.render({ wb: wbWithoutCw });
    expect(res.rightFileTreeResolved.source).not.toBe("workroom");

    // Re-opening the same coworkers tab ID should not resurrect the pruned snapshot.
    res = h.render({ wb: wbWithCw });
    expect(res.rightFileTreeResolved.source).not.toBe("workroom");
  });

  it("handleBrowseWorkspace focuses the pane and opens the right sidebar for both room and standalone mounts", () => {
    const cwTab = coworkersTab({ machineId: "m1", machineName: "M1" });
    const baseWb = openWorkbenchTab(createInitialWorkbenchState(), cwTab, "active");
    const splitWb: WorkbenchState = {
      ...baseWb,
      rightSidebarOpen: false,
      activePaneId: "secondary",
      panes: [
        baseWb.panes[0]!,
        { id: "secondary", tabs: [cwTab], activeTabId: cwTab.id },
      ],
    };

    const h = createHarness({ wb: splitWb });
    let res = h.render();

    const mountA = makeMount({ id: "mnt-a", label: "Mount A", path: "/repo/a" });
    const mountB = makeMount({ id: "mnt-b", label: "Mount B", path: "/repo/b" });
    res.handleTabActiveWorkspaceChange(cwTab.id, {
      machineId: "m1",
      subView: "workrooms",
      roomId: "room-1",
      roomTitle: "Room One",
      primaryMountId: "mnt-a",
      mounts: [mountA, mountB],
    });
    res = h.render();

    // Browsing with roomId selects that mount, focuses the pane, and opens rightSidebar.
    res.handleBrowseWorkspace("primary", {
      machineId: "m1",
      roomId: "room-1",
      mount: mountB,
      effectivePath: "/repo/b",
    });
    res = h.render();
    expect(h.getWb().activePaneId).toBe("primary");
    expect(h.getWb().rightSidebarOpen).toBe(true);
    expect(res.rightFileTreeResolved.project?.projectPath).toBe("/repo/b");
    expect(res.activeCoworkersMountId).toBe("mnt-b");

    // Browsing without roomId sets manualProjectCtx with pathBaseName fallback when label is empty.
    res.handleBrowseWorkspace("primary", {
      machineId: "m1",
      mount: makeMount({ id: "mnt-c", label: "", path: "/repo/custom-ws" }),
      effectivePath: "/repo/custom-ws",
    });
    res = h.render();
    expect(h.getWb().activePaneId).toBe("primary");
    expect(h.getWb().rightSidebarOpen).toBe(true);
    expect(res.rightFileTreeResolved.source).toBe("manual");
    expect(res.rightFileTreeResolved.project?.projectPath).toBe("/repo/custom-ws");
    expect(res.rightFileTreeResolved.project?.projectName).toBe("custom-ws");
  });

  it("handleSelectRightTreeProject clears manual override when matching autoProject and delegates file/attach/diff actions", () => {
    const s1 = makeSession({
      session_id: "s1",
      project_id: "p1",
      project_name: "Alpha",
      project_path: "/repo/alpha",
    });
    const wb = openWorkbenchTab(
      createInitialWorkbenchState(),
      sessionTabFromSummary(s1),
      "active"
    );

    const h = createHarness({ wb, sessions: [s1] });
    h.findVisibleNativeSessionKey.mockReturnValue("m1:agy:s1");
    let res = h.render();

    const otherProj: ActiveProjectContext = {
      machineId: "m1",
      projectId: "p2",
      projectName: "Beta",
      projectPath: "/repo/beta",
    };
    res.handleSelectRightTreeProject(otherProj);
    res = h.render();
    expect(res.rightFileTreeResolved.source).toBe("manual");
    expect(res.rightFileTreeResolved.project?.projectPath).toBe("/repo/beta");

    // Selecting the autoProject clears manual override and returns source to "session".
    res.handleSelectRightTreeProject({
      machineId: "m1",
      projectId: "p1",
      projectName: "Alpha",
      projectPath: "/repo/alpha",
    });
    res = h.render();
    expect(res.rightFileTreeResolved.source).toBe("session");
    expect(res.canAttachRightTreeFile).toBe(true);

    res.handleOpenRightTreeFile("src/index.ts", "side", { initialEditMode: true });
    expect(h.openFileInWorkbench).toHaveBeenCalledWith(
      res.rightFileTreeResolved.project,
      "src/index.ts",
      "side",
      undefined,
      { initialEditMode: true }
    );

    res.handleAttachRightTreeFile("src/index.ts");
    expect(h.attachFileToVisibleSession).toHaveBeenCalledWith(
      "m1",
      "/repo/alpha",
      "src/index.ts"
    );

    res.handleOpenRightTreeDiff();
    expect(h.openDiffInWorkbench).toHaveBeenCalledWith(
      res.rightFileTreeResolved.project,
      "side"
    );
  });
});
