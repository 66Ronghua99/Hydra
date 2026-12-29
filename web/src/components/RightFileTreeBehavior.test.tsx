import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HydraClient,
  MachineInfo,
  VaultKeyManager,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { WorkbenchPaneTabBar } from "./WorkbenchPaneTabBar.js";
import { RightFileTreeSidebar } from "./RightFileTreeSidebar.js";
import { CoworkersView } from "../views/CoworkersView.js";
import { WorkroomRightRail } from "./coworkers/WorkroomRightRail.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  ResolvedRightFileTreeContext,
  WorkbenchPaneState,
} from "../workbench/types.js";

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

  const useMemo = ((fn: () => unknown) => fn()) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useContext = ((ctx: React.Context<unknown>) => {
    return (ctx as unknown as { _currentValue: unknown })._currentValue;
  }) as unknown as typeof actual.useContext;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
      useContext,
    },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
    useContext,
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

function renderHarness<T>(fn: () => T): T {
  let out!: T;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    out = fn();
    flushEffects();
    if (!hookState.dirty) break;
  }
  return out;
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const item of n) walk(item);
      return;
    }
    const el = n as React.ReactElement<Record<string, unknown>>;
    if (el.props) {
      if (predicate(el)) out.push(el);
      walk(el.props.children);
    }
  };
  walk(node);
  return out;
}

function invokeMemo<P>(
  comp: React.FunctionComponent<P> | React.MemoExoticComponent<React.FunctionComponent<P>>,
  props: P
): React.ReactNode {
  const fn =
    typeof comp === "function"
      ? (comp as (p: P) => React.ReactNode)
      : (comp as unknown as { type: (p: P) => React.ReactNode }).type;
  return fn(props);
}

afterEach(() => {
  resetHarness();
});

describe("WorkbenchPaneTabBar Files button focus-steal prevention", () => {
  it("calls e.stopPropagation() on mousedown for top-right Files toggle button so split focus stays intact", () => {
    const pane: WorkbenchPaneState = {
      id: "secondary",
      tabs: [{ id: "inbox", kind: "inbox", title: "Inbox" }],
      activeTabId: "inbox",
    };
    const onToggleRightSidebar = vi.fn();

    const tree = renderHarness(() =>
      invokeMemo(WorkbenchPaneTabBar, {
        pane,
        currentTab: pane.tabs[0]!,
        sessions: [],
        isSplit: true,
        isFocused: false,
        isRightmostPane: true,
        rightSidebarOpen: false,
        dragTab: null,
        dropIndicator: null,
        isTabDragEvent: () => false,
        renderTabIcon: () => null,
        onStartTabDrag: vi.fn(),
        onUpdateDropIndicator: vi.fn(),
        onDropTab: vi.fn(),
        onEndTabDrag: vi.fn(),
        onSelectTab: vi.fn(),
        onCloseTab: vi.fn(),
        onSplitRight: vi.fn(),
        onMoveTabToOtherPane: vi.fn(),
        onToggleRightSidebar,
      })
    );

    const toggleBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "toggle-files-sidebar-btn"
    )[0]!;
    expect(toggleBtn).toBeDefined();

    const stopPropagation = vi.fn();
    (toggleBtn.props.onMouseDown as (e: { stopPropagation: () => void }) => void)({
      stopPropagation,
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    (toggleBtn.props.onClick as () => void)();
    expect(onToggleRightSidebar).toHaveBeenCalledTimes(1);
  });
});

describe("RightFileTreeSidebar interactive switcher & Back-to-Auto callbacks", () => {
  it("routes Workroom mount clicks to onSelectWorkroomMount, other projects to onSelectProject, and Back to onReturnToAuto", () => {
    const mount1: WorkroomWorkspaceMount = {
      id: "ws-hydra",
      path: "/Users/cory/codes/Hydra",
      label: "Hydra",
      access: "rw",
      is_primary: true,
    };
    const mount2: WorkroomWorkspaceMount = {
      id: "ws-docs",
      path: "/Users/cory/codes/DocsRepo",
      label: "DocsRepo",
      access: "ro",
      is_primary: false,
    };
    const manualProj: ActiveProjectContext = {
      machineId: "m1",
      projectId: "p-other",
      projectName: "OtherRepo",
      projectPath: "/Users/cory/codes/OtherRepo",
    };
    const autoProj: ActiveProjectContext = {
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
      roomId: "rm-1",
      roomTitle: "Mega Cooking",
      mountId: "ws-hydra",
    };
    const resolved: ResolvedRightFileTreeContext = {
      project: manualProj,
      source: "manual",
      autoProject: autoProj,
      autoSource: "workroom",
      activeWorkroom: {
        machineId: "m1",
        roomId: "rm-1",
        roomTitle: "Mega Cooking",
        mounts: [mount1, mount2],
        selectedMountId: "ws-hydra",
      },
      emptyReason: null,
    };

    const client = {
      rpc: vi.fn().mockResolvedValue({ payload: { entries: [] } }),
    } as unknown as HydraClient;
    const onSelectWorkroomMount = vi.fn();
    const onSelectProject = vi.fn();
    const onReturnToAuto = vi.fn();

    const tree = renderHarness(() =>
      invokeMemo(RightFileTreeSidebar, {
        client,
        resolvedContext: resolved,
        availableProjects: [manualProj],
        selectedFilePath: null,
        onSelectWorkroomMount,
        onSelectProject,
        onReturnToAuto,
        onOpenFile: vi.fn(),
        onOpenDiff: vi.fn(),
        onClose: vi.fn(),
        initialSwitcherOpen: true,
      })
    );

    const mountBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "files-switcher-mount-ws-docs"
    )[0]!;
    (mountBtn.props.onClick as () => void)();
    expect(onSelectWorkroomMount).toHaveBeenCalledWith("rm-1", "ws-docs");
    expect(onSelectProject).not.toHaveBeenCalled();

    const otherBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "files-switcher-project-p-other"
    )[0]!;
    (otherBtn.props.onClick as () => void)();
    expect(onSelectProject).toHaveBeenCalledWith(manualProj);

    const backBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "files-return-to-auto-btn"
    )[0]!;
    (backBtn.props.onClick as () => void)();
    expect(onReturnToAuto).toHaveBeenCalledTimes(1);
  });
});

describe("CoworkersView full CoworkersContextSnapshot reporting", () => {
  it("reports multi-mount workroom, pure discussion room (mounts=[]), Team Roster (subView=roster), Browse roomId, and unmount cleanup", () => {
    const machine: MachineInfo = {
      machine_id: "m1",
      name: "Mac Studio",
      os: "darwin",
      online: true,
      mode: "control",
      last_seen_at: 1700000000,
    };
    const roomMulti: WorkroomSummary = {
      id: "rm-multi",
      title: "Multi Room",
      status: "active",
      workspaces: [
        { id: "ws-1", path: "/repo/a", label: "RepoA", access: "rw", is_primary: true },
        { id: "ws-2", path: "/repo/b", label: "RepoB", access: "ro", is_primary: false },
      ],
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      members: [],
      message_count: 0,
      created_at: 1700000000,
      updated_at: 1700000100,
    };
    const roomDiscuss: WorkroomSummary = {
      ...roomMulti,
      id: "rm-discuss",
      title: "Pure Discussion",
      workspaces: [],
    };

    const client = {
      rpc: vi.fn().mockResolvedValue({ payload: {} }),
      listCoworkers: vi.fn().mockResolvedValue({ payload: { machine_id: "m1", coworkers: [] } }),
      listWorkrooms: vi.fn().mockResolvedValue({
        payload: { machine_id: "m1", workrooms: [roomMulti, roomDiscuss], needs_boss_count: 0 },
      }),
      getWorkroom: vi.fn().mockResolvedValue({ payload: {} }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;
    const vault = {
      isUnlocked: vi.fn().mockReturnValue(true),
      signWriteEnvelope: vi.fn().mockResolvedValue({}),
    } as unknown as VaultKeyManager;

    const snapshots: Array<CoworkersContextSnapshot | null> = [];
    const onBrowseWorkspace = vi.fn();

    const renderView = (initialRoomId: string, subView: "workrooms" | "roster" = "workrooms") =>
      renderHarness(() =>
        invokeMemo(CoworkersView, {
          client,
          vault,
          machines: [machine],
          selectedMachineId: "m1",
          onRequestUnlock: vi.fn(),
          onActiveWorkspaceChange: (snap) => snapshots.push(snap),
          onBrowseWorkspace,
          initialSubView: subView,
          initialWorkrooms: [roomMulti, roomDiscuss],
          initialCoworkers: [],
          initialSelectedWorkroomId: initialRoomId,
          initialMessages: [],
        })
      );

    // 1. Multi-mount Workroom reports full snapshot + passes roomId in onBrowseWorkspace
    const tree1 = renderView("rm-multi", "workrooms");
    expect(snapshots[snapshots.length - 1]).toEqual({
      machineId: "m1",
      subView: "workrooms",
      roomId: "rm-multi",
      roomTitle: "Multi Room",
      mounts: roomMulti.workspaces,
      primaryMountId: "ws-1",
    });

    const railEl = findElements(tree1, (el) => el.type === WorkroomRightRail)[0]!;
    (railEl.props.onBrowseWorkspace as (m: WorkroomWorkspaceMount) => void)(
      roomMulti.workspaces[1]!
    );
    expect(onBrowseWorkspace).toHaveBeenCalledWith({
      machineId: "m1",
      roomId: "rm-multi",
      mount: roomMulti.workspaces[1]!,
      effectivePath: "/repo/b",
    });

    // 2. Switching to Team Roster reports subView="roster" with mounts=[]
    const rosterTabBtn = findElements(
      tree1,
      (el) => el.props["data-testid"] === "coworkers-tab-roster"
    )[0]!;
    (rosterTabBtn.props.onClick as () => void)();
    renderView("rm-multi", "workrooms");
    expect(snapshots[snapshots.length - 1]).toEqual({
      machineId: "m1",
      subView: "roster",
      roomId: null,
      roomTitle: "",
      mounts: [],
      primaryMountId: null,
    });

    // 3. Unmount cleans up with null
    resetHarness();
    expect(snapshots[snapshots.length - 1]).toBeNull();

    // 4. Pure discussion room reports mounts=[]
    renderView("rm-discuss", "workrooms");
    expect(snapshots[snapshots.length - 1]).toEqual({
      machineId: "m1",
      subView: "workrooms",
      roomId: "rm-discuss",
      roomTitle: "Pure Discussion",
      mounts: [],
      primaryMountId: null,
    });
  });
});
