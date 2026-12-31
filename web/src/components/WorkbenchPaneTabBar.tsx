import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  PanelRightClose,
  PanelRightOpen,
  X,
} from "lucide-react";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import type { PaneId, WorkbenchPaneState, WorkbenchTab } from "../workbench/types.js";
import { Tooltip } from "./Tooltip.js";
import { useTranslation } from "../i18n/index.js";
import {
  attachPopoverDismissListeners,
  attachTabStripObservers,
  buildWorkbenchTabTooltipData,
  computeTabOverflowState,
  EMPTY_OVERFLOW,
  parseTabDragData,
  resolvePaneLabel,
  resolveSectionTabMachineBadge,
  resolveTabDisplayTitle,
  scrollActiveTabIntoView,
  scrollTabStripByDirection,
  TAB_DRAG_MIME,
  type ResizeObserverLike,
  type TabDropIndicatorState,
  type TabOverflowState,
} from "./workbenchTabBarHelpers.js";
import { WorkbenchAllTabsMenu, WorkbenchTabTooltipCard } from "./WorkbenchTabPopover.js";

export {
  attachPopoverDismissListeners,
  attachTabStripObservers,
  buildWorkbenchTabTooltipData,
  computeTabOverflowState,
  handleTabStripWheelEvent,
  parseTabDragData,
  scrollActiveTabIntoView,
  scrollTabStripByDirection,
  TAB_DRAG_MIME,
  type ResizeObserverLike,
  type TabDropIndicatorState,
  type TabOverflowState,
} from "./workbenchTabBarHelpers.js";
export { WorkbenchAllTabsMenu, WorkbenchTabTooltipCard } from "./WorkbenchTabPopover.js";

export interface WorkbenchPaneTabBarProps {
  pane: WorkbenchPaneState;
  currentTab: WorkbenchTab | null;
  sessions: SessionSummary[];
  machines?: MachineInfo[];
  isSplit: boolean;
  isFocused: boolean;
  isRightmostPane: boolean;
  rightSidebarOpen: boolean;
  dragTab: { paneId: PaneId; tabId: string } | null;
  dropIndicator: TabDropIndicatorState | null;
  isTabDragEvent: (ev: React.DragEvent) => boolean;
  renderTabIcon: (tab: WorkbenchTab) => React.ReactNode;
  onStartTabDrag: (paneId: PaneId, tabId: string) => void;
  onUpdateDropIndicator: (next: TabDropIndicatorState | null) => void;
  onDropTab: (params: {
    fromPaneId: PaneId;
    tabId: string;
    toPaneId: PaneId;
    toIndex?: number;
  }) => void;
  onEndTabDrag: () => void;
  onTabPointerDown?: (
    ev: React.PointerEvent<HTMLElement>,
    paneId: PaneId,
    tabId: string,
    label: string
  ) => void;
  shouldSuppressTabClick?: () => boolean;
  onSelectTab: (paneId: PaneId, tabId: string) => void;
  onCloseTab: (paneId: PaneId, tabId: string) => void;
  onSplitRight: (paneId: PaneId) => void;
  onMoveTabToOtherPane: (paneId: PaneId, tabId: string) => void;
  onToggleRightSidebar: () => void;
  dirtyTabIds?: ReadonlySet<string>;
  initialOverflowState?: TabOverflowState;
  initialAllTabsOpen?: boolean;
}

function WorkbenchPaneTabBarInner({
  pane,
  currentTab,
  sessions,
  machines = [],
  isSplit,
  isFocused,
  isRightmostPane,
  rightSidebarOpen,
  dragTab,
  dropIndicator,
  isTabDragEvent,
  renderTabIcon,
  onStartTabDrag,
  onUpdateDropIndicator,
  onDropTab,
  onEndTabDrag,
  onTabPointerDown,
  shouldSuppressTabClick,
  onSelectTab,
  onCloseTab,
  onSplitRight,
  onMoveTabToOtherPane,
  onToggleRightSidebar,
  dirtyTabIds,
  initialOverflowState,
  initialAllTabsOpen = false,
}: WorkbenchPaneTabBarProps) {
  const { t, locale } = useTranslation();
  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const tabElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const [overflow, setOverflow] = useState<TabOverflowState>(
    initialOverflowState ?? EMPTY_OVERFLOW
  );
  const [allTabsOpen, setAllTabsOpen] = useState(initialAllTabsOpen);

  const syncOverflow = useCallback(() => {
    const el = tabStripRef.current;
    if (!el) return;
    const next = computeTabOverflowState(el);
    setOverflow((prev) =>
      prev.hasOverflow === next.hasOverflow &&
      prev.canScrollLeft === next.canScrollLeft &&
      prev.canScrollRight === next.canScrollRight
        ? prev
        : next
    );
  }, []);

  const tabLayoutSignature = useMemo(
    () =>
      pane.tabs
        .map(
          (t) =>
            `${t.id}:${resolveTabDisplayTitle(t, sessions, locale)}:${resolveSectionTabMachineBadge(t, machines) ?? ""}`
        )
        .join("|"),
    [pane.tabs, sessions, machines, locale]
  );

  useEffect(() => {
    const el = tabStripRef.current;
    if (!el) return;
    syncOverflow();
    return attachTabStripObservers(el, { onOverflowChange: syncOverflow });
  }, [syncOverflow]);

  useEffect(() => {
    syncOverflow();
  }, [tabLayoutSignature, syncOverflow]);

  useEffect(() => {
    if (!overflow.hasOverflow && allTabsOpen) setAllTabsOpen(false);
  }, [overflow.hasOverflow, allTabsOpen]);

  useEffect(() => {
    if (!pane.activeTabId) return;
    const activeEl =
      tabElementsRef.current.get(pane.activeTabId) ??
      tabStripRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
      null;
    if (scrollActiveTabIntoView(activeEl)) syncOverflow();
  }, [pane.activeTabId, overflow.hasOverflow, syncOverflow]);

  useEffect(() => {
    if (!allTabsOpen) return;
    const getMenuItems = (): HTMLButtonElement[] =>
      menuRef.current
        ? Array.from(menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        : [];
    const items = getMenuItems();
    const activeItem =
      items.find((el) => el.getAttribute("aria-current") === "true") ?? items[0];
    activeItem?.focus();

    return attachPopoverDismissListeners(
      menuContainerRef.current,
      (reason) => {
        setAllTabsOpen(false);
        if (reason === "escape") menuTriggerRef.current?.focus();
      },
      (e) => {
        if (
          e.key === "ArrowDown" ||
          e.key === "ArrowUp" ||
          e.key === "Home" ||
          e.key === "End"
        ) {
          const currentItems = getMenuItems();
          if (currentItems.length === 0) return;
          e.preventDefault();
          const activeIdx = currentItems.indexOf(document.activeElement as HTMLButtonElement);
          let nextIdx = 0;
          if (e.key === "ArrowDown") {
            nextIdx = activeIdx >= 0 ? (activeIdx + 1) % currentItems.length : 0;
          } else if (e.key === "ArrowUp") {
            nextIdx =
              activeIdx >= 0
                ? (activeIdx - 1 + currentItems.length) % currentItems.length
                : currentItems.length - 1;
          } else if (e.key === "End") {
            nextIdx = currentItems.length - 1;
          }
          currentItems[nextIdx]?.focus();
        }
      }
    );
  }, [allTabsOpen]);

  const handleScrollBy = (direction: "left" | "right") => {
    const el = tabStripRef.current;
    if (!el) return;
    scrollTabStripByDirection(el, direction);
    syncOverflow();
  };

  const handleSelectFromMenu = (tabId: string) => {
    onSelectTab(pane.id, tabId);
    setAllTabsOpen(false);
    const targetEl = tabElementsRef.current.get(tabId);
    if (scrollActiveTabIntoView(targetEl)) syncOverflow();
  };

  return (
    <div
      role="tablist"
      data-pane-tablist={pane.id}
      aria-label={t("workbench.paneTabsAria", { pane: resolvePaneLabel(pane.id, locale) })}
      onDragOver={(e) => {
        if (!isTabDragEvent(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        onUpdateDropIndicator({ paneId: pane.id, index: pane.tabs.length });
      }}
      onDragLeave={(e) => {
        if (!dragTab) return;
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onUpdateDropIndicator(null);
      }}
      onDrop={(e) => {
        const sourceTab = dragTab ?? parseTabDragData(e.dataTransfer);
        if (!isTabDragEvent(e) || !sourceTab) return;
        e.preventDefault();
        const targetIndex =
          dropIndicator && dropIndicator.paneId === pane.id && !dropIndicator.edge
            ? dropIndicator.index
            : pane.tabs.length;
        onDropTab({
          fromPaneId: sourceTab.paneId,
          tabId: sourceTab.tabId,
          toPaneId: pane.id,
          toIndex: targetIndex,
        });
        onEndTabDrag();
      }}
      className={`h-9 min-w-0 shrink-0 flex items-center justify-between border-b border-line-subtle bg-surface-subtle select-none transition ${
        isSplit && isFocused ? "shadow-[inset_0_1px_0_var(--accent-border)]" : ""
      }`}
    >
      {overflow.hasOverflow && (
        <Tooltip content={t("workbench.scrollTabsLeft")} side="bottom">
          <button
            type="button"
            onClick={() => handleScrollBy("left")}
            disabled={!overflow.canScrollLeft}
            aria-label={t("workbench.scrollTabsLeft")}
            className={`h-full w-6 shrink-0 inline-flex items-center justify-center border-r border-line-subtle transition ${
              overflow.canScrollLeft
                ? "text-fg-muted hover:bg-hover hover:text-fg"
                : "text-fg-faint opacity-40 cursor-default"
            }`}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}

      <div className="relative flex-1 min-w-0 h-full overflow-hidden">
        <div
          ref={tabStripRef}
          className="w-full h-full flex items-stretch overflow-x-auto tab-strip-scrollbar"
        >
          {pane.tabs.map((tab, tabIdx) => {
            const isActiveTab = tab.id === pane.activeTabId;
            const isBeingDragged = dragTab?.paneId === pane.id && dragTab?.tabId === tab.id;
            const showDropBefore =
              Boolean(dragTab) &&
              dropIndicator?.paneId === pane.id &&
              !dropIndicator.edge &&
              dropIndicator.index === tabIdx;
            const showDropAfter =
              Boolean(dragTab) &&
              dropIndicator?.paneId === pane.id &&
              !dropIndicator.edge &&
              tabIdx === pane.tabs.length - 1 &&
              dropIndicator.index === pane.tabs.length;

            const displayTitle = resolveTabDisplayTitle(tab, sessions, locale);
            const machineBadge = resolveSectionTabMachineBadge(tab, machines);
            const accessibleTitle = machineBadge
              ? `${displayTitle} · ${machineBadge}`
              : displayTitle;
            const tabTooltipData = buildWorkbenchTabTooltipData(tab, sessions, machines, locale);

            return (
              <Tooltip
                key={tab.id}
                content={<WorkbenchTabTooltipCard data={tabTooltipData} locale={locale} />}
                side="bottom"
                maxWidthClass="max-w-sm"
                disabled={Boolean(dragTab)}
              >
                <div
                  ref={(node) => {
                    if (node) tabElementsRef.current.set(tab.id, node);
                    else tabElementsRef.current.delete(tab.id);
                  }}
                  role="tab"
                  aria-selected={isActiveTab}
                  data-tab-id={tab.id}
                  data-pane-id={pane.id}
                  data-tab-index={tabIdx}
                  draggable={false}
                  onPointerDown={(ev) => onTabPointerDown?.(ev, pane.id, tab.id, displayTitle)}
                  onDragStart={(ev) => {
                    ev.preventDefault();
                  }}
                  onDragOver={(ev) => {
                    if (!isTabDragEvent(ev)) return;
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.dataTransfer.dropEffect = "move";
                    const rect = ev.currentTarget.getBoundingClientRect();
                    const insertIdx =
                      ev.clientX < rect.left + rect.width / 2 ? tabIdx : tabIdx + 1;
                    onUpdateDropIndicator({ paneId: pane.id, index: insertIdx });
                  }}
                  onDrop={(ev) => {
                    const sourceTab = dragTab ?? parseTabDragData(ev.dataTransfer);
                    if (!isTabDragEvent(ev) || !sourceTab) return;
                    ev.preventDefault();
                    ev.stopPropagation();
                    const rect = ev.currentTarget.getBoundingClientRect();
                    const insertIdx =
                      ev.clientX < rect.left + rect.width / 2 ? tabIdx : tabIdx + 1;
                    onDropTab({
                      fromPaneId: sourceTab.paneId,
                      tabId: sourceTab.tabId,
                      toPaneId: pane.id,
                      toIndex: insertIdx,
                    });
                    onEndTabDrag();
                  }}
                  onDragEnd={onEndTabDrag}
                  onClick={() => {
                    if (shouldSuppressTabClick?.()) return;
                    onSelectTab(pane.id, tab.id);
                  }}
                  className={`group relative h-full min-w-[88px] ${
                    machineBadge ? "max-w-[260px]" : "max-w-[200px]"
                  } shrink-0 flex items-center gap-1.5 px-2.5 border-r border-line-subtle cursor-grab active:cursor-grabbing transition text-[11.5px] ${
                    isBeingDragged ? "opacity-45" : ""
                  } ${
                    isActiveTab
                      ? `bg-elevated ${
                          isFocused
                            ? "text-fg border-t-2 border-t-accent"
                            : "text-fg-secondary border-t-2 border-t-line-strong"
                        }`
                      : `${
                          isFocused
                            ? "text-fg-muted hover:text-fg-secondary"
                            : "text-fg-faint hover:text-fg-muted"
                        } hover:bg-hover border-t-2 border-t-transparent`
                  }`}
                >
                  {showDropBefore && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute left-0 top-0.5 bottom-0.5 w-0.5 rounded-full bg-accent shadow-[0_0_6px_var(--accent-border)]"
                    />
                  )}
                  {showDropAfter && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-0 top-0.5 bottom-0.5 w-0.5 rounded-full bg-accent shadow-[0_0_6px_var(--accent-border)]"
                    />
                  )}
                  {renderTabIcon(tab)}
                  <span
                    className={
                      machineBadge ? "shrink-0 font-medium" : "truncate font-medium flex-1"
                    }
                  >
                    {displayTitle}
                  </span>
                  {machineBadge && (
                    <span
                      data-testid="tab-machine-name"
                      className="truncate rounded border border-line bg-surface-subtle/80 px-1.5 py-0.25 text-[10px] font-medium text-fg-secondary max-w-[120px] min-w-0"
                    >
                      {machineBadge}
                    </span>
                  )}
                  {dirtyTabIds?.has(tab.id) && (
                    <span
                      data-testid="tab-unsaved-dot"
                      aria-label={t("files.editor.unsaved")}
                      className="h-1.5 w-1.5 rounded-full bg-warning-solid shrink-0"
                    />
                  )}
                  <Tooltip
                    content={t("workbench.closeTab", { title: accessibleTitle })}
                    side="bottom"
                  >
                    <button
                      type="button"
                      draggable={false}
                      aria-label={t("workbench.closeTab", { title: accessibleTitle })}
                      onMouseDown={(ev) => ev.preventDefault()}
                      onDragStart={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                      }}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onCloseTab(pane.id, tab.id);
                      }}
                      className={`h-4 w-4 inline-flex items-center justify-center rounded hover:bg-active text-fg-muted hover:text-fg transition shrink-0 ${
                        isActiveTab ? "opacity-80" : "opacity-0 group-hover:opacity-100"
                      }`}
                    >
                      <X className="h-3 w-3 pointer-events-none" />
                    </button>
                  </Tooltip>
                </div>
              </Tooltip>
            );
          })}
        </div>

        {overflow.canScrollLeft && (
          <span
            aria-hidden="true"
            data-testid="tab-overflow-fade-left"
            className="pointer-events-none absolute left-0 top-0 bottom-0 w-4 bg-gradient-to-r from-surface-subtle to-transparent z-[1]"
          />
        )}
        {overflow.canScrollRight && (
          <span
            aria-hidden="true"
            data-testid="tab-overflow-fade-right"
            className="pointer-events-none absolute right-0 top-0 bottom-0 w-4 bg-gradient-to-l from-surface-subtle to-transparent z-[1]"
          />
        )}
      </div>

      {overflow.hasOverflow && (
        <div className="h-full flex items-center shrink-0 border-l border-line-subtle">
          <Tooltip content={t("workbench.scrollTabsRight")} side="bottom">
            <button
              type="button"
              onClick={() => handleScrollBy("right")}
              disabled={!overflow.canScrollRight}
              aria-label={t("workbench.scrollTabsRight")}
              className={`h-full w-6 shrink-0 inline-flex items-center justify-center border-r border-line-subtle transition ${
                overflow.canScrollRight
                  ? "text-fg-muted hover:bg-hover hover:text-fg"
                  : "text-fg-faint opacity-40 cursor-default"
              }`}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </Tooltip>

          <div ref={menuContainerRef} className="relative h-full flex items-center px-1">
            <Tooltip
              content={t("workbench.allOpenTabsCount", { count: pane.tabs.length })}
              side="bottom"
              disabled={allTabsOpen}
            >
              <button
                ref={menuTriggerRef}
                type="button"
                onClick={() => setAllTabsOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={allTabsOpen}
                aria-label={t("workbench.allOpenTabs")}
                className={`h-6 px-1.5 inline-flex items-center gap-0.5 rounded text-[11px] transition ${
                  allTabsOpen ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <span className="tabular-nums font-medium">{pane.tabs.length}</span>
                <ChevronDown className="h-3 w-3" />
              </button>
            </Tooltip>

            {allTabsOpen && (
              <WorkbenchAllTabsMenu
                paneId={pane.id}
                tabs={pane.tabs}
                activeTabId={pane.activeTabId}
                sessions={sessions}
                machines={machines}
                renderTabIcon={renderTabIcon}
                onSelectTab={handleSelectFromMenu}
                onCloseTab={(tabId) => onCloseTab(pane.id, tabId)}
                menuRef={menuRef}
              />
            )}
          </div>
        </div>
      )}

      <div className="flex items-center gap-0.5 px-1.5 shrink-0 border-l border-line-subtle">
        {currentTab && (
          <Tooltip content={t("workbench.splitPaneRightDesc")} shortcut="⌘\" side="bottom">
            <button
              type="button"
              data-split-right-drop={pane.id}
              onClick={() => onSplitRight(pane.id)}
              onDragOver={(ev) => {
                if (!isTabDragEvent(ev) || isSplit || pane.tabs.length <= 1) return;
                ev.preventDefault();
                ev.stopPropagation();
                ev.dataTransfer.dropEffect = "move";
                onUpdateDropIndicator({ paneId: "secondary", index: 0, edge: "split-right" });
              }}
              onDragLeave={(ev) => {
                if (!dragTab) return;
                if (!ev.currentTarget.contains(ev.relatedTarget as Node | null))
                  onUpdateDropIndicator(null);
              }}
              onDrop={(ev) => {
                const sourceTab = dragTab ?? parseTabDragData(ev.dataTransfer);
                if (!isTabDragEvent(ev) || !sourceTab || isSplit || pane.tabs.length <= 1) return;
                ev.preventDefault();
                ev.stopPropagation();
                onDropTab({
                  fromPaneId: sourceTab.paneId,
                  tabId: sourceTab.tabId,
                  toPaneId: "secondary",
                });
                onEndTabDrag();
              }}
              aria-label={t("workbench.splitPaneRight")}
              className={`h-6 w-6 inline-flex items-center justify-center rounded transition ${
                dropIndicator?.edge === "split-right"
                  ? "bg-accent-subtle text-accent-text"
                  : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        {isSplit && currentTab && (
          <Tooltip content={t("workbench.moveTabOtherPane")} side="bottom">
            <button
              type="button"
              onClick={() => onMoveTabToOtherPane(pane.id, currentTab.id)}
              aria-label={t("workbench.moveTabOtherPane")}
              className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        {isRightmostPane && (
          <Tooltip content={t("workbench.toggleFileTree")} shortcut="⌘⇧E" side="bottom">
            <button
              type="button"
              data-testid="toggle-files-sidebar-btn"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={onToggleRightSidebar}
              aria-label={t("workbench.toggleFileTree")}
              aria-pressed={rightSidebarOpen}
              className={`h-6 px-1.5 inline-flex items-center gap-1 rounded text-[11px] transition ${
                rightSidebarOpen
                  ? "bg-active text-fg"
                  : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              {rightSidebarOpen ? (
                <PanelRightClose className="h-3.5 w-3.5" />
              ) : (
                <PanelRightOpen className="h-3.5 w-3.5" />
              )}
              <span className="hidden lg:inline">{t("nav.files")}</span>
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

export const WorkbenchPaneTabBar = React.memo(WorkbenchPaneTabBarInner);
