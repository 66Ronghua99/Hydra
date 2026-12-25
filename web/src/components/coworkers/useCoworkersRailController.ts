import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LEFT_RAIL_COLLAPSED_STORAGE_KEY,
  RIGHT_RAIL_COLLAPSED_STORAGE_KEY,
  loadCoworkersRailPrefs,
  resolveCoworkersContainerTier,
  resolveCoworkersRailLayout,
  saveCoworkersRailPref,
  type CoworkersRailLayout,
  type CoworkersRailPrefs,
} from "./coworkersRailLayout.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export interface UseCoworkersRailControllerOptions {
  hasMachines: boolean;
  initialContainerWidth?: number | null;
  initialLeftRailCollapsed?: boolean;
  initialRightRailCollapsed?: boolean;
}

export interface UseCoworkersRailControllerResult {
  rootContainerRef: React.RefObject<HTMLDivElement | null>;
  containerWidth: number | null;
  hasMeasuredContainer: boolean;
  railLayout: CoworkersRailLayout;
  mobileLeftOpen: boolean;
  mobileRightOpen: boolean;
  openLeftDrawer: () => void;
  closeLeftDrawer: () => void;
  openRightDrawer: () => void;
  closeRightDrawer: () => void;
  handleCollapseLeftRail: () => void;
  handleExpandLeftRail: () => void;
  handleToggleRightRail: () => void;
  expandRightRail: () => void;
}

export function useCoworkersRailController({
  hasMachines,
  initialContainerWidth = null,
  initialLeftRailCollapsed,
  initialRightRailCollapsed,
}: UseCoworkersRailControllerOptions): UseCoworkersRailControllerResult {
  const rootContainerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(initialContainerWidth);
  const [railPrefs, setRailPrefs] = useState<CoworkersRailPrefs>(() => {
    const stored = loadCoworkersRailPrefs();
    return {
      leftCollapsed: initialLeftRailCollapsed ?? stored.leftCollapsed,
      rightCollapsed: initialRightRailCollapsed ?? stored.rightCollapsed,
    };
  });
  const [mobileLeftOpen, setMobileLeftOpen] = useState(false);
  const [mobileRightOpen, setMobileRightOpen] = useState(false);
  const isTabVisible = useTabVisibility();

  useEffect(() => {
    if (typeof initialContainerWidth === "number") {
      setContainerWidth(initialContainerWidth);
      return;
    }
    if (!hasMachines) return;
    const el = rootContainerRef.current;
    if (!el) return;

    const measure = (nextWidth: number) => {
      if (!Number.isFinite(nextWidth) || nextWidth <= 0) return;
      const rounded = Math.round(nextWidth);
      setContainerWidth((prev) => {
        if (prev === rounded) return prev;
        // Skip intra-tier 1px ResizeObserver updates (e.g. during sash drag) when layout tier is unchanged.
        if (
          prev !== null &&
          resolveCoworkersContainerTier(prev) === resolveCoworkersContainerTier(rounded)
        ) {
          return prev;
        }
        return rounded;
      });
    };

    measure(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect?.width ?? el.getBoundingClientRect().width;
        measure(w);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [initialContainerWidth, hasMachines]);

  const railLayout = useMemo(
    () => resolveCoworkersRailLayout(containerWidth, railPrefs),
    [containerWidth, railPrefs]
  );
  const hasMeasuredContainer = containerWidth !== null;

  useEffect(() => {
    if (railLayout.tier === "wide") {
      setMobileLeftOpen(false);
      setMobileRightOpen(false);
    }
  }, [railLayout.tier]);

  useEffect(() => {
    if (!isTabVisible) {
      setMobileLeftOpen(false);
      setMobileRightOpen(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (!isTabVisible || (!mobileLeftOpen && !mobileRightOpen)) return;
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobileLeftOpen(false);
        setMobileRightOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isTabVisible, mobileLeftOpen, mobileRightOpen]);

  const openLeftDrawer = useCallback(() => {
    setMobileRightOpen(false);
    setMobileLeftOpen(true);
  }, []);

  const closeLeftDrawer = useCallback(() => {
    setMobileLeftOpen(false);
  }, []);

  const openRightDrawer = useCallback(() => {
    setMobileLeftOpen(false);
    setMobileRightOpen(true);
  }, []);

  const closeRightDrawer = useCallback(() => {
    setMobileRightOpen(false);
  }, []);

  const handleCollapseLeftRail = useCallback(() => {
    if (railLayout.tier !== "wide") return;
    setRailPrefs((prev) => {
      if (prev.leftCollapsed) return prev;
      saveCoworkersRailPref(LEFT_RAIL_COLLAPSED_STORAGE_KEY, true);
      return { ...prev, leftCollapsed: true };
    });
  }, [railLayout.tier]);

  const handleExpandLeftRail = useCallback(() => {
    if (railLayout.leftExpandUsesDrawer) {
      openLeftDrawer();
      return;
    }
    setRailPrefs((prev) => {
      if (!prev.leftCollapsed) return prev;
      saveCoworkersRailPref(LEFT_RAIL_COLLAPSED_STORAGE_KEY, false);
      return { ...prev, leftCollapsed: false };
    });
  }, [railLayout.leftExpandUsesDrawer, openLeftDrawer]);

  const handleToggleRightRail = useCallback(() => {
    if (railLayout.rightToggleUsesDrawer) {
      setMobileLeftOpen(false);
      setMobileRightOpen((open) => !open);
      return;
    }
    setRailPrefs((prev) => {
      const nextCollapsed = !prev.rightCollapsed;
      saveCoworkersRailPref(RIGHT_RAIL_COLLAPSED_STORAGE_KEY, nextCollapsed);
      return { ...prev, rightCollapsed: nextCollapsed };
    });
  }, [railLayout.rightToggleUsesDrawer]);

  const expandRightRail = useCallback(() => {
    if (railLayout.rightToggleUsesDrawer) {
      setMobileLeftOpen(false);
      setMobileRightOpen(true);
      return;
    }
    setRailPrefs((prev) => {
      if (!prev.rightCollapsed) return prev;
      saveCoworkersRailPref(RIGHT_RAIL_COLLAPSED_STORAGE_KEY, false);
      return { ...prev, rightCollapsed: false };
    });
  }, [railLayout.rightToggleUsesDrawer]);

  return {
    rootContainerRef,
    containerWidth,
    hasMeasuredContainer,
    railLayout,
    mobileLeftOpen,
    mobileRightOpen,
    openLeftDrawer,
    closeLeftDrawer,
    openRightDrawer,
    closeRightDrawer,
    handleCollapseLeftRail,
    handleExpandLeftRail,
    handleToggleRightRail,
    expandRightRail,
  };
}
