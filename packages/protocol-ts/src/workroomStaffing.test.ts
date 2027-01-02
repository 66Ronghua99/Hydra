import { describe, expect, it } from "vitest";
import { canonicalWriteBytes } from "./canonical.js";
import {
  ActionCreateWorkroom,
  ActionDeleteWorkroom,
  ActionUpdateWorkroom,
  ActionUpdateWorkroomMemberAccess,
  EventWorkroomDeleted,
  isControlWriteAction,
  type CoworkerSummary,
  type CreateWorkroomRequest,
  type DeleteWorkroomRequest,
  type DeleteWorkroomResponse,
  type UpdateWorkroomMemberAccessRequest,
  type UpdateWorkroomMemberAccessResponse,
  type UpdateWorkroomRequest,
  type UpdateWorkroomResponse,
  type WorkroomDeletedEvent,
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
      "workspaces_updated",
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

  it("classifies delete_workroom and update_workroom_member_access as signed writes and serializes lifecycle payloads", () => {
    expect(isControlWriteAction(ActionDeleteWorkroom)).toBe(true);
    expect(isControlWriteAction(ActionUpdateWorkroomMemberAccess)).toBe(true);
    expect(isControlWriteAction(EventWorkroomDeleted)).toBe(false);

    const delReq: DeleteWorkroomRequest = { room_id: "rm-del-1", remove_worktrees: true };
    const canonDel = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-del-1",
        machine_id: "m-01",
        action: ActionDeleteWorkroom,
        issued_at: 1796220900,
        nonce: "nonce-del-1",
        payload: delReq,
      })
    );
    expect(canonDel).toBe(
      '{"action":"delete_workroom","issued_at":1796220900,"machine_id":"m-01","nonce":"nonce-del-1","payload":{"remove_worktrees":true,"room_id":"rm-del-1"},"req_id":"req-del-1"}'
    );

    const accessReq: UpdateWorkroomMemberAccessRequest = {
      room_id: "rm-del-1",
      coworker_id: "swarm",
      workspace_access: { ws1: "ro", ws2: "rw" },
    };
    const canonAccess = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-access-1",
        machine_id: "m-01",
        action: ActionUpdateWorkroomMemberAccess,
        issued_at: 1796220901,
        nonce: "nonce-access-1",
        payload: accessReq,
      })
    );
    expect(canonAccess).toBe(
      '{"action":"update_workroom_member_access","issued_at":1796220901,"machine_id":"m-01","nonce":"nonce-access-1","payload":{"coworker_id":"swarm","room_id":"rm-del-1","workspace_access":{"ws1":"ro","ws2":"rw"}},"req_id":"req-access-1"}'
    );

    const updateReq: UpdateWorkroomRequest = {
      room_id: "rm-del-1",
      charter: "Ship safely",
      remove_removed_worktrees: true,
    };
    const updateRes: UpdateWorkroomResponse = {
      ok: true,
      workroom: {
        id: "rm-del-1",
        title: "Test",
        status: "active",
        workspaces: [],
        max_autonomous_turns: 40,
        soft_escalate_turns: 10,
        autonomous_turns_since_owner: 0,
        needs_owner_attention: false,
        members: [],
        message_count: 0,
        created_at: 1,
        updated_at: 2,
      },
      reset_members: ["swarm"],
      removed_worktrees: ["/tmp/wt-1"],
    };
    const delRes: DeleteWorkroomResponse = {
      ok: true,
      room_id: "rm-del-1",
      removed_worktrees: ["/tmp/wt-1"],
    };
    const delEv: WorkroomDeletedEvent = {
      machine_id: "m-01",
      room_id: "rm-del-1",
      needs_boss_count: 0,
    };
    const accessRes: UpdateWorkroomMemberAccessResponse = {
      ok: true,
      member: {
        room_id: "rm-del-1",
        coworker_id: "swarm",
        scope_root: "",
        display_name: "Swarm",
        status: "idle",
        last_read_msg_id: 0,
        joined_at: 1,
        workspace_access: { ws1: "ro" },
      },
      workroom: updateRes.workroom,
      session_reset: true,
    };
    expect(updateReq.charter).toBe("Ship safely");
    expect(updateRes.reset_members).toEqual(["swarm"]);
    expect(delRes.removed_worktrees).toEqual(["/tmp/wt-1"]);
    expect(delEv.needs_boss_count).toBe(0);
    expect(accessRes.session_reset).toBe(true);
  });
});
