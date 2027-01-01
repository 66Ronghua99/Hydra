package coworker

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// hydrateWorkroomSummariesWithMaxID batch-hydrates members, session histories,
// active ContextHealth telemetry, and unread counts across all rooms in O(1) queries
// per batch (message_count, earlier_message_count, and last_msg_id are already loaded
// directly from the trigger-maintained workrooms columns without scanning workroom_messages).
func (s *Store) hydrateWorkroomSummariesWithMaxID(rooms []protocol.WorkroomSummary, maxMsgIDs []int64) error {
	if len(rooms) == 0 {
		return nil
	}
	th := s.getContextHealthThresholds()
	for start := 0; start < len(rooms); start += hydrateBatchSize {
		end := start + hydrateBatchSize
		if end > len(rooms) {
			end = len(rooms)
		}
		if err := s.hydrateWorkroomBatch(rooms[start:end], maxMsgIDs[start:end], th); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) hydrateWorkroomBatch(rooms []protocol.WorkroomSummary, maxMsgIDByRoom []int64, th ContextHealthThresholds) error {
	n := len(rooms)
	if n == 0 {
		return nil
	}
	idxByID := make(map[string]int, n)
	placeholders := make([]string, n)
	idArgs := make([]any, n)
	for i := range rooms {
		idxByID[rooms[i].ID] = i
		placeholders[i] = "?"
		idArgs[i] = rooms[i].ID
		rooms[i].Members = make([]protocol.WorkroomMember, 0)
	}
	inClause := strings.Join(placeholders, ",")

	// 1. Batch all members for these rooms in exact (joined_at ASC, coworker_id ASC) order.
	type memRef struct {
		roomIdx int
		memIdx  int
	}
	memIndex := make(map[memberKey]memRef, n*4)
	memRows, err := s.db.Query(
		`SELECT room_id, coworker_id, scope_root, ephemeral, created_by, display_name, title, avatar, color,
		        role_tag, reports_to, room_mandate,
		        workspace_access_json, session_agent_type, session_id, status,
		        last_error, consecutive_failures, last_read_msg_id, seen_roster_rev, pending_refresh_summary,
		        joined_at, last_active_at
		 FROM workroom_members
		 WHERE room_id IN (`+inClause+`)
		 ORDER BY room_id ASC, joined_at ASC, coworker_id ASC`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch list workroom members: %w", err)
	}
	for memRows.Next() {
		m, scanErr := scanWorkroomMember(memRows)
		if scanErr != nil {
			_ = memRows.Close()
			return fmt.Errorf("scan workroom member: %w", scanErr)
		}
		rIdx, ok := idxByID[m.RoomID]
		if !ok {
			continue
		}
		m.Sessions = make([]protocol.WorkroomMemberSession, 0)
		mIdx := len(rooms[rIdx].Members)
		rooms[rIdx].Members = append(rooms[rIdx].Members, m)
		memIndex[memberKey{roomID: m.RoomID, coworkerID: m.CoworkerID}] = memRef{roomIdx: rIdx, memIdx: mIdx}
	}
	if err := memRows.Close(); err != nil {
		return err
	}
	if err := memRows.Err(); err != nil {
		return fmt.Errorf("iterate workroom members: %w", err)
	}

	// 3. Batch all member sessions AND active session ContextHealth telemetry in ONE query.
	// Rows are ordered by started_at ASC, rowid ASC (matching ListMemberSessions), so the
	// last open (ended_at == 0) row matching member.SessionID equals ORDER BY started_at DESC, rowid DESC LIMIT 1.
	activeTel := make(map[memberKey]MemberSessionTelemetry, len(memIndex))
	sessRows, err := s.db.Query(
		`SELECT id, room_id, coworker_id, session_agent_type, session_id, handoff_summary, started_at, ended_at,
		        turn_count, prompt_bytes, assistant_bytes, compaction_count,
		        last_input_tokens, context_window_tokens, last_compacted_at, heavy_reminded_at
		 FROM workroom_member_sessions
		 WHERE room_id IN (`+inClause+`)
		 ORDER BY room_id ASC, coworker_id ASC, started_at ASC, rowid ASC`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch list member sessions: %w", err)
	}
	for sessRows.Next() {
		var (
			roomID     string
			coworkerID string
			sess       protocol.WorkroomMemberSession
			tel        MemberSessionTelemetry
		)
		if scanErr := sessRows.Scan(
			&sess.ID, &roomID, &coworkerID, &sess.SessionAgentType, &sess.SessionID,
			&sess.HandoffSummary, &sess.StartedAt, &sess.EndedAt,
			&tel.TurnCount, &tel.PromptBytes, &tel.AssistantBytes, &tel.CompactionCount,
			&tel.LastInputTokens, &tel.ContextWindowTokens, &tel.LastCompactedAt, &tel.HeavyRemindedAt,
		); scanErr != nil {
			_ = sessRows.Close()
			return fmt.Errorf("scan member session: %w", scanErr)
		}
		mk := memberKey{roomID: roomID, coworkerID: coworkerID}
		ref, ok := memIndex[mk]
		if !ok {
			continue
		}
		member := &rooms[ref.roomIdx].Members[ref.memIdx]
		member.Sessions = append(member.Sessions, sess)
		if sess.EndedAt == 0 && member.SessionID != "" && sess.SessionID == member.SessionID {
			tel.SessionID = sess.SessionID
			activeTel[mk] = tel
		}
	}
	if err := sessRows.Close(); err != nil {
		return err
	}
	if err := sessRows.Err(); err != nil {
		return fmt.Errorf("iterate member sessions: %w", err)
	}
	for mk, tel := range activeTel {
		ref := memIndex[mk]
		rooms[ref.roomIdx].Members[ref.memIdx].ContextHealth = ComputeContextHealth(tel, th)
	}

	// 3b. Batch active (enabled=1) schedule counts for these rooms.
	schRows, err := s.db.Query(
		`SELECT room_id, COUNT(*)
		 FROM workroom_schedules
		 WHERE enabled = 1 AND room_id IN (`+inClause+`)
		 GROUP BY room_id`,
		idArgs...,
	)
	if err != nil {
		return fmt.Errorf("batch count active workroom schedules: %w", err)
	}
	for schRows.Next() {
		var (
			roomID string
			cnt    int
		)
		if scanErr := schRows.Scan(&roomID, &cnt); scanErr != nil {
			_ = schRows.Close()
			return fmt.Errorf("scan active workroom schedule count: %w", scanErr)
		}
		if rIdx, ok := idxByID[roomID]; ok {
			rooms[rIdx].ActiveScheduleCount = cnt
		}
	}
	if err := schRows.Close(); err != nil {
		return err
	}
	if err := schRows.Err(); err != nil {
		return fmt.Errorf("iterate active workroom schedule counts: %w", err)
	}

	// 3c. Batch-hydrate linked work groups and out-of-sync pending counts.
	if err := s.hydrateLinkedGroupsBatch(rooms, idxByID, inClause, idArgs); err != nil {
		return err
	}

	// 4. Populate member unread counts ONLY for rooms with messages newer than min(last_read_msg_id),
	// using zero-allocation recipient array parsing (eliminating per-row json.Unmarshal).
	var recipsBuf []string
	for i := range rooms {
		rm := &rooms[i]
		if len(rm.Members) == 0 || rm.MessageCount == 0 {
			continue
		}
		minRead := rm.Members[0].LastReadMsgID
		for _, m := range rm.Members[1:] {
			if m.LastReadMsgID < minRead {
				minRead = m.LastReadMsgID
			}
		}
		if minRead >= maxMsgIDByRoom[i] {
			continue
		}
		recipsBuf = s.populateMemberUnreadCountsFast(rm, minRead, recipsBuf)
	}
	return nil
}

// parseJSONStringArrayInto parses a JSON string array (e.g. `["@all"]`, `["dev","qa"]`)
// into dst[:0] without per-row heap allocations for plain strings, falling back to
// encoding/json only when escape sequences or unusual syntax are present.
func parseJSONStringArrayInto(raw []byte, dst []string) []string {
	dst = dst[:0]
	s := trimSpaceBytes(raw)
	if len(s) < 2 || s[0] != '[' || s[len(s)-1] != ']' {
		return dst
	}
	inner := trimSpaceBytes(s[1 : len(s)-1])
	if len(inner) == 0 {
		return dst
	}
	for _, b := range inner {
		if b == '\\' {
			if err := json.Unmarshal(s, &dst); err != nil {
				dst = dst[:0]
			}
			return dst
		}
	}
	i := 0
	for i < len(inner) {
		for i < len(inner) && (inner[i] == ' ' || inner[i] == '\t' || inner[i] == '\n' || inner[i] == '\r' || inner[i] == ',') {
			i++
		}
		if i >= len(inner) {
			break
		}
		if inner[i] != '"' {
			dst = dst[:0]
			if err := json.Unmarshal(s, &dst); err != nil {
				dst = dst[:0]
			}
			return dst
		}
		i++
		start := i
		for i < len(inner) && inner[i] != '"' {
			i++
		}
		if i >= len(inner) {
			dst = dst[:0]
			if err := json.Unmarshal(s, &dst); err != nil {
				dst = dst[:0]
			}
			return dst
		}
		dst = append(dst, string(inner[start:i]))
		i++
	}
	return dst
}

func trimSpaceBytes(b []byte) []byte {
	start := 0
	for start < len(b) && (b[start] == ' ' || b[start] == '\t' || b[start] == '\n' || b[start] == '\r') {
		start++
	}
	end := len(b)
	for end > start && (b[end-1] == ' ' || b[end-1] == '\t' || b[end-1] == '\n' || b[end-1] == '\r') {
		end--
	}
	return b[start:end]
}

// recipientsBytesMatchCoworker evaluates isMessageAddressedTo directly on raw SQLite
// byte slices with zero heap allocations for plain JSON recipient arrays.
func recipientsBytesMatchCoworker(leadCoworkerID, coworkerID string, senderType, senderID, recipsJSON, kind []byte, recipsBuf []string) (bool, []string) {
	if string(kind) == MessageKindContextRefresh {
		return false, recipsBuf
	}
	if string(senderType) == SenderTypeCoworker && string(senderID) == coworkerID {
		return false, recipsBuf
	}
	// Fast empty-array check (`[]` or empty).
	trimmed := trimSpaceBytes(recipsJSON)
	if len(trimmed) == 0 || (len(trimmed) == 2 && trimmed[0] == '[' && trimmed[1] == ']') {
		if string(senderType) == SenderTypeOwner {
			if leadCoworkerID != "" {
				return coworkerID == leadCoworkerID, recipsBuf
			}
			return true, recipsBuf
		}
		return false, recipsBuf
	}
	recipsBuf = parseJSONStringArrayInto(trimmed, recipsBuf)
	if len(recipsBuf) == 0 {
		if string(senderType) == SenderTypeOwner {
			if leadCoworkerID != "" {
				return coworkerID == leadCoworkerID, recipsBuf
			}
			return true, recipsBuf
		}
		return false, recipsBuf
	}
	for _, r := range recipsBuf {
		if r == "@all" || r == "all" {
			return true, recipsBuf
		}
		if strings.TrimPrefix(r, "@") == coworkerID {
			return true, recipsBuf
		}
	}
	return false, recipsBuf
}

// CountUnreadForMember returns the count of unread messages addressed to coworkerID
// with id > lastReadMsgID in roomID.
func (s *Store) CountUnreadForMember(roomID, leadCoworkerID, coworkerID string, lastReadMsgID int64) int {
	rows, err := s.db.Query(
		`SELECT sender_type, sender_id, recipients_json, kind
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id ASC`,
		roomID, lastReadMsgID,
	)
	if err != nil {
		return 0
	}
	defer rows.Close()
	count := 0
	recipsBuf := make([]string, 0, 8)
	for rows.Next() {
		var senderType, senderID, recipsJSON, kind sql.RawBytes
		if err := rows.Scan(&senderType, &senderID, &recipsJSON, &kind); err != nil {
			continue
		}
		var matched bool
		matched, recipsBuf = recipientsBytesMatchCoworker(leadCoworkerID, coworkerID, senderType, senderID, recipsJSON, kind, recipsBuf)
		if matched {
			count++
		}
	}
	return count
}

func (s *Store) populateMemberUnreadCountsFast(summary *protocol.WorkroomSummary, minRead int64, recipsBuf []string) []string {
	rows, err := s.db.Query(
		`SELECT id, sender_type, sender_id, recipients_json, kind
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id ASC`,
		summary.ID, minRead,
	)
	if err != nil {
		return recipsBuf
	}
	defer rows.Close()

	leadID := summary.LeadCoworkerID
	for rows.Next() {
		var (
			id         int64
			senderType sql.RawBytes
			senderID   sql.RawBytes
			recipsJSON sql.RawBytes
			kind       sql.RawBytes
		)
		if err := rows.Scan(&id, &senderType, &senderID, &recipsJSON, &kind); err != nil {
			continue
		}
		if string(kind) == MessageKindContextRefresh {
			continue
		}
		trimmed := trimSpaceBytes(recipsJSON)
		isEmptyRecips := len(trimmed) == 0 || (len(trimmed) == 2 && trimmed[0] == '[' && trimmed[1] == ']')
		var isBroadcastAll bool
		if !isEmptyRecips {
			recipsBuf = parseJSONStringArrayInto(trimmed, recipsBuf)
			if len(recipsBuf) == 0 {
				isEmptyRecips = true
			} else {
				for _, r := range recipsBuf {
					if r == "@all" || r == "all" {
						isBroadcastAll = true
						break
					}
				}
			}
		}
		isCoworkerSender := string(senderType) == SenderTypeCoworker
		isOwnerSender := string(senderType) == SenderTypeOwner

		for i := range summary.Members {
			if id <= summary.Members[i].LastReadMsgID {
				continue
			}
			cid := summary.Members[i].CoworkerID
			if isCoworkerSender && string(senderID) == cid {
				continue
			}
			if isEmptyRecips {
				if isOwnerSender && (leadID == "" || cid == leadID) {
					summary.Members[i].UnreadCount++
				}
				continue
			}
			if isBroadcastAll {
				summary.Members[i].UnreadCount++
				continue
			}
			for _, r := range recipsBuf {
				if strings.TrimPrefix(r, "@") == cid {
					summary.Members[i].UnreadCount++
					break
				}
			}
		}
	}
	return recipsBuf
}

func scanWorkroomSummaryWithMeta(sc rowScanner) (protocol.WorkroomSummary, int64, error) {
	var (
		w             protocol.WorkroomSummary
		wsJSON        string
		allowStaffing int
		needsOwner    int
		autoRotate    int
		lastMsgID     int64
	)
	if err := sc.Scan(
		&w.ID, &w.Title, &w.Goal, &w.Charter, &w.RosterRev, &w.Status, &w.PauseReason, &w.LeadCoworkerID,
		&wsJSON, &w.MaxAutonomousTurns, &w.SoftEscalateTurns,
		&w.TurnStallWarnSec, &w.TurnStallHardSec, &allowStaffing, &w.MaxConcurrentTurns,
		&w.AutonomousTurnsSinceOwner, &needsOwner, &autoRotate,
		&w.CompletionSummary, &w.FeedEpochMsgID, &w.FeedEpochCount,
		&w.MessageCount, &w.EarlierMessageCount, &lastMsgID,
		&w.CreatedAt, &w.UpdatedAt, &w.ArchivedAt,
	); err != nil {
		return protocol.WorkroomSummary{}, 0, err
	}
	w.AllowLeadStaffing = allowStaffing != 0
	w.NeedsOwnerAttention = needsOwner != 0
	w.AutoRotateOnIdle = autoRotate != 0
	if wsJSON != "" && wsJSON != "[]" {
		if err := json.Unmarshal([]byte(wsJSON), &w.Workspaces); err != nil {
			return protocol.WorkroomSummary{}, 0, fmt.Errorf("unmarshal workspaces_json: %w", err)
		}
	}
	if w.Workspaces == nil {
		w.Workspaces = []protocol.WorkroomWorkspaceMount{}
	}
	w.Members = []protocol.WorkroomMember{}
	return w, lastMsgID, nil
}
