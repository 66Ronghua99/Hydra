package coworker

import (
	"context"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// runtimeCatalogProvider is optionally implemented by *runtime.Manager (and test mocks)
// to query real machine-allowed CLI models, efforts, and agent modes.
type runtimeCatalogProvider interface {
	ListCatalog(ctx context.Context, agentType, projectPath string) (*protocol.CLICatalog, *protocol.RPCError)
}

// RuntimeInfoEntry describes one enabled CLI runtime and its discovered capabilities.
type RuntimeInfoEntry struct {
	CLI        string   `json:"cli"`
	Models     []string `json:"models"`
	Efforts    []string `json:"efforts"`
	AgentModes []string `json:"agent_modes"`
}

// WorkroomRuntimeView is returned by POST /v1/coworker/runtime.
type WorkroomRuntimeView struct {
	OK                    bool               `json:"ok"`
	AllowLeadStaffing     bool               `json:"allow_lead_staffing"`
	LeadPermissionCeiling string             `json:"lead_permission_ceiling"`
	RoomMemberCount       int                `json:"room_member_count"`
	MaxMembers            int                `json:"max_members"`
	ActiveTurns           int                `json:"active_turns"`
	MaxConcurrentTurns    int                `json:"max_concurrent_turns"`
	Runtimes              []RuntimeInfoEntry `json:"runtimes"`
}

// StatusMemberView describes one member's live runtime & orchestration state
// returned by POST /v1/coworker/status.
type StatusMemberView struct {
	CoworkerID          string                                `json:"coworker_id"`
	DisplayName         string                                `json:"display_name"`
	Title               string                                `json:"title,omitempty"`
	RoleTag             string                                `json:"role_tag"`
	ReportsTo           string                                `json:"reports_to,omitempty"`
	IsLead              bool                                  `json:"is_lead"`
	Ephemeral           bool                                  `json:"ephemeral"`
	CreatedBy           string                                `json:"created_by"`
	Status              string                                `json:"status"`
	RunningForSec       int64                                 `json:"running_for_sec"`
	UnreadCount         int                                   `json:"unread_count"`
	PendingInteractions int                                   `json:"pending_interactions"`
	CLI                 string                                `json:"cli"`
	Model               string                                `json:"model,omitempty"`
	CLIPermission       string                                `json:"cli_permission"`
	ContextHealth       *protocol.WorkroomMemberContextHealth `json:"context_health,omitempty"`
}

// WorkroomStatusView is returned by POST /v1/coworker/status.
type WorkroomStatusView struct {
	OK                 bool               `json:"ok"`
	RoomID             string             `json:"room_id"`
	RoomStatus         string             `json:"room_status"`
	AllowLeadStaffing  bool               `json:"allow_lead_staffing"`
	MemberCount        int                `json:"member_count"`
	MaxMembers         int                `json:"max_members"`
	ActiveTurns        int                `json:"active_turns"`
	MaxConcurrentTurns int                `json:"max_concurrent_turns"`
	PendingDeliveries  int                `json:"pending_deliveries"`
	Members            []StatusMemberView `json:"members"`
}

// RosterMemberView is returned by the read-only UDS /v1/coworker/roster endpoint.
type RosterMemberView struct {
	CoworkerID          string  `json:"coworker_id"`
	DisplayName         string  `json:"display_name"`
	Title               string  `json:"title,omitempty"`
	RoleTag             string  `json:"role_tag,omitempty"`
	ReportsTo           string  `json:"reports_to,omitempty"`
	RoomMandate         string  `json:"room_mandate,omitempty"`
	Status              string  `json:"status"`
	IsLead              bool    `json:"is_lead"`
	AccessSummary       string  `json:"access_summary"`
	UnreadCount         int     `json:"unread_count"`
	LastInputTokens     int64   `json:"last_input_tokens"`
	ContextWindowTokens int64   `json:"context_window_tokens"`
	ContextPercent      float64 `json:"context_percent"`
	CompactionCount     int     `json:"compaction_count"`
	LastActiveAt        int64   `json:"last_active_at"`
	BusySeconds         int64   `json:"busy_seconds"`
}

// WorkroomRosterView is the read-only snapshot returned to Coworker sessions via `/v1/coworker/roster`.
type WorkroomRosterView struct {
	RoomID         string             `json:"room_id"`
	Title          string             `json:"title"`
	RosterRev      int64              `json:"roster_rev"`
	LeadCoworkerID string             `json:"lead_coworker_id,omitempty"`
	Charter        string             `json:"charter,omitempty"`
	Members        []RosterMemberView `json:"members"`
}

func computeRosterContextPercent(inputTokens, windowTokens int64) float64 {
	if windowTokens <= 0 || inputTokens <= 0 {
		return 0
	}
	pct := (float64(inputTokens) / float64(windowTokens)) * 100.0
	if pct > 100.0 {
		pct = 100.0
	}
	return math.Round(pct*10) / 10
}

func (m *Manager) snapshotRoomInFlight(room protocol.WorkroomSummary) (activeTurns int, pendingCount int, started map[string]time.Time) {
	started = make(map[string]time.Time, len(room.Members))
	m.mu.Lock()
	activeTurns = m.activeRoomTurnsLocked(room.ID)
	pendingCount = len(m.pendingDeliveries[room.ID])
	for _, mem := range room.Members {
		if st := m.members[memberKey{roomID: room.ID, coworkerID: mem.CoworkerID}]; st != nil && st.inFlight && !st.turnStartedAt.IsZero() {
			started[mem.CoworkerID] = st.turnStartedAt
		}
	}
	m.mu.Unlock()
	return activeTurns, pendingCount, started
}

func memberRunningSeconds(now time.Time, mem protocol.WorkroomMember, started map[string]time.Time) int64 {
	if mem.Status != MemberStatusRunning {
		return 0
	}
	var secs int64
	if startedAt, ok := started[mem.CoworkerID]; ok {
		secs = int64(now.Sub(startedAt) / time.Second)
	} else if mem.LastActiveAt > 0 {
		secs = now.Unix() - mem.LastActiveAt
	}
	if secs < 0 {
		return 0
	}
	return secs
}

func resolvedMemberRoleTag(room protocol.WorkroomSummary, mem protocol.WorkroomMember) (string, bool) {
	isLead := room.LeadCoworkerID != "" && mem.CoworkerID == room.LeadCoworkerID
	roleTag := mem.RoleTag
	if roleTag == "" {
		if isLead {
			roleTag = RoleTagLead
		} else {
			roleTag = RoleTagMember
		}
	}
	return roleTag, isLead
}

const runtimeCatalogPerCLITimeout = 3 * time.Second

// RuntimeListForCoworker serves POST /v1/coworker/runtime (strictly Lead-only) using
// real guard policies and runtime.Manager.ListCatalog with bounded per-CLI timeouts
// outside locks (never hardcoded mock lists).
func (m *Manager) RuntimeListForCoworker(ctx context.Context, roomID, coworkerID string) (WorkroomRuntimeView, error) {
	room, leadMem, err := m.requireRoomLead(roomID, coworkerID)
	if err != nil {
		return WorkroomRuntimeView{}, err
	}

	leadCeiling, _ := m.effectiveLeadPermissionCeiling(room, leadMem)

	m.mu.Lock()
	activeTurns := m.activeRoomTurnsLocked(room.ID)
	m.mu.Unlock()

	primaryDir := primaryWorkspaceDir(room)
	var catalogProvider runtimeCatalogProvider
	if m.rt != nil {
		if cp, ok := m.rt.(runtimeCatalogProvider); ok {
			catalogProvider = cp
		}
	}

	listCatalogBounded := func(cli string) (*protocol.CLICatalog, *protocol.RPCError) {
		catCtx, cancel := context.WithTimeout(ctx, runtimeCatalogPerCLITimeout)
		defer cancel()
		return catalogProvider.ListCatalog(catCtx, cli, primaryDir)
	}

	var clis []string
	if m.guard != nil {
		clis = orderEnabledCLIs(m.guard.EnabledCLIs())
	} else if catalogProvider != nil {
		for _, id := range clidesc.SupportedIDs() {
			if cat, rpcErr := listCatalogBounded(id); rpcErr == nil && cat != nil && cat.NativeSupported {
				clis = append(clis, id)
			}
		}
	}

	runtimes := make([]RuntimeInfoEntry, 0, len(clis))
	for _, cli := range clis {
		entry := RuntimeInfoEntry{
			CLI:        cli,
			Models:     []string{},
			Efforts:    []string{},
			AgentModes: []string{},
		}
		if catalogProvider != nil {
			if cat, rpcErr := listCatalogBounded(cli); rpcErr == nil && cat != nil {
				seenEff := make(map[string]struct{})
				for _, mdl := range cat.Models {
					if id := strings.TrimSpace(mdl.ID); id != "" {
						entry.Models = append(entry.Models, id)
					}
					for _, eff := range mdl.SupportedEfforts {
						if e := strings.TrimSpace(eff); e != "" {
							if _, dup := seenEff[e]; !dup {
								seenEff[e] = struct{}{}
								entry.Efforts = append(entry.Efforts, e)
							}
						}
					}
				}
				if len(cat.Efforts) > 0 {
					entry.Efforts = make([]string, 0, len(cat.Efforts))
					for _, eff := range cat.Efforts {
						if e := strings.TrimSpace(eff); e != "" {
							entry.Efforts = append(entry.Efforts, e)
						}
					}
				}
				for _, mode := range cat.Modes {
					if id := strings.TrimSpace(mode.ID); id != "" {
						entry.AgentModes = append(entry.AgentModes, id)
					}
				}
			}
		} else if m.guard != nil {
			if pol, ok := m.guard.CLIPolicy(cli); ok && len(pol.AllowedModels) > 0 {
				entry.Models = append(entry.Models, pol.AllowedModels...)
			}
		}
		runtimes = append(runtimes, entry)
	}

	return WorkroomRuntimeView{
		OK:                    true,
		AllowLeadStaffing:     room.AllowLeadStaffing,
		LeadPermissionCeiling: leadCeiling,
		RoomMemberCount:       len(room.Members),
		MaxMembers:            MaxMembersPerWorkroom,
		ActiveTurns:           activeTurns,
		MaxConcurrentTurns:    m.effectiveMaxConcurrentTurns(room),
		Runtimes:              runtimes,
	}, nil
}

func orderEnabledCLIs(enabled []string) []string {
	if len(enabled) == 0 {
		return nil
	}
	set := make(map[string]bool, len(enabled))
	for _, c := range enabled {
		if t := strings.TrimSpace(c); t != "" {
			set[t] = true
		}
	}
	out := make([]string, 0, len(set))
	for _, canonical := range clidesc.SupportedIDs() {
		if set[canonical] {
			out = append(out, canonical)
			delete(set, canonical)
		}
	}
	if len(set) > 0 {
		extra := make([]string, 0, len(set))
		for c := range set {
			extra = append(extra, c)
		}
		sort.Strings(extra)
		out = append(out, extra...)
	}
	return out
}

// StatusForCoworker serves POST /v1/coworker/status with live member status,
// running duration, pending interactions, concurrency utilization, and runtime metadata.
func (m *Manager) StatusForCoworker(roomID, _ string) (WorkroomStatusView, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return WorkroomStatusView{}, err
	}

	now := m.nowTime()
	activeTurns, pendingCount, started := m.snapshotRoomInFlight(room)

	members := make([]StatusMemberView, 0, len(room.Members))
	for _, mem := range room.Members {
		roleTag, isLead := resolvedMemberRoleTag(room, mem)
		pendingInteractions := 0
		if m.rt != nil && mem.SessionID != "" && mem.SessionAgentType != "" {
			pendingInteractions = len(m.rt.PendingInteractions(mem.SessionAgentType, mem.SessionID))
		}
		cli := strings.TrimSpace(mem.SessionAgentType)
		model := ""
		cliPerm := PermissionDefault
		if detail, derr := m.loadMemberBlueprint(room.ID, mem); derr == nil {
			if cli == "" {
				cli = detail.Summary.Runtime.CLI
			}
			model = detail.Summary.Runtime.Model
			cliPerm = detail.Summary.Permissions.CLIPermission
		}
		members = append(members, StatusMemberView{
			CoworkerID:          mem.CoworkerID,
			DisplayName:         mem.DisplayName,
			Title:               mem.Title,
			RoleTag:             roleTag,
			ReportsTo:           mem.ReportsTo,
			IsLead:              isLead,
			Ephemeral:           mem.Ephemeral,
			CreatedBy:           mem.CreatedBy,
			Status:              mem.Status,
			RunningForSec:       memberRunningSeconds(now, mem, started),
			UnreadCount:         mem.UnreadCount,
			PendingInteractions: pendingInteractions,
			CLI:                 cli,
			Model:               model,
			CLIPermission:       cliPerm,
			ContextHealth:       mem.ContextHealth,
		})
	}

	return WorkroomStatusView{
		OK:                 true,
		RoomID:             room.ID,
		RoomStatus:         room.Status,
		AllowLeadStaffing:  room.AllowLeadStaffing,
		MemberCount:        len(room.Members),
		MaxMembers:         MaxMembersPerWorkroom,
		ActiveTurns:        activeTurns,
		MaxConcurrentTurns: m.effectiveMaxConcurrentTurns(room),
		PendingDeliveries:  pendingCount,
		Members:            members,
	}, nil
}

// RosterForCoworker returns a strictly read-only snapshot of the Workroom's current
// members, Lead, hierarchy/mandates, live load/context telemetry, roster_rev, and
// optional Charter for an authenticated member.
func (m *Manager) RosterForCoworker(roomID, _ string) (WorkroomRosterView, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return WorkroomRosterView{}, err
	}

	now := m.nowTime()
	_, _, started := m.snapshotRoomInFlight(room)

	members := make([]RosterMemberView, 0, len(room.Members))
	for _, mem := range room.Members {
		roleTag, isLead := resolvedMemberRoleTag(room, mem)
		var lastInputTokens, contextWindowTokens int64
		var compactionCount int
		if mem.ContextHealth != nil {
			if mem.ContextHealth.LastInputTokens > 0 {
				lastInputTokens = int64(mem.ContextHealth.LastInputTokens)
			}
			if mem.ContextHealth.ContextWindowTokens > 0 {
				contextWindowTokens = int64(mem.ContextHealth.ContextWindowTokens)
			}
			if mem.ContextHealth.CompactionCount > 0 {
				compactionCount = mem.ContextHealth.CompactionCount
			}
		}
		members = append(members, RosterMemberView{
			CoworkerID:          mem.CoworkerID,
			DisplayName:         mem.DisplayName,
			Title:               mem.Title,
			RoleTag:             roleTag,
			ReportsTo:           mem.ReportsTo,
			RoomMandate:         mem.RoomMandate,
			Status:              mem.Status,
			IsLead:              isLead,
			AccessSummary:       formatMemberAccessSummary(room.Workspaces, mem),
			UnreadCount:         mem.UnreadCount,
			LastInputTokens:     lastInputTokens,
			ContextWindowTokens: contextWindowTokens,
			ContextPercent:      computeRosterContextPercent(lastInputTokens, contextWindowTokens),
			CompactionCount:     compactionCount,
			LastActiveAt:        mem.LastActiveAt,
			BusySeconds:         memberRunningSeconds(now, mem, started),
		})
	}
	return WorkroomRosterView{
		RoomID:         room.ID,
		Title:          room.Title,
		RosterRev:      room.RosterRev,
		LeadCoworkerID: room.LeadCoworkerID,
		Charter:        room.Charter,
		Members:        members,
	}, nil
}
