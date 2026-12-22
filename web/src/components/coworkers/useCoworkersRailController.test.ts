import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LEFT_RAIL_COLLAPSED_STORAGE_KEY,
  RIGHT_RAIL_COLLAPSED_STORAGE_KEY,
} from "./coworkersRailLayout.js";
import {
  useCoworkersRailController,
  type UseCoworkersRailControllerOptions,
  type UseCoworkersRailControllerResult,
} from "./useCoworkersRailController.js";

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

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
    },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
  };
});

function renderHook<T>(fn: () => T): T {
  let result!: T;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    result = fn();
    for (const eff of hookState.effects) {
      if (eff.fn) {
        eff.cleanup?.();
        const run = eff.fn;
        eff.fn = undefined;
        const cleanup = run();
        eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    }
    if (!hookState.dirty) break;
  }
  return result;
}

function resetHarness() {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.slots = [];
  hookState.effects = [];
  hookState.cursor = 0;
  hookState.effectCursor = 0;
  hookState.dirty = false;
}

function createFakeWindow() {
  const listeners = new Map<string, Set<(e: KeyboardEvent) => void>>();
  const storage = new Map<string, string>();
  const fakeWindow = {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
    },
    addEventListener: (type: string, cb: (e: KeyboardEvent) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (e: KeyboardEvent) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchKeyDown: (key: string) => {
      for (const cb of Array.from(listeners.get("keydown") ?? [])) {
        cb({ key } as KeyboardEvent);
      }
    },
    keydownListenerCount: () => listeners.get("keydown")?.size ?? 0,
    storage,
  };
  return fakeWindow;
}

afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
});

describe("useCoworkersRailController", () => {
  it("handles drawer exclusivity and Escape key dismissal with listener cleanup", () => {
    const fakeWindow = createFakeWindow();
    vi.stubGlobal("window", fakeWindow);

    const opts: UseCoworkersRailControllerOptions = {
      hasMachines: true,
      initialContainerWidth: 620,
    };

    let state: UseCoworkersRailControllerResult = renderHook(() =>
      useCoworkersRailController(opts)
    );
    expect(state.railLayout.tier).toBe("narrow");
    expect(state.mobileLeftOpen).toBe(false);
    expect(state.mobileRightOpen).toBe(false);
    expect(fakeWindow.keydownListenerCount()).toBe(0);

    // Opening left drawer activates Escape listener
    state.openLeftDrawer();
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.mobileLeftOpen).toBe(true);
    expect(state.mobileRightOpen).toBe(false);
    expect(fakeWindow.keydownListenerCount()).toBe(1);

    // Opening right drawer closes left drawer (exclusivity)
    state.openRightDrawer();
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.mobileLeftOpen).toBe(false);
    expect(state.mobileRightOpen).toBe(true);
    expect(fakeWindow.keydownListenerCount()).toBe(1);

    // Non-Escape key does not dismiss
    fakeWindow.dispatchKeyDown("Enter");
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.mobileRightOpen).toBe(true);

    // Escape dismisses open drawer and removes keydown listener
    fakeWindow.dispatchKeyDown("Escape");
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.mobileLeftOpen).toBe(false);
    expect(state.mobileRightOpen).toBe(false);
    expect(fakeWindow.keydownListenerCount()).toBe(0);
  });

  it("auto-closes drawers when transitioning to wide tier via ResizeObserver", () => {
    const fakeWindow = createFakeWindow();
    vi.stubGlobal("window", fakeWindow);

    const observerState: {
      cb: ((entries: Array<{ contentRect?: { width: number } }>) => void) | null;
    } = { cb: null };
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(cb: (entries: Array<{ contentRect?: { width: number } }>) => void) {
        observerState.cb = cb;
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const opts: UseCoworkersRailControllerOptions = { hasMachines: true };
    let state = renderHook(() => {
      const res = useCoworkersRailController(opts);
      if (!res.rootContainerRef.current) {
        (res.rootContainerRef as { current: unknown }).current = {
          getBoundingClientRect: () => ({ width: 840 }),
        };
      }
      return res;
    });

    // Initial measurement puts container in medium tier (840px)
    expect(state.hasMeasuredContainer).toBe(true);
    expect(state.containerWidth).toBe(840);
    expect(state.railLayout.tier).toBe("medium");

    // Expanding left rail in medium tier opens left drawer instead of mutating prefs
    state.handleExpandLeftRail();
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.mobileLeftOpen).toBe(true);
    expect(fakeWindow.storage.size).toBe(0);

    // ResizeObserver widens container to 1200px -> transitions to wide and auto-closes drawers
    observerState.cb?.([{ contentRect: { width: 1200.4 } }]);
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.containerWidth).toBe(1200);
    expect(state.railLayout.tier).toBe("wide");
    expect(state.mobileLeftOpen).toBe(false);
    expect(state.mobileRightOpen).toBe(false);

    resetHarness();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("persists wide-tier collapse/expand preferences and leaves prefs untouched in medium/narrow tiers", () => {
    const fakeWindow = createFakeWindow();
    vi.stubGlobal("window", fakeWindow);

    let width = 1280;
    const renderAtWidth = () =>
      renderHook(() =>
        useCoworkersRailController({
          hasMachines: true,
          initialContainerWidth: width,
        })
      );

    let state = renderAtWidth();
    expect(state.railLayout.leftRailMode).toBe("expanded");
    expect(state.railLayout.rightRailMode).toBe("expanded");

    // Collapse left rail in wide tier persists "1"
    state.handleCollapseLeftRail();
    state = renderAtWidth();
    expect(state.railLayout.leftRailMode).toBe("collapsed");
    expect(fakeWindow.storage.get(LEFT_RAIL_COLLAPSED_STORAGE_KEY)).toBe("1");

    // Toggle right rail in wide tier persists "1"
    state.handleToggleRightRail();
    state = renderAtWidth();
    expect(state.railLayout.rightRailMode).toBe("hidden");
    expect(fakeWindow.storage.get(RIGHT_RAIL_COLLAPSED_STORAGE_KEY)).toBe("1");

    // Expand left rail in wide tier persists "0"
    state.handleExpandLeftRail();
    state = renderAtWidth();
    expect(state.railLayout.leftRailMode).toBe("expanded");
    expect(fakeWindow.storage.get(LEFT_RAIL_COLLAPSED_STORAGE_KEY)).toBe("0");

    // Switch to medium tier: toggling right rail opens drawer without touching storage
    width = 900;
    state = renderAtWidth();
    expect(state.railLayout.tier).toBe("medium");
    state.handleToggleRightRail();
    state = renderAtWidth();
    expect(state.mobileRightOpen).toBe(true);
    expect(fakeWindow.storage.get(RIGHT_RAIL_COLLAPSED_STORAGE_KEY)).toBe("1");

    // handleCollapseLeftRail is a no-op outside wide tier
    state.handleCollapseLeftRail();
    state = renderAtWidth();
    expect(fakeWindow.storage.get(LEFT_RAIL_COLLAPSED_STORAGE_KEY)).toBe("0");
  });

  it("ignores intra-tier ResizeObserver width jitter to avoid redundant layout re-renders", () => {
    const fakeWindow = createFakeWindow();
    const observerState: {
      cb: ((entries: Array<{ contentRect: { width: number } }>) => void) | null;
    } = { cb: null };

    class FakeResizeObserver {
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
        observerState.cb = cb;
      }
      observe() {}
      disconnect() {}
    }

    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const opts: UseCoworkersRailControllerOptions = {
      hasMachines: true,
    };

    let state = renderHook(() => {
      const res = useCoworkersRailController(opts);
      if (!res.rootContainerRef.current) {
        (res.rootContainerRef as { current: unknown }).current = {
          getBoundingClientRect: () => ({ width: 1200 }),
        };
      }
      return res;
    });
    expect(state.railLayout.tier).toBe("wide");

    // Intra-tier resize within wide (>= 1024px) must NOT mark state dirty.
    hookState.dirty = false;
    observerState.cb?.([{ contentRect: { width: 1320 } }]);
    observerState.cb?.([{ contentRect: { width: 1080 } }]);
    expect(hookState.dirty).toBe(false);

    // Crossing from wide -> medium MUST update state.
    observerState.cb?.([{ contentRect: { width: 900 } }]);
    expect(hookState.dirty).toBe(true);
    state = renderHook(() => useCoworkersRailController(opts));
    expect(state.railLayout.tier).toBe("medium");

    // Intra-tier resize within medium (720..1023px) must NOT mark state dirty.
    hookState.dirty = false;
    observerState.cb?.([{ contentRect: { width: 820 } }]);
    expect(hookState.dirty).toBe(false);
  });
});
