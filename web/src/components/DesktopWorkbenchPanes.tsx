import React, { useCallback, useState } from "react";
import { useTranslation } from "../i18n/index.js";
import type { WorkbenchTab } from "../workbench/types.js";
import { useDesktopWorkbenchInteractions } from "../workbench/useDesktopWorkbenchInteractions.js";
import type { DesktopWorkbenchTabsResult } from "../workbench/useDesktopWorkbenchTabs.js";
import { focusWorkbenchPane } from "../workbench/workbenchState.js";
import {
  DesktopWorkbenchPaneBody,
  type DesktopWorkbenchPaneBodyProps,
} from "./DesktopWorkbenchPaneBody.js";
import { WorkbenchPaneTabBar } from "./WorkbenchPaneTabBar.js";
import { renderWorkbenchTabIcon } from "./WorkbenchTabContent.js";

export interface DesktopWorkbenchPanesProps
  extends Omit<
    DesktopWorkbenchPaneBodyProps,
    | "pane"
    | "isSplit"
    | "renderedTabs"
    | "currentTab"
    | "dragTab"
    | "dropIndicator"
    | "isTabDragEvent"
    | "updateDropIndicator"
    | "endTabDrag"
    | "paneDropSplitLabel"
    | "setWb"
    | "fallbackSessions"
    | "projectFilters"
    | "pendingChatFile"
    | "onOpenSession"
    | "onCloseTab"
    | "onSessionRenamed"
    | "onOpenFileInWorkbench"
    | "onOpenDiffInWorkbench"
    | "onFileTabDirtyChange"
    | "onChangeProjectFilter"
    | "findVisibleNativeSessionKey"
    | "onAttachFileToVisibleSession"
    | "onConsumeExternalFile"
  > {
  tabs: DesktopWorkbenchTabsResult;
}

export function DesktopWorkbenchPanes({
  tabs,
  sessions,
  machines,
  ...bodyProps
}: DesktopWorkbenchPanesProps) {
  const { t } = useTranslation();
  const { wb, setWb } = tabs;
  const [projectFilters, setProjectFilters] = useState<
    Record<string, { agentFilter: string; showAutomated: boolean }>
  >({});

  const {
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
  } = useDesktopWorkbenchInteractions(setWb);

  const handleChangeProjectFilter = useCallback(
    (filterKey: string, next: { agentFilter: string; showAutomated: boolean }) => {
      setProjectFilters((prev) => ({ ...prev, [filterKey]: next }));
    },
    []
  );

  const renderTabIcon = useCallback(
    (tab: WorkbenchTab) => renderWorkbenchTabIcon(tab, sessions),
    [sessions]
  );

  const isSplit = wb.panes.length === 2;

  return (
    <>
      <div
        ref={centerAreaRef}
        className={`flex-1 min-h-0 flex overflow-hidden ${draggingSplit ? "select-none" : ""}`}
      >
        {wb.panes.map((pane, idx) => {
          const isFocused = wb.activePaneId === pane.id;
          const isRightmostPane = idx === wb.panes.length - 1;
          const currentTab =
            pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0] ?? null;

          const keptIds = tabs.keepAliveByPaneRef.current[pane.id] ?? [];
          const renderedTabs = keptIds
            .map((id) => pane.tabs.find((tab) => tab.id === id))
            .filter((tab): tab is WorkbenchTab => Boolean(tab));
          if (currentTab && !renderedTabs.some((tab) => tab.id === currentTab.id)) {
            renderedTabs.push(currentTab);
          }

          const style: React.CSSProperties = isSplit
            ? { width: `${(idx === 0 ? wb.splitRatio : 1 - wb.splitRatio) * 100}%` }
            : { flex: 1 };

          return (
            <React.Fragment key={pane.id}>
              {idx === 1 && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("workbench.resizeSplitPanesAria")}
                  title={t("workbench.resizeSplitPanesTitle")}
                  onPointerDown={handleSashPointerDown}
                  onPointerMove={handleSashPointerMove}
                  onPointerUp={endSashDrag}
                  onPointerCancel={endSashDrag}
                  onLostPointerCapture={handleSashLostPointerCapture}
                  onDoubleClick={handleSashDoubleClick}
                  className="group relative w-1 shrink-0 cursor-col-resize bg-transparent flex items-stretch justify-center z-10"
                >
                  <span
                    className={`w-px h-full transition ${
                      draggingSplit
                        ? "bg-accent shadow-[0_0_6px_var(--accent-border)]"
                        : "bg-line-subtle group-hover:bg-accent/70"
                    }`}
                  />
                </div>
              )}

              <section
                data-pane={pane.id}
                onMouseDown={() => setWb((prev) => focusWorkbenchPane(prev, pane.id))}
                style={style}
                className="min-w-0 flex flex-col h-full overflow-hidden bg-canvas"
              >
                <WorkbenchPaneTabBar
                  pane={pane}
                  currentTab={currentTab}
                  sessions={sessions}
                  machines={machines}
                  isSplit={isSplit}
                  isFocused={isFocused}
                  isRightmostPane={isRightmostPane}
                  rightSidebarOpen={wb.rightSidebarOpen}
                  dragTab={dragTab}
                  dropIndicator={dropIndicator}
                  isTabDragEvent={isTabDragEvent}
                  renderTabIcon={renderTabIcon}
                  onStartTabDrag={startTabDrag}
                  onUpdateDropIndicator={updateDropIndicator}
                  onDropTab={tabs.handleDropTab}
                  onEndTabDrag={endTabDrag}
                  onTabPointerDown={handleTabPointerDown}
                  shouldSuppressTabClick={shouldSuppressTabClick}
                  onSelectTab={tabs.handleSelectTab}
                  onCloseTab={tabs.handleCloseTab}
                  onSplitRight={tabs.handleSplitRight}
                  onMoveTabToOtherPane={tabs.handleMoveTabToOtherPane}
                  onToggleRightSidebar={tabs.handleToggleRightSidebar}
                  dirtyTabIds={tabs.dirtyTabIds}
                />

                <DesktopWorkbenchPaneBody
                  {...bodyProps}
                  pane={pane}
                  isSplit={isSplit}
                  renderedTabs={renderedTabs}
                  currentTab={currentTab}
                  dragTab={dragTab}
                  dropIndicator={dropIndicator}
                  isTabDragEvent={isTabDragEvent}
                  updateDropIndicator={updateDropIndicator}
                  endTabDrag={endTabDrag}
                  setWb={setWb}
                  machines={machines}
                  sessions={sessions}
                  fallbackSessions={tabs.fallbackSessions}
                  projectFilters={projectFilters}
                  pendingChatFile={tabs.pendingChatFile}
                  onOpenSession={tabs.openSession}
                  onCloseTab={tabs.handleCloseTab}
                  onSessionRenamed={tabs.handleSessionRenamed}
                  onOpenFileInWorkbench={tabs.openFileInWorkbench}
                  onOpenDiffInWorkbench={tabs.openDiffInWorkbench}
                  onFileTabDirtyChange={tabs.handleFileTabDirtyChange}
                  onChangeProjectFilter={handleChangeProjectFilter}
                  findVisibleNativeSessionKey={tabs.findVisibleNativeSessionKey}
                  onAttachFileToVisibleSession={tabs.attachFileToVisibleSession}
                  onConsumeExternalFile={tabs.handleConsumeExternalFile}
                  paneDropSplitLabel={t("workbench.paneDropSplit")}
                />
              </section>
            </React.Fragment>
          );
        })}
      </div>

      {dragGhost && (
        <div
          data-testid="workbench-tab-drag-ghost"
          aria-hidden="true"
          style={{
            transform: `translate3d(${dragGhost.x + 12}px, ${dragGhost.y + 12}px, 0)`,
          }}
          className="pointer-events-none fixed left-0 top-0 z-50 max-w-[220px] truncate rounded-lg border border-accent-line bg-elevated/95 px-2.5 py-1 text-[11.5px] font-medium text-fg shadow-lg backdrop-blur-sm"
        >
          {dragGhost.label}
        </div>
      )}
    </>
  );
}
