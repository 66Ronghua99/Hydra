import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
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

/**
 * Synchronizes a TanStack Virtualizer's internal `scrollRect` and `scrollOffset`
 * with the live scroll container when programmatic `scrollTop` mutations or
 * keep-alive `display: none` -> visible transitions leave the virtualizer stale
 * (rendering off-screen items or `[]` -> visible blank paint).
 *
 * Strictly read-only on `el.scrollTop`: never alters the DOM scroll position.
 * Returns `true` iff a resync / `measure()` was triggered.
 */
export function syncVirtualizerViewport(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  el: HTMLDivElement | null,
  itemCount: number
): boolean {
  if (!el || itemCount <= 0) return false;
  const clientHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
  if (clientHeight <= 0) return false;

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
  const emptyWhilePopulated = virtualizer.getVirtualItems().length === 0;

  if (!rectChanged && !offsetDrifted && !emptyWhilePopulated) {
    return false;
  }

  if (rectChanged) {
    virtualizer.scrollRect = {
      width: nextWidth,
      height: clientHeight,
    };
  }
  if (offsetDrifted) {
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
  syncScrollOffset: () => void;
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

  const cancelRecalibrateRaf = useCallback(() => {
    if (recalibrateRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(recalibrateRafRef.current);
      recalibrateRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      cancelRecalibrateRaf();
    };
  }, [cancelRecalibrateRaf]);

  const syncScrollOffset = useCallback(() => {
    syncVirtualizerViewport(virtualizer, getScrollElement(), countRef.current);
    if (typeof requestAnimationFrame === "function" && recalibrateRafRef.current === null) {
      recalibrateRafRef.current = requestAnimationFrame(() => {
        recalibrateRafRef.current = null;
        if (unmountedRef.current) return;
        syncVirtualizerViewport(virtualizer, getScrollElement(), countRef.current);
      });
    }
  }, [getScrollElement, virtualizer]);

  // Re-sync when the virtualized list mounts with items or when a keep-alive tab turns visible.
  const hasItems = count > 0;
  useIsomorphicLayoutEffect(() => {
    if (!isTabVisible || !hasItems) return;
    syncScrollOffset();
  }, [isTabVisible, hasItems, syncScrollOffset]);

  // Recover automatically when the scroll container transitions from hidden
  // (clientHeight === 0, e.g. display: none) to visible (clientHeight > 0),
  // or if ResizeObserver fires while populated items rendered empty.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = getScrollElement();
    if (!el) return;
    let prevHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
    const observer = new ResizeObserver(() => {
      const nextHeight = Math.round(Number.isFinite(el.clientHeight) ? el.clientHeight : 0);
      const becameVisible = prevHeight <= 0 && nextHeight > 0;
      prevHeight = nextHeight;
      if (
        becameVisible ||
        (nextHeight > 0 && countRef.current > 0 && virtualizer.getVirtualItems().length === 0)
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
