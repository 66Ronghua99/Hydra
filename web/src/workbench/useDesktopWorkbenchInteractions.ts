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

  // Draggable resize sash handlers (primary button only, cleanly cancelled on OS interruption)
  const handleSashPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingSplit(true);
  }, []);

  const handleSashPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingSplit || !centerAreaRef.current) return;
      const rect = centerAreaRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = (e.clientX - rect.left) / rect.width;
      setWb((prev) => ({ ...prev, splitRatio: clampSplitRatio(ratio) }));
    },
    [draggingSplit, setWb]
  );

  const endSashDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingSplit) return;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore if already released
      }
      setDraggingSplit(false);
    },
    [draggingSplit]
  );

  const handleSashLostPointerCapture = useCallback(() => {
    setDraggingSplit(false);
  }, []);

  const handleSashDoubleClick = useCallback(() => {
    setWb((prev) => ({ ...prev, splitRatio: DEFAULT_SPLIT_RATIO }));
  }, [setWb]);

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
