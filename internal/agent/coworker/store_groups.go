package coworker

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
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
