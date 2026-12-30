import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentMessage } from "@hydra/protocol";
import { SessionMessageList, type SessionMessageListProps } from "./SessionMessageList.js";
import type { SessionMessageVirtualizerBridge } from "./useSessionScrollNavigation.js";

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

function expandComponents(node: React.ReactNode): React.ReactNode {
  if (node === null || node === undefined || typeof node === "boolean") return node;
  if (Array.isArray(node)) return node.map(expandComponents);
  if (!React.isValidElement<Record<string, unknown>>(node)) return node;
  if (typeof node.type === "function") {
    const fn = node.type as (props: Record<string, unknown>) => React.ReactNode;
    if (fn.name === "VirtualizedSessionMessages") {
      return expandComponents(fn(node.props));
    }
    return node;
  }
  if (node.props.children !== undefined) {
    return React.cloneElement(node, {}, expandComponents(node.props.children as React.ReactNode));
  }
  return node;
}

function renderSessionMessageList(props: SessionMessageListProps): React.ReactElement {
  const fn = (
    SessionMessageList as unknown as { type: (p: SessionMessageListProps) => React.ReactNode }
  ).type;
  let tree: React.ReactElement;
  for (let pass = 0; pass < 6; pass++) {
    hookHarness.cursor = 0;
    hookHarness.effects = [];
    hookHarness.rerenderScheduled = false;
    tree = expandComponents(fn(props)) as React.ReactElement;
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

function makeLongMessages(count: number): ContentMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    role: i % 2 === 0 ? "user" : "assistant",
    markdown: `Session message #${i + 1} content line for virtualization blank-paint regression.`,
    timestamp: 1_700_000_000 + i * 10,
    origin: i % 2 === 0 ? "remote" : "local",
  }));
}

function makeMockScrollEl(opts: { clientWidth: number; clientHeight: number; scrollTop: number }) {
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

describe("SessionMessageList virtualizer blank-paint regressions", () => {
  it("renders the last message immediately after 64-message initial mount + programmatic scrollTop = scrollHeight without user scroll", () => {
    const observers: Array<{ cb: ResizeObserverCallback }> = [];
    class MockResizeObserver {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        observers.push({ cb });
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

    const messages = makeLongMessages(64);
    const el = makeMockScrollEl({ clientWidth: 800, clientHeight: 600, scrollTop: 0 });
    const scrollContainerRef = { current: el };
    const virtualizerBridgeRef = { current: null as SessionMessageVirtualizerBridge | null };

    const props: SessionMessageListProps = {
      sessionKey: "m1:agy:long-cold-load",
      projectPath: "/tmp/Hydra",
      messages,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
      projection: { status: "idle" },
      loadingMessages: false,
      isActiveTurn: false,
      isNativeControl: true,
      rewindBusy: false,
      forkBusySeq: null,
      scrollContainerRef,
      userMsgRefs: { current: new Map() },
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      isStickyFollowingBottom: () => true,
      turnJumpItems: [],
      activeTurnSeq: null,
      highlightedTurnSeq: null,
      showJumpLatest: false,
      onScroll: vi.fn(),
      onUserScrollInterrupt: vi.fn(),
      onOpenFileLink: vi.fn(),
      onSelectRewindTarget: vi.fn(),
      onForkFrom: vi.fn(),
      onJumpToTurn: vi.fn(),
      onJumpTop: vi.fn(),
      onJumpBottom: vi.fn(),
    };

    // 1. Mount 64 messages; simulate programmatic bottom jump (scrollTop = scrollHeight) with ZERO user scroll events.
    renderSessionMessageList(props);
    expect(virtualizerBridgeRef.current?.syncScrollOffset).toBeTypeOf("function");

    el.scrollTop = el.scrollHeight;
    virtualizerBridgeRef.current!.syncScrollOffset!();

    const treeAfterSync = renderSessionMessageList(props);
    const renderedIndices = findElements(
      treeAfterSync,
      (node) => typeof node.props["data-index"] === "number"
    ).map((node) => node.props["data-index"] as number);

    expect(renderedIndices).toContain(63);
  });

  it("re-measures and renders current-viewport messages on clientHeight 0 -> 600 without yanking mid-history scrollTop", () => {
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

    const messages = makeLongMessages(64);
    const el = makeMockScrollEl({ clientWidth: 800, clientHeight: 0, scrollTop: 3200 });
    const scrollContainerRef = { current: el };
    const virtualizerBridgeRef = { current: null as SessionMessageVirtualizerBridge | null };

    const props: SessionMessageListProps = {
      sessionKey: "m1:agy:keepalive-restore",
      projectPath: "/tmp/Hydra",
      messages,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
      projection: { status: "idle" },
      loadingMessages: false,
      isActiveTurn: false,
      isNativeControl: true,
      rewindBusy: false,
      forkBusySeq: null,
      scrollContainerRef,
      userMsgRefs: { current: new Map() },
      virtualizerBridgeRef,
      onVirtualSizeChange: vi.fn(),
      isStickyFollowingBottom: () => false,
      turnJumpItems: [],
      activeTurnSeq: null,
      highlightedTurnSeq: null,
      showJumpLatest: true,
      onScroll: vi.fn(),
      onUserScrollInterrupt: vi.fn(),
      onOpenFileLink: vi.fn(),
      onSelectRewindTarget: vi.fn(),
      onForkFrom: vi.fn(),
      onJumpToTurn: vi.fn(),
      onJumpTop: vi.fn(),
      onJumpBottom: vi.fn(),
    };

    // Hidden keep-alive mount (clientHeight = 0) produces 0 rendered virtual items.
    const hiddenTree = renderSessionMessageList(props);
    expect(
      findElements(hiddenTree, (node) => typeof node.props["data-index"] === "number")
    ).toHaveLength(0);

    // Tab becomes visible: clientHeight transitions 0 -> 600; ResizeObserver fires.
    el.clientHeight = 600;
    for (const cb of observers) {
      cb([], {} as ResizeObserver);
    }

    const visibleTree = renderSessionMessageList(props);
    const renderedIndices = findElements(
      visibleTree,
      (node) => typeof node.props["data-index"] === "number"
    ).map((node) => node.props["data-index"] as number);

    // Virtualizer rendered mid-history messages at scrollTop = 3200 without yanking to bottom!
    expect(el.scrollTop).toBe(3200);
    expect(renderedIndices.length).toBeGreaterThan(0);
    expect(renderedIndices).not.toContain(0);
    expect(renderedIndices).not.toContain(63);
  });
});
