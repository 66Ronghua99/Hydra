package coworker

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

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
