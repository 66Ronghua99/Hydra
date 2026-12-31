import { describe, expect, it } from "vitest";
import type { WorkroomMember, WorkroomMemberStatusEvent, WorkroomSummary } from "@hydra/protocol";
import {
  applyMemberStatusToWorkroom,
  mergePostMessageWorkroomSnapshot,
  mergeWorkroomInList,
  mergeWorkroomSummary,
} from "./workroomState.js";

/** Deterministic Mulberry32 PRNG for 100% reproducible stateful fuzzing. */
function createRng(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(prob = 0.5): boolean {
      return next() < prob;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    shuffle<T>(items: T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    },
  };
}

function makeMember(overrides: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-fuzz-1",
    coworker_id: "lead",
    scope_root: "",
    display_name: "Lead",
    status: "idle",
    session_id: "sess-1",
    session_agent_type: "agy",
    last_read_msg_id: 0,
    unread_count: 0,
    joined_at: 1700000000,
    last_active_at: 1700000000,
    consecutive_failures: 0,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-fuzz-1",
    title: "Fuzz Workroom",
    goal: "Verify monotonic workroom state merges under out-of-order HTTP & WS traffic",
    status: "active",
    lead_coworker_id: "lead",
    workspaces: [],
    members: [makeMember()],
    max_autonomous_turns: 40,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    message_count: 0,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

type InboundAction =
  | { kind: "ws_member_status"; ev: WorkroomMemberStatusEvent }
  | { kind: "ws_room_updated"; room: WorkroomSummary }
  | { kind: "http_post_resp"; room: WorkroomSummary; postedMsgId: number };

describe("workroomState property-based stateful fuzzing (350+ out-of-order HTTP/WS traces)", () => {
  it("preserves monotonic read watermarks, epoch/roster progress, and fast-turn terminal states across 300 randomized multi-turn traces", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rng = createRng(0x517cc1b7 ^ (seed * 1597334677));
      const memberIds = rng.bool(0.5) ? ["lead", "dev"] : ["lead", "dev", "qa"];

      let msgSeq = 1;
      let ts = 1700000000;
      let rosterRev = 1;
      let epochMsgId = 0;

      // Ground-truth server room state
      let serverRoom = makeRoom({
        roster_rev: rosterRev,
        members: memberIds.map((id, idx) =>
          makeMember({
            coworker_id: id,
            display_name: id.toUpperCase(),
            session_id: `sess-${id}-0`,
            status: "idle",
            last_read_msg_id: 0,
            last_active_at: ts + idx,
          })
        ),
      });

      // Client state starts synchronized with initial room
      let clientRoom: WorkroomSummary = structuredClone(serverRoom);
      const turns = rng.int(4, 10);

      for (let turn = 0; turn < turns; turn++) {
        const targetId = rng.pick(memberIds);
        const ownerMsgId = ++msgSeq;
        ts += rng.int(1, 3);

        // Server step 1: Owner posts message -> server updates room metadata & wakes target member
        const preWakeupRoom: WorkroomSummary = {
          ...structuredClone(serverRoom),
          message_count: ownerMsgId,
          updated_at: ts,
          needs_owner_attention: false,
        };

        const runningMember: WorkroomMember = {
          ...serverRoom.members.find((m) => m.coworker_id === targetId)!,
          status: "running",
          last_read_msg_id: ownerMsgId,
          unread_count: 0,
          last_active_at: ts,
        };
        const postWakeupRoom: WorkroomSummary = {
          ...preWakeupRoom,
          members: serverRoom.members.map((m) => (m.coworker_id === targetId ? runningMember : m)),
        };

        // Server step 2: Turn finishes rapidly (or enters waiting_input/error)
        const terminalStatus = rng.pick(["idle", "idle", "idle", "waiting_input", "error"] as const);
        const hasReplyMsg = terminalStatus === "idle" && rng.bool(0.7);
        const finishTs = ts + (rng.bool(0.4) ? 0 : 1);
        const finishMsgCount = hasReplyMsg ? ++msgSeq : ownerMsgId;
        const terminalMember: WorkroomMember = {
          ...runningMember,
          status: terminalStatus,
          last_active_at: finishTs,
          last_error: terminalStatus === "error" ? "transient cli error" : "",
        };

        // Occasionally advance epoch or roster_rev
        if (rng.bool(0.2)) {
          epochMsgId = ownerMsgId;
        }
        if (rng.bool(0.2)) {
          rosterRev++;
        }

        const finishedRoom: WorkroomSummary = {
          ...postWakeupRoom,
          message_count: finishMsgCount,
          updated_at: finishTs,
          roster_rev: rosterRev,
          feed_epoch_msg_id: epochMsgId || undefined,
          needs_owner_attention: hasReplyMsg || terminalStatus === "waiting_input",
          members: postWakeupRoom.members.map((m) =>
            m.coworker_id === targetId ? terminalMember : m
          ),
        };
        serverRoom = finishedRoom;

        // Build the exact set of frames/responses this turn produces:
        // Note: WS frames for a given connection arrive in server order (`preWakeup -> running -> terminal`),
        // while HTTP `PostWorkroomMessageResponse` (`postWakeupRoom`) and delayed/out-of-order
        // `EventWorkroomUpdated` snapshots can race anywhere in the turn!
        const wsStream: InboundAction[] = [
          { kind: "ws_room_updated", room: preWakeupRoom },
          {
            kind: "ws_member_status",
            ev: { machine_id: "m-fuzz-1", room_id: serverRoom.id, member: runningMember },
          },
          {
            kind: "ws_member_status",
            ev: { machine_id: "m-fuzz-1", room_id: serverRoom.id, member: terminalMember },
          },
        ];
        if (hasReplyMsg) {
          wsStream.push({ kind: "ws_room_updated", room: finishedRoom });
        }

        // Inject the HTTP PostWorkroomMessageResponse at ANY position (including AFTER terminal WS event!)
        const httpResp: InboundAction = {
          kind: "http_post_resp",
          room: postWakeupRoom,
          postedMsgId: ownerMsgId,
        };
        const insertAt = rng.int(0, wsStream.length);
        const deliveryOrder = [
          ...wsStream.slice(0, insertAt),
          httpResp,
          ...wsStream.slice(insertAt),
        ];

        // Occasionally inject a stale duplicate pre-terminal EventWorkroomUpdated at the tail
        if (rng.bool(0.35) && hasReplyMsg) {
          deliveryOrder.push({ kind: "ws_room_updated", room: postWakeupRoom });
        }

        let observedTerminalForThisTurn = false;
        for (const action of deliveryOrder) {
          const prev = clientRoom;
          let next: WorkroomSummary;
          if (action.kind === "ws_member_status") {
            next = applyMemberStatusToWorkroom(prev, action.ev);
            if (
              action.ev.member.coworker_id === targetId &&
              action.ev.member.last_read_msg_id === ownerMsgId &&
              action.ev.member.status !== "running"
            ) {
              observedTerminalForThisTurn = true;
            }
          } else if (action.kind === "ws_room_updated") {
            next = mergeWorkroomInList([prev], action.room)[0]!;
          } else {
            next = mergePostMessageWorkroomSnapshot(prev, action.room, action.postedMsgId);
          }

          // INVARIANT 1: Read watermark monotonicity (never regresses on summary/post merges).
          if (action.kind !== "ws_member_status") {
            for (const prevM of prev.members) {
              const nextM = next.members.find((m) => m.coworker_id === prevM.coworker_id);
              expect(
                nextM?.last_read_msg_id ?? -1,
                `seed=${seed} turn=${turn} member=${prevM.coworker_id} watermark regressed`
              ).toBeGreaterThanOrEqual(prevM.last_read_msg_id);
            }
          }

          // INVARIANT 2: Epoch & roster_rev monotonicity.
          expect(next.feed_epoch_msg_id ?? 0, `seed=${seed} epoch regressed`).toBeGreaterThanOrEqual(
            prev.feed_epoch_msg_id ?? 0
          );
          expect(next.roster_rev ?? 0, `seed=${seed} roster_rev regressed`).toBeGreaterThanOrEqual(
            prev.roster_rev ?? 0
          );

          // INVARIANT 3: Fast-turn terminal protection — once client observed terminal status
          // (idle/waiting_input/error) for ownerMsgId, neither late HTTP PostWorkroomMessageResponse
          // nor stale EventWorkroomUpdated may regress target back to "running"!
          if (observedTerminalForThisTurn && action.kind !== "ws_member_status") {
            const targetAfter = next.members.find((m) => m.coworker_id === targetId);
            expect(
              targetAfter?.status,
              `seed=${seed} turn=${turn} kind=${action.kind} clobbered terminal ${terminalStatus} back to running`
            ).toBe(terminalStatus);
          }

          // INVARIANT 4: Genuine new turn MUST transition to running (never wrongly stuck on idle)
          // when HTTP PostWorkroomMessageResponse(ownerMsgId) arrives BEFORE terminal WS event.
          if (
            !observedTerminalForThisTurn &&
            action.kind === "http_post_resp" &&
            action.postedMsgId === ownerMsgId
          ) {
            const targetAfter = next.members.find((m) => m.coworker_id === targetId);
            expect(
              targetAfter?.status,
              `seed=${seed} turn=${turn} genuine new turn stuck on ${targetAfter?.status} instead of running`
            ).toBe("running");
          }

          clientRoom = next;
        }

        // At the end of every turn, client member status MUST match ground-truth server terminal status!
        const finalTarget = clientRoom.members.find((m) => m.coworker_id === targetId);
        expect(
          finalTarget?.status,
          `seed=${seed} turn=${turn} final status diverged from server`
        ).toBe(terminalStatus);
        expect(finalTarget?.last_read_msg_id).toBe(ownerMsgId);
      }
    }
  });

  it("never resurrects a gracefully refreshed member session from stale pre-refresh snapshots across 100 randomized permutations", () => {
    const rng = createRng(0xfeedface);

    for (let i = 0; i < 100; i++) {
      const readId = rng.int(5, 500);
      const refreshedRoom = makeRoom({
        message_count: readId,
        updated_at: 1700001000 + i,
        members: [
          makeMember({
            coworker_id: "dev",
            status: "idle",
            session_id: "",
            pending_refresh_summary: `Handoff summary #${i}`,
            last_read_msg_id: readId,
          }),
        ],
      });

      const stalePreRefresh = makeRoom({
        message_count: readId - rng.int(0, 2),
        updated_at: 1700001000 + i - rng.int(0, 5),
        members: [
          makeMember({
            coworker_id: "dev",
            status: rng.pick(["running", "waiting_input"]),
            session_id: `old-sess-${i}`,
            pending_refresh_summary: "",
            last_read_msg_id: readId - rng.int(0, 3),
          }),
        ],
      });

      const mergedSummary = mergeWorkroomSummary(refreshedRoom, stalePreRefresh);
      expect(mergedSummary.members[0]?.status, `iter ${i} summary`).toBe("idle");
      expect(mergedSummary.members[0]?.session_id, `iter ${i} summary`).toBe("");
      expect(mergedSummary.members[0]?.pending_refresh_summary, `iter ${i} summary`).toBe(
        `Handoff summary #${i}`
      );

      const mergedPost = mergePostMessageWorkroomSnapshot(
        refreshedRoom,
        stalePreRefresh,
        readId
      );
      expect(mergedPost.members[0]?.status, `iter ${i} post`).toBe("idle");
      expect(mergedPost.members[0]?.session_id, `iter ${i} post`).toBe("");
      expect(mergedPost.members[0]?.pending_refresh_summary, `iter ${i} post`).toBe(
        `Handoff summary #${i}`
      );
    }
  });
});
