import { describe, expect, it } from "vitest";
import type { WorkroomMember, WorkroomSummary } from "@hydra/protocol";
import { mergeWorkroomInList, mergeWorkroomSummary } from "./workroomState.js";

function makeMember(overrides: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-att-1",
    coworker_id: "att-lead",
    scope_root: "",
    display_name: "Lead Dev",
    status: "idle",
    session_id: "fake-acp-1",
    session_agent_type: "agy",
    last_read_msg_id: 3,
    unread_count: 0,
    joined_at: 1798793511,
    last_active_at: 1798793516,
    consecutive_failures: 0,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-att-1",
    title: "Attachments E2E Room",
    goal: "Verify stale workroom snapshot merging",
    status: "active",
    pause_reason: "",
    completion_summary: "",
    lead_coworker_id: "att-lead",
    workspaces: [],
    members: [makeMember()],
    max_autonomous_turns: 40,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    message_count: 3,
    created_at: 1798793511,
    updated_at: 1798793516,
    ...overrides,
  };
}

describe("mergeWorkroomSummary stale snapshot protection", () => {
  it("preserves newer room metadata and terminal member status against a stale same-epoch snapshot", () => {
    const liveRoom = makeRoom({
      status: "paused",
      pause_reason: "owner_paused",
      completion_summary: "Finished step 1",
      autonomous_turns_since_owner: 2,
      needs_owner_attention: true,
      message_count: 4,
      updated_at: 1798793516,
      members: [makeMember({ status: "idle", last_read_msg_id: 3 })],
    });

    const staleGetWorkroom = makeRoom({
      status: "active",
      pause_reason: "",
      completion_summary: "",
      autonomous_turns_since_owner: 1,
      needs_owner_attention: false,
      message_count: 3,
      updated_at: 1798793516,
      members: [makeMember({ status: "running", last_read_msg_id: 3 })],
    });

    const merged = mergeWorkroomSummary(liveRoom, staleGetWorkroom, {
      preserveNewerRoomState: true,
    });
    expect(merged.members[0]?.status).toBe("idle");
    expect(merged.message_count).toBe(4);
    expect(merged.updated_at).toBe(1798793516);
    expect(merged.needs_owner_attention).toBe(true);
    expect(merged.status).toBe("paused");
    expect(merged.pause_reason).toBe("owner_paused");
    expect(merged.completion_summary).toBe("Finished step 1");
    expect(merged.autonomous_turns_since_owner).toBe(2);

    const [mergedInList] = mergeWorkroomInList([liveRoom], staleGetWorkroom, {
      preserveNewerRoomState: true,
    });
    expect(mergedInList?.members[0]?.status).toBe("idle");
    expect(mergedInList?.message_count).toBe(4);
    expect(mergedInList?.needs_owner_attention).toBe(true);
  });

  it("allows authoritative AcknowledgeWorkroom / workroom.updated to clear needs_owner_attention and heal +1 message_count inflation in the same second", () => {
    // Reproduces browser-notifications.spec.ts:449 regression:
    // PostWorkroomMessageResponse returned freshRoom (message_count=4) before WS
    // workroom.message(id=4) ran applyWorkroomMessageToList (+1 -> 5) on workrooms[],
    // leaving workrooms[0].message_count=5 while server & selectedDetail have 4.
    const inflatedListRoom = makeRoom({
      status: "active",
      needs_owner_attention: true,
      message_count: 5,
      updated_at: 1798793516,
      members: [makeMember({ status: "idle", last_read_msg_id: 3 })],
    });
    const ackedRoom = makeRoom({
      status: "active",
      needs_owner_attention: false,
      message_count: 4,
      updated_at: 1798793516,
      members: [makeMember({ status: "idle", last_read_msg_id: 3 })],
    });

    const [healedListRoom] = mergeWorkroomInList([inflatedListRoom], ackedRoom);
    expect(healedListRoom?.needs_owner_attention).toBe(false);
    expect(healedListRoom?.message_count).toBe(4);

    // Same-second WithdrawWorkroomMessage decrementing message_count (4 -> 3) must also apply.
    const withdrawn = mergeWorkroomSummary(
      ackedRoom,
      makeRoom({
        status: "active",
        needs_owner_attention: false,
        message_count: 3,
        updated_at: 1798793516,
      })
    );
    expect(withdrawn.message_count).toBe(3);
  });

  it("still applies authoritative newer snapshots (ack attention, pause/resume, new epoch)", () => {
    const prevRoom = makeRoom({
      status: "active",
      needs_owner_attention: true,
      message_count: 4,
      updated_at: 1798793516,
      members: [makeMember({ status: "idle", last_read_msg_id: 3 })],
    });

    // Owner acknowledges attention (same message_count, >= updated_at) -> clears needs_owner_attention.
    const acked = mergeWorkroomSummary(
      prevRoom,
      makeRoom({
        status: "active",
        needs_owner_attention: false,
        message_count: 4,
        updated_at: 1798793516,
        members: [makeMember({ status: "idle", last_read_msg_id: 3 })],
      })
    );
    expect(acked.needs_owner_attention).toBe(false);

    // Newer feed epoch supersedes older-epoch room metadata even if updated_at is equal.
    const nextEpoch = mergeWorkroomSummary(
      makeRoom({
        feed_epoch_msg_id: 10,
        feed_epoch_count: 1,
        message_count: 12,
        needs_owner_attention: true,
        updated_at: 1798793520,
      }),
      makeRoom({
        feed_epoch_msg_id: 15,
        feed_epoch_count: 2,
        message_count: 11,
        needs_owner_attention: false,
        updated_at: 1798793520,
      })
    );
    expect(nextEpoch.feed_epoch_msg_id).toBe(15);
    expect(nextEpoch.needs_owner_attention).toBe(false);
    expect(nextEpoch.message_count).toBe(11);
  });
});
