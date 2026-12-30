import { describe, expect, it, vi } from "vitest";
import {
  ActionGetWorkroom,
  ActionListWorkrooms,
  ActionPostWorkroomMessage,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomMessageDeleted,
  EventWorkroomMessageUpdated,
  EventWorkroomUpdated,
  type DirectPeerRawFileResult,
  type PostWorkroomMessageResponse,
  type WireFrame,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol/p2p";
import type { MobilePeerBridge, OnlinePeerSummary } from "../peerBridge";
import {
  applyMentionSuggestion,
  computeMemberContextPercent,
  extractMentionRecipients,
  getMentionSuggestions,
  mergeWorkroomSummarySafe,
  summarizeWorkroomMembers,
} from "./workroomHelpers";
import { MobileWorkroomStore } from "./workroomStore";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  FlatList: "FlatList",
  Image: "Image",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  Platform: { OS: "android" },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T extends Record<string, unknown>>(s: T) => s },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
}));

function makeMember(overrides: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-1",
    coworker_id: "xqc",
    scope_root: "/repo",
    display_name: "XQC",
    role_tag: "lead",
    status: "idle",
    last_read_msg_id: 5,
    unread_count: 0,
    joined_at: 1700000000,
    last_active_at: 1700000100,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Mega-Cooking Hydra",
    goal: "Ship mobile P2P",
    status: "active",
    pause_reason: "",
    lead_coworker_id: "xqc",
    workspaces: [{ id: "ws1", label: "ACtrls", path: "/repo/ACtrls", access: "rw", is_primary: true }],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    turn_stall_warn_sec: 120,
    turn_stall_hard_sec: 300,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [
      makeMember({ coworker_id: "xqc", display_name: "XQC", role_tag: "lead" }),
      makeMember({ coworker_id: "swarm", display_name: "Swarm", role_tag: "member" }),
      makeMember({ coworker_id: "zerg", display_name: "Zerg", role_tag: "member" }),
    ],
    message_count: 5,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeMsg(overrides: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id: 1,
    room_id: "rm-1",
    sender_type: "coworker",
    sender_id: "xqc",
    recipients: ["zerg"],
    kind: "message",
    body_md: "hello",
    created_at: 1700000010,
    ...overrides,
  };
}

class MockPeerBridge implements MobilePeerBridge {
  onlinePeers: OnlinePeerSummary[] = [];
  rpcCalls: Array<{ machineId: string; action: string; payload: unknown }> = [];
  rpcHandler: (machineId: string, action: string, payload: unknown) => Promise<unknown> =
    async () => ({});
  private readonly eventListeners = new Set<(machineId: string, frame: WireFrame) => void>();

  listOnlinePeers(): OnlinePeerSummary[] {
    return this.onlinePeers;
  }

  async rpc<TResp = unknown, TReq = unknown>(
    machineId: string,
    action: string,
    payload?: TReq
  ): Promise<TResp> {
    this.rpcCalls.push({ machineId, action, payload });
    return (await this.rpcHandler(machineId, action, payload)) as TResp;
  }

  async requestRawFile(): Promise<DirectPeerRawFileResult> {
    throw new Error("not used in workroomStore tests");
  }

  subscribeEvents(listener: (machineId: string, frame: WireFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  emitEvent(machineId: string, frame: WireFrame): void {
    for (const l of this.eventListeners) {
      l(machineId, frame);
    }
  }
}

describe("Workroom helpers (@mention, ctx%, stale running guard)", () => {
  it("computes context percentage cleanly and clamps bounds", () => {
    expect(computeMemberContextPercent(makeMember())).toBeNull();
    expect(
      computeMemberContextPercent(
        makeMember({
          context_health: {
            level: "fresh",
            turn_count: 3,
            total_bytes: 1024,
            compaction_count: 0,
            last_input_tokens: 184_000,
            context_window_tokens: 1_000_000,
          },
        })
      )
    ).toBe(18.4);
    expect(
      computeMemberContextPercent(
        makeMember({
          context_health: {
            level: "heavy",
            turn_count: 20,
            total_bytes: 500000,
            compaction_count: 2,
            last_input_tokens: 1_500_000,
            context_window_tokens: 1_000_000,
          },
        })
      )
    ).toBe(100);
  });

  it("supports thumb-tap @mention suggestions, partial token completion, and recipient extraction", () => {
    const room = makeRoom({
      members: [
        makeMember({ coworker_id: "zerg", display_name: "Zerg", role_tag: "member", status: "idle" }),
        makeMember({ coworker_id: "swarm", display_name: "Swarm", role_tag: "member", status: "running" }),
        makeMember({ coworker_id: "xqc", display_name: "XQC", role_tag: "lead", status: "idle" }),
      ],
    });

    // Lead first, then running, then alphabetical.
    expect(getMentionSuggestions("", room.members, "xqc").map((m) => m.coworker_id)).toEqual([
      "xqc",
      "swarm",
      "zerg",
    ]);
    // Filtering when typing partial @sw
    expect(getMentionSuggestions("please check @sw", room.members, "xqc").map((m) => m.coworker_id)).toEqual([
      "swarm",
    ]);

    expect(applyMentionSuggestion("", "xqc")).toBe("@xqc ");
    expect(applyMentionSuggestion("hey @xq", "xqc")).toBe("hey @xqc ");
    expect(applyMentionSuggestion("ship it", "swarm")).toBe("ship it @swarm ");
    expect(applyMentionSuggestion("@xqc ", "zerg")).toBe("@xqc @zerg ");

    expect(
      extractMentionRecipients("@XQC please coordinate with @swarm and @all (ignore @ghost)", room.members)
    ).toEqual(["xqc", "swarm", "all"]);
  });

  it("protects settled idle/error/waiting_input member status from stale running snapshots (PR #287)", () => {
    const settled = makeRoom({
      message_count: 10,
      updated_at: 1700000200,
      members: [
        makeMember({
          coworker_id: "xqc",
          status: "idle",
          last_read_msg_id: 10,
          last_active_at: 1700000200,
          unread_count: 0,
        }),
      ],
    });

    // Late PostWorkroomMessageResponse(postedMsgId=10) arrives with stale status="running".
    const stalePostRespRoom = makeRoom({
      message_count: 10,
      updated_at: 1700000199,
      members: [
        makeMember({
          coworker_id: "xqc",
          status: "running",
          last_read_msg_id: 10,
          last_active_at: 1700000199,
          unread_count: 0,
        }),
      ],
    });
    const mergedFromPost = mergeWorkroomSummarySafe(settled, stalePostRespRoom, 10);
    expect(mergedFromPost.members[0]!.status).toBe("idle");

    // Out-of-order EventWorkroomUpdated arrives with equal watermark and stale running.
    const staleEventRoom = makeRoom({
      message_count: 10,
      updated_at: 1700000200,
      members: [
        makeMember({
          coworker_id: "xqc",
          status: "running",
          last_read_msg_id: 10,
          last_active_at: 1700000200,
        }),
      ],
    });
    const mergedFromEvent = mergeWorkroomSummarySafe(settled, staleEventRoom);
    expect(mergedFromEvent.members[0]!.status).toBe("idle");

    // Genuine next turn (higher last_read_msg_id=11) MUST transition back to running.
    const nextTurnRoom = makeRoom({
      message_count: 11,
      updated_at: 1700000250,
      members: [
        makeMember({
          coworker_id: "xqc",
          status: "running",
          last_read_msg_id: 11,
          last_active_at: 1700000250,
        }),
      ],
    });
    const mergedNextTurn = mergeWorkroomSummarySafe(settled, nextTurnRoom);
    expect(mergedNextTurn.members[0]!.status).toBe("running");

    // Same-second new message #21 posted to a paused room with member still at last_read_msg_id=20:
    // must transition idle -> running AND resume paused -> active even when updated_at === last_active_at.
    const pausedRoom = makeRoom({
      status: "paused",
      pause_reason: "needs_owner",
      message_count: 20,
      updated_at: 1700000300,
      members: [
        makeMember({
          coworker_id: "xqc",
          status: "idle",
          last_read_msg_id: 20,
          last_active_at: 1700000300,
        }),
      ],
    });
    const resumedSameSecond = makeRoom({
      status: "active",
      pause_reason: "",
      message_count: 21,
      updated_at: 1700000300,
      members: [
        makeMember({
          coworker_id: "xqc",
          status: "running",
          last_read_msg_id: 20,
          last_active_at: 1700000300,
        }),
      ],
    });
    const mergedFromNewPost = mergeWorkroomSummarySafe(pausedRoom, resumedSameSecond, 21);
    expect(mergedFromNewPost.status).toBe("active");
    expect(mergedFromNewPost.pause_reason).toBe("");
    expect(mergedFromNewPost.members[0]!.status).toBe("running");

    // Also allow when EventWorkroomMessage(#21) already bumped prev.message_count to 21 in the same second.
    const prevAfterMsgEvent = { ...pausedRoom, message_count: 21 };
    const mergedAfterMsgEvent = mergeWorkroomSummarySafe(prevAfterMsgEvent, resumedSameSecond, 21);
    expect(mergedAfterMsgEvent.status).toBe("active");
    expect(mergedAfterMsgEvent.members[0]!.status).toBe("running");

    const summary = summarizeWorkroomMembers([
      makeMember({ coworker_id: "xqc", status: "running", unread_count: 2 }),
      makeMember({ coworker_id: "zerg", status: "idle", unread_count: 1 }),
    ]);
    expect(summary.runningCount).toBe(1);
    expect(summary.unreadTotal).toBe(3);
    expect(summary.summaryText).toBe("1 running");
  });
});

describe("MobileWorkroomStore", () => {
  it("aggregates rooms across multiple online hosts, isolates partial failures, and handles live WS events", async () => {
    const bridge = new MockPeerBridge();
    bridge.onlinePeers = [
      { machineId: "m-mac", machineName: "MacBook", activeAddress: "192.168.1.5:7331", mode: "control", version: "v0.1.0" },
      { machineId: "m-gpu", machineName: "Linux GPU", activeAddress: "100.64.0.9:7331", mode: "control", version: "v0.1.0" },
    ];

    const macRoom = makeRoom({ id: "rm-mac", title: "Mac Room", needs_owner_attention: false, updated_at: 100 });
    const gpuRoom = makeRoom({ id: "rm-gpu", title: "GPU Room", needs_owner_attention: true, updated_at: 90 });

    bridge.rpcHandler = async (machineId, action) => {
      if (action === ActionListWorkrooms) {
        if (machineId === "m-mac") return { workrooms: [macRoom] };
        if (machineId === "m-gpu") return { workrooms: [gpuRoom] };
      }
      if (action === ActionGetWorkroom) {
        return {
          workroom: macRoom,
          messages: [makeMsg({ id: 2, room_id: "rm-mac", body_md: "second" })],
          has_more: true,
        };
      }
      return {};
    };

    const store = new MobileWorkroomStore(bridge);
    store.start();
    await store.refreshAllRooms();

    // Needs-owner-attention room sorts first even with older updated_at.
    expect(store.getState().rooms.map((r) => r.workroom.id)).toEqual(["rm-gpu", "rm-mac"]);

    await store.openWorkroom("m-mac", "rm-mac", "MacBook");
    expect(store.getState().messages.map((m) => m.id)).toEqual([2]);

    // Real-time workroom.message, message_updated, message_deleted, member_status, and updated events.
    bridge.emitEvent("m-mac", {
      type: "event",
      action: EventWorkroomMessage,
      machine_id: "m-mac",
      payload: {
        machine_id: "m-mac",
        room_id: "rm-mac",
        message: makeMsg({ id: 3, room_id: "rm-mac", body_md: "live msg", created_at: 200 }),
      },
    });
    expect(store.getState().messages.map((m) => m.id)).toEqual([2, 3]);

    bridge.emitEvent("m-mac", {
      type: "event",
      action: EventWorkroomMessageUpdated,
      machine_id: "m-mac",
      payload: {
        machine_id: "m-mac",
        room_id: "rm-mac",
        message: makeMsg({ id: 3, room_id: "rm-mac", body_md: "edited msg", created_at: 200 }),
      },
    });
    expect(store.getState().messages[1]!.body_md).toBe("edited msg");

    bridge.emitEvent("m-mac", {
      type: "event",
      action: EventWorkroomMessageDeleted,
      machine_id: "m-mac",
      payload: { machine_id: "m-mac", room_id: "rm-mac", message_id: 3 },
    });
    expect(store.getState().messages.map((m) => m.id)).toEqual([2]);

    // Fast-turn protection in live store: member_status -> idle, then out-of-order workroom.updated -> running.
    bridge.emitEvent("m-mac", {
      type: "event",
      action: EventWorkroomMemberStatus,
      machine_id: "m-mac",
      payload: {
        machine_id: "m-mac",
        room_id: "rm-mac",
        member: makeMember({
          room_id: "rm-mac",
          coworker_id: "xqc",
          status: "idle",
          last_read_msg_id: 10,
          last_active_at: 500,
        }),
      },
    });
    bridge.emitEvent("m-mac", {
      type: "event",
      action: EventWorkroomUpdated,
      machine_id: "m-mac",
      payload: {
        machine_id: "m-mac",
        workroom: makeRoom({
          id: "rm-mac",
          title: "Mac Room",
          updated_at: 499,
          members: [
            makeMember({
              room_id: "rm-mac",
              coworker_id: "xqc",
              status: "running",
              last_read_msg_id: 10,
              last_active_at: 499,
            }),
          ],
        }),
      },
    });
    expect(store.getState().activeDetail?.members[0]!.status).toBe("idle");

    store.dispose();
  });

  it("enforces single-flight sendMessage and preserves settled idle status when PostWorkroomMessageResponse returns late", async () => {
    const bridge = new MockPeerBridge();
    const room = makeRoom({ id: "rm-1" });
    bridge.onlinePeers = [
      { machineId: "m1", machineName: "Mac", activeAddress: "192.168.1.5:7331", mode: "control", version: "v0.1.0" },
    ];

    let resolvePost!: (resp: PostWorkroomMessageResponse) => void;
    bridge.rpcHandler = async (_machineId, action) => {
      if (action === ActionGetWorkroom) {
        return { workroom: room, messages: [], has_more: false };
      }
      if (action === ActionPostWorkroomMessage) {
        return new Promise<PostWorkroomMessageResponse>((res) => {
          resolvePost = res;
        });
      }
      return {};
    };

    const store = new MobileWorkroomStore(bridge);
    store.start();
    await store.openWorkroom("m1", "rm-1", "Mac");

    // Fire two concurrent sends (simulating mobile double tap).
    const first = store.sendMessage("m1", "rm-1", "@xqc please review");
    const second = store.sendMessage("m1", "rm-1", "@xqc please review");
    expect(await second).toBeNull();
    expect(bridge.rpcCalls.filter((c) => c.action === ActionPostWorkroomMessage)).toHaveLength(1);
    expect(bridge.rpcCalls.find((c) => c.action === ActionPostWorkroomMessage)?.payload).toEqual({
      room_id: "rm-1",
      body_md: "@xqc please review",
      recipients: ["xqc"],
    });

    // Fast coworker turn finishes BEFORE PostWorkroomMessageResponse returns.
    bridge.emitEvent("m1", {
      type: "event",
      action: EventWorkroomMemberStatus,
      machine_id: "m1",
      payload: {
        machine_id: "m1",
        room_id: "rm-1",
        member: makeMember({
          coworker_id: "xqc",
          status: "idle",
          last_read_msg_id: 20,
          last_active_at: 1700000500,
        }),
      },
    });

    // Now the late HTTP/RPC PostWorkroomMessageResponse resolves with stale running status.
    resolvePost({
      ok: true,
      message: makeMsg({ id: 20, sender_type: "owner", sender_id: "owner", body_md: "@xqc please review" }),
      workroom: {
        ...makeRoom({
          id: "rm-1",
          message_count: 20,
          members: [
            makeMember({
              coworker_id: "xqc",
              status: "running",
              last_read_msg_id: 20,
              last_active_at: 1700000499,
            }),
          ],
        }),
        pause_reason: "",
      } as PostWorkroomMessageResponse["workroom"],
    });

    await first;
    expect(store.getState().sending).toBe(false);
    expect(store.getState().messages.some((m) => m.id === 20)).toBe(true);
    expect(store.getState().activeDetail?.members[0]!.status).toBe("idle");

    store.dispose();
  });

  it("exports WorkroomsScreen, WorkroomChatScreen, and working createPeerBridgeFromManager", async () => {
    const mod = await import("../index");
    expect(typeof mod.WorkroomsScreen).toBe("function");
    expect(typeof mod.WorkroomChatScreen).toBe("function");

    const receivedEvents: Array<{ machineId: string; action?: string }> = [];
    let eventCb: ((env: { machineId: string; frame: WireFrame }) => void) | null = null;
    const rpcSpy = vi.fn(async () => ({ ok: true }));
    const rawSpy = vi.fn(async () => ({
      status: "not_modified" as const,
      path: "img.png",
      mimeType: "image/png",
      size: 0,
      etag: "e1",
    }));
    const fakeManager = {
      getSnapshots: () => ({
        m2: {
          machineId: "m2",
          connectionState: "disconnected",
          activeAddress: null,
          channelKind: "unknown",
          version: "v0.1.0",
          mode: "control",
          lastError: null,
        },
        m1: {
          machineId: "m1",
          connectionState: "connected",
          activeAddress: "100.64.0.10:7331",
          channelKind: "tailscale",
          version: "v0.1.0",
          mode: "control",
          lastError: null,
        },
      }),
      rpc: rpcSpy,
      requestRawFile: rawSpy,
      subscribeEvents: vi.fn((cb: (env: { machineId: string; frame: WireFrame }) => void) => {
        eventCb = cb;
        return () => {
          eventCb = null;
        };
      }),
    };
    const bridge = mod.createPeerBridgeFromManager(
      fakeManager as unknown as Parameters<typeof mod.createPeerBridgeFromManager>[0],
      () => [
        {
          machine_id: "m1",
          name: "Studio Mac",
          machine_pubkey: "pub",
          addresses: ["100.64.0.10:7331"],
          os: "darwin",
          paired_at: 1,
        },
      ]
    );

    expect(bridge.listOnlinePeers()).toEqual([
      {
        machineId: "m1",
        machineName: "Studio Mac",
        activeAddress: "100.64.0.10:7331",
        mode: "control",
        version: "v0.1.0",
      },
    ]);

    await expect(bridge.rpc("m1", ActionListWorkrooms, {})).resolves.toEqual({ ok: true });
    expect(rpcSpy).toHaveBeenCalledWith("m1", ActionListWorkrooms, {}, undefined);

    await expect(
      bridge.requestRawFile("m1", { project_path: "/repo", path: "img.png" }, 5000)
    ).resolves.toMatchObject({ status: "not_modified", path: "img.png" });
    expect(rawSpy).toHaveBeenCalledWith("m1", { project_path: "/repo", path: "img.png" }, 5000);

    const unsub = bridge.subscribeEvents((machineId, frame) => {
      receivedEvents.push({ machineId, action: frame.action });
    });
    expect(eventCb).not.toBeNull();
    eventCb!({
      machineId: "m1",
      frame: { type: "event", action: EventWorkroomMessage, machine_id: "m1", payload: {} },
    });
    expect(receivedEvents).toEqual([{ machineId: "m1", action: EventWorkroomMessage }]);
    unsub();
    expect(eventCb).toBeNull();
  });
});
