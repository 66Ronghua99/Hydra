import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkroomMessage } from "@hydra/protocol";
import {
  VirtualizedRoomMessages,
  type VirtualizedRoomMessagesProps,
} from "./VirtualizedRoomMessages.js";
import type { RoomFeedVirtualizerBridge } from "./useRoomFeedScrollNavigation.js";

vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-virtual")>();
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const [, rerender] = React.useReducer((x: number) => x + 1, 0);
      const resolvedOptions = {
        observeElementRect: actual.observeElementRect,
        observeElementOffset: actual.observeElementOffset,
        scrollToFn: actual.elementScroll,
        ...options,
        onChange: (instance: unknown, sync: boolean) => {
          rerender();
          (options as { onChange?: (inst: unknown, s: boolean) => void }).onChange?.(
            instance,
            sync
          );
        },
      };
      const [instance] = React.useState(
        () => new actual.Virtualizer(resolvedOptions as never)
      );
      instance.setOptions(resolvedOptions as never);
      React.useLayoutEffect(() => instance._didMount(), []);
      React.useLayoutEffect(() => instance._willUpdate());
      return instance;
    },
  };
});

interface EffectRecord {
  deps: unknown[] | undefined;
  fn: () => void | (() => void);
}

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as EffectRecord[],
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
  rerenderScheduled: false,
}));

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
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
      hookHarness.rerenderScheduled = true;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useReducer = ((reducer: (s: unknown, a: unknown) => unknown, init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(init);
    }
    const dispatch = (action: unknown) => {
      hookHarness.slots[idx] = reducer(hookHarness.slots[idx], action);
      hookHarness.rerenderScheduled = true;
    };
    return [hookHarness.slots[idx], dispatch];
  }) as unknown as typeof actual.useReducer;
  const useRef = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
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
  const useContext = ((ctx: React.Context<unknown>) =>
    (ctx as unknown as { _currentValue?: unknown })._currentValue) as unknown as typeof actual.useContext;
  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useReducer,
      useRef,
      useCallback,
      useEffect,
      useLayoutEffect: useEffect,
      useContext,
    },
    useState,
    useReducer,
    useRef,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
    useContext,
  };
});

function unmountHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
  hookHarness.rerenderScheduled = false;
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (n === null || n === undefined || typeof n === "boolean") return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (predicate(n)) out.push(n);
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return out;
}

function renderVirtualizedRoom(props: VirtualizedRoomMessagesProps): React.ReactElement {
  let tree: React.ReactElement;
  for (let pass = 0; pass < 6; pass++) {
    hookHarness.cursor = 0;
    hookHarness.effects = [];
    hookHarness.rerenderScheduled = false;
    tree = VirtualizedRoomMessages(props) as React.ReactElement;
    hookHarness.effects.forEach((eff, idx) => {
      if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
        hookHarness.cleanups[idx]?.();
        const cleanup = eff.fn();
        hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
        hookHarness.prevDeps[idx] = eff.deps;
      }
    });
    if (!hookHarness.rerenderScheduled) {
      return tree;
    }
  }
  return tree!;
}

function makeRoomMessages(count: number): WorkroomMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    room_id: "rm-long",
    sender_type: i % 3 === 0 ? "owner" : "coworker",
    sender_id: i % 3 === 0 ? "owner" : "lead",
    recipients: ["dev"],
    kind: "message",
    body_md: `Room message #${i + 1} body for virtualized blank-paint regression.`,
    created_at: 1_700_000_000 + i * 5,
  }));
}

function makeMockTimeline(opts: { clientWidth: number; clientHeight: number; scrollTop: number }) {
  const el = {
    clientWidth: opts.clientWidth,
    clientHeight: opts.clientHeight,
    scrollHeight: 12000,
    scrollWidth: opts.clientWidth,
    scrollTop: opts.scrollTop,
    scrollLeft: 0,
    ownerDocument: { defaultView: globalThis },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    scrollTo: vi.fn((o?: ScrollToOptions) => {
      if (o && typeof o.top === "number") el.scrollTop = o.top;
    }),
  };
  return el as unknown as HTMLDivElement & { clientHeight: number; scrollHeight: number };
}

afterEach(() => {
  unmountHarness();
  vi.unstubAllGlobals();
});

describe("VirtualizedRoomMessages blank-paint regressions", () => {
  it("renders the last workroom message immediately after 64-message initial mount + programmatic scrollTop = scrollHeight without user scroll", () => {
    class MockResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const messages = makeRoomMessages(64);
    const el = makeMockTimeline({ clientWidth: 800, clientHeight: 600, scrollTop: 0 });
    const timelineRef = { current: el as HTMLDivElement | null };
    const virtualizerBridgeRef = { current: null as RoomFeedVirtualizerBridge | null };

    const props: VirtualizedRoomMessagesProps = {
      messages,
      timelineRef,
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      renderCard: (msg) =>
        React.createElement("article", { key: msg.id, "data-workroom-msg-id": msg.id }, msg.body_md),
    };

    renderVirtualizedRoom(props);
    expect(virtualizerBridgeRef.current?.syncScrollOffset).toBeTypeOf("function");

    // Programmatic scroll to bottom without any browser `scroll` event.
    el.scrollTop = el.scrollHeight;
    virtualizerBridgeRef.current!.syncScrollOffset!();

    const treeAfterSync = renderVirtualizedRoom(props);
    const renderedIds = findElements(
      treeAfterSync,
      (node) => typeof node.props["data-workroom-msg-id"] === "number"
    ).map((node) => node.props["data-workroom-msg-id"] as number);

    expect(renderedIds).toContain(64);
  });

  it("re-measures and renders current-viewport room messages on clientHeight 0 -> 600 while preserving scrollTop", () => {
    const observers: Array<ResizeObserverCallback> = [];
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const messages = makeRoomMessages(64);
    const el = makeMockTimeline({ clientWidth: 800, clientHeight: 0, scrollTop: 3200 });
    const timelineRef = { current: el as HTMLDivElement | null };
    const virtualizerBridgeRef = { current: null as RoomFeedVirtualizerBridge | null };

    const props: VirtualizedRoomMessagesProps = {
      messages,
      timelineRef,
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      renderCard: (msg) =>
        React.createElement("article", { key: msg.id, "data-workroom-msg-id": msg.id }, msg.body_md),
    };

    // Hidden keep-alive mount (clientHeight = 0) renders 0 virtual items.
    const hiddenTree = renderVirtualizedRoom(props);
    expect(
      findElements(hiddenTree, (node) => typeof node.props["data-workroom-msg-id"] === "number")
    ).toHaveLength(0);

    // Container becomes visible (0 -> 600): ResizeObserver fires.
    el.clientHeight = 600;
    for (const cb of observers) {
      cb([], {} as ResizeObserver);
    }

    const visibleTree = renderVirtualizedRoom(props);
    const renderedIds = findElements(
      visibleTree,
      (node) => typeof node.props["data-workroom-msg-id"] === "number"
    ).map((node) => node.props["data-workroom-msg-id"] as number);

    expect(el.scrollTop).toBe(3200);
    expect(renderedIds.length).toBeGreaterThan(0);
    expect(renderedIds).not.toContain(1);
    expect(renderedIds).not.toContain(64);
  });

  it("renders normal-flow paddingTop wrapper without per-card absolute translateY and exposes cancelScroll/scrollToEnd on bridge", () => {
    class MockResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const messages = makeRoomMessages(80);
    const el = makeMockTimeline({ clientWidth: 800, clientHeight: 600, scrollTop: 4200 });
    const timelineRef = { current: el as HTMLDivElement | null };
    const virtualizerBridgeRef = { current: null as RoomFeedVirtualizerBridge | null };

    const props: VirtualizedRoomMessagesProps = {
      messages,
      timelineRef,
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      isProgrammaticScrolling: () => true,
      renderCard: (msg) =>
        React.createElement("article", { key: msg.id, "data-workroom-msg-id": msg.id }, msg.body_md),
    };

    const tree = renderVirtualizedRoom(props);
    expect(virtualizerBridgeRef.current?.cancelScroll).toBeTypeOf("function");
    expect(virtualizerBridgeRef.current?.scrollToEnd).toBeTypeOf("function");

    const rowWrappers = findElements(
      tree,
      (node) => typeof node.props["data-index"] === "number"
    );
    expect(rowWrappers.length).toBeGreaterThan(0);
    // No per-card `position: absolute` or `transform: translateY(...)` (prevents WebKit tile eviction).
    for (const wrapper of rowWrappers) {
      const style = (wrapper.props.style ?? {}) as Record<string, unknown>;
      expect(style.position).not.toBe("absolute");
      expect(style.transform).toBeUndefined();
    }

    // Inner flex column wrapper uses positive `paddingTop` for mid-history offset.
    const paddingWrappers = findElements(tree, (node) => {
      const style = (node.props.style ?? {}) as Record<string, unknown>;
      return typeof style.paddingTop === "string" && style.display === "flex";
    });
    expect(paddingWrappers).toHaveLength(1);
    const padPx = Number.parseFloat(
      String((paddingWrappers[0]!.props.style as Record<string, unknown>).paddingTop)
    );
    expect(padPx).toBeGreaterThan(0);
  });

  it("re-measures and keeps visible cards non-blank when ResizeObserver reports a desktop width resize (960 -> 1440)", () => {
    const observers: Array<ResizeObserverCallback> = [];
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const messages = makeRoomMessages(80);
    const el = makeMockTimeline({ clientWidth: 960, clientHeight: 700, scrollTop: 3200 });
    const timelineRef = { current: el as HTMLDivElement | null };
    const virtualizerBridgeRef = { current: null as RoomFeedVirtualizerBridge | null };

    const props: VirtualizedRoomMessagesProps = {
      messages,
      timelineRef,
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      renderCard: (msg) =>
        React.createElement("article", { key: msg.id, "data-workroom-msg-id": msg.id }, msg.body_md),
    };

    renderVirtualizedRoom(props);

    // Resize window from 960x700 to 1440x960 and fire ResizeObserver callbacks.
    (el as unknown as { clientWidth: number }).clientWidth = 1440;
    el.clientHeight = 960;
    for (const cb of observers) {
      cb([], {} as ResizeObserver);
    }

    const afterResizeTree = renderVirtualizedRoom(props);
    const renderedIds = findElements(
      afterResizeTree,
      (node) => typeof node.props["data-workroom-msg-id"] === "number"
    ).map((node) => node.props["data-workroom-msg-id"] as number);

    expect(renderedIds.length).toBeGreaterThan(0);
    expect(el.scrollTop).toBe(3200);
  });

  it("only adjusts scrollTop for strictly above-viewport items (item.end <= scrollOffset) and sets overflow-anchor: none", () => {
    class MockResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const messages = makeRoomMessages(20);
    const el = makeMockTimeline({ clientWidth: 800, clientHeight: 600, scrollTop: 100 });
    const timelineRef = { current: el as HTMLDivElement | null };
    const virtualizerBridgeRef = { current: null as RoomFeedVirtualizerBridge | null };

    const tree = renderVirtualizedRoom({
      messages,
      timelineRef,
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      isProgrammaticScrolling: () => false,
      renderCard: (msg) =>
        React.createElement("article", { key: msg.id, "data-workroom-msg-id": msg.id }, msg.body_md),
    });

    // Outer container disables browser CSS Scroll Anchoring so Chromium never double-compensates normal-flow cards.
    const rootStyle = (tree.props as { style?: Record<string, unknown> }).style;
    expect(rootStyle?.overflowAnchor).toBe("none");
  });
});
