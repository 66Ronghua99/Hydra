import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventWorkroomMessage,
  EventWorkroomMessageUpdated,
  type HydraClient,
  type VaultKeyManager,
  type WorkroomFeedFilter,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { I18nProvider, translate, type TranslateFn } from "../../i18n/index.js";
import {
  DEFAULT_WORKROOM_FEED_FILTER,
  filterWorkroomMessages,
  isFromOwnerMessage,
  isToOwnerMessage,
  matchesWorkroomFeedFilter,
  normalizeWorkroomFeedFilter,
} from "../../lib/workroomFeedFilter.js";
import { RoomFeedFilterBar } from "./RoomFeedFilterBar.js";
import { RoomFeedPanel } from "./RoomFeedPanel.js";
import { workroomCache } from "../../cache/workroomCache.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";
import {
  fetchOlderWorkroomMessages,
  fetchWorkroomDetail,
} from "../../hooks/coworkersDataFetchers.js";

function makeMsg(over: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id: 1,
    room_id: "rm-filter-1",
    sender_type: "coworker",
    sender_id: "swarm",
    recipients: ["xqc"],
    kind: "message",
    body_md: "Teammate handoff",
    created_at: 1700000100,
    ...over,
  };
}

function makeRoom(over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-filter-1",
    title: "Filter Test Room",
    goal: "Test feed filtering",
    status: "active",
    lead_coworker_id: "xqc",
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [],
    message_count: 5,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...over,
  };
}

afterEach(() => {
  workroomCache.clearAll();
  vi.restoreAllMocks();
});

describe("roomFeedFilter pure semantics (backend parity)", () => {
  it("classifies From Owner, To Owner (recipients/escalation/completion), and teammate/system messages accurately", () => {
    expect(DEFAULT_WORKROOM_FEED_FILTER).toBe("owner");
    expect(normalizeWorkroomFeedFilter("  TO_OWNER ")).toBe("to_owner");
    expect(normalizeWorkroomFeedFilter("invalid")).toBe("owner");
    expect(normalizeWorkroomFeedFilter(undefined, "all")).toBe("all");

    const fromOwner = makeMsg({
      id: 1,
      sender_type: "owner",
      sender_id: "owner",
      recipients: ["xqc"],
      kind: "message",
    });
    const toOwnerAt = makeMsg({
      id: 2,
      sender_type: "coworker",
      sender_id: "xqc",
      recipients: ["  @Owner  "],
      kind: "message",
    });
    const toOwnerPlain = makeMsg({
      id: 3,
      sender_type: "coworker",
      sender_id: "xqc",
      recipients: ["owner"],
      kind: "handoff",
    });
    const escalation = makeMsg({
      id: 4,
      sender_type: "coworker",
      sender_id: "swarm",
      recipients: ["xqc"],
      kind: "escalation",
    });
    const completion = makeMsg({
      id: 5,
      sender_type: "coworker",
      sender_id: "xqc",
      recipients: ["all"],
      kind: "completion",
    });
    const teammateHandoff = makeMsg({
      id: 6,
      sender_type: "coworker",
      sender_id: "swarm",
      recipients: ["terran"],
      kind: "handoff",
    });
    const systemNotice = makeMsg({
      id: 7,
      sender_type: "system",
      sender_id: "system",
      recipients: [],
      kind: "system_notice",
    });
    const ownerEscalation = makeMsg({
      id: 8,
      sender_type: "owner",
      sender_id: "owner",
      recipients: ["xqc"],
      kind: "escalation",
    });

    expect(isFromOwnerMessage(fromOwner)).toBe(true);
    expect(isToOwnerMessage(fromOwner)).toBe(false);
    expect(isFromOwnerMessage(ownerEscalation)).toBe(true);
    expect(isToOwnerMessage(ownerEscalation)).toBe(false);

    for (const msg of [toOwnerAt, toOwnerPlain, escalation, completion]) {
      expect(isToOwnerMessage(msg)).toBe(true);
      expect(matchesWorkroomFeedFilter(msg, "to_owner")).toBe(true);
      expect(matchesWorkroomFeedFilter(msg, "owner")).toBe(true);
      expect(matchesWorkroomFeedFilter(msg, "from_owner")).toBe(false);
      expect(matchesWorkroomFeedFilter(msg, "all")).toBe(true);
    }

    for (const msg of [teammateHandoff, systemNotice]) {
      expect(matchesWorkroomFeedFilter(msg, "owner")).toBe(false);
      expect(matchesWorkroomFeedFilter(msg, "to_owner")).toBe(false);
      expect(matchesWorkroomFeedFilter(msg, "from_owner")).toBe(false);
      expect(matchesWorkroomFeedFilter(msg, "all")).toBe(true);
    }

    const all = [
      fromOwner,
      toOwnerAt,
      toOwnerPlain,
      escalation,
      completion,
      teammateHandoff,
      systemNotice,
    ];
    expect(filterWorkroomMessages(all, "owner").map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
    expect(filterWorkroomMessages(all, "to_owner").map((m) => m.id)).toEqual([2, 3, 4, 5]);
    expect(filterWorkroomMessages(all, "from_owner").map((m) => m.id)).toEqual([1]);
    expect(filterWorkroomMessages(all, "all").map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("workroomCache filter isolation & WS live filtering", () => {
  it("isolates cache slots per (machineId, roomId, filter) and routes WS messages strictly to matching slots", () => {
    const room = makeRoom({ message_count: 2 });
    const ownerMsg = makeMsg({ id: 1, sender_type: "owner", sender_id: "owner", recipients: ["xqc"] });
    const teamMsg = makeMsg({ id: 2, sender_type: "coworker", sender_id: "swarm", recipients: ["xqc"] });

    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: room.id,
      filter: "owner",
      workroom: room,
      messages: [ownerMsg],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: room.id,
      filter: "all",
      workroom: room,
      messages: [ownerMsg, teamMsg],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });

    // Teammate WS message appends to "all" only — never pollutes "owner" cache!
    const teamMsg2 = makeMsg({ id: 3, sender_type: "coworker", sender_id: "xqc", recipients: ["swarm"] });
    workroomCache.applyWorkroomMessageEvent("m1", room.id, teamMsg2);
    expect(workroomCache.getWorkroom("m1", room.id, "owner")?.messages.map((m) => m.id)).toEqual([1]);
    expect(workroomCache.getWorkroom("m1", room.id, "all")?.messages.map((m) => m.id)).toEqual([1, 2, 3]);

    // To-Owner WS message appends to both "owner" and "all".
    const toOwnerMsg = makeMsg({ id: 4, sender_type: "coworker", sender_id: "xqc", recipients: ["@owner"] });
    workroomCache.applyWorkroomMessageEvent("m1", room.id, toOwnerMsg);
    expect(workroomCache.getWorkroom("m1", room.id, "owner")?.messages.map((m) => m.id)).toEqual([1, 4]);
    expect(workroomCache.getWorkroom("m1", room.id, "all")?.messages.map((m) => m.id)).toEqual([1, 2, 3, 4]);

    // Per-room filter preference persists and clears on machine clear.
    expect(workroomCache.getRoomFeedFilter("m1", room.id)).toBe("owner");
    workroomCache.setRoomFeedFilter("m1", room.id, "all");
    expect(workroomCache.getRoomFeedFilter("m1", room.id)).toBe("all");
    workroomCache.clearMachine("m1");
    expect(workroomCache.getRoomFeedFilter("m1", room.id)).toBe("owner");
  });

  it("filters live WS messages without touching timeline state for hidden teammate chatter while incrementing total message_count", () => {
    let activeFilter: WorkroomFeedFilter = "owner";
    let detail: WorkroomSummary | null = makeRoom({ message_count: 2 });
    let rooms: WorkroomSummary[] = [detail];
    let messages: WorkroomMessage[] = [
      makeMsg({ id: 1, sender_type: "owner", sender_id: "owner", recipients: ["xqc"] }),
    ];
    const setMessages = vi.fn((updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => {
      messages = updater(messages);
    });
    const seen = new Map<string, Set<number>>();
    const handlers = {
      getSelectedWorkroomId: () => "rm-filter-1",
      getFeedFilter: () => activeFilter,
      seenMessageIdsByRoom: seen,
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: vi.fn(),
      setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => {
        rooms = updater(rooms);
      },
      setSelectedWorkroomDetail: (
        updater:
          | WorkroomSummary
          | null
          | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
      ) => {
        detail = typeof updater === "function" ? updater(detail) : updater;
      },
      setMessages,
    };

    // Teammate message arrives -> setMessages NOT called, but detail.message_count increments!
    dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomMessage,
        machine_id: "m1",
        payload: {
          machine_id: "m1",
          room_id: "rm-filter-1",
          message: makeMsg({ id: 10, sender_type: "coworker", sender_id: "swarm", recipients: ["xqc"] }),
        },
      },
      "m1",
      handlers
    );
    expect(setMessages).not.toHaveBeenCalled();
    expect(detail?.message_count).toBe(3);
    expect(rooms[0]?.message_count).toBe(3);

    // To-Owner message arrives -> immediately appended!
    dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomMessage,
        machine_id: "m1",
        payload: {
          machine_id: "m1",
          room_id: "rm-filter-1",
          message: makeMsg({ id: 11, sender_type: "coworker", sender_id: "xqc", recipients: ["@owner"] }),
        },
      },
      "m1",
      handlers
    );
    expect(setMessages).toHaveBeenCalledTimes(1);
    expect(messages.map((m) => m.id)).toEqual([1, 11]);
    expect(detail?.message_count).toBe(4);

    // Updated message that still matches updates in place; edited away removes it.
    activeFilter = "to_owner";
    dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomMessageUpdated,
        machine_id: "m1",
        payload: {
          machine_id: "m1",
          room_id: "rm-filter-1",
          message: makeMsg({ id: 11, sender_type: "coworker", sender_id: "xqc", recipients: ["swarm"] }),
        },
      },
      "m1",
      handlers
    );
    expect(messages.map((m) => m.id)).toEqual([1]);
  });

  it("passes filter to get_workroom, applies client fallback for legacy agents, and discards stale filter responses", async () => {
    let currentFilter: WorkroomFeedFilter = "owner";
    let resolveResp!: (value: unknown) => void;
    const getWorkroom = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveResp = resolve;
        })
    );
    const setMessages = vi.fn();
    const refs = {
      unmountedRef: { current: false },
      loadRoomSeqRef: { current: 0 },
      loadMoreSeqRef: { current: 0 },
      selectedWorkroomIdRef: { current: "rm-filter-1" as string | null },
      workroomsInitializedForMachineRef: { current: null as string | null },
    };

    const p = fetchWorkroomDetail({
      client: { getWorkroom } as unknown as Pick<HydraClient, "getWorkroom">,
      activeMachineId: "m1",
      isOnline: true,
      roomId: "rm-filter-1",
      filter: "owner",
      getFeedFilter: () => currentFilter,
      refs,
      recordSeenMessages: vi.fn(),
      setLoadingRoom: vi.fn(),
      setLoadingMoreMessages: vi.fn(),
      setRoomActionErr: vi.fn(),
      setSelectedWorkroomDetail: vi.fn(),
      setMessages,
      setHasMoreMessages: vi.fn(),
      setWorkrooms: vi.fn(),
    });

    expect(getWorkroom).toHaveBeenCalledWith("m1", {
      room_id: "rm-filter-1",
      limit: 80,
      filter: "owner",
    });

    // Legacy backend ignores `filter` and returns mixed messages; client switches to "all" mid-flight -> discarded!
    currentFilter = "all";
    resolveResp({
      type: "rpc_response",
      payload: {
        workroom: makeRoom(),
        messages: [
          makeMsg({ id: 1, sender_type: "owner", sender_id: "owner", recipients: ["xqc"] }),
          makeMsg({ id: 2, sender_type: "coworker", sender_id: "swarm", recipients: ["xqc"] }),
        ],
        has_more: false,
      },
    });
    await p;
    expect(setMessages).not.toHaveBeenCalled();

    // Now test fetchOlderWorkroomMessages with filter="to_owner" against legacy mixed payload.
    const getOlder = vi.fn(async () => ({
      type: "rpc_response" as const,
      payload: {
        workroom: makeRoom(),
        messages: [
          makeMsg({ id: 1, sender_type: "coworker", sender_id: "swarm", recipients: ["xqc"] }),
          makeMsg({ id: 2, sender_type: "coworker", sender_id: "xqc", recipients: ["@owner"] }),
        ],
        has_more: false,
      },
    }));
    let olderState: WorkroomMessage[] = [
      makeMsg({ id: 10, sender_type: "coworker", sender_id: "xqc", recipients: ["@owner"] }),
    ];
    await fetchOlderWorkroomMessages({
      client: { getWorkroom: getOlder } as unknown as Pick<HydraClient, "getWorkroom">,
      activeMachineId: "m1",
      roomId: "rm-filter-1",
      filter: "to_owner",
      getFeedFilter: () => "to_owner",
      loadingMoreMessages: false,
      messages: olderState,
      refs,
      recordSeenMessages: vi.fn(),
      setLoadingMoreMessages: vi.fn(),
      setMessages: (updater) => {
        olderState = updater(olderState);
      },
      setHasMoreMessages: vi.fn(),
    });
    expect(getOlder).toHaveBeenCalledWith("m1", {
      room_id: "rm-filter-1",
      before_msg_id: 10,
      limit: 80,
      filter: "to_owner",
    });
    expect(olderState.map((m) => m.id)).toEqual([2, 10]);
  });
});

describe("RoomFeedFilterBar & RoomFeedPanel contextual empty state", () => {
  it("renders localized 4-mode filter bar with total count badge in EN and zh-CN", () => {
    const tEn: TranslateFn = (key, params) => translate("en", key, params);
    const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);

    const htmlEn = renderToStaticMarkup(
      <RoomFeedFilterBar
        filter="owner"
        totalMessageCount={42}
        t={tEn}
        onChange={vi.fn()}
      />
    );
    expect(htmlEn).toContain('data-testid="room-feed-filter-bar"');
    expect(htmlEn).toContain('data-testid="room-feed-filter-owner"');
    expect(htmlEn).toContain("With Me");
    expect(htmlEn).toContain("To Owner");
    expect(htmlEn).toContain("From Owner");
    expect(htmlEn).toContain("All");
    expect(htmlEn).toContain("(42)");

    const htmlZh = renderToStaticMarkup(
      <RoomFeedFilterBar
        filter="to_owner"
        totalMessageCount={128}
        t={tZh}
        onChange={vi.fn()}
      />
    );
    expect(htmlZh).toContain("与我相关");
    expect(htmlZh).toContain("发给我");
    expect(htmlZh).toContain("我发出的");
    expect(htmlZh).toContain("全部");
    expect(htmlZh).toContain("(128)");
  });

  it("renders honest contextual empty state with one-click Show all messages when filtered view has 0 matches", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <RoomFeedPanel
          client={{} as HydraClient}
          vault={{ isUnlocked: () => true } as VaultKeyManager}
          machineId="m1"
          workroom={makeRoom({ message_count: 15 })}
          messages={[]}
          feedFilter="owner"
          onFeedFilterChange={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="feed-filter-empty-title"');
    expect(html).toContain("No messages with you yet");
    expect(html).toContain("15 message(s) in total");
    expect(html).toContain('data-testid="feed-filter-empty-show-all"');
    expect(html).toContain("Show all messages");
  });
});
