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
});
