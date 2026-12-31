import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  HYDRA_MOBILE_DEPTH_KEY,
  MOBILE_BACK_PRIORITY,
  MobileBackStackProvider,
  createMobileBackStackEngine,
  readMobileHistoryDepth,
  withMobileHistoryDepth,
  type MobileBackStackWindow,
} from "./MobileBackStackContext.js";
import { MobileBottomSheet } from "./MobileBottomSheet.js";

interface FakeBrowserEnv {
  win: MobileBackStackWindow;
  entries: unknown[];
  cursor: number;
  pushCalls: number;
  replaceCalls: number;
  goCalls: number[];
  listenerCount: () => number;
  flushPendingGo: () => void;
  flushTimers: () => void;
  userBack: () => void;
  userForward: () => void;
}

function createFakeBrowserEnv(opts?: {
  autoFlushGo?: boolean;
  throwOnPushState?: boolean;
}): FakeBrowserEnv {
  const autoFlushGo = opts?.autoFlushGo ?? false;
  const throwOnPushState = opts?.throwOnPushState ?? false;
  const entries: unknown[] = [null];
  let cursor = 0;
  let scrollRestoration: ScrollRestoration = "auto";
  const listeners = new Set<(ev: PopStateEvent) => void>();
  const pendingGoQueue: Array<() => void> = [];
  let timerId = 0;
  const timers = new Map<number, () => void>();

  const emitPopState = () => {
    const state = entries[cursor] ?? null;
    const ev = { state } as PopStateEvent;
    for (const fn of [...listeners]) {
      fn(ev);
    }
  };

  const env: FakeBrowserEnv = {
    entries,
    get cursor() {
      return cursor;
    },
    set cursor(v: number) {
      cursor = v;
    },
    pushCalls: 0,
    replaceCalls: 0,
    goCalls: [],
    listenerCount: () => listeners.size,
    flushPendingGo: () => {
      while (pendingGoQueue.length > 0) {
        pendingGoQueue.shift()?.();
      }
    },
    flushTimers: () => {
      const fns = Array.from(timers.values());
      timers.clear();
      for (const fn of fns) {
        fn();
      }
    },
    userBack: () => {
      if (cursor <= 0) return;
      cursor -= 1;
      emitPopState();
    },
    userForward: () => {
      if (cursor >= entries.length - 1) return;
      cursor += 1;
      emitPopState();
    },
    win: {
      history: {
        get state() {
          return entries[cursor] ?? null;
        },
        get scrollRestoration() {
          return scrollRestoration;
        },
        set scrollRestoration(next: ScrollRestoration) {
          scrollRestoration = next;
        },
        pushState(data: unknown) {
          env.pushCalls += 1;
          if (throwOnPushState) {
            throw new Error("SecurityError: pushState blocked");
          }
          entries.splice(cursor + 1);
          entries.push(data);
          cursor = entries.length - 1;
        },
        replaceState(data: unknown) {
          env.replaceCalls += 1;
          entries[cursor] = data;
        },
        go(delta = 0) {
          env.goCalls.push(delta);
          const run = () => {
            const next = cursor + delta;
            if (next < 0 || next >= entries.length) return;
            cursor = next;
            emitPopState();
          };
          if (autoFlushGo) {
            run();
          } else {
            pendingGoQueue.push(run);
          }
        },
      },
      addEventListener(_type, listener) {
        listeners.add(listener);
      },
      removeEventListener(_type, listener) {
        listeners.delete(listener);
      },
      setTimeout(fn) {
        const id = ++timerId;
        timers.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout(id) {
        timers.delete(id as unknown as number);
      },
    },
  };

  return env;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("MobileBackStackContext helpers", () => {
  it("reads and writes __hydraMobileDepth while preserving existing history state fields", () => {
    expect(readMobileHistoryDepth(null)).toBeNull();
    expect(readMobileHistoryDepth({})).toBeNull();
    expect(readMobileHistoryDepth({ [HYDRA_MOBILE_DEPTH_KEY]: -1 })).toBeNull();
    expect(readMobileHistoryDepth({ [HYDRA_MOBILE_DEPTH_KEY]: 1.5 })).toBeNull();
    expect(readMobileHistoryDepth({ [HYDRA_MOBILE_DEPTH_KEY]: 2 })).toBe(2);

    const merged = withMobileHistoryDepth({ custom: "keep-me" }, 3);
    expect(merged).toEqual({ custom: "keep-me", [HYDRA_MOBILE_DEPTH_KEY]: 3 });
  });
});

describe("createMobileBackStackEngine", () => {
  it("pops layers strictly by priority descending and LIFO within the same priority", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: true });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    const order: string[] = [];
    const registerLayer = (id: string, priority: number) => {
      const ref = {
        current: () => {
          order.push(id);
          engine.unregister(id);
        },
      };
      engine.register(id, priority, ref);
    };

    registerLayer("project", MOBILE_BACK_PRIORITY.project);
    registerLayer("workroom", MOBILE_BACK_PRIORITY.view);
    registerLayer("drawer-a", MOBILE_BACK_PRIORITY.drawer);
    registerLayer("member", MOBILE_BACK_PRIORITY.subview);
    registerLayer("drawer-b", MOBILE_BACK_PRIORITY.drawer);
    registerLayer("settings-idx", MOBILE_BACK_PRIORITY.settings_index);
    registerLayer("settings-detail", MOBILE_BACK_PRIORITY.settings_detail);
    registerLayer("sheet", MOBILE_BACK_PRIORITY.sheet);

    await flushMicrotasks();
    expect(engine.getDebugState().syncedDepth).toBe(8);
    expect(env.cursor).toBe(8);

    for (let i = 0; i < 8; i++) {
      env.userBack();
      await flushMicrotasks();
    }

    expect(order).toEqual([
      "sheet",
      "settings-detail",
      "settings-idx",
      "drawer-b",
      "drawer-a",
      "member",
      "workroom",
      "project",
    ]);
    expect(engine.getDebugState().syncedDepth).toBe(0);
    expect(env.cursor).toBe(0);
    expect(env.goCalls).toEqual([]);
  });

  it("reclaims browser history via history.go(-1) on in-app close without double-popping onBack", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: false });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    const onBackRoom = vi.fn(() => {
      engine.unregister("workroom");
    });
    engine.register("workroom", MOBILE_BACK_PRIORITY.view, { current: onBackRoom });
    await flushMicrotasks();
    expect(env.cursor).toBe(1);

    // User clicks in-app back arrow (<-), unregistering workroom
    engine.unregister("workroom");
    await flushMicrotasks();
    expect(env.goCalls).toEqual([-1]);
    expect(engine.getDebugState().pendingGoTarget).toBe(0);

    // Browser delivers async popstate from history.go(-1): MUST NOT invoke onBackRoom!
    env.flushPendingGo();
    await flushMicrotasks();
    expect(onBackRoom).not.toHaveBeenCalled();
    expect(env.cursor).toBe(0);
    expect(engine.getDebugState().syncedDepth).toBe(0);
    expect(engine.getDebugState().pendingGoTarget).toBeNull();

    // User re-enters a workroom, then presses system Back -> pops cleanly once
    engine.register("workroom", MOBILE_BACK_PRIORITY.view, { current: onBackRoom });
    await flushMicrotasks();
    expect(env.cursor).toBe(1);

    env.userBack();
    await flushMicrotasks();
    expect(onBackRoom).toHaveBeenCalledTimes(1);
    expect(env.cursor).toBe(0);
    expect(engine.getDebugState().syncedDepth).toBe(0);
  });

  it("handles rapid in-app close + immediate reopen before programmatic popstate arrives", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: false });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    const onBackA = vi.fn(() => engine.unregister("room-a"));
    const onBackB = vi.fn(() => engine.unregister("room-b"));

    engine.register("room-a", MOBILE_BACK_PRIORITY.view, { current: onBackA });
    await flushMicrotasks();
    expect(env.cursor).toBe(1);

    // In-app back closes room-a -> issues history.go(-1), async popstate not yet delivered
    engine.unregister("room-a");
    await flushMicrotasks();
    expect(env.goCalls).toEqual([-1]);
    expect(engine.getDebugState().pendingGoTarget).toBe(0);

    // Before popstate settles, user immediately enters room-b
    engine.register("room-b", MOBILE_BACK_PRIORITY.view, { current: onBackB });
    await flushMicrotasks();
    // Engine waits for in-flight go(-1) instead of racing pushState
    expect(env.pushCalls).toBe(1);

    // Now programmatic popstate settles -> engine immediately reconciles depth back up to 1
    env.flushPendingGo();
    await flushMicrotasks();
    expect(onBackA).not.toHaveBeenCalled();
    expect(onBackB).not.toHaveBeenCalled();
    expect(env.pushCalls).toBe(2);
    expect(env.cursor).toBe(1);
    expect(engine.getDebugState().syncedDepth).toBe(1);

    // Real user Back now cleanly pops room-b (1 step, zero double-pop)
    env.userBack();
    await flushMicrotasks();
    expect(onBackB).toHaveBeenCalledTimes(1);
    expect(env.cursor).toBe(0);
  });

  it("coalesces simultaneous unregister + register in a single commit (e.g. drawer -> member view) with zero history churn", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: false });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    engine.register("workroom", MOBILE_BACK_PRIORITY.view, { current: () => {} });
    engine.register("right-drawer", MOBILE_BACK_PRIORITY.drawer, { current: () => {} });
    await flushMicrotasks();
    expect(env.cursor).toBe(2);
    expect(env.pushCalls).toBe(2);

    // Same commit: close right-drawer + open member perspective -> net depth stays 2
    engine.unregister("right-drawer");
    engine.register("member-view", MOBILE_BACK_PRIORITY.subview, { current: () => {} });
    await flushMicrotasks();

    expect(env.goCalls).toEqual([]);
    expect(env.pushCalls).toBe(2);
    expect(env.cursor).toBe(2);
  });

  it("reclaims multiple entries in a single history.go(-2) when closing Settings directly from detail", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: true });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    const onClose = vi.fn();
    const onBackToIndex = vi.fn();
    engine.register("settings-idx", MOBILE_BACK_PRIORITY.settings_index, { current: onClose });
    engine.register("settings-detail", MOBILE_BACK_PRIORITY.settings_detail, {
      current: onBackToIndex,
    });
    await flushMicrotasks();
    expect(env.cursor).toBe(2);

    // User clicks X close button -> both layers unmount in same commit
    engine.unregister("settings-detail");
    engine.unregister("settings-idx");
    await flushMicrotasks();

    expect(env.goCalls).toEqual([-2]);
    expect(env.cursor).toBe(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(onBackToIndex).not.toHaveBeenCalled();
  });

  it("ignores browser Forward navigation and never pops layers on non-decreasing depth", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: true });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    const onBack = vi.fn(() => engine.unregister("sheet"));
    engine.register("sheet", MOBILE_BACK_PRIORITY.sheet, { current: onBack });
    await flushMicrotasks();
    expect(env.cursor).toBe(1);

    // User presses Back -> sheet closes, forward entry [1] remains in history
    env.userBack();
    await flushMicrotasks();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(env.cursor).toBe(0);

    // User presses Forward -> must NOT invoke onBack; reconciles depth back to 0
    env.userForward();
    await flushMicrotasks();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(env.cursor).toBe(0);
  });

  it("is a strict no-op when disabled (desktop >= 1024px) and cleans up listeners on disable", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: true });
    const engine = createMobileBackStackEngine(env.win);

    // Never enabled (desktop): registering/unregistering touches ZERO history APIs
    engine.register("view", MOBILE_BACK_PRIORITY.view, { current: () => {} });
    await flushMicrotasks();
    expect(env.replaceCalls).toBe(0);
    expect(env.pushCalls).toBe(0);
    expect(env.goCalls).toEqual([]);
    expect(env.listenerCount()).toBe(0);

    // Switching to mobile enables stack, sets manual scrollRestoration, and syncs already-active layer
    expect(env.win.history.scrollRestoration).toBe("auto");
    engine.enable();
    await flushMicrotasks();
    expect(env.win.history.scrollRestoration).toBe("manual");
    expect(env.replaceCalls).toBe(1);
    expect(env.pushCalls).toBe(1);
    expect(env.listenerCount()).toBe(1);

    // Switching back to desktop detaches listener and restores scrollRestoration without mutating history
    engine.disable();
    expect(env.listenerCount()).toBe(0);
    expect(env.goCalls).toEqual([]);
    expect(env.win.history.scrollRestoration).toBe("auto");
  });

  it("recovers cleanly via pendingGoTimer fallback when browser swallows popstate after history.go", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: false });
    const engine = createMobileBackStackEngine(env.win, { pendingGoFallbackMs: 300 });
    engine.enable();

    const onBack = vi.fn(() => engine.unregister("drawer"));
    engine.register("drawer", MOBILE_BACK_PRIORITY.drawer, { current: onBack });
    await flushMicrotasks();
    expect(env.cursor).toBe(1);

    // Close in-app -> schedules history.go(-1) + 300ms fallback timer, but popstate never arrives
    engine.unregister("drawer");
    await flushMicrotasks();
    expect(engine.getDebugState().pendingGoTarget).toBe(0);

    // Re-open while pendingGoTarget is still set
    engine.register("drawer", MOBILE_BACK_PRIORITY.drawer, { current: onBack });
    await flushMicrotasks();

    // 300ms fallback fires -> clears pendingGoTarget and reconciles cleanly without calling onBack
    env.flushTimers();
    await flushMicrotasks();
    expect(engine.getDebugState().pendingGoTarget).toBeNull();
    expect(onBack).not.toHaveBeenCalled();

    // Subsequent real user Back still works
    env.userBack();
    await flushMicrotasks();
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("degrades gracefully without throwing when history.pushState throws in restricted contexts", async () => {
    const env = createFakeBrowserEnv({ throwOnPushState: true });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    engine.register("sheet", MOBILE_BACK_PRIORITY.sheet, { current: () => {} });
    await expect(flushMicrotasks()).resolves.toBeUndefined();
    expect(engine.getDebugState().syncedDepth).toBe(0);
    expect(engine.getDebugState().desiredDepth).toBe(1);
  });

  it("renders SSR cleanly both with and without MobileBackStackProvider", () => {
    const withoutProvider = renderToStaticMarkup(
      <MobileBottomSheet open={true} title="Test Sheet" onClose={() => {}}>
        <span>Body</span>
      </MobileBottomSheet>
    );
    expect(withoutProvider).toContain("Test Sheet");

    const withProvider = renderToStaticMarkup(
      <MobileBackStackProvider enabled={false}>
        <MobileBottomSheet open={true} title="Desktop Sheet" onClose={() => {}}>
          <span>Desktop Body</span>
        </MobileBottomSheet>
      </MobileBackStackProvider>
    );
    expect(withProvider).toContain("Desktop Sheet");
  });

  it("restores consumed history depth when onBack intercepts closing without leaking depth across repeated Back gestures", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: true });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    const onSessionBack = vi.fn();
    const onGuardedModalBack = vi.fn();
    engine.register("session", MOBILE_BACK_PRIORITY.view, { current: onSessionBack });
    engine.register("file-modal", MOBILE_BACK_PRIORITY.drawer, { current: onGuardedModalBack });
    await flushMicrotasks();
    expect(env.cursor).toBe(2);
    expect(engine.getDebugState()).toMatchObject({ syncedDepth: 2, desiredDepth: 2 });

    // Back #1 intercepted (modal stays mounted without calling unregister)
    env.userBack();
    expect(onGuardedModalBack).toHaveBeenCalledTimes(1);
    expect(onSessionBack).not.toHaveBeenCalled();
    env.flushTimers();
    await flushMicrotasks();
    expect(env.cursor).toBe(2);
    expect(engine.getDebugState()).toMatchObject({ syncedDepth: 2, desiredDepth: 2 });

    // Back #2 intercepted again — depth must remain 2 and never leak down to session or exit app
    env.userBack();
    expect(onGuardedModalBack).toHaveBeenCalledTimes(2);
    expect(onSessionBack).not.toHaveBeenCalled();
    env.flushTimers();
    await flushMicrotasks();
    expect(env.cursor).toBe(2);
    expect(engine.getDebugState()).toMatchObject({ syncedDepth: 2, desiredDepth: 2 });

    // Normal close when onBack unregisters the layer must NOT bounce pushState
    const pushesBeforeCleanClose = env.pushCalls;
    engine.register("file-modal", MOBILE_BACK_PRIORITY.drawer, {
      current: () => engine.unregister("file-modal"),
    });
    env.userBack();
    env.flushTimers();
    await flushMicrotasks();
    expect(env.pushCalls).toBe(pushesBeforeCleanClose);
    expect(env.cursor).toBe(1);
    expect(engine.getDebugState()).toMatchObject({ syncedDepth: 1, desiredDepth: 1 });
  });

  it("bridges Android native back handler: consumes topmost layers in priority order and returns false at root", async () => {
    const env = createFakeBrowserEnv({ autoFlushGo: true });
    const engine = createMobileBackStackEngine(env.win);
    engine.enable();

    expect(typeof env.win.__HYDRA_MOBILE_BRIDGE_BACK__).toBe("function");
    // Empty stack -> return false so Android exits / minimizes normally.
    expect(env.win.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(false);

    const closed: string[] = [];
    engine.register("detail-view", MOBILE_BACK_PRIORITY.view, {
      current: () => {
        closed.push("detail-view");
        engine.unregister("detail-view");
      },
    });
    engine.register("action-sheet", MOBILE_BACK_PRIORITY.sheet, {
      current: () => {
        closed.push("action-sheet");
        engine.unregister("action-sheet");
      },
    });
    await flushMicrotasks();

    // First Android back closes highest-priority sheet and returns true (consumed).
    expect(env.win.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(true);
    await flushMicrotasks();
    expect(closed).toEqual(["action-sheet"]);

    // Second Android back closes detail-view and returns true.
    expect(env.win.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(true);
    await flushMicrotasks();
    expect(closed).toEqual(["action-sheet", "detail-view"]);

    // Stack is now empty -> returns false to allow system exit.
    expect(env.win.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(false);

    // Disabling cleans up window.__HYDRA_MOBILE_BRIDGE_BACK__.
    engine.disable();
    expect(env.win.__HYDRA_MOBILE_BRIDGE_BACK__).toBeUndefined();
  });
});
