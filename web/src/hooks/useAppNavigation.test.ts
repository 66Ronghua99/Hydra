import { afterEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import {
  MAX_MOBILE_KEEP_ALIVE_SESSIONS,
  computeMobileMainViewKey,
  computeMobileStructuralKey,
  pruneMobileKeepAliveSessions,
  pruneMobileKeepAliveSnapshotsForRevokedMachine,
  pruneMobileKeepAliveSnapshotsForValidMachines,
  rebindMobileKeepAliveSnapshots,
  reconcileMobileKeepAliveSessions,
  reconcileMobileKeepAliveSnapshots,
  renameMobileKeepAliveSnapshot,
  useAppNavigation,
  type UseAppNavigationParams,
} from "./useAppNavigation.js";
import { initialNavState, type WorkspaceNavState } from "../views/workspaceState.js";
import { useNavigationStore } from "../stores/navigationStore.js";

vi.mock("zustand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zustand")>();
  const { createStore } = await import("zustand/vanilla");
  const makeStore = (initializer: unknown) => {
    const store = createStore(initializer as never);
    const useBoundStore = (selector?: (s: unknown) => unknown) =>
      selector ? selector(store.getState()) : store.getState();
    return Object.assign(useBoundStore, store);
  };
  return {
    ...actual,
    create: (initializer?: unknown) => (initializer ? makeStore(initializer) : makeStore),
  };
});

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined): boolean => {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  };
  const useState = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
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

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHook<T>(fn: () => T): T {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = fn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function resetHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
  useNavigationStore.getState().resetNavigationState();
}

afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
});

function makeMachine(id: string, online = true): MachineInfo {
  return {
    machine_id: id,
    name: `Machine ${id}`,
    os: "darwin",
    online,
    mode: "control",
    last_seen_at: 1_700_000_000,
  };
}

function makeSession(
  machineId: string,
  sessionId: string,
  overrides: Partial<SessionSummary> = {}
): SessionSummary {
  return {
    machine_id: machineId,
    agent_type: "agy",
    project_id: "proj-1",
    project_name: "Project 1",
    project_path: "/repo/proj-1",
    is_git_repo: true,
    session_id: sessionId,
    title: `Session ${sessionId}`,
    status: "idle",
    control_mode: "managed",
    is_automated: false,
    is_bot: false,
    last_content_seq: 1,
    last_read_seq: 1,
    has_unread: false,
    watched: false,
    last_completed_at: 1_700_000_000,
    ...overrides,
  };
}

describe("mobile keep-alive pure helpers", () => {
  it("enforces LRU eviction cap, promotes revisited sessions, and preserves ref on no-op", () => {
    expect(MAX_MOBILE_KEEP_ALIVE_SESSIONS).toBe(2);
    let keys = reconcileMobileKeepAliveSessions([], "m1:agy:s1");
    expect(keys).toEqual(["m1:agy:s1"]);

    keys = reconcileMobileKeepAliveSessions(keys, "m1:agy:s2");
    expect(keys).toEqual(["m1:agy:s1", "m1:agy:s2"]);

    // No-op when active session is already MRU or null
    expect(reconcileMobileKeepAliveSessions(keys, "m1:agy:s2")).toBe(keys);
    expect(reconcileMobileKeepAliveSessions(keys, null)).toBe(keys);

    // Re-activating s1 promotes it to MRU
    keys = reconcileMobileKeepAliveSessions(keys, "m1:agy:s1");
    expect(keys).toEqual(["m1:agy:s2", "m1:agy:s1"]);

    // Opening s3 evicts LRU (s2)
    keys = reconcileMobileKeepAliveSessions(keys, "m2:agy:s3");
    expect(keys).toEqual(["m1:agy:s1", "m2:agy:s3"]);
  });

  it("prunes keep-alive session keys by valid machine IDs while preserving ref when unchanged", () => {
    const keys = ["m1:agy:s1", "m2:codex:s2"];
    expect(pruneMobileKeepAliveSessions(keys, new Set(["m1", "m2", "m3"]))).toBe(keys);
    expect(pruneMobileKeepAliveSessions(keys, new Set(["m2"]))).toEqual(["m2:codex:s2"]);
    expect(pruneMobileKeepAliveSessions(["malformed", "m1:agy:s1"], new Set(["m1"]))).toEqual([
      "m1:agy:s1",
    ]);
  });

  it("prunes snapshots for valid machines and revoked machines with ref preservation", () => {
    const s1 = makeSession("m1", "s1");
    const s2 = makeSession("m2", "s2");
    const snaps = { "m1:agy:s1": s1, "m2:agy:s2": s2 };

    expect(pruneMobileKeepAliveSnapshotsForValidMachines(snaps, new Set(["m1", "m2"]))).toBe(snaps);
    expect(pruneMobileKeepAliveSnapshotsForValidMachines(snaps, new Set(["m1"]))).toEqual({
      "m1:agy:s1": s1,
    });

    expect(pruneMobileKeepAliveSnapshotsForRevokedMachine(snaps, "m3")).toBe(snaps);
    expect(pruneMobileKeepAliveSnapshotsForRevokedMachine(snaps, "m1")).toEqual({
      "m2:agy:s2": s2,
    });
  });

  it("reconciles snapshots against keep-alive keys and updates active session snapshot", () => {
    const s1 = makeSession("m1", "s1");
    const s2 = makeSession("m1", "s2");
    const s2Updated = makeSession("m1", "s2", { title: "Updated s2" });
    const initial = { "m1:agy:s1": s1, "m1:agy:s2": s2 };

    // No-op returns same reference
    expect(
      reconcileMobileKeepAliveSnapshots(initial, ["m1:agy:s1", "m1:agy:s2"], "m1:agy:s2", s2)
    ).toBe(initial);

    // Evicts s1 when keepKeys only retains s2, and updates s2 snapshot
    const next = reconcileMobileKeepAliveSnapshots(
      initial,
      ["m1:agy:s2"],
      "m1:agy:s2",
      s2Updated
    );
    expect(next).toEqual({ "m1:agy:s2": s2Updated });
  });

  it("rebinds and renames snapshots cleanly without mutating unrelated keys", () => {
    const s1 = makeSession("m1", "s1", { title: "Old title" });
    const s2 = makeSession("m1", "s2", { title: "Other" });
    const reboundSummary = makeSession("m1", "s1-real", { title: "Rebound" });
    const snaps = { "m1:agy:s1": s1, "m1:agy:s2": s2 };

    // Rebinding missing key returns exact same reference
    expect(rebindMobileKeepAliveSnapshots(snaps, "m1:agy:missing", "m1:agy:new", reboundSummary)).toBe(
      snaps
    );

    const rebound = rebindMobileKeepAliveSnapshots(
      snaps,
      "m1:agy:s1",
      "m1:agy:s1-real",
      reboundSummary
    );
    expect(rebound).toEqual({
      "m1:agy:s1-real": reboundSummary,
      "m1:agy:s2": s2,
    });

    // Rename by title
    const renamedTitle = renameMobileKeepAliveSnapshot(rebound, "m1:agy:s2", "Renamed");
    expect(renamedTitle["m1:agy:s2"]?.title).toBe("Renamed");
    expect(renamedTitle["m1:agy:s1-real"]).toBe(reboundSummary);

    // Rename with full summary
    const nextSummary = makeSession("m1", "s2", { title: "From Summary" });
    const renamedSummary = renameMobileKeepAliveSnapshot(renamedTitle, "m1:agy:s2", undefined, nextSummary);
    expect(renamedSummary["m1:agy:s2"]).toBe(nextSummary);

    // No-op rename returns exact same reference
    expect(renameMobileKeepAliveSnapshot(renamedSummary, "m1:agy:missing", "X")).toBe(
      renamedSummary
    );
    expect(renameMobileKeepAliveSnapshot(renamedSummary, "m1:agy:s2", undefined, undefined)).toBe(
      renamedSummary
    );
  });
});

describe("navigation & scroll key invariants", () => {
  it("computes structural keys and main view keys across all mobile views", () => {
    const base: WorkspaceNavState = initialNavState();
    expect(computeMobileStructuralKey(base)).toBe("inbox||");
    expect(computeMobileMainViewKey(base, null, false)).toBe("inbox:default");
    expect(computeMobileMainViewKey(base, "m1", false)).toBe("inbox:m1");

    const tasksNav: WorkspaceNavState = { ...base, section: "tasks" };
    expect(computeMobileMainViewKey(tasksNav, "m1", false)).toBe("tasks:m1");

    const coworkersNav: WorkspaceNavState = { ...base, section: "coworkers" };
    expect(computeMobileMainViewKey(coworkersNav, "m1", false)).toBe("coworkers:m1");

    const workspaceNav: WorkspaceNavState = { ...base, section: "workspace" };
    expect(computeMobileMainViewKey(workspaceNav, "m1", false)).toBe("workspace:m1");

    const projectNav: WorkspaceNavState = {
      ...workspaceNav,
      focusedProject: { machineId: "m1", projectId: "proj-1" },
    };
    expect(computeMobileStructuralKey(projectNav)).toBe("workspace|m1:proj-1|");
    expect(computeMobileMainViewKey(projectNav, "m1", false)).toBe("project:m1:proj-1");

    const chatNav: WorkspaceNavState = {
      ...projectNav,
      activeSessionKey: "m1:agy:s1",
    };
    expect(computeMobileStructuralKey(chatNav)).toBe("workspace|m1:proj-1|m1:agy:s1");
    expect(computeMobileMainViewKey(chatNav, "m1", true)).toBe("chat:m1:agy:s1");
  });
});

describe("useAppNavigation hook integration", () => {
  it("syncs mobile URL hash strictly via replaceState (preserving history.state), ignores popstate machine rollbacks, saves/restores scroll, and handles pruning/rebind/reset", () => {
    const pushState = vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === "string") fakeWindow.location.hash = url;
    });
    const replaceState = vi.fn((data: unknown, _unused: string, url?: string | URL | null) => {
      fakeWindow.history.state = data;
      if (typeof url === "string") fakeWindow.location.hash = url;
    });
    const listeners = new Map<string, Set<() => void>>();
    const fakeWindow = {
      location: { hash: "" },
      history: {
        state: { __hydraMobileDepth: 0 } as unknown,
        pushState,
        replaceState,
      },
      addEventListener: (ev: string, cb: () => void) => {
        const set = listeners.get(ev) ?? new Set();
        set.add(cb);
        listeners.set(ev, set);
      },
      removeEventListener: (ev: string, cb: () => void) => {
        listeners.get(ev)?.delete(cb);
      },
    };
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafQueue.length;
    });

    const m1 = makeMachine("m1", true);
    const m2 = makeMachine("m2", true);
    const s1 = makeSession("m1", "s1");
    const s2 = makeSession("m2", "s2");

    const params: UseAppNavigationParams = {
      isDesktop: false,
      machines: [m1, m2],
      allSessions: [s1, s2],
    };

    const scrollEl = { scrollTop: 0 } as HTMLDivElement;

    // Initial render: replaces initial hash while preserving __hydraMobileDepth, selects online machine m1
    let state = renderHook(() => useAppNavigation(params));
    state.mainScrollRef.current = scrollEl;
    expect(state.activeMachineId).toBe("m1");
    expect(state.mountedMobileSections).toEqual(["inbox"]);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState.mock.calls[0]?.[0]).toEqual({ __hydraMobileDepth: 0 });
    expect(pushState).not.toHaveBeenCalled();

    // Switching tabs & machines ONLY uses replaceState (never pushState) and preserves history.state
    fakeWindow.history.state = { __hydraMobileDepth: 2 };
    state.setSection("workspace");
    state = renderHook(() => useAppNavigation(params));
    state.selectMachine("m2");
    state = renderHook(() => useAppNavigation(params));
    expect(state.activeMachineId).toBe("m2");
    expect(pushState).not.toHaveBeenCalled();
    expect(fakeWindow.history.state).toEqual({ __hydraMobileDepth: 2 });

    // Even if a popstate event occurs while location.hash still shows m1, useAppNavigation
    // MUST NOT blindly revert selectedMachineId back to m1 (MobileBackStackProvider owns Back).
    expect(listeners.get("popstate")?.size ?? 0).toBe(0);
    expect(listeners.get("hashchange")?.size ?? 0).toBe(0);

    // Switch back to inbox on m1 and scroll to 240px, then open session s1 -> still replaceState only
    state.setSection("inbox");
    state.selectMachine("m1");
    state = renderHook(() => useAppNavigation(params));
    scrollEl.scrollTop = 240;
    state.selectSession(s1, "inbox");
    state = renderHook(() => useAppNavigation(params));
    expect(state.syncedActiveSession).toBe(s1);
    expect(pushState).not.toHaveBeenCalled();
    expect(fakeWindow.location.hash).toContain("chat=m1%3Aagy%3As1");
    expect(fakeWindow.history.state).toEqual({ __hydraMobileDepth: 2 });

    // Re-render to flush LRU snapshot reconciliation
    state = renderHook(() => useAppNavigation(params));
    expect(state.mobileKeepAliveSessionKeys).toEqual(["m1:agy:s1"]);
    expect(state.mobileKeepAliveSnapshots["m1:agy:s1"]).toBe(s1);

    // Switching machine clears coworkersMobileImmersive & cross-machine activeSessionKey
    state.setCoworkersMobileImmersive(true);
    state = renderHook(() => useAppNavigation(params));
    expect(state.coworkersMobileImmersive).toBe(true);
    state.selectMachine("m2");
    state = renderHook(() => useAppNavigation(params));
    expect(state.coworkersMobileImmersive).toBe(false);
    expect(state.nav.activeSessionKey).toBeNull();
    expect(state.activeMachineId).toBe("m2");

    // Re-open s1 on m1 for rebind & scroll restore tests
    state.selectMachine("m1");
    state = renderHook(() => useAppNavigation(params));
    state.selectSession(s1, "inbox");
    state = renderHook(() => useAppNavigation(params));
    state = renderHook(() => useAppNavigation(params));

    // Rebind active session s1 -> s1-bound
    const s1Bound = makeSession("m1", "s1-bound", { title: "Bound" });
    state.applySessionRebound("m1:agy:s1", "m1:agy:s1-bound", s1Bound);
    state = renderHook(() =>
      useAppNavigation({ ...params, allSessions: [s1Bound, s2] })
    );
    expect(state.nav.activeSessionKey).toBe("m1:agy:s1-bound");
    expect(state.mobileKeepAliveSessionKeys).toEqual(["m1:agy:s1-bound"]);
    expect(state.mobileKeepAliveSnapshots["m1:agy:s1-bound"]).toBe(s1Bound);

    // Back from session restores inbox scrollTop via rAF
    scrollEl.scrollTop = 0;
    state.backFromSession();
    state = renderHook(() =>
      useAppNavigation({ ...params, allSessions: [s1Bound, s2] })
    );
    expect(state.syncedActiveSession).toBeNull();
    while (rafQueue.length > 0) rafQueue.shift()?.();
    expect(scrollEl.scrollTop).toBe(240);

    // Open tasks for m2 via toast helper
    state.openTasksForMachine("m2");
    state = renderHook(() =>
      useAppNavigation({ ...params, allSessions: [s1Bound, s2] })
    );
    // Flush mountedMobileSections effect into state
    state = renderHook(() =>
      useAppNavigation({ ...params, allSessions: [s1Bound, s2] })
    );
    expect(state.nav.section).toBe("tasks");
    expect(state.activeMachineId).toBe("m2");
    expect(state.mountedMobileSections).toContain("tasks");
    expect(pushState).not.toHaveBeenCalled();

    // Revoking m1 prunes m1 keep-alive keys & snapshots
    state.pruneForRevokedMachine("m1", [m2]);
    state = renderHook(() =>
      useAppNavigation({ ...params, machines: [m2], allSessions: [s2] })
    );
    expect(state.mobileKeepAliveSessionKeys).toEqual([]);
    expect(state.mobileKeepAliveSnapshots).toEqual({});

    // Reset clears navigation state cleanly
    state.resetNavigationState();
    state = renderHook(() =>
      useAppNavigation({ ...params, machines: [m2], allSessions: [s2] })
    );
    expect(state.nav).toEqual(initialNavState());
    expect(state.mountedMobileSections).toEqual(["inbox"]);
  });
});
