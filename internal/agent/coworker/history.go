package coworker

import (
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	// DefaultHistoryLimit is the default page size for `hydra coworker history`.
	DefaultHistoryLimit = 20
	// MaxHistoryLimit is the hard upper bound for `hydra coworker history`.
	MaxHistoryLimit = 50
	// DefaultShowMaxBytes is the default body byte cap for `hydra coworker show`.
	DefaultShowMaxBytes = 32 * 1024
	// MaxShowMaxBytes is the hard upper bound for `hydra coworker show`.
	MaxShowMaxBytes = 64 * 1024
)

// HistoryItem is a compact read-only summary row returned by /v1/coworker/history.
type HistoryItem struct {
	ID              int64    `json:"id"`
	SenderType      string   `json:"sender_type"`
	SenderID        string   `json:"sender_id"`
	Recipients      []string `json:"recipients"`
	Kind            string   `json:"kind"`
	RefMsgID        int64    `json:"ref_msg_id,omitempty"`
	CreatedAt       int64    `json:"created_at"`
	BodyBytes       int      `json:"body_bytes"`
	Preview         string   `json:"preview"`
	AttachmentCount int      `json:"attachment_count"`
}

// HistoryResult is returned to a coworker querying read-only room history via UDS.
type HistoryResult struct {
	Messages []HistoryItem `json:"messages"`
	HasMore  bool          `json:"has_more"`
	OldestID int64         `json:"oldest_id"`
	NewestID int64         `json:"newest_id"`
}

// ShowMessageResult is returned to a coworker inspecting a single message by ID via UDS.
type ShowMessageResult struct {
	Message       protocol.WorkroomMessage `json:"message"`
	TotalBytes    int                      `json:"total_bytes"`
	ReturnedBytes int                      `json:"returned_bytes"`
	Truncated     bool                     `json:"truncated"`
	MaxBytes      int                      `json:"max_bytes"`
}

func normalizeHistorySender(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	s := strings.TrimSpace(strings.TrimPrefix(trimmed, "@"))
	if s == "" {
		return "", fmt.Errorf("%w: invalid sender filter %q", ErrInvalidInput, raw)
	}
	if s == "owner" || s == "system" {
		return s, nil
	}
	if err := ValidateCoworkerID(s); err != nil {
		return "", fmt.Errorf("%w: invalid sender filter %q", ErrInvalidInput, raw)
	}
	return s, nil
}

// HistoryForCoworker returns read-only paginated Workroom timeline summaries for an
// authenticated room member without side effects (does not advance watermarks,
// trigger wakeups, mutate turn state, or consume ephemeral images; allowed in readonly mode).
func (m *Manager) HistoryForCoworker(roomID, coworkerID string, beforeMsgID int64, sender string, limit int) (HistoryResult, error) {
	if _, err := m.store.GetWorkroom(roomID); err != nil {
		return HistoryResult{}, err
	}
	if _, err := m.store.GetWorkroomMember(roomID, coworkerID); err != nil {
		return HistoryResult{}, err
	}
	if beforeMsgID < 0 {
		return HistoryResult{}, fmt.Errorf("%w: before_msg_id must be >= 0", ErrInvalidInput)
	}
	if limit < 0 {
		return HistoryResult{}, fmt.Errorf("%w: limit must be >= 0", ErrInvalidInput)
	}
	if limit == 0 {
		limit = DefaultHistoryLimit
	}
	if limit > MaxHistoryLimit {
		limit = MaxHistoryLimit
	}
	normSender, err := normalizeHistorySender(sender)
	if err != nil {
		return HistoryResult{}, err
	}

	msgs, hasMore, err := m.store.ListHistoryForCoworker(roomID, beforeMsgID, normSender, limit)
	if err != nil {
		return HistoryResult{}, err
	}

	items := make([]HistoryItem, 0, len(msgs))
	for _, msg := range msgs {
		preview := singleLinePreview(msg.BodyMD, 140)
		if preview == "" && len(msg.Attachments) > 0 {
			preview = "(attachment-only message)"
		}
		recips := msg.Recipients
		if recips == nil {
			recips = []string{}
		}
		items = append(items, HistoryItem{
			ID:              msg.ID,
			SenderType:      msg.SenderType,
			SenderID:        msg.SenderID,
			Recipients:      recips,
			Kind:            msg.Kind,
			RefMsgID:        msg.RefMsgID,
			CreatedAt:       msg.CreatedAt,
			BodyBytes:       len(msg.BodyMD),
			Preview:         preview,
			AttachmentCount: len(msg.Attachments),
		})
	}

	var oldestID, newestID int64
	if len(items) > 0 {
		oldestID = items[0].ID
		newestID = items[len(items)-1].ID
	}
	return HistoryResult{
		Messages: items,
		HasMore:  hasMore,
		OldestID: oldestID,
		NewestID: newestID,
	}, nil
}

// ShowMessageForCoworker returns a single Workroom message strictly scoped to roomID
// with UTF-8 safe byte truncation and stripped attachment payloads (pure read-only,
// allowed in readonly mode; missing, cross-room, and context_refresh IDs return ErrNotFound).
func (m *Manager) ShowMessageForCoworker(roomID, coworkerID string, msgID int64, maxBytes int) (ShowMessageResult, error) {
	if _, err := m.store.GetWorkroom(roomID); err != nil {
		return ShowMessageResult{}, err
	}
	if _, err := m.store.GetWorkroomMember(roomID, coworkerID); err != nil {
		return ShowMessageResult{}, err
	}
	if msgID <= 0 {
		return ShowMessageResult{}, fmt.Errorf("%w: message_id must be > 0", ErrInvalidInput)
	}
	if maxBytes < 0 {
		return ShowMessageResult{}, fmt.Errorf("%w: max_bytes must be >= 0", ErrInvalidInput)
	}
	if maxBytes == 0 {
		maxBytes = DefaultShowMaxBytes
	}
	if maxBytes > MaxShowMaxBytes {
		maxBytes = MaxShowMaxBytes
	}

	msg, err := m.store.GetMessageForRoom(roomID, msgID)
	if err != nil {
		return ShowMessageResult{}, err
	}
	for i := range msg.Attachments {
		msg.Attachments[i].DataBase64 = ""
	}
	if msg.Recipients == nil {
		msg.Recipients = []string{}
	}

	totalBytes := len(msg.BodyMD)
	truncated := false
	if totalBytes > maxBytes {
		msg.BodyMD = truncateUTF8Bytes(msg.BodyMD, maxBytes)
		truncated = true
	}

	return ShowMessageResult{
		Message:       msg,
		TotalBytes:    totalBytes,
		ReturnedBytes: len(msg.BodyMD),
		Truncated:     truncated,
		MaxBytes:      maxBytes,
	}, nil
}
