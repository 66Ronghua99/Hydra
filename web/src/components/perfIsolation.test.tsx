import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventWorkroomMessage,
  type ContentMessage,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { DesktopSidebar } from "./DesktopSidebar.js";
import { FileViewerContent } from "./FileViewerContent.js";
import { FileViewerModal } from "./FileViewerModal.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { MathExpression } from "./MathExpression.js";
import { MermaidBlock } from "./MermaidBlock.js";
import { RightFileTreeSidebar } from "./RightFileTreeSidebar.js";
import { TurnJumpRail } from "./TurnJumpRail.js";
import { WorkbenchPaneTabBar } from "./WorkbenchPaneTabBar.js";
import { WorkbenchTabContent } from "./WorkbenchTabContent.js";
import { SessionChatHeader } from "./chat/SessionChatHeader.js";
import { LiveStreamTail, SessionMessageList } from "./chat/SessionMessageList.js";
import { useSessionScrollNavigation } from "./chat/useSessionScrollNavigation.js";
import { RoomFeedBanners } from "./coworkers/RoomFeedBanners.js";
import { RoomFeedMessageCard } from "./coworkers/RoomFeedMessageCard.js";
import { RoomFeedPanel } from "./coworkers/RoomFeedPanel.js";
import { useRoomFeedScrollNavigation } from "./coworkers/useRoomFeedScrollNavigation.js";
import {
  WorkroomRightRail,
  computeMemberUnreadCount,
  computeWorkroomUnreadCountsByMember,
} from "./coworkers/WorkroomRightRail.js";
import { appendUniqueWorkroomMessage } from "../lib/workroomState.js";
import { mergeWorkroomMessages } from "../hooks/coworkersDataHelpers.js";
import { useCoworkersData } from "../hooks/useCoworkersData.js";
import { CoworkersView } from "../views/CoworkersView.js";
import { SessionChatView } from "../views/SessionChatView.js";
import { TabVisibilityContext } from "../workbench/tabVisibilityContext.js";
import {
  MAX_KEEP_ALIVE_TABS_PER_PANE,
  closeWorkbenchTabsForRemovedMachines,
  createInitialWorkbenchState,
  diffTab,
  fileTab,
  isKeepAliveEligibleTab,
  openWorkbenchTab,
  reconcileKeepAliveTabIds,
} from "../workbench/workbenchState.js";
import { executeSessionTeardown } from "../App.js";
import {
  MAX_MOBILE_KEEP_ALIVE_SESSIONS,
  pruneMobileKeepAliveSessions,
  reconcileMobileKeepAliveSessions,
} from "../hooks/useAppNavigation.js";
import { clearAllRuntimeMemoryCaches, clearMachineRuntimeMemoryCaches } from "../cache/cacheLifecycle.js";
import { fileBlobCache } from "../cache/fileBlobCache.js";
import { sessionMessagesCache } from "../cache/sessionMessagesCache.js";
import { workroomCache } from "../cache/workroomCache.js";

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
  tabVisible: true,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: () => ({
    getTotalSize: () => 0,
    getVirtualItems: () => [],
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  const useReducer = ((reducer: (s: unknown, a: unknown) => unknown, init: unknown, initFn?: (i: unknown) => unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(initFn ? initFn(init) : init);
    }
    const dispatch = (action: unknown) => {
      hookHarness.slots[idx] = reducer(hookHarness.slots[idx], action);
    };
    return [hookHarness.slots[idx], dispatch];
  }) as unknown as typeof actual.useReducer;
  const useContext = ((ctx: unknown) => {
    if (ctx === TabVisibilityContext) {
      return hookHarness.tabVisible;
    }
    return (ctx as { _currentValue?: unknown })?._currentValue;
  }) as unknown as typeof actual.useContext;
  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useReducer,
      useRef,
      useMemo,
      useCallback,
      useEffect,
      useLayoutEffect: useEffect,
      useContext,
    },
    useState,
    useReducer,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
    useContext,
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHarness<T>(fn: () => T): T {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = fn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function resetHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
  hookHarness.tabVisible = true;
}

function findElements(
  node: React.ReactNode,
  pred: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (!React.isValidElement(n)) return;
    const el = n as React.ReactElement<Record<string, unknown>>;
    if (pred(el)) out.push(el);
    walk(el.props.children as React.ReactNode);
  };
  walk(node);
  return out;
}

afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
});

const REACT_MEMO_SYMBOL = Symbol.for("react.memo");

function isMemoComponent(comp: unknown): boolean {
  return (
    typeof comp === "object" &&
    comp !== null &&
    (comp as { $$typeof?: symbol }).$$typeof === REACT_MEMO_SYMBOL
  );
}

function makeWorkroomMessage(id: number, over: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id,
    room_id: "rm-1",
    sender_type: "coworker",
    sender_id: "swarm",
    recipients: ["zerg"],
    kind: "message",
    body_md: `Message #${id}`,
    created_at: 1_700_000_000 + id,
    ...over,
  };
}

function makeMember(coworkerId: string, lastReadMsgId: number): WorkroomMember {
  return {
    room_id: "rm-1",
    coworker_id: coworkerId,
    display_name: coworkerId,
    scope_root: "/workspace/proj",
    status: "idle",
    consecutive_failures: 0,
    last_read_msg_id: lastReadMsgId,
    joined_at: 1_700_000_000,
    last_active_at: 1_700_000_000,
  };
}

function makeRoom(members: WorkroomMember[]): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Perf Room",
    status: "active",
    workspaces: [
      {
        id: "actrls",
        label: "ACtrls",
        path: "/workspace/proj",
        access: "rw",
        is_primary: true,
      },
    ],
    members,
    unread_count: 0,
    message_count: 0,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    lead_coworker_id: "xqc",
    goal: "Perf",
    pinned_rules: "",
  } as unknown as WorkroomSummary;
}

describe("PR-F1 React.memo isolation boundaries", () => {
  it("wraps all heavy feed, chat, markdown, and workbench components in React.memo", () => {
    const components = [
      ["MarkdownContent", MarkdownContent],
      ["MathExpression", MathExpression],
      ["MermaidBlock", MermaidBlock],
      ["RoomFeedMessageCard", RoomFeedMessageCard],
      ["RoomFeedBanners", RoomFeedBanners],
      ["RoomFeedPanel", RoomFeedPanel],
      ["WorkroomRightRail", WorkroomRightRail],
      ["SessionMessageList", SessionMessageList],
      ["SessionChatHeader", SessionChatHeader],
      ["LiveStreamTail", LiveStreamTail],
      ["TurnJumpRail", TurnJumpRail],
      ["SessionChatView", SessionChatView],
      ["CoworkersView", CoworkersView],
      ["WorkbenchTabContent", WorkbenchTabContent],
      ["WorkbenchPaneTabBar", WorkbenchPaneTabBar],
      ["DesktopSidebar", DesktopSidebar],
      ["RightFileTreeSidebar", RightFileTreeSidebar],
    ] as const;

    for (const [name, comp] of components) {
      expect(isMemoComponent(comp), `${name} must be wrapped in React.memo`).toBe(true);
    }
  });
});

describe("reconcileKeepAliveTabIds (bounded per-pane LRU keep-alive)", () => {
  it("caps heavy stateful tabs (coworkers/session/file/diff) at MAX_KEEP_ALIVE_TABS_PER_PANE (6), promotes active, and evicts closed tabs", () => {
    expect(MAX_KEEP_ALIVE_TABS_PER_PANE).toBe(6);
    const tabs = [
      { id: "coworkers", kind: "coworkers" as const },
      { id: "s1", kind: "session" as const },
      { id: "s2", kind: "session" as const },
      { id: "f1", kind: "file" as const },
      { id: "f2", kind: "file" as const },
      { id: "d1", kind: "diff" as const },
      { id: "s3", kind: "session" as const },
    ];

    let keep = reconcileKeepAliveTabIds([], tabs, "coworkers");
    expect(keep).toEqual(["coworkers"]);

    keep = reconcileKeepAliveTabIds(keep, tabs, "s1");
    keep = reconcileKeepAliveTabIds(keep, tabs, "s2");
    keep = reconcileKeepAliveTabIds(keep, tabs, "f1");
    keep = reconcileKeepAliveTabIds(keep, tabs, "f2");
    keep = reconcileKeepAliveTabIds(keep, tabs, "d1");
    expect(keep).toEqual(["coworkers", "s1", "s2", "f1", "f2", "d1"]);

    // Activating coworkers promotes it to MRU so s1 becomes LRU.
    keep = reconcileKeepAliveTabIds(keep, tabs, "coworkers");
    expect(keep).toEqual(["s1", "s2", "f1", "f2", "d1", "coworkers"]);

    // Adding s3 evicts LRU (s1).
    keep = reconcileKeepAliveTabIds(keep, tabs, "s3");
    expect(keep).toEqual(["s2", "f1", "f2", "d1", "coworkers", "s3"]);

    // No-op update returns the exact same array reference.
    const sameRef = reconcileKeepAliveTabIds(keep, tabs, "s3");
    expect(sameRef).toBe(keep);

    // Closing f1 immediately removes it from the keep-alive set.
    const afterClose = reconcileKeepAliveTabIds(
      keep,
      tabs.filter((t) => t.id !== "f1"),
      "s3"
    );
    expect(afterClose).toEqual(["s2", "f2", "d1", "coworkers", "s3"]);
  });

  it("unmounts lightweight tabs (inbox/project/tasks) immediately on deactivation while keeping coworkers/session/file/diff alive", () => {
    expect(isKeepAliveEligibleTab({ kind: "coworkers" })).toBe(true);
    expect(isKeepAliveEligibleTab({ kind: "session" })).toBe(true);
    expect(isKeepAliveEligibleTab({ kind: "file" })).toBe(true);
    expect(isKeepAliveEligibleTab({ kind: "diff" })).toBe(true);
    expect(isKeepAliveEligibleTab({ kind: "inbox" })).toBe(false);
    expect(isKeepAliveEligibleTab({ kind: "project" })).toBe(false);
    expect(isKeepAliveEligibleTab({ kind: "tasks" })).toBe(false);

    const mixedTabs = [
      { id: "inbox", kind: "inbox" as const },
      { id: "project:p1", kind: "project" as const },
      { id: "file:f1", kind: "file" as const },
      { id: "diff:d1", kind: "diff" as const },
      { id: "tasks", kind: "tasks" as const },
      { id: "coworkers", kind: "coworkers" as const },
      { id: "s1", kind: "session" as const },
    ];

    // Active inbox tab mounts when active...
    let keep = reconcileKeepAliveTabIds([], mixedTabs, "inbox");
    expect(keep).toEqual(["inbox"]);

    // ...and unmounts immediately when switching to session s1 (prevents duplicate DOM previews).
    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "s1");
    expect(keep).toEqual(["s1"]);

    // Switching through project -> file -> diff -> tasks -> coworkers:
    // s1, file:f1, diff:d1 stay alive; inbox/project/tasks unmount on deactivation.
    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "project:p1");
    expect(keep).toEqual(["s1", "project:p1"]);

    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "file:f1");
    expect(keep).toEqual(["s1", "file:f1"]);

    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "diff:d1");
    expect(keep).toEqual(["s1", "file:f1", "diff:d1"]);

    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "tasks");
    expect(keep).toEqual(["s1", "file:f1", "diff:d1", "tasks"]);

    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "coworkers");
    expect(keep).toEqual(["s1", "file:f1", "diff:d1", "coworkers"]);

    // Switching back to inbox keeps s1/file/diff/coworkers alive while mounting inbox as active.
    keep = reconcileKeepAliveTabIds(keep, mixedTabs, "inbox");
    expect(keep).toEqual(["s1", "file:f1", "diff:d1", "coworkers", "inbox"]);
  });

  it("closes all keep-alive tabs for revoked machines and enforces Mobile LRU session keep-alive + logout cache purge", async () => {
    let wb = createInitialWorkbenchState();
    wb = openWorkbenchTab(
      wb,
      fileTab({ machineId: "m1", projectPath: "/repo", projectName: "Repo", filePath: "a.pdf" })
    );
    wb = openWorkbenchTab(
      wb,
      diffTab({ machineId: "m2", projectPath: "/repo2", projectName: "Repo2" })
    );
    const prunedWb = closeWorkbenchTabsForRemovedMachines(wb, new Set(["m1"]));
    expect(prunedWb.panes[0]?.tabs.some((t) => "machineId" in t && t.machineId === "m1")).toBe(false);
    expect(prunedWb.panes[0]?.tabs.some((t) => "machineId" in t && t.machineId === "m2")).toBe(true);

    // Split-pane regression (#843 Must Fix #2): primary has ONLY 1 m1 tab and secondary ALSO has m1 tabs.
    // Closing primary's last tab collapses split and promotes secondary -> primary; ALL m1 tabs must be removed!
    const m1FilePrimary = fileTab({
      machineId: "m1",
      projectPath: "/repo",
      projectName: "Repo",
      filePath: "primary.pdf",
    });
    const m1FileSecondary = fileTab({
      machineId: "m1",
      projectPath: "/repo",
      projectName: "Repo",
      filePath: "secondary.pdf",
    });
    const m1DiffSecondary = diffTab({
      machineId: "m1",
      projectPath: "/repo",
      projectName: "Repo",
    });
    const splitWb = {
      ...createInitialWorkbenchState(),
      panes: [
        { id: "primary" as const, tabs: [m1FilePrimary], activeTabId: m1FilePrimary.id },
        {
          id: "secondary" as const,
          tabs: [m1FileSecondary, m1DiffSecondary],
          activeTabId: m1FileSecondary.id,
        },
      ],
      activePaneId: "primary" as const,
    };
    const prunedSplit = closeWorkbenchTabsForRemovedMachines(splitWb, new Set(["m1"]));
    expect(prunedSplit.panes).toHaveLength(1);
    expect(
      prunedSplit.panes.some((p) =>
        p.tabs.some((t) => "machineId" in t && t.machineId === "m1")
      )
    ).toBe(false);
    expect(prunedSplit.panes[0]?.tabs[0]?.kind).toBe("inbox");

    // Mobile keep-alive sessions LRU cap = 2 and machine pruning
    expect(MAX_MOBILE_KEEP_ALIVE_SESSIONS).toBe(2);
    let mobileKeys = reconcileMobileKeepAliveSessions([], "m1:agy:s1");
    mobileKeys = reconcileMobileKeepAliveSessions(mobileKeys, "m1:agy:s2");
    expect(mobileKeys).toEqual(["m1:agy:s1", "m1:agy:s2"]);
    // Returning to list (null) retains both recent sessions for 0ms reopen
    expect(reconcileMobileKeepAliveSessions(mobileKeys, null)).toBe(mobileKeys);
    // Opening a 3rd evicts LRU (s1)
    mobileKeys = reconcileMobileKeepAliveSessions(mobileKeys, "m2:codex:s3");
    expect(mobileKeys).toEqual(["m1:agy:s2", "m2:codex:s3"]);
    expect(pruneMobileKeepAliveSessions(mobileKeys, new Set(["m2"]))).toEqual(["m2:codex:s3"]);

    // executeSessionTeardown clears all runtime RAM caches & force-revokes pinned blob URLs
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      fileBlobCache.setFile("m1\0/repo\0spec.pdf", {
        machineId: "m1",
        data: { path: "spec.pdf", content: "", encoding: "base64", mime_type: "application/pdf", size: 10, truncated: false },
        blobUrl: "blob:teardown-pinned",
      });
      fileBlobCache.pinBlobUrl("blob:teardown-pinned", "m1");
      sessionMessagesCache.setSessionMessages("m1:agy:s1", [
        { seq: 1, role: "user", markdown: "hi", timestamp: 1, origin: "remote" },
      ]);
      workroomCache.setLastSelectedWorkroom("m1", "wr-1");

      await executeSessionTeardown(
        {
          resetFleetSync: vi.fn(),
          resetTaskNotifications: vi.fn(),
          clearLocalSessionState: vi.fn(),
          logout: vi.fn(async () => {}),
          clearCachedSnapshot: vi.fn(async () => {}),
          lockVault: vi.fn(async () => {}),
        },
        { callServerLogout: false, clearPersistedVault: false }
      );

      expect(fileBlobCache.fileCacheSize).toBe(0);
      expect(sessionMessagesCache.sessionCacheSize).toBe(0);
      expect(workroomCache.lastSelectedWorkroomSize).toBe(0);
      expect(revoked).toContain("blob:teardown-pinned");
    } finally {
      URL.revokeObjectURL = origRevoke;
      clearAllRuntimeMemoryCaches();
    }
  });
});

describe("appendUniqueWorkroomMessage & mergeWorkroomMessages O(1) fast paths", () => {
  it("appends strictly increasing messages in O(1), binary-inserts out-of-order, and preserves prev ref on duplicates", () => {
    let list: WorkroomMessage[] = [];
    for (let i = 1; i <= 10; i++) {
      list = appendUniqueWorkroomMessage(list, makeWorkroomMessage(i * 2));
    }
    expect(list.map((m) => m.id)).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);

    // Duplicate at tail or middle returns exact previous reference.
    expect(appendUniqueWorkroomMessage(list, makeWorkroomMessage(20))).toBe(list);
    expect(appendUniqueWorkroomMessage(list, makeWorkroomMessage(6))).toBe(list);

    // Out-of-order insertion preserves sorted id order.
    const inserted = appendUniqueWorkroomMessage(list, makeWorkroomMessage(7));
    expect(inserted.map((m) => m.id)).toEqual([2, 4, 6, 7, 8, 10, 12, 14, 16, 18, 20]);

    // Empty merge returns exact previous reference.
    expect(mergeWorkroomMessages(inserted, [])).toBe(inserted);
  });
});

describe("computeWorkroomUnreadCountsByMember (O(N) single-pass unread map)", () => {
  it("matches computeMemberUnreadCount identically across all members and edge cases", () => {
    const members: WorkroomMember[] = [
      makeMember("swarm", 0),
      makeMember("zerg", 3),
      makeMember("aegis", 5),
      makeMember("buzzkill", 10),
    ];
    const room = makeRoom(members);

    const messages: WorkroomMessage[] = [
      makeWorkroomMessage(1, { sender_id: "xqc", recipients: ["all"] }),
      makeWorkroomMessage(2, { sender_id: "swarm", recipients: ["zerg", "aegis"] }),
      makeWorkroomMessage(3, { sender_id: "xqc", recipients: ["zerg"] }),
      makeWorkroomMessage(4, { sender_id: "zerg", recipients: ["swarm", "zerg"] }),
      makeWorkroomMessage(5, { sender_id: "xqc", recipients: ["aegis", "zerg"] }),
      makeWorkroomMessage(6, { sender_id: "owner", sender_type: "owner", recipients: ["all"] }),
      makeWorkroomMessage(7, { sender_id: "xqc", recipients: ["swarm"] }),
      makeWorkroomMessage(8, { sender_id: "aegis", recipients: ["zerg", "buzzkill"] }),
    ];

    const map = computeWorkroomUnreadCountsByMember(room, messages);
    for (const member of members) {
      expect(map.get(member.coworker_id)).toBe(computeMemberUnreadCount(room, member, messages));
    }
    expect(map.get("swarm")).toBe(4);
    expect(map.get("zerg")).toBe(3);
    expect(map.get("aegis")).toBe(1);
    expect(map.get("buzzkill")).toBe(0);
  });
});

describe("Keep-Alive TabVisibilityContext isolation (P1 regressions)", () => {
  it("detaches TurnJumpRail global Escape listener on tab hide without leaking or hijacking focus", () => {
    const windowKeydown = new Set<(e: KeyboardEvent) => void>();
    const docListeners = new Map<string, Set<(...args: unknown[]) => void>>();

    vi.stubGlobal("window", {
      addEventListener: (ev: string, cb: (e: KeyboardEvent) => void) => {
        if (ev === "keydown") windowKeydown.add(cb);
      },
      removeEventListener: (ev: string, cb: (e: KeyboardEvent) => void) => {
        if (ev === "keydown") windowKeydown.delete(cb);
      },
    });
    vi.stubGlobal("document", {
      addEventListener: (ev: string, cb: (...args: unknown[]) => void) => {
        const set = docListeners.get(ev) ?? new Set();
        set.add(cb);
        docListeners.set(ev, set);
      },
      removeEventListener: (ev: string, cb: (...args: unknown[]) => void) => {
        docListeners.get(ev)?.delete(cb);
      },
    });

    const turns = [
      { index: 1, seq: 1, preview: "Turn 1", timestamp: 1, hasCheckpoint: false },
      { index: 2, seq: 3, preview: "Turn 2", timestamp: 2, hasCheckpoint: false },
    ];
    const TurnJumpRailFn = (
      TurnJumpRail as unknown as {
        type: (p: Parameters<typeof TurnJumpRail>[0]) => React.ReactNode;
      }
    ).type;
    const renderRail = () =>
      renderHarness(() =>
        TurnJumpRailFn({
          turns,
          activeTurnSeq: 3,
          onJumpToTurn: () => {},
          onJumpTop: () => {},
          onJumpBottom: () => {},
        })
      );

    // 1. Visible tab: open TurnJumpRail dialog -> global keydown listener attached.
    hookHarness.tabVisible = true;
    let tree = renderRail();
    const triggerBtn = findElements(
      tree,
      (el) => el.type === "button" && typeof el.props.onClick === "function"
    )[0]!;
    const triggerFocus = vi.fn();
    // Attach mock trigger ref (slot 2 is triggerRef in TurnJumpRail).
    const refSlots = hookHarness.slots.filter(
      (s): s is { current: unknown } => typeof s === "object" && s !== null && "current" in s
    );
    // refSlots[1] is triggerRef
    refSlots[1]!.current = { focus: triggerFocus };

    (triggerBtn.props.onClick as () => void)();
    tree = renderRail();
    expect(findElements(tree, (el) => el.props.role === "dialog")).toHaveLength(1);
    expect(windowKeydown.size).toBe(1);

    // 2. Switch to another tab (hidden keep-alive): dialog closes, global Escape listener is removed,
    //    and triggerRef.focus() is NEVER called (zero focus hijack into hidden tab).
    hookHarness.tabVisible = false;
    tree = renderRail();
    tree = renderRail();
    expect(findElements(tree, (el) => el.props.role === "dialog")).toHaveLength(0);
    expect(windowKeydown.size).toBe(0);
    expect(triggerFocus).not.toHaveBeenCalled();

    // Pressing Escape in the newly visible tab invokes zero hidden-tab listeners.
    for (const cb of windowKeydown) {
      cb({ key: "Escape" } as KeyboardEvent);
    }
    expect(triggerFocus).not.toHaveBeenCalled();
  });

  it("preserves sticky bottom while keep-alive Session and Workroom tabs are hidden and restores via rAF on return", () => {
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(performance.now()));
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    // --- Session scroll navigation ---
    const initialMsgs: ContentMessage[] = [
      { seq: 1, role: "user", markdown: "q1", timestamp: 1, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "a1", timestamp: 2, origin: "local" },
    ];
    const el = {
      scrollHeight: 1200,
      scrollTop: 0,
      clientHeight: 400,
      scrollTo: vi.fn((opts: { top: number }) => {
        el.scrollTop = opts.top;
      }),
      getBoundingClientRect: () => ({ top: 0, bottom: 400 } as DOMRect),
    };

    hookHarness.tabVisible = true;
    let nav = renderHarness(() => {
      const res = useSessionScrollNavigation({
        sessionKey: "m1:agy:s1",
        locale: "en",
        messageState: { key: "m1:agy:s1", list: initialMsgs },
        messages: initialMsgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      });
      res.scrollContainerRef.current = el as unknown as HTMLDivElement;
      return res;
    });
    // Re-run once container ref is populated so initial scroll completes.
    nav = renderHarness(() =>
      useSessionScrollNavigation({
        sessionKey: "m1:agy:s1",
        locale: "en",
        messageState: { key: "m1:agy:s1", list: initialMsgs },
        messages: initialMsgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      })
    );
    expect(el.scrollTop).toBe(1200);

    // Hide tab (display: none zeros scrollHeight/clientHeight) and receive new background messages.
    hookHarness.tabVisible = false;
    el.scrollHeight = 0;
    el.clientHeight = 0;
    const moreMsgs: ContentMessage[] = [
      ...initialMsgs,
      { seq: 3, role: "user", markdown: "q2", timestamp: 3, origin: "remote" },
      { seq: 4, role: "assistant", markdown: "a2", timestamp: 4, origin: "local" },
    ];
    nav = renderHarness(() =>
      useSessionScrollNavigation({
        sessionKey: "m1:agy:s1",
        locale: "en",
        messageState: { key: "m1:agy:s1", list: moreMsgs },
        messages: moreMsgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      })
    );
    // Must NOT clobber scrollTop with 0 while hidden.
    expect(el.scrollTop).toBe(1200);
    expect(nav.showJumpLatest).toBe(false);

    // Return tab to visible (layout restores scrollHeight = 1800) -> rAF snaps instantly to bottom!
    hookHarness.tabVisible = true;
    el.scrollHeight = 1800;
    el.clientHeight = 400;
    nav = renderHarness(() =>
      useSessionScrollNavigation({
        sessionKey: "m1:agy:s1",
        locale: "en",
        messageState: { key: "m1:agy:s1", list: moreMsgs },
        messages: moreMsgs,
        visibleOptimisticUserMsgs: [],
        displayTail: [],
      })
    );
    expect(rafQueue.length).toBeGreaterThanOrEqual(1);
    while (rafQueue.length > 0) rafQueue.shift()?.();
    expect(el.scrollTop).toBe(1800);

    // --- Workroom feed scroll navigation ---
    resetHarness();
    const roomEl = {
      scrollHeight: 1500,
      scrollTop: 0,
      clientHeight: 500,
      scrollTo: vi.fn((opts: { top: number }) => {
        roomEl.scrollTop = opts.top;
      }),
      getBoundingClientRect: () => ({ top: 0, bottom: 500 } as DOMRect),
    };
    const rmMsgs1 = [makeWorkroomMessage(1), makeWorkroomMessage(2)];
    hookHarness.tabVisible = true;
    renderHarness(() => {
      const res = useRoomFeedScrollNavigation({
        roomId: "rm-1",
        messages: rmMsgs1,
        loadingMore: false,
      });
      res.timelineRef.current = roomEl as unknown as HTMLDivElement;
      return res;
    });
    renderHarness(() =>
      useRoomFeedScrollNavigation({
        roomId: "rm-1",
        messages: rmMsgs1,
        loadingMore: false,
      })
    );
    expect(roomEl.scrollTop).toBe(1500);

    // Hide Workroom tab -> zeroed display:none geometry must not overwrite scrollTop.
    hookHarness.tabVisible = false;
    roomEl.scrollHeight = 0;
    roomEl.clientHeight = 0;
    const rmMsgs2 = [...rmMsgs1, makeWorkroomMessage(3)];
    renderHarness(() =>
      useRoomFeedScrollNavigation({
        roomId: "rm-1",
        messages: rmMsgs2,
        loadingMore: false,
      })
    );
    expect(roomEl.scrollTop).toBe(1500);

    // Return visible -> rAF snaps instantly to updated bottom (2100).
    hookHarness.tabVisible = true;
    roomEl.scrollHeight = 2100;
    roomEl.clientHeight = 500;
    renderHarness(() =>
      useRoomFeedScrollNavigation({
        roomId: "rm-1",
        messages: rmMsgs2,
        loadingMore: false,
      })
    );
    while (rafQueue.length > 0) rafQueue.shift()?.();
    expect(roomEl.scrollTop).toBe(2100);
  });

  it("suppresses CoworkersView onActiveWorkspaceChange while hidden and syncs cleanly when visible", () => {
    const onActiveWorkspaceChange = vi.fn();
    const mockClient = {
      subscribeEvent: () => () => {},
      listWorkrooms: async () => ({ type: "rpc_response", payload: { workrooms: [] } }),
      listCoworkers: async () => ({
        type: "rpc_response",
        payload: { coworkers: [], templates: [], draft_jobs: [] },
      }),
      rpc: async () => ({ type: "rpc_response", payload: {} }),
    } as unknown as HydraClient;
    const mockVault = { isUnlocked: () => true } as unknown as VaultKeyManager;
    const machines: MachineInfo[] = [
      {
        machine_id: "m1",
        name: "Mac",
        os: "darwin",
        online: true,
        mode: "control",
        tmux_available: false,
        last_seen_at: 1_700_000_000,
      },
    ];
    const CoworkersViewFn = (
      CoworkersView as unknown as {
        type: (p: Parameters<typeof CoworkersView>[0]) => React.ReactNode;
      }
    ).type;

    // 1. Mount hidden keep-alive CoworkersView -> MUST NOT invoke onActiveWorkspaceChange.
    hookHarness.tabVisible = false;
    renderHarness(() =>
      CoworkersViewFn({
        client: mockClient,
        vault: mockVault,
        machines,
        selectedMachineId: "m1",
        onRequestUnlock: () => {},
        onActiveWorkspaceChange,
      })
    );
    expect(onActiveWorkspaceChange).not.toHaveBeenCalled();

    // 2. Switch CoworkersView to visible -> syncs context immediately once.
    hookHarness.tabVisible = true;
    renderHarness(() =>
      CoworkersViewFn({
        client: mockClient,
        vault: mockVault,
        machines,
        selectedMachineId: "m1",
        onRequestUnlock: () => {},
        onActiveWorkspaceChange,
      })
    );
    expect(onActiveWorkspaceChange).toHaveBeenCalledTimes(1);
    expect(onActiveWorkspaceChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ machineId: "m1" })
    );

    // 3. Hide CoworkersView again -> MUST NOT emit null or overwrite another visible tab's context.
    onActiveWorkspaceChange.mockClear();
    hookHarness.tabVisible = false;
    renderHarness(() =>
      CoworkersViewFn({
        client: mockClient,
        vault: mockVault,
        machines,
        selectedMachineId: "m1",
        onRequestUnlock: () => {},
        onActiveWorkspaceChange,
      })
    );
    expect(onActiveWorkspaceChange).not.toHaveBeenCalled();
  });

  it("does not resurrect Workroom RAM cache on unmount after clearAll or clearMachine (#843 Must Fix #1)", () => {
    clearAllRuntimeMemoryCaches();
    const mockClient = {
      subscribeEvent: () => () => {},
      listWorkrooms: vi.fn(async () => ({ type: "rpc_response", payload: { workrooms: [] } })),
      listCoworkers: vi.fn(async () => ({ type: "rpc_response", payload: { coworkers: [] } })),
      getWorkroom: vi.fn(async () => ({ type: "rpc_response", payload: null })),
    } as unknown as HydraClient;
    const room: WorkroomSummary = {
      id: "wr-secret",
      title: "Secret Room",
      status: "active",
      workspaces: [],
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      members: [],
      message_count: 1,
      created_at: 1000,
      updated_at: 1000,
    };
    const msg = makeWorkroomMessage(1);
    msg.room_id = "wr-secret";

    // (a) Mount useCoworkersData -> clearAllRuntimeMemoryCaches() (logout/401) -> unmount => cache MUST stay empty.
    renderHarness(() =>
      useCoworkersData({
        client: mockClient,
        activeMachineId: "m1",
        isOnline: true,
        syncGeneration: 0,
        initialWorkrooms: [room],
        initialCoworkers: [],
        initialSelectedWorkroomId: "wr-secret",
        initialMessages: [msg],
      })
    );
    clearAllRuntimeMemoryCaches();
    resetHarness();
    expect(workroomCache.workroomCacheSize).toBe(0);
    expect(workroomCache.getWorkroom("m1", "wr-secret")).toBeUndefined();

    // (b) Mount useCoworkersData -> clearMachineRuntimeMemoryCaches("m1") (revoke) -> unmount => m1 MUST stay empty.
    renderHarness(() =>
      useCoworkersData({
        client: mockClient,
        activeMachineId: "m1",
        isOnline: true,
        syncGeneration: 0,
        initialWorkrooms: [room],
        initialCoworkers: [],
        initialSelectedWorkroomId: "wr-secret",
        initialMessages: [msg],
      })
    );
    clearMachineRuntimeMemoryCaches("m1");
    resetHarness();
    expect(workroomCache.getWorkroom("m1", "wr-secret", "owner")).toBeUndefined();

    // (c) Normal unmount (without logout/revoke) still snapshots to RAM cache for 0ms re-entry.
    renderHarness(() =>
      useCoworkersData({
        client: mockClient,
        activeMachineId: "m1",
        isOnline: true,
        syncGeneration: 0,
        initialWorkrooms: [room],
        initialCoworkers: [],
        initialSelectedWorkroomId: "wr-secret",
        initialMessages: [msg],
      })
    );
    resetHarness();
    expect(workroomCache.getWorkroom("m1", "wr-secret", "owner")?.messages).toHaveLength(1);
    clearAllRuntimeMemoryCaches();
  });

  it("never poisons workroomCache when switching away from an unhydrated filter slot after a live WS message arrives (#3787 H1)", async () => {
    clearAllRuntimeMemoryCaches();
    let eventListener: ((frame: Record<string, unknown>) => void) | null = null;
    const pendingResolvers: Array<(val: unknown) => void> = [];
    const getWorkroomCalls: Array<Record<string, unknown>> = [];

    const room: WorkroomSummary = {
      id: "wr-h1",
      title: "H1 Cache Safety Room",
      goal: "Prevent unhydrated cache poisoning",
      workspaces: [],
      status: "active",
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      members: [],
      message_count: 100,
      created_at: 1000,
      updated_at: 1000,
    };
    const ownerMsg: WorkroomMessage = {
      ...makeWorkroomMessage(1),
      room_id: "wr-h1",
      sender_type: "owner",
      sender_id: "owner",
      recipients: ["@lead"],
    };
    const liveMsg100: WorkroomMessage = {
      ...makeWorkroomMessage(100),
      room_id: "wr-h1",
      sender_type: "coworker",
      sender_id: "swarm",
      recipients: ["@xqc"],
    };

    const getWorkroom = vi.fn((_machineId: string, req: Record<string, unknown>) => {
      getWorkroomCalls.push(req);
      return new Promise((resolve) => {
        pendingResolvers.push(resolve);
      });
    });
    const mockClient = {
      subscribeEvent: (cb: (frame: Record<string, unknown>) => void) => {
        eventListener = cb;
        return () => {
          eventListener = null;
        };
      },
      listWorkrooms: vi.fn(async () => ({ type: "rpc_response", payload: { workrooms: [room] } })),
      listCoworkers: vi.fn(async () => ({
        type: "rpc_response",
        payload: { coworkers: [], templates: [], draft_jobs: [] },
      })),
      getWorkroom,
      rpc: vi.fn(async () => ({ type: "rpc_response", payload: {} })),
    } as unknown as HydraClient;

    const mountArgs = {
      client: mockClient,
      activeMachineId: "m1",
      isOnline: true,
      syncGeneration: 0,
      initialWorkrooms: [room],
      initialCoworkers: [],
      initialSelectedWorkroomId: "wr-h1",
      initialMessages: [ownerMsg],
    };

    // Step 1: Hydrated on default "owner" filter with ownerMsg (#1).
    let state = renderHarness(() => useCoworkersData(mountArgs));
    expect(state.feedFilter).toBe("owner");
    expect(eventListener).not.toBeNull();

    // Step 2: Switch to uncached "all" -> get_workroom(filter omitted) is in-flight.
    state.setFeedFilter("all");
    state = renderHarness(() => useCoworkersData(mountArgs));
    expect(state.feedFilter).toBe("all");
    expect(getWorkroomCalls).toEqual([{ room_id: "wr-h1", limit: 80 }]);

    // Step 3: Live WS msg#100 arrives while "all" get_workroom is still in-flight!
    eventListener!({
      type: "event",
      action: EventWorkroomMessage,
      machine_id: "m1",
      payload: { machine_id: "m1", room_id: "wr-h1", message: liveMsg100 },
    });
    state = renderHarness(() => useCoworkersData(mountArgs));
    expect(state.messages.map((m) => m.id)).toEqual([100]);

    // Step 4: Switch back to "owner" before "all" resolves -> MUST NOT poison "all" cache slot!
    state.setFeedFilter("owner");
    state = renderHarness(() => useCoworkersData(mountArgs));
    expect(state.feedFilter).toBe("owner");
    expect(workroomCache.getWorkroom("m1", "wr-h1", "all")).toBeUndefined();
    expect(workroomCache.getWorkroom("m1", "wr-h1", "owner")?.messages.map((m) => m.id)).toEqual([
      1,
    ]);

    // Step 5: Switch back to "all" again -> MUST trigger a full fetch (NO after_msg_id: 100!).
    state.setFeedFilter("all");
    state = renderHarness(() => useCoworkersData(mountArgs));
    expect(getWorkroomCalls[getWorkroomCalls.length - 1]).toEqual({
      room_id: "wr-h1",
      limit: 80,
    });
    expect(getWorkroomCalls[getWorkroomCalls.length - 1]).not.toHaveProperty("after_msg_id");

    // Step 6: Unmount while "all" is still unhydrated -> MUST NOT write unhydrated "all" slot to cache!
    resetHarness();
    expect(workroomCache.getWorkroom("m1", "wr-h1", "all")).toBeUndefined();

    // Cleanly resolve any dangling promises so microtasks settle.
    for (const resolve of pendingResolvers) {
      resolve({
        type: "rpc_response",
        payload: { workroom: room, messages: [], has_more: false },
      });
    }
    await Promise.resolve();
    clearAllRuntimeMemoryCaches();
  });

  it("ignores in-flight file_read responses after clearAll + unmount in FileViewerContent and FileViewerModal (#843 Must Fix #1)", async () => {
    clearAllRuntimeMemoryCaches();
    let resolveContentRead!: (val: unknown) => void;
    let resolveModalRead!: (val: unknown) => void;

    const contentClient = {
      rpc: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveContentRead = resolve;
          })
      ),
    } as unknown as HydraClient;

    // 1. FileViewerContent in-flight file_read -> logout (clearAll) + unmount -> late resolution must NOT repopulate cache.
    renderHarness(() =>
      FileViewerContent({
        client: contentClient,
        machineId: "m1",
        projectPath: "/repo",
        filePath: "secret.txt",
        onOpenFileLink: () => {},
      })
    );
    clearAllRuntimeMemoryCaches();
    resetHarness();
    resolveContentRead({
      type: "rpc_response",
      payload: {
        path: "secret.txt",
        content: "top-secret",
        encoding: "utf-8",
        mime_type: "text/plain",
        size: 10,
        truncated: false,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(fileBlobCache.fileCacheSize).toBe(0);

    // 2. FileViewerModal in-flight file_read -> logout (clearAll) + unmount -> late resolution must NOT repopulate cache.
    const modalClient = {
      rpc: vi.fn((_mid: string, action: string) => {
        if (action === "file_read") {
          return new Promise((resolve) => {
            resolveModalRead = resolve;
          });
        }
        return Promise.resolve({ type: "rpc_response", payload: { entries: [] } });
      }),
    } as unknown as HydraClient;

    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      renderHarness(() =>
        FileViewerModal({
          client: modalClient,
          machineId: "m1",
          projectPath: "/repo",
          initialPath: "modal-secret.txt",
          onClose: () => {},
        })
      );
      clearAllRuntimeMemoryCaches();
      resetHarness();
      resolveModalRead({
        type: "rpc_response",
        payload: {
          path: "modal-secret.txt",
          content: "modal-top-secret",
          encoding: "utf-8",
          mime_type: "text/plain",
          size: 16,
          truncated: false,
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(fileBlobCache.fileCacheSize).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("issues list_workrooms === 1 total across cold-start prewarm + first Coworkers entry, while allowing manual refresh & new syncGeneration (#854 P1 #2)", async () => {
    clearAllRuntimeMemoryCaches();
    const prewarmedRoom: WorkroomSummary = {
      id: "wr-prewarmed",
      title: "Prewarmed Room",
      status: "active",
      workspaces: [],
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      members: [],
      message_count: 1,
      created_at: 1000,
      updated_at: 1000,
    };

    let listWorkroomsCalls = 0;
    const fetchWorkroomsShared = vi.fn(async (_mid: string) => {
      listWorkroomsCalls += 1;
      return [prewarmedRoom];
    });
    const listWorkrooms = vi.fn(async () => {
      listWorkroomsCalls += 1;
      return { type: "rpc_response", payload: { machine_id: "m1", workrooms: [prewarmedRoom] } };
    });
    const listCoworkers = vi.fn(async () => ({
      type: "rpc_response",
      payload: { machine_id: "m1", coworkers: [], templates: [], draft_jobs: [] },
    }));
    const getWorkroom = vi.fn(async () => ({
      type: "rpc_response",
      payload: {
        machine_id: "m1",
        workroom: prewarmedRoom,
        messages: [makeWorkroomMessage(1)],
        has_more: false,
      },
    }));
    const mockClient = {
      subscribeEvent: () => () => {},
      listWorkrooms,
      listCoworkers,
      getWorkroom,
    } as unknown as HydraClient;

    // Step 1: Cold-start prewarm in useCoworkerNotifications completes during syncGeneration = 0.
    const prewarmedList = (await fetchWorkroomsShared("m1")) ?? [];
    expect(listWorkroomsCalls).toBe(1);

    // Step 2: User enters Coworkers for the first time in the same syncGeneration = 0.
    const hookState = renderHarness(() =>
      useCoworkersData({
        client: mockClient,
        activeMachineId: "m1",
        isOnline: true,
        syncGeneration: 0,
        sharedWorkrooms: prewarmedList,
        sharedWorkroomsSyncGeneration: 0,
        fetchWorkroomsShared,
      })
    );
    await Promise.resolve();
    await Promise.resolve();

    // Total list_workrooms across cold-start prewarm + first Coworkers mount MUST be strictly 1!
    expect(listWorkroomsCalls).toBe(1);
    expect(listWorkrooms).not.toHaveBeenCalled();
    expect(listCoworkers).toHaveBeenCalledWith("m1", { include_templates: false });
    expect(getWorkroom).toHaveBeenCalledWith("m1", {
      room_id: "wr-prewarmed",
      limit: 80,
      filter: "owner",
    });

    // Step 3: Manual refresh (forceWorkrooms: true) still fetches fresh workrooms.
    await hookState.loadAll({ forceWorkrooms: true });
    expect(listWorkroomsCalls).toBe(2);

    // Step 4: New syncGeneration (reconnect/resync) fetches fresh workrooms when shared gen lags behind.
    renderHarness(() =>
      useCoworkersData({
        client: mockClient,
        activeMachineId: "m1",
        isOnline: true,
        syncGeneration: 1,
        sharedWorkrooms: prewarmedList,
        sharedWorkroomsSyncGeneration: 0,
        fetchWorkroomsShared,
      })
    );
    await Promise.resolve();
    expect(listWorkroomsCalls).toBe(3);

    resetHarness();
    clearAllRuntimeMemoryCaches();
  });

  it("keeps multiple per-machine coworkers tabs bounded in LRU keep-alive and evicts removed machines immediately", () => {
    let st = createInitialWorkbenchState({ machineId: "m1", machineName: "Node-A" });
    st = openWorkbenchTab(st, { id: "coworkers:m1", kind: "coworkers", machineId: "m1", title: "Coworkers" });
    st = openWorkbenchTab(st, { id: "coworkers:m2", kind: "coworkers", machineId: "m2", title: "Coworkers" });
    st = openWorkbenchTab(st, { id: "tasks:m1", kind: "tasks", machineId: "m1", title: "Workflow" });
    st = openWorkbenchTab(st, { id: "inbox:m2", kind: "inbox", machineId: "m2", title: "Inbox" });

    // Both coworkers tabs stay eligible for keep-alive while inbox/tasks unmount immediately when inactive
    expect(isKeepAliveEligibleTab({ kind: "coworkers" })).toBe(true);
    expect(isKeepAliveEligibleTab({ kind: "inbox" })).toBe(false);
    expect(isKeepAliveEligibleTab({ kind: "tasks" })).toBe(false);

    let kept = reconcileKeepAliveTabIds([], st.panes[0].tabs, "coworkers:m1", MAX_KEEP_ALIVE_TABS_PER_PANE);
    kept = reconcileKeepAliveTabIds(kept, st.panes[0].tabs, "coworkers:m2", MAX_KEEP_ALIVE_TABS_PER_PANE);
    expect(kept).toEqual(["coworkers:m1", "coworkers:m2"]);

    // Switching to lightweight inbox:m2 keeps both coworkers tabs warm, and switching back drops inbox:m2
    kept = reconcileKeepAliveTabIds(kept, st.panes[0].tabs, "inbox:m2", MAX_KEEP_ALIVE_TABS_PER_PANE);
    expect(kept).toEqual(["coworkers:m1", "coworkers:m2", "inbox:m2"]);
    kept = reconcileKeepAliveTabIds(kept, st.panes[0].tabs, "coworkers:m1", MAX_KEEP_ALIVE_TABS_PER_PANE);
    expect(kept).toEqual(["coworkers:m2", "coworkers:m1"]);

    // Removing m1 closes inbox:m1, coworkers:m1, tasks:m1 and immediately evicts coworkers:m1 from keep-alive
    const afterRemove = closeWorkbenchTabsForRemovedMachines(st, new Set(["m1"]), {
      machineId: "m2",
      machineName: "Node-B",
    });
    expect(afterRemove.panes[0].tabs.map((t) => t.id)).toEqual(["coworkers:m2", "inbox:m2"]);
    kept = reconcileKeepAliveTabIds(
      kept,
      afterRemove.panes[0].tabs,
      afterRemove.panes[0].activeTabId,
      MAX_KEEP_ALIVE_TABS_PER_PANE
    );
    expect(kept).toEqual(["coworkers:m2", "inbox:m2"]);
    expect(kept).not.toContain("coworkers:m1");
  });
});
