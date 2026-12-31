import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
} from "@tanstack/react-virtual";
import {
  hasVirtualItemsIntersectingViewport,
  isVirtualizerViewportBlank,
  measureContainerScrollMargin,
  measureVisibleElement,
  restoreZeroedScrollTop,
  syncVirtualizerViewport,
} from "./useVirtualizerScrollSync.js";

function makeFakeScrollElement(initial: {
  clientWidth: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
}) {
  const listeners = new Map<string, Set<EventListener>>();
  const el = {
    clientWidth: initial.clientWidth,
    clientHeight: initial.clientHeight,
    scrollHeight: initial.scrollHeight,
    scrollWidth: initial.clientWidth,
    scrollTop: initial.scrollTop,
    scrollLeft: 0,
    ownerDocument: { defaultView: globalThis },
    addEventListener: (type: string, cb: EventListener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    },
    scrollTo: (opts?: ScrollToOptions) => {
      if (opts && typeof opts.top === "number") {
        el.scrollTop = opts.top;
      }
    },
  };
  return el as unknown as HTMLDivElement & { clientHeight: number; scrollHeight: number };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("syncVirtualizerViewport (real @tanstack/virtual-core)", () => {
  it("immediately syncs scrollOffset after programmatic el.scrollTop = el.scrollHeight with zero scroll events (prevents cold-load blank paint)", () => {
    const count = 64;
    const itemHeight = 120;
    const gap = 20;
    const estimatedTotal = count * itemHeight + (count - 1) * gap;
    const el = makeFakeScrollElement({
      clientWidth: 800,
      clientHeight: 600,
      scrollHeight: estimatedTotal,
      scrollTop: 0,
    });

    const onChange = vi.fn();
    const virtualizer = new Virtualizer<HTMLDivElement, Element>({
      count,
      getScrollElement: () => el,
      estimateSize: () => itemHeight,
      getItemKey: (i) => i,
      overscan: 4,
      gap,
      initialRect: { width: 800, height: 600 },
      initialOffset: () => el.scrollTop,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange,
    });
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();

    try {
      // Initially at scrollTop = 0: only top items are rendered; last item (63) is NOT mounted.
      const beforeItems = virtualizer.getVirtualItems();
      expect(beforeItems.some((item) => item.index === count - 1)).toBe(false);

      // Programmatic bottom jump WITHOUT dispatching any browser `scroll` event.
      el.scrollTop = el.scrollHeight;

      // Without syncVirtualizerViewport, TanStack Virtual still thinks scrollOffset === 0 -> blank screen at bottom.
      expect(virtualizer.getVirtualItems().some((item) => item.index === count - 1)).toBe(false);

      onChange.mockClear();
      const changed = syncVirtualizerViewport(virtualizer, el, count);
      expect(changed).toBe(true);
      expect(onChange).toHaveBeenCalledTimes(1);

      // Last item (index 63) is now immediately rendered in the virtual range.
      const afterItems = virtualizer.getVirtualItems();
      expect(afterItems.some((item) => item.index === count - 1)).toBe(true);

      // Idempotent second call triggers zero re-renders (no render loop / flicker).
      onChange.mockClear();
      expect(syncVirtualizerViewport(virtualizer, el, count)).toBe(false);
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      unmount?.();
    }
  });

  it("recovers from keep-alive display:none (clientHeight 0 -> 600) while preserving mid-history scrollTop without yanking to bottom", () => {
    const count = 64;
    const itemHeight = 120;
    const gap = 20;
    const estimatedTotal = count * itemHeight + (count - 1) * gap;
    const el = makeFakeScrollElement({
      clientWidth: 800,
      clientHeight: 600,
      scrollHeight: estimatedTotal,
      scrollTop: 3500, // reading around message #25
    });

    const onChange = vi.fn();
    const virtualizer = new Virtualizer<HTMLDivElement, Element>({
      count,
      getScrollElement: () => el,
      estimateSize: () => itemHeight,
      getItemKey: (i) => i,
      overscan: 4,
      gap,
      initialRect: { width: 800, height: 600 },
      initialOffset: () => el.scrollTop,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange,
    });
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();

    try {
      // Simulate hidden keep-alive tab: clientHeight drops to 0, TanStack sets scrollRect = {0,0}
      // and _retryClampedAdjustment resets scrollOffset = 0.
      el.clientHeight = 0;
      virtualizer.scrollRect = { width: 0, height: 0 };
      virtualizer.scrollOffset = 0;
      expect(virtualizer.getVirtualItems()).toHaveLength(0);

      // While hidden (clientHeight === 0), sync is a strict no-op.
      onChange.mockClear();
      expect(syncVirtualizerViewport(virtualizer, el, count)).toBe(false);
      expect(onChange).not.toHaveBeenCalled();

      // Tab returns visible (clientHeight = 600), user's scrollTop is still 3500.
      el.clientHeight = 600;
      const changed = syncVirtualizerViewport(virtualizer, el, count);
      expect(changed).toBe(true);
      expect(el.scrollTop).toBe(3500); // Never yanked to bottom!

      const restoredItems = virtualizer.getVirtualItems();
      expect(restoredItems.length).toBeGreaterThan(0);
      // Viewport [3500..4100] at 140px/item covers index ~25..29 (neither top #0 nor bottom #63).
      expect(restoredItems.some((item) => item.index === 25)).toBe(true);
      expect(restoredItems.some((item) => item.index === 0)).toBe(false);
      expect(restoredItems.some((item) => item.index === count - 1)).toBe(false);
    } finally {
      unmount?.();
    }
  });
});

describe("restoreZeroedScrollTop", () => {
  it("restores saved scrollTop only when browser zeroed scrollTop after display:none and clamps to max", () => {
    const el = { scrollTop: 0, scrollHeight: 5000, clientHeight: 600 };
    restoreZeroedScrollTop(el, 2400);
    expect(el.scrollTop).toBe(2400);

    // Non-zero scrollTop is never overwritten.
    restoreZeroedScrollTop(el, 1200);
    expect(el.scrollTop).toBe(2400);

    // Clamps to scrollHeight - clientHeight when saved top exceeds current max.
    el.scrollTop = 0;
    restoreZeroedScrollTop(el, 9999);
    expect(el.scrollTop).toBe(4400);

    // Hidden container (clientHeight === 0) is never mutated.
    el.scrollTop = 0;
    el.clientHeight = 0;
    restoreZeroedScrollTop(el, 2400);
    expect(el.scrollTop).toBe(0);
  });
});

describe("measureVisibleElement", () => {
  it("preserves cached item height instead of overwriting with 0 during keep-alive display:none", () => {
    const el = makeFakeScrollElement({
      clientWidth: 800,
      clientHeight: 600,
      scrollHeight: 2000,
      scrollTop: 0,
    });
    const virtualizer = new Virtualizer<HTMLDivElement, Element>({
      count: 5,
      getScrollElement: () => el,
      estimateSize: () => 100,
      getItemKey: (i) => i,
      measureElement: measureVisibleElement,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
    });
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();
    try {
      virtualizer.itemSizeCache.set(2, 240);
      const fakeRow = {
        getAttribute: (name: string) => (name === "data-index" ? "2" : null),
        offsetHeight: 0,
      } as unknown as Element;
      const zeroEntry = {
        borderBoxSize: [{ blockSize: 0, inlineSize: 0 }],
      } as unknown as ResizeObserverEntry;

      // Container hidden (display: none -> clientHeight = 0): cached 240px is preserved.
      el.clientHeight = 0;
      expect(measureVisibleElement(fakeRow, zeroEntry, virtualizer)).toBe(240);

      // Even if scrollEl momentarily reports non-zero height while a hidden row reports 0px, cached 240px is preserved.
      el.clientHeight = 600;
      expect(measureVisibleElement(fakeRow, zeroEntry, virtualizer)).toBe(240);

      // Real non-zero visible measurement updates normally.
      const visibleEntry = {
        borderBoxSize: [{ blockSize: 275, inlineSize: 760 }],
      } as unknown as ResizeObserverEntry;
      expect(measureVisibleElement(fakeRow, visibleEntry, virtualizer)).toBe(275);
    } finally {
      unmount?.();
    }
  });
});

describe("blank-viewport self-healing, cancelScroll & scrollMargin helpers", () => {
  it("detects blank viewport when rendered virtualItems do not intersect live scrollTop and cancels in-flight scroll on recovery", () => {
    const count = 80;
    const itemHeight = 120;
    const gap = 12;
    const estimatedTotal = count * itemHeight + (count - 1) * gap;
    const el = makeFakeScrollElement({
      clientWidth: 800,
      clientHeight: 600,
      scrollHeight: estimatedTotal,
      scrollTop: 0,
    });

    const onChange = vi.fn();
    const virtualizer = new Virtualizer<HTMLDivElement, Element>({
      count,
      getScrollElement: () => el,
      estimateSize: () => itemHeight,
      getItemKey: (i) => i,
      overscan: 4,
      gap,
      scrollMargin: 48,
      initialRect: { width: 800, height: 600 },
      initialOffset: () => el.scrollTop,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange,
    });
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();

    try {
      expect(isVirtualizerViewportBlank(virtualizer, el, count)).toBe(false);
      expect(
        hasVirtualItemsIntersectingViewport(virtualizer.getVirtualItems(), el.scrollTop, 600)
      ).toBe(true);

      // Jump scrollTop far into the middle while virtualizer still holds top items [0..9]
      // and has an active in-flight scrollState (simulating mid-jump desync).
      const cancelSpy = vi.spyOn(virtualizer, "cancelScroll");
      el.scrollTop = 6400;
      expect(isVirtualizerViewportBlank(virtualizer, el, count)).toBe(true);

      onChange.mockClear();
      const healed = syncVirtualizerViewport(virtualizer, el, count);
      expect(healed).toBe(true);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(isVirtualizerViewportBlank(virtualizer, el, count)).toBe(false);
      expect(
        hasVirtualItemsIntersectingViewport(virtualizer.getVirtualItems(), el.scrollTop, 600)
      ).toBe(true);
    } finally {
      unmount?.();
    }
  });

  it("computes scrollMargin relative to scroll container across arbitrary scrollTop", () => {
    const scrollEl = {
      clientHeight: 600,
      clientTop: 0,
      scrollTop: 2500,
      getBoundingClientRect: () => ({ top: 100 }),
    } as unknown as HTMLDivElement;
    // List starts 60px below scroll container top (16px padding + 32px Load Older bar + 12px gap).
    // At scrollTop=2500, listRect.top = 100 + 60 - 2500 = -2340.
    const listEl = {
      getBoundingClientRect: () => ({ top: -2340 }),
    } as unknown as HTMLElement;

    expect(measureContainerScrollMargin(listEl, scrollEl)).toBe(60);
    expect(measureContainerScrollMargin(null, scrollEl)).toBe(0);
    expect(
      measureContainerScrollMargin(listEl, { ...scrollEl, clientHeight: 0 } as HTMLDivElement)
    ).toBe(0);
  });

  it("clears stale itemSizeCache when scroll container width changes during desktop resize/maximize", () => {
    const count = 40;
    const el = makeFakeScrollElement({
      clientWidth: 960,
      clientHeight: 700,
      scrollHeight: 6000,
      scrollTop: 1200,
    });
    const onChange = vi.fn();
    const virtualizer = new Virtualizer<HTMLDivElement, Element>({
      count,
      getScrollElement: () => el,
      estimateSize: () => 120,
      getItemKey: (i) => i,
      overscan: 4,
      gap: 12,
      initialRect: { width: 960, height: 700 },
      initialOffset: () => el.scrollTop,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange,
    });
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();

    try {
      // Seed cached heights recorded at narrow 960px width.
      virtualizer.itemSizeCache.set(10, 480);
      virtualizer.itemSizeCache.set(11, 520);
      expect(virtualizer.itemSizeCache.size).toBe(2);

      // Maximize container width to 1440px -> syncVirtualizerViewport detects widthChanged
      // and calls measure({ keepMeasured: false }) to flush stale cached heights.
      (el as unknown as { clientWidth: number }).clientWidth = 1440;
      const changed = syncVirtualizerViewport(virtualizer, el, count);
      expect(changed).toBe(true);
      expect(virtualizer.scrollRect?.width).toBe(1440);
      expect(virtualizer.itemSizeCache.size).toBe(0);
    } finally {
      unmount?.();
    }
  });
});
