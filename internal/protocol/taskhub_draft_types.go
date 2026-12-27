package protocol

// Task Hub AI-Native Async Draft mode, status, and phase constants.
const (
	TaskHubDraftModeTask     = "task"
	TaskHubDraftModeBot      = "bot"
	TaskHubDraftModeWorkflow = "workflow"

	TaskHubDraftStatusQueued    = "queued"
	TaskHubDraftStatusRunning   = "running"
	TaskHubDraftStatusCompleted = "completed"
	TaskHubDraftStatusFailed    = "failed"
	TaskHubDraftStatusCancelled = "cancelled"

	TaskHubDraftPhaseQueued       = "queued"
	TaskHubDraftPhaseInitializing = "initializing"
	TaskHubDraftPhaseGenerating   = "generating"
	TaskHubDraftPhaseValidating   = "validating"
	TaskHubDraftPhaseReady        = "ready"
	TaskHubDraftPhaseApplying     = "applying"
	TaskHubDraftPhaseApplied      = "applied"
	TaskHubDraftPhaseFailed       = "failed"
	TaskHubDraftPhaseCancelled    = "cancelled"
)

// --- Request / Response ---

type StartTaskHubDraftRequest struct {
	Mode       string `json:"mode"`                  // "task" | "bot" | "workflow"
	ScopeRoot  string `json:"scope_root,omitempty"`  // "" = Global, or canonical project root
	Prompt     string `json:"prompt"`                // trimmed non-empty, <= 16 KiB
	CLI        string `json:"cli,omitempty"`         // must be in enabled_clis
	Model      string `json:"model,omitempty"`
	Effort     string `json:"effort,omitempty"`      // validated by guard.ValidateEffort
	TimeoutSec int    `json:"timeout_sec,omitempty"` // default 180 (task/bot) / 300 (workflow); clamped [30, 600]
}

type StartTaskHubDraftResponse struct {
	OK  bool            `json:"ok"`
	Job TaskHubDraftJob `json:"job"`
}

type ListTaskHubDraftsRequest struct {
	ScopeRoot      string `json:"scope_root,omitempty"`
	FilterScope    bool   `json:"filter_scope,omitempty"`
	IncludePreview bool   `json:"include_preview,omitempty"`
}

type ListTaskHubDraftsResponse struct {
	MachineID string            `json:"machine_id"`
	Jobs      []TaskHubDraftJob `json:"jobs"`
}

type GetTaskHubDraftRequest struct {
	JobID string `json:"job_id"`
}

type GetTaskHubDraftResponse struct {
	MachineID string          `json:"machine_id"`
	Job       TaskHubDraftJob `json:"job"`
}

type CancelTaskHubDraftRequest struct {
	JobID string `json:"job_id"`
}

type CancelTaskHubDraftResponse struct {
	OK  bool            `json:"ok"`
	Job TaskHubDraftJob `json:"job"`
}

type RetryTaskHubDraftRequest struct {
	JobID      string  `json:"job_id"`
	Prompt     string  `json:"prompt,omitempty"`
	CLI        string  `json:"cli,omitempty"`
	Model      *string `json:"model,omitempty"`
	Effort     *string `json:"effort,omitempty"`
	TimeoutSec int     `json:"timeout_sec,omitempty"`
}

type RetryTaskHubDraftResponse struct {
	OK  bool            `json:"ok"`
	Job TaskHubDraftJob `json:"job"`
}

type ApplyTaskHubDraftRequest struct {
	JobID           string `json:"job_id"`
	TrustBots       bool   `json:"trust_bots,omitempty"`       // DEFAULT FALSE (hard security invariant)
	DispatchKickoff *bool  `json:"dispatch_kickoff,omitempty"` // default true when preview has task/task_group
}

type ApplyTaskHubDraftResponse struct {
	OK     bool                    `json:"ok"`
	Job    TaskHubDraftJob         `json:"job"`
	Result TaskHubDraftApplyResult `json:"result"`
}

type DismissTaskHubDraftRequest struct {
	JobID string `json:"job_id"`
}

type DismissTaskHubDraftResponse struct {
	OK bool `json:"ok"`
}

// --- Job / Preview / Validation / ApplyResult / Event ---

type TaskHubDraftJob struct {
	JobID           string                   `json:"job_id"` // "thdraft-" + 12 hex
	MachineID       string                   `json:"machine_id"`
	Mode            string                   `json:"mode" tstype:"'task' | 'bot' | 'workflow'"`
	ScopeRoot       string                   `json:"scope_root"`
	ProjectName     string                   `json:"project_name,omitempty"`
	Status          string                   `json:"status"`
	Phase           string                   `json:"phase"`
	ProgressMessage string                   `json:"progress_message,omitempty"`
	Prompt          string                   `json:"prompt"`
	CLI             string                   `json:"cli"`
	Model           string                   `json:"model,omitempty"`
	Effort          string                   `json:"effort,omitempty"`
	TimeoutSec      int                      `json:"timeout_sec"`
	Attempt         int                      `json:"attempt"`
	CreatedAt       int64                    `json:"created_at"`
	StartedAt       int64                    `json:"started_at,omitempty"`
	UpdatedAt       int64                    `json:"updated_at"`
	CompletedAt     int64                    `json:"completed_at,omitempty"`
	AppliedAt       int64                    `json:"applied_at,omitempty"`
	Error           string                   `json:"error,omitempty"`
	Summary         string                   `json:"summary,omitempty"`
	ValidationValid *bool                    `json:"validation_valid,omitempty"`
	ErrorCount      int                      `json:"error_count,omitempty"`
	WarningCount    int                      `json:"warning_count,omitempty"`
	BotCount        int                      `json:"bot_count,omitempty"`
	TaskTypeCount   int                      `json:"task_type_count,omitempty"`
	TaskCount       int                      `json:"task_count,omitempty"`
	Preview         *TaskHubDraftPreview     `json:"preview,omitempty"`
	Validation      *TaskHubDraftValidation  `json:"validation,omitempty"`
	ApplyResult     *TaskHubDraftApplyResult `json:"apply_result,omitempty"`
}

type TaskHubDraftJobEvent struct {
	MachineID string          `json:"machine_id"`
	Job       TaskHubDraftJob `json:"job"` // lightweight (Preview omitted)
	Removed   bool            `json:"removed,omitempty"`
}

type DraftTaskTypeSpec struct {
	Name           string                     `json:"name"`
	Description    string                     `json:"description,omitempty"`
	Fields         map[string]TaskFieldSchema `json:"fields,omitempty"`
	ReusedExisting bool                       `json:"reused_existing,omitempty"`
}

type DraftCommandGateSpec struct {
	Name       string `json:"name"`
	Cmd        string `json:"cmd"`
	TimeoutSec int    `json:"timeout_sec,omitempty"`
}

type DraftCronTriggerSpec struct {
	ID            string         `json:"id"`
	Schedule      string         `json:"schedule"`
	Timezone      string         `json:"timezone,omitempty"`
	TaskType      string         `json:"task_type"`
	Title         string         `json:"title"`
	Fields        map[string]any `json:"fields,omitempty"`
	BodyMD        string         `json:"body_md,omitempty"`
	SkipIfRunning *bool          `json:"skip_if_running,omitempty"`
}

type DraftBotBudgetSpec struct {
	MaxConcurrency int                   `json:"max_concurrency,omitempty"`
	MaxRetries     int                   `json:"max_retries,omitempty"`
	RetryStrategy  string                `json:"retry_strategy,omitempty"`
	MaxHops        int                   `json:"max_hops,omitempty"`
	MaxQueued      int                   `json:"max_queued,omitempty"`
	RateLimitPerHr int                   `json:"rate_limit_per_hour,omitempty"`
	Locks          []ResourceLockSummary `json:"locks,omitempty"`
}

type DraftBotSpec struct {
	ID          string                 `json:"id"`
	Name        string                 `json:"name"`
	Description string                 `json:"description,omitempty"`
	Enabled     *bool                  `json:"enabled,omitempty"`
	Accepts     []string               `json:"accepts"`
	Emits       []string               `json:"emits,omitempty"`
	Runtime     BotRuntimeSummary      `json:"runtime"`
	Workspace   BotWorkspaceSummary    `json:"workspace"`
	Permissions BotPermissionsSummary  `json:"permissions"`
	Gates       []DraftCommandGateSpec `json:"gates,omitempty"`
	Triggers    []DraftCronTriggerSpec `json:"triggers,omitempty"`
	Budget      DraftBotBudgetSpec     `json:"budget,omitempty"`
	SoulMD      string                 `json:"soul_md"`
	MemoryMD    string                 `json:"memory_md,omitempty"`
}

type DraftTaskItemSpec struct {
	RefID           string               `json:"ref_id,omitempty"` // local slug for intra-group depends_on
	Type            string               `json:"type"`
	Title           string               `json:"title"`
	TargetBotID     string               `json:"target_bot_id,omitempty"`
	Fields          map[string]any       `json:"fields,omitempty"`
	BodyMD          string               `json:"body_md,omitempty"`
	DependsOn       []string             `json:"depends_on,omitempty"` // ref_ids or existing task IDs
	DependsMode     string               `json:"depends_mode,omitempty"`
	PermissionGrant *TaskPermissionGrant `json:"permission_grant,omitempty"`
	RuntimeOverride *TaskRuntimeOverride `json:"runtime_override,omitempty"`
}

type DraftTaskGroupSpec struct {
	Title       string              `json:"title"`
	Description string              `json:"description,omitempty"`
	Context     map[string]any      `json:"context,omitempty"`
	BotLimits   map[string]int      `json:"bot_limits,omitempty"`
	Tasks       []DraftTaskItemSpec `json:"tasks"`
}

type TaskHubDraftPreview struct {
	Summary   string              `json:"summary"`
	TaskTypes []DraftTaskTypeSpec `json:"task_types,omitempty"`
	Bots      []DraftBotSpec      `json:"bots,omitempty"`
	Task      *DraftTaskItemSpec  `json:"task,omitempty"`
	TaskGroup *DraftTaskGroupSpec `json:"task_group,omitempty"`
}

type TaskHubDraftValidation struct {
	Valid             bool              `json:"valid"`
	Errors            []string          `json:"errors,omitempty"`
	Warnings          []string          `json:"warnings,omitempty"`
	BotErrors         map[string]string `json:"bot_errors,omitempty"`
	BotConflicts      []string          `json:"bot_conflicts,omitempty"`
	TaskTypeConflicts []string          `json:"task_type_conflicts,omitempty"`
	PreviewGroups     []BotGroupSummary `json:"preview_groups,omitempty"`
}

type TaskHubDraftApplyResult struct {
	ScopeRoot          string   `json:"scope_root"`
	WrittenTaskTypes   []string `json:"written_task_types,omitempty"`
	CreatedBotIDs      []string `json:"created_bot_ids,omitempty"`
	TrustedBotIDs      []string `json:"trusted_bot_ids,omitempty"`
	CreatedTaskGroupID string   `json:"created_task_group_id,omitempty"`
	CreatedTaskIDs     []string `json:"created_task_ids,omitempty"`
}
