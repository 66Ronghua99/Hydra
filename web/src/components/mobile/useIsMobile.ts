import { useEffect, useState } from "react";

export const MOBILE_BREAKPOINT_QUERY = "(min-width: 1024px)";
export const COMPACT_MOBILE_BREAKPOINT_QUERY = "(min-width: 768px)";

function useMediaBelowQuery(minWidthQuery: string): boolean {
  const [below, setBelow] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return !window.matchMedia(minWidthQuery).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(minWidthQuery);
    const update = () => setBelow(!mq.matches);
    update();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    mq.addListener(update);
    return () => mq.removeListener(update);
  }, [minWidthQuery]);

  return below;
}

/**
 * Mirrors App.tsx's exact 1024px desktop/mobile split (`min-width: 1024px`).
 * Returns `false` during SSR so desktop renders stay 100% zero-regression.
 */
export function useIsMobile(): boolean {
  return useMediaBelowQuery(MOBILE_BREAKPOINT_QUERY);
}

/**
 * Mirrors Tailwind's `md` breakpoint (`min-width: 768px`) for compact mobile
 * composer & control strip compaction. Returns `false` during SSR.
 */
export function useIsCompactMobile(): boolean {
  return useMediaBelowQuery(COMPACT_MOBILE_BREAKPOINT_QUERY);
}
