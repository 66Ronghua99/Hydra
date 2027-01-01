package coworker

import (
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// Workroom Room Feed message filter modes.
const (
	MessageFilterAll       = "all"
	MessageFilterOwner     = "owner"
	MessageFilterToOwner   = "to_owner"
	MessageFilterFromOwner = "from_owner"
)

// sqliteUnicodeWhitespaceChars matches all 25 code points where Go's unicode.IsSpace returns true
// so SQLite trim(je.value, ...) is 100% equivalent to Go strings.TrimSpace across all of Unicode.
const sqliteUnicodeWhitespaceChars = "char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)"

const sqliteRecipientTargetsOwnerClause = `json_valid(recipients_json) AND json_type(recipients_json) = 'array' AND EXISTS (` +
	`SELECT 1 FROM json_each(recipients_json) je ` +
	`WHERE je.type = 'text' AND lower(trim(je.value, ` + sqliteUnicodeWhitespaceChars + `)) IN ('@owner', 'owner')` +
	`)`

// NormalizeMessageFilter validates and normalizes a Room Feed message filter value.
// Empty string normalizes to "all" for backward compatibility.
func NormalizeMessageFilter(raw string) (string, error) {
	switch strings.TrimSpace(raw) {
	case "", MessageFilterAll:
		return MessageFilterAll, nil
	case MessageFilterOwner:
		return MessageFilterOwner, nil
	case MessageFilterToOwner:
		return MessageFilterToOwner, nil
	case MessageFilterFromOwner:
		return MessageFilterFromOwner, nil
	default:
		return "", fmt.Errorf("%w: unsupported filter %q (want all, owner, to_owner, or from_owner)", ErrInvalidInput, raw)
	}
}

func isFromOwnerMessage(msg protocol.WorkroomMessage) bool {
	return msg.SenderType == SenderTypeOwner
}

func isToOwnerMessage(msg protocol.WorkroomMessage) bool {
	if msg.SenderType == SenderTypeOwner {
		return false
	}
	if msg.Kind == MessageKindEscalation || msg.Kind == MessageKindCompletion {
		return true
	}
	for _, r := range msg.Recipients {
		norm := strings.ToLower(strings.TrimSpace(r))
		if norm == "@owner" || norm == "owner" {
			return true
		}
	}
	return false
}

// MatchesMessageFilter is the canonical Go in-memory predicate for Room Feed filtering.
// SQLite filtering in buildMessageFilterSQL MUST remain 100% equivalent to this function.
func MatchesMessageFilter(msg protocol.WorkroomMessage, filter string) bool {
	switch strings.TrimSpace(filter) {
	case "", MessageFilterAll:
		return true
	case MessageFilterFromOwner:
		return isFromOwnerMessage(msg)
	case MessageFilterToOwner:
		return isToOwnerMessage(msg)
	case MessageFilterOwner:
		return isFromOwnerMessage(msg) || isToOwnerMessage(msg)
	default:
		return false
	}
}

// buildMessageFilterSQL returns a parameterized SQL WHERE predicate (without leading AND)
// that is 100% equivalent to MatchesMessageFilter.
func buildMessageFilterSQL(filter string) (string, []any, error) {
	norm, err := NormalizeMessageFilter(filter)
	if err != nil {
		return "", nil, err
	}
	switch norm {
	case MessageFilterAll:
		return "", nil, nil
	case MessageFilterFromOwner:
		return "sender_type = ?", []any{SenderTypeOwner}, nil
	case MessageFilterToOwner:
		return "(sender_type != ? AND (kind IN (?, ?) OR (" + sqliteRecipientTargetsOwnerClause + ")))",
			[]any{SenderTypeOwner, MessageKindEscalation, MessageKindCompletion}, nil
	case MessageFilterOwner:
		return "(sender_type = ? OR kind IN (?, ?) OR (" + sqliteRecipientTargetsOwnerClause + "))",
			[]any{SenderTypeOwner, MessageKindEscalation, MessageKindCompletion}, nil
	default:
		return "", nil, fmt.Errorf("%w: unsupported filter %q", ErrInvalidInput, filter)
	}
}
