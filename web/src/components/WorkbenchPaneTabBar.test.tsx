import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import type { WorkbenchPaneState, WorkbenchTab } from "../workbench/types.js";
import {
  WorkbenchAllTabsMenu,
  WorkbenchPaneTabBar,
  WorkbenchTabTooltipCard,
  attachPopoverDismissListeners,
  attachTabStripObservers,
  buildWorkbenchTabTooltipData,
  computeTabOverflowState,
  handleTabStripWheelEvent,
  scrollActiveTabIntoView,
  scrollTabStripByDirection,
  type ResizeObserverLike,
} from "./WorkbenchPaneTabBar.js";

function makeTabs(count: number): WorkbenchTab[] {
  const tabs: WorkbenchTab[] = [{ id: "inbox", kind: "inbox", title: "Inbox" }];
  for (let i = 1; i < count; i++) {
    tabs.push({
      id: `file:m-1:/repo:src/file-${i}.ts`,
      kind: "file",
      machineId: "m-1",
      projectPath: "/repo",
      projectName: "repo",
      filePath: `src/file-${i}.ts`,
      title: `file-${i}.ts`,
    });
  }
  return tabs;
}

const SAMPLE_SESSION: SessionSummary = {
  machine_id: "m-1",
  agent_type: "agy",
  project_id: "p-1",
  project_name: "Hydra",
  project_path: "/repo",
  is_git_repo: true,
  session_id: "s-1",
  title: "Live Session Title",
  status: "idle",
  control_mode: "native",
  last_content_seq: 2,
  last_read_seq: 2,
  has_unread: false,
  watched: false,
};

function createFakeEventTarget() {
  const listeners = new Map<
    string,
    Array<{ fn: EventListener; options?: boolean | AddEventListenerOptions }>
  >();

  return {
    listeners,
    addEventListener(
      type: string,
      fn: EventListener,
      options?: boolean | AddEventListenerOptions
    ) {
      const list = listeners.get(type) ?? [];
      list.push({ fn, options });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: EventListener) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn)
      );
    },
    dispatch(type: string, event: unknown) {
      const list = listeners.get(type) ?? [];
      for (const entry of list) {
        entry.fn(event as Event);
      }
    },
  };
}

function collectReactElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = []
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) {
      collectReactElements(child, predicate, out);
    }
    return out;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (predicate(el)) {
      out.push(el);
    }
    const children = el.props.children as React.ReactNode | undefined;
    if (children !== undefined) {
      collectReactElements(children, predicate, out);
    }
  }
  return out;
}

describe("WorkbenchPaneTabBar overflow & wheel scrolling", () => {
  it("computes overflow and scroll-edge flags accurately", () => {
    expect(computeTabOverflowState({ scrollLeft: 0, scrollWidth: 200, clientWidth: 0 })).toEqual({
      hasOverflow: false,
      canScrollLeft: false,
      canScrollRight: false,
    });
    expect(computeTabOverflowState({ scrollLeft: 0, scrollWidth: 200, clientWidth: 200 })).toEqual({
      hasOverflow: false,
      canScrollLeft: false,
      canScrollRight: false,
    });
    expect(computeTabOverflowState({ scrollLeft: 0, scrollWidth: 600, clientWidth: 200 })).toEqual({
      hasOverflow: true,
      canScrollLeft: false,
      canScrollRight: true,
    });
    expect(computeTabOverflowState({ scrollLeft: 150, scrollWidth: 600, clientWidth: 200 })).toEqual({
      hasOverflow: true,
      canScrollLeft: true,
      canScrollRight: true,
    });
    expect(computeTabOverflowState({ scrollLeft: 400, scrollWidth: 600, clientWidth: 200 })).toEqual({
      hasOverflow: true,
      canScrollLeft: true,
      canScrollRight: false,
    });
  });

  it("translates vertical wheel into horizontal scrollLeft and only preventsDefault when overflowing in-direction", () => {
    const el = { scrollLeft: 0, scrollWidth: 600, clientWidth: 200 };

    // At left edge, scrolling up (left) should NOT preventDefault
    const upAtLeft = { deltaX: 0, deltaY: -80, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, upAtLeft)).toBe(false);
    expect(upAtLeft.preventDefault).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);

    // Scrolling down (right) scrolls horizontally and prevents default
    const downRight = { deltaX: 0, deltaY: 120, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, downRight)).toBe(true);
    expect(downRight.preventDefault).toHaveBeenCalledTimes(1);
    expect(el.scrollLeft).toBe(120);

    // Line-mode deltaY scales cleanly
    const lineDown = { deltaX: 0, deltaY: 5, deltaMode: 1, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, lineDown)).toBe(true);
    expect(lineDown.preventDefault).toHaveBeenCalledTimes(1);
    expect(el.scrollLeft).toBe(240);

    // Clamps to maxScrollLeft (400)
    const bigDown = { deltaX: 0, deltaY: 500, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, bigDown)).toBe(true);
    expect(bigDown.preventDefault).toHaveBeenCalledTimes(1);
    expect(el.scrollLeft).toBe(400);

    // At right edge, scrolling further right should NOT preventDefault
    const downAtRight = { deltaX: 0, deltaY: 60, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, downAtRight)).toBe(false);
    expect(downAtRight.preventDefault).not.toHaveBeenCalled();

    // Horizontal trackpad events (deltaX !== 0) and pinch-zoom (ctrlKey) are not intercepted
    el.scrollLeft = 100;
    const trackpad = { deltaX: 25, deltaY: 40, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, trackpad)).toBe(false);
    expect(trackpad.preventDefault).not.toHaveBeenCalled();

    const pinch = { deltaX: 0, deltaY: 40, ctrlKey: true, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(el, pinch)).toBe(false);
    expect(pinch.preventDefault).not.toHaveBeenCalled();

    // Non-overflowing strip never calls preventDefault or mutates scrollLeft
    const nonOverflow = { scrollLeft: 0, scrollWidth: 200, clientWidth: 200 };
    const wheel = { deltaX: 0, deltaY: 100, preventDefault: vi.fn() };
    expect(handleTabStripWheelEvent(nonOverflow, wheel)).toBe(false);
    expect(wheel.preventDefault).not.toHaveBeenCalled();
    expect(nonOverflow.scrollLeft).toBe(0);
  });

  it("scrolls left/right via scrollBy when available and falls back to clamped scrollLeft", () => {
    const smoothSpy = vi.fn();
    const smoothEl = {
      scrollLeft: 0,
      scrollWidth: 800,
      clientWidth: 300,
      scrollBy: smoothSpy,
    };
    const nextRight = scrollTabStripByDirection(smoothEl, "right");
    expect(nextRight).toBe(210);
    expect(smoothSpy).toHaveBeenCalledWith({ left: 210, behavior: "smooth" });

    const fallbackEl = {
      scrollLeft: 50,
      scrollWidth: 800,
      clientWidth: 300,
    };
    expect(scrollTabStripByDirection(fallbackEl, "left")).toBe(0);
    expect(fallbackEl.scrollLeft).toBe(0);

    expect(scrollTabStripByDirection(fallbackEl, "right")).toBe(210);
    expect(fallbackEl.scrollLeft).toBe(210);
  });

  it("attaches non-passive wheel listener, passive scroll listener, and ResizeObserver with full cleanup", () => {
    const target = createFakeEventTarget();
    const fakeEl = Object.assign(target, {
      scrollLeft: 0,
      scrollWidth: 600,
      clientWidth: 200,
    });

    const roState: { cb: ResizeObserverCallback | null } = { cb: null };
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class FakeResizeObserver implements ResizeObserverLike {
      constructor(cb: ResizeObserverCallback) {
        roState.cb = cb;
      }
      observe(el: Element) {
        observeSpy(el);
      }
      disconnect() {
        disconnectSpy();
      }
    }

    const onOverflowChange = vi.fn();
    const cleanup = attachTabStripObservers(
      fakeEl as unknown as HTMLElement,
      { onOverflowChange },
      FakeResizeObserver
    );

    expect(observeSpy).toHaveBeenCalledWith(fakeEl);
    expect(target.listeners.get("wheel")).toHaveLength(1);
    expect(target.listeners.get("wheel")?.[0]?.options).toEqual({ passive: false });
    expect(target.listeners.get("scroll")).toHaveLength(1);
    expect(target.listeners.get("scroll")?.[0]?.options).toEqual({ passive: true });

    // ResizeObserver triggers overflow refresh
    roState.cb?.([], {} as ResizeObserver);
    expect(onOverflowChange).toHaveBeenCalledTimes(1);

    // Wheel event scrolls horizontally & refreshes overflow
    const wheelEvent = { deltaX: 0, deltaY: 90, preventDefault: vi.fn() };
    target.dispatch("wheel", wheelEvent);
    expect(fakeEl.scrollLeft).toBe(90);
    expect(wheelEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(onOverflowChange).toHaveBeenCalledTimes(2);

    // Scroll event refreshes overflow
    target.dispatch("scroll", {});
    expect(onOverflowChange).toHaveBeenCalledTimes(3);

    // Cleanup disconnects ResizeObserver and removes listeners
    cleanup();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(target.listeners.get("wheel")).toHaveLength(0);
    expect(target.listeners.get("scroll")).toHaveLength(0);
  });

  it("falls back to window resize listener and cleans it up when ResizeObserver is unavailable", () => {
    const target = createFakeEventTarget();
    const fakeWin = createFakeEventTarget();
    const fakeEl = Object.assign(target, {
      scrollLeft: 0,
      scrollWidth: 500,
      clientWidth: 200,
    });
    const onOverflowChange = vi.fn();

    const cleanup = attachTabStripObservers(
      fakeEl as unknown as HTMLElement,
      { onOverflowChange },
      undefined,
      fakeWin as unknown as Window
    );

    expect(fakeWin.listeners.get("resize")).toHaveLength(1);
    fakeWin.dispatch("resize", {});
    expect(onOverflowChange).toHaveBeenCalledTimes(1);

    cleanup();
    expect(fakeWin.listeners.get("resize")).toHaveLength(0);
  });
});

describe("WorkbenchPaneTabBar active tab auto-scroll", () => {
  it("calls scrollIntoView with nearest options when available", () => {
    const scrollIntoView = vi.fn();
    expect(scrollActiveTabIntoView({ scrollIntoView })).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
      inline: "nearest",
    });
  });

  it("guards gracefully when target is missing or scrollIntoView is undefined", () => {
    expect(scrollActiveTabIntoView(null)).toBe(false);
    expect(scrollActiveTabIntoView(undefined)).toBe(false);
    expect(scrollActiveTabIntoView({})).toBe(false);
  });
});

describe("WorkbenchPaneTabBar & All Tabs overflow dropdown rendering and dismissal", () => {
  const basePane: WorkbenchPaneState = {
    id: "primary",
    tabs: [
      ...makeTabs(3),
      {
        id: "session:m-1:agy:s-1",
        kind: "session",
        machineId: "m-1",
        agentType: "agy",
        sessionId: "s-1",
        projectId: "p-1",
        projectName: "Hydra",
        projectPath: "/repo",
        title: "Stale Title",
      },
    ],
    activeTabId: "session:m-1:agy:s-1",
  };

  it("renders div[role=tablist] with min-w-0, slim scrollbar strip, and hides overflow controls when not overflowing", () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkbenchPaneTabBar, {
        pane: basePane,
        currentTab: basePane.tabs[3],
        sessions: [SAMPLE_SESSION],
        isSplit: false,
        isFocused: true,
        isRightmostPane: true,
        rightSidebarOpen: false,
        dragTab: null,
        dropIndicator: null,
        isTabDragEvent: () => false,
        renderTabIcon: () => null,
        onStartTabDrag: () => {},
        onUpdateDropIndicator: () => {},
        onDropTab: () => {},
        onEndTabDrag: () => {},
        onSelectTab: () => {},
        onCloseTab: () => {},
        onSplitRight: () => {},
        onMoveTabToOtherPane: () => {},
        onToggleRightSidebar: () => {},
      })
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('data-pane-tablist="primary"');
    expect(html).toContain("min-w-0");
    expect(html).toContain("tab-strip-scrollbar");
    expect(html).not.toContain("no-scrollbar");
    expect(html).toContain('data-tab-id="inbox"');
    expect(html).toContain("cursor-grab");
    expect(html).toContain('aria-label="Split pane right"');
    expect(html).toContain('aria-label="Toggle File Tree sidebar"');
    expect(html).toContain('data-testid="toggle-files-sidebar-btn"');
    expect(html).not.toContain('aria-label="Scroll tabs left"');
    expect(html).not.toContain('aria-label="Scroll tabs right"');
    expect(html).not.toContain('aria-label="All open tabs"');
    // Tabs must NOT carry native browser `title=` attributes that conflict with rich <Tooltip>
    expect(html).not.toMatch(/role="tab"[^>]*title="/);
  });

  it("renders accessible left/right scroll buttons, edge fades, and All Tabs menu when overflowing", () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkbenchPaneTabBar, {
        pane: basePane,
        currentTab: basePane.tabs[3],
        sessions: [SAMPLE_SESSION],
        isSplit: true,
        isFocused: true,
        isRightmostPane: false,
        rightSidebarOpen: false,
        dragTab: null,
        dropIndicator: null,
        isTabDragEvent: () => false,
        renderTabIcon: () => null,
        onStartTabDrag: () => {},
        onUpdateDropIndicator: () => {},
        onDropTab: () => {},
        onEndTabDrag: () => {},
        onSelectTab: () => {},
        onCloseTab: () => {},
        onSplitRight: () => {},
        onMoveTabToOtherPane: () => {},
        onToggleRightSidebar: () => {},
        initialOverflowState: {
          hasOverflow: true,
          canScrollLeft: false,
          canScrollRight: true,
        },
        initialAllTabsOpen: true,
      })
    );

    expect(html).toContain('aria-label="Scroll tabs left"');
    expect(html).toContain('aria-label="Scroll tabs right"');
    expect(html).toContain('aria-label="All open tabs"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('data-testid="tab-overflow-fade-left"');
    expect(html).toContain('data-testid="tab-overflow-fade-right"');
    expect(html).toContain('role="menu"');
    expect(html).toContain("Open Tabs");
    expect(html).toContain("Live Session Title");
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('aria-label="Move tab to other pane"');
  });

  it("wires select and close callbacks in WorkbenchAllTabsMenu without cross-triggering", () => {
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();

    const tree = WorkbenchAllTabsMenu({
      paneId: "primary",
      tabs: basePane.tabs,
      activeTabId: basePane.activeTabId,
      sessions: [SAMPLE_SESSION],
      renderTabIcon: () => null,
      onSelectTab,
      onCloseTab,
    });

    const menuItems = collectReactElements(
      tree,
      (el) => el.type === "button" && el.props.role === "menuitem"
    );
    expect(menuItems).toHaveLength(4);

    // Click second tab item to select it
    (menuItems[1].props.onClick as () => void)();
    expect(onSelectTab).toHaveBeenCalledWith(basePane.tabs[1].id);
    expect(onCloseTab).not.toHaveBeenCalled();

    // Click close button for live session tab
    const closeButtons = collectReactElements(
      tree,
      (el) =>
        el.type === "button" &&
        typeof el.props["aria-label"] === "string" &&
        (el.props["aria-label"] as string) === "Close Live Session Title"
    );
    expect(closeButtons).toHaveLength(1);
    const stopPropagation = vi.fn();
    (closeButtons[0].props.onClick as (ev: { stopPropagation: () => void }) => void)({
      stopPropagation,
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onCloseTab).toHaveBeenCalledWith("session:m-1:agy:s-1");
    expect(onSelectTab).toHaveBeenCalledTimes(1);
  });

  it("dismisses All Tabs menu on outside pointerdown or Escape and cleans up document listeners", () => {
    const fakeDoc = createFakeEventTarget();
    const insideNode = {} as Node;
    const outsideNode = {} as Node;
    const container = {
      contains: (node: Node | null) => node === insideNode,
    };

    const onDismiss = vi.fn();
    const onKeyDownExtra = vi.fn();

    const cleanup = attachPopoverDismissListeners(
      container,
      onDismiss,
      onKeyDownExtra,
      fakeDoc as unknown as Document
    );

    expect(fakeDoc.listeners.get("pointerdown")).toHaveLength(1);
    expect(fakeDoc.listeners.get("keydown")).toHaveLength(1);

    // Click inside does NOT dismiss
    fakeDoc.dispatch("pointerdown", { target: insideNode });
    expect(onDismiss).not.toHaveBeenCalled();

    // Click outside dismisses with "outside"
    fakeDoc.dispatch("pointerdown", { target: outsideNode });
    expect(onDismiss).toHaveBeenCalledWith("outside");

    // Non-Escape key forwards to onKeyDownExtra
    const arrowEv = { key: "ArrowDown", preventDefault: vi.fn() };
    fakeDoc.dispatch("keydown", arrowEv);
    expect(onKeyDownExtra).toHaveBeenCalledWith(arrowEv);

    // Escape calls preventDefault and dismisses with "escape"
    const escEv = { key: "Escape", preventDefault: vi.fn() };
    fakeDoc.dispatch("keydown", escEv);
    expect(escEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith("escape");

    // Cleanup removes listeners cleanly
    cleanup();
    expect(fakeDoc.listeners.get("pointerdown")).toHaveLength(0);
    expect(fakeDoc.listeners.get("keydown")).toHaveLength(0);
  });
});

describe("WorkbenchPaneTabBar rich tab hover tooltip builder & card", () => {
  const machines: MachineInfo[] = [
    {
      machine_id: "m-online",
      name: "mac-studio",
      os: "darwin",
      mode: "control",
      online: true,
      last_seen_at: 1796220000,
    },
    {
      machine_id: "m-ro",
      name: "prod-bastion",
      os: "linux",
      mode: "readonly",
      online: true,
      last_seen_at: 1796220000,
    },
    {
      machine_id: "m-offline",
      name: "gpu-worker",
      os: "linux",
      mode: "control",
      online: false,
      last_seen_at: 1796210000,
    },
  ];

  it("builds complete tooltip data for all 7 WorkbenchTab kinds across Online, Read-Only, and Offline machines", () => {
    const sessionTab: WorkbenchTab = {
      id: "session:m-online:agy:s-1",
      kind: "session",
      machineId: "m-online",
      agentType: "agy",
      sessionId: "s-1",
      projectId: "p-1",
      projectName: "Hydra",
      projectPath: "/Users/dev/codes/Hydra",
      title: "Fallback Title",
    };
    const liveSession: SessionSummary = {
      ...SAMPLE_SESSION,
      machine_id: "m-online",
      title: "Implement rich hover tooltips for all workbench tabs",
    };
    const sessionData = buildWorkbenchTabTooltipData(sessionTab, [liveSession], machines, "en");
    expect(sessionData).toMatchObject({
      kind: "session",
      title: "Implement rich hover tooltips for all workbench tabs",
      machineName: "mac-studio",
      machineOs: "darwin",
      machineStatus: "online",
      machineStatusLabel: "Online",
      agentType: "agy",
      projectPath: "/Users/dev/codes/Hydra",
      dragHint: "Drag to reorder or move between panes",
    });

    const projectTab: WorkbenchTab = {
      id: "project:m-ro:p-2",
      kind: "project",
      machineId: "m-ro",
      projectId: "p-2",
      projectName: "infra-deploy",
      projectPath: "/srv/infra-deploy",
      title: "infra-deploy",
    };
    const projectData = buildWorkbenchTabTooltipData(projectTab, [], machines, "en");
    expect(projectData).toMatchObject({
      kind: "project",
      title: "infra-deploy",
      machineName: "prod-bastion",
      machineStatus: "readonly",
      machineStatusLabel: "Read-Only",
      projectPath: "/srv/infra-deploy",
    });

    const fileTabWithRange: WorkbenchTab = {
      id: "file:m-offline:/opt/ml:src/train.py",
      kind: "file",
      machineId: "m-offline",
      projectPath: "/opt/ml",
      projectName: "ml",
      filePath: "src/train.py",
      highlightStart: 42,
      highlightEnd: 58,
      title: "train.py",
    };
    const fileData = buildWorkbenchTabTooltipData(fileTabWithRange, [], machines, "en");
    expect(fileData).toMatchObject({
      kind: "file",
      title: "train.py",
      machineName: "gpu-worker",
      machineStatus: "offline",
      machineStatusLabel: "Offline",
      filePath: "src/train.py:L42-L58",
      projectPath: "/opt/ml",
    });

    const diffTab: WorkbenchTab = {
      id: "diff:m-online:/Users/dev/codes/Hydra",
      kind: "diff",
      machineId: "m-online",
      projectPath: "/Users/dev/codes/Hydra",
      projectName: "Hydra",
      title: "Diff: Hydra",
    };
    const diffData = buildWorkbenchTabTooltipData(diffTab, [], machines, "zh-CN");
    expect(diffData).toMatchObject({
      kind: "diff",
      title: "变更：Hydra",
      machineName: "mac-studio",
      machineStatus: "online",
      machineStatusLabel: "在线",
      projectPath: "/Users/dev/codes/Hydra",
      dragHint: "拖拽排序或跨分屏移动",
    });

    const inboxData = buildWorkbenchTabTooltipData(
      { id: "inbox", kind: "inbox", title: "Inbox" },
      [],
      machines,
      "en"
    );
    expect(inboxData).toMatchObject({
      kind: "inbox",
      title: "Inbox",
      subtitle: "Human sessions needing attention",
    });

    const tasksData = buildWorkbenchTabTooltipData(
      { id: "tasks", kind: "tasks", title: "Workflow" },
      [],
      machines,
      "en"
    );
    expect(tasksData).toMatchObject({
      kind: "tasks",
      title: "Workflow",
      subtitle: "Task-driven bot pipelines",
    });

    const coworkersData = buildWorkbenchTabTooltipData(
      { id: "coworkers", kind: "coworkers", title: "Coworkers" },
      [],
      machines,
      "zh-CN"
    );
    expect(coworkersData).toMatchObject({
      kind: "coworkers",
      title: "AI 同事",
      subtitle: "自主 AI 同事与协作室",
    });
  });

  it("renders WorkbenchTabTooltipCard with semantic theme tokens and full context metadata", () => {
    const data = buildWorkbenchTabTooltipData(
      {
        id: "session:m-ro:codex:s-9",
        kind: "session",
        machineId: "m-ro",
        agentType: "codex",
        sessionId: "s-9",
        projectId: "p-9",
        projectName: "Hydra",
        projectPath: "/srv/Hydra",
        title: "Audit security boundaries",
      },
      [],
      machines,
      "en"
    );
    const html = renderToStaticMarkup(
      React.createElement(WorkbenchTabTooltipCard, { data, locale: "en" })
    );
    expect(html).toContain('data-testid="workbench-tab-tooltip-card"');
    expect(html).toContain("Audit security boundaries");
    expect(html).toContain("prod-bastion");
    expect(html).toContain("Read-Only");
    expect(html).toContain("codex");
    expect(html).toContain("/srv/Hydra");
    expect(html).toContain("Drag to reorder or move between panes");
    expect(html).not.toMatch(/\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone)-\d{2,3}\b/);
  });

  it("renders always-visible machine names directly on per-machine Inbox, Coworkers, and Tasks tabs (without hover) and in All Tabs menu & tooltip", () => {
    const perMachineTabs: WorkbenchTab[] = [
      { id: "inbox:m-online", kind: "inbox", machineId: "m-online", machineName: "Fallback-A", title: "Inbox" },
      { id: "coworkers:m-online", kind: "coworkers", machineId: "m-online", machineName: "Fallback-A", title: "Coworkers" },
      { id: "coworkers:m-ro", kind: "coworkers", machineId: "m-ro", machineName: "Fallback-B", title: "Coworkers" },
      { id: "tasks:m-offline", kind: "tasks", machineId: "m-offline", machineName: "Offline-Fallback", title: "Workflow" },
    ];
    const pane: WorkbenchPaneState = {
      id: "primary",
      tabs: perMachineTabs,
      activeTabId: "coworkers:m-online",
    };

    const tabBarHtml = renderToStaticMarkup(
      React.createElement(WorkbenchPaneTabBar, {
        pane,
        currentTab: perMachineTabs[1]!,
        sessions: [],
        machines,
        isSplit: false,
        isFocused: true,
        isRightmostPane: true,
        rightSidebarOpen: false,
        dragTab: null,
        dropIndicator: null,
        isTabDragEvent: () => false,
        renderTabIcon: () => null,
        onStartTabDrag: vi.fn(),
        onUpdateDropIndicator: vi.fn(),
        onDropTab: vi.fn(),
        onEndTabDrag: vi.fn(),
        onSelectTab: vi.fn(),
        onCloseTab: vi.fn(),
        onSplitRight: vi.fn(),
        onMoveTabToOtherPane: vi.fn(),
        onToggleRightSidebar: vi.fn(),
      })
    );

    // Live machine names appear directly on the rendered tabs (no hover required)
    expect((tabBarHtml.match(/data-testid="tab-machine-name"/g) ?? []).length).toBe(4);
    expect(tabBarHtml).toContain("mac-studio");
    expect(tabBarHtml).toContain("prod-bastion");
    expect(tabBarHtml).toContain("gpu-worker");
    // Falls back to tab.machineName when machine is not yet in live list
    const fallbackMenuHtml = renderToStaticMarkup(
      React.createElement(WorkbenchAllTabsMenu, {
        paneId: "primary",
        tabs: [
          {
            id: "coworkers:m-pending",
            kind: "coworkers",
            machineId: "m-pending",
            machineName: "Cached-Host",
            title: "Coworkers",
          },
        ],
        activeTabId: "coworkers:m-pending",
        sessions: [],
        machines,
        renderTabIcon: () => null,
        onSelectTab: vi.fn(),
        onCloseTab: vi.fn(),
      })
    );
    expect(fallbackMenuHtml).toContain('data-testid="tab-menu-machine-name"');
    expect(fallbackMenuHtml).toContain("Cached-Host");

    // Tooltip metadata for per-machine section tab includes live machine name & status
    const scopedTooltip = buildWorkbenchTabTooltipData(perMachineTabs[2]!, [], machines, "en");
    expect(scopedTooltip).toMatchObject({
      kind: "coworkers",
      title: "Coworkers",
      machineName: "prod-bastion",
      machineStatus: "readonly",
      machineStatusLabel: "Read-Only",
    });
  });
});
