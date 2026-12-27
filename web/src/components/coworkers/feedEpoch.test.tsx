import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import {
  mergeReferencedMessages,
  mergeWorkroomInList,
  mergeWorkroomSummary,
} from "../../lib/workroomState.js";
import { RoomFeedPanel } from "./RoomFeedPanel.js";

function makeWorkroom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-epoch-1",
    title: "Epoch Room",
    goal: "Test epoch segmentation",
    status: "active",
    lead_coworker_id: "lead",
    autonomous_turns_since_owner: 0,
    soft_escalate_turns: 4,
    max_autonomous_turns: 8,
    workspaces: [],
    members: [
      {
        room_id: "rm-epoch-1",
        coworker_id: "lead",
        scope_root: "",
        display_name: "Lead",
        title: "Lead",
        avatar: "L",
        color: "blue",
        status: "idle",
        consecutive_failures: 0,
        last_read_msg_id: 0,
        session_id: "s-1",
        session_agent_type: "agy",
        joined_at: 1700000000,
        last_active_at: 1700000000,
      },
    ],
    message_count: 10,
    feed_epoch_msg_id: 0,
    feed_epoch_count: 0,
    earlier_message_count: 0,
    needs_owner_attention: false,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeMsg(overrides: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id: 1,
    room_id: "rm-epoch-1",
    sender_type: "coworker",
    sender_id: "lead",
    recipients: ["owner"],
    kind: "message",
    body_md: "Hello epoch",
    created_at: 1700000050,
    ...overrides,
  };
}

describe("PR-F2 Workroom Feed Epoch state helpers (#696 [E2][E3])", () => {
  it("mergeWorkroomSummary enforces monotonic feed_epoch_msg_id against stale out-of-order WS frames", () => {
    const current = makeWorkroom({
      message_count: 25,
      feed_epoch_msg_id: 21,
      feed_epoch_count: 2,
      earlier_message_count: 20,
      updated_at: 1700000500,
    });
    const staleWs = makeWorkroom({
      message_count: 20,
      feed_epoch_msg_id: 10,
      feed_epoch_count: 1,
      earlier_message_count: 9,
      updated_at: 1700000300,
    });

    const merged = mergeWorkroomSummary(current, staleWs);
    expect(merged.feed_epoch_msg_id).toBe(21);
    expect(merged.feed_epoch_count).toBe(2);
    expect(merged.earlier_message_count).toBe(20);
    expect(merged.message_count).toBe(25);
    expect(merged.updated_at).toBe(1700000500);

    // Advancing to a newer epoch adopts the new epoch fields cleanly.
    const newer = makeWorkroom({
      message_count: 31,
      feed_epoch_msg_id: 31,
      feed_epoch_count: 3,
      earlier_message_count: 30,
      updated_at: 1700000900,
    });
    const advanced = mergeWorkroomSummary(merged, newer);
    expect(advanced.feed_epoch_msg_id).toBe(31);
    expect(advanced.feed_epoch_count).toBe(3);
    expect(advanced.earlier_message_count).toBe(30);

    // mergeWorkroomInList also enforces monotonic epoch fields.
    const listAfterStale = mergeWorkroomInList([advanced], staleWs);
    expect(listAfterStale[0]?.feed_epoch_msg_id).toBe(31);
    expect(listAfterStale[0]?.feed_epoch_count).toBe(3);
  });

  it("mergeWorkroomSummary does not regress a gracefully rotated idle member back to running on stale RefreshAll HTTP snapshot", () => {
    const rotatedRoom = makeWorkroom({
      feed_epoch_msg_id: 10,
      feed_epoch_count: 1,
      earlier_message_count: 9,
      members: [
        {
          room_id: "rm-epoch",
          coworker_id: "gr-dev",
          scope_root: "",
          display_name: "Grace Dev",
          status: "idle",
          session_id: "",
          session_agent_type: "agy",
          last_read_msg_id: 5,
          unread_count: 0,
          consecutive_failures: 0,
          pending_refresh_summary: "Graceful handoff from @gr-dev: memory persisted.",
          joined_at: 1700000000,
          last_active_at: 1700000000,
        },
      ],
    });
    const staleRefreshAllSnapshot = makeWorkroom({
      feed_epoch_msg_id: 10,
      feed_epoch_count: 1,
      earlier_message_count: 9,
      members: [
        {
          room_id: "rm-epoch",
          coworker_id: "gr-dev",
          scope_root: "",
          display_name: "Grace Dev",
          status: "running",
          session_id: "sess-old-1",
          session_agent_type: "agy",
          last_read_msg_id: 5,
          unread_count: 0,
          consecutive_failures: 0,
          pending_refresh_summary: "",
          joined_at: 1700000000,
          last_active_at: 1700000000,
        },
      ],
    });

    const merged = mergeWorkroomSummary(rotatedRoom, staleRefreshAllSnapshot);
    expect(merged.members[0]?.status).toBe("idle");
    expect(merged.members[0]?.session_id).toBe("");
    expect(merged.members[0]?.pending_refresh_summary).toBe(
      "Graceful handoff from @gr-dev: memory persisted."
    );

    // Legitimate next-turn wakeup (new message advances last_read_msg_id) still transitions cleanly to running.
    const nextTurnWakeup = makeWorkroom({
      feed_epoch_msg_id: 10,
      feed_epoch_count: 1,
      earlier_message_count: 9,
      members: [
        {
          room_id: "rm-epoch",
          coworker_id: "gr-dev",
          scope_root: "",
          display_name: "Grace Dev",
          status: "running",
          session_id: "sess-new-2",
          session_agent_type: "agy",
          last_read_msg_id: 12,
          unread_count: 0,
          consecutive_failures: 0,
          pending_refresh_summary: "",
          joined_at: 1700000000,
          last_active_at: 1700000010,
        },
      ],
    });
    const woken = mergeWorkroomSummary(merged, nextTurnWakeup);
    expect(woken.members[0]?.status).toBe("running");
    expect(woken.members[0]?.session_id).toBe("sess-new-2");
    expect(woken.members[0]?.last_read_msg_id).toBe(12);
  });

  it("mergeReferencedMessages keeps cross-epoch previews isolated and preserves ref equality when unchanged", () => {
    const refA = makeMsg({ id: 5, body_md: "Truncated old message" });
    const first = mergeReferencedMessages({}, [refA]);
    expect(first[5]?.body_md).toBe("Truncated old message");

    const same = mergeReferencedMessages(first, [makeMsg({ id: 5, body_md: "Truncated old message" })]);
    expect(same).toBe(first);

    const updated = mergeReferencedMessages(first, [makeMsg({ id: 6, body_md: "Second ref" })]);
    expect(updated).not.toBe(first);
    expect(Object.keys(updated).sort()).toEqual(["5", "6"]);
  });
});

describe("PR-F2 RoomFeedPanel epoch UI & cross-epoch ref preview", () => {
  const baseProps = {
    client: {} as never,
    vault: { isUnlocked: () => true } as never,
    onRequestUnlock: vi.fn(),
    machineId: "m-1",
    machineOnline: true,
    machineReadOnly: false,
    hasMore: false,
    loadingMore: false,
    onLoadMore: vi.fn(),
    onSendMessage: vi.fn(async () => undefined),
    onWorkroomAction: vi.fn(async () => undefined),
    onBackToList: vi.fn(),
    onToggleDetails: vi.fn(),
    detailsOpen: false,
    onOpenFileLink: vi.fn(),
  };

  it("renders feed-earlier-epoch-bar and empty-current-cycle banner when current cycle has 0 messages", () => {
    const workroom = makeWorkroom({
      feed_epoch_msg_id: 15,
      feed_epoch_count: 2,
      earlier_message_count: 14,
      message_count: 15,
    });
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <RoomFeedPanel
          {...baseProps}
          workroom={workroom}
          messages={[]}
          referencedMessagesById={{}}
          historyExpanded={false}
          onCollapseHistory={vi.fn()}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="feed-earlier-epoch-bar"');
    expect(html).toContain("14 earlier messages from previous cycles");
    expect(html).toContain("Show history");
    expect(html).toContain('data-testid="feed-empty-current-cycle"');
    expect(html).toContain("Cycle 3 ready");
  });

  it("renders system epoch divider, Back to current cycle button, and cross-epoch quoted ref preview", () => {
    const workroom = makeWorkroom({
      feed_epoch_msg_id: 15,
      feed_epoch_count: 2,
      earlier_message_count: 14,
      message_count: 17,
    });
    const messages: WorkroomMessage[] = [
      makeMsg({
        id: 15,
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "context_refresh",
        body_md: "Checkpoint before PR-F2",
      }),
      makeMsg({
        id: 16,
        ref_msg_id: 4,
        body_md: "Following up on #4 from earlier cycle",
      }),
    ];
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <RoomFeedPanel
          {...baseProps}
          workroom={workroom}
          messages={messages}
          referencedMessagesById={{
            4: makeMsg({ id: 4, body_md: "Old cycle decision summary" }),
          }}
          historyExpanded={true}
          onCollapseHistory={vi.fn()}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="feed-collapse-history-btn"');
    expect(html).toContain("Back to current cycle");
    expect(html).toContain('data-testid="epoch-divider-15"');
    expect(html).toContain("Cycle 3 · Refreshed All");
    expect(html).toContain('data-testid="quoted-ref-16"');
    expect(html).toContain("Re: #4");
    expect(html).toContain("Old cycle decision summary");
  });
});
