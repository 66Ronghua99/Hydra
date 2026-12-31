import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  measureElement as defaultMeasureElement,
  type Virtualizer,
} from "@tanstack/react-virtual";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function readEffectiveScrollTop(el: HTMLDivElement, clientHeight: number): number {
  const raw = Math.max(0, Number.isFinite(el.scrollTop) ? el.scrollTop : 0);
  const scrollHeight = Number.isFinite(el.scrollHeight) ? el.scrollHeight : 0;
  if (scrollHeight > clientHeight) {
    return Math.min(raw, scrollHeight - clientHeight);
  }
  return raw;
}

/**
 * Safely cancels any in-flight multi-frame TanStack Virtual scroll state machine
 * (`scrollToIndex` / `scrollToEnd` / `reconcileScroll`) before an external
 * programmatic `scrollTop` alignment or blank-viewport recovery runs.
 */
export function cancelVirtualizerScroll(
  virtualizer: Virtualizer<HTMLDivElement, Element> | null | undefined
): void {
  const v = virtualizer as
    | (Virtualizer<HTMLDivElement, Element> & { cancelScroll?: () => void })
    | null
    | undefined;
  v?.cancelScroll?.();
}

/**
 * Checks whether at least one rendered virtual item intersects the live scroll
 * viewport `[effectiveScrollTop, effectiveScrollTop + clientHeight]`.
 */
export function hasVirtualItemsIntersectingViewport(
  virtualItems: ReadonlyArray<{ start: number; end: number }>,
  effectiveScrollTop: number,
  clientHeight: number
): boolean {
  if (virtualItems.length === 0 || clientHeight <= 0) return false;
  const viewStart = effectiveScrollTop;
  const viewEnd = effectiveScrollTop + clientHeight;
  for (let i = 0; i < virtualItems.length; i++) {
    const item = virtualItems[i]!;
    if (item.end > viewStart && item.start < viewEnd) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` when the live scroll viewport overlaps the virtualized list's
 * vertical span yet zero rendered virtual items intersect the viewport (blank paint).
 */
export function isVirtualizerViewportBlank(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  el: HTMLDivElement | null,
  itemCount: number
): boolean {
  if (!el || itemCount <= 0) return false;
  const clientHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
  if (clientHeight <= 0) return false;
  const virtualItems = virtualizer.getVirtualItems();
  if (virtualItems.length === 0) return true;
  const effectiveScrollTop = readEffectiveScrollTop(el, clientHeight);
  const scrollMargin = virtualizer.options.scrollMargin ?? 0;
  const totalSize = virtualizer.getTotalSize();
  const viewportOverlapsList =
    totalSize > 0 &&
    effectiveScrollTop + clientHeight > scrollMargin &&
    effectiveScrollTop < scrollMargin + totalSize;
  if (!viewportOverlapsList) return false;
  return !hasVirtualItemsIntersectingViewport(virtualItems, effectiveScrollTop, clientHeight);
}

/**
 * Measures the vertical offset (in pixels) between a virtualized list container
 * and its enclosing scroll container, accounting for padding and header bars
 * (such as "Load older messages" or epoch banners) above the list.
 */
export function measureContainerScrollMargin(
  listEl: HTMLElement | null,
  scrollEl: HTMLDivElement | null
): number {
  if (!listEl || !scrollEl) return 0;
  if (!Number.isFinite(scrollEl.clientHeight) || scrollEl.clientHeight <= 0) return 0;
  if (
    typeof listEl.getBoundingClientRect !== "function" ||
    typeof scrollEl.getBoundingClientRect !== "function"
  ) {
    return 0;
  }
  const listRect = listEl.getBoundingClientRect();
  const scrollRect = scrollEl.getBoundingClientRect();
  const clientTop = Number.isFinite(scrollEl.clientTop) ? scrollEl.clientTop : 0;
  const scrollTop = Number.isFinite(scrollEl.scrollTop) ? scrollEl.scrollTop : 0;
  const rawMargin = listRect.top - scrollRect.top - clientTop + scrollTop;
  if (!Number.isFinite(rawMargin)) return 0;
  return Math.max(0, Math.round(rawMargin));
}

/**
 * Keeps `scrollMargin` synchronized with actual DOM geometry above a virtualized
 * list container (e.g. container top padding + dynamic "Load older" banners).
 */
export function useMeasuredScrollMargin(
  listContainerRef: React.RefObject<HTMLDivElement | null>,
  getScrollElement: () => HTMLDivElement | null,
  layoutDep: number | string
): number {
  const [scrollMargin, setScrollMargin] = useState(0);

  const refreshMargin = useCallback(() => {
    const scrollEl = getScrollElement();
    if (!scrollEl || scrollEl.clientHeight <= 0) return;
    const next = measureContainerScrollMargin(listContainerRef.current, scrollEl);
    setScrollMargin((prev) => (prev === next ? prev : next));
  }, [getScrollElement, listContainerRef]);

  useIsomorphicLayoutEffect(() => {
    refreshMargin();
  }, [refreshMargin, layoutDep]);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const scrollEl = getScrollElement();
    const listEl = listContainerRef.current;
    if (!scrollEl && !listEl) return;
    const observer = new ResizeObserver(() => {
      refreshMargin();
    });
    if (scrollEl) observer.observe(scrollEl);
    if (listEl) observer.observe(listEl);
    return () => {
      observer.disconnect();
    };
  }, [getScrollElement, listContainerRef, refreshMargin]);

  return scrollMargin;
}

/**
 * Restores a previously recorded non-zero `scrollTop` onto `el` ONLY when the
 * browser zeroed `el.scrollTop` (e.g. after `display: none` -> visible).
 * Never alters an already non-zero `el.scrollTop` and never yanks to bottom.
 */
export function restoreZeroedScrollTop(
  el: Pick<HTMLDivElement, "scrollTop" | "scrollHeight" | "clientHeight"> | null,
  savedScrollTop: number | null | undefined
): void {
  if (!el || el.clientHeight <= 0 || el.scrollTop !== 0) return;
  if (
    typeof savedScrollTop !== "number" ||
    !Number.isFinite(savedScrollTop) ||
    savedScrollTop <= 0
  ) {
    return;
  }
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  el.scrollTop =
    el.scrollHeight > el.clientHeight ? Math.min(savedScrollTop, maxTop) : savedScrollTop;
}

/**
 * Custom `measureElement` wrapper that ignores zero-height ResizeObserver
 * measurements delivered while an ancestor keep-alive tab is hidden
 * (`display: none`), preserving cached item heights so returning to the tab
 * never collapses `itemSizeCache` to 0 or causes `scrollTop` drift on remount.
 */
export function measureVisibleElement(
  element: Element,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<HTMLDivElement, Element>
): number {
  const scrollEl = instance.scrollElement;
  if (scrollEl && scrollEl.clientHeight <= 0) {
    const idx = instance.indexFromElement(element);
    const key = instance.options.getItemKey(idx);
    const cached = instance.itemSizeCache.get(key);
    return cached !== undefined ? cached : instance.options.estimateSize(idx);
  }
  const measured = defaultMeasureElement(element, entry, instance);
  if (measured <= 0) {
    const idx = instance.indexFromElement(element);
    const key = instance.options.getItemKey(idx);
    const cached = instance.itemSizeCache.get(key);
    return cached !== undefined ? cached : instance.options.estimateSize(idx);
  }
  return measured;
}

export interface SyncVirtualizerViewportOptions {
  /** Cancel any active TanStack `scrollState` reconcile loop before syncing. */
  cancelInFlightScroll?: boolean;
}

export interface BaseVirtualizerBridge {
  getVisibleIndexRange: () => { startIndex: number; endIndex: number } | null;
  scrollToIndex: (
    index: number,
    opts?: { align?: "start" | "center" | "end" | "auto"; behavior?: "auto" | "smooth" }
  ) => void;
  scrollToEnd?: (opts?: { behavior?: "auto" | "smooth" }) => void;
  cancelScroll?: () => void;
  measure: () => void;
  syncScrollOffset?: (options?: SyncVirtualizerViewportOptions) => void;
}

/**
 * Synchronizes a TanStack Virtualizer's internal `scrollRect` and `scrollOffset`
 * with the live scroll container when programmatic `scrollTop` mutations,
 * keep-alive `display: none` -> visible transitions, or stale `scrollState`
 * reconciliation leave the virtualizer stale (rendering off-screen items or
 * `[]` -> visible blank paint).
 *
 * Strictly read-only on `el.scrollTop`: never alters the DOM scroll position.
 * Returns `true` iff a resync / `measure()` was triggered.
 */
export function syncVirtualizerViewport(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  el: HTMLDivElement | null,
  itemCount: number,
  options?: SyncVirtualizerViewportOptions
): boolean {
  if (!el || itemCount <= 0) return false;
  const clientHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
  if (clientHeight <= 0) return false;

  if (options?.cancelInFlightScroll) {
    cancelVirtualizerScroll(virtualizer);
  }

  const rawWidth = Math.round(Number.isFinite(el.clientWidth) ? el.clientWidth : 0);
  const prevRect = virtualizer.scrollRect;
  const nextWidth = rawWidth > 0 ? rawWidth : (prevRect?.width ?? 800);
  const widthChanged =
    prevRect !== null && prevRect.width > 0 && rawWidth > 0 && prevRect.width !== rawWidth;
  const rectChanged =
    prevRect === null ||
    prevRect.height !== clientHeight ||
    (rawWidth > 0 && prevRect.width !== nextWidth);

  const effectiveScrollTop = readEffectiveScrollTop(el, clientHeight);
  const prevOffset = virtualizer.scrollOffset;
  const offsetDrifted =
    prevOffset === null || Math.abs(prevOffset - effectiveScrollTop) > 1;
  const blankViewport = isVirtualizerViewportBlank(virtualizer, el, itemCount);

  if (!rectChanged && !offsetDrifted && !blankViewport) {
    return false;
  }

  if (blankViewport) {
    cancelVirtualizerScroll(virtualizer);
  }

  if (rectChanged) {
    virtualizer.scrollRect = {
      width: nextWidth,
      height: clientHeight,
    };
  }
  if (offsetDrifted || blankViewport) {
    virtualizer.scrollOffset = effectiveScrollTop;
  }
  virtualizer.measure({ keepMeasured: !widthChanged });
  return true;
}

export interface UseVirtualizerScrollSyncParams {
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  getScrollElement: () => HTMLDivElement | null;
  count: number;
}

export interface UseVirtualizerScrollSyncResult {
  syncScrollOffset: (options?: SyncVirtualizerViewportOptions) => void;
}

export function useVirtualizerScrollSync({
  virtualizer,
  getScrollElement,
  count,
}: UseVirtualizerScrollSyncParams): UseVirtualizerScrollSyncResult {
  const isTabVisible = useTabVisibility();
  const countRef = useRef(count);
  countRef.current = count;
  const unmountedRef = useRef(false);
  const recalibrateRafRef = useRef<number | null>(null);
  const scrollGuardRafRef = useRef<number | null>(null);

  const cancelPendingRafs = useCallback(() => {
    if (recalibrateRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(recalibrateRafRef.current);
      recalibrateRafRef.current = null;
    }
    if (scrollGuardRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollGuardRafRef.current);
      scrollGuardRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      cancelPendingRafs();
    };
  }, [cancelPendingRafs]);

  const syncScrollOffset = useCallback(
    (options?: SyncVirtualizerViewportOptions) => {
      syncVirtualizerViewport(virtualizer, getScrollElement(), countRef.current, options);
      if (typeof requestAnimationFrame === "function" && recalibrateRafRef.current === null) {
        recalibrateRafRef.current = requestAnimationFrame(() => {
          recalibrateRafRef.current = null;
          if (unmountedRef.current) return;
          syncVirtualizerViewport(virtualizer, getScrollElement(), countRef.current);
        });
      }
    },
    [getScrollElement, virtualizer]
  );

  // Re-sync when the virtualized list mounts with items or when a keep-alive tab turns visible.
  const hasItems = count > 0;
  useIsomorphicLayoutEffect(() => {
    if (!isTabVisible || !hasItems) return;
    syncScrollOffset();
  }, [isTabVisible, hasItems, syncScrollOffset]);

  // Self-healing blank-viewport guard on `scroll` and `scrollend`:
  // Zero work on healthy scrolls; immediately cancels stale scrollState and forces
  // re-render of live viewport items if rendered virtualItems ever fail to intersect
  // `[el.scrollTop, el.scrollTop + el.clientHeight]`.
  useEffect(() => {
    const el = getScrollElement();
    if (!el || typeof el.addEventListener !== "function") return;

    const healIfBlank = () => {
      if (unmountedRef.current) return;
      const curEl = getScrollElement();
      if (!curEl || countRef.current <= 0) return;
      if (isVirtualizerViewportBlank(virtualizer, curEl, countRef.current)) {
        syncVirtualizerViewport(virtualizer, curEl, countRef.current, {
          cancelInFlightScroll: true,
        });
      }
    };

    const scheduleHealCheck = () => {
      if (typeof requestAnimationFrame !== "function") {
        healIfBlank();
        return;
      }
      if (scrollGuardRafRef.current !== null) return;
      scrollGuardRafRef.current = requestAnimationFrame(() => {
        scrollGuardRafRef.current = null;
        healIfBlank();
      });
    };

    const onScrollEnd = () => {
      healIfBlank();
      scheduleHealCheck();
    };

    el.addEventListener("scroll", scheduleHealCheck, { passive: true });
    el.addEventListener("scrollend", onScrollEnd, { passive: true });
    return () => {
      el.removeEventListener("scroll", scheduleHealCheck);
      el.removeEventListener("scrollend", onScrollEnd);
      if (scrollGuardRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollGuardRafRef.current);
        scrollGuardRafRef.current = null;
      }
    };
  }, [getScrollElement, virtualizer]);

  // Recover automatically when:
  // 1. The scroll container transitions from hidden (`clientHeight === 0`, e.g. `display: none`)
  //    to visible (`clientHeight > 0`),
  // 2. The scroll container width changes (`|nextWidth - prevWidth| > 1`, e.g. desktop window
  //    resize/maximize or sidebar toggle), which invalidates cached card heights as text reflows,
  // 3. ResizeObserver fires while populated items rendered blank.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = getScrollElement();
    if (!el) return;
    let prevHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
    let prevWidth = Math.round(Number.isFinite(el.clientWidth) ? el.clientWidth : 0);
    const observer = new ResizeObserver(() => {
      const nextHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
      const nextWidth = Math.round(Number.isFinite(el.clientWidth) ? el.clientWidth : 0);
      const becameVisible = prevHeight <= 0 && nextHeight > 0;
      const widthChanged =
        prevWidth > 0 && nextWidth > 0 && Math.abs(nextWidth - prevWidth) > 1;
      prevHeight = nextHeight;
      if (nextWidth > 0) {
        prevWidth = nextWidth;
      }
      if (widthChanged && nextHeight > 0 && countRef.current > 0) {
        // Width reflow invalidates cached item heights across the whole list;
        // clear itemSizeCache and re-measure all currently mounted rows via public APIs.
        virtualizer.scrollRect = { width: nextWidth, height: nextHeight };
        virtualizer.measure({ keepMeasured: false });
        virtualizer.elementsCache.forEach((node) => {
          if (node.isConnected) {
            virtualizer.measureElement(node);
          }
        });
        syncScrollOffset();
        return;
      }
      if (
        becameVisible ||
        (nextHeight > 0 && isVirtualizerViewportBlank(virtualizer, el, countRef.current))
      ) {
        syncScrollOffset();
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [getScrollElement, syncScrollOffset, virtualizer]);

  return { syncScrollOffset };
}
