package coworker

import (
	"fmt"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) unreadAddressedMessages(room protocol.WorkroomSummary, coworkerID string, limit int) ([]protocol.WorkroomMessage, error) {
	if limit <= 0 {
		limit = MaxMessagePageLimit
	}
	member, err := m.store.GetWorkroomMember(room.ID, coworkerID)
	if err != nil {
		return nil, err
	}
	cursor := member.LastReadMsgID
	out := make([]protocol.WorkroomMessage, 0, minInt(limit, MaxMessagePageLimit))
	for {
		batch, err := m.store.MessagesAfterID(room.ID, cursor, MaxMessagePageLimit)
		if err != nil {
			return nil, err
		}
		if len(batch) == 0 {
			break
		}
		for _, msg := range batch {
			cursor = msg.ID
			if isMessageAddressedTo(room, msg, coworkerID) {
				out = append(out, msg)
				if len(out) >= limit {
					return out, nil
				}
			}
		}
		if len(batch) < MaxMessagePageLimit {
			break
		}
	}
	return out, nil
}

// isCoworkerTriggeredBatch returns true only when at least one message in the batch
// came from a coworker and none came from the Owner (Owner and system messages must
// not charge the autonomous turn fuse).
func isCoworkerTriggeredBatch(msgs []protocol.WorkroomMessage) bool {
	hasCoworker := false
	for _, msg := range msgs {
		switch msg.SenderType {
		case SenderTypeOwner:
			return false
		case SenderTypeCoworker:
			hasCoworker = true
		}
	}
	return hasCoworker
}

// --- Addressing & Recipient Helpers ---

func normalizeAndValidateRecipients(room protocol.WorkroomSummary, senderType, senderID string, raw []string) ([]string, error) {
	memberByID := make(map[string]protocol.WorkroomMember, len(room.Members))
	hasHierarchy := false
	for _, m := range room.Members {
		memberByID[m.CoworkerID] = m
		if strings.TrimSpace(m.ReportsTo) != "" {
			hasHierarchy = true
		}
	}

	if len(raw) == 0 {
		if senderType == SenderTypeOwner {
			// Room Lead proxy routing for unaddressed Owner messages.
			if room.LeadCoworkerID != "" {
				return []string{room.LeadCoworkerID}, nil
			}
			if len(room.Members) == 1 {
				return []string{room.Members[0].CoworkerID}, nil
			}
			return []string{"@all"}, nil
		}
		return []string{}, nil
	}

	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	appendUnique := func(id string) {
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}

	for _, r := range raw {
		trimmed := strings.TrimSpace(r)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		switch lower {
		case "@all", "all":
			// Anti-O(N^2) broadcast gate: in structured (non-empty reports_to) or large (>6)
			// workrooms with a Room Lead, only Owner/Schedule/System and the unique top Room Lead
			// may broadcast to @all. Flat small rooms (<=6) and Lead-less rooms remain unchanged.
			if senderType == SenderTypeCoworker &&
				room.LeadCoworkerID != "" &&
				senderID != room.LeadCoworkerID &&
				(hasHierarchy || len(room.Members) > DefaultMaxConcurrentMemberTurns) {
				return nil, fmt.Errorf(
					"%w: only the Owner or top Room Lead may broadcast to @all in structured or large (>%d) workrooms; use @manager, @reports, or explicit @<id> instead",
					ErrInvalidInput, DefaultMaxConcurrentMemberTurns,
				)
			}
			appendUnique("@all")
		case "@owner", "owner":
			appendUnique("@owner")
		case "@lead", "lead":
			if room.LeadCoworkerID == "" {
				return nil, fmt.Errorf("%w: workroom %q has no Room Lead assigned", ErrInvalidInput, room.ID)
			}
			appendUnique(room.LeadCoworkerID)
		case "@manager", "manager":
			if senderType != SenderTypeCoworker {
				return nil, fmt.Errorf("%w: @manager is a coworker-only alias", ErrInvalidInput)
			}
			senderMem, ok := memberByID[senderID]
			if !ok {
				return nil, fmt.Errorf("%w: sender %q is not a member of workroom %q", ErrInvalidInput, senderID, room.ID)
			}
			mgrID := strings.TrimSpace(senderMem.ReportsTo)
			if mgrID != "" {
				if _, exists := memberByID[mgrID]; exists && mgrID != senderID {
					appendUnique(mgrID)
					continue
				}
			}
			if room.LeadCoworkerID != "" && room.LeadCoworkerID != senderID {
				appendUnique(room.LeadCoworkerID)
				continue
			}
			if room.LeadCoworkerID != "" && senderID == room.LeadCoworkerID {
				return nil, fmt.Errorf("%w: you are the top Room Lead; escalate to @owner instead of @manager", ErrInvalidInput)
			}
			return nil, fmt.Errorf("%w: no manager or Room Lead assigned in this workroom", ErrInvalidInput)
		case "@reports", "reports":
			if senderType != SenderTypeCoworker {
				return nil, fmt.Errorf("%w: @reports is a coworker-only alias", ErrInvalidInput)
			}
			isTopLead := room.LeadCoworkerID != "" && senderID == room.LeadCoworkerID
			matched := 0
			for _, m := range room.Members {
				if m.CoworkerID == senderID {
					continue
				}
				rep := strings.TrimSpace(m.ReportsTo)
				if rep == senderID || (isTopLead && rep == "") {
					appendUnique(m.CoworkerID)
					matched++
				}
			}
			if matched == 0 {
				return nil, fmt.Errorf("%w: you have no direct reports in this workroom; address teammates explicitly with @<id>", ErrInvalidInput)
			}
		default:
			id := strings.TrimPrefix(trimmed, "@")
			if err := ValidateCoworkerID(id); err != nil {
				return nil, fmt.Errorf("%w: invalid recipient %q", ErrInvalidInput, r)
			}
			if _, ok := memberByID[id]; !ok {
				return nil, fmt.Errorf("%w: recipient %q is not a member of workroom %q", ErrInvalidInput, id, room.ID)
			}
			appendUnique(id)
		}
	}
	if len(out) == 0 && senderType == SenderTypeCoworker {
		return nil, fmt.Errorf("%w: at least one valid recipient is required", ErrInvalidInput)
	}
	return out, nil
}

func containsOwnerRecipient(recipients []string) bool {
	for _, r := range recipients {
		if r == "@owner" || r == "owner" {
			return true
		}
	}
	return false
}

func isMessageAddressedTo(room protocol.WorkroomSummary, msg protocol.WorkroomMessage, coworkerID string) bool {
	if msg.Kind == MessageKindContextRefresh {
		return false
	}
	if msg.SenderType == SenderTypeCoworker && msg.SenderID == coworkerID {
		return false
	}
	if len(msg.Recipients) == 0 {
		if msg.SenderType == SenderTypeOwner {
			if room.LeadCoworkerID != "" {
				return coworkerID == room.LeadCoworkerID
			}
			return true
		}
		return false
	}
	for _, r := range msg.Recipients {
		if r == "@all" || r == "all" {
			return true
		}
		if strings.TrimPrefix(r, "@") == coworkerID {
			return true
		}
	}
	return false
}

func resolveDeliveryTargets(room protocol.WorkroomSummary, msg protocol.WorkroomMessage) []string {
	type targetEntry struct {
		id       string
		priority int
	}
	entries := make([]targetEntry, 0, len(room.Members))
	for _, mem := range room.Members {
		if isMessageAddressedTo(room, msg, mem.CoworkerID) {
			entries = append(entries, targetEntry{
				id:       mem.CoworkerID,
				priority: RoleDispatchPriority(mem.CoworkerID, room.LeadCoworkerID, mem.RoleTag),
			})
		}
	}
	sort.SliceStable(entries, func(i, j int) bool {
		return entries[i].priority < entries[j].priority
	})
	targets := make([]string, len(entries))
	for i, e := range entries {
		targets[i] = e.id
	}
	return targets
}
