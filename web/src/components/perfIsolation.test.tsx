import { describe, expect, it } from "vitest";
import type { WorkroomMember, WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import { DesktopSidebar } from "./DesktopSidebar.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { MathExpression } from "./MathExpression.js";
import { MermaidBlock } from "./MermaidBlock.js";
import { RightFileTreeSidebar } from "./RightFileTreeSidebar.js";
import { TurnJumpRail } from "./TurnJumpRail.js";
import { WorkbenchPaneTabBar } from "./WorkbenchPaneTabBar.js";
import { WorkbenchTabContent } from "./WorkbenchTabContent.js";
import { SessionChatHeader } from "./chat/SessionChatHeader.js";
import { LiveStreamTail, SessionMessageList } from "./chat/SessionMessageList.js";
import { RoomFeedBanners } from "./coworkers/RoomFeedBanners.js";
import { RoomFeedMessageCard } from "./coworkers/RoomFeedMessageCard.js";
import { RoomFeedPanel } from "./coworkers/RoomFeedPanel.js";
import {
  WorkroomRightRail,
  computeMemberUnreadCount,
  computeWorkroomUnreadCountsByMember,
} from "./coworkers/WorkroomRightRail.js";
import { appendUniqueWorkroomMessage } from "./coworkers/coworkersState.js";
import { mergeWorkroomMessages } from "../hooks/useCoworkersData.js";
import { CoworkersView } from "../views/CoworkersView.js";
import { SessionChatView } from "../views/SessionChatView.js";
import {
  MAX_KEEP_ALIVE_TABS_PER_PANE,
  reconcileKeepAliveTabIds,
} from "../workbench/workbenchState.js";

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
    workspaces: [],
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
  it("caps mounted tabs at MAX_KEEP_ALIVE_TABS_PER_PANE, promotes active, and evicts closed tabs", () => {
    expect(MAX_KEEP_ALIVE_TABS_PER_PANE).toBe(4);
    const tabs = ["t1", "t2", "t3", "t4", "t5"].map((id) => ({ id }));

    let keep = reconcileKeepAliveTabIds([], tabs, "t1");
    expect(keep).toEqual(["t1"]);

    keep = reconcileKeepAliveTabIds(keep, tabs, "t2");
    keep = reconcileKeepAliveTabIds(keep, tabs, "t3");
    keep = reconcileKeepAliveTabIds(keep, tabs, "t4");
    expect(keep).toEqual(["t1", "t2", "t3", "t4"]);

    // Activating t1 promotes it to MRU so t2 becomes LRU.
    keep = reconcileKeepAliveTabIds(keep, tabs, "t1");
    expect(keep).toEqual(["t2", "t3", "t4", "t1"]);

    // Adding t5 evicts LRU (t2).
    keep = reconcileKeepAliveTabIds(keep, tabs, "t5");
    expect(keep).toEqual(["t3", "t4", "t1", "t5"]);

    // No-op update returns the exact same array reference.
    const sameRef = reconcileKeepAliveTabIds(keep, tabs, "t5");
    expect(sameRef).toBe(keep);

    // Closing t4 immediately removes it from the keep-alive set.
    const afterClose = reconcileKeepAliveTabIds(
      keep,
      tabs.filter((t) => t.id !== "t4"),
      "t5"
    );
    expect(afterClose).toEqual(["t3", "t1", "t5"]);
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
