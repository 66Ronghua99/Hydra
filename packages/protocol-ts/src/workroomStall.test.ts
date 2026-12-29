import { describe, expect, it } from "vitest";
import { canonicalWriteBytes } from "./canonical.js";
import {
  ActionCreateWorkroom,
  ActionUpdateWorkroom,
  type CreateWorkroomRequest,
  type UpdateWorkroomRequest,
} from "./coworkers.js";

describe("Workroom stall config canonical write parity (Go <-> TS)", () => {
  it("matches Go TestWorkroomStallConfigCanonicalWriteParity byte-for-byte with explicit 0", () => {
    const createPayload: CreateWorkroomRequest = {
      title: "Stall Room",
      workspaces: [],
      members: [{ coworker_id: "zerg" }],
      turn_stall_warn_sec: 0,
      turn_stall_hard_sec: 1800,
    };
    const canonCreate = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-wrm-stall-create-1",
        machine_id: "m-01",
        action: ActionCreateWorkroom,
        issued_at: 1796220700,
        nonce: "nonce-wrm-stall-1",
        payload: createPayload,
      })
    );
    expect(canonCreate).toBe(
      '{"action":"create_workroom","issued_at":1796220700,"machine_id":"m-01","nonce":"nonce-wrm-stall-1","payload":{"members":[{"coworker_id":"zerg"}],"title":"Stall Room","turn_stall_hard_sec":1800,"turn_stall_warn_sec":0,"workspaces":[]},"req_id":"req-wrm-stall-create-1"}'
    );

    const updatePayload: UpdateWorkroomRequest = {
      room_id: "rm-001",
      turn_stall_warn_sec: 0,
      turn_stall_hard_sec: 1800,
    };
    const canonUpdate = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-wrm-stall-update-1",
        machine_id: "m-01",
        action: ActionUpdateWorkroom,
        issued_at: 1796220701,
        nonce: "nonce-wrm-stall-2",
        payload: updatePayload,
      })
    );
    expect(canonUpdate).toBe(
      '{"action":"update_workroom","issued_at":1796220701,"machine_id":"m-01","nonce":"nonce-wrm-stall-2","payload":{"room_id":"rm-001","turn_stall_hard_sec":1800,"turn_stall_warn_sec":0},"req_id":"req-wrm-stall-update-1"}'
    );
  });
});
