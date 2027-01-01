package protocol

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
