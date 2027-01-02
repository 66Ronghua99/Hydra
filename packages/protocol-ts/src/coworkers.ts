// ---- Coworkers & Persistent Multi-Agent Workrooms ----
// Wire constants and DTOs are auto-generated in ./generated/protocol.gen.ts and re-exported via ./types.ts.

import type {
  WorkroomMemberInviteSpec,
} from "./generated/protocol.gen.js";
import type {
  CreateWorkroomRequest,
  GetCoworkerResponse,
  GetWorkroomRequest,
  GetWorkroomResponse,
  ListCoworkersResponse,
  ListWorkroomsResponse,
  UpdateWorkroomRequest,
  WorkroomFeedFilter,
  WorkroomPauseReason,
  WorkroomSummary,
} from "./types.js";

export {
  ActionCreateWorkroom,
  ActionGetCoworker,
  ActionGetWorkroom,
  ActionGetWorkroomMemory,
  ActionListCoworkers,
  ActionListMemoryCandidates,
  ActionListMemoryRevisions,
  ActionListWorkrooms,
  ActionUpdateWorkroom,
} from "./generated/protocol.gen.js";

export type {
  GetCoworkerRequest,
  GetWorkroomMemoryRequest,
  GetWorkroomMemoryResponse,
  ListCoworkersRequest,
  ListMemoryCandidatesRequest,
  ListMemoryCandidatesResponse,
  ListMemoryRevisionsRequest,
  ListMemoryRevisionsResponse,
  ListWorkroomsRequest,
} from "./generated/protocol.gen.js";

export type {
  CreateWorkroomRequest,
  GetCoworkerResponse,
  GetWorkroomRequest,
  GetWorkroomResponse,
  ListCoworkersResponse,
  ListWorkroomsResponse,
  UpdateWorkroomRequest,
  WorkroomFeedFilter,
  WorkroomPauseReason,
};

export type CoworkerTrustStatus = "trusted" | "untrusted" | "modified";
export type WorkroomMemberStatus = "idle" | "running" | "waiting_input" | "error";
export type ContextHealthLevel = "fresh" | "warm" | "heavy";
export type WorkroomMemberRoleTag = "lead" | "sub_lead" | "assistant" | "member";
export type WorkroomStatus = "active" | "paused" | "completed" | "archived";

export type WorkroomMessageKind =
  | "message"
  | "handoff"
  | "escalation"
  | "completion"
  | "context_refresh"
  | "system_notice"
  | "fallback_reply";

export type WorkroomRosterEventKind =
  | "member_joined"
  | "member_left"
  | "member_spawned"
  | "member_destroyed"
  | "member_updated"
  | "member_aborted"
  | "member_refreshed"
  | "group_imported"
  | "group_synced"
  | "lead_changed"
  | "org_updated"
  | "workspaces_updated";

export type CoworkerDraftJobStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | (string & {});

export type GetWorkroomScope = "current_epoch" | "all";

export type WorkroomMemberSpec = WorkroomMemberInviteSpec;

export interface WorkroomActionRequest {
  room_id: string;
  reason?: string;
  prompt?: string;
  remove_worktrees?: boolean;
}

export interface WorkroomActionResponse {
  ok: boolean;
  workroom: WorkroomSummary;
}

export type WorkroomRefreshMode = "graceful" | "force";
export type WorkroomRefreshStatus = "wrapping_up" | "queued" | "reset" | "skipped";
export type MemoryCandidateStatus = "pending" | "promoted" | "dismissed";
export type MemoryRevisionTargetType = "coworker" | "workroom";

export type WorkroomScheduleLastStatus =
  | ""
  | "fired"
  | "skipped_busy"
  | "skipped_inactive"
  | "skipped_readonly"
  | "error";

export type CoworkerSetupMessageRole = "owner" | "assistant" | "system";

export type CoworkerSetupSessionStatus =
  | "idle"
  | "running"
  | "waiting_input"
  | "error"
  | "closed";

export type WorkroomGroupSyncMode = "manual" | "auto";

export type CoworkerGroupMemberTrustStatus =
  | "trusted"
  | "untrusted"
  | "modified"
  | "missing";
