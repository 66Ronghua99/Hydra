import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  TAB_DRAG_MIME,
  type TabDropIndicatorState,
} from "../components/WorkbenchPaneTabBar.js";
import type { PaneId, WorkbenchState } from "./types.js";
import {
  clampSplitRatio,
  closeWorkbenchTab,
  DEFAULT_SPLIT_RATIO,
  reorderOrMoveWorkbenchTab,
  splitActivePaneTab,
} from "./workbenchState.js";

export interface DraggedWorkbenchTab {
  paneId: PaneId;
  tabId: string;
}

export interface TabDragGhostState {
  label: string;
  x: number;
  y: number;
}

const TAB_DRAG_THRESHOLD_PX = 6;

function isPointInsideRect(
  x: number,
  y: number,
  rect: { left: number; right: number; top: number; bottom: number },
  padY = 0
): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top - padY && y <= rect.bottom + padY;
}

/**
 * Pure DOM hit-tester for pointer-based workbench tab dragging. Works identically across
 * Chromium, Safari/WebKit, macOS WKWebView, Windows WebView2, and Linux WebKitGTK without
 * relying on OS HTML5 drag sessions.
 */
export function resolvePointerTabDropTarget(
  clientX: number,
  clientY: number,
  container: HTMLElement | null
): TabDropIndicatorState | null {
  if (!container || typeof container.querySelectorAll !== "function") {
    return null;
  }

  const paneSections = Array.from(container.querySelectorAll<HTMLElement>("section[data-pane]"));
  const isSplit = paneSections.length > 1;
  const primarySection = paneSections.find((el) => el.getAttribute("data-pane") === "primary");
  const primaryTabCount = primarySection
    ? primarySection.querySelectorAll('[role="tab"]').length
    : 0;

  // 1. Check split-right button first (highest precision drop target on tab bar).
  if (!isSplit && primaryTabCount > 1) {
    const splitBtn = container.querySelector<HTMLElement>('[data-split-right-drop="primary"]');
    if (splitBtn && isPointInsideRect(clientX, clientY, splitBtn.getBoundingClientRect(), 4)) {
      return { paneId: "secondary", index: 0, edge: "split-right" };
    }
  }

  // 2. Check individual tabs and tablists for intra-pane reorder or cross-pane move.
  const tablists = Array.from(
    container.querySelectorAll<HTMLElement>('[role="tablist"][data-pane-tablist]')
  );
  for (const listEl of tablists) {
    const paneAttr = listEl.getAttribute("data-pane-tablist");
    if (paneAttr !== "primary" && paneAttr !== "secondary") continue;
    const listRect = listEl.getBoundingClientRect();
    if (!isPointInsideRect(clientX, clientY, listRect, 8)) continue;

    const tabs = Array.from(listEl.querySelectorAll<HTMLElement>('[role="tab"]'));
    for (let i = 0; i < tabs.length; i += 1) {
      const tabRect = tabs[i]!.getBoundingClientRect();
      if (clientX >= tabRect.left && clientX <= tabRect.right) {
        const insertIdx = clientX < tabRect.left + tabRect.width / 2 ? i : i + 1;
        return { paneId: paneAttr, index: insertIdx };
      }
    }
    return { paneId: paneAttr, index: tabs.length };
  }

  // 3. Check primary pane body right 35% drop zone for drag-to-split.
  if (!isSplit && primaryTabCount > 1) {
    const primaryBody = container.querySelector<HTMLElement>('[data-pane-body="primary"]');
    if (primaryBody) {
      const rect = primaryBody.getBoundingClientRect();
      if (
        clientX >= rect.left + rect.width * 0.65 &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return { paneId: "secondary", index: 0, edge: "split-right" };
      }
    }
  }

  return null;
}

export function useDesktopWorkbenchInteractions(
  setWb: React.Dispatch<React.SetStateAction<WorkbenchState>>
) {
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [dragTab, setDragTab] = useState<DraggedWorkbenchTab | null>(null);
  const dragTabRef = useRef<DraggedWorkbenchTab | null>(null);
  const [dropIndicator, setDropIndicator] = useState<TabDropIndicatorState | null>(null);
  const dropIndicatorRef = useRef<TabDropIndicatorState | null>(null);
  const [dragGhost, setDragGhost] = useState<TabDragGhostState | null>(null);
  const suppressTabClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDragCleanupRef = useRef<(() => void) | null>(null);
  const centerAreaRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);
  const pendingSplitRatioRef = useRef<number | null>(null);
  const primaryPaneElRef = useRef<HTMLElement | null>(null);
  const secondaryPaneElRef = useRef<HTMLElement | null>(null);

  const updateDropIndicator = useCallback((next: TabDropIndicatorState | null) => {
    dropIndicatorRef.current = next;
    setDropIndicator((prev) => {
      if (prev === next) return prev;
      if (
        prev &&
        next &&
        prev.paneId === next.paneId &&
        prev.index === next.index &&
        prev.edge === next.edge
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const isTabDragEvent = useCallback((ev: React.DragEvent): boolean => {
    if (!dragTabRef.current) return false;
    const rawTypes = ev.dataTransfer?.types;
    if (!rawTypes) return true;
    const types = Array.from(rawTypes);
    if (types.includes(TAB_DRAG_MIME)) return true;
    // Never treat OS file drops as workbench tab drags even if a stale drag state exists.
    if (types.includes("Files")) return false;
    // WebKit / macOS WKWebView may hide custom MIME types during dragover, exposing
    // either an empty list or only the text/plain fallback set in onDragStart.
    return types.length === 0 || types.includes("text/plain");
  }, []);

  const startTabDrag = useCallback((paneId: PaneId, tabId: string) => {
    const next: DraggedWorkbenchTab = { paneId, tabId };
    dragTabRef.current = next;
    setDragTab(next);
  }, []);

  const endTabDrag = useCallback(() => {
    dragTabRef.current = null;
    setDragTab(null);
    setDragGhost(null);
    updateDropIndicator(null);
  }, [updateDropIndicator]);

  const shouldSuppressTabClick = useCallback(() => suppressTabClickRef.current, []);

  const handleTabPointerDown = useCallback(
    (ev: React.PointerEvent<HTMLElement>, paneId: PaneId, tabId: string, label: string) => {
      if (ev.button !== 0) return;
      const targetEl = ev.target as Element | null;
      if (targetEl && typeof targetEl.closest === "function" && targetEl.closest("button")) {
        return;
      }
      pointerDragCleanupRef.current?.();

      const pointerId = ev.pointerId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      let active = false;

      const teardown = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", onCancel);
        window.removeEventListener("keydown", onKeyDown);
        if (pointerDragCleanupRef.current === teardown) {
          pointerDragCleanupRef.current = null;
        }
      };

      const scheduleClickUnsuppress = () => {
        if (suppressClickTimerRef.current !== null) {
          clearTimeout(suppressClickTimerRef.current);
        }
        suppressClickTimerRef.current = setTimeout(() => {
          suppressClickTimerRef.current = null;
          suppressTabClickRef.current = false;
        }, 0);
      };

      const onPointerMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== pointerId) return;
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (!active) {
          if (Math.hypot(dx, dy) < TAB_DRAG_THRESHOLD_PX) return;
          active = true;
          suppressTabClickRef.current = true;
          startTabDrag(paneId, tabId);
        }
        moveEv.preventDefault();
        setDragGhost({ label, x: moveEv.clientX, y: moveEv.clientY });
        const hit = resolvePointerTabDropTarget(
          moveEv.clientX,
          moveEv.clientY,
          centerAreaRef.current
        );
        updateDropIndicator(hit);
      };

      const onPointerUp = (upEv: PointerEvent) => {
        if (upEv.pointerId !== pointerId) return;
        teardown();
        if (!active) return;
        const finalTarget =
          resolvePointerTabDropTarget(upEv.clientX, upEv.clientY, centerAreaRef.current) ??
          dropIndicatorRef.current;
        if (finalTarget) {
          setWb((prev) =>
            reorderOrMoveWorkbenchTab(prev, {
              fromPaneId: paneId,
              tabId,
              toPaneId: finalTarget.paneId,
              toIndex: finalTarget.edge ? undefined : finalTarget.index,
            })
          );
        }
        endTabDrag();
        scheduleClickUnsuppress();
      };

      const onCancel = () => {
        teardown();
        if (active) {
          endTabDrag();
          scheduleClickUnsuppress();
        }
      };

      const onKeyDown = (keyEv: KeyboardEvent) => {
        if (keyEv.key === "Escape" && active) {
          keyEv.preventDefault();
          onCancel();
        }
      };

      pointerDragCleanupRef.current = teardown;
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", onCancel);
      window.addEventListener("keydown", onKeyDown);
    },
    [endTabDrag, setWb, startTabDrag, updateDropIndicator]
  );

  useEffect(() => {
    return () => {
      pointerDragCleanupRef.current?.();
      if (suppressClickTimerRef.current !== null) {
        clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
    };
  }, []);

  // Guard against stuck drag state if a dragged tab unmounts before dragend fires
  useEffect(() => {
    if (!dragTab) return;
    const clearDrag = () => {
      dragTabRef.current = null;
      dropIndicatorRef.current = null;
      setDragTab(null);
      setDragGhost(null);
      setDropIndicator(null);
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, [dragTab]);

  // Global desktop workbench keyboard shortcuts:
  // Cmd/Ctrl+B: toggle left Project/Session rail
  // Cmd/Ctrl+Shift+E: toggle right File Tree rail
  // Cmd/Ctrl+\: split active tab right
  // Alt+W: close active tab
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Do not fire workbench shortcuts while a modal dialog is open.
      if (document.querySelector('[role="dialog"]')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setWb((prev) => ({ ...prev, leftSidebarOpen: !prev.leftSidebarOpen }));
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        setWb((prev) => ({ ...prev, rightSidebarOpen: !prev.rightSidebarOpen }));
        return;
      }
      if (mod && e.key === "\\") {
        e.preventDefault();
        setWb((prev) => splitActivePaneTab(prev, prev.activePaneId));
        return;
      }
      if (e.altKey && !mod && e.key.toLowerCase() === "w") {
        e.preventDefault();
        setWb((prev) => {
          const activePane =
            prev.panes.find((p) => p.id === prev.activePaneId) ?? prev.panes[0];
          if (!activePane?.activeTabId) return prev;
          return closeWorkbenchTab(prev, activePane.id, activePane.activeTabId);
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setWb]);

  const resolveSplitPaneElements = useCallback(() => {
    const container = centerAreaRef.current;
    if (!container || typeof container.querySelector !== "function") {
      primaryPaneElRef.current = null;
      secondaryPaneElRef.current = null;
      return;
    }
    primaryPaneElRef.current = container.querySelector<HTMLElement>(
      ':scope > section[data-pane="primary"]'
    );
    secondaryPaneElRef.current = container.querySelector<HTMLElement>(
      ':scope > section[data-pane="secondary"]'
    );
  }, []);

  const applySplitRatioToDom = useCallback((ratio: number) => {
    const primary = primaryPaneElRef.current;
    const secondary = secondaryPaneElRef.current;
    if (primary && secondary) {
      // Mutate non-inherited `width` directly on the two pane `<section>` nodes rather than
      // an inherited CSS custom property on `centerAreaRef` (which triggers O(DOM_nodes)
      // descendant style invalidation across 20k-45k nodes in Chromium).
      primary.style.width = `${ratio * 100}%`;
      secondary.style.width = `${(1 - ratio) * 100}%`;
    } else {
      centerAreaRef.current?.style?.setProperty("--wb-split-ratio", String(ratio));
    }
  }, []);

  const commitPendingSplitRatio = useCallback(() => {
    const finalRatio = pendingSplitRatioRef.current;
    pendingSplitRatioRef.current = null;
    primaryPaneElRef.current = null;
    secondaryPaneElRef.current = null;
    if (finalRatio !== null) {
      setWb((prev) =>
        prev.splitRatio === finalRatio ? prev : { ...prev, splitRatio: finalRatio }
      );
    }
  }, [setWb]);

  // Draggable resize sash handlers (primary button only, cleanly cancelled on OS interruption).
  // During pointermove, updates the two pane `<section>` widths directly in DOM for zero React
  // re-renders and zero inherited CSS-variable style invalidation, committing once on pointerup.
  const handleSashPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      draggingSplitRef.current = true;
      pendingSplitRatioRef.current = null;
      resolveSplitPaneElements();
      setDraggingSplit(true);
    },
    [resolveSplitPaneElements]
  );

  const handleSashPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingSplitRef.current || !centerAreaRef.current) return;
      const rect = centerAreaRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const clamped = clampSplitRatio((e.clientX - rect.left) / rect.width);
      pendingSplitRatioRef.current = clamped;
      applySplitRatioToDom(clamped);
    },
    [applySplitRatioToDom]
  );

  const endSashDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingSplitRef.current) return;
      draggingSplitRef.current = false;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore if already released
      }
      commitPendingSplitRatio();
      setDraggingSplit(false);
    },
    [commitPendingSplitRatio]
  );

  const handleSashLostPointerCapture = useCallback(() => {
    if (!draggingSplitRef.current) return;
    draggingSplitRef.current = false;
    commitPendingSplitRatio();
    setDraggingSplit(false);
  }, [commitPendingSplitRatio]);

  const handleSashDoubleClick = useCallback(() => {
    pendingSplitRatioRef.current = null;
    resolveSplitPaneElements();
    applySplitRatioToDom(DEFAULT_SPLIT_RATIO);
    primaryPaneElRef.current = null;
    secondaryPaneElRef.current = null;
    setWb((prev) =>
      prev.splitRatio === DEFAULT_SPLIT_RATIO ? prev : { ...prev, splitRatio: DEFAULT_SPLIT_RATIO }
    );
  }, [applySplitRatioToDom, resolveSplitPaneElements, setWb]);

  return {
    centerAreaRef,
    draggingSplit,
    dragTab,
    dragGhost,
    dropIndicator,
    startTabDrag,
    endTabDrag,
    updateDropIndicator,
    isTabDragEvent,
    handleTabPointerDown,
    shouldSuppressTabClick,
    handleSashPointerDown,
    handleSashPointerMove,
    endSashDrag,
    handleSashLostPointerCapture,
    handleSashDoubleClick,
  };
}
