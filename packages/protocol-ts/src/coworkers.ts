// ---- Coworkers & Persistent Multi-Agent Workrooms ----

import type {
  LiveActivity,
  PendingInteraction,
  PermissionMode,
  PromptAttachment,
} from "./types.js";

// Read RPC actions
export const ActionListCoworkers = "list_coworkers" as const;
export const ActionGetCoworker = "get_coworker" as const;
export const ActionListWorkrooms = "list_workrooms" as const;
export const ActionGetWorkroom = "get_workroom" as const;
export const ActionGetWorkroomMemory = "get_workroom_memory" as const;
export const ActionListMemoryCandidates = "list_memory_candidates" as const;
export const ActionListMemoryRevisions = "list_memory_revisions" as const;
export const ActionListWorkroomSchedules = "list_workroom_schedules" as const;
export const ActionListCoworkerSkills = "list_coworker_skills" as const;
export const ActionGetCoworkerSkill = "get_coworker_skill" as const;
export const ActionGetCoworkerSetupSession = "get_coworker_setup_session" as const;
export const ActionListCoworkerGroups = "list_coworker_groups" as const;
export const ActionGetCoworkerGroup = "get_coworker_group" as const;
export const ActionPreviewWorkroomGroupSync = "preview_workroom_group_sync" as const;

// Write RPC actions (Ed25519 signed via ControlGuard)
export const ActionCreateCoworker = "create_coworker" as const;
export const ActionUpdateCoworker = "update_coworker" as const;
export const ActionDeleteCoworker = "delete_coworker" as const;
export const ActionTrustCoworker = "trust_coworker" as const;
export const ActionAIDraftCoworker = "ai_draft_coworker" as const;
export const ActionCancelCoworkerDraft = "cancel_coworker_draft" as const;
export const ActionDismissCoworkerDraft = "dismiss_coworker_draft" as const;
export const ActionCreateWorkroom = "create_workroom" as const;
export const ActionUpdateWorkroom = "update_workroom" as const;
export const ActionPostWorkroomMessage = "post_workroom_message" as const;
export const ActionPauseWorkroom = "pause_workroom" as const;
export const ActionResumeWorkroom = "resume_workroom" as const;
export const ActionAcknowledgeWorkroom = "acknowledge_workroom" as const;
export const ActionArchiveWorkroom = "archive_workroom" as const;
export const ActionUnarchiveWorkroom = "unarchive_workroom" as const;
export const ActionInviteWorkroomMember = "invite_workroom_member" as const;
export const ActionRemoveWorkroomMember = "remove_workroom_member" as const;
export const ActionSetWorkroomLead = "set_workroom_lead" as const;
export const ActionRefreshWorkroomMember = "refresh_workroom_member" as const;
export const ActionRefreshWorkroomAll = "refresh_workroom_all" as const;
export const ActionAbortWorkroomMember = "abort_workroom_member" as const;
export const ActionUpdateWorkroomMemory = "update_workroom_memory" as const;
export const ActionPromoteMemoryCandidate = "promote_memory_candidate" as const;
export const ActionDismissMemoryCandidate = "dismiss_memory_candidate" as const;
export const ActionRollbackMemoryRevision = "rollback_memory_revision" as const;
export const ActionCreateWorkroomSchedule = "create_workroom_schedule" as const;
export const ActionUpdateWorkroomSchedule = "update_workroom_schedule" as const;
export const ActionDeleteWorkroomSchedule = "delete_workroom_schedule" as const;
export const ActionTriggerWorkroomSchedule = "trigger_workroom_schedule" as const;
export const ActionDeleteCoworkerSkill = "delete_coworker_skill" as const;
export const ActionStartCoworkerSetupSession = "start_coworker_setup_session" as const;
export const ActionSendCoworkerSetupPrompt = "send_coworker_setup_prompt" as const;
export const ActionRespondCoworkerSetupInteraction =
  "respond_coworker_setup_interaction" as const;
export const ActionAbortCoworkerSetupTurn = "abort_coworker_setup_turn" as const;
export const ActionCloseCoworkerSetupSession = "close_coworker_setup_session" as const;
export const ActionCreateCoworkerGroup = "create_coworker_group" as const;
export const ActionUpdateCoworkerGroup = "update_coworker_group" as const;
export const ActionDeleteCoworkerGroup = "delete_coworker_group" as const;
export const ActionImportGroupToWorkroom = "import_group_to_workroom" as const;
export const ActionSyncWorkroomGroup = "sync_workroom_group" as const;
export const ActionUpdateWorkroomGroupLink = "update_workroom_group_link" as const;
export const ActionUpdateWorkroomOrg = "update_workroom_org" as const;

// WebSocket event constants
export const EventCoworkerRosterUpdated = "coworker.roster_updated" as const;
export const EventCoworkerGroupsUpdated = "coworker.groups_updated" as const;
export const EventCoworkerDraftJobUpdated = "coworker.draft_job_updated" as const;
export const EventCoworkerSetupSessionUpdated =
  "coworker.setup_session_updated" as const;
export const EventWorkroomUpdated = "workroom.updated" as const;
export const EventWorkroomMessage = "workroom.message" as const;
export const EventWorkroomMemberStatus = "workroom.member_status" as const;
export const EventWorkroomSchedulesUpdated = "workroom.schedules_updated" as const;

// ---- Core Coworker & Workroom DTOs ----

export interface CoworkerRuntimeSpec {
  cli: string;
  model?: string;
  effort?: string;
  agent_mode?: string;
}

export interface CoworkerPermissionsSpec {
  cli_permission: PermissionMode | (string & {});
}

export type CoworkerTrustStatus = "trusted" | "untrusted" | "modified";

export interface CoworkerSummary {
  id: string;
  scope_root: string;
  name: string;
  title: string;
  avatar?: string;
  color?: string;
  description?: string;
  runtime: CoworkerRuntimeSpec;
  permissions: CoworkerPermissionsSpec;
  skills?: string[];
  trust_status: CoworkerTrustStatus;
  config_hash: string;
  soul_preview?: string;
  validation_error?: string;
  pending_memory_candidates?: number;
  private_skill_count?: number;
  updated_at: number;
}

export interface CoworkerDetail {
  summary: CoworkerSummary;
  soul_md: string;
  memory_md: string;
}

export interface CoworkerTemplate {
  id: string;
  category: string;
  name: string;
  title: string;
  avatar?: string;
  color?: string;
  description: string;
  runtime: CoworkerRuntimeSpec;
  permissions: CoworkerPermissionsSpec;
  skills?: string[];
  soul_md: string;
}

export interface WorkroomGitWorktree {
  enabled: boolean;
  branch?: string;
  base_ref?: string;
  worktree_path?: string;
}

export interface WorkroomWorkspaceMount {
  id: string;
  path: string;
  label: string;
  access: "rw" | "ro";
  is_primary: boolean;
  git_worktree?: WorkroomGitWorktree | null;
}

export interface WorkroomMemberSession {
  id: number;
  session_agent_type: string;
  session_id: string;
  handoff_summary?: string;
  started_at: number;
  ended_at?: number;
}

export type WorkroomMemberStatus = "idle" | "running" | "waiting_input" | "error";

export type ContextHealthLevel = "fresh" | "warm" | "heavy";

export interface WorkroomMemberContextHealth {
  level: ContextHealthLevel;
  turn_count: number;
  total_bytes: number;
  compaction_count: number;
  last_input_tokens?: number;
  context_window_tokens?: number;
}

export type WorkroomMemberRoleTag = "lead" | "sub_lead" | "assistant" | "member";

export interface WorkroomMember {
  room_id: string;
  coworker_id: string;
  scope_root: string;
  display_name: string;
  title?: string;
  avatar?: string;
  color?: string;
  role_tag?: WorkroomMemberRoleTag;
  reports_to?: string;
  room_mandate?: string;
  workspace_access?: Record<string, "rw" | "ro">;
  session_agent_type?: string;
  session_id?: string;
  status: WorkroomMemberStatus;
  last_error?: string;
  consecutive_failures: number;
  last_read_msg_id: number;
  seen_roster_rev?: number;
  unread_count?: number;
  pending_refresh_summary?: string;
  context_health?: WorkroomMemberContextHealth;
  joined_at: number;
  last_active_at: number;
  sessions?: WorkroomMemberSession[];
}

export type WorkroomStatus = "active" | "paused" | "completed" | "archived";

export type WorkroomPauseReason =
  | ""
  | "owner_paused"
  | "hard_fuse"
  | "needs_owner"
  | "readonly_mode";

export interface WorkroomSummary {
  id: string;
  title: string;
  goal?: string;
  charter?: string;
  roster_rev?: number;
  status: WorkroomStatus;
  pause_reason?: WorkroomPauseReason;
  lead_coworker_id?: string;
  workspaces: WorkroomWorkspaceMount[];
  linked_groups?: WorkroomLinkedGroupSummary[];
  max_autonomous_turns: number;
  soft_escalate_turns: number;
  turn_stall_warn_sec?: number;
  turn_stall_hard_sec?: number;
  autonomous_turns_since_owner: number;
  needs_owner_attention: boolean;
  auto_rotate_on_idle?: boolean;
  completion_summary?: string;
  members: WorkroomMember[];
  message_count: number;
  active_schedule_count?: number;
  feed_epoch_msg_id?: number;
  feed_epoch_count?: number;
  earlier_message_count?: number;
  created_at: number;
  updated_at: number;
  archived_at?: number;
}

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
  | "group_imported"
  | "group_synced"
  | "lead_changed"
  | "org_updated";

export interface WorkroomMessageMeta {
  schedule_id?: string;
  schedule_name?: string;
  cron_expr?: string;
  timezone?: string;
  manual_trigger?: boolean;
  roster_event_kind?: WorkroomRosterEventKind;
  roster_rev?: number;
  group_id?: string;
  group_name?: string;
  added_members?: string[];
  removed_members?: string[];
  updated_members?: string[];
  charter_updated?: boolean;
  lead_coworker_id?: string;
}

export interface WorkroomMessage {
  id: number;
  room_id: string;
  sender_type: "owner" | "coworker" | "system" | "schedule";
  sender_id: string;
  recipients: string[];
  kind: WorkroomMessageKind;
  ref_msg_id?: number;
  body_md: string;
  attachments?: PromptAttachment[];
  meta?: WorkroomMessageMeta;
  created_at: number;
}

// ---- RPC Request & Response Payloads ----

export interface CoworkerScopeSummary {
  scope_root: string;
  name: string;
  is_git_repo: boolean;
  coworker_count: number;
}

export interface ListCoworkersRequest {
  scope_root?: string;
  include_templates?: boolean;
}

export interface ListCoworkersResponse {
  machine_id: string;
  coworkers: CoworkerSummary[];
  known_scopes?: CoworkerScopeSummary[];
  templates?: CoworkerTemplate[];
  draft_jobs?: CoworkerDraftJob[];
}

export interface GetCoworkerRequest {
  id: string;
  scope_root?: string;
}

export interface GetCoworkerResponse {
  coworker: CoworkerDetail;
}

export interface CreateCoworkerRequest {
  id: string;
  scope_root?: string;
  name: string;
  title: string;
  avatar?: string;
  color?: string;
  description?: string;
  runtime: CoworkerRuntimeSpec;
  permissions: CoworkerPermissionsSpec;
  skills?: string[];
  soul_md: string;
  memory_md?: string;
  template_id?: string;
  auto_trust?: boolean;
}

export interface CreateCoworkerResponse {
  ok: boolean;
  coworker: CoworkerDetail;
}

export interface UpdateCoworkerRequest {
  id: string;
  scope_root?: string;
  name?: string;
  title?: string;
  avatar?: string;
  color?: string;
  description?: string;
  runtime?: CoworkerRuntimeSpec;
  permissions?: CoworkerPermissionsSpec;
  skills?: string[];
  soul_md?: string;
  memory_md?: string;
}

export interface UpdateCoworkerResponse {
  ok: boolean;
  coworker: CoworkerDetail;
}

export interface DeleteCoworkerRequest {
  id: string;
  scope_root?: string;
}

export interface DeleteCoworkerResponse {
  ok: boolean;
}

export interface TrustCoworkerRequest {
  id: string;
  scope_root: string;
  config_hash: string;
  trusted: boolean;
}

export interface TrustCoworkerResponse {
  ok: boolean;
  coworker: CoworkerSummary;
}

export type CoworkerDraftJobStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | (string & {});

export interface CoworkerDraftJob {
  job_id: string;
  machine_id: string;
  status: CoworkerDraftJobStatus;
  prompt: string;
  cli: string;
  model?: string;
  effort?: string;
  scope_root?: string;
  started_at: number;
  updated_at: number;
  error?: string;
  coworker?: CoworkerSummary;
}

export interface AIDraftCoworkerRequest {
  prompt: string;
  cli?: string;
  model?: string;
  effort?: string;
  scope_root?: string;
}

export interface AIDraftCoworkerResponse {
  ok: boolean;
  job: CoworkerDraftJob;
}

export interface CancelCoworkerDraftRequest {
  job_id: string;
}

export interface CancelCoworkerDraftResponse {
  ok: boolean;
  job?: CoworkerDraftJob;
}

export interface DismissCoworkerDraftRequest {
  job_id: string;
}

export interface DismissCoworkerDraftResponse {
  ok: boolean;
}

export interface ListWorkroomsRequest {
  status?: WorkroomStatus | "all" | (string & {});
  include_archived?: boolean;
}

export interface ListWorkroomsResponse {
  machine_id: string;
  workrooms: WorkroomSummary[];
  needs_boss_count: number;
}

export type GetWorkroomScope = "current_epoch" | "all";

export interface GetWorkroomRequest {
  room_id: string;
  before_msg_id?: number;
  after_msg_id?: number;
  limit?: number;
  scope?: GetWorkroomScope;
}

export interface GetWorkroomResponse {
  machine_id: string;
  workroom: WorkroomSummary;
  messages: WorkroomMessage[];
  has_more: boolean;
  referenced_messages?: WorkroomMessage[];
}

export interface WorkroomMemberSpec {
  coworker_id: string;
  scope_root?: string;
  workspace_access?: Record<string, "rw" | "ro">;
  role_tag?: WorkroomMemberRoleTag;
  reports_to?: string;
  room_mandate?: string;
}

export interface CreateWorkroomRequest {
  title: string;
  goal?: string;
  charter?: string;
  lead_coworker_id?: string;
  workspaces?: WorkroomWorkspaceMount[];
  members?: WorkroomMemberSpec[];
  linked_groups?: WorkroomLinkedGroupSpec[];
  max_autonomous_turns?: number;
  soft_escalate_turns?: number;
  turn_stall_warn_sec?: number;
  turn_stall_hard_sec?: number;
  auto_rotate_on_idle?: boolean;
}

export interface CreateWorkroomResponse {
  ok: boolean;
  workroom: WorkroomSummary;
  initial_message?: WorkroomMessage;
  import_reports?: GroupSyncReport[];
}

export interface UpdateWorkroomRequest {
  room_id: string;
  title?: string;
  goal?: string;
  workspaces?: WorkroomWorkspaceMount[];
  max_autonomous_turns?: number;
  soft_escalate_turns?: number;
  turn_stall_warn_sec?: number;
  turn_stall_hard_sec?: number;
  auto_rotate_on_idle?: boolean;
}

export interface UpdateWorkroomResponse {
  ok: boolean;
  workroom: WorkroomSummary;
}

export interface PostWorkroomMessageRequest {
  room_id: string;
  recipients: string[];
  kind?: WorkroomMessageKind;
  body_md: string;
  ref_msg_id?: number;
  attachments?: PromptAttachment[];
}

export interface PostWorkroomMessageResponse {
  ok: boolean;
  message: WorkroomMessage;
  workroom?: WorkroomSummary;
}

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

export interface AcknowledgeWorkroomRequest {
  room_id: string;
}

export interface AcknowledgeWorkroomResponse {
  ok: boolean;
  workroom: WorkroomSummary;
}

export interface UnarchiveWorkroomRequest {
  room_id: string;
}

export interface UnarchiveWorkroomResponse {
  ok: boolean;
  workroom: WorkroomSummary;
}

export interface InviteWorkroomMemberRequest {
  room_id: string;
  coworker_id: string;
  scope_root?: string;
  workspace_access?: Record<string, "rw" | "ro">;
  role_tag?: WorkroomMemberRoleTag;
  reports_to?: string;
  room_mandate?: string;
  set_as_lead?: boolean;
  notify_lead?: boolean;
}

export interface RemoveWorkroomMemberRequest {
  room_id: string;
  coworker_id: string;
  notify_lead?: boolean;
}

export interface SetWorkroomLeadRequest {
  room_id: string;
  lead_coworker_id: string;
}

export type WorkroomRefreshMode = "graceful" | "force";
export type WorkroomRefreshStatus = "wrapping_up" | "queued" | "reset" | "skipped";

export interface RefreshWorkroomMemberRequest {
  room_id: string;
  coworker_id: string;
  handoff_summary?: string;
  mode?: WorkroomRefreshMode;
  note?: string;
}

export interface RefreshWorkroomMemberResponse {
  ok: boolean;
  mode?: WorkroomRefreshMode;
  status?: WorkroomRefreshStatus;
  member: WorkroomMember;
}

export interface RefreshWorkroomAllRequest {
  room_id: string;
  mode?: WorkroomRefreshMode;
  note?: string;
}

export interface RefreshWorkroomAllResponse {
  ok: boolean;
  mode?: WorkroomRefreshMode;
  wrapping_up?: string[];
  queued?: string[];
  reset?: string[];
  skipped?: string[];
  epoch_marker_msg_id?: number;
  workroom: WorkroomSummary;
}

export interface AbortWorkroomMemberRequest {
  room_id: string;
  coworker_id: string;
}

// ---- L1 Room Memory, L2 Staging Queue & Local Revision History ----

export type MemoryCandidateStatus = "pending" | "promoted" | "dismissed";
export type MemoryRevisionTargetType = "coworker" | "workroom";

export interface MemoryCandidate {
  id: number;
  scope_root?: string;
  coworker_id: string;
  room_id: string;
  room_title: string;
  entry_md: string;
  flagged_reason?: string;
  status: MemoryCandidateStatus;
  created_at: number;
  resolved_at?: number;
}

export interface MemoryRevision {
  id: number;
  target_type: MemoryRevisionTargetType;
  scope_root?: string;
  coworker_id?: string;
  room_id?: string;
  actor: string;
  action: string;
  diff_summary?: string;
  content_md: string;
  sha256: string;
  created_at: number;
}

export interface GetWorkroomMemoryRequest {
  room_id: string;
}

export interface GetWorkroomMemoryResponse {
  room_id: string;
  content_md: string;
  sha256: string;
  bytes: number;
  limit_bytes: number;
  inline_budget_bytes: number;
}

export interface UpdateWorkroomMemoryRequest {
  room_id: string;
  content_md: string;
  expected_hash?: string;
}

export interface UpdateWorkroomMemoryResponse {
  ok: boolean;
  room_id: string;
  content_md: string;
  sha256: string;
  bytes: number;
  limit_bytes: number;
  inline_budget_bytes: number;
}

export interface ListMemoryCandidatesRequest {
  scope_root?: string;
  coworker_id?: string;
  room_id?: string;
  status?: MemoryCandidateStatus | "all";
}

export interface ListMemoryCandidatesResponse {
  candidates: MemoryCandidate[];
}

export interface PromoteMemoryCandidateRequest {
  candidate_id: number;
}

export interface PromoteMemoryCandidateResponse {
  ok: boolean;
  candidate: MemoryCandidate;
  memory_md: string;
  sha256: string;
}

export interface DismissMemoryCandidateRequest {
  candidate_id: number;
}

export interface DismissMemoryCandidateResponse {
  ok: boolean;
  candidate: MemoryCandidate;
}

export interface ListMemoryRevisionsRequest {
  target_type: MemoryRevisionTargetType;
  scope_root?: string;
  coworker_id?: string;
  room_id?: string;
  limit?: number;
}

export interface ListMemoryRevisionsResponse {
  revisions: MemoryRevision[];
}

export interface RollbackMemoryRevisionRequest {
  revision_id: number;
}

export interface RollbackMemoryRevisionResponse {
  ok: boolean;
  target_type: MemoryRevisionTargetType;
  scope_root?: string;
  coworker_id?: string;
  room_id?: string;
  content_md: string;
  sha256: string;
  revision: MemoryRevision;
}

// ---- WebSocket Event Payloads ----

export interface CoworkerRosterUpdatedEvent {
  machine_id: string;
  scope_root?: string;
  coworkers: CoworkerSummary[];
  known_scopes?: CoworkerScopeSummary[];
}

export interface CoworkerDraftJobEvent {
  machine_id: string;
  job: CoworkerDraftJob;
  removed?: boolean;
}

export interface WorkroomUpdatedEvent {
  machine_id: string;
  workroom: WorkroomSummary;
}

export interface WorkroomMessageEvent {
  machine_id: string;
  room_id: string;
  message: WorkroomMessage;
}

export interface WorkroomMemberStatusEvent {
  machine_id: string;
  room_id: string;
  member: WorkroomMember;
}

// ---- Workroom Scheduled Triggers ----

export type WorkroomScheduleLastStatus =
  | ""
  | "fired"
  | "skipped_busy"
  | "skipped_inactive"
  | "skipped_readonly"
  | "error";

export interface WorkroomSchedule {
  id: string;
  room_id: string;
  name: string;
  cron_expr: string;
  timezone: string;
  recipients: string[];
  prompt_md: string;
  enabled: boolean;
  skip_if_busy: boolean;
  created_by_type: "owner" | "coworker";
  created_by_id: string;
  last_fired_at?: number;
  last_status?: WorkroomScheduleLastStatus;
  last_error?: string;
  run_count: number;
  next_run_at?: number;
  created_at: number;
  updated_at: number;
}

export interface ListWorkroomSchedulesRequest {
  room_id: string;
}

export interface ListWorkroomSchedulesResponse {
  room_id: string;
  schedules: WorkroomSchedule[];
}

export interface CreateWorkroomScheduleRequest {
  room_id: string;
  name: string;
  cron_expr: string;
  timezone?: string;
  recipients: string[];
  prompt_md: string;
  enabled?: boolean;
  skip_if_busy?: boolean;
}

export interface CreateWorkroomScheduleResponse {
  ok: boolean;
  schedule: WorkroomSchedule;
}

export interface UpdateWorkroomScheduleRequest {
  room_id: string;
  schedule_id: string;
  name?: string;
  cron_expr?: string;
  timezone?: string;
  recipients?: string[];
  prompt_md?: string;
  enabled?: boolean;
  skip_if_busy?: boolean;
}

export interface UpdateWorkroomScheduleResponse {
  ok: boolean;
  schedule: WorkroomSchedule;
}

export interface DeleteWorkroomScheduleRequest {
  room_id: string;
  schedule_id: string;
}

export interface DeleteWorkroomScheduleResponse {
  ok: boolean;
}

export interface TriggerWorkroomScheduleRequest {
  room_id: string;
  schedule_id: string;
}

export interface TriggerWorkroomScheduleResponse {
  ok: boolean;
  schedule: WorkroomSchedule;
  message: WorkroomMessage;
}

export interface WorkroomSchedulesUpdatedEvent {
  machine_id: string;
  room_id: string;
  schedules: WorkroomSchedule[];
}

// ---- Per-Coworker Private Skills & Ephemeral 1v1 Setup Session ----

export interface CoworkerSkillSummary {
  dir_name: string;
  name: string;
  description?: string;
  file_count: number;
  total_bytes: number;
  files?: string[];
  updated_at: number;
}

export interface CoworkerSkillDetail {
  summary: CoworkerSkillSummary;
  rel_path: string;
  content: string;
}

export interface ListCoworkerSkillsRequest {
  id: string;
  scope_root?: string;
}

export interface ListCoworkerSkillsResponse {
  id: string;
  scope_root: string;
  skills_dir: string;
  skills: CoworkerSkillSummary[];
}

export interface GetCoworkerSkillRequest {
  id: string;
  scope_root?: string;
  skill_name: string;
  rel_path?: string;
}

export interface GetCoworkerSkillResponse {
  skill: CoworkerSkillDetail;
}

export interface DeleteCoworkerSkillRequest {
  id: string;
  scope_root?: string;
  skill_name: string;
}

export interface DeleteCoworkerSkillResponse {
  ok: boolean;
  coworker: CoworkerSummary;
}

export type CoworkerSetupMessageRole = "owner" | "assistant" | "system";

export interface CoworkerSetupMessage {
  id: string;
  role: CoworkerSetupMessageRole;
  body_md: string;
  created_at: number;
}

export type CoworkerSetupSessionStatus =
  | "idle"
  | "running"
  | "waiting_input"
  | "error"
  | "closed";

export interface CoworkerSetupSessionState {
  setup_id: string;
  revision?: number;
  machine_id: string;
  coworker_id: string;
  scope_root: string;
  work_dir: string;
  agent_type: string;
  model?: string;
  effort?: string;
  status: CoworkerSetupSessionStatus;
  activity?: LiveActivity;
  streaming_markdown?: string;
  messages: CoworkerSetupMessage[];
  pending_interactions?: PendingInteraction[];
  last_error?: string;
  created_at: number;
  updated_at: number;
}

export interface GetCoworkerSetupSessionRequest {
  id: string;
  scope_root?: string;
}

export interface GetCoworkerSetupSessionResponse {
  active: boolean;
  session?: CoworkerSetupSessionState;
}

export interface StartCoworkerSetupSessionRequest {
  id: string;
  scope_root?: string;
  prompt: string;
}

export interface StartCoworkerSetupSessionResponse {
  ok: boolean;
  session: CoworkerSetupSessionState;
}

export interface SendCoworkerSetupPromptRequest {
  id: string;
  scope_root?: string;
  prompt: string;
}

export interface SendCoworkerSetupPromptResponse {
  ok: boolean;
  session: CoworkerSetupSessionState;
}

export interface RespondCoworkerSetupInteractionRequest {
  id: string;
  scope_root?: string;
  interaction_id: string;
  decision?: string;
  answers?: Record<string, string[]>;
  custom_texts?: Record<string, string>;
}

export interface RespondCoworkerSetupInteractionResponse {
  ok: boolean;
  session: CoworkerSetupSessionState;
}

export interface AbortCoworkerSetupTurnRequest {
  id: string;
  scope_root?: string;
}

export interface AbortCoworkerSetupTurnResponse {
  ok: boolean;
  session: CoworkerSetupSessionState;
}

export interface CloseCoworkerSetupSessionRequest {
  id: string;
  scope_root?: string;
}

export interface CloseCoworkerSetupSessionResponse {
  ok: boolean;
  coworker?: CoworkerSummary;
}

export interface CoworkerSetupSessionUpdatedEvent {
  machine_id: string;
  coworker_id: string;
  scope_root: string;
  closed?: boolean;
  session?: CoworkerSetupSessionState;
}

// ---- Work Groups & Dynamic Sync ----

export type WorkroomGroupSyncMode = "manual" | "auto";
export type CoworkerGroupMemberTrustStatus =
  | "trusted"
  | "untrusted"
  | "modified"
  | "missing";

export interface CoworkerGroupMemberSpec {
  coworker_id: string;
  scope_root?: string;
  default_access?: "ro" | "rw";
  role_tag?: WorkroomMemberRoleTag;
  default_reports_to?: string;
  default_mandate?: string;
}

export interface CoworkerGroupMemberView {
  coworker_id: string;
  scope_root?: string;
  default_access: "ro" | "rw";
  role_tag?: WorkroomMemberRoleTag;
  default_reports_to?: string;
  default_mandate?: string;
  sort_order: number;
  display_name?: string;
  title?: string;
  avatar?: string;
  color?: string;
  trust_status?: CoworkerGroupMemberTrustStatus;
  cli?: string;
}

export interface CoworkerGroup {
  id: string;
  name: string;
  description?: string;
  default_lead_id?: string;
  default_charter?: string;
  revision: number;
  members: CoworkerGroupMemberView[];
  linked_room_count?: number;
  created_at: number;
  updated_at: number;
}

export interface WorkroomLinkedGroupSpec {
  group_id: string;
  sync_mode?: WorkroomGroupSyncMode;
}

export interface WorkroomLinkedGroupSummary {
  group_id: string;
  group_name: string;
  sync_mode: WorkroomGroupSyncMode;
  last_synced_rev: number;
  current_rev: number;
  out_of_sync: boolean;
  pending_additions?: number;
  pending_removals?: number;
  pending_removals_running?: number;
  linked_at: number;
  updated_at: number;
}

export interface GroupSyncSkippedMember {
  coworker_id: string;
  scope_root?: string;
  reason: string;
}

export interface GroupSyncReport {
  group_id: string;
  group_name: string;
  dry_run?: boolean;
  target_rev: number;
  added?: string[];
  removed?: string[];
  skipped_untrusted?: GroupSyncSkippedMember[];
  skipped_scope_mismatch?: GroupSyncSkippedMember[];
  skipped_conflict?: GroupSyncSkippedMember[];
  skipped_existing?: string[];
  skipped_capacity?: GroupSyncSkippedMember[];
  pending_removals_running?: string[];
}

export interface ListCoworkerGroupsRequest {}

export interface ListCoworkerGroupsResponse {
  machine_id: string;
  groups: CoworkerGroup[];
}

export interface GetCoworkerGroupRequest {
  group_id: string;
}

export interface GetCoworkerGroupResponse {
  group: CoworkerGroup;
}

export interface PreviewWorkroomGroupSyncRequest {
  room_id: string;
  group_id: string;
}

export interface PreviewWorkroomGroupSyncResponse {
  report: GroupSyncReport;
}

export interface CreateCoworkerGroupRequest {
  id?: string;
  name: string;
  description?: string;
  default_lead_id?: string;
  default_charter?: string;
  members: CoworkerGroupMemberSpec[];
}

export interface CreateCoworkerGroupResponse {
  ok: boolean;
  group: CoworkerGroup;
}

export interface UpdateCoworkerGroupRequest {
  group_id: string;
  name?: string;
  description?: string;
  default_lead_id?: string;
  default_charter?: string;
  members?: CoworkerGroupMemberSpec[];
}

export interface UpdateCoworkerGroupResponse {
  ok: boolean;
  group: CoworkerGroup;
  synced_room_ids?: string[];
  pending_room_ids?: string[];
  room_reports?: Record<string, GroupSyncReport>;
}

export interface DeleteCoworkerGroupRequest {
  group_id: string;
}

export interface DeleteCoworkerGroupResponse {
  ok: boolean;
}

export interface ImportGroupToWorkroomRequest {
  room_id: string;
  group_id: string;
  sync_mode?: WorkroomGroupSyncMode;
  apply_lead?: boolean;
  notify_lead?: boolean;
}

export interface ImportGroupToWorkroomResponse {
  ok: boolean;
  workroom: WorkroomSummary;
  report: GroupSyncReport;
}

export interface SyncWorkroomGroupRequest {
  room_id: string;
  group_id: string;
  apply_removals?: boolean;
  force_remove_running?: boolean;
  notify_lead?: boolean;
}

export interface SyncWorkroomGroupResponse {
  ok: boolean;
  workroom: WorkroomSummary;
  report: GroupSyncReport;
}

export interface UpdateWorkroomGroupLinkRequest {
  room_id: string;
  group_id: string;
  sync_mode?: WorkroomGroupSyncMode;
  unbind?: boolean;
}

export interface UpdateWorkroomGroupLinkResponse {
  ok: boolean;
  workroom: WorkroomSummary;
}

export interface CoworkerGroupsUpdatedEvent {
  machine_id: string;
  groups: CoworkerGroup[];
}

export interface WorkroomMemberOrgPatch {
  coworker_id: string;
  role_tag?: WorkroomMemberRoleTag;
  reports_to?: string;
  room_mandate?: string;
}

export interface UpdateWorkroomOrgRequest {
  room_id: string;
  lead_coworker_id?: string;
  charter?: string;
  members?: WorkroomMemberOrgPatch[];
  notify_lead_double_check?: boolean;
}

export interface UpdateWorkroomOrgResponse {
  ok: boolean;
  workroom: WorkroomSummary;
}
