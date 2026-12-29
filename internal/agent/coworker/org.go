package coworker

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// OrgNode represents one member's reporting-hierarchy metadata inside a Group or Workroom.
type OrgNode struct {
	ID        string
	RoleTag   string
	ReportsTo string
	Mandate   string
}

// NormalizeRoleTag normalizes and validates a member's room/group role tag.
// Empty string normalizes to RoleTagMember ("member").
func NormalizeRoleTag(raw string) (string, error) {
	tag := strings.TrimSpace(strings.ToLower(raw))
	if tag == "" {
		return RoleTagMember, nil
	}
	switch tag {
	case RoleTagLead, RoleTagSubLead, RoleTagAssistant, RoleTagMember:
		return tag, nil
	default:
		return "", fmt.Errorf("%w: invalid role_tag %q (must be lead, sub_lead, assistant, or member)", ErrInvalidInput, raw)
	}
}

// ValidateRoomMandate validates a room/group member mandate (<= 1024 bytes, no NUL).
func ValidateRoomMandate(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) > MaxRoomMandateBytes {
		return "", fmt.Errorf("%w: room_mandate exceeds maximum length (%d > %d bytes)", ErrInvalidInput, len(trimmed), MaxRoomMandateBytes)
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "", fmt.Errorf("%w: room_mandate must not contain NUL bytes", ErrInvalidInput)
	}
	return trimmed, nil
}

// RoleDispatchPriority maps a member's role tag to its concurrency-gate scheduling
// priority (lower number = higher priority): lead(0) > sub_lead(1) > assistant(2) > member(3).
func RoleDispatchPriority(coworkerID, leadCoworkerID, roleTag string) int {
	if leadCoworkerID != "" && coworkerID == leadCoworkerID {
		return 0
	}
	switch strings.TrimSpace(strings.ToLower(roleTag)) {
	case RoleTagLead:
		return 0
	case RoleTagSubLead:
		return 1
	case RoleTagAssistant:
		return 2
	default:
		return 3
	}
}

// ValidateOrgTree enforces all 5 strict organizational hierarchy invariants across
// a Work Group or Workroom member set:
//  1. Unique top Lead: if topLeadID != "", that node must have role_tag="lead" and
//     reports_to="" (no second "lead" allowed); if topLeadID == "", no node may have role_tag="lead".
//  2. Valid reporting targets & no self-references (reports_to != id and exists in set).
//  3. DFS strict cycle freedom & max depth <= MaxOrgDepth (3) beneath Owner.
//  4. All role_tag and mandate values satisfy enum & 1024 B bounds.
//
// Returns a normalized copy of nodes (with topLeadID forced to role_tag="lead" when empty).
func ValidateOrgTree(nodes []OrgNode, topLeadID string) ([]OrgNode, error) {
	topLead := strings.TrimSpace(topLeadID)
	out := make([]OrgNode, len(nodes))
	byID := make(map[string]int, len(nodes))

	for i, n := range nodes {
		id := strings.TrimSpace(n.ID)
		if err := ValidateCoworkerID(id); err != nil {
			return nil, err
		}
		if _, dup := byID[id]; dup {
			return nil, fmt.Errorf("%w: duplicate member %q in org tree", ErrInvalidInput, id)
		}
		rawRole := strings.TrimSpace(strings.ToLower(n.RoleTag))
		var role string
		if rawRole == "" {
			if topLead != "" && id == topLead {
				role = RoleTagLead
			} else {
				role = RoleTagMember
			}
		} else {
			var err error
			role, err = NormalizeRoleTag(rawRole)
			if err != nil {
				return nil, err
			}
		}
		reportsTo := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(n.ReportsTo), "@"))
		if reportsTo != "" {
			if err := ValidateCoworkerID(reportsTo); err != nil {
				return nil, fmt.Errorf("%w: invalid reports_to %q for %q", ErrInvalidInput, n.ReportsTo, id)
			}
		}
		mandate, err := ValidateRoomMandate(n.Mandate)
		if err != nil {
			return nil, err
		}
		out[i] = OrgNode{
			ID:        id,
			RoleTag:   role,
			ReportsTo: reportsTo,
			Mandate:   mandate,
		}
		byID[id] = i
	}

	// Invariant 1: unique top Lead.
	if topLead != "" {
		leadIdx, ok := byID[topLead]
		if !ok {
			return nil, fmt.Errorf("%w: lead %q must be a member", ErrInvalidInput, topLead)
		}
		if out[leadIdx].RoleTag != RoleTagLead {
			return nil, fmt.Errorf("%w: top lead %q must have role_tag %q (got %q)", ErrInvalidInput, topLead, RoleTagLead, out[leadIdx].RoleTag)
		}
		if out[leadIdx].ReportsTo != "" {
			return nil, fmt.Errorf("%w: top lead %q must report directly to @owner (reports_to must be empty)", ErrInvalidInput, topLead)
		}
	}
	for _, n := range out {
		if n.RoleTag == RoleTagLead {
			if topLead == "" {
				return nil, fmt.Errorf("%w: role_tag %q is not allowed when no top lead is set", ErrInvalidInput, RoleTagLead)
			}
			if n.ID != topLead {
				return nil, fmt.Errorf("%w: only one top lead (%q) is allowed; %q cannot also have role_tag %q", ErrInvalidInput, topLead, n.ID, RoleTagLead)
			}
		}
	}

	// Invariant 2: valid reporting target & no self-reference.
	for _, n := range out {
		if n.ReportsTo == "" {
			continue
		}
		if n.ReportsTo == n.ID {
			return nil, fmt.Errorf("%w: member %q cannot report to self", ErrInvalidInput, n.ID)
		}
		if _, exists := byID[n.ReportsTo]; !exists {
			return nil, fmt.Errorf("%w: member %q reports_to unknown member %q", ErrInvalidInput, n.ID, n.ReportsTo)
		}
	}

	// Invariant 3: DFS cycle detection & max depth <= MaxOrgDepth (3).
	for _, n := range out {
		visited := map[string]struct{}{n.ID: {}}
		cur := n
		chainLen := 1
		for cur.ReportsTo != "" {
			if _, seen := visited[cur.ReportsTo]; seen {
				return nil, fmt.Errorf("%w: reporting cycle detected involving %q", ErrInvalidInput, cur.ReportsTo)
			}
			visited[cur.ReportsTo] = struct{}{}
			cur = out[byID[cur.ReportsTo]]
			chainLen++
			if chainLen > MaxOrgDepth {
				return nil, fmt.Errorf("%w: org hierarchy depth exceeds maximum (%d) at member %q", ErrInvalidInput, MaxOrgDepth, n.ID)
			}
		}
		// When a top Lead exists, any non-Lead root (reports_to == "") sits beneath topLead
		// in the visual & logical org tree (depth 2), so its descendants cannot exceed 1 hop below it.
		effectiveDepth := chainLen
		if topLead != "" && cur.ID != topLead {
			effectiveDepth = chainLen + 1
		}
		if effectiveDepth > MaxOrgDepth {
			return nil, fmt.Errorf("%w: org hierarchy depth exceeds maximum (%d) under top lead %q at member %q", ErrInvalidInput, MaxOrgDepth, topLead, n.ID)
		}
	}

	return out, nil
}

// ReattachOnMemberRemoval re-parents all subordinates of removedID in-memory so removing
// a middle node never leaves dangling reports_to pointers. Returns updated remaining nodes
// and the list of member IDs whose reports_to changed.
func ReattachOnMemberRemoval(nodes []OrgNode, removedID, topLeadID string) ([]OrgNode, []string) {
	removed := strings.TrimSpace(removedID)
	topLead := strings.TrimSpace(topLeadID)

	var removedParent string
	remaining := make([]OrgNode, 0, len(nodes))
	remSet := make(map[string]struct{}, len(nodes))
	for _, n := range nodes {
		if n.ID == removed {
			removedParent = n.ReportsTo
			continue
		}
		remaining = append(remaining, n)
		remSet[n.ID] = struct{}{}
	}

	if topLead == removed {
		topLead = ""
	}

	fallbackParent := ""
	if removedParent != "" {
		if _, ok := remSet[removedParent]; ok {
			fallbackParent = removedParent
		}
	}
	if fallbackParent == "" && topLead != "" {
		if _, ok := remSet[topLead]; ok {
			fallbackParent = topLead
		}
	}

	var reattached []string
	for i := range remaining {
		if remaining[i].ReportsTo == removed {
			target := fallbackParent
			if target == remaining[i].ID {
				target = ""
			}
			remaining[i].ReportsTo = target
			reattached = append(reattached, remaining[i].ID)
		}
		if topLead == "" && remaining[i].RoleTag == RoleTagLead {
			remaining[i].RoleTag = RoleTagMember
		}
	}

	// Ensure depth <= MaxOrgDepth (3) after re-attachment.
	flattenOrgDepth(remaining, topLead)
	return remaining, reattached
}

// RebalanceOnLeadChange updates role_tag and reports_to when changing a room's top Lead
// from oldLeadID to newLeadID:
//   - newLead becomes role_tag="lead", reports_to=""
//   - oldLead (if distinct & present) becomes role_tag="sub_lead" (if it still has direct
//     reports) or "member", with reports_to=newLead
//   - any nodes exceeding depth 3 are flattened up to oldLead/newLead.
func RebalanceOnLeadChange(nodes []OrgNode, oldLeadID, newLeadID string) ([]OrgNode, []string) {
	oldLead := strings.TrimSpace(oldLeadID)
	newLead := strings.TrimSpace(newLeadID)

	out := make([]OrgNode, len(nodes))
	copy(out, nodes)
	orig := make(map[string]OrgNode, len(nodes))
	for _, n := range nodes {
		orig[n.ID] = n
	}

	// Count direct reports of oldLead excluding newLead (since newLead moves to top).
	oldLeadHasReports := false
	if oldLead != "" && oldLead != newLead {
		for _, n := range out {
			if n.ID != newLead && n.ReportsTo == oldLead {
				oldLeadHasReports = true
				break
			}
		}
	}

	for i := range out {
		switch {
		case newLead != "" && out[i].ID == newLead:
			out[i].RoleTag = RoleTagLead
			out[i].ReportsTo = ""
		case oldLead != "" && out[i].ID == oldLead && oldLead != newLead:
			if oldLeadHasReports {
				out[i].RoleTag = RoleTagSubLead
			} else {
				out[i].RoleTag = RoleTagMember
			}
			out[i].ReportsTo = newLead
		default:
			if out[i].RoleTag == RoleTagLead {
				out[i].RoleTag = RoleTagMember
			}
		}
	}

	// Flatten any chain that would exceed depth 3 (e.g. X -> S -> oldLead -> newLead).
	flattenOrgDepth(out, newLead)

	var changed []string
	for _, n := range out {
		prev := orig[n.ID]
		if prev.RoleTag != n.RoleTag || prev.ReportsTo != n.ReportsTo {
			changed = append(changed, n.ID)
		}
	}
	return out, changed
}

// flattenOrgDepth repairs any chain exceeding MaxOrgDepth (3) by attaching overly deep
// nodes directly to their depth-2 ancestor (or topLead), preserving cycle freedom.
func flattenOrgDepth(nodes []OrgNode, topLeadID string) {
	if len(nodes) == 0 {
		return
	}
	byID := make(map[string]int, len(nodes))
	for i, n := range nodes {
		byID[n.ID] = i
	}
	for i := range nodes {
		if nodes[i].ID == topLeadID {
			nodes[i].ReportsTo = ""
			continue
		}
		// Walk chain collecting path [self, parent, grandparent, ...].
		var chain []string
		visited := map[string]struct{}{nodes[i].ID: {}}
		cur := nodes[i]
		for cur.ReportsTo != "" {
			if _, seen := visited[cur.ReportsTo]; seen {
				// Break unexpected cycle cleanly.
				nodes[i].ReportsTo = topLeadID
				if nodes[i].ReportsTo == nodes[i].ID {
					nodes[i].ReportsTo = ""
				}
				chain = nil
				break
			}
			idx, ok := byID[cur.ReportsTo]
			if !ok {
				nodes[i].ReportsTo = topLeadID
				if nodes[i].ReportsTo == nodes[i].ID {
					nodes[i].ReportsTo = ""
				}
				chain = nil
				break
			}
			visited[cur.ReportsTo] = struct{}{}
			chain = append(chain, cur.ReportsTo)
			cur = nodes[idx]
		}
		if len(chain) == 0 {
			continue
		}
		root := chain[len(chain)-1]
		effectiveDepth := 1 + len(chain)
		if topLeadID != "" && root != topLeadID {
			effectiveDepth++
		}
		if effectiveDepth > MaxOrgDepth {
			// Attach to the depth-2 node (the child directly under topLead, or root if no topLead).
			target := ""
			if topLeadID != "" {
				if root == topLeadID && len(chain) >= 2 {
					target = chain[len(chain)-2]
				} else if root != topLeadID {
					target = root
				} else {
					target = topLeadID
				}
			} else if len(chain) >= 2 {
				target = chain[len(chain)-2]
			} else {
				target = root
			}
			if target == nodes[i].ID {
				target = ""
			}
			nodes[i].ReportsTo = target
		}
	}
}

// CoordinateImportedGroupOrg maps a Work Group's member hierarchy onto a target Workroom:
//   - If the room already has topLead L1 != "" and the group has default_lead_id L2 != L1
//     (and we are not replacing L1), L2 is demoted to sub_lead reporting to L1;
//   - Group members whose default_reports_to is L2 remain under L2 (depth 3);
//   - Any member that would reach depth 4 (e.g. L1 -> L2 -> S -> M) is flattened to L2;
//   - Any default_reports_to pointing to a skipped/absent member falls back to L2 or L1 or "".
func CoordinateImportedGroupOrg(
	existingMembers []protocol.WorkroomMember,
	topLeadID string,
	group StoredCoworkerGroup,
	addedMemberIDs map[string]struct{},
) map[string]OrgNode {
	topLead := strings.TrimSpace(topLeadID)
	groupLead := strings.TrimSpace(group.DefaultLeadID)

	// Determine the full set of members that will be present in the room after import.
	present := make(map[string]struct{}, len(existingMembers)+len(addedMemberIDs))
	existingByID := make(map[string]protocol.WorkroomMember, len(existingMembers))
	for _, m := range existingMembers {
		present[m.CoworkerID] = struct{}{}
		existingByID[m.CoworkerID] = m
	}
	for id := range addedMemberIDs {
		present[id] = struct{}{}
	}

	groupByID := make(map[string]StoredCoworkerGroupMember, len(group.Members))
	for _, gm := range group.Members {
		groupByID[gm.CoworkerID] = gm
	}

	demoteGroupLead := topLead != "" && groupLead != "" && groupLead != topLead
	_, groupLeadPresent := present[groupLead]

	// Resolve each newly added member's role_tag, reports_to, mandate.
	resolved := make(map[string]OrgNode, len(addedMemberIDs))
	for _, gm := range group.Members {
		if _, isAdded := addedMemberIDs[gm.CoworkerID]; !isAdded {
			continue
		}
		role, err := NormalizeRoleTag(gm.RoleTag)
		if err != nil {
			role = RoleTagMember
		}
		mandate, err := ValidateRoomMandate(gm.DefaultMandate)
		if err != nil {
			mandate = ""
		}
		rep := strings.TrimSpace(gm.DefaultReportsTo)

		if topLead != "" && gm.CoworkerID == topLead {
			role = RoleTagLead
			rep = ""
		} else if demoteGroupLead && gm.CoworkerID == groupLead {
			role = RoleTagSubLead
			rep = topLead
		} else {
			if role == RoleTagLead {
				role = RoleTagMember
			}
			// Walk up skipped ancestors inside the group if rep is not present in the room.
			visited := map[string]struct{}{gm.CoworkerID: {}}
			for rep != "" {
				if _, ok := present[rep]; ok {
					break
				}
				if _, seen := visited[rep]; seen {
					rep = ""
					break
				}
				visited[rep] = struct{}{}
				if parentGM, ok := groupByID[rep]; ok {
					rep = strings.TrimSpace(parentGM.DefaultReportsTo)
				} else {
					rep = ""
				}
			}
			if demoteGroupLead && rep == "" && groupLeadPresent && gm.CoworkerID != groupLead {
				rep = groupLead
			}
		}

		if rep == gm.CoworkerID {
			rep = ""
		}
		resolved[gm.CoworkerID] = OrgNode{
			ID:        gm.CoworkerID,
			RoleTag:   role,
			ReportsTo: rep,
			Mandate:   mandate,
		}
	}

	// Combine existing + added nodes and run flattenOrgDepth to guarantee depth <= 3.
	combined := make([]OrgNode, 0, len(existingMembers)+len(resolved))
	for _, m := range existingMembers {
		role := m.RoleTag
		if role == "" {
			if topLead != "" && m.CoworkerID == topLead {
				role = RoleTagLead
			} else {
				role = RoleTagMember
			}
		}
		combined = append(combined, OrgNode{
			ID:        m.CoworkerID,
			RoleTag:   role,
			ReportsTo: m.ReportsTo,
			Mandate:   m.RoomMandate,
		})
	}
	for _, n := range resolved {
		combined = append(combined, n)
	}
	flattenOrgDepth(combined, topLead)

	for _, n := range combined {
		if _, isAdded := addedMemberIDs[n.ID]; isAdded {
			resolved[n.ID] = n
		}
	}
	return resolved
}

// UpdateWorkroomOrg atomically updates a Workroom's top Lead, Charter, and member
// reporting hierarchy / mandates, validating all 5 org-tree invariants in a single
// SQLite transaction. Emits 1 merged org_updated system_notice and optionally wakes
// ONLY the Room Lead for a gentle double-check (without charging autonomous turns).
func (m *Manager) UpdateWorkroomOrg(_ context.Context, req protocol.UpdateWorkroomOrgRequest) (*protocol.UpdateWorkroomOrgResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if err := ValidateRoomID(req.RoomID); err != nil {
		return nil, err
	}

	m.groupSyncMu.Lock()
	room, err := m.store.GetWorkroom(req.RoomID)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		m.groupSyncMu.Unlock()
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, req.RoomID)
	}

	nextCharter := room.Charter
	charterUpdated := false
	if req.Charter != nil {
		validatedCharter, cerr := ValidateGroupCharter(*req.Charter)
		if cerr != nil {
			m.groupSyncMu.Unlock()
			return nil, cerr
		}
		if validatedCharter != room.Charter {
			nextCharter = validatedCharter
			charterUpdated = true
		}
	}

	// Build working copy of current member OrgNodes (normalizing legacy rows where
	// top lead's DB role_tag defaulted to "member" prior to Phase B migration).
	nodes := make([]OrgNode, len(room.Members))
	idxByID := make(map[string]int, len(room.Members))
	origByID := make(map[string]OrgNode, len(room.Members))
	for i, mem := range room.Members {
		role := mem.RoleTag
		if room.LeadCoworkerID != "" && mem.CoworkerID == room.LeadCoworkerID {
			role = RoleTagLead
		} else if role == "" {
			role = RoleTagMember
		}
		n := OrgNode{
			ID:        mem.CoworkerID,
			RoleTag:   role,
			ReportsTo: mem.ReportsTo,
			Mandate:   mem.RoomMandate,
		}
		nodes[i] = n
		idxByID[mem.CoworkerID] = i
		origByID[mem.CoworkerID] = n
	}

	nextLead := room.LeadCoworkerID
	leadChanged := false
	if req.LeadCoworkerID != nil {
		candLead := strings.TrimSpace(*req.LeadCoworkerID)
		if candLead != "" {
			if _, ok := idxByID[candLead]; !ok {
				m.groupSyncMu.Unlock()
				return nil, fmt.Errorf("%w: lead_coworker_id %q is not a member of workroom %q", ErrNotFound, candLead, room.ID)
			}
		}
		if candLead != room.LeadCoworkerID {
			nodes, _ = RebalanceOnLeadChange(nodes, room.LeadCoworkerID, candLead)
			nextLead = candLead
			leadChanged = true
		}
	}

	// Apply explicit per-member patches.
	for _, p := range req.Members {
		cid := strings.TrimSpace(p.CoworkerID)
		idx, ok := idxByID[cid]
		if !ok {
			m.groupSyncMu.Unlock()
			return nil, fmt.Errorf("%w: member %q is not in workroom %q", ErrNotFound, p.CoworkerID, room.ID)
		}
		if p.RoleTag != nil {
			normRole, rerr := NormalizeRoleTag(*p.RoleTag)
			if rerr != nil {
				m.groupSyncMu.Unlock()
				return nil, rerr
			}
			nodes[idx].RoleTag = normRole
		}
		if p.ReportsTo != nil {
			nodes[idx].ReportsTo = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(*p.ReportsTo), "@"))
		}
		if p.RoomMandate != nil {
			normMandate, merr := ValidateRoomMandate(*p.RoomMandate)
			if merr != nil {
				m.groupSyncMu.Unlock()
				return nil, merr
			}
			nodes[idx].Mandate = normMandate
		}
	}

	validatedNodes, err := ValidateOrgTree(nodes, nextLead)
	if err != nil {
		m.groupSyncMu.Unlock()
		return nil, err
	}

	updatedMembers := make([]string, 0)
	for _, n := range validatedNodes {
		prev := origByID[n.ID]
		if prev.RoleTag != n.RoleTag || prev.ReportsTo != n.ReportsTo || prev.Mandate != n.Mandate {
			updatedMembers = append(updatedMembers, n.ID)
		}
	}
	sort.Strings(updatedMembers)

	hasSubstantiveChange := charterUpdated || leadChanged || len(updatedMembers) > 0
	if hasSubstantiveChange {
		if err := m.store.ApplyWorkroomOrgTx(room.ID, nextLead, nextCharter, validatedNodes); err != nil {
			m.groupSyncMu.Unlock()
			return nil, err
		}
		m.refreshActiveRoomLeadCache(room.ID)
		meta := protocol.WorkroomMessageMeta{
			RosterEventKind: RosterEventKindOrgUpdated,
			UpdatedMembers:  updatedMembers,
			CharterUpdated:  charterUpdated,
		}
		if leadChanged {
			meta.LeadCoworkerID = nextLead
		}
		m.recordRosterChangeAndNotify(room.ID, RosterEventKindOrgUpdated, meta, req.NotifyLeadDoubleCheck)
	}

	updatedRoom, err := m.store.GetWorkroom(room.ID)
	m.groupSyncMu.Unlock()
	if err != nil {
		return nil, err
	}
	if hasSubstantiveChange {
		m.emitWorkroomUpdated(updatedRoom)
	}
	return &protocol.UpdateWorkroomOrgResponse{
		OK:       true,
		Workroom: updatedRoom,
	}, nil
}
