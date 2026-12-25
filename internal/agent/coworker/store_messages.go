package coworker

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Messages & Atomic Watermark Queries ---

// AppendMessage inserts a message into a Workroom timeline and bumps workrooms.updated_at.
func (s *Store) AppendMessage(msg protocol.WorkroomMessage) (protocol.WorkroomMessage, error) {
	if err := ValidateRoomID(msg.RoomID); err != nil {
		return protocol.WorkroomMessage{}, err
	}
	if err := ValidateSenderType(msg.SenderType); err != nil {
		return protocol.WorkroomMessage{}, err
	}
	if strings.TrimSpace(msg.SenderID) == "" {
		return protocol.WorkroomMessage{}, fmt.Errorf("%w: sender_id is required", ErrInvalidInput)
	}
	kind := strings.TrimSpace(msg.Kind)
	if kind == "" {
		kind = MessageKindMessage
	}
	if err := ValidateMessageKind(kind); err != nil {
		return protocol.WorkroomMessage{}, err
	}

	recipients := msg.Recipients
	if recipients == nil {
		recipients = []string{}
	}
	recipJSON, err := json.Marshal(recipients)
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("marshal recipients: %w", err)
	}

	// Defense in depth: never persist raw base64 image payloads into SQLite.
	attachments := make([]protocol.PromptAttachment, len(msg.Attachments))
	for i, att := range msg.Attachments {
		att.DataBase64 = ""
		attachments[i] = att
	}
	attJSON, err := json.Marshal(attachments)
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("marshal attachments: %w", err)
	}

	metaJSON := ""
	if msg.Meta != nil {
		b, merr := json.Marshal(msg.Meta)
		if merr != nil {
			return protocol.WorkroomMessage{}, fmt.Errorf("marshal message meta: %w", merr)
		}
		metaJSON = string(b)
	}

	now := msg.CreatedAt
	if now == 0 {
		now = time.Now().Unix()
	}

	tx, err := s.db.Begin()
	if err != nil {
		return protocol.WorkroomMessage{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`INSERT INTO workroom_messages (
			room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		msg.RoomID, msg.SenderType, msg.SenderID, string(recipJSON), kind, msg.RefMsgID, msg.BodyMD, string(attJSON), metaJSON, now,
	)
	if err != nil {
		if isForeignKeyError(err) {
			return protocol.WorkroomMessage{}, fmt.Errorf("%w: workroom %q", ErrNotFound, msg.RoomID)
		}
		return protocol.WorkroomMessage{}, fmt.Errorf("insert workroom message: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("get message id: %w", err)
	}
	if _, err := tx.Exec(`UPDATE workrooms SET updated_at = ? WHERE id = ?`, now, msg.RoomID); err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("touch workroom updated_at: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return protocol.WorkroomMessage{}, err
	}

	msg.ID = id
	msg.Kind = kind
	msg.Recipients = recipients
	if len(attachments) == 0 {
		msg.Attachments = nil
	} else {
		msg.Attachments = attachments
	}
	msg.CreatedAt = now
	return msg, nil
}

// ListMessages returns a paginated slice of messages in a Workroom ordered ascending by id.
// - When afterMsgID > 0: returns messages with id > afterMsgID (forward catch-up).
// - When beforeMsgID > 0: returns the latest `limit` messages with id < beforeMsgID (backward scroll).
// - When both are 0: returns the latest `limit` messages in the room.
func (s *Store) ListMessages(roomID string, beforeMsgID, afterMsgID int64, limit int) ([]protocol.WorkroomMessage, bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, false, err
	}
	if limit <= 0 {
		limit = DefaultMessagePageLimit
	}
	if limit > MaxMessagePageLimit {
		limit = MaxMessagePageLimit
	}
	fetchLimit := limit + 1

	var (
		rows    *sql.Rows
		err     error
		reverse bool
	)

	switch {
	case afterMsgID > 0:
		rows, err = s.db.Query(
			`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
			 FROM workroom_messages
			 WHERE room_id = ? AND id > ?
			 ORDER BY id ASC
			 LIMIT ?`,
			roomID, afterMsgID, fetchLimit,
		)
	case beforeMsgID > 0:
		reverse = true
		rows, err = s.db.Query(
			`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
			 FROM workroom_messages
			 WHERE room_id = ? AND id < ?
			 ORDER BY id DESC
			 LIMIT ?`,
			roomID, beforeMsgID, fetchLimit,
		)
	default:
		reverse = true
		rows, err = s.db.Query(
			`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
			 FROM workroom_messages
			 WHERE room_id = ?
			 ORDER BY id DESC
			 LIMIT ?`,
			roomID, fetchLimit,
		)
	}
	if err != nil {
		return nil, false, fmt.Errorf("list workroom messages: %w", err)
	}
	defer rows.Close()

	msgs := make([]protocol.WorkroomMessage, 0, limit)
	for rows.Next() {
		m, err := scanWorkroomMessage(rows)
		if err != nil {
			return nil, false, fmt.Errorf("scan workroom message: %w", err)
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterate workroom messages: %w", err)
	}

	hasMore := false
	if len(msgs) > limit {
		hasMore = true
		msgs = msgs[:limit]
	}
	if reverse {
		for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
			msgs[i], msgs[j] = msgs[j], msgs[i]
		}
	}
	return msgs, hasMore, nil
}

const (
	// MaxReferencedMessages caps cross-page referenced_messages returned by GetWorkroom.
	MaxReferencedMessages = 50
	// MaxReferencedPreviewBytes caps referenced_messages[i].BodyMD to prevent payload amplification.
	MaxReferencedPreviewBytes = 512
)

// ListMessagesInEpoch returns the latest `limit` messages strictly after `epochMsgID`
// ordered ascending by id, with hasMore indicating whether earlier messages exist
// within the same epoch (`id > epochMsgID`).
func (s *Store) ListMessagesInEpoch(roomID string, epochMsgID int64, limit int) ([]protocol.WorkroomMessage, bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, false, err
	}
	if epochMsgID <= 0 {
		return s.ListMessages(roomID, 0, 0, limit)
	}
	if limit <= 0 {
		limit = DefaultMessagePageLimit
	}
	if limit > MaxMessagePageLimit {
		limit = MaxMessagePageLimit
	}
	fetchLimit := limit + 1

	rows, err := s.db.Query(
		`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id DESC
		 LIMIT ?`,
		roomID, epochMsgID, fetchLimit,
	)
	if err != nil {
		return nil, false, fmt.Errorf("list workroom epoch messages: %w", err)
	}
	defer rows.Close()

	msgs := make([]protocol.WorkroomMessage, 0, limit)
	for rows.Next() {
		m, err := scanWorkroomMessage(rows)
		if err != nil {
			return nil, false, fmt.Errorf("scan workroom message: %w", err)
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterate workroom epoch messages: %w", err)
	}

	hasMore := false
	if len(msgs) > limit {
		hasMore = true
		msgs = msgs[:limit]
	}
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	return msgs, hasMore, nil
}

// ListReferencedMessagePreviews fetches truncated preview stubs for cross-page ref_msg_id targets
// strictly scoped to roomID and excluding context_refresh markers.
// Callers must pass only server-derived IDs from the returned page's messages.
func (s *Store) ListReferencedMessagePreviews(roomID string, rawIDs []int64) ([]protocol.WorkroomMessage, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	seen := make(map[int64]struct{}, len(rawIDs))
	ids := make([]int64, 0, min(len(rawIDs), MaxReferencedMessages))
	for _, id := range rawIDs {
		if id <= 0 {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
		if len(ids) >= MaxReferencedMessages {
			break
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}

	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, 0, 2+len(ids))
	args = append(args, roomID, MessageKindContextRefresh)
	for _, id := range ids {
		args = append(args, id)
	}

	rows, err := s.db.Query(
		`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		 FROM workroom_messages
		 WHERE room_id = ? AND kind != ? AND id IN (`+placeholders+`)
		 ORDER BY id ASC`,
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("list referenced workroom messages: %w", err)
	}
	defer rows.Close()

	out := make([]protocol.WorkroomMessage, 0, len(ids))
	for rows.Next() {
		m, err := scanWorkroomMessage(rows)
		if err != nil {
			return nil, fmt.Errorf("scan referenced workroom message: %w", err)
		}
		m.BodyMD = truncateUTF8Bytes(m.BodyMD, MaxReferencedPreviewBytes)
		m.Attachments = nil
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate referenced workroom messages: %w", err)
	}
	return out, nil
}

// ListHistoryForCoworker returns read-only paginated Workroom timeline messages
// for a coworker, excluding context_refresh markers, ordered ascending by id.
func (s *Store) ListHistoryForCoworker(roomID string, beforeMsgID int64, senderID string, limit int) ([]protocol.WorkroomMessage, bool, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, false, err
	}
	if beforeMsgID < 0 {
		return nil, false, fmt.Errorf("%w: before_msg_id must be >= 0", ErrInvalidInput)
	}
	if limit < 0 {
		return nil, false, fmt.Errorf("%w: limit must be >= 0", ErrInvalidInput)
	}
	if limit == 0 {
		limit = DefaultHistoryLimit
	}
	if limit > MaxHistoryLimit {
		limit = MaxHistoryLimit
	}
	normSender, err := normalizeHistorySender(senderID)
	if err != nil {
		return nil, false, err
	}

	var (
		clauses = []string{"room_id = ?", "kind != ?"}
		args    = []any{roomID, MessageKindContextRefresh}
	)
	if beforeMsgID > 0 {
		clauses = append(clauses, "id < ?")
		args = append(args, beforeMsgID)
	}
	if normSender != "" {
		clauses = append(clauses, "sender_id = ?")
		args = append(args, normSender)
	}
	fetchLimit := limit + 1
	args = append(args, fetchLimit)

	query := `SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		 FROM workroom_messages
		 WHERE ` + strings.Join(clauses, " AND ") + `
		 ORDER BY id DESC
		 LIMIT ?`

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, false, fmt.Errorf("list coworker history: %w", err)
	}
	defer rows.Close()

	msgs := make([]protocol.WorkroomMessage, 0, limit)
	for rows.Next() {
		m, err := scanWorkroomMessage(rows)
		if err != nil {
			return nil, false, fmt.Errorf("scan coworker history message: %w", err)
		}
		for i := range m.Attachments {
			m.Attachments[i].DataBase64 = ""
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("iterate coworker history: %w", err)
	}

	hasMore := false
	if len(msgs) > limit {
		hasMore = true
		msgs = msgs[:limit]
	}
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	return msgs, hasMore, nil
}

// GetMessageForRoom fetches a single non-context_refresh message strictly scoped to roomID.
// Missing messages, cross-room IDs, and context_refresh markers uniformly return ErrNotFound.
func (s *Store) GetMessageForRoom(roomID string, msgID int64) (protocol.WorkroomMessage, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return protocol.WorkroomMessage{}, err
	}
	if msgID <= 0 {
		return protocol.WorkroomMessage{}, fmt.Errorf("%w: message #%d", ErrNotFound, msgID)
	}
	row := s.db.QueryRow(
		`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		 FROM workroom_messages
		 WHERE id = ? AND room_id = ? AND kind != ?`,
		msgID, roomID, MessageKindContextRefresh,
	)
	m, err := scanWorkroomMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.WorkroomMessage{}, fmt.Errorf("%w: message #%d", ErrNotFound, msgID)
	}
	if err != nil {
		return protocol.WorkroomMessage{}, fmt.Errorf("get workroom message: %w", err)
	}
	for i := range m.Attachments {
		m.Attachments[i].DataBase64 = ""
	}
	return m, nil
}

// UnreadMessagesForMember returns all messages in roomID with id > member.last_read_msg_id,
// ordered ascending by id.
func (s *Store) UnreadMessagesForMember(roomID, coworkerID string, limit int) ([]protocol.WorkroomMessage, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = MaxMessagePageLimit
	}

	var lastRead int64
	err := s.db.QueryRow(
		`SELECT last_read_msg_id FROM workroom_members WHERE room_id = ? AND coworker_id = ?`,
		roomID, coworkerID,
	).Scan(&lastRead)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}
	if err != nil {
		return nil, fmt.Errorf("read member watermark: %w", err)
	}

	return s.listMessagesAfterID(roomID, lastRead, limit)
}

// MessagesAfterID returns up to limit messages in roomID with id > afterID,
// ordered ascending by id. Unlike ListMessages, afterID == 0 starts from the
// beginning of the room timeline in ascending order.
func (s *Store) MessagesAfterID(roomID string, afterID int64, limit int) ([]protocol.WorkroomMessage, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return nil, err
	}
	if afterID < 0 {
		afterID = 0
	}
	if limit <= 0 {
		limit = MaxMessagePageLimit
	}
	if limit > MaxMessagePageLimit {
		limit = MaxMessagePageLimit
	}

	return s.listMessagesAfterID(roomID, afterID, limit)
}

func (s *Store) listMessagesAfterID(roomID string, afterID int64, limit int) ([]protocol.WorkroomMessage, error) {
	rows, err := s.db.Query(
		`SELECT id, room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at
		 FROM workroom_messages
		 WHERE room_id = ? AND id > ?
		 ORDER BY id ASC
		 LIMIT ?`,
		roomID, afterID, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("query messages after id: %w", err)
	}
	defer rows.Close()

	out := make([]protocol.WorkroomMessage, 0)
	for rows.Next() {
		m, err := scanWorkroomMessage(rows)
		if err != nil {
			return nil, fmt.Errorf("scan message after id: %w", err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate messages after id: %w", err)
	}
	return out, nil
}

// AdvanceMemberWatermark atomically advances a member's last_read_msg_id monotonically
// (never moving backwards) and returns the resulting watermark.
func (s *Store) AdvanceMemberWatermark(roomID, coworkerID string, lastReadMsgID int64) (int64, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return 0, err
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return 0, err
	}
	if lastReadMsgID < 0 {
		return 0, fmt.Errorf("%w: last_read_msg_id must be >= 0", ErrInvalidInput)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`UPDATE workroom_members
		 SET last_read_msg_id = MAX(last_read_msg_id, ?)
		 WHERE room_id = ? AND coworker_id = ?`,
		lastReadMsgID, roomID, coworkerID,
	)
	if err != nil {
		return 0, fmt.Errorf("advance member watermark: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return 0, fmt.Errorf("%w: member %q in workroom %q", ErrNotFound, coworkerID, roomID)
	}

	var updated int64
	if err := tx.QueryRow(
		`SELECT last_read_msg_id FROM workroom_members WHERE room_id = ? AND coworker_id = ?`,
		roomID, coworkerID,
	).Scan(&updated); err != nil {
		return 0, fmt.Errorf("read updated watermark: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return updated, nil
}

func scanWorkroomMessage(sc rowScanner) (protocol.WorkroomMessage, error) {
	var (
		m         protocol.WorkroomMessage
		recipJSON string
		attJSON   string
		metaJSON  string
	)
	if err := sc.Scan(
		&m.ID, &m.RoomID, &m.SenderType, &m.SenderID,
		&recipJSON, &m.Kind, &m.RefMsgID, &m.BodyMD, &attJSON, &metaJSON, &m.CreatedAt,
	); err != nil {
		return protocol.WorkroomMessage{}, err
	}
	if recipJSON != "" {
		if err := json.Unmarshal([]byte(recipJSON), &m.Recipients); err != nil {
			return protocol.WorkroomMessage{}, fmt.Errorf("unmarshal recipients_json: %w", err)
		}
	}
	if m.Recipients == nil {
		m.Recipients = []string{}
	}
	if attJSON != "" && attJSON != "[]" {
		if err := json.Unmarshal([]byte(attJSON), &m.Attachments); err != nil {
			return protocol.WorkroomMessage{}, fmt.Errorf("unmarshal attachments_json: %w", err)
		}
	}
	if trimmedMeta := strings.TrimSpace(metaJSON); trimmedMeta != "" && trimmedMeta != "null" {
		var meta protocol.WorkroomMessageMeta
		if err := json.Unmarshal([]byte(trimmedMeta), &meta); err != nil {
			return protocol.WorkroomMessage{}, fmt.Errorf("unmarshal meta_json: %w", err)
		}
		m.Meta = &meta
	}
	return m, nil
}
