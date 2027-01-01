import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkroomMessage } from "@hydra/protocol";
import { OWNER_JUMP_SETTLE_MS } from "./roomFeedNavigation.js";
import {
  type RoomFeedScrollNavigation,
  type RoomFeedVirtualizerBridge,
  type UseRoomFeedScrollNavigationOptions,
  useRoomFeedScrollNavigation,
} from "./useRoomFeedScrollNavigation.js";

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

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
      useLayoutEffect: useEffect,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHook(options: UseRoomFeedScrollNavigationOptions): RoomFeedScrollNavigation {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = useRoomFeedScrollNavigation(options);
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

function unmountHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

function makeMsg(id: number, overrides: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id,
    room_id: "rm-1",
    sender_type: "coworker",
    sender_id: "lead",
    recipients: ["dev"],
    kind: "message",
    body_md: `Message #${id}`,
    created_at: 1700000000 + id,
    ...overrides,
  };
}

interface FakeRafController {
  flushNext: () => void;
  flushAll: () => void;
  pendingCount: () => number;
  restore: () => void;
}

function installFakeRaf(): FakeRafController {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  }) as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    queue.delete(id);
  }) as typeof globalThis.cancelAnimationFrame;

  return {
    flushNext: () => {
      const first = queue.entries().next();
      if (first.done) return;
      const [id, cb] = first.value;
      queue.delete(id);
      cb(performance.now());
    },
    flushAll: () => {
      while (queue.size > 0) {
        const first = queue.entries().next();
        if (first.done) break;
        const [id, cb] = first.value;
        queue.delete(id);
        cb(performance.now());
      }
    },
    pendingCount: () => queue.size,
    restore: () => {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
    },
  };
}

afterEach(() => {
  unmountHarness();
  vi.useRealTimers();
});

describe("useRoomFeedScrollNavigation virtualized align-start jump & settle", () => {
  it("uses align:'start' and aligns the TOP of a taller-than-viewport @owner card to the top of the timeline (never middle)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_700_000_000_000));
    const raf = installFakeRaf();
    try {
      const messages: WorkroomMessage[] = [
        makeMsg(1),
        makeMsg(2, { recipients: ["@owner"], body_md: "Tall owner report\n".repeat(120) }),
        makeMsg(3),
        makeMsg(4),
      ];

      // Viewport is 500px tall; tall @owner card #2 is 1400px tall starting at absTop = 800.
      const containerTop = 100;
      const cardAbsTop = new Map<number, number>([
        [1, 16],
        [2, 800],
        [3, 2240],
        [4, 2600],
      ]);
      const mountedNodes = new Set<HTMLElement>();
      const fakeTimeline = {
        scrollHeight: 3200,
        clientHeight: 500,
        scrollTop: 2700,
        contains: (node: HTMLElement) => mountedNodes.has(node),
        getBoundingClientRect: () => ({
          top: containerTop,
          bottom: containerTop + 500,
          height: 500,
        }),
      };

      const tallCardNode = {
        getBoundingClientRect: () => {
          const top = containerTop + (cardAbsTop.get(2)! - fakeTimeline.scrollTop);
          return { top, bottom: top + 1400, height: 1400 };
        },
      } as unknown as HTMLElement;

      const scrollToIndex = vi.fn((index: number, opts?: { align?: string }) => {
        if (opts?.align === "end") {
          fakeTimeline.scrollTop = 2700;
          return;
        }
        // Simulate virtualizer landing slightly off (e.g. estimated start 850 + no top padding)
        // and mounting the target DOM card.
        if (index === 1) {
          fakeTimeline.scrollTop = 850;
          mountedNodes.add(tallCardNode);
          nav.msgNodeRefs.current.set(2, tallCardNode);
        }
      });

      const bridge: RoomFeedVirtualizerBridge = {
        getVisibleIndexRange: () => ({ startIndex: 3, endIndex: 3 }),
        getFirstVisibleAnchor: () => ({ msgId: 4, offsetInItem: 0 }),
        scrollToIndex,
        measure: vi.fn(),
      };

      const nav = renderHook({
        roomId: "rm-1",
        messages,
        loadingMore: false,
        isVisible: true,
      });
      nav.timelineRef.current = fakeTimeline as unknown as HTMLDivElement;
      nav.virtualizerBridgeRef.current = bridge;

      // Trigger jump to tall @owner message #2
      nav.jumpToOwnerMessage("prev");

      // Pass 1 must use align: "start" (NEVER "center")
      expect(scrollToIndex).toHaveBeenCalledWith(1, { align: "start" });
      expect(scrollToIndex).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ align: "center" })
      );

      // Pass 2 (rAF) refines scrollTop using mounted DOM node to exact top + 16px breathing padding
      raf.flushNext();
      expect(fakeTimeline.scrollTop).toBe(784); // 800 - 16
      const rectAfterRaf = tallCardNode.getBoundingClientRect();
      expect(rectAfterRaf.top - containerTop).toBe(16);

      // Async virtualizer size correction (above-viewport item expanded by +120px -> card #2 shifts to 920)
      vi.advanceTimersByTime(100);
      cardAbsTop.set(2, 920);
      fakeTimeline.scrollHeight = 3320;
      nav.notifyVirtualSizeChange();

      // Within settle window, top stays precisely pinned to containerTop + 16px
      expect(fakeTimeline.scrollTop).toBe(904); // 920 - 16
      expect(tallCardNode.getBoundingClientRect().top - containerTop).toBe(16);
    } finally {
      raf.restore();
    }
  });

  it("falls back to bridge.scrollToIndex(curIdx, { align: 'start' }) when target DOM node is not yet mounted in container", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_700_000_000_000));
    const raf = installFakeRaf();
    try {
      const messages: WorkroomMessage[] = [
        makeMsg(10),
        makeMsg(20, { recipients: ["@owner"] }),
        makeMsg(30),
      ];

      const fakeTimeline = {
        scrollHeight: 3000,
        clientHeight: 500,
        scrollTop: 2500,
        contains: () => false, // detached or not mounted yet
        getBoundingClientRect: () => ({ top: 0, bottom: 500, height: 500 }),
      } as unknown as HTMLDivElement;

      const scrollToIndex = vi.fn();
      const syncScrollOffset = vi.fn();
      const bridge: RoomFeedVirtualizerBridge = {
        getVisibleIndexRange: () => ({ startIndex: 2, endIndex: 2 }),
        getFirstVisibleAnchor: () => ({ msgId: 30, offsetInItem: 0 }),
        scrollToIndex,
        measure: vi.fn(),
        syncScrollOffset,
      };

      const nav = renderHook({
        roomId: "rm-1",
        messages,
        loadingMore: false,
        isVisible: true,
      });
      nav.timelineRef.current = fakeTimeline as unknown as HTMLDivElement;
      nav.virtualizerBridgeRef.current = bridge;

      expect(nav.jumpToMessageById(20)).toBe(true);
      expect(scrollToIndex).toHaveBeenCalledTimes(1);
      expect(scrollToIndex).toHaveBeenNthCalledWith(1, 1, { align: "start" });
      // Syncs virtualizer immediately in the same event turn to prevent 1-frame WebKit blank flash.
      expect(syncScrollOffset).toHaveBeenCalledTimes(1);

      raf.flushNext();
      expect(scrollToIndex).toHaveBeenCalledTimes(2);
      expect(scrollToIndex).toHaveBeenNthCalledWith(2, 1, { align: "start" });
    } finally {
      raf.restore();
    }
  });

  it("never hijacks scroll after user wheel/touch interrupt, and clears settle on expiry, room switch, epoch advance, or unmount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_700_000_000_000));
    const raf = installFakeRaf();
    try {
      const messagesRoom1: WorkroomMessage[] = [
        makeMsg(1),
        makeMsg(2, { recipients: ["@owner"] }),
        makeMsg(3),
      ];
      const containerTop = 0;
      let card2AbsTop = 600;
      const fakeTimeline = {
        scrollHeight: 2400,
        clientHeight: 400,
        scrollTop: 2000,
        contains: () => true,
        getBoundingClientRect: () => ({ top: containerTop, bottom: 400, height: 400 }),
      } as unknown as HTMLDivElement;

      const card2Node = {
        getBoundingClientRect: () => {
          const top = containerTop + (card2AbsTop - fakeTimeline.scrollTop);
          return { top, bottom: top + 900, height: 900 };
        },
      } as unknown as HTMLElement;

      const scrollToIndex = vi.fn();
      const bridge: RoomFeedVirtualizerBridge = {
        getVisibleIndexRange: () => ({ startIndex: 1, endIndex: 1 }),
        getFirstVisibleAnchor: () => ({ msgId: 2, offsetInItem: 0 }),
        scrollToIndex,
        measure: vi.fn(),
      };

      let nav = renderHook({
        roomId: "rm-1",
        feedEpochMsgId: 0,
        messages: messagesRoom1,
        loadingMore: false,
        isVisible: true,
      });
      nav.timelineRef.current = fakeTimeline as unknown as HTMLDivElement;
      nav.virtualizerBridgeRef.current = bridge;
      nav.msgNodeRefs.current.set(2, card2Node);

      // 1. User interrupts with wheel BEFORE rAF/settle finishes -> rAF cancelled and notifyVirtualSizeChange must NOT hijack scroll
      nav.jumpToMessageById(2);
      expect(raf.pendingCount()).toBe(1);
      fakeTimeline.scrollTop = 1050;
      nav.handleUserScrollInterrupt({ deltaX: 0, deltaY: 120 } as React.WheelEvent<HTMLDivElement>);
      expect(raf.pendingCount()).toBe(0);

      card2AbsTop = 750;
      nav.notifyVirtualSizeChange();
      expect(fakeTimeline.scrollTop).toBe(1050);

      // 2. Touch interrupt also cancels settle immediately
      nav.jumpToMessageById(2);
      fakeTimeline.scrollTop = 1120;
      nav.handleUserScrollInterrupt({} as React.TouchEvent<HTMLDivElement>);
      card2AbsTop = 820;
      nav.notifyVirtualSizeChange();
      expect(fakeTimeline.scrollTop).toBe(1120);

      // 3. After settle window expires (> OWNER_JUMP_SETTLE_MS), notifyVirtualSizeChange stops re-aligning
      nav.jumpToMessageById(2);
      raf.flushAll();
      expect(fakeTimeline.scrollTop).toBe(804); // 820 - 16
      vi.advanceTimersByTime(OWNER_JUMP_SETTLE_MS + 10);
      fakeTimeline.scrollTop = 950;
      card2AbsTop = 860;
      nav.notifyVirtualSizeChange();
      expect(fakeTimeline.scrollTop).toBe(950);

      // 4. Epoch advance clears pending jump settle immediately
      nav.jumpToMessageById(2);
      expect(raf.pendingCount()).toBe(1);
      nav = renderHook({
        roomId: "rm-1",
        feedEpochMsgId: 3,
        messages: messagesRoom1,
        loadingMore: false,
        isVisible: true,
      });
      expect(raf.pendingCount()).toBe(0);

      // 5. Room switch clears pending jump settle immediately
      nav.jumpToMessageById(2);
      expect(raf.pendingCount()).toBe(1);
      nav = renderHook({
        roomId: "rm-2",
        feedEpochMsgId: 0,
        messages: [makeMsg(101, { room_id: "rm-2", recipients: ["@owner"] })],
        loadingMore: false,
        isVisible: true,
      });
      expect(raf.pendingCount()).toBe(0);

      // 6. Unmount clears pending jump settle rAF cleanly
      nav.jumpToMessageById(101);
      expect(raf.pendingCount()).toBe(1);
      unmountHarness();
      expect(raf.pendingCount()).toBe(0);
    } finally {
      raf.restore();
    }
  });

  it("calls syncScrollOffset on initial scrollToBottom and restores mid-history scrollTop without yanking on keep-alive visibility return", () => {
    const raf = installFakeRaf();
    try {
      const messages = Array.from({ length: 60 }, (_, i) => makeMsg(i + 1));
      const syncScrollOffset = vi.fn();
      const fakeTimeline = {
        scrollHeight: 9000,
        clientHeight: 600,
        scrollTop: 0,
        contains: () => true,
        getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
      };

      const bridge: RoomFeedVirtualizerBridge = {
        getVisibleIndexRange: () => ({ startIndex: 20, endIndex: 28 }),
        getFirstVisibleAnchor: () => ({ msgId: 21, offsetInItem: 0 }),
        scrollToIndex: vi.fn(),
        measure: vi.fn(),
        syncScrollOffset,
      };

      let nav = renderHook({
        roomId: "rm-sync",
        messages: [],
        loadingMore: false,
        isVisible: true,
      });
      nav.timelineRef.current = fakeTimeline as unknown as HTMLDivElement;
      nav.virtualizerBridgeRef.current = bridge;

      // Initial populated load snaps to bottom and syncs virtualizer immediately.
      nav = renderHook({
        roomId: "rm-sync",
        messages: messages.map((m) => ({ ...m, room_id: "rm-sync" })),
        loadingMore: false,
        isVisible: true,
      });
      expect(fakeTimeline.scrollTop).toBe(9000);
      expect(syncScrollOffset).toHaveBeenCalledTimes(1);

      // User scrolls up to read mid-history (scrollTop = 2800).
      fakeTimeline.scrollTop = 2800;
      nav.handleUserScrollInterrupt({ deltaX: 0, deltaY: -120 } as React.WheelEvent<HTMLDivElement>);
      nav.handleTimelineScroll();

      // Hide keep-alive tab (display: none zeros scrollTop/clientHeight).
      syncScrollOffset.mockClear();
      fakeTimeline.clientHeight = 0;
      fakeTimeline.scrollTop = 0;
      nav = renderHook({
        roomId: "rm-sync",
        messages: messages.map((m) => ({ ...m, room_id: "rm-sync" })),
        loadingMore: false,
        isVisible: false,
      });

      // Return visible -> restores mid-history scrollTop (2800, NOT yanked to 9000) and calls syncScrollOffset().
      fakeTimeline.clientHeight = 600;
      nav = renderHook({
        roomId: "rm-sync",
        messages: messages.map((m) => ({ ...m, room_id: "rm-sync" })),
        loadingMore: false,
        isVisible: true,
      });
      raf.flushAll();
      expect(fakeTimeline.scrollTop).toBe(2800);
      expect(syncScrollOffset).toHaveBeenCalledTimes(1);
    } finally {
      raf.restore();
    }
  });

  it("scrollToBottom('smooth', true) under virtualization cancels active jumps, uses scrollToEnd('auto'), converges via rAF, and suppresses item-size adjustment", () => {
    const raf = installFakeRaf();
    try {
      const messages = Array.from({ length: 40 }, (_, i) =>
        makeMsg(i + 1, { room_id: "rm-latest", recipients: i === 5 ? ["@owner"] : ["dev"] })
      );
      const scrollToSpy = vi.fn();
      const fakeTimeline = {
        scrollHeight: 8000,
        clientHeight: 600,
        scrollTop: 500,
        scrollTo: scrollToSpy,
        contains: () => true,
        getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
      };

      const cancelScroll = vi.fn();
      const scrollToEnd = vi.fn();
      const syncScrollOffset = vi.fn();
      const bridge: RoomFeedVirtualizerBridge = {
        getVisibleIndexRange: () => ({ startIndex: 3, endIndex: 8 }),
        getFirstVisibleAnchor: () => ({ msgId: 4, offsetInItem: 0 }),
        scrollToIndex: vi.fn(),
        scrollToEnd,
        cancelScroll,
        measure: vi.fn(),
        syncScrollOffset,
      };

      const nav = renderHook({
        roomId: "rm-latest",
        messages,
        loadingMore: false,
        isVisible: true,
      });
      nav.timelineRef.current = fakeTimeline as unknown as HTMLDivElement;
      nav.virtualizerBridgeRef.current = bridge;

      // Simulate user scrolled near top, then clicking `↓ Latest` (`scrollToBottom("smooth", true)`).
      fakeTimeline.scrollTop = 500;
      nav.handleUserScrollInterrupt({ deltaX: 0, deltaY: -120 } as React.WheelEvent<HTMLDivElement>);
      expect(nav.isProgrammaticScrolling()).toBe(false);

      cancelScroll.mockClear();
      scrollToEnd.mockClear();
      syncScrollOffset.mockClear();
      scrollToSpy.mockClear();

      nav.scrollToBottom("smooth", true);

      // Must NOT invoke raw browser smooth scroll when virtualized; must cancel prior scroll,
      // invoke deterministic scrollToEnd({ behavior: "auto" }), set scrollTop to scrollHeight,
      // and keep isProgrammaticScrolling() === true so size compensation never fights it.
      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(cancelScroll).toHaveBeenCalled();
      expect(scrollToEnd).toHaveBeenCalledWith({ behavior: "auto" });
      expect(fakeTimeline.scrollTop).toBe(8000);
      expect(syncScrollOffset).toHaveBeenCalledWith({ cancelInFlightScroll: true });
      expect(nav.isProgrammaticScrolling()).toBe(true);

      // Tail cards expand from estimated 8000px to measured 10400px before rAF settle pass.
      fakeTimeline.scrollHeight = 10400;
      raf.flushNext();
      expect(fakeTimeline.scrollTop).toBe(10400);
    } finally {
      raf.restore();
    }
  });

  it("syncs showJumpBottom when virtual size expands during a jump lock so post-resize Latest button is never hidden", () => {
    const messages = Array.from({ length: 20 }, (_, i) =>
      makeMsg(i + 1, { room_id: "rm-resize", recipients: i === 14 ? ["@owner"] : ["dev"] })
    );
    const fakeTimeline = {
      scrollHeight: 4000,
      clientHeight: 600,
      scrollTop: 3400,
      scrollTo: ({ top }: { top?: number }) => {
        if (typeof top === "number") fakeTimeline.scrollTop = top;
      },
      contains: () => true,
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
    };

    const bridge: RoomFeedVirtualizerBridge = {
      getVisibleIndexRange: () => ({ startIndex: 14, endIndex: 19 }),
      getFirstVisibleAnchor: () => ({ msgId: 15, offsetInItem: 0 }),
      scrollToIndex: vi.fn(),
      scrollToEnd: vi.fn(),
      cancelScroll: vi.fn(),
      measure: vi.fn(),
      syncScrollOffset: vi.fn(),
    };

    let nav = renderHook({
      roomId: "rm-resize",
      messages,
      loadingMore: false,
      isVisible: true,
    });
    nav.timelineRef.current = fakeTimeline as unknown as HTMLDivElement;
    nav.virtualizerBridgeRef.current = bridge;

    // 1. Trigger @owner jump (sets programmaticJumpUntilRef lock), then simulate a viewport
    //    resize clamping scrollTop near bottom (`showJumpBottom = false`).
    nav.jumpToOwnerMessage("prev");
    fakeTimeline.scrollTop = 3400;
    nav.handleTimelineScroll();
    nav = renderHook({
      roomId: "rm-resize",
      messages,
      loadingMore: false,
      isVisible: true,
    });
    expect(nav.showJumpBottom).toBe(false);

    // 2. While still inside the jump lock, cards re-wrap taller (+2766px) without a DOM scroll event.
    //    notifyVirtualSizeChange MUST sync showJumpBottom -> true so the Latest button is visible.
    fakeTimeline.scrollHeight = 6766;
    nav.notifyVirtualSizeChange();
    nav = renderHook({
      roomId: "rm-resize",
      messages,
      loadingMore: false,
      isVisible: true,
    });
    expect(nav.showJumpBottom).toBe(true);
  });
});
