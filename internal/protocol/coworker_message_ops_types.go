package protocol

const (
	// Workroom queued message control signed write actions
	ActionEditWorkroomMessage     = "edit_workroom_message"
	ActionWithdrawWorkroomMessage = "withdraw_workroom_message"

	// Workroom queued message control ephemeral live events
	EventWorkroomMessageUpdated = "workroom.message_updated"
	EventWorkroomMessageDeleted = "workroom.message_deleted"
)

// WorkroomMessageMeta carries optional structured origin or edit metadata
// (e.g. scheduled trigger, roster event, or Owner edit timestamp).
type WorkroomMessageMeta struct {
	ScheduleID      string   `json:"schedule_id,omitempty"`
	ScheduleName    string   `json:"schedule_name,omitempty"`
	CronExpr        string   `json:"cron_expr,omitempty"`
	Timezone        string   `json:"timezone,omitempty"`
	ManualTrigger   bool     `json:"manual_trigger,omitempty"`
	RosterEventKind string   `json:"roster_event_kind,omitempty"` // "member_joined" | "member_left" | "member_spawned" | "member_destroyed" | "member_updated" | "member_aborted" | "member_refreshed" | "group_imported" | "group_synced" | "lead_changed" | "org_updated"
	RosterRev       int64    `json:"roster_rev,omitempty"`
	ActorID         string   `json:"actor_id,omitempty"`
	GroupID         string   `json:"group_id,omitempty"`
	GroupName       string   `json:"group_name,omitempty"`
	AddedMembers    []string `json:"added_members,omitempty"`
	RemovedMembers  []string `json:"removed_members,omitempty"`
	UpdatedMembers  []string `json:"updated_members,omitempty"`
	CharterUpdated  bool     `json:"charter_updated,omitempty"`
	LeadCoworkerID  string   `json:"lead_coworker_id,omitempty"`
	EditedAt        int64    `json:"edited_at,omitempty"`
}

// EditWorkroomMessageRequest edits an undelivered queued Owner message in a Workroom.
type EditWorkroomMessageRequest struct {
	RoomID     string   `json:"room_id"`
	MessageID  int64    `json:"message_id"`
	BodyMD     string   `json:"body_md"`
	Recipients []string `json:"recipients,omitempty"`
}

// EditWorkroomMessageResponse returns the updated message and refreshed Workroom summary.
type EditWorkroomMessageResponse struct {
	OK       bool             `json:"ok"`
	Message  WorkroomMessage  `json:"message"`
	Workroom *WorkroomSummary `json:"workroom,omitempty"`
}

// WithdrawWorkroomMessageRequest deletes an undelivered queued Owner message in a Workroom.
type WithdrawWorkroomMessageRequest struct {
	RoomID    string `json:"room_id"`
	MessageID int64  `json:"message_id"`
}

// WithdrawWorkroomMessageResponse confirms deletion of an undelivered Workroom message.
type WithdrawWorkroomMessageResponse struct {
	OK        bool             `json:"ok"`
	RoomID    string           `json:"room_id"`
	MessageID int64            `json:"message_id"`
	Workroom  *WorkroomSummary `json:"workroom,omitempty"`
}

// WorkroomMessageUpdatedEvent notifies clients when a queued Workroom message is edited in place.
type WorkroomMessageUpdatedEvent struct {
	MachineID string          `json:"machine_id"`
	RoomID    string          `json:"room_id"`
	Message   WorkroomMessage `json:"message"`
}

// WorkroomMessageDeletedEvent notifies clients when a queued Workroom message is withdrawn.
type WorkroomMessageDeletedEvent struct {
	MachineID string `json:"machine_id"`
	RoomID    string `json:"room_id"`
	MessageID int64  `json:"message_id"`
}
