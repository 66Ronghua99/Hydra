import type * as Gen from "./generated/protocol.gen.js";
import type {
  PromptImageAttachment,
  PromptProjectFileAttachment,
  SelfUpdateRequest,
  SessionSummary,
  TaskHubDraftModeBot,
  TaskHubDraftModeTask,
  TaskHubDraftModeWorkflow,
  TaskHubDraftPhaseApplied,
  TaskHubDraftPhaseApplying,
  TaskHubDraftPhaseCancelled,
  TaskHubDraftPhaseFailed,
  TaskHubDraftPhaseGenerating,
  TaskHubDraftPhaseInitializing,
  TaskHubDraftPhaseQueued,
  TaskHubDraftPhaseReady,
  TaskHubDraftPhaseValidating,
  TaskHubDraftStatusCancelled,
  TaskHubDraftStatusCompleted,
  TaskHubDraftStatusFailed,
  TaskHubDraftStatusQueued,
  TaskHubDraftStatusRunning,
} from "./generated/protocol.gen.js";

// Re-export all Go-derived wire constants and DTOs from the tygo-generated single source of truth.
export * from "./generated/protocol.gen.js";

// ---- Narrowed Generic / Union Overrides ----

export type ErrorCode =
  | "ERR_INVALID_SIGNATURE"
  | "ERR_CLOCK_SKEW"
  | "ERR_REPLAY_NONCE"
  | "ERR_MACHINE_READONLY"
  | "ERR_MACHINE_OFFLINE"
  | "ERR_PATH_FORBIDDEN"
  | "ERR_SESSION_BUSY"
  | "ERR_UNAUTHORIZED"
  | "ERR_BAD_REQUEST"
  | "ERR_NOT_FOUND"
  | "ERR_CONFLICT"
  | "ERR_NOT_SUPPORTED"
  | "ERR_UNSUPPORTED_MEDIA"
  | "ERR_PAYLOAD_TOO_LARGE"
  | "ERR_INTERNAL"
  | "ERR_UPDATE_IN_PROGRESS"
  | "ERR_UPDATE_NOT_SUPPORTED";

export const ErrInvalidSignature = "ERR_INVALID_SIGNATURE" as const satisfies ErrorCode;
export const ErrClockSkew = "ERR_CLOCK_SKEW" as const satisfies ErrorCode;
export const ErrReplayNonce = "ERR_REPLAY_NONCE" as const satisfies ErrorCode;
export const ErrMachineReadOnly = "ERR_MACHINE_READONLY" as const satisfies ErrorCode;
export const ErrMachineOffline = "ERR_MACHINE_OFFLINE" as const satisfies ErrorCode;
export const ErrPathForbidden = "ERR_PATH_FORBIDDEN" as const satisfies ErrorCode;
export const ErrSessionBusy = "ERR_SESSION_BUSY" as const satisfies ErrorCode;
export const ErrUnauthorized = "ERR_UNAUTHORIZED" as const satisfies ErrorCode;
export const ErrBadRequest = "ERR_BAD_REQUEST" as const satisfies ErrorCode;
export const ErrNotFound = "ERR_NOT_FOUND" as const satisfies ErrorCode;
export const ErrConflict = "ERR_CONFLICT" as const satisfies ErrorCode;
export const ErrNotSupported = "ERR_NOT_SUPPORTED" as const satisfies ErrorCode;
export const ErrUnsupportedMedia = "ERR_UNSUPPORTED_MEDIA" as const satisfies ErrorCode;
export const ErrPayloadTooLarge = "ERR_PAYLOAD_TOO_LARGE" as const satisfies ErrorCode;
export const ErrInternal = "ERR_INTERNAL" as const satisfies ErrorCode;
export const ErrUpdateInProgress = "ERR_UPDATE_IN_PROGRESS" as const satisfies ErrorCode;
export const ErrUpdateNotSupported = "ERR_UPDATE_NOT_SUPPORTED" as const satisfies ErrorCode;

export interface RPCError {
  code: ErrorCode;
  message: string;
}

export interface MachineInfo extends Gen.MachineInfo {
  tmux_available?: boolean;
  is_local?: boolean;
  addresses?: string[];
  active_address?: string;
  peer_port?: number;
}

export type PeerDiscoverySource = "tailscale" | "lan" | "manual";

export type PeerAPIErrorCode =
  | "ERR_INVALID_ADDRESS"
  | "ERR_NOT_DISCOVERABLE"
  | "ERR_PEER_UNREACHABLE"
  | "ERR_INVALID_CODE"
  | "ERR_CODE_EXPIRED"
  | "ERR_PAIRING_LOCKED"
  | "ERR_RATE_LIMITED"
  | "ERR_CANNOT_REMOVE_LOCAL"
  | "ERR_CANNOT_REVOKE_LOCAL";

export interface DiscoveredPeer {
  machine_id: string;
  name: string;
  os: string;
  arch?: string;
  version?: string;
  machine_pubkey: string;
  addresses: string[];
  sources: PeerDiscoverySource[];
  pairable: boolean;
  already_paired: boolean;
  is_self: boolean;
}

export interface DiscoverPeersResponse {
  peers: DiscoveredPeer[];
  tailscale_available: boolean;
  lan_available: boolean;
  scanned_at: number;
}

export interface ProbePeerResponse {
  peer: DiscoveredPeer;
}

export interface KnownPeerRecord {
  machine_id: string;
  name: string;
  machine_pubkey: string;
  os: string;
  arch?: string;
  version?: string;
  addresses: string[];
  paired_at: number;
  is_local: boolean;
  online?: boolean;
  active_address?: string;
}

export interface PairPeerRequest {
  address: string;
  addresses?: string[];
  code: string;
}

export interface PairPeerResponse {
  peer: KnownPeerRecord;
}

export interface ListPeersResponse {
  peers: KnownPeerRecord[];
}

export interface LocalPeerStatusResponse {
  available: boolean;
  machine_id: string;
  name: string;
  machine_pubkey?: string;
  peer_listen: string;
  discoverable: boolean;
  addresses: string[];
  pairing: Gen.PairingCodeState;
  controllers: Gen.TrustedControllerRecord[];
}

export interface RevokeLocalControllerResponse {
  ok: boolean;
  disconnected: number;
}

export const EventPeersUpdated = "peers.updated" as const;

export type AuthMode = "remote_web" | "desktop_local";

export interface AuthMeResponse {
  auth_mode?: AuthMode;
  vault_salt: string;
  owner_pubkey: string;
  controller_id?: string;
  controller_pubkey?: string;
  controller_name?: string;
}

export interface FleetMachineCommand {
  machine_id: string;
  command: SignedWriteEnvelope<SelfUpdateRequest>;
}

export interface FleetUpdateRequest
  extends Omit<Gen.FleetUpdateRequest, "hub_command" | "machine_commands"> {
  hub_command?: SignedWriteEnvelope<SelfUpdateRequest>;
  machine_commands?: FleetMachineCommand[];
}

export interface CoworkerSummary
  extends Omit<Gen.CoworkerSummary, "created_by" | "origin_room_id" | "ephemeral"> {
  created_by?: string;
  origin_room_id?: string;
  ephemeral?: boolean;
}

export interface CoworkerDetail extends Omit<Gen.CoworkerDetail, "summary"> {
  summary: CoworkerSummary;
}

export interface ListCoworkersResponse
  extends Omit<Gen.ListCoworkersResponse, "coworkers" | "draft_jobs"> {
  coworkers: CoworkerSummary[];
  draft_jobs?: CoworkerDraftJob[];
}

export interface GetCoworkerResponse extends Omit<Gen.GetCoworkerResponse, "coworker"> {
  coworker: CoworkerDetail;
}

export interface CreateCoworkerResponse extends Omit<Gen.CreateCoworkerResponse, "coworker"> {
  coworker: CoworkerDetail;
}

export interface UpdateCoworkerResponse extends Omit<Gen.UpdateCoworkerResponse, "coworker"> {
  coworker: CoworkerDetail;
}

export interface TrustCoworkerResponse extends Omit<Gen.TrustCoworkerResponse, "coworker"> {
  coworker: CoworkerSummary;
}

export interface CoworkerDraftJob extends Omit<Gen.CoworkerDraftJob, "coworker"> {
  coworker?: CoworkerSummary;
}

export interface CoworkerDraftJobEvent extends Omit<Gen.CoworkerDraftJobEvent, "job"> {
  job: CoworkerDraftJob;
}

export interface CoworkerRosterUpdatedEvent
  extends Omit<Gen.CoworkerRosterUpdatedEvent, "coworkers"> {
  coworkers: CoworkerSummary[];
}

export interface DeleteCoworkerSkillResponse
  extends Omit<Gen.DeleteCoworkerSkillResponse, "coworker"> {
  coworker: CoworkerSummary;
}

export interface CloseCoworkerSetupSessionResponse
  extends Omit<Gen.CloseCoworkerSetupSessionResponse, "coworker"> {
  coworker?: CoworkerSummary;
}

export interface WorkroomMember
  extends Omit<Gen.WorkroomMember, "title" | "unread_count" | "ephemeral" | "created_by"> {
  title?: string;
  unread_count?: number;
  ephemeral?: boolean;
  created_by?: string;
}

export type WorkroomPauseReason =
  | ""
  | "owner_paused"
  | "hard_fuse"
  | "needs_owner"
  | "readonly_mode";

export interface WorkroomSummary
  extends Omit<
    Gen.WorkroomSummary,
    | "pause_reason"
    | "turn_stall_warn_sec"
    | "turn_stall_hard_sec"
    | "members"
    | "allow_lead_staffing"
    | "max_concurrent_turns"
  > {
  pause_reason?: WorkroomPauseReason;
  turn_stall_warn_sec?: number;
  turn_stall_hard_sec?: number;
  allow_lead_staffing?: boolean;
  max_concurrent_turns?: number;
  members: WorkroomMember[];
}

export interface WorkroomMessageMeta
  extends Omit<Gen.WorkroomMessageMeta, "actor_id" | "roster_event_kind"> {
  actor_id?: string;
  roster_event_kind?: string;
}

export interface WorkroomMessage extends Omit<Gen.WorkroomMessage, "meta"> {
  meta?: WorkroomMessageMeta;
}

export interface CreateWorkroomRequest
  extends Omit<
    Gen.CreateWorkroomRequest,
    "workspaces" | "allow_lead_staffing" | "max_concurrent_turns"
  > {
  workspaces?: Gen.WorkroomWorkspaceMount[];
  allow_lead_staffing?: boolean;
  max_concurrent_turns?: number;
}

export interface UpdateWorkroomRequest
  extends Omit<Gen.UpdateWorkroomRequest, "allow_lead_staffing" | "max_concurrent_turns"> {
  allow_lead_staffing?: boolean;
  max_concurrent_turns?: number;
}

export interface WorkroomUpdatedEvent
  extends Omit<Gen.WorkroomUpdatedEvent, "workroom" | "needs_boss_count"> {
  workroom: WorkroomSummary;
  needs_boss_count?: number;
}

export interface GetWorkroomResponse
  extends Omit<Gen.GetWorkroomResponse, "workroom" | "messages" | "referenced_messages"> {
  machine_id?: string;
  workroom: WorkroomSummary;
  messages: WorkroomMessage[];
  referenced_messages?: WorkroomMessage[];
}

export interface ListWorkroomsResponse extends Omit<Gen.ListWorkroomsResponse, "workrooms"> {
  workrooms: WorkroomSummary[];
}

export interface CreateWorkroomResponse extends Omit<Gen.CreateWorkroomResponse, "workroom"> {
  workroom: WorkroomSummary;
  initial_message?: WorkroomMessage;
}

export interface UpdateWorkroomResponse extends Omit<Gen.UpdateWorkroomResponse, "workroom"> {
  workroom: WorkroomSummary;
}

export interface PostWorkroomMessageResponse
  extends Omit<Gen.PostWorkroomMessageResponse, "message" | "workroom"> {
  message: WorkroomMessage;
  workroom?: WorkroomSummary;
}

export interface EditWorkroomMessageResponse
  extends Omit<Gen.EditWorkroomMessageResponse, "message" | "workroom"> {
  message: WorkroomMessage;
  workroom?: WorkroomSummary;
}

export interface WithdrawWorkroomMessageResponse
  extends Omit<Gen.WithdrawWorkroomMessageResponse, "workroom"> {
  workroom?: WorkroomSummary;
}

export interface WorkroomMessageEvent extends Omit<Gen.WorkroomMessageEvent, "message"> {
  message: WorkroomMessage;
}

export interface WorkroomMessageUpdatedEvent
  extends Omit<Gen.WorkroomMessageUpdatedEvent, "message"> {
  message: WorkroomMessage;
}

export interface TriggerWorkroomScheduleResponse
  extends Omit<Gen.TriggerWorkroomScheduleResponse, "message"> {
  message: WorkroomMessage;
}

export interface WorkroomMemberStatusEvent
  extends Omit<Gen.WorkroomMemberStatusEvent, "member"> {
  member: WorkroomMember;
}

export interface WireFrame<T = unknown> {
  type:
    | "rpc_request"
    | "rpc_response"
    | "event"
    | "auth_challenge"
    | "auth_response"
    | "auth_ok";
  id?: string;
  action?: string;
  machine_id?: string;
  payload?: T;
  error?: RPCError;
}

export interface SignedWriteEnvelope<P = unknown> {
  req_id: string;
  machine_id: string;
  action: string;
  issued_at: number;
  nonce: string;
  payload: P;
  owner_sig: string;
}

export interface WriteSigner {
  isUnlocked(): boolean;
  signWriteEnvelope<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>>;
  lock(clearPersisted?: boolean): Promise<void>;
}

export const PERMISSION_MODES = [
  "read-only",
  "default",
  "workspace-write",
  "full-access",
] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export type PromptAttachment = PromptImageAttachment | PromptProjectFileAttachment;

// ---- Client-Only & Convenience Union Types ----

export type InteractionOptionScope = "once" | "session" | "reject";
export type TurnOutcomeState = "completed" | "cancelled" | "error" | "interrupted" | "truncated";
export type QueuedPromptState = "queued" | "dispatching" | "paused";

export interface DismissErrorPayload {
  agent: string;
  session_id: string;
}

export interface DismissErrorResponse {
  ok: boolean;
}

export type RawMediaFileResult =
  | {
      status: "ok";
      blob: Blob;
      mimeType: string;
      size: number;
      path: string;
      etag?: string;
    }
  | {
      status: "not_modified";
      etag?: string;
    }
  | {
      status: "fallback";
      httpStatus: 501 | 415;
      error: RPCError;
    }
  | {
      status: "error";
      httpStatus: number;
      error: RPCError;
    };

export interface MediaStreamTicketResponse {
  ticket: string;
  expires_at: number;
}

export type MediaStreamTicketResult =
  | {
      status: "ok";
      ticket: string;
      expiresAt: number;
    }
  | {
      status: "error";
      httpStatus: number;
      error: RPCError;
    };

export interface CachedSnapshot {
  updated_at: number;
  machines: MachineInfo[];
  sessions_by_machine: Record<string, SessionSummary[]>;
}

export type TaskStatus =
  | "staged"
  | "pending_approval"
  | "ready"
  | "running"
  | "gate_checking"
  | "needs_you"
  | "completed"
  | "failed"
  | "cancelled";

export type BotWorkspaceMode =
  | "none"
  | "readonly"
  | "inherit_worktree"
  | "worktree"
  | "branch_worktree"
  | "direct";

export type BotCLIPermission = PermissionMode;

export type TaskGroupStatus =
  | "draft"
  | "pending_approval"
  | "active"
  | "paused"
  | "archived";

export type TaskHubDraftMode =
  | typeof TaskHubDraftModeTask
  | typeof TaskHubDraftModeBot
  | typeof TaskHubDraftModeWorkflow;

export type TaskHubDraftStatus =
  | typeof TaskHubDraftStatusQueued
  | typeof TaskHubDraftStatusRunning
  | typeof TaskHubDraftStatusCompleted
  | typeof TaskHubDraftStatusFailed
  | typeof TaskHubDraftStatusCancelled;

export type TaskHubDraftPhase =
  | typeof TaskHubDraftPhaseQueued
  | typeof TaskHubDraftPhaseInitializing
  | typeof TaskHubDraftPhaseGenerating
  | typeof TaskHubDraftPhaseValidating
  | typeof TaskHubDraftPhaseReady
  | typeof TaskHubDraftPhaseApplying
  | typeof TaskHubDraftPhaseApplied
  | typeof TaskHubDraftPhaseFailed
  | typeof TaskHubDraftPhaseCancelled;

export type UpdateChannel = "release" | "dev" | "local";
export type NetworkAccelMode = "direct" | "proxy" | "mirror";
export type NetworkAccelSource = "config" | "store" | "flag" | "env" | "default";

export type CLIBinaryCandidateSource =
  | "path"
  | "homebrew"
  | "usr_local"
  | "local_bin"
  | "npm_global"
  | "nvm"
  | "fnm"
  | "volta"
  | "asdf"
  | "mise"
  | "cargo"
  | "windows_appdata"
  | "program_files"
  | "configured"
  | (string & {});

export type MachineCLIInstallStrategy = "auto_package" | "guided_copy";
export type MachineCLIPackageManager = "npm" | "uv" | "";
export type CLIUpdateBumpKind = "patch" | "minor" | "major" | "none" | "unknown";
export type CLIUpdateCheckStatus = "ok" | "unsupported" | "error" | "unchecked";
export type CLIInstallJobAction = "install" | "update";
export type CLIInstallJobStatus = "running" | "succeeded" | "failed" | "cancelled";
export type AgentRestartStrategy = "launchd" | "systemd" | "unsupported";
export type CLIAuthMode = "oauth" | "api_key" | (string & {});
export type MachineAPIKeySource = "hydra_secret" | "host_env" | "unset";
export type ClaudeProviderAuthMode = "auth_token" | "api_key";

export * from "./accounts.js";
