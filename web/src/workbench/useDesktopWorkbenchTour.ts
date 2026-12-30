import { useEffect, useRef } from "react";
import type { PaneId, WorkbenchState } from "./types.js";
import {
  closeWorkbenchTab,
  coworkersTab,
  inboxTab,
  openWorkbenchTab,
  selectWorkbenchTab,
  tasksTab,
  type SectionTabMachineOptions,
} from "./workbenchState.js";

export interface DesktopWorkbenchTourHandle {
  beginTour: () => void;
  ensureSidebarExpanded: () => void;
  showTab: (kind: "inbox" | "coworkers" | "tasks") => void;
  restoreAfterTour: (opts?: { keepCurrentTab?: boolean; keepSnapshot?: boolean }) => void;
}

interface DesktopWorkbenchTourSnapshot {
  leftSidebarOpen: boolean;
  activePaneId: PaneId;
  activeTabId: string | null;
  openedTabIds: Set<string>;
}

export function useDesktopWorkbenchTour(
  tourHandleRef: React.MutableRefObject<DesktopWorkbenchTourHandle | null> | undefined,
  wbRef: React.MutableRefObject<WorkbenchState>,
  setWb: React.Dispatch<React.SetStateAction<WorkbenchState>>,
  activeMachineRef?: React.MutableRefObject<SectionTabMachineOptions | null>
): void {
  const tourSnapshotRef = useRef<DesktopWorkbenchTourSnapshot | null>(null);

  useEffect(() => {
    if (!tourHandleRef) return;
    tourHandleRef.current = {
      beginTour: () => {
        if (tourSnapshotRef.current) return;
        const curr = wbRef.current;
        const activePane =
          curr.panes.find((p) => p.id === curr.activePaneId) ?? curr.panes[0];
        tourSnapshotRef.current = {
          leftSidebarOpen: curr.leftSidebarOpen,
          activePaneId: curr.activePaneId,
          activeTabId: activePane?.activeTabId ?? null,
          openedTabIds: new Set<string>(),
        };
      },
      ensureSidebarExpanded: () => {
        setWb((prev) => (prev.leftSidebarOpen ? prev : { ...prev, leftSidebarOpen: true }));
      },
      showTab: (kind) => {
        const scope = activeMachineRef?.current ?? undefined;
        const targetTab =
          kind === "coworkers"
            ? coworkersTab(scope)
            : kind === "tasks"
              ? tasksTab(scope)
              : inboxTab(scope);
        setWb((prev) => {
          const alreadyExists = prev.panes.some((p) =>
            p.tabs.some((t) => t.id === targetTab.id)
          );
          if (!alreadyExists && tourSnapshotRef.current) {
            tourSnapshotRef.current.openedTabIds.add(targetTab.id);
          }
          const opened = openWorkbenchTab(prev, targetTab, "active");
          return opened.leftSidebarOpen ? opened : { ...opened, leftSidebarOpen: true };
        });
      },
      restoreAfterTour: (opts) => {
        const snap = tourSnapshotRef.current;
        if (!snap) return;
        const keepCurrentTab = Boolean(opts?.keepCurrentTab);
        const keepSnapshot = Boolean(opts?.keepSnapshot);
        const tempIdsToClose = Array.from(snap.openedTabIds);
        if (keepSnapshot) {
          snap.openedTabIds.clear();
        } else {
          tourSnapshotRef.current = null;
        }
        setWb((prev) => {
          let next = prev;
          const activePaneNow =
            prev.panes.find((p) => p.id === prev.activePaneId) ?? prev.panes[0];
          const currentActiveId = activePaneNow?.activeTabId ?? null;
          const fallbackScope = activeMachineRef?.current ?? undefined;

          for (const tempId of tempIdsToClose) {
            if (keepCurrentTab && tempId === currentActiveId) continue;
            for (const pane of next.panes) {
              if (pane.tabs.some((t) => t.id === tempId)) {
                next = closeWorkbenchTab(next, pane.id, tempId, fallbackScope);
              }
            }
          }

          if (keepCurrentTab) {
            return next;
          }

          next = {
            ...next,
            leftSidebarOpen: snap.leftSidebarOpen,
          };
          if (snap.activeTabId) {
            const targetPane = next.panes.find((p) => p.id === snap.activePaneId);
            if (targetPane && targetPane.tabs.some((t) => t.id === snap.activeTabId)) {
              next = selectWorkbenchTab(next, snap.activePaneId, snap.activeTabId);
            }
          }
          return next;
        });
      },
    };
    return () => {
      if (tourHandleRef) {
        tourHandleRef.current = null;
      }
    };
  }, [tourHandleRef, wbRef, setWb, activeMachineRef]);
}
