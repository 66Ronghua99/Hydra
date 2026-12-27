package protocol

// CoworkerRuntimeSpec configures the coding CLI runtime backing a Coworker.
type CoworkerRuntimeSpec struct {
	CLI       string `json:"cli"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	AgentMode string `json:"agent_mode,omitempty"`
}

// CoworkerPermissionsSpec configures CLI permission policy for a Coworker.
type CoworkerPermissionsSpec struct {
	CLIPermission string `json:"cli_permission"` // "default" | "workspace-write" | "full-access"
}

// CoworkerSummary describes a Coworker blueprint in the global or repo-local roster.
type CoworkerSummary struct {
	ID              string                  `json:"id"`
	ScopeRoot       string                  `json:"scope_root"` // "" for global, or project root path for repo-local
	Name            string                  `json:"name"`
	Title           string                  `json:"title,omitempty"`
	Avatar          string                  `json:"avatar,omitempty"`
	Color           string                  `json:"color,omitempty"`
	Description     string                  `json:"description,omitempty"`
	Runtime         CoworkerRuntimeSpec     `json:"runtime"`
	Permissions     CoworkerPermissionsSpec `json:"permissions"`
	Skills          []string                `json:"skills,omitempty"`
	TrustStatus     string                  `json:"trust_status" tstype:"'trusted' | 'untrusted' | 'modified'"` // "trusted" | "untrusted" | "modified"
	ConfigHash      string                  `json:"config_hash"`
	SoulPreview             string                  `json:"soul_preview,omitempty"`
	ValidationError         string                  `json:"validation_error,omitempty"`
	PendingMemoryCandidates int                     `json:"pending_memory_candidates,omitempty"`
	PrivateSkillCount       int                     `json:"private_skill_count,omitempty"`
	UpdatedAt               int64                   `json:"updated_at"`
}

// CoworkerDetail returns the full blueprint including SOUL.md and MEMORY.md contents.
type CoworkerDetail struct {
	Summary  CoworkerSummary `json:"summary"`
	SoulMD   string          `json:"soul_md"`
	MemoryMD string          `json:"memory_md"`
}

// CoworkerTemplate is a built-in starter blueprint or AI-generated draft for creating a Coworker.
type CoworkerTemplate struct {
	ID          string                  `json:"id"`
	Category    string                  `json:"category"`
	Name        string                  `json:"name"`
	Title       string                  `json:"title,omitempty"`
	Avatar      string                  `json:"avatar,omitempty"`
	Color       string                  `json:"color,omitempty"`
	Description string                  `json:"description,omitempty"`
	Runtime     CoworkerRuntimeSpec     `json:"runtime"`
	Permissions CoworkerPermissionsSpec `json:"permissions"`
	Skills      []string                `json:"skills,omitempty"`
	SoulMD      string                  `json:"soul_md"`
}

// WorkroomGitWorktree describes optional Git worktree isolation for a workspace mount.
type WorkroomGitWorktree struct {
	Enabled      bool   `json:"enabled"`
	Branch       string `json:"branch,omitempty"`
	BaseRef      string `json:"base_ref,omitempty"`
	WorktreePath string `json:"worktree_path,omitempty"`
}

// WorkroomWorkspaceMount describes one workspace directory mounted into a Workroom.
type WorkroomWorkspaceMount struct {
	ID          string               `json:"id"`
	Path        string               `json:"path"`
	Label       string               `json:"label,omitempty"`
	Access      string               `json:"access" tstype:"'rw' | 'ro'"` // "rw" | "ro"
	IsPrimary   bool                 `json:"is_primary,omitempty"`
	GitWorktree *WorkroomGitWorktree `json:"git_worktree,omitempty" tstype:"WorkroomGitWorktree | null"`
}

// WorkroomMemberSession records a historical or active CLI session bound to a Workroom member.
type WorkroomMemberSession struct {
	ID               string `json:"id"`
	SessionAgentType string `json:"session_agent_type"`
	SessionID        string `json:"session_id"`
	HandoffSummary   string `json:"handoff_summary,omitempty"`
	StartedAt        int64  `json:"started_at"`
	EndedAt          int64  `json:"ended_at,omitempty"`
}

// WorkroomMemberContextHealth reports the live context window pressure of a member's
// currently active CLI session. Omitted when the member has no active session.
type WorkroomMemberContextHealth struct {
	Level               string `json:"level"` // "fresh" | "warm" | "heavy"
	TurnCount           int    `json:"turn_count"`
	TotalBytes          int    `json:"total_bytes"`
	CompactionCount     int    `json:"compaction_count"`
	LastInputTokens     int    `json:"last_input_tokens,omitempty"`
	ContextWindowTokens int    `json:"context_window_tokens,omitempty"`
}

// WorkroomMember represents a Coworker participating in a Workroom.
type WorkroomMember struct {
	RoomID                string                       `json:"room_id"`
	CoworkerID            string                       `json:"coworker_id"`
	ScopeRoot             string                       `json:"scope_root"`
	DisplayName           string                       `json:"display_name"`
	Title                 string                       `json:"title,omitempty"`
	Avatar                string                       `json:"avatar,omitempty"`
	Color                 string                       `json:"color,omitempty"`
	RoleTag               string                       `json:"role_tag,omitempty"` // "lead" | "sub_lead" | "assistant" | "member"
	ReportsTo             string                       `json:"reports_to,omitempty"`
	RoomMandate           string                       `json:"room_mandate,omitempty"`
	WorkspaceAccess       map[string]string            `json:"workspace_access,omitempty" tstype:"{ [key: string]: 'rw' | 'ro' }"`
	SessionAgentType      string                       `json:"session_agent_type,omitempty"`
	SessionID             string                       `json:"session_id,omitempty"`
	Status                string                       `json:"status" tstype:"'idle' | 'running' | 'waiting_input' | 'error'"` // "idle" | "running" | "waiting_input" | "error"
	LastError             string                       `json:"last_error,omitempty"`
	ConsecutiveFailures   int                          `json:"consecutive_failures,omitempty"`
	LastReadMsgID         int64                        `json:"last_read_msg_id"`
	SeenRosterRev         int64                        `json:"seen_roster_rev,omitempty"`
	UnreadCount           int                          `json:"unread_count"`
	PendingRefreshSummary string                       `json:"pending_refresh_summary,omitempty"`
	ContextHealth         *WorkroomMemberContextHealth `json:"context_health,omitempty"`
	JoinedAt              int64                        `json:"joined_at"`
	LastActiveAt          int64                        `json:"last_active_at,omitempty"`
	Sessions              []WorkroomMemberSession      `json:"sessions,omitempty"`
}

// WorkroomSummary is the wire DTO for a Workroom. It MUST NEVER include room_token.
type WorkroomSummary struct {
	ID                        string                       `json:"id"`
	Title                     string                       `json:"title"`
	Goal                      string                       `json:"goal,omitempty"`
	Charter                   string                       `json:"charter,omitempty"`
	RosterRev                 int64                        `json:"roster_rev,omitempty"`
	Status                    string                       `json:"status" tstype:"'active' | 'paused' | 'completed' | 'archived'"`       // "active" | "paused" | "completed" | "archived"
	PauseReason               string                       `json:"pause_reason" tstype:"'' | 'owner_paused' | 'hard_fuse' | 'needs_owner' | 'readonly_mode'"` // "" | "owner_paused" | "hard_fuse" | "needs_owner" | "readonly_mode"
	LeadCoworkerID            string                       `json:"lead_coworker_id,omitempty"`
	Workspaces                []WorkroomWorkspaceMount     `json:"workspaces"`
	LinkedGroups              []WorkroomLinkedGroupSummary `json:"linked_groups,omitempty"`
	MaxAutonomousTurns        int                      `json:"max_autonomous_turns"`
	SoftEscalateTurns         int                      `json:"soft_escalate_turns"`
	TurnStallWarnSec          int                      `json:"turn_stall_warn_sec"`
	TurnStallHardSec          int                      `json:"turn_stall_hard_sec"`
	AutonomousTurnsSinceOwner int                      `json:"autonomous_turns_since_owner"`
	NeedsOwnerAttention       bool                     `json:"needs_owner_attention"`
	AutoRotateOnIdle          bool                     `json:"auto_rotate_on_idle,omitempty"`
	CompletionSummary         string                   `json:"completion_summary,omitempty"`
	Members                   []WorkroomMember         `json:"members"`
	MessageCount              int                      `json:"message_count"`
	ActiveScheduleCount       int                      `json:"active_schedule_count,omitempty"`
	FeedEpochMsgID            int64                    `json:"feed_epoch_msg_id,omitempty"`
	FeedEpochCount            int                      `json:"feed_epoch_count,omitempty"`
	EarlierMessageCount       int                      `json:"earlier_message_count,omitempty"`
	CreatedAt                 int64                    `json:"created_at"`
	UpdatedAt                 int64                    `json:"updated_at"`
	ArchivedAt                int64                    `json:"archived_at,omitempty"`
}

// WorkroomMessageMeta carries optional structured origin metadata (e.g. scheduled trigger or roster event).
type WorkroomMessageMeta struct {
	ScheduleID      string   `json:"schedule_id,omitempty"`
	ScheduleName    string   `json:"schedule_name,omitempty"`
	CronExpr        string   `json:"cron_expr,omitempty"`
	Timezone        string   `json:"timezone,omitempty"`
	ManualTrigger   bool     `json:"manual_trigger,omitempty"`
	RosterEventKind string   `json:"roster_event_kind,omitempty"` // "member_joined" | "member_left" | "group_imported" | "group_synced" | "lead_changed" | "org_updated"
	RosterRev       int64    `json:"roster_rev,omitempty"`
	GroupID         string   `json:"group_id,omitempty"`
	GroupName       string   `json:"group_name,omitempty"`
	AddedMembers    []string `json:"added_members,omitempty"`
	RemovedMembers  []string `json:"removed_members,omitempty"`
	UpdatedMembers  []string `json:"updated_members,omitempty"`
	CharterUpdated  bool     `json:"charter_updated,omitempty"`
	LeadCoworkerID  string   `json:"lead_coworker_id,omitempty"`
}

// WorkroomMessage represents a message posted in a Workroom timeline.
type WorkroomMessage struct {
	ID          int64                `json:"id"`
	RoomID      string               `json:"room_id"`
	SenderType  string               `json:"sender_type"` // "owner" | "coworker" | "system" | "schedule"
	SenderID    string               `json:"sender_id"`
	Recipients  []string             `json:"recipients"`
	Kind        string               `json:"kind"` // "message" | "handoff" | "escalation" | "completion" | "context_refresh" | "system_notice" | "fallback_reply"
	RefMsgID    int64                `json:"ref_msg_id,omitempty"`
	BodyMD      string               `json:"body_md"`
	Attachments []PromptAttachment   `json:"attachments,omitempty" tstype:"Array<PromptImageAttachment | PromptProjectFileAttachment>"`
	Meta        *WorkroomMessageMeta `json:"meta,omitempty"`
	CreatedAt   int64                `json:"created_at"`
}

// --- Read RPC Request/Response pairs ---

// CoworkerScopeSummary summarizes a discovered Project-Local scope root on a machine.
type CoworkerScopeSummary struct {
	ScopeRoot     string `json:"scope_root"`
	Name          string `json:"name"`
	IsGitRepo     bool   `json:"is_git_repo"`
	CoworkerCount int    `json:"coworker_count"`
}

// ListCoworkersRequest lists global and optional repo-local Coworkers plus starter templates.
type ListCoworkersRequest struct {
	ScopeRoot        string `json:"scope_root,omitempty"`
	IncludeTemplates bool   `json:"include_templates,omitempty"`
}

// ListCoworkersResponse returns discovered Coworkers, known project scopes, starter templates, and active/failed draft jobs for a machine.
type ListCoworkersResponse struct {
	MachineID   string                 `json:"machine_id"`
	Coworkers   []CoworkerSummary      `json:"coworkers"`
	KnownScopes []CoworkerScopeSummary `json:"known_scopes,omitempty"`
	Templates   []CoworkerTemplate     `json:"templates,omitempty"`
	DraftJobs   []CoworkerDraftJob     `json:"draft_jobs,omitempty"`
}

// GetCoworkerRequest fetches a single Coworker blueprint including SOUL.md and MEMORY.md.
type GetCoworkerRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

// GetCoworkerResponse returns the full Coworker detail.
type GetCoworkerResponse struct {
	Coworker CoworkerDetail `json:"coworker"`
}

// ListWorkroomsRequest lists Workrooms on a machine.
type ListWorkroomsRequest struct {
	Status          string `json:"status,omitempty"`
	IncludeArchived bool   `json:"include_archived,omitempty"`
}

// ListWorkroomsResponse returns Workrooms and the count requiring Owner attention.
type ListWorkroomsResponse struct {
	MachineID      string            `json:"machine_id"`
	Workrooms      []WorkroomSummary `json:"workrooms"`
	NeedsBossCount int               `json:"needs_boss_count"`
}

// GetWorkroomRequest fetches a Workroom and a paginated slice of its messages.
type GetWorkroomRequest struct {
	RoomID      string `json:"room_id"`
	BeforeMsgID int64  `json:"before_msg_id,omitempty"`
	AfterMsgID  int64  `json:"after_msg_id,omitempty"`
	Limit       int    `json:"limit,omitempty"`
	Scope       string `json:"scope,omitempty"` // "" | "current_epoch" (default) | "all"
}

// GetWorkroomResponse returns a Workroom summary along with its messages and pagination flag.
type GetWorkroomResponse struct {
	Workroom           WorkroomSummary   `json:"workroom"`
	Messages           []WorkroomMessage `json:"messages"`
	HasMore            bool              `json:"has_more"`
	ReferencedMessages []WorkroomMessage `json:"referenced_messages,omitempty"`
}

// --- Write RPC Request/Response pairs ---

// CreateCoworkerRequest creates a new Coworker blueprint in global or repo-local scope.
type CreateCoworkerRequest struct {
	ID          string                  `json:"id"`
	ScopeRoot   string                  `json:"scope_root,omitempty"`
	Name        string                  `json:"name"`
	Title       string                  `json:"title,omitempty"`
	Avatar      string                  `json:"avatar,omitempty"`
	Color       string                  `json:"color,omitempty"`
	Description string                  `json:"description,omitempty"`
	Runtime     CoworkerRuntimeSpec     `json:"runtime"`
	Permissions CoworkerPermissionsSpec `json:"permissions"`
	Skills      []string                `json:"skills,omitempty"`
	SoulMD      string                  `json:"soul_md"`
	MemoryMD    string                  `json:"memory_md,omitempty"`
	TemplateID  string                  `json:"template_id,omitempty"`
	AutoTrust   bool                    `json:"auto_trust,omitempty"`
}

// CreateCoworkerResponse returns the newly created Coworker detail.
type CreateCoworkerResponse struct {
	OK       bool           `json:"ok"`
	Coworker CoworkerDetail `json:"coworker"`
}

// UpdateCoworkerRequest updates mutable fields of an existing Coworker blueprint.
type UpdateCoworkerRequest struct {
	ID          string                   `json:"id"`
	ScopeRoot   string                   `json:"scope_root,omitempty"`
	Name        *string                  `json:"name,omitempty"`
	Title       *string                  `json:"title,omitempty"`
	Avatar      *string                  `json:"avatar,omitempty"`
	Color       *string                  `json:"color,omitempty"`
	Description *string                  `json:"description,omitempty"`
	Runtime     *CoworkerRuntimeSpec     `json:"runtime,omitempty"`
	Permissions *CoworkerPermissionsSpec `json:"permissions,omitempty"`
	Skills      *[]string                `json:"skills,omitempty"`
	SoulMD      *string                  `json:"soul_md,omitempty"`
	MemoryMD    *string                  `json:"memory_md,omitempty"`
}

// UpdateCoworkerResponse returns the updated Coworker detail.
type UpdateCoworkerResponse struct {
	OK       bool           `json:"ok"`
	Coworker CoworkerDetail `json:"coworker"`
}

// DeleteCoworkerRequest removes a Coworker blueprint from disk.
type DeleteCoworkerRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

// DeleteCoworkerResponse confirms deletion of a Coworker blueprint.
type DeleteCoworkerResponse struct {
	OK bool `json:"ok"`
}

// TrustCoworkerRequest grants or revokes Owner trust for a repo-local Coworker blueprint hash.
type TrustCoworkerRequest struct {
	ID         string `json:"id"`
	ScopeRoot  string `json:"scope_root"`
	ConfigHash string `json:"config_hash"`
	Trusted    bool   `json:"trusted"`
}

// TrustCoworkerResponse returns the updated Coworker summary after trust evaluation.
type TrustCoworkerResponse struct {
	OK       bool            `json:"ok"`
	Coworker CoworkerSummary `json:"coworker"`
}

// CoworkerDraftJob tracks an asynchronous background AI Coworker generation job.
type CoworkerDraftJob struct {
	JobID     string           `json:"job_id"`
	MachineID string           `json:"machine_id"`
	Status    string           `json:"status"` // "running" | "completed" | "failed" | "cancelled"
	Prompt    string           `json:"prompt"`
	CLI       string           `json:"cli"`
	Model     string           `json:"model,omitempty"`
	Effort    string           `json:"effort,omitempty"`
	ScopeRoot string           `json:"scope_root,omitempty"`
	StartedAt int64            `json:"started_at"`
	UpdatedAt int64            `json:"updated_at"`
	Error     string           `json:"error,omitempty"`
	Coworker  *CoworkerSummary `json:"coworker,omitempty"`
}

// AIDraftCoworkerRequest asks the agent-server to asynchronously draft and create a Coworker from a natural-language prompt.
type AIDraftCoworkerRequest struct {
	Prompt    string `json:"prompt"`
	CLI       string `json:"cli,omitempty"`
	Model     string `json:"model,omitempty"`
	Effort    string `json:"effort,omitempty"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

// AIDraftCoworkerResponse returns the newly started asynchronous AI Coworker draft job.
type AIDraftCoworkerResponse struct {
	OK  bool             `json:"ok"`
	Job CoworkerDraftJob `json:"job"`
}

// CancelCoworkerDraftRequest cancels an in-flight asynchronous AI Coworker generation job.
type CancelCoworkerDraftRequest struct {
	JobID string `json:"job_id"`
}

// CancelCoworkerDraftResponse returns the updated draft job after cancellation.
type CancelCoworkerDraftResponse struct {
	OK  bool              `json:"ok"`
	Job *CoworkerDraftJob `json:"job,omitempty"`
}

// DismissCoworkerDraftRequest dismisses a finished/failed AI Coworker draft job card.
type DismissCoworkerDraftRequest struct {
	JobID string `json:"job_id"`
}

// DismissCoworkerDraftResponse confirms dismissal of a draft job.
type DismissCoworkerDraftResponse struct {
	OK bool `json:"ok"`
}

// WorkroomMemberInviteSpec specifies a Coworker to add when creating a Workroom.
type WorkroomMemberInviteSpec struct {
	CoworkerID      string            `json:"coworker_id"`
	ScopeRoot       string            `json:"scope_root,omitempty"`
	WorkspaceAccess map[string]string `json:"workspace_access,omitempty" tstype:"{ [key: string]: 'rw' | 'ro' }"`
	RoleTag         string            `json:"role_tag,omitempty"`
	ReportsTo       string            `json:"reports_to,omitempty"`
	RoomMandate     string            `json:"room_mandate,omitempty"`
}

// CreateWorkroomRequest creates a new Workroom with initial workspaces and members.
type CreateWorkroomRequest struct {
	Title              string                     `json:"title"`
	Goal               string                     `json:"goal,omitempty"`
	Charter            string                     `json:"charter,omitempty"`
	LeadCoworkerID     string                     `json:"lead_coworker_id,omitempty"`
	Workspaces         []WorkroomWorkspaceMount   `json:"workspaces"`
	Members            []WorkroomMemberInviteSpec `json:"members,omitempty"`
	LinkedGroups       []WorkroomLinkedGroupSpec  `json:"linked_groups,omitempty"`
	MaxAutonomousTurns int                        `json:"max_autonomous_turns,omitempty"`
	SoftEscalateTurns  int                        `json:"soft_escalate_turns,omitempty"`
	TurnStallWarnSec   *int                       `json:"turn_stall_warn_sec,omitempty"`
	TurnStallHardSec   *int                       `json:"turn_stall_hard_sec,omitempty"`
	AutoRotateOnIdle   bool                       `json:"auto_rotate_on_idle,omitempty"`
}

// CreateWorkroomResponse returns the newly created Workroom summary.
type CreateWorkroomResponse struct {
	OK            bool              `json:"ok"`
	Workroom      WorkroomSummary   `json:"workroom"`
	ImportReports []GroupSyncReport `json:"import_reports,omitempty"`
}

// UpdateWorkroomRequest updates mutable settings on an existing Workroom.
type UpdateWorkroomRequest struct {
	RoomID             string                    `json:"room_id"`
	Title              *string                   `json:"title,omitempty"`
	Goal               *string                   `json:"goal,omitempty"`
	Workspaces         *[]WorkroomWorkspaceMount `json:"workspaces,omitempty"`
	MaxAutonomousTurns *int                      `json:"max_autonomous_turns,omitempty"`
	SoftEscalateTurns  *int                      `json:"soft_escalate_turns,omitempty"`
	TurnStallWarnSec   *int                      `json:"turn_stall_warn_sec,omitempty"`
	TurnStallHardSec   *int                      `json:"turn_stall_hard_sec,omitempty"`
	AutoRotateOnIdle   *bool                     `json:"auto_rotate_on_idle,omitempty"`
}

// UpdateWorkroomResponse returns the updated Workroom summary.
type UpdateWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// PostWorkroomMessageRequest posts a message from the Owner into a Workroom.
type PostWorkroomMessageRequest struct {
	RoomID      string             `json:"room_id"`
	Recipients  []string           `json:"recipients,omitempty"`
	Kind        string             `json:"kind,omitempty"`
	RefMsgID    int64              `json:"ref_msg_id,omitempty"`
	BodyMD      string             `json:"body_md"`
	Attachments []PromptAttachment `json:"attachments,omitempty" tstype:"Array<PromptImageAttachment | PromptProjectFileAttachment>"`
}

// PostWorkroomMessageResponse returns the persisted message and updated Workroom summary.
type PostWorkroomMessageResponse struct {
	OK       bool             `json:"ok"`
	Message  WorkroomMessage  `json:"message"`
	Workroom *WorkroomSummary `json:"workroom,omitempty"`
}

// PauseWorkroomRequest pauses autonomous execution in a Workroom.
type PauseWorkroomRequest struct {
	RoomID string `json:"room_id"`
	Reason string `json:"reason,omitempty"`
}

// PauseWorkroomResponse returns the paused Workroom summary.
type PauseWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// ResumeWorkroomRequest resumes a paused or completed Workroom, optionally with a new Owner prompt.
type ResumeWorkroomRequest struct {
	RoomID string `json:"room_id"`
	Prompt string `json:"prompt,omitempty"`
}

// ResumeWorkroomResponse returns the resumed Workroom summary.
type ResumeWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// ArchiveWorkroomRequest archives a Workroom and optionally cleans up its managed Git worktrees.
type ArchiveWorkroomRequest struct {
	RoomID          string `json:"room_id"`
	RemoveWorktrees bool   `json:"remove_worktrees,omitempty"`
}

// ArchiveWorkroomResponse returns the archived Workroom summary.
type ArchiveWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// AcknowledgeWorkroomRequest dismisses a Workroom's Owner-attention flag without
// altering its status, turn-fuse counters, or scheduling member deliveries.
type AcknowledgeWorkroomRequest struct {
	RoomID string `json:"room_id"`
}

// AcknowledgeWorkroomResponse returns the updated Workroom summary after acknowledging attention.
type AcknowledgeWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// UnarchiveWorkroomRequest restores an archived Workroom back into paused state.
type UnarchiveWorkroomRequest struct {
	RoomID string `json:"room_id"`
}

// UnarchiveWorkroomResponse returns the restored Workroom summary in paused state.
type UnarchiveWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// InviteWorkroomMemberRequest adds a Coworker to an existing Workroom.
type InviteWorkroomMemberRequest struct {
	RoomID          string            `json:"room_id"`
	CoworkerID      string            `json:"coworker_id"`
	ScopeRoot       string            `json:"scope_root,omitempty"`
	WorkspaceAccess map[string]string `json:"workspace_access,omitempty" tstype:"{ [key: string]: 'rw' | 'ro' }"`
	RoleTag         string            `json:"role_tag,omitempty"`
	ReportsTo       string            `json:"reports_to,omitempty"`
	RoomMandate     string            `json:"room_mandate,omitempty"`
	SetAsLead       bool              `json:"set_as_lead,omitempty"`
	NotifyLead      *bool             `json:"notify_lead,omitempty"`
}

// InviteWorkroomMemberResponse returns the added member and updated Workroom summary.
type InviteWorkroomMemberResponse struct {
	OK       bool            `json:"ok"`
	Member   WorkroomMember  `json:"member"`
	Workroom WorkroomSummary `json:"workroom"`
}

// RemoveWorkroomMemberRequest removes a Coworker from a Workroom.
type RemoveWorkroomMemberRequest struct {
	RoomID     string `json:"room_id"`
	CoworkerID string `json:"coworker_id"`
	NotifyLead *bool  `json:"notify_lead,omitempty"`
}

// RemoveWorkroomMemberResponse returns the updated Workroom summary.
type RemoveWorkroomMemberResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// SetWorkroomLeadRequest assigns or clears the Room Lead Coworker for a Workroom.
type SetWorkroomLeadRequest struct {
	RoomID         string `json:"room_id"`
	LeadCoworkerID string `json:"lead_coworker_id"`
}

// SetWorkroomLeadResponse returns the updated Workroom summary.
type SetWorkroomLeadResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

// RefreshWorkroomMemberRequest rotates a Workroom member's underlying CLI session.
// Mode defaults to "graceful" (two-phase wrap-up + rotate) and supports "force" (immediate hard reset).
type RefreshWorkroomMemberRequest struct {
	RoomID         string `json:"room_id"`
	CoworkerID     string `json:"coworker_id"`
	HandoffSummary string `json:"handoff_summary,omitempty"`
	Mode           string `json:"mode,omitempty"` // "graceful" (default) | "force"
	Note           string `json:"note,omitempty"`
}

// RefreshWorkroomMemberResponse returns the refreshed member state and refresh disposition.
type RefreshWorkroomMemberResponse struct {
	OK     bool           `json:"ok"`
	Mode   string         `json:"mode,omitempty"`
	Status string         `json:"status,omitempty"` // "wrapping_up" | "queued" | "reset" | "skipped"
	Member WorkroomMember `json:"member"`
}

// RefreshWorkroomAllRequest triggers a coordinated context refresh across all members of a Workroom.
type RefreshWorkroomAllRequest struct {
	RoomID string `json:"room_id"`
	Mode   string `json:"mode,omitempty"` // "graceful" (default) | "force"
	Note   string `json:"note,omitempty"`
}

// RefreshWorkroomAllResponse returns per-member refresh dispositions and the latest Workroom snapshot.
type RefreshWorkroomAllResponse struct {
	OK               bool            `json:"ok"`
	Mode             string          `json:"mode,omitempty"`
	WrappingUp       []string        `json:"wrapping_up,omitempty"`
	Queued           []string        `json:"queued,omitempty"`
	Reset            []string        `json:"reset,omitempty"`
	Skipped          []string        `json:"skipped,omitempty"`
	EpochMarkerMsgID int64           `json:"epoch_marker_msg_id,omitempty"`
	Workroom         WorkroomSummary `json:"workroom"`
}

// AbortWorkroomMemberRequest aborts an in-flight turn for a Workroom member.
type AbortWorkroomMemberRequest struct {
	RoomID     string `json:"room_id"`
	CoworkerID string `json:"coworker_id"`
}

// AbortWorkroomMemberResponse returns the member state after aborting.
type AbortWorkroomMemberResponse struct {
	OK     bool           `json:"ok"`
	Member WorkroomMember `json:"member"`
}

// --- L1 Room Memory, L2 Staging Queue & Local Revision History ---

// MemoryCandidate represents a pending or resolved coworker memory evolution
// staged from a Workroom before Owner promotion into global MEMORY.md.
type MemoryCandidate struct {
	ID            int64  `json:"id"`
	ScopeRoot     string `json:"scope_root,omitempty"`
	CoworkerID    string `json:"coworker_id"`
	RoomID        string `json:"room_id"`
	RoomTitle     string `json:"room_title"`
	EntryMD       string `json:"entry_md"`
	FlaggedReason string `json:"flagged_reason,omitempty"`
	Status        string `json:"status"` // "pending" | "promoted" | "dismissed"
	CreatedAt     int64  `json:"created_at"`
	ResolvedAt    int64  `json:"resolved_at,omitempty"`
}

// MemoryRevision represents a local snapshot of MEMORY.md or ROOM_MEMORY.md
// retained in coworkers.db (up to 20 revisions per target).
type MemoryRevision struct {
	ID          int64  `json:"id"`
	TargetType  string `json:"target_type"` // "coworker" | "workroom"
	ScopeRoot   string `json:"scope_root,omitempty"`
	CoworkerID  string `json:"coworker_id,omitempty"`
	RoomID      string `json:"room_id,omitempty"`
	Actor       string `json:"actor"`
	Action      string `json:"action"` // "owner_edit" | "append" | "edit" | "replace" | "promote" | "rollback"
	DiffSummary string `json:"diff_summary,omitempty"`
	ContentMD   string `json:"content_md"`
	SHA256      string `json:"sha256"`
	CreatedAt   int64  `json:"created_at"`
}

// GetWorkroomMemoryRequest fetches a Workroom's shared ROOM_MEMORY.md.
type GetWorkroomMemoryRequest struct {
	RoomID string `json:"room_id"`
}

// GetWorkroomMemoryResponse returns a Workroom's shared ROOM_MEMORY.md and budget metadata.
type GetWorkroomMemoryResponse struct {
	RoomID            string `json:"room_id"`
	ContentMD         string `json:"content_md"`
	SHA256            string `json:"sha256"`
	Bytes             int    `json:"bytes"`
	LimitBytes        int    `json:"limit_bytes"`
	InlineBudgetBytes int    `json:"inline_budget_bytes"`
}

// UpdateWorkroomMemoryRequest replaces a Workroom's shared ROOM_MEMORY.md (Owner signed write).
type UpdateWorkroomMemoryRequest struct {
	RoomID       string `json:"room_id"`
	ContentMD    string `json:"content_md"`
	ExpectedHash string `json:"expected_hash,omitempty"`
}

// UpdateWorkroomMemoryResponse returns the updated ROOM_MEMORY.md and new hash.
type UpdateWorkroomMemoryResponse struct {
	OK                bool   `json:"ok"`
	RoomID            string `json:"room_id"`
	ContentMD         string `json:"content_md"`
	SHA256            string `json:"sha256"`
	Bytes             int    `json:"bytes"`
	LimitBytes        int    `json:"limit_bytes"`
	InlineBudgetBytes int    `json:"inline_budget_bytes"`
}

// ListMemoryCandidatesRequest lists staged L2 memory candidates filtered by coworker and/or room.
type ListMemoryCandidatesRequest struct {
	ScopeRoot  string `json:"scope_root,omitempty"`
	CoworkerID string `json:"coworker_id,omitempty"`
	RoomID     string `json:"room_id,omitempty"`
	Status     string `json:"status,omitempty"` // default "pending"
}

// ListMemoryCandidatesResponse returns matching memory candidates.
type ListMemoryCandidatesResponse struct {
	Candidates []MemoryCandidate `json:"candidates"`
}

// PromoteMemoryCandidateRequest promotes a pending candidate into global MEMORY.md.
type PromoteMemoryCandidateRequest struct {
	CandidateID int64 `json:"candidate_id"`
}

// PromoteMemoryCandidateResponse returns the promoted candidate and updated global MEMORY.md.
type PromoteMemoryCandidateResponse struct {
	OK        bool            `json:"ok"`
	Candidate MemoryCandidate `json:"candidate"`
	MemoryMD  string          `json:"memory_md"`
	SHA256    string          `json:"sha256"`
}

// DismissMemoryCandidateRequest dismisses a pending candidate without writing to MEMORY.md.
type DismissMemoryCandidateRequest struct {
	CandidateID int64 `json:"candidate_id"`
}

// DismissMemoryCandidateResponse returns the dismissed candidate.
type DismissMemoryCandidateResponse struct {
	OK        bool            `json:"ok"`
	Candidate MemoryCandidate `json:"candidate"`
}

// ListMemoryRevisionsRequest lists up to 20 recent local revisions for a coworker or workroom memory target.
type ListMemoryRevisionsRequest struct {
	TargetType string `json:"target_type"` // "coworker" | "workroom"
	ScopeRoot  string `json:"scope_root,omitempty"`
	CoworkerID string `json:"coworker_id,omitempty"`
	RoomID     string `json:"room_id,omitempty"`
	Limit      int    `json:"limit,omitempty"`
}

// ListMemoryRevisionsResponse returns recent memory revisions newest-first.
type ListMemoryRevisionsResponse struct {
	Revisions []MemoryRevision `json:"revisions"`
}

// RollbackMemoryRevisionRequest restores a coworker MEMORY.md or workroom ROOM_MEMORY.md to a prior revision.
type RollbackMemoryRevisionRequest struct {
	RevisionID int64 `json:"revision_id"`
}

// RollbackMemoryRevisionResponse returns the restored content and the newly recorded rollback revision.
type RollbackMemoryRevisionResponse struct {
	OK         bool           `json:"ok"`
	TargetType string         `json:"target_type"`
	ScopeRoot  string         `json:"scope_root,omitempty"`
	CoworkerID string         `json:"coworker_id,omitempty"`
	RoomID     string         `json:"room_id,omitempty"`
	ContentMD  string         `json:"content_md"`
	SHA256     string         `json:"sha256"`
	Revision   MemoryRevision `json:"revision"`
}

// --- Ephemeral WS Event Payloads ---

// CoworkerRosterUpdatedEvent notifies clients when a machine's Coworker roster changes.
type CoworkerRosterUpdatedEvent struct {
	MachineID   string                 `json:"machine_id"`
	ScopeRoot   string                 `json:"scope_root,omitempty"`
	Coworkers   []CoworkerSummary      `json:"coworkers"`
	KnownScopes []CoworkerScopeSummary `json:"known_scopes,omitempty"`
}

// CoworkerDraftJobEvent notifies clients when a background AI Coworker draft job changes state.
type CoworkerDraftJobEvent struct {
	MachineID string           `json:"machine_id"`
	Job       CoworkerDraftJob `json:"job"`
	Removed   bool             `json:"removed,omitempty"`
}

// WorkroomUpdatedEvent notifies clients when a Workroom's metadata, status, or membership changes.
type WorkroomUpdatedEvent struct {
	MachineID      string          `json:"machine_id"`
	Workroom       WorkroomSummary `json:"workroom"`
	NeedsBossCount int             `json:"needs_boss_count"`
}

// WorkroomMessageEvent notifies clients when a new message is posted to a Workroom.
type WorkroomMessageEvent struct {
	MachineID string          `json:"machine_id"`
	RoomID    string          `json:"room_id"`
	Message   WorkroomMessage `json:"message"`
}

// WorkroomMemberStatusEvent notifies clients when a Workroom member's execution status changes.
type WorkroomMemberStatusEvent struct {
	MachineID string         `json:"machine_id"`
	RoomID    string         `json:"room_id"`
	Member    WorkroomMember `json:"member"`
}

// WorkroomNeedsAttentionEvent is a transient in-memory notification event emitted when
// a Workroom requires Owner attention (escalation, fuse pause, completion, member error, or interaction).
type WorkroomNeedsAttentionEvent struct {
	MachineID   string `json:"machine_id"`
	MachineName string `json:"machine_name,omitempty"`
	RoomID      string `json:"room_id"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	Notify      bool   `json:"notify"`
}

// --- Workroom Scheduled Triggers ---

// WorkroomSchedule represents a recurring cron-triggered prompt inside a Workroom.
type WorkroomSchedule struct {
	ID            string   `json:"id"`
	RoomID        string   `json:"room_id"`
	Name          string   `json:"name"`
	CronExpr      string   `json:"cron_expr"`
	Timezone      string   `json:"timezone"`
	Recipients    []string `json:"recipients"`
	PromptMD      string   `json:"prompt_md"`
	Enabled       bool     `json:"enabled"`
	SkipIfBusy    bool     `json:"skip_if_busy"`
	CreatedByType string   `json:"created_by_type"` // "owner" | "coworker"
	CreatedByID   string   `json:"created_by_id"`
	LastFiredAt   int64    `json:"last_fired_at,omitempty"`
	LastStatus    string   `json:"last_status,omitempty"` // ""|"fired"|"skipped_busy"|"skipped_inactive"|"skipped_readonly"|"error"
	LastError     string   `json:"last_error,omitempty"`
	RunCount      int      `json:"run_count"`
	NextRunAt     int64    `json:"next_run_at,omitempty"`
	CreatedAt     int64    `json:"created_at"`
	UpdatedAt     int64    `json:"updated_at"`
}

// ListWorkroomSchedulesRequest lists all schedules configured for a Workroom.
type ListWorkroomSchedulesRequest struct {
	RoomID string `json:"room_id"`
}

// ListWorkroomSchedulesResponse returns all schedules for a Workroom.
type ListWorkroomSchedulesResponse struct {
	RoomID    string             `json:"room_id"`
	Schedules []WorkroomSchedule `json:"schedules"`
}

// CreateWorkroomScheduleRequest creates a new recurring schedule inside a Workroom.
type CreateWorkroomScheduleRequest struct {
	RoomID     string   `json:"room_id"`
	Name       string   `json:"name"`
	CronExpr   string   `json:"cron_expr"`
	Timezone   string   `json:"timezone,omitempty"`
	Recipients []string `json:"recipients"`
	PromptMD   string   `json:"prompt_md"`
	Enabled    *bool    `json:"enabled,omitempty"`
	SkipIfBusy *bool    `json:"skip_if_busy,omitempty"`
}

// CreateWorkroomScheduleResponse returns the newly created schedule.
type CreateWorkroomScheduleResponse struct {
	OK       bool             `json:"ok"`
	Schedule WorkroomSchedule `json:"schedule"`
}

// UpdateWorkroomScheduleRequest updates mutable fields on an existing Workroom schedule.
type UpdateWorkroomScheduleRequest struct {
	RoomID     string    `json:"room_id"`
	ScheduleID string    `json:"schedule_id"`
	Name       *string   `json:"name,omitempty"`
	CronExpr   *string   `json:"cron_expr,omitempty"`
	Timezone   *string   `json:"timezone,omitempty"`
	Recipients *[]string `json:"recipients,omitempty"`
	PromptMD   *string   `json:"prompt_md,omitempty"`
	Enabled    *bool     `json:"enabled,omitempty"`
	SkipIfBusy *bool     `json:"skip_if_busy,omitempty"`
}

// UpdateWorkroomScheduleResponse returns the updated schedule.
type UpdateWorkroomScheduleResponse struct {
	OK       bool             `json:"ok"`
	Schedule WorkroomSchedule `json:"schedule"`
}

// DeleteWorkroomScheduleRequest removes a schedule from a Workroom.
type DeleteWorkroomScheduleRequest struct {
	RoomID     string `json:"room_id"`
	ScheduleID string `json:"schedule_id"`
}

// DeleteWorkroomScheduleResponse confirms schedule deletion.
type DeleteWorkroomScheduleResponse struct {
	OK bool `json:"ok"`
}

// TriggerWorkroomScheduleRequest triggers an immediate manual run ("Run Now") of a schedule.
type TriggerWorkroomScheduleRequest struct {
	RoomID     string `json:"room_id"`
	ScheduleID string `json:"schedule_id"`
}

// TriggerWorkroomScheduleResponse returns the updated schedule and posted message.
type TriggerWorkroomScheduleResponse struct {
	OK       bool             `json:"ok"`
	Schedule WorkroomSchedule `json:"schedule"`
	Message  WorkroomMessage  `json:"message"`
}

// WorkroomSchedulesUpdatedEvent notifies clients when a Workroom's schedules change.
type WorkroomSchedulesUpdatedEvent struct {
	MachineID string             `json:"machine_id"`
	RoomID    string             `json:"room_id"`
	Schedules []WorkroomSchedule `json:"schedules"`
}

// --- Per-Coworker Private Skills & Ephemeral 1v1 Setup Session ---

// CoworkerSkillSummary summarizes a private skill stored under a Coworker's skills/ directory.
type CoworkerSkillSummary struct {
	DirName     string   `json:"dir_name"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	FileCount   int      `json:"file_count"`
	TotalBytes  int64    `json:"total_bytes"`
	Files       []string `json:"files,omitempty"`
	UpdatedAt   int64    `json:"updated_at"`
}

// CoworkerSkillDetail returns a private skill's metadata and the content of a requested file.
type CoworkerSkillDetail struct {
	Summary CoworkerSkillSummary `json:"summary"`
	RelPath string               `json:"rel_path"`
	Content string               `json:"content"`
}

type ListCoworkerSkillsRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

type ListCoworkerSkillsResponse struct {
	ID        string                 `json:"id"`
	ScopeRoot string                 `json:"scope_root"`
	SkillsDir string                 `json:"skills_dir"`
	Skills    []CoworkerSkillSummary `json:"skills"`
}

type GetCoworkerSkillRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
	SkillName string `json:"skill_name"`
	RelPath   string `json:"rel_path,omitempty"`
}

type GetCoworkerSkillResponse struct {
	Skill CoworkerSkillDetail `json:"skill"`
}

type DeleteCoworkerSkillRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
	SkillName string `json:"skill_name"`
}

type DeleteCoworkerSkillResponse struct {
	OK       bool            `json:"ok"`
	Coworker CoworkerSummary `json:"coworker"`
}

// CoworkerSetupMessage represents a single in-memory turn in an ephemeral 1v1 Setup Chat.
type CoworkerSetupMessage struct {
	ID        string `json:"id"`
	Role      string `json:"role"` // "owner" | "assistant" | "system"
	BodyMD    string `json:"body_md"`
	CreatedAt int64  `json:"created_at"`
}

// CoworkerSetupSessionState is the live in-memory snapshot of an ephemeral 1v1 Coworker Setup Session.
type CoworkerSetupSessionState struct {
	SetupID             string                 `json:"setup_id"`
	Revision            int64                  `json:"revision,omitempty"`
	MachineID           string                 `json:"machine_id"`
	CoworkerID          string                 `json:"coworker_id"`
	ScopeRoot           string                 `json:"scope_root"`
	WorkDir             string                 `json:"work_dir"`
	AgentType           string                 `json:"agent_type"`
	Model               string                 `json:"model,omitempty"`
	Effort              string                 `json:"effort,omitempty"`
	Status              string                 `json:"status"` // "idle" | "running" | "waiting_input" | "error" | "closed"
	Activity            *LiveActivity          `json:"activity,omitempty"`
	StreamingMarkdown   string                 `json:"streaming_markdown,omitempty"`
	Messages            []CoworkerSetupMessage `json:"messages"`
	PendingInteractions []PendingInteraction   `json:"pending_interactions,omitempty"`
	LastError           string                 `json:"last_error,omitempty"`
	CreatedAt           int64                  `json:"created_at"`
	UpdatedAt           int64                  `json:"updated_at"`
}

type GetCoworkerSetupSessionRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

type GetCoworkerSetupSessionResponse struct {
	Active  bool                       `json:"active"`
	Session *CoworkerSetupSessionState `json:"session,omitempty"`
}

type StartCoworkerSetupSessionRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
	Prompt    string `json:"prompt"`
}

type StartCoworkerSetupSessionResponse struct {
	OK      bool                      `json:"ok"`
	Session CoworkerSetupSessionState `json:"session"`
}

type SendCoworkerSetupPromptRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
	Prompt    string `json:"prompt"`
}

type SendCoworkerSetupPromptResponse struct {
	OK      bool                      `json:"ok"`
	Session CoworkerSetupSessionState `json:"session"`
}

type RespondCoworkerSetupInteractionRequest struct {
	ID            string              `json:"id"`
	ScopeRoot     string              `json:"scope_root,omitempty"`
	InteractionID string              `json:"interaction_id"`
	Decision      string              `json:"decision,omitempty"`
	Answers       map[string][]string `json:"answers,omitempty"`
	CustomTexts   map[string]string   `json:"custom_texts,omitempty"`
}

type RespondCoworkerSetupInteractionResponse struct {
	OK      bool                      `json:"ok"`
	Session CoworkerSetupSessionState `json:"session"`
}

type AbortCoworkerSetupTurnRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

type AbortCoworkerSetupTurnResponse struct {
	OK      bool                      `json:"ok"`
	Session CoworkerSetupSessionState `json:"session"`
}

type CloseCoworkerSetupSessionRequest struct {
	ID        string `json:"id"`
	ScopeRoot string `json:"scope_root,omitempty"`
}

type CloseCoworkerSetupSessionResponse struct {
	OK       bool             `json:"ok"`
	Coworker *CoworkerSummary `json:"coworker,omitempty"`
}

type CoworkerSetupSessionUpdatedEvent struct {
	MachineID  string                     `json:"machine_id"`
	CoworkerID string                     `json:"coworker_id"`
	ScopeRoot  string                     `json:"scope_root"`
	Closed     bool                       `json:"closed,omitempty"`
	Session    *CoworkerSetupSessionState `json:"session,omitempty"`
}

// --- Work Groups & Dynamic Sync DTOs ---

type CoworkerGroupMemberSpec struct {
	CoworkerID       string `json:"coworker_id"`
	ScopeRoot        string `json:"scope_root,omitempty"`
	DefaultAccess    string `json:"default_access,omitempty"` // "ro" (default) | "rw"
	RoleTag          string `json:"role_tag,omitempty"`       // "lead" | "sub_lead" | "assistant" | "member"
	DefaultReportsTo string `json:"default_reports_to,omitempty"`
	DefaultMandate   string `json:"default_mandate,omitempty"` // <= 1024 B
}

type CoworkerGroupMemberView struct {
	CoworkerID       string `json:"coworker_id"`
	ScopeRoot        string `json:"scope_root,omitempty"`
	DefaultAccess    string `json:"default_access"`
	RoleTag          string `json:"role_tag,omitempty"`
	DefaultReportsTo string `json:"default_reports_to,omitempty"`
	DefaultMandate   string `json:"default_mandate,omitempty"`
	SortOrder        int    `json:"sort_order"`
	DisplayName      string `json:"display_name,omitempty"`
	Title            string `json:"title,omitempty"`
	Avatar           string `json:"avatar,omitempty"`
	Color            string `json:"color,omitempty"`
	TrustStatus      string `json:"trust_status,omitempty"` // "trusted" | "untrusted" | "modified" | "missing"
	CLI              string `json:"cli,omitempty"`
}

type CoworkerGroup struct {
	ID              string                    `json:"id"`
	Name            string                    `json:"name"`
	Description     string                    `json:"description,omitempty"`
	DefaultLeadID   string                    `json:"default_lead_id,omitempty"`
	DefaultCharter  string                    `json:"default_charter,omitempty"`
	Revision        int64                     `json:"revision"`
	Members         []CoworkerGroupMemberView `json:"members"`
	LinkedRoomCount int                       `json:"linked_room_count,omitempty"`
	CreatedAt       int64                     `json:"created_at"`
	UpdatedAt       int64                     `json:"updated_at"`
}

type WorkroomLinkedGroupSpec struct {
	GroupID  string `json:"group_id"`
	SyncMode string `json:"sync_mode,omitempty"` // "manual" (default) | "auto"
}

type WorkroomLinkedGroupSummary struct {
	GroupID                string `json:"group_id"`
	GroupName              string `json:"group_name"`
	SyncMode               string `json:"sync_mode"` // "manual" | "auto"
	LastSyncedRev          int64  `json:"last_synced_rev"`
	CurrentRev             int64  `json:"current_rev"`
	OutOfSync              bool   `json:"out_of_sync"`
	PendingAdditions       int    `json:"pending_additions,omitempty"`
	PendingRemovals        int    `json:"pending_removals,omitempty"`
	PendingRemovalsRunning int    `json:"pending_removals_running,omitempty"`
	LinkedAt               int64  `json:"linked_at"`
	UpdatedAt              int64  `json:"updated_at"`
}

type GroupSyncSkippedMember struct {
	CoworkerID string `json:"coworker_id"`
	ScopeRoot  string `json:"scope_root,omitempty"`
	Reason     string `json:"reason"`
}

type GroupSyncReport struct {
	GroupID                string                   `json:"group_id"`
	GroupName              string                   `json:"group_name"`
	DryRun                 bool                     `json:"dry_run,omitempty"`
	TargetRev              int64                    `json:"target_rev"`
	Added                  []string                 `json:"added,omitempty"`
	Removed                []string                 `json:"removed,omitempty"`
	SkippedUntrusted       []GroupSyncSkippedMember `json:"skipped_untrusted,omitempty"`
	SkippedScopeMismatch   []GroupSyncSkippedMember `json:"skipped_scope_mismatch,omitempty"`
	SkippedConflict        []GroupSyncSkippedMember `json:"skipped_conflict,omitempty"`
	SkippedExisting        []string                 `json:"skipped_existing,omitempty"`
	SkippedCapacity        []GroupSyncSkippedMember `json:"skipped_capacity,omitempty"`
	PendingRemovalsRunning []string                 `json:"pending_removals_running,omitempty"`
}

type ListCoworkerGroupsRequest struct{}

type ListCoworkerGroupsResponse struct {
	MachineID string          `json:"machine_id"`
	Groups    []CoworkerGroup `json:"groups"`
}

type GetCoworkerGroupRequest struct {
	GroupID string `json:"group_id"`
}

type GetCoworkerGroupResponse struct {
	Group CoworkerGroup `json:"group"`
}

type PreviewWorkroomGroupSyncRequest struct {
	RoomID  string `json:"room_id"`
	GroupID string `json:"group_id"`
}

type PreviewWorkroomGroupSyncResponse struct {
	Report GroupSyncReport `json:"report"`
}

type CreateCoworkerGroupRequest struct {
	ID             string                    `json:"id,omitempty"`
	Name           string                    `json:"name"`
	Description    string                    `json:"description,omitempty"`
	DefaultLeadID  string                    `json:"default_lead_id,omitempty"`
	DefaultCharter string                    `json:"default_charter,omitempty"`
	Members        []CoworkerGroupMemberSpec `json:"members"`
}

type CreateCoworkerGroupResponse struct {
	OK    bool          `json:"ok"`
	Group CoworkerGroup `json:"group"`
}

type UpdateCoworkerGroupRequest struct {
	GroupID        string                     `json:"group_id"`
	Name           *string                    `json:"name,omitempty"`
	Description    *string                    `json:"description,omitempty"`
	DefaultLeadID  *string                    `json:"default_lead_id,omitempty"`
	DefaultCharter *string                    `json:"default_charter,omitempty"`
	Members        *[]CoworkerGroupMemberSpec `json:"members,omitempty"`
}

type UpdateCoworkerGroupResponse struct {
	OK             bool                       `json:"ok"`
	Group          CoworkerGroup              `json:"group"`
	SyncedRoomIDs  []string                   `json:"synced_room_ids,omitempty"`
	PendingRoomIDs []string                   `json:"pending_room_ids,omitempty"`
	RoomReports    map[string]GroupSyncReport `json:"room_reports,omitempty"`
}

type DeleteCoworkerGroupRequest struct {
	GroupID string `json:"group_id"`
}

type DeleteCoworkerGroupResponse struct {
	OK bool `json:"ok"`
}

type ImportGroupToWorkroomRequest struct {
	RoomID     string `json:"room_id"`
	GroupID    string `json:"group_id"`
	SyncMode   string `json:"sync_mode,omitempty"` // "manual" (default) | "auto"
	ApplyLead  bool   `json:"apply_lead,omitempty"`
	NotifyLead *bool  `json:"notify_lead,omitempty"`
}

type ImportGroupToWorkroomResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
	Report   GroupSyncReport `json:"report"`
}

type SyncWorkroomGroupRequest struct {
	RoomID             string `json:"room_id"`
	GroupID            string `json:"group_id"`
	ApplyRemovals      bool   `json:"apply_removals,omitempty"`
	ForceRemoveRunning bool   `json:"force_remove_running,omitempty"`
	NotifyLead         *bool  `json:"notify_lead,omitempty"`
}

type SyncWorkroomGroupResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
	Report   GroupSyncReport `json:"report"`
}

type UpdateWorkroomGroupLinkRequest struct {
	RoomID   string  `json:"room_id"`
	GroupID  string  `json:"group_id"`
	SyncMode *string `json:"sync_mode,omitempty"` // "manual" | "auto"
	Unbind   bool    `json:"unbind,omitempty"`
}

type UpdateWorkroomGroupLinkResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}

type CoworkerGroupsUpdatedEvent struct {
	MachineID string          `json:"machine_id"`
	Groups    []CoworkerGroup `json:"groups"`
}

// --- Workroom Org Hierarchy & Mandate Update RPC ---

type WorkroomMemberOrgPatch struct {
	CoworkerID  string  `json:"coworker_id"`
	RoleTag     *string `json:"role_tag,omitempty"`     // "lead" | "sub_lead" | "assistant" | "member"
	ReportsTo   *string `json:"reports_to,omitempty"`   // "" clears reporting line
	RoomMandate *string `json:"room_mandate,omitempty"` // "" clears mandate; <= 1024 B
}

type UpdateWorkroomOrgRequest struct {
	RoomID                string                   `json:"room_id"`
	LeadCoworkerID        *string                  `json:"lead_coworker_id,omitempty"`
	Charter               *string                  `json:"charter,omitempty"`
	Members               []WorkroomMemberOrgPatch `json:"members,omitempty"`
	NotifyLeadDoubleCheck bool                     `json:"notify_lead_double_check,omitempty"`
}

type UpdateWorkroomOrgResponse struct {
	OK       bool            `json:"ok"`
	Workroom WorkroomSummary `json:"workroom"`
}
