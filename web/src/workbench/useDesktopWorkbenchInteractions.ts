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
  splitActivePaneTab,
} from "./workbenchState.js";

export interface DraggedWorkbenchTab {
  paneId: PaneId;
  tabId: string;
}

export function useDesktopWorkbenchInteractions(
  setWb: React.Dispatch<React.SetStateAction<WorkbenchState>>
) {
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [dragTab, setDragTab] = useState<DraggedWorkbenchTab | null>(null);
  const [dropIndicator, setDropIndicator] = useState<TabDropIndicatorState | null>(null);
  const centerAreaRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);
  const pendingSplitRatioRef = useRef<number | null>(null);
  const primaryPaneElRef = useRef<HTMLElement | null>(null);
  const secondaryPaneElRef = useRef<HTMLElement | null>(null);

  const updateDropIndicator = useCallback((next: TabDropIndicatorState | null) => {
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

  const isTabDragEvent = useCallback(
    (ev: React.DragEvent): boolean => {
      if (!dragTab) return false;
      const types = ev.dataTransfer?.types;
      if (!types) return false;
      return Array.from(types).includes(TAB_DRAG_MIME);
    },
    [dragTab]
  );

  const startTabDrag = useCallback((paneId: PaneId, tabId: string) => {
    setDragTab({ paneId, tabId });
  }, []);

  const endTabDrag = useCallback(() => {
    setDragTab(null);
    updateDropIndicator(null);
  }, [updateDropIndicator]);

  // Guard against stuck drag state if a dragged tab unmounts before dragend fires
  useEffect(() => {
    if (!dragTab) return;
    const clearDrag = () => {
      setDragTab(null);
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
    dropIndicator,
    startTabDrag,
    endTabDrag,
    updateDropIndicator,
    isTabDragEvent,
    handleSashPointerDown,
    handleSashPointerMove,
    endSashDrag,
    handleSashLostPointerCapture,
    handleSashDoubleClick,
  };
}
