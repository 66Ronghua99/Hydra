import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TAB_DRAG_MIME } from "../components/WorkbenchPaneTabBar.js";
import type { WorkbenchState } from "./types.js";
import { useDesktopWorkbenchInteractions } from "./useDesktopWorkbenchInteractions.js";
import {
  createInitialWorkbenchState,
  DEFAULT_SPLIT_RATIO,
  fileTab,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  openWorkbenchTab,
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
      useCallback,
      useEffect,
    },
    useState,
    useRef,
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

function renderHook<T>(fn: () => T): T {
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

function createFakeWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    listeners,
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event as Event);
      }
    },
  };
}

describe("useDesktopWorkbenchInteractions", () => {
  let fakeWindow: ReturnType<typeof createFakeWindow>;
  let dialogOpen: boolean;

  beforeEach(() => {
    fakeWindow = createFakeWindow();
    dialogOpen = false;
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector === '[role="dialog"]' && dialogOpen ? {} : null,
    });
  });

  afterEach(() => {
    resetHarness();
    vi.unstubAllGlobals();
  });

  it("handles global workbench keyboard shortcuts and suppresses them when a dialog is open", () => {
    let wb: WorkbenchState = openWorkbenchTab(
      createInitialWorkbenchState(),
      fileTab({
        machineId: "m1",
        projectPath: "/repo",
        projectName: "repo",
        filePath: "README.md",
      })
    );
    const setWb: React.Dispatch<React.SetStateAction<WorkbenchState>> = (next) => {
      wb = typeof next === "function" ? next(wb) : next;
    };

    renderHook(() => useDesktopWorkbenchInteractions(setWb));

    // Cmd+B toggles left sidebar
    const cmdB = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: "b", preventDefault: vi.fn() };
    fakeWindow.dispatch("keydown", cmdB);
    expect(cmdB.preventDefault).toHaveBeenCalledTimes(1);
    expect(wb.leftSidebarOpen).toBe(false);

    // Ctrl+Shift+E toggles right sidebar
    const ctrlShiftE = { metaKey: false, ctrlKey: true, shiftKey: true, altKey: false, key: "E", preventDefault: vi.fn() };
    fakeWindow.dispatch("keydown", ctrlShiftE);
    expect(ctrlShiftE.preventDefault).toHaveBeenCalledTimes(1);
    expect(wb.rightSidebarOpen).toBe(true);

    // Cmd+\ splits active tab right
    const cmdBackslash = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: "\\", preventDefault: vi.fn() };
    fakeWindow.dispatch("keydown", cmdBackslash);
    expect(cmdBackslash.preventDefault).toHaveBeenCalledTimes(1);
    expect(wb.panes).toHaveLength(2);
    expect(wb.activePaneId).toBe("secondary");

    // Alt+W closes active tab (collapsing secondary split pane back to primary)
    const altW = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: true, key: "w", preventDefault: vi.fn() };
    fakeWindow.dispatch("keydown", altW);
    expect(altW.preventDefault).toHaveBeenCalledTimes(1);
    expect(wb.panes).toHaveLength(1);
    expect(wb.activePaneId).toBe("primary");

    // When a modal dialog is open, shortcuts must be suppressed completely
    dialogOpen = true;
    const blockedCmdB = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: "b", preventDefault: vi.fn() };
    fakeWindow.dispatch("keydown", blockedCmdB);
    expect(blockedCmdB.preventDefault).not.toHaveBeenCalled();
    expect(wb.leftSidebarOpen).toBe(false);
  });

  it("tracks tab drag state, validates drag MIME type, and cleans up stuck drags on window dragend/drop", () => {
    let wb = createInitialWorkbenchState();
    const setWb: React.Dispatch<React.SetStateAction<WorkbenchState>> = (next) => {
      wb = typeof next === "function" ? next(wb) : next;
    };

    let api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toBeNull();
    expect(api.dropIndicator).toBeNull();

    // Without an active dragTab, isTabDragEvent returns false even with matching MIME or text/plain
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: [TAB_DRAG_MIME] },
      } as unknown as React.DragEvent)
    ).toBe(false);
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: ["text/plain"] },
      } as unknown as React.DragEvent)
    ).toBe(false);

    // Start drag & verify synchronous dragTabRef recognition BEFORE React re-render
    api.startTabDrag("primary", "inbox");
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: [TAB_DRAG_MIME] },
      } as unknown as React.DragEvent)
    ).toBe(true);
    api.updateDropIndicator({ paneId: "secondary", index: 0, edge: "split-right" });
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));

    expect(api.dragTab).toEqual({ paneId: "primary", tabId: "inbox" });
    expect(api.dropIndicator).toEqual({ paneId: "secondary", index: 0, edge: "split-right" });
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: [TAB_DRAG_MIME] },
      } as unknown as React.DragEvent)
    ).toBe(true);
    // WebKit / WKWebView hiding custom MIME during dragover (empty or text/plain fallback)
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: [] },
      } as unknown as React.DragEvent)
    ).toBe(true);
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: ["text/plain"] },
      } as unknown as React.DragEvent)
    ).toBe(true);
    // OS file drops and unrelated custom MIME types are still rejected
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: ["Files"] },
      } as unknown as React.DragEvent)
    ).toBe(false);
    expect(
      api.isTabDragEvent({
        dataTransfer: { types: ["application/x-other"] },
      } as unknown as React.DragEvent)
    ).toBe(false);

    // Window dragend clears stuck drag state and drop indicator
    fakeWindow.dispatch("dragend", {});
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toBeNull();
    expect(api.dropIndicator).toBeNull();

    // Start another drag and verify window drop also cleans up
    api.startTabDrag("primary", "inbox");
    api.updateDropIndicator({ paneId: "primary", index: 1 });
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    fakeWindow.dispatch("drop", {});
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toBeNull();
    expect(api.dropIndicator).toBeNull();
  });

  it("handles sash drag clamping via direct pane widths with zero mid-drag state churn, commits once on pointerup, and resets on double-click", () => {
    let wb = createInitialWorkbenchState();
    let setWbCalls = 0;
    const setWb: React.Dispatch<React.SetStateAction<WorkbenchState>> = (next) => {
      setWbCalls += 1;
      wb = typeof next === "function" ? next(wb) : next;
    };

    let api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    const primaryPaneEl = { style: { width: "50%" } };
    const secondaryPaneEl = { style: { width: "50%" } };
    api.centerAreaRef.current = {
      getBoundingClientRect: () => ({ left: 100, width: 1000 } as DOMRect),
      querySelector: (selector: string) => {
        if (selector.includes("primary")) return primaryPaneEl;
        if (selector.includes("secondary")) return secondaryPaneEl;
        return null;
      },
    } as unknown as HTMLDivElement;

    // Non-primary mouse button is ignored
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    const rightClickEv = {
      button: 2,
      pointerId: 7,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, hasPointerCapture: () => true, releasePointerCapture },
    } as unknown as React.PointerEvent<HTMLDivElement>;
    api.handleSashPointerDown(rightClickEv);
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.draggingSplit).toBe(false);
    expect(setPointerCapture).not.toHaveBeenCalled();

    // Primary button starts sash drag and captures pointer
    const leftClickEv = {
      button: 0,
      pointerId: 7,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, hasPointerCapture: () => true, releasePointerCapture },
    } as unknown as React.PointerEvent<HTMLDivElement>;
    api.handleSashPointerDown(leftClickEv);
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.draggingSplit).toBe(true);
    expect(leftClickEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(setPointerCapture).toHaveBeenCalledWith(7);

    // Move to 60% -> updates pane widths directly without calling setWb
    api.handleSashPointerMove({ clientX: 700 } as React.PointerEvent<HTMLDivElement>);
    expect(primaryPaneEl.style.width).toBe("60%");
    expect(secondaryPaneEl.style.width).toBe("40%");
    expect(setWbCalls).toBe(0);

    // Move far left -> clamped to MIN_SPLIT_RATIO (0.25)
    api.handleSashPointerMove({ clientX: 150 } as React.PointerEvent<HTMLDivElement>);
    expect(primaryPaneEl.style.width).toBe(`${MIN_SPLIT_RATIO * 100}%`);
    expect(secondaryPaneEl.style.width).toBe(`${(1 - MIN_SPLIT_RATIO) * 100}%`);
    expect(setWbCalls).toBe(0);

    // Move far right -> clamped to MAX_SPLIT_RATIO (0.75)
    api.handleSashPointerMove({ clientX: 1050 } as React.PointerEvent<HTMLDivElement>);
    expect(primaryPaneEl.style.width).toBe(`${MAX_SPLIT_RATIO * 100}%`);
    expect(secondaryPaneEl.style.width).toBe(`${(1 - MAX_SPLIT_RATIO) * 100}%`);
    expect(setWbCalls).toBe(0);

    // End drag commits final ratio ONCE to React state, releases capture, and clears draggingSplit
    api.endSashDrag({
      pointerId: 7,
      currentTarget: { hasPointerCapture: () => true, releasePointerCapture },
    } as unknown as React.PointerEvent<HTMLDivElement>);
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.draggingSplit).toBe(false);
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    expect(setWbCalls).toBe(1);
    expect(wb.splitRatio).toBe(MAX_SPLIT_RATIO);

    // Double-click resets splitRatio to DEFAULT_SPLIT_RATIO
    api.handleSashDoubleClick();
    expect(wb.splitRatio).toBe(DEFAULT_SPLIT_RATIO);
    expect(primaryPaneEl.style.width).toBe(`${DEFAULT_SPLIT_RATIO * 100}%`);
    expect(secondaryPaneEl.style.width).toBe(`${(1 - DEFAULT_SPLIT_RATIO) * 100}%`);
  });

  it("handles pointer-based tab drag reorder, drag-to-split, and Escape cancellation reliably across engines", () => {
    let wb: WorkbenchState = {
      ...createInitialWorkbenchState(),
      panes: [
        {
          id: "primary",
          activeTabId: "inbox",
          tabs: [
            { id: "inbox", kind: "inbox", title: "Inbox" },
            { id: "tasks", kind: "tasks", title: "Workflow" },
            { id: "coworkers", kind: "coworkers", title: "Coworkers" },
          ],
        },
      ],
    };
    const setWb: React.Dispatch<React.SetStateAction<WorkbenchState>> = (next) => {
      wb = typeof next === "function" ? next(wb) : next;
    };

    const makeRect = (left: number, top: number, width: number, height: number) => ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
    });

    const tabEls = [
      { getBoundingClientRect: () => makeRect(0, 0, 100, 36) },
      { getBoundingClientRect: () => makeRect(100, 0, 100, 36) },
      { getBoundingClientRect: () => makeRect(200, 0, 100, 36) },
    ];
    const tablistEl = {
      getAttribute: (name: string) => (name === "data-pane-tablist" ? "primary" : null),
      getBoundingClientRect: () => makeRect(0, 0, 600, 36),
      querySelectorAll: () => tabEls,
    };
    const primarySectionEl = {
      getAttribute: (name: string) => (name === "data-pane" ? "primary" : null),
      querySelectorAll: () => tabEls,
    };
    const primaryBodyEl = {
      getBoundingClientRect: () => makeRect(0, 36, 1000, 600),
    };

    let api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    api.centerAreaRef.current = {
      querySelectorAll: (selector: string) => {
        if (selector === "section[data-pane]") return [primarySectionEl];
        if (selector === '[role="tablist"][data-pane-tablist]') return [tablistEl];
        return [];
      },
      querySelector: (selector: string) => {
        if (selector === '[data-pane-body="primary"]') return primaryBodyEl;
        return null;
      },
    } as unknown as HTMLDivElement;

    // 1. Reorder: drag "inbox" (index 0) past right half of "coworkers" (index 2 -> x=280).
    api.handleTabPointerDown(
      { button: 0, pointerId: 1, clientX: 40, clientY: 18, target: null } as unknown as React.PointerEvent<HTMLElement>,
      "primary",
      "inbox",
      "Inbox"
    );
    // Tiny movement (< 6px) must NOT activate drag.
    fakeWindow.dispatch("pointermove", { pointerId: 1, clientX: 42, clientY: 18, preventDefault: vi.fn() });
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toBeNull();

    // Movement >= 6px activates drag and updates dropIndicator to index 3.
    const moveEv = { pointerId: 1, clientX: 280, clientY: 18, preventDefault: vi.fn() };
    fakeWindow.dispatch("pointermove", moveEv);
    expect(moveEv.preventDefault).toHaveBeenCalledTimes(1);
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toEqual({ paneId: "primary", tabId: "inbox" });
    expect(api.dragGhost).toEqual({ label: "Inbox", x: 280, y: 18 });
    expect(api.dropIndicator).toEqual({ paneId: "primary", index: 3 });

    // Releasing commits reorder to wb state.
    fakeWindow.dispatch("pointerup", { pointerId: 1, clientX: 280, clientY: 18 });
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toBeNull();
    expect(api.dragGhost).toBeNull();
    expect(wb.panes[0]!.tabs.map((t) => t.id)).toEqual(["tasks", "coworkers", "inbox"]);

    // 2. Escape cancels active drag without mutating wb state.
    api.handleTabPointerDown(
      { button: 0, pointerId: 2, clientX: 40, clientY: 18, target: null } as unknown as React.PointerEvent<HTMLElement>,
      "primary",
      "tasks",
      "Workflow"
    );
    fakeWindow.dispatch("pointermove", { pointerId: 2, clientX: 850, clientY: 300, preventDefault: vi.fn() });
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dropIndicator).toEqual({ paneId: "secondary", index: 0, edge: "split-right" });

    fakeWindow.dispatch("keydown", { key: "Escape", preventDefault: vi.fn() });
    api = renderHook(() => useDesktopWorkbenchInteractions(setWb));
    expect(api.dragTab).toBeNull();
    expect(api.dropIndicator).toBeNull();
    expect(wb.panes).toHaveLength(1);

    // 3. Dragging onto primary pane body right 35% and releasing splits into secondary pane.
    api.handleTabPointerDown(
      { button: 0, pointerId: 3, clientX: 40, clientY: 18, target: null } as unknown as React.PointerEvent<HTMLElement>,
      "primary",
      "inbox",
      "Inbox"
    );
    fakeWindow.dispatch("pointermove", { pointerId: 3, clientX: 850, clientY: 300, preventDefault: vi.fn() });
    fakeWindow.dispatch("pointerup", { pointerId: 3, clientX: 850, clientY: 300 });
    expect(wb.panes).toHaveLength(2);
    expect(wb.panes[1]!.id).toBe("secondary");
    expect(wb.panes[1]!.tabs.map((t) => t.id)).toEqual(["inbox"]);
  });
});
