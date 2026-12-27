package coworker

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// StoredCoworkerGroupMember represents a persisted member reference inside a Work Group.
type StoredCoworkerGroupMember struct {
	CoworkerID       string
	ScopeRoot        string
	DefaultAccess    string
	RoleTag          string
	DefaultReportsTo string
	DefaultMandate   string
	SortOrder        int
}

// StoredCoworkerGroup represents a persisted Work Group record in coworkers.db.
type StoredCoworkerGroup struct {
	ID              string
	Name            string
	Description     string
	DefaultLeadID   string
	DefaultCharter  string
	Revision        int64
	Members         []StoredCoworkerGroupMember
	LinkedRoomCount int
	CreatedAt       int64
	UpdatedAt       int64
}

// GroupPatch applies partial updates to a stored Work Group.
type GroupPatch struct {
	Name           *string
	Description    *string
	DefaultLeadID  *string
	DefaultCharter *string
	Members        *[]StoredCoworkerGroupMember
}

// StoredWorkroomLinkedGroup tracks a Workroom's binding to a Work Group, including
// the exact set of coworker IDs last synced from this group into the room so manual
// individual invites are never mistakenly targeted for removal.
type StoredWorkroomLinkedGroup struct {
	RoomID          string
	GroupID         string
	SyncMode        string
	LastSyncedRev   int64
	SyncedMemberIDs []string
	LinkedAt        int64
	UpdatedAt       int64
}

// RosterEventPayload captures a structured Workroom roster change stored in workroom_roster_events.
type RosterEventPayload struct {
	GroupID        string   `json:"group_id,omitempty"`
	GroupName      string   `json:"group_name,omitempty"`
	AddedMembers   []string `json:"added_members,omitempty"`
	RemovedMembers []string `json:"removed_members,omitempty"`
	UpdatedMembers []string `json:"updated_members,omitempty"`
	CharterUpdated bool     `json:"charter_updated,omitempty"`
	LeadCoworkerID string   `json:"lead_coworker_id,omitempty"`
}

// RosterEventRecord is a persisted row from workroom_roster_events.
type RosterEventRecord struct {
	RoomID    string
	Rev       int64
	Kind      string
	Payload   RosterEventPayload
	CreatedAt int64
}

// ValidateGroupSyncMode normalizes and validates "manual" | "auto" (empty defaults to "manual").
func ValidateGroupSyncMode(raw string) (string, error) {
	mode := strings.TrimSpace(strings.ToLower(raw))
	if mode == "" {
		return GroupSyncModeManual, nil
	}
	switch mode {
	case GroupSyncModeManual, GroupSyncModeAuto:
		return mode, nil
	default:
		return "", fmt.Errorf("%w: invalid sync_mode %q (must be manual or auto)", ErrInvalidInput, raw)
	}
}

// ValidateGroupName validates a Work Group display name (1..64 runes, no control chars).
func ValidateGroupName(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: group name is required", ErrInvalidInput)
	}
	if utf8.RuneCountInString(trimmed) > MaxGroupNameRunes {
		return "", fmt.Errorf("%w: group name exceeds maximum length (%d runes)", ErrInvalidInput, MaxGroupNameRunes)
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("%w: group name must not contain control characters", ErrInvalidInput)
		}
	}
	return trimmed, nil
}

// ValidateGroupDescription validates an optional group description (<= 512 bytes).
func ValidateGroupDescription(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) > MaxGroupDescriptionBytes {
		return "", fmt.Errorf("%w: group description exceeds maximum length (%d > %d bytes)", ErrInvalidInput, len(trimmed), MaxGroupDescriptionBytes)
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "", fmt.Errorf("%w: group description must not contain NUL bytes", ErrInvalidInput)
	}
	return trimmed, nil
}

// ValidateGroupCharter validates an optional group/workroom charter (<= 4 KiB).
func ValidateGroupCharter(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) > MaxGroupCharterBytes {
		return "", fmt.Errorf("%w: charter exceeds maximum length (%d > %d bytes)", ErrInvalidInput, len(trimmed), MaxGroupCharterBytes)
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "", fmt.Errorf("%w: charter must not contain NUL bytes", ErrInvalidInput)
	}
	return trimmed, nil
}

func validateGroupMembers(members []StoredCoworkerGroupMember, defaultLeadID string) ([]StoredCoworkerGroupMember, error) {
	if len(members) == 0 {
		return nil, fmt.Errorf("%w: group must have at least one member", ErrInvalidInput)
	}
	if len(members) > MaxMembersPerGroup {
		return nil, fmt.Errorf("%w: group exceeds maximum member limit (%d > %d)", ErrInvalidInput, len(members), MaxMembersPerGroup)
	}
	seenIDs := make(map[string]struct{}, len(members))
	out := make([]StoredCoworkerGroupMember, 0, len(members))
	orgNodes := make([]OrgNode, 0, len(members))
	for i, m := range members {
		id := strings.TrimSpace(m.CoworkerID)
		if err := ValidateCoworkerID(id); err != nil {
			return nil, err
		}
		if _, dup := seenIDs[id]; dup {
			return nil, fmt.Errorf("%w: duplicate coworker_id %q in group", ErrInvalidInput, id)
		}
		seenIDs[id] = struct{}{}
		access := strings.TrimSpace(strings.ToLower(m.DefaultAccess))
		if access == "" {
			access = WorkspaceAccessRO
		}
		if err := ValidateWorkspaceAccess(access); err != nil {
			return nil, err
		}
		out = append(out, StoredCoworkerGroupMember{
			CoworkerID:       id,
			ScopeRoot:        strings.TrimSpace(m.ScopeRoot),
			DefaultAccess:    access,
			RoleTag:          strings.TrimSpace(m.RoleTag),
			DefaultReportsTo: strings.TrimSpace(m.DefaultReportsTo),
			DefaultMandate:   strings.TrimSpace(m.DefaultMandate),
			SortOrder:        i,
		})
		orgNodes = append(orgNodes, OrgNode{
			ID:        id,
			RoleTag:   m.RoleTag,
			ReportsTo: m.DefaultReportsTo,
			Mandate:   m.DefaultMandate,
		})
	}
	lead := strings.TrimSpace(defaultLeadID)
	if lead != "" {
		if err := ValidateCoworkerID(lead); err != nil {
			return nil, err
		}
		if _, ok := seenIDs[lead]; !ok {
			return nil, fmt.Errorf("%w: default_lead_id %q must be a member of the group", ErrInvalidInput, lead)
		}
	}
	validatedOrg, err := ValidateOrgTree(orgNodes, lead)
	if err != nil {
		return nil, err
	}
	for i := range out {
		out[i].RoleTag = validatedOrg[i].RoleTag
		out[i].DefaultReportsTo = validatedOrg[i].ReportsTo
		out[i].DefaultMandate = validatedOrg[i].Mandate
	}
	return out, nil
}

// CreateCoworkerGroup persists a new Work Group and its members in a single transaction.
func (s *Store) CreateCoworkerGroup(g StoredCoworkerGroup) (StoredCoworkerGroup, error) {
	id := strings.TrimSpace(g.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, g.ID)
	}
	name, err := ValidateGroupName(g.Name)
	if err != nil {
		return StoredCoworkerGroup{}, err
	}
	desc, err := ValidateGroupDescription(g.Description)
	if err != nil {
		return StoredCoworkerGroup{}, err
	}
	charter, err := ValidateGroupCharter(g.DefaultCharter)
	if err != nil {
		return StoredCoworkerGroup{}, err
	}
	lead := strings.TrimSpace(g.DefaultLeadID)
	members, err := validateGroupMembers(g.Members, lead)
	if err != nil {
		return StoredCoworkerGroup{}, err
	}

	now := time.Now().Unix()
	tx, err := s.db.Begin()
	if err != nil {
		return StoredCoworkerGroup{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var existingCount int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM coworker_groups`).Scan(&existingCount); err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("count coworker groups: %w", err)
	}
	if existingCount >= MaxGroupsPerMachine {
		return StoredCoworkerGroup{}, fmt.Errorf("%w: machine reached maximum groups limit (%d)", ErrConflict, MaxGroupsPerMachine)
	}

	if _, err := tx.Exec(
		`INSERT INTO coworker_groups (id, name, description, default_lead_id, default_charter, revision, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
		id, name, desc, lead, charter, now, now,
	); err != nil {
		if isUniqueConstraintError(err) {
			return StoredCoworkerGroup{}, fmt.Errorf("%w: group %q already exists", ErrConflict, id)
		}
		return StoredCoworkerGroup{}, fmt.Errorf("insert coworker group: %w", err)
	}

	for _, m := range members {
		if _, err := tx.Exec(
			`INSERT INTO coworker_group_members (group_id, coworker_id, scope_root, default_access, role_tag, default_reports_to, default_mandate, sort_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			id, m.CoworkerID, m.ScopeRoot, m.DefaultAccess, m.RoleTag, m.DefaultReportsTo, m.DefaultMandate, m.SortOrder,
		); err != nil {
			return StoredCoworkerGroup{}, fmt.Errorf("insert coworker group member: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return StoredCoworkerGroup{}, err
	}
	return s.GetCoworkerGroup(id)
}

// GetCoworkerGroup loads a single Work Group with its ordered members and linked room count.
func (s *Store) GetCoworkerGroup(groupID string) (StoredCoworkerGroup, error) {
	id := strings.TrimSpace(groupID)
	if err := ValidateCoworkerID(id); err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	var g StoredCoworkerGroup
	err := s.db.QueryRow(
		`SELECT g.id, g.name, g.description, g.default_lead_id, g.default_charter,
		        g.revision, g.created_at, g.updated_at,
		        (SELECT COUNT(*) FROM workroom_linked_groups l
		         JOIN workrooms w ON w.id = l.room_id
		         WHERE l.group_id = g.id AND w.status != ?)
		 FROM coworker_groups g WHERE g.id = ?`,
		WorkroomStatusArchived, id,
	).Scan(&g.ID, &g.Name, &g.Description, &g.DefaultLeadID, &g.DefaultCharter, &g.Revision, &g.CreatedAt, &g.UpdatedAt, &g.LinkedRoomCount)
	if errors.Is(err, sql.ErrNoRows) {
		return StoredCoworkerGroup{}, fmt.Errorf("%w: group %q", ErrNotFound, id)
	}
	if err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("get coworker group: %w", err)
	}
	members, err := s.listGroupMembers(id)
	if err != nil {
		return StoredCoworkerGroup{}, err
	}
	g.Members = members
	return g, nil
}

func (s *Store) listGroupMembers(groupID string) ([]StoredCoworkerGroupMember, error) {
	rows, err := s.db.Query(
		`SELECT coworker_id, scope_root, default_access, role_tag, default_reports_to, default_mandate, sort_order
		 FROM coworker_group_members
		 WHERE group_id = ?
		 ORDER BY sort_order ASC, coworker_id ASC`,
		groupID,
	)
	if err != nil {
		return nil, fmt.Errorf("list coworker group members: %w", err)
	}
	defer rows.Close()
	out := make([]StoredCoworkerGroupMember, 0)
	for rows.Next() {
		var m StoredCoworkerGroupMember
		if err := rows.Scan(&m.CoworkerID, &m.ScopeRoot, &m.DefaultAccess, &m.RoleTag, &m.DefaultReportsTo, &m.DefaultMandate, &m.SortOrder); err != nil {
			return nil, fmt.Errorf("scan coworker group member: %w", err)
		}
		if m.RoleTag == "" {
			m.RoleTag = RoleTagMember
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// ListCoworkerGroups returns all Work Groups sorted by name ASC, id ASC.
func (s *Store) ListCoworkerGroups() ([]StoredCoworkerGroup, error) {
	rows, err := s.db.Query(
		`SELECT g.id, g.name, g.description, g.default_lead_id, g.default_charter,
		        g.revision, g.created_at, g.updated_at,
		        (SELECT COUNT(*) FROM workroom_linked_groups l
		         JOIN workrooms w ON w.id = l.room_id
		         WHERE l.group_id = g.id AND w.status != ?)
		 FROM coworker_groups g
		 ORDER BY LOWER(g.name) ASC, g.id ASC`,
		WorkroomStatusArchived,
	)
	if err != nil {
		return nil, fmt.Errorf("list coworker groups: %w", err)
	}
	defer rows.Close()

	groups := make([]StoredCoworkerGroup, 0)
	idxByID := make(map[string]int)
	for rows.Next() {
		var g StoredCoworkerGroup
		if err := rows.Scan(&g.ID, &g.Name, &g.Description, &g.DefaultLeadID, &g.DefaultCharter, &g.Revision, &g.CreatedAt, &g.UpdatedAt, &g.LinkedRoomCount); err != nil {
			return nil, fmt.Errorf("scan coworker group: %w", err)
		}
		g.Members = make([]StoredCoworkerGroupMember, 0)
		idxByID[g.ID] = len(groups)
		groups = append(groups, g)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()

	if len(groups) == 0 {
		return groups, nil
	}

	mRows, err := s.db.Query(
		`SELECT group_id, coworker_id, scope_root, default_access, role_tag, default_reports_to, default_mandate, sort_order
		 FROM coworker_group_members
		 ORDER BY group_id ASC, sort_order ASC, coworker_id ASC`,
	)
	if err != nil {
		return nil, fmt.Errorf("batch list coworker group members: %w", err)
	}
	defer mRows.Close()
	for mRows.Next() {
		var (
			gid string
			m   StoredCoworkerGroupMember
		)
		if err := mRows.Scan(&gid, &m.CoworkerID, &m.ScopeRoot, &m.DefaultAccess, &m.RoleTag, &m.DefaultReportsTo, &m.DefaultMandate, &m.SortOrder); err != nil {
			return nil, fmt.Errorf("scan coworker group member: %w", err)
		}
		if m.RoleTag == "" {
			m.RoleTag = RoleTagMember
		}
		if idx, ok := idxByID[gid]; ok {
			groups[idx].Members = append(groups[idx].Members, m)
		}
	}
	if err := mRows.Err(); err != nil {
		return nil, err
	}
	return groups, nil
}

// UpdateCoworkerGroup atomically updates mutable fields on a Work Group and bumps revision.
func (s *Store) UpdateCoworkerGroup(groupID string, patch GroupPatch) (StoredCoworkerGroup, error) {
	id := strings.TrimSpace(groupID)
	if err := ValidateCoworkerID(id); err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return StoredCoworkerGroup{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var cur StoredCoworkerGroup
	err = tx.QueryRow(
		`SELECT id, name, description, default_lead_id, default_charter, revision, created_at, updated_at
		 FROM coworker_groups WHERE id = ?`,
		id,
	).Scan(&cur.ID, &cur.Name, &cur.Description, &cur.DefaultLeadID, &cur.DefaultCharter, &cur.Revision, &cur.CreatedAt, &cur.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return StoredCoworkerGroup{}, fmt.Errorf("%w: group %q", ErrNotFound, id)
	}
	if err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("load coworker group: %w", err)
	}

	curMembers := make([]StoredCoworkerGroupMember, 0)
	mRows, err := tx.Query(
		`SELECT coworker_id, scope_root, default_access, role_tag, default_reports_to, default_mandate, sort_order
		 FROM coworker_group_members WHERE group_id = ?
		 ORDER BY sort_order ASC, coworker_id ASC`,
		id,
	)
	if err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("load group members: %w", err)
	}
	for mRows.Next() {
		var m StoredCoworkerGroupMember
		if err := mRows.Scan(&m.CoworkerID, &m.ScopeRoot, &m.DefaultAccess, &m.RoleTag, &m.DefaultReportsTo, &m.DefaultMandate, &m.SortOrder); err != nil {
			_ = mRows.Close()
			return StoredCoworkerGroup{}, err
		}
		curMembers = append(curMembers, m)
	}
	_ = mRows.Close()

	nextName := cur.Name
	if patch.Name != nil {
		nextName, err = ValidateGroupName(*patch.Name)
		if err != nil {
			return StoredCoworkerGroup{}, err
		}
	}
	nextDesc := cur.Description
	if patch.Description != nil {
		nextDesc, err = ValidateGroupDescription(*patch.Description)
		if err != nil {
			return StoredCoworkerGroup{}, err
		}
	}
	nextCharter := cur.DefaultCharter
	if patch.DefaultCharter != nil {
		nextCharter, err = ValidateGroupCharter(*patch.DefaultCharter)
		if err != nil {
			return StoredCoworkerGroup{}, err
		}
	}
	nextMembers := curMembers
	if patch.Members != nil {
		nextMembers = *patch.Members
	}
	nextLead := cur.DefaultLeadID
	if patch.DefaultLeadID != nil {
		nextLead = strings.TrimSpace(*patch.DefaultLeadID)
	} else if patch.Members != nil && nextLead != "" {
		// If members were replaced and the previous lead was removed without explicit
		// DefaultLeadID override, clear default_lead_id cleanly so updating members
		// does not fail unexpectedly.
		stillPresent := false
		for _, m := range nextMembers {
			if strings.TrimSpace(m.CoworkerID) == nextLead {
				stillPresent = true
				break
			}
		}
		if !stillPresent {
			nextLead = ""
		}
	}

	if patch.Members == nil && patch.DefaultLeadID != nil && nextLead != cur.DefaultLeadID {
		nodes := make([]OrgNode, len(nextMembers))
		for i, m := range nextMembers {
			nodes[i] = OrgNode{
				ID:        m.CoworkerID,
				RoleTag:   m.RoleTag,
				ReportsTo: m.DefaultReportsTo,
				Mandate:   m.DefaultMandate,
			}
		}
		rebalanced, _ := RebalanceOnLeadChange(nodes, cur.DefaultLeadID, nextLead)
		updatedNext := make([]StoredCoworkerGroupMember, len(nextMembers))
		copy(updatedNext, nextMembers)
		for i := range updatedNext {
			updatedNext[i].RoleTag = rebalanced[i].RoleTag
			updatedNext[i].DefaultReportsTo = rebalanced[i].ReportsTo
		}
		nextMembers = updatedNext
	}

	validatedMembers, err := validateGroupMembers(nextMembers, nextLead)
	if err != nil {
		return StoredCoworkerGroup{}, err
	}

	now := time.Now().Unix()
	if _, err := tx.Exec(
		`UPDATE coworker_groups
		 SET name = ?, description = ?, default_lead_id = ?, default_charter = ?,
		     revision = revision + 1, updated_at = ?
		 WHERE id = ?`,
		nextName, nextDesc, nextLead, nextCharter, now, id,
	); err != nil {
		return StoredCoworkerGroup{}, fmt.Errorf("update coworker group: %w", err)
	}

	if patch.Members != nil || (patch.DefaultLeadID != nil && nextLead != cur.DefaultLeadID) {
		if _, err := tx.Exec(`DELETE FROM coworker_group_members WHERE group_id = ?`, id); err != nil {
			return StoredCoworkerGroup{}, fmt.Errorf("clear group members: %w", err)
		}
		for _, m := range validatedMembers {
			if _, err := tx.Exec(
				`INSERT INTO coworker_group_members (group_id, coworker_id, scope_root, default_access, role_tag, default_reports_to, default_mandate, sort_order)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				id, m.CoworkerID, m.ScopeRoot, m.DefaultAccess, m.RoleTag, m.DefaultReportsTo, m.DefaultMandate, m.SortOrder,
			); err != nil {
				return StoredCoworkerGroup{}, fmt.Errorf("reinsert group member: %w", err)
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return StoredCoworkerGroup{}, err
	}
	return s.GetCoworkerGroup(id)
}

// DeleteCoworkerGroup removes a Work Group (cascade-deleting member refs & room links)
// without removing any existing members from any Workroom, returning previously linked room IDs.
func (s *Store) DeleteCoworkerGroup(groupID string) ([]string, error) {
	id := strings.TrimSpace(groupID)
	if err := ValidateCoworkerID(id); err != nil {
		return nil, fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var linkedRoomIDs []string
	rows, err := tx.Query(`SELECT room_id FROM workroom_linked_groups WHERE group_id = ?`, id)
	if err != nil {
		return nil, fmt.Errorf("query linked rooms before delete: %w", err)
	}
	for rows.Next() {
		var rid string
		if err := rows.Scan(&rid); err != nil {
			_ = rows.Close()
			return nil, err
		}
		linkedRoomIDs = append(linkedRoomIDs, rid)
	}
	_ = rows.Close()

	res, err := tx.Exec(`DELETE FROM coworker_groups WHERE id = ?`, id)
	if err != nil {
		return nil, fmt.Errorf("delete coworker group: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, fmt.Errorf("%w: group %q", ErrNotFound, id)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return linkedRoomIDs, nil
}

// --- Workroom <-> Group Links ---

func marshalSortedUniqueIDs(ids []string) string {
	if len(ids) == 0 {
		return "[]"
	}
	seen := make(map[string]struct{}, len(ids))
	clean := make([]string, 0, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		clean = append(clean, id)
	}
	sort.Strings(clean)
	b, err := json.Marshal(clean)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func unmarshalStringIDs(raw string) []string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "[]" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(trimmed), &out); err != nil {
		return nil
	}
	return out
}

// UpsertWorkroomGroupLink creates or updates a Workroom's link to a Work Group.
func (s *Store) UpsertWorkroomGroupLink(roomID, groupID, syncMode string, lastSyncedRev int64, syncedMemberIDs []string) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if err := ValidateCoworkerID(groupID); err != nil {
		return fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	mode, err := ValidateGroupSyncMode(syncMode)
	if err != nil {
		return err
	}
	if lastSyncedRev < 1 {
		lastSyncedRev = 1
	}
	now := time.Now().Unix()
	syncedJSON := marshalSortedUniqueIDs(syncedMemberIDs)
	_, err = s.db.Exec(
		`INSERT INTO workroom_linked_groups (room_id, group_id, sync_mode, last_synced_rev, synced_member_ids_json, linked_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(room_id, group_id) DO UPDATE SET
			sync_mode = excluded.sync_mode,
			last_synced_rev = excluded.last_synced_rev,
			synced_member_ids_json = excluded.synced_member_ids_json,
			updated_at = excluded.updated_at`,
		roomID, groupID, mode, lastSyncedRev, syncedJSON, now, now,
	)
	if err != nil {
		if isForeignKeyError(err) {
			return fmt.Errorf("%w: workroom %q or group %q", ErrNotFound, roomID, groupID)
		}
		return fmt.Errorf("upsert workroom group link: %w", err)
	}
	return nil
}

// UpdateWorkroomGroupLinkSyncMode updates only the sync_mode of an existing link.
func (s *Store) UpdateWorkroomGroupLinkSyncMode(roomID, groupID, syncMode string) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if err := ValidateCoworkerID(groupID); err != nil {
		return fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	mode, err := ValidateGroupSyncMode(syncMode)
	if err != nil {
		return err
	}
	res, err := s.db.Exec(
		`UPDATE workroom_linked_groups SET sync_mode = ?, updated_at = ? WHERE room_id = ? AND group_id = ?`,
		mode, time.Now().Unix(), roomID, groupID,
	)
	if err != nil {
		return fmt.Errorf("update workroom group link sync_mode: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: group %q is not linked to workroom %q", ErrNotFound, groupID, roomID)
	}
	return nil
}

// DeleteWorkroomGroupLink removes the binding between a Workroom and a Work Group.
func (s *Store) DeleteWorkroomGroupLink(roomID, groupID string) error {
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if err := ValidateCoworkerID(groupID); err != nil {
		return fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	res, err := s.db.Exec(`DELETE FROM workroom_linked_groups WHERE room_id = ? AND group_id = ?`, roomID, groupID)
	if err != nil {
		return fmt.Errorf("delete workroom group link: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: group %q is not linked to workroom %q", ErrNotFound, groupID, roomID)
	}
	return nil
}

// GetWorkroomGroupLink loads a single Workroom-Group link record.
func (s *Store) GetWorkroomGroupLink(roomID, groupID string) (StoredWorkroomLinkedGroup, bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return StoredWorkroomLinkedGroup{}, false, err
	}
	if err := ValidateCoworkerID(groupID); err != nil {
		return StoredWorkroomLinkedGroup{}, false, fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	var (
		lg         StoredWorkroomLinkedGroup
		syncedJSON string
	)
	err := s.db.QueryRow(
		`SELECT room_id, group_id, sync_mode, last_synced_rev, synced_member_ids_json, linked_at, updated_at
		 FROM workroom_linked_groups WHERE room_id = ? AND group_id = ?`,
		roomID, groupID,
	).Scan(&lg.RoomID, &lg.GroupID, &lg.SyncMode, &lg.LastSyncedRev, &syncedJSON, &lg.LinkedAt, &lg.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return StoredWorkroomLinkedGroup{}, false, nil
	}
	if err != nil {
		return StoredWorkroomLinkedGroup{}, false, fmt.Errorf("get workroom group link: %w", err)
	}
	lg.SyncedMemberIDs = unmarshalStringIDs(syncedJSON)
	return lg, true, nil
}

// ListLinkedGroupsForRoom returns all Work Groups linked to roomID.
func (s *Store) ListLinkedGroupsForRoom(roomID string) ([]StoredWorkroomLinkedGroup, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(
		`SELECT room_id, group_id, sync_mode, last_synced_rev, synced_member_ids_json, linked_at, updated_at
		 FROM workroom_linked_groups
		 WHERE room_id = ?
		 ORDER BY linked_at ASC, group_id ASC`,
		roomID,
	)
	if err != nil {
		return nil, fmt.Errorf("list linked groups for room: %w", err)
	}
	defer rows.Close()
	out := make([]StoredWorkroomLinkedGroup, 0)
	for rows.Next() {
		var (
			lg         StoredWorkroomLinkedGroup
			syncedJSON string
		)
		if err := rows.Scan(&lg.RoomID, &lg.GroupID, &lg.SyncMode, &lg.LastSyncedRev, &syncedJSON, &lg.LinkedAt, &lg.UpdatedAt); err != nil {
			return nil, err
		}
		lg.SyncedMemberIDs = unmarshalStringIDs(syncedJSON)
		out = append(out, lg)
	}
	return out, rows.Err()
}

// ListLinkedRoomsForGroup returns all Workroom links referencing groupID.
func (s *Store) ListLinkedRoomsForGroup(groupID string) ([]StoredWorkroomLinkedGroup, error) {
	if err := ValidateCoworkerID(groupID); err != nil {
		return nil, fmt.Errorf("%w: invalid group id %q", ErrInvalidInput, groupID)
	}
	rows, err := s.db.Query(
		`SELECT room_id, group_id, sync_mode, last_synced_rev, synced_member_ids_json, linked_at, updated_at
		 FROM workroom_linked_groups
		 WHERE group_id = ?
		 ORDER BY linked_at ASC, room_id ASC`,
		groupID,
	)
	if err != nil {
		return nil, fmt.Errorf("list linked rooms for group: %w", err)
	}
	defer rows.Close()
	out := make([]StoredWorkroomLinkedGroup, 0)
	for rows.Next() {
		var (
			lg         StoredWorkroomLinkedGroup
			syncedJSON string
		)
		if err := rows.Scan(&lg.RoomID, &lg.GroupID, &lg.SyncMode, &lg.LastSyncedRev, &syncedJSON, &lg.LinkedAt, &lg.UpdatedAt); err != nil {
			return nil, err
		}
		lg.SyncedMemberIDs = unmarshalStringIDs(syncedJSON)
		out = append(out, lg)
	}
	return out, rows.Err()
}

// hydrateLinkedGroupsBatch populates WorkroomSummary.LinkedGroups for a batch of rooms,
// accurately computing pending additions, removals, and running-member removals strictly
// using synced_member_ids_json so individually invited members are never miscounted.
func (s *Store) hydrateLinkedGroupsBatch(rooms []protocol.WorkroomSummary, idxByID map[string]int, inClause string, idArgs []any) error {
	type linkRow struct {
		roomID          string
		groupID         string
		groupName       string
		syncMode        string
		lastSyncedRev   int64
		currentRev      int64
		syncedMemberIDs []string
		linkedAt        int64
		updatedAt       int64
	}
	rows, err := s.db.Query(
		`SELECT l.room_id, l.group_id, g.name, l.sync_mode, l.last_synced_rev, g.revision,
		        l.synced_member_ids_json, l.linked_at, l.updated_at
		 FROM workroom_linked_groups l
		 JOIN coworker_groups g ON g.id = l.group_id
		 WHERE l.room_id IN (`+inClause+`)
		 ORDER BY l.room_id ASC, l.linked_at ASC, l.group_id ASC`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch list workroom linked groups: %w", err)
	}
	var links []linkRow
	groupIDSet := make(map[string]struct{})
	for rows.Next() {
		var (
			lr         linkRow
			syncedJSON string
		)
		if scanErr := rows.Scan(
			&lr.roomID, &lr.groupID, &lr.groupName, &lr.syncMode,
			&lr.lastSyncedRev, &lr.currentRev, &syncedJSON, &lr.linkedAt, &lr.updatedAt,
		); scanErr != nil {
			_ = rows.Close()
			return fmt.Errorf("scan workroom linked group: %w", scanErr)
		}
		lr.syncedMemberIDs = unmarshalStringIDs(syncedJSON)
		links = append(links, lr)
		groupIDSet[lr.groupID] = struct{}{}
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(links) == 0 {
		return nil
	}

	// Fetch current member sets for all referenced groups in one query.
	gPlaceholders := make([]string, 0, len(groupIDSet))
	gArgs := make([]any, 0, len(groupIDSet))
	for gid := range groupIDSet {
		gPlaceholders = append(gPlaceholders, "?")
		gArgs = append(gArgs, gid)
	}
	gmRows, err := s.db.Query(
		`SELECT group_id, coworker_id FROM coworker_group_members WHERE group_id IN (`+strings.Join(gPlaceholders, ",")+`)`,
		gArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch list linked group members: %w", err)
	}
	groupMembers := make(map[string]map[string]struct{}, len(groupIDSet))
	for gmRows.Next() {
		var gid, cid string
		if scanErr := gmRows.Scan(&gid, &cid); scanErr != nil {
			_ = gmRows.Close()
			return scanErr
		}
		if groupMembers[gid] == nil {
			groupMembers[gid] = make(map[string]struct{})
		}
		groupMembers[gid][cid] = struct{}{}
	}
	if err := gmRows.Close(); err != nil {
		return err
	}
	if err := gmRows.Err(); err != nil {
		return err
	}

	linksByRoom := make(map[string][]linkRow)
	for _, lr := range links {
		linksByRoom[lr.roomID] = append(linksByRoom[lr.roomID], lr)
	}

	for roomID, rLinks := range linksByRoom {
		rIdx, ok := idxByID[roomID]
		if !ok {
			continue
		}
		room := &rooms[rIdx]
		memberByID := make(map[string]protocol.WorkroomMember, len(room.Members))
		for _, m := range room.Members {
			memberByID[m.CoworkerID] = m
		}

		summaries := make([]protocol.WorkroomLinkedGroupSummary, 0, len(rLinks))
		for _, lr := range rLinks {
			curSet := groupMembers[lr.groupID]
			otherUnion := make(map[string]struct{})
			for _, other := range rLinks {
				if other.groupID == lr.groupID {
					continue
				}
				for cid := range groupMembers[other.groupID] {
					otherUnion[cid] = struct{}{}
				}
			}

			pendingRemIdle := 0
			pendingRemRunning := 0
			for _, syncedID := range lr.syncedMemberIDs {
				mem, inRoom := memberByID[syncedID]
				if !inRoom {
					continue
				}
				if _, inCur := curSet[syncedID]; inCur {
					continue
				}
				if _, inOther := otherUnion[syncedID]; inOther {
					continue
				}
				if isMemberStatusActive(mem.Status) {
					pendingRemRunning++
				} else {
					pendingRemIdle++
				}
			}

			revBehind := lr.lastSyncedRev < lr.currentRev
			pendingAdd := 0
			if revBehind {
				for cid := range curSet {
					if _, inRoom := memberByID[cid]; !inRoom {
						pendingAdd++
					}
				}
			}
			// Only surface idle pending removals when out of sync by revision (or if running removals remain).
			if !revBehind {
				pendingRemIdle = 0
			}
			outOfSync := revBehind || pendingRemRunning > 0

			summaries = append(summaries, protocol.WorkroomLinkedGroupSummary{
				GroupID:                lr.groupID,
				GroupName:              lr.groupName,
				SyncMode:               lr.syncMode,
				LastSyncedRev:          lr.lastSyncedRev,
				CurrentRev:             lr.currentRev,
				OutOfSync:              outOfSync,
				PendingAdditions:       pendingAdd,
				PendingRemovals:        pendingRemIdle,
				PendingRemovalsRunning: pendingRemRunning,
				LinkedAt:               lr.linkedAt,
				UpdatedAt:              lr.updatedAt,
			})
		}
		room.LinkedGroups = summaries
	}
	return nil
}

// --- Workroom Roster Revision & Events ---

// RecordRosterEvent atomically increments workrooms.roster_rev, appends a structured
// workroom_roster_events row, prunes older events beyond MaxRosterEventsPerWorkroom (32),
// and returns the newly assigned roster_rev.
func (s *Store) RecordRosterEvent(roomID, kind string, payload RosterEventPayload) (int64, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return 0, err
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return 0, fmt.Errorf("marshal roster event payload: %w", err)
	}
	now := time.Now().Unix()

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`UPDATE workrooms SET roster_rev = roster_rev + 1, updated_at = ? WHERE id = ?`,
		now, roomID,
	)
	if err != nil {
		return 0, fmt.Errorf("increment roster_rev: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return 0, fmt.Errorf("%w: workroom %q", ErrNotFound, roomID)
	}

	var newRev int64
	if err := tx.QueryRow(`SELECT roster_rev FROM workrooms WHERE id = ?`, roomID).Scan(&newRev); err != nil {
		return 0, fmt.Errorf("read new roster_rev: %w", err)
	}

	if _, err := tx.Exec(
		`INSERT INTO workroom_roster_events (room_id, rev, kind, payload_json, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		roomID, newRev, kind, string(payloadBytes), now,
	); err != nil {
		return 0, fmt.Errorf("insert roster event: %w", err)
	}

	// Retain only the latest MaxRosterEventsPerWorkroom (32) events per room.
	if _, err := tx.Exec(
		`DELETE FROM workroom_roster_events
		 WHERE room_id = ?
		   AND rev NOT IN (
		       SELECT rev FROM workroom_roster_events
		       WHERE room_id = ?
		       ORDER BY rev DESC
		       LIMIT ?
		   )`,
		roomID, roomID, MaxRosterEventsPerWorkroom,
	); err != nil {
		return 0, fmt.Errorf("prune roster events: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return newRev, nil
}

// ListRosterEventsAfter returns roster events with afterRev < rev <= upToRev in ascending
// rev order, plus gapDetected=true if intervening events were pruned beyond the 32-event cap.
func (s *Store) ListRosterEventsAfter(roomID string, afterRev, upToRev int64) ([]RosterEventRecord, bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, false, err
	}
	if upToRev <= afterRev {
		return nil, false, nil
	}
	rows, err := s.db.Query(
		`SELECT room_id, rev, kind, payload_json, created_at
		 FROM workroom_roster_events
		 WHERE room_id = ? AND rev > ? AND rev <= ?
		 ORDER BY rev ASC`,
		roomID, afterRev, upToRev,
	)
	if err != nil {
		return nil, false, fmt.Errorf("list roster events: %w", err)
	}
	defer rows.Close()

	events := make([]RosterEventRecord, 0)
	for rows.Next() {
		var (
			ev          RosterEventRecord
			payloadJSON string
		)
		if err := rows.Scan(&ev.RoomID, &ev.Rev, &ev.Kind, &payloadJSON, &ev.CreatedAt); err != nil {
			return nil, false, err
		}
		if payloadJSON != "" && payloadJSON != "{}" {
			_ = json.Unmarshal([]byte(payloadJSON), &ev.Payload)
		}
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	// If the earliest returned event skips past afterRev+1 (or no events remain despite rev bump),
	// events were pruned and caller should emit the compact fallback roster summary.
	gap := len(events) == 0 || (afterRev > 0 && events[0].Rev > afterRev+1)
	return events, gap, nil
}

// AdvanceMemberSeenRosterRev monotonically advances workroom_members.seen_roster_rev to rev.
func (s *Store) AdvanceMemberSeenRosterRev(roomID, coworkerID string, rev int64) error {
	if rev <= 0 {
		return nil
	}
	if err := ValidateRoomID(roomID); err != nil {
		return err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return err
	}
	_, err := s.db.Exec(
		`UPDATE workroom_members
		 SET seen_roster_rev = CASE WHEN seen_roster_rev < ? THEN ? ELSE seen_roster_rev END
		 WHERE room_id = ? AND coworker_id = ?`,
		rev, rev, roomID, coworkerID,
	)
	if err != nil {
		return fmt.Errorf("advance seen_roster_rev: %w", err)
	}
	return nil
}
