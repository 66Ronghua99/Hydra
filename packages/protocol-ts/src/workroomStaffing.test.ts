import { describe, expect, it } from "vitest";
import { canonicalWriteBytes } from "./canonical.js";
import {
  ActionCreateWorkroom,
  ActionUpdateWorkroom,
  type CoworkerSummary,
  type CreateWorkroomRequest,
  type UpdateWorkroomRequest,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomRosterEventKind,
  type WorkroomSummary,
} from "./index.js";

describe("AI-Native Workroom staffing protocol types & canonical write parity", () => {
  it("serializes allow_lead_staffing and max_concurrent_turns deterministically in CreateWorkroomRequest and UpdateWorkroomRequest", () => {
    const createPayload: CreateWorkroomRequest = {
      title: "Autonomous Room",
      workspaces: [],
      members: [{ coworker_id: "xqc" }],
      allow_lead_staffing: false,
      max_concurrent_turns: 4,
    };
    const canonCreate = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-staffing-create-1",
        machine_id: "m-01",
        action: ActionCreateWorkroom,
        issued_at: 1796220800,
        nonce: "nonce-staffing-1",
        payload: createPayload,
      })
    );
    expect(canonCreate).toBe(
      '{"action":"create_workroom","issued_at":1796220800,"machine_id":"m-01","nonce":"nonce-staffing-1","payload":{"allow_lead_staffing":false,"max_concurrent_turns":4,"members":[{"coworker_id":"xqc"}],"title":"Autonomous Room","workspaces":[]},"req_id":"req-staffing-create-1"}'
    );

    const updatePayload: UpdateWorkroomRequest = {
      room_id: "rm-staff-1",
      allow_lead_staffing: true,
      max_concurrent_turns: 12,
    };
    const canonUpdate = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-staffing-update-1",
        machine_id: "m-01",
        action: ActionUpdateWorkroom,
        issued_at: 1796220801,
        nonce: "nonce-staffing-2",
        payload: updatePayload,
      })
    );
    expect(canonUpdate).toBe(
      '{"action":"update_workroom","issued_at":1796220801,"machine_id":"m-01","nonce":"nonce-staffing-2","payload":{"allow_lead_staffing":true,"max_concurrent_turns":12,"room_id":"rm-staff-1"},"req_id":"req-staffing-update-1"}'
    );
  });

  it("supports ephemeral/created_by/origin_room_id metadata and all autonomous staffing roster event kinds", () => {
    const coworker: CoworkerSummary = {
      id: "perf-helper",
      scope_root: "",
      name: "Perf Helper",
      title: "Profiler",
      runtime: { cli: "codex" },
      permissions: { cli_permission: "workspace-write" },
      trust_status: "trusted",
      config_hash: "h-1",
      created_by: "lead:xqc",
      origin_room_id: "rm-staff-1",
      ephemeral: true,
      updated_at: 1796220800,
    };
    expect(coworker.created_by).toBe("lead:xqc");
    expect(coworker.origin_room_id).toBe("rm-staff-1");
    expect(coworker.ephemeral).toBe(true);

    const member: WorkroomMember = {
      room_id: "rm-staff-1",
      coworker_id: "perf-helper",
      scope_root: "",
      display_name: "Perf Helper",
      status: "idle",
      last_read_msg_id: 0,
      joined_at: 1796220800,
      ephemeral: true,
      created_by: "lead:xqc",
    };

    const room: WorkroomSummary = {
      id: "rm-staff-1",
      title: "Autonomous Room",
      status: "active",
      lead_coworker_id: "xqc",
      workspaces: [],
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      allow_lead_staffing: true,
      max_concurrent_turns: 8,
      members: [member],
      message_count: 1,
      created_at: 1796220800,
      updated_at: 1796220800,
    };
    expect(room.allow_lead_staffing).toBe(true);
    expect(room.max_concurrent_turns).toBe(8);
    expect(room.members[0]?.ephemeral).toBe(true);
    expect(room.members[0]?.created_by).toBe("lead:xqc");

    const kinds: WorkroomRosterEventKind[] = [
      "member_spawned",
      "member_destroyed",
      "member_updated",
      "member_aborted",
      "member_refreshed",
      "member_joined",
      "member_left",
    ];
    for (const kind of kinds) {
      const msg: WorkroomMessage = {
        id: 100,
        room_id: "rm-staff-1",
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "system_notice",
        body_md: `Event ${kind}`,
        meta: {
          roster_event_kind: kind,
          actor_id: "xqc",
          added_members: kind === "member_spawned" ? ["perf-helper"] : undefined,
          removed_members: kind === "member_destroyed" ? ["perf-helper"] : undefined,
          updated_members:
            kind === "member_updated" ||
            kind === "member_aborted" ||
            kind === "member_refreshed"
              ? ["perf-helper"]
              : undefined,
        },
        created_at: 1796220800,
      };
      expect(msg.meta?.actor_id).toBe("xqc");
      expect(msg.meta?.roster_event_kind).toBe(kind);
    }
  });
});
