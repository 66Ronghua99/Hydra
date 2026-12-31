import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentMessage } from "@hydra/protocol";
import {
  BOTTOM_STICKY_PX,
  SMOOTH_SCROLL_LOCK_MS,
  reconcileChatBottomScrollState,
  useSessionScrollNavigation,
  type UseSessionScrollNavigationParams,
  type UseSessionScrollNavigationResult,
} from "./useSessionScrollNavigation.js";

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
    default: { ...actual, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect: useEffect },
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

function renderHook(params: UseSessionScrollNavigationParams): UseSessionScrollNavigationResult {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = useSessionScrollNavigation(params);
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

function makeMessages(count = 2): ContentMessage[] {
  const out: ContentMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      seq: i * 2 + 1,
      role: "user",
      markdown: `Prompt ${i + 1}`,
      timestamp: 1700000000 + i * 10,
      origin: "remote",
    });
    out.push({
      seq: i * 2 + 2,
      role: "assistant",
      markdown: `Reply ${i + 1}`,
      timestamp: 1700000005 + i * 10,
      origin: "local",
    });
  }
  return out;
}

function makeScrollContainer(overrides: Partial<HTMLDivElement> = {}) {
  const scrollTo = vi.fn();
  const el = {
    scrollHeight: 2000,
    scrollTop: 0,
    clientHeight: 500,
    scrollTo,
    getBoundingClientRect: () => ({ top: 100 }),
    ...overrides,
  } as unknown as HTMLDivElement & { scrollTo: ReturnType<typeof vi.fn> };
  return el;
}

afterEach(() => {
  unmountHarness();
  vi.useRealTimers();
});

describe("reconcileChatBottomScrollState", () => {
  it("clears lock and hides jump button when near bottom", () => {
    const res = reconcileChatBottomScrollState({
      scrollHeight: 1000,
      scrollTop: 500 - BOTTOM_STICKY_PX + 10,
      clientHeight: 500,
      nowMs: 1000,
      programmaticBottomScrollUntil: 1500,
    });
    expect(res).toEqual({
      nearBottom: true,
      nextLockUntil: 0,
      nextIsNearBottom: true,
      nextShowJumpLatest: false,
    });
  });

  it("preserves lock without flipping state during smooth programmatic scroll", () => {
    const res = reconcileChatBottomScrollState({
      scrollHeight: 1000,
      scrollTop: 100,
      clientHeight: 500,
      nowMs: 1000,
      programmaticBottomScrollUntil: 1000 + SMOOTH_SCROLL_LOCK_MS,
    });
    expect(res).toEqual({
      nearBottom: false,
      nextLockUntil: 1000 + SMOOTH_SCROLL_LOCK_MS,
      nextIsNearBottom: null,
      nextShowJumpLatest: null,
    });
  });

  it("shows jump-to-latest button when scrolled away after lock expires", () => {
    const res = reconcileChatBottomScrollState({
      scrollHeight: 1200,
      scrollTop: 100,
      clientHeight: 500,
      nowMs: 3000,
      programmaticBottomScrollUntil: 2000,
    });
    expect(res).toEqual({
      nearBottom: false,
      nextLockUntil: 0,
      nextIsNearBottom: false,
      nextShowJumpLatest: true,
    });
  });
});

describe("useSessionScrollNavigation", () => {
  it("jumps instantly on initial load, follows own sends smoothly, and respects user scroll interrupt", () => {
    const msgs = makeMessages(2);
    let state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: [] },
      messages: [],
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });

    const container = makeScrollContainer({ scrollHeight: 1800, scrollTop: 0, clientHeight: 500 });
    state.scrollContainerRef.current = container;

    // Initial load jumps instantly via scrollTop assignment.
    state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(container.scrollTop).toBe(1800);
    expect(state.showJumpLatest).toBe(false);

    // Horizontal-dominant wheel event should not interrupt bottom follow.
    container.scrollTop = 200;
    state.handleUserScrollInterrupt({ deltaX: 40, deltaY: 5 } as React.WheelEvent<HTMLDivElement>);
    state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.showJumpLatest).toBe(false);

    // Vertical wheel scroll away from bottom unlocks sticky bottom and shows Jump Latest.
    state.handleUserScrollInterrupt({ deltaX: 0, deltaY: -40 } as React.WheelEvent<HTMLDivElement>);
    state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.showJumpLatest).toBe(true);

    // markOwnSendScroll(true) smoothly scrolls and hides Jump Latest.
    state.markOwnSendScroll(true);
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 1800, behavior: "smooth" });
    state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.showJumpLatest).toBe(false);
  });

  it("jumps to a turn, highlights it for 1200ms, and resets state on sessionKey switch", () => {
    vi.useFakeTimers();
    const msgs = makeMessages(2);
    let state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });

    const container = makeScrollContainer({ scrollHeight: 2000, scrollTop: 300, clientHeight: 500 });
    state.scrollContainerRef.current = container;
    state.userMsgRefs.current.set(3, {
      getBoundingClientRect: () => ({ top: 450 }),
    } as unknown as HTMLDivElement);

    state.jumpToTurn(3);
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 634, behavior: "smooth" });

    state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.activeTurnSeq).toBe(3);
    expect(state.highlightedTurnSeq).toBe(3);

    vi.advanceTimersByTime(1200);
    state = renderHook({
      sessionKey: "m1:agy:s1",
      locale: "en",
      messageState: { key: "m1:agy:s1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.highlightedTurnSeq).toBeNull();

    // Session switch effect clears refs and resets turn-jump state; re-render observes state.
    renderHook({
      sessionKey: "m1:agy:s2",
      locale: "en",
      messageState: { key: "m1:agy:s2", list: [] },
      messages: [],
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    state = renderHook({
      sessionKey: "m1:agy:s2",
      locale: "en",
      messageState: { key: "m1:agy:s2", list: [] },
      messages: [],
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.userMsgRefs.current.size).toBe(0);
    expect(state.activeTurnSeq).toBeNull();
    expect(state.showJumpLatest).toBe(false);
  });

  it("uses O(1) virtualizer bridge with zero getBoundingClientRect calls on scroll and jumps to unmounted turns", () => {
    vi.useFakeTimers();
    const msgs = makeMessages(50);
    let state = renderHook({
      sessionKey: "m1:agy:virt-1",
      locale: "en",
      messageState: { key: "m1:agy:virt-1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });

    const containerBcrSpy = vi.fn(() => ({ top: 100 }));
    const nodeBcrSpy = vi.fn(() => ({ top: 200 }));
    const container = makeScrollContainer({ scrollHeight: 15000, scrollTop: 6000, clientHeight: 600 });
    container.getBoundingClientRect = containerBcrSpy as unknown as typeof container.getBoundingClientRect;
    state.scrollContainerRef.current = container;
    state.userMsgRefs.current.set(1, {
      getBoundingClientRect: nodeBcrSpy,
    } as unknown as HTMLDivElement);

    const scrollToIndex = vi.fn();
    state.virtualizerBridgeRef.current = {
      getVisibleIndexRange: () => ({ startIndex: 20, endIndex: 26 }),
      scrollToIndex,
      measure: vi.fn(),
    };

    // Scrolling updates activeTurnSeq from virtualizer index range with ZERO BCR calls.
    state.handleScroll();
    expect(containerBcrSpy).not.toHaveBeenCalled();
    expect(nodeBcrSpy).not.toHaveBeenCalled();

    state = renderHook({
      sessionKey: "m1:agy:virt-1",
      locale: "en",
      messageState: { key: "m1:agy:virt-1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    // Index 20 corresponds to seq 21 (user turn)
    expect(state.activeTurnSeq).toBe(21);

    // Jumping to an unmounted historical turn (seq 5, index 4) delegates to bridge.scrollToIndex.
    state.jumpToTurn(5);
    expect(scrollToIndex).toHaveBeenCalledWith(4, { align: "start" });
    expect(containerBcrSpy).not.toHaveBeenCalled();
    expect(nodeBcrSpy).not.toHaveBeenCalled();
  });

  it("reports isStickyFollowingBottom accurately and guards notifyVirtualSizeChange against false scroll-away", () => {
    const msgs = makeMessages(6);
    let state = renderHook({
      sessionKey: "m1:agy:sticky-1",
      locale: "en",
      messageState: { key: "m1:agy:sticky-1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });

    const container = makeScrollContainer({ scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 });
    state.scrollContainerRef.current = container;
    expect(state.isStickyFollowingBottom()).toBe(true);

    // When virtualizer expands totalSize while sticky-following bottom, notifyVirtualSizeChange
    // pins scrollTop to bottom and sets a short programmatic lock so intermediate scroll events
    // cannot flip isNearBottom false or pop the "Latest" pill.
    (container as unknown as { scrollHeight: number }).scrollHeight = 2600;
    state.notifyVirtualSizeChange();
    expect(container.scrollTop).toBe(2600);

    // Simulated intermediate scroll event before final layout settles stays locked near bottom.
    container.scrollTop = 1900;
    state.handleScroll();
    state = renderHook({
      sessionKey: "m1:agy:sticky-1",
      locale: "en",
      messageState: { key: "m1:agy:sticky-1", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    expect(state.showJumpLatest).toBe(false);
    expect(state.isStickyFollowingBottom()).toBe(true);

    // Explicit user wheel-up interrupt breaks sticky follow so virtualizer anchor preservation applies.
    state.handleUserScrollInterrupt({ deltaX: 0, deltaY: -80 } as React.WheelEvent<HTMLDivElement>);
    expect(state.isStickyFollowingBottom()).toBe(false);
  });

  it("does not repeatedly call smooth scrollTo or flash Latest on unchanged empty displayTail frames", () => {
    const msgs = makeMessages(2);
    let state = renderHook({
      sessionKey: "m1:agy:think-no-flicker",
      locale: "en",
      messageState: { key: "m1:agy:think-no-flicker", list: [] },
      messages: [],
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });

    const container = makeScrollContainer({ scrollHeight: 1800, scrollTop: 1300, clientHeight: 500 });
    state.scrollContainerRef.current = container;

    // Initial load jumps instantly.
    state = renderHook({
      sessionKey: "m1:agy:think-no-flicker",
      locale: "en",
      messageState: { key: "m1:agy:think-no-flicker", list: msgs },
      messages: msgs,
      visibleOptimisticUserMsgs: [],
      displayTail: [],
    });
    container.scrollTop = 1300;
    container.scrollTo.mockClear();

    // Repeated renders with brand-new empty [] displayTail references must NOT trigger smooth scrollTo.
    for (let i = 0; i < 10; i += 1) {
      state = renderHook({
        sessionKey: "m1:agy:think-no-flicker",
        locale: "en",
        messageState: { key: "m1:agy:think-no-flicker", list: msgs },
        messages: msgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      });
    }
    expect(container.scrollTo).not.toHaveBeenCalled();
    expect(state.showJumpLatest).toBe(false);

    // Direct scrollToBottom("smooth") when already at bottom (distance <= 1) is also a no-op.
    state.scrollToBottom("smooth");
    expect(container.scrollTo).not.toHaveBeenCalled();
  });

  it("keeps sticky-bottom pinned without flashing Latest when scrollContainer shrinks for Thinking banner", () => {
    const resizeHolder: { cb: ResizeObserverCallback | null } = { cb: null };
    const disconnect = vi.fn();
    const observe = vi.fn();
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeHolder.cb = cb;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    try {
      const msgs = makeMessages(3);
      const container = makeScrollContainer({
        scrollHeight: 1800,
        scrollTop: 1300,
        clientHeight: 500,
      });

      // Attach container ref on first render by mutating ref before second session switch triggers effect.
      let state = renderHook({
        sessionKey: "m1:agy:resize-init",
        locale: "en",
        messageState: { key: "m1:agy:resize-init", list: [] },
        messages: [],
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      });
      state.scrollContainerRef.current = container;

      state = renderHook({
        sessionKey: "m1:agy:resize-shrink",
        locale: "en",
        messageState: { key: "m1:agy:resize-shrink", list: msgs },
        messages: msgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      });
      expect(observe).toHaveBeenCalledWith(container);
      container.scrollTop = 1300;

      // Simulate Thinking... banner mounting and shrinking scrollContainer.clientHeight by 36px.
      (container as unknown as { clientHeight: number }).clientHeight = 464;
      resizeHolder.cb?.([], {} as ResizeObserver);

      expect(container.scrollTop).toBe(1800);
      expect(state.showJumpLatest).toBe(false);

      // If the user explicitly scrolled up, subsequent viewport shrink must NOT yank them to bottom.
      container.scrollTop = 400;
      state.handleUserScrollInterrupt({ deltaX: 0, deltaY: -100 } as React.WheelEvent<HTMLDivElement>);
      (container as unknown as { clientHeight: number }).clientHeight = 420;
      resizeHolder.cb?.([], {} as ResizeObserver);
      expect(container.scrollTop).toBe(400);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls syncScrollOffset on instant bottom jump and restores mid-history scrollTop without yanking on keep-alive visibility recovery", () => {
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      const msgs = makeMessages(30);
      const syncScrollOffset = vi.fn();
      const scrollToIndex = vi.fn();
      const container = makeScrollContainer({
        scrollHeight: 9000,
        scrollTop: 0,
        clientHeight: 600,
      });

      let state = renderHook({
        sessionKey: "m1:agy:sync-test",
        locale: "en",
        messageState: { key: "m1:agy:sync-test", list: [] },
        messages: [],
        visibleOptimisticUserMsgs: [],
        displayTail: [],
        isVisible: true,
      });
      state.scrollContainerRef.current = container;
      state.virtualizerBridgeRef.current = {
        getVisibleIndexRange: () => ({ startIndex: 0, endIndex: 10 }),
        scrollToIndex,
        measure: vi.fn(),
        syncScrollOffset,
      };

      // Initial load of 60 messages triggers scrollToBottom("instant") -> calls syncScrollOffset().
      state = renderHook({
        sessionKey: "m1:agy:sync-test",
        locale: "en",
        messageState: { key: "m1:agy:sync-test", list: msgs },
        messages: msgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
        isVisible: true,
      });
      expect(container.scrollTop).toBe(9000);
      expect(syncScrollOffset).toHaveBeenCalledTimes(1);

      // User scrolls up to read mid-history (scrollTop = 3200).
      container.scrollTop = 3200;
      state.handleUserScrollInterrupt({ deltaX: 0, deltaY: -120 } as React.WheelEvent<HTMLDivElement>);
      state.handleScroll();
      expect(state.isStickyFollowingBottom()).toBe(false);

      // Hide keep-alive tab (display: none zeros scrollTop/clientHeight in browsers).
      syncScrollOffset.mockClear();
      (container as unknown as { clientHeight: number }).clientHeight = 0;
      container.scrollTop = 0;
      state = renderHook({
        sessionKey: "m1:agy:sync-test",
        locale: "en",
        messageState: { key: "m1:agy:sync-test", list: msgs },
        messages: msgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
        isVisible: false,
      });

      // Return visible -> restores saved mid-history scrollTop (3200, NOT yanked to 9000) and calls syncScrollOffset().
      (container as unknown as { clientHeight: number }).clientHeight = 600;
      state = renderHook({
        sessionKey: "m1:agy:sync-test",
        locale: "en",
        messageState: { key: "m1:agy:sync-test", list: msgs },
        messages: msgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
        isVisible: true,
      });
      while (rafQueue.length > 0) rafQueue.shift()?.();
      expect(container.scrollTop).toBe(3200);
      expect(syncScrollOffset).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("scrollToBottom('smooth', true) under virtualization uses cancelScroll + scrollToEnd('auto') + rAF settle instead of raw smooth scroll", () => {
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(0));
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      const msgs = makeMessages(40);
      const container = makeScrollContainer({ scrollHeight: 9000, scrollTop: 400, clientHeight: 600 });
      const cancelScroll = vi.fn();
      const scrollToEnd = vi.fn();
      const syncScrollOffset = vi.fn();

      const state = renderHook({
        sessionKey: "m1:agy:latest-virt",
        locale: "en",
        messageState: { key: "m1:agy:latest-virt", list: msgs },
        messages: msgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
        isVisible: true,
      });
      state.scrollContainerRef.current = container;
      state.virtualizerBridgeRef.current = {
        getVisibleIndexRange: () => ({ startIndex: 2, endIndex: 10 }),
        scrollToIndex: vi.fn(),
        scrollToEnd,
        cancelScroll,
        measure: vi.fn(),
        syncScrollOffset,
      };

      state.handleUserScrollInterrupt({ deltaX: 0, deltaY: -120 } as React.WheelEvent<HTMLDivElement>);
      cancelScroll.mockClear();
      scrollToEnd.mockClear();
      syncScrollOffset.mockClear();
      container.scrollTo.mockClear();

      state.scrollToBottom("smooth", true);
      expect(container.scrollTo).not.toHaveBeenCalled();
      expect(cancelScroll).toHaveBeenCalled();
      expect(scrollToEnd).toHaveBeenCalledWith({ behavior: "auto" });
      expect(container.scrollTop).toBe(9000);
      expect(syncScrollOffset).toHaveBeenCalledWith({ cancelInFlightScroll: true });

      // Tail expansion settled on rAF pass.
      (container as unknown as { scrollHeight: number }).scrollHeight = 11200;
      rafQueue.shift()?.();
      expect(container.scrollTop).toBe(11200);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
