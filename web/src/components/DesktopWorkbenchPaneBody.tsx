import type React from "react";
import { reorderOrMoveWorkbenchTab } from "../workbench/workbenchState.js";
import type {
  PaneId,
  WorkbenchState,
  WorkbenchTab,
} from "../workbench/types.js";
import { TabVisibilityContext } from "../workbench/tabVisibilityContext.js";
import { parseTabDragData, type TabDropIndicatorState } from "./WorkbenchPaneTabBar.js";
import { WorkbenchTabContent, type WorkbenchTabContentProps } from "./WorkbenchTabContent.js";

export interface DesktopWorkbenchPaneBodyProps
  extends Omit<
    WorkbenchTabContentProps,
    "paneId" | "tab" | "activeSessionKey" | "activeWorkspaceMountId"
  > {
  pane: WorkbenchState["panes"][number];
  isSplit: boolean;
  renderedTabs: WorkbenchTab[];
  currentTab: WorkbenchTab | null;
  dragTab: { paneId: PaneId; tabId: string } | null;
  dropIndicator: TabDropIndicatorState | null;
  isTabDragEvent: (ev: React.DragEvent) => boolean;
  updateDropIndicator: (next: TabDropIndicatorState | null) => void;
  endTabDrag: () => void;
  setWb: React.Dispatch<React.SetStateAction<WorkbenchState>>;
  activeSessionKey: string | null;
  activeCoworkersMountId: string | null;
  activeCoworkersMachineId: string | null;
  paneDropSplitLabel: string;
}

export function DesktopWorkbenchPaneBody({
  pane,
  isSplit,
  renderedTabs,
  currentTab,
  dragTab,
  dropIndicator,
  isTabDragEvent,
  updateDropIndicator,
  endTabDrag,
  setWb,
  activeSessionKey,
  activeCoworkersMountId,
  activeCoworkersMachineId,
  pendingChatFile,
  paneDropSplitLabel,
  ...contentProps
}: DesktopWorkbenchPaneBodyProps) {
  return (
    <div
      data-pane-body={pane.id}
      className="relative flex-1 min-h-0 overflow-hidden"
      onDragOver={(ev) => {
        if (!isTabDragEvent(ev) || isSplit || pane.tabs.length <= 1) return;
        const rect = ev.currentTarget.getBoundingClientRect();
        if (ev.clientX >= rect.left + rect.width * 0.65) {
          ev.preventDefault();
          ev.dataTransfer.dropEffect = "move";
          updateDropIndicator({ paneId: "secondary", index: 0, edge: "split-right" });
        } else if (dropIndicator?.edge === "split-right") {
          updateDropIndicator(null);
        }
      }}
      onDragLeave={(ev) => {
        if (!dragTab) return;
        if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
          updateDropIndicator(null);
        }
      }}
      onDrop={(ev) => {
        const sourceTab = dragTab ?? parseTabDragData(ev.dataTransfer);
        if (!isTabDragEvent(ev) || !sourceTab || isSplit || pane.tabs.length <= 1) return;
        const rect = ev.currentTarget.getBoundingClientRect();
        if (ev.clientX >= rect.left + rect.width * 0.65) {
          ev.preventDefault();
          setWb((prev) =>
            reorderOrMoveWorkbenchTab(prev, {
              fromPaneId: sourceTab.paneId,
              tabId: sourceTab.tabId,
              toPaneId: "secondary",
            })
          );
          endTabDrag();
        }
      }}
    >
      {renderedTabs.map((paneTab) => {
        const isActiveTab = paneTab.id === currentTab?.id;
        const tabSessionKey =
          paneTab.kind === "session"
            ? `${paneTab.machineId}:${paneTab.agentType}:${paneTab.sessionId}`
            : null;
        return (
          <div
            key={paneTab.id}
            aria-hidden={!isActiveTab || undefined}
            className={isActiveTab ? "h-full min-h-0" : "hidden"}
          >
            <TabVisibilityContext.Provider value={isActiveTab}>
              <WorkbenchTabContent
                {...contentProps}
                paneId={pane.id}
                tab={paneTab}
                activeSessionKey={
                  paneTab.kind === "inbox" || paneTab.kind === "project" ? activeSessionKey : null
                }
                activeWorkspaceMountId={
                  paneTab.kind === "coworkers" &&
                  (!paneTab.machineId ||
                    !activeCoworkersMachineId ||
                    paneTab.machineId === activeCoworkersMachineId)
                    ? activeCoworkersMountId
                    : null
                }
                pendingChatFile={
                  tabSessionKey && pendingChatFile?.sessionKey === tabSessionKey
                    ? pendingChatFile
                    : null
                }
              />
            </TabVisibilityContext.Provider>
          </div>
        );
      })}
      {dragTab && !isSplit && pane.tabs.length > 1 && dropIndicator?.edge === "split-right" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-2 right-2 w-[38%] rounded-xl border border-accent-line bg-accent-subtle flex items-center justify-center text-xs font-medium text-accent-text"
        >
          {paneDropSplitLabel}
        </div>
      )}
    </div>
  );
}
