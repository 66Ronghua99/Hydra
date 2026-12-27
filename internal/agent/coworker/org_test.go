package coworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func strPtr(s string) *string { return &s }

func TestOrgHierarchy_FiveInvariantsAndValidation(t *testing.T) {
	// 1. Valid 3-level tree: Lead (1) -> Sub-Lead (2) -> Member (3), plus Assistant (2) under Lead.
	valid, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead, Mandate: "Coordinate architecture"},
		{ID: "sub1", RoleTag: RoleTagSubLead, ReportsTo: "lead", Mandate: "Own backend"},
		{ID: "asst", RoleTag: RoleTagAssistant, ReportsTo: "lead", Mandate: "Track PRs"},
		{ID: "dev1", RoleTag: RoleTagMember, ReportsTo: "sub1", Mandate: "Implement APIs"},
	}, "lead")
	if err != nil {
		t.Fatalf("expected valid 3-level tree to pass, got %v", err)
	}
	if len(valid) != 4 || valid[0].RoleTag != RoleTagLead || valid[3].ReportsTo != "sub1" {
		t.Fatalf("unexpected validated org tree: %+v", valid)
	}

	// 2. Reject double lead.
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead},
		{ID: "lead2", RoleTag: RoleTagLead},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for double lead, got %v", err)
	}

	// 3. Reject role_tag="lead" when topLeadID == "".
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "a", RoleTag: RoleTagLead},
	}, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for lead role without topLeadID, got %v", err)
	}

	// 4. Reject top Lead with non-empty reports_to.
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead, ReportsTo: "dev"},
		{ID: "dev", RoleTag: RoleTagMember},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for top lead with reports_to, got %v", err)
	}

	// 5. Reject self-reference (A -> A).
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead},
		{ID: "a", RoleTag: RoleTagMember, ReportsTo: "a"},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for self-reference, got %v", err)
	}

	// 6. Reject 2-node cycle (A -> B -> A).
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead},
		{ID: "a", RoleTag: RoleTagSubLead, ReportsTo: "b"},
		{ID: "b", RoleTag: RoleTagSubLead, ReportsTo: "a"},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 2-node cycle, got %v", err)
	}

	// 7. Reject 3-node cycle (A -> B -> C -> A).
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "a", RoleTag: RoleTagMember, ReportsTo: "b"},
		{ID: "b", RoleTag: RoleTagMember, ReportsTo: "c"},
		{ID: "c", RoleTag: RoleTagMember, ReportsTo: "a"},
	}, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 3-node cycle, got %v", err)
	}

	// 8. Reject depth-4 chain: L (1) -> S1 (2) -> S2 (3) -> M (4).
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead},
		{ID: "s1", RoleTag: RoleTagSubLead, ReportsTo: "lead"},
		{ID: "s2", RoleTag: RoleTagSubLead, ReportsTo: "s1"},
		{ID: "m1", RoleTag: RoleTagMember, ReportsTo: "s2"},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for depth-4 chain, got %v", err)
	}

	// 9. Reject unknown reports_to target.
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead},
		{ID: "m1", RoleTag: RoleTagMember, ReportsTo: "ghost"},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unknown target, got %v", err)
	}

	// 10. Reject >1024 B mandate and NUL bytes.
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead, Mandate: strings.Repeat("x", MaxRoomMandateBytes+1)},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >1024B mandate, got %v", err)
	}
	if _, err := ValidateOrgTree([]OrgNode{
		{ID: "lead", RoleTag: RoleTagLead, Mandate: "bad\x00mandate"},
	}, "lead"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for NUL byte in mandate, got %v", err)
	}
}

func TestOrgHierarchy_MiddleNodeRemovalReattachAndLeadSwap(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	for _, id := range []string{"lead", "sub1", "dev1", "dev2", "newlead"} {
		env.createCoworker(t, "", id, strings.ToUpper(id), true)
	}

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Reattach Room",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead", RoleTag: RoleTagLead},
			{CoworkerID: "sub1", RoleTag: RoleTagSubLead, ReportsTo: "lead"},
			{CoworkerID: "dev1", RoleTag: RoleTagMember, ReportsTo: "sub1"},
			{CoworkerID: "dev2", RoleTag: RoleTagMember, ReportsTo: "sub1"},
			{CoworkerID: "newlead", RoleTag: RoleTagMember, ReportsTo: "lead"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Remove middle node `sub1` -> `dev1` and `dev2` MUST atomically re-attach to `lead`,
	// and workroom_roster_events records UpdatedMembers=[dev1, dev2].
	notifyFalse := false
	remRes, err := env.mgr.RemoveWorkroomMember(ctx, protocol.RemoveWorkroomMemberRequest{
		RoomID:     roomID,
		CoworkerID: "sub1",
		NotifyLead: &notifyFalse,
	})
	if err != nil {
		t.Fatalf("RemoveWorkroomMember(sub1): %v", err)
	}
	for _, mem := range remRes.Workroom.Members {
		if mem.CoworkerID == "dev1" || mem.CoworkerID == "dev2" {
			if mem.ReportsTo != "lead" {
				t.Fatalf("expected %s re-attached to lead after removing sub1, got reports_to=%q", mem.CoworkerID, mem.ReportsTo)
			}
		}
	}
	events, _, err := env.store.ListRosterEventsAfter(roomID, 1, remRes.Workroom.RosterRev)
	if err != nil || len(events) == 0 || len(events[len(events)-1].Payload.UpdatedMembers) != 2 {
		t.Fatalf("expected roster event recording 2 re-attached subordinates, got events=%+v err=%v", events, err)
	}

	// Swap top Lead from `lead` to `newlead` -> `lead` becomes sub_lead reporting to `newlead`,
	// and `dev1`/`dev2` remain valid at depth 3 (newlead -> lead -> dev1/dev2).
	swapRes, err := env.mgr.SetWorkroomLead(ctx, protocol.SetWorkroomLeadRequest{
		RoomID:         roomID,
		LeadCoworkerID: "newlead",
	})
	if err != nil {
		t.Fatalf("SetWorkroomLead(newlead): %v", err)
	}
	byID := map[string]protocol.WorkroomMember{}
	for _, m := range swapRes.Workroom.Members {
		byID[m.CoworkerID] = m
	}
	if byID["newlead"].RoleTag != RoleTagLead || byID["newlead"].ReportsTo != "" {
		t.Fatalf("expected newlead to be top lead with empty reports_to, got %+v", byID["newlead"])
	}
	if byID["lead"].RoleTag != RoleTagSubLead || byID["lead"].ReportsTo != "newlead" {
		t.Fatalf("expected old lead demoted to sub_lead reporting to newlead, got %+v", byID["lead"])
	}
	if byID["dev1"].ReportsTo != "lead" || byID["dev2"].ReportsTo != "lead" {
		t.Fatalf("expected dev1/dev2 to remain at depth 3 under demoted sub_lead, got dev1=%+v dev2=%+v", byID["dev1"], byID["dev2"])
	}
}

func TestOrgHierarchy_MultiGroupMergeDemotesSecondaryLead(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	for _, id := range []string{"l1", "a1", "l2", "s2", "d2"} {
		env.createCoworker(t, "", id, strings.ToUpper(id), true)
	}

	// Group 1 with lead l1.
	g1, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Platform",
		DefaultLeadID: "l1",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "l1", RoleTag: RoleTagLead, DefaultAccess: "rw"},
			{CoworkerID: "a1", RoleTag: RoleTagAssistant, DefaultReportsTo: "l1", DefaultAccess: "ro"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup g1: %v", err)
	}

	// Group 2 with lead l2 -> sub_lead s2 -> member d2 (3 levels inside Group 2).
	g2, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Frontend",
		DefaultLeadID: "l2",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "l2", RoleTag: RoleTagLead, DefaultAccess: "rw", DefaultMandate: "Lead frontend track"},
			{CoworkerID: "s2", RoleTag: RoleTagSubLead, DefaultReportsTo: "l2", DefaultAccess: "rw"},
			{CoworkerID: "d2", RoleTag: RoleTagMember, DefaultReportsTo: "s2", DefaultAccess: "rw"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup g2: %v", err)
	}

	// CreateWorkroom merging both groups with explicit LeadCoworkerID = "l1":
	// - l1 stays top Lead (depth 1)
	// - l2 is automatically demoted to sub_lead reporting to l1 (depth 2)
	// - s2 stays under l2 (depth 3)
	// - d2 (which would be depth 4: l1 -> l2 -> s2 -> d2) is automatically flattened to l2 (depth 3)!
	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Multi-Group Room",
		LeadCoworkerID: "l1",
		LinkedGroups: []protocol.WorkroomLinkedGroupSpec{
			{GroupID: g1.Group.ID, SyncMode: GroupSyncModeManual},
			{GroupID: g2.Group.ID, SyncMode: GroupSyncModeManual},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom multi-group: %v", err)
	}
	byID := map[string]protocol.WorkroomMember{}
	for _, m := range roomRes.Workroom.Members {
		byID[m.CoworkerID] = m
	}
	if byID["l1"].RoleTag != RoleTagLead || byID["l1"].ReportsTo != "" {
		t.Fatalf("unexpected l1: %+v", byID["l1"])
	}
	if byID["l2"].RoleTag != RoleTagSubLead || byID["l2"].ReportsTo != "l1" || byID["l2"].RoomMandate != "Lead frontend track" {
		t.Fatalf("expected l2 demoted to sub_lead under l1 with mandate preserved, got %+v", byID["l2"])
	}
	if byID["s2"].ReportsTo != "l2" {
		t.Fatalf("expected s2 reporting to l2 (depth 3), got %+v", byID["s2"])
	}
	if byID["d2"].ReportsTo != "l2" {
		t.Fatalf("expected d2 flattened to l2 to maintain depth <= 3, got %+v", byID["d2"])
	}
}

func TestOrgHierarchy_UpdateWorkroomOrgDoubleCheckAndRosterDelta(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	for _, id := range []string{"lead", "sub", "dev"} {
		env.createCoworker(t, "", id, strings.ToUpper(id), true)
	}
	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Org Update Room",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "sub"},
			{CoworkerID: "dev"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Bootstrap `dev` so dev has an active session with seen_roster_rev = 1.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Bootstrap dev",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage bootstrap dev: %v", err)
	}
	bootCall := env.rt.WaitForCall(t, 3*time.Second)
	devKey := runtime.SessionKey{AgentType: bootCall.AgentType, SessionID: bootCall.SessionID}
	waitUntil(t, 2*time.Second, "dev bootstrapped rev 1", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SessionID == bootCall.SessionID && m.SeenRosterRev == 1
	})
	if _, err := env.mgr.SendFromCoworker(ctx, roomID, "dev", []string{"owner"}, MessageKindMessage, "Bootstrapped", 0); err != nil {
		t.Fatalf("SendFromCoworker(dev->owner): %v", err)
	}
	env.rt.EmitTurnFinished(devKey, nil)
	waitUntil(t, 2*time.Second, "dev idle", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.Status == MemberStatusIdle
	})

	// Apply UpdateWorkroomOrg with Charter + hierarchy + mandate + NotifyLeadDoubleCheck=true.
	updRes, err := env.mgr.UpdateWorkroomOrg(ctx, protocol.UpdateWorkroomOrgRequest{
		RoomID:  roomID,
		Charter: strPtr("All changes require unit tests."),
		Members: []protocol.WorkroomMemberOrgPatch{
			{CoworkerID: "sub", RoleTag: strPtr(RoleTagSubLead), ReportsTo: strPtr("lead"), RoomMandate: strPtr("Lead Go backend")},
			{CoworkerID: "dev", RoleTag: strPtr(RoleTagMember), ReportsTo: strPtr("sub"), RoomMandate: strPtr("Implement handlers")},
		},
		NotifyLeadDoubleCheck: true,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroomOrg: %v", err)
	}
	if updRes.Workroom.RosterRev != 2 || updRes.Workroom.Charter != "All changes require unit tests." {
		t.Fatalf("unexpected updated workroom: rev=%d charter=%q", updRes.Workroom.RosterRev, updRes.Workroom.Charter)
	}

	// Lead MUST be woken gently for double-check WITHOUT charging autonomous_turns_since_owner.
	leadCall := env.rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(leadCall.Prompt, "double-check") || !strings.Contains(leadCall.Prompt, "charter updated") {
		t.Fatalf("expected Lead double-check prompt, got:\n%s", leadCall.Prompt)
	}
	leadKey := runtime.SessionKey{AgentType: leadCall.AgentType, SessionID: leadCall.SessionID}
	waitUntil(t, 2*time.Second, "lead session recorded", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "lead")
		return err == nil && m.SessionID == leadCall.SessionID
	})
	if _, err := env.mgr.SendFromCoworker(ctx, roomID, "lead", []string{"owner"}, MessageKindMessage, "Org looks good!", 0); err != nil {
		t.Fatalf("SendFromCoworker(lead->owner): %v", err)
	}
	env.rt.EmitTurnFinished(leadKey, nil)
	time.Sleep(80 * time.Millisecond)

	if env.rt.CallCount() != 2 {
		t.Fatalf("expected exactly 2 calls (dev bootstrap + Lead double-check), got %d", env.rt.CallCount())
	}
	gotRoom, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomID})
	if err != nil {
		t.Fatalf("GetWorkroom: %v", err)
	}
	if gotRoom.Workroom.AutonomousTurnsSinceOwner != 0 {
		t.Fatalf("Lead double-check must NOT charge autonomous_turns_since_owner, got %d", gotRoom.Workroom.AutonomousTurnsSinceOwner)
	}
	foundNotice := false
	for _, msg := range gotRoom.Messages {
		if msg.Kind == MessageKindSystemNotice && msg.Meta != nil && msg.Meta.RosterEventKind == RosterEventKindOrgUpdated {
			foundNotice = true
			if !msg.Meta.CharterUpdated || len(msg.Meta.UpdatedMembers) != 2 {
				t.Fatalf("unexpected org_updated meta: %+v", msg.Meta)
			}
		}
	}
	if !foundNotice {
		t.Fatalf("expected 1 merged org_updated system_notice")
	}

	// Next message to already-bootstrapped `dev` MUST carry [Workroom Org Update (rev 1 -> 2)]
	// with dev's updated reporting line & mandate, and advance seen_roster_rev to 2!
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"dev"},
		BodyMD:     "Start implementing handlers",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage to dev: %v", err)
	}
	devDeltaCall := env.rt.WaitForCall(t, 3*time.Second)
	for _, want := range []string{"[Workroom Org Update (rev 1 -> 2)]", "Workroom Charter was updated", "@dev [member] -> @sub", "Implement handlers"} {
		if !strings.Contains(devDeltaCall.Prompt, want) {
			t.Fatalf("dev delta prompt missing %q:\n%s", want, devDeltaCall.Prompt)
		}
	}
	waitUntil(t, 2*time.Second, "dev seen_roster_rev advanced to 2", func() bool {
		m, err := env.store.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SeenRosterRev == 2
	})
	_ = env.mgr.MarkCoworkerIdle(roomID, "dev")
	env.rt.EmitTurnFinished(devKey, nil)
}

func TestOrgHierarchy_HierarchicalAddressingAndAllGate(t *testing.T) {
	// Structured room: lead -> sub1 -> dev1; lead -> asst; legacy (reports_to == "").
	structuredRoom := protocol.WorkroomSummary{
		ID:             "rm-hier",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "lead", RoleTag: RoleTagLead},
			{CoworkerID: "sub1", RoleTag: RoleTagSubLead, ReportsTo: "lead"},
			{CoworkerID: "dev1", RoleTag: RoleTagMember, ReportsTo: "sub1"},
			{CoworkerID: "asst", RoleTag: RoleTagAssistant, ReportsTo: "lead"},
			{CoworkerID: "legacy", RoleTag: RoleTagMember, ReportsTo: ""},
		},
	}

	// 1. @manager routing
	got, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "dev1", []string{"@manager"})
	if err != nil || len(got) != 1 || got[0] != "sub1" {
		t.Fatalf("dev1 @manager = (%v, %v), want [sub1]", got, err)
	}
	// Member with empty reports_to falls back to @lead.
	got, err = normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "legacy", []string{"@manager"})
	if err != nil || len(got) != 1 || got[0] != "lead" {
		t.Fatalf("legacy @manager = (%v, %v), want [lead]", got, err)
	}
	// Top Lead sending @manager rejected with guidance to use @owner.
	if _, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "lead", []string{"@manager"}); !errors.Is(err, ErrInvalidInput) || !strings.Contains(err.Error(), "@owner") {
		t.Fatalf("expected top Lead @manager rejected pointing to @owner, got %v", err)
	}
	// Owner using @manager rejected.
	if _, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeOwner, "owner", []string{"@manager"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected Owner @manager rejected, got %v", err)
	}

	// 2. @reports routing
	// sub1's @reports -> [dev1] ONLY.
	got, err = normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "sub1", []string{"@reports"})
	if err != nil || len(got) != 1 || got[0] != "dev1" {
		t.Fatalf("sub1 @reports = (%v, %v), want [dev1]", got, err)
	}
	// top Lead's @reports -> [sub1, asst, legacy] (backward-compat includes unassigned legacy, EXCLUDES dev1 under sub1!).
	got, err = normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "lead", []string{"@reports"})
	if err != nil || strings.Join(got, ",") != "sub1,asst,legacy" {
		t.Fatalf("lead @reports = (%v, %v), want [sub1 asst legacy]", got, err)
	}
	// Leaf member with no direct reports -> rejected (never silent no-op).
	if _, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "dev1", []string{"@reports"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected dev1 @reports rejected, got %v", err)
	}

	// 3. @all gate in structured room (<= 6 members, has non-empty reports_to):
	// Non-Lead rejected; top Lead & Owner & Schedule allowed.
	if _, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "dev1", []string{"@all"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected non-Lead @all rejected in structured room, got %v", err)
	}
	if _, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "sub1", []string{"@all"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected sub_lead @all rejected in structured room, got %v", err)
	}
	if got, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeCoworker, "lead", []string{"@all"}); err != nil || len(got) != 1 || got[0] != "@all" {
		t.Fatalf("expected top Lead @all allowed, got (%v, %v)", got, err)
	}
	if got, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeOwner, "owner", []string{"@all"}); err != nil || len(got) != 1 || got[0] != "@all" {
		t.Fatalf("expected Owner @all allowed, got (%v, %v)", got, err)
	}
	if got, err := normalizeAndValidateRecipients(structuredRoom, SenderTypeSchedule, "sch-1", []string{"@all"}); err != nil || len(got) != 1 || got[0] != "@all" {
		t.Fatalf("expected Schedule @all allowed, got (%v, %v)", got, err)
	}

	// 4. Large flat room (>6 members with Lead, no reports_to): non-Lead @all rejected!
	largeRoom := protocol.WorkroomSummary{
		ID:             "rm-large",
		LeadCoworkerID: "m0",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "m0", RoleTag: RoleTagLead},
			{CoworkerID: "m1"}, {CoworkerID: "m2"}, {CoworkerID: "m3"},
			{CoworkerID: "m4"}, {CoworkerID: "m5"}, {CoworkerID: "m6"},
		},
	}
	if _, err := normalizeAndValidateRecipients(largeRoom, SenderTypeCoworker, "m1", []string{"@all"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected non-Lead @all rejected in 7-member room with Lead, got %v", err)
	}

	// 5. Small flat room (<=6 members, no reports_to) & Lead-less room: backward-compatible @all allowed!
	smallFlatRoom := protocol.WorkroomSummary{
		ID:             "rm-small",
		LeadCoworkerID: "lead",
		Members:        []protocol.WorkroomMember{{CoworkerID: "lead"}, {CoworkerID: "dev"}},
	}
	if got, err := normalizeAndValidateRecipients(smallFlatRoom, SenderTypeCoworker, "dev", []string{"@all"}); err != nil || len(got) != 1 || got[0] != "@all" {
		t.Fatalf("expected small flat room dev @all allowed for backward compat, got (%v, %v)", got, err)
	}
	noLeadLargeRoom := protocol.WorkroomSummary{
		ID: "rm-nolead",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "m1"}, {CoworkerID: "m2"}, {CoworkerID: "m3"}, {CoworkerID: "m4"},
			{CoworkerID: "m5"}, {CoworkerID: "m6"}, {CoworkerID: "m7"},
		},
	}
	if got, err := normalizeAndValidateRecipients(noLeadLargeRoom, SenderTypeCoworker, "m1", []string{"@all"}); err != nil || len(got) != 1 || got[0] != "@all" {
		t.Fatalf("expected Lead-less room @all allowed, got (%v, %v)", got, err)
	}
}

func TestOrgHierarchy_ConcurrencyGatePriorityAndDrain(t *testing.T) {
	tmp := t.TempDir()
	globalDir := filepath.Join(tmp, ".hydra")
	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:   "m-gate",
		MachineName: "devbox",
		OwnerPubKey: crypto.EncodePublicKey(ownerPub),
		Mode:        config.ModeControl,
		EnabledCLIs: []string{"codex"},
	}
	g, err := guard.New(cfg, filepath.Join(tmp, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	st, err := OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	roster := NewRoster(globalDir, st, g.FSPolicy())
	rt := newMockRuntimeBridge()

	// Track peak concurrent in-flight runtime sessions & exact start order.
	var (
		curActive  atomic.Int32
		peakActive atomic.Int32
		orderMu    sync.Mutex
		startOrder []string
		sessionMap = make(map[string]runtime.SessionKey)
	)
	rt.onCreateSession = func(key runtime.SessionKey) {
		n := curActive.Add(1)
		for {
			prev := peakActive.Load()
			if n <= prev || peakActive.CompareAndSwap(prev, n) {
				break
			}
		}
	}

	mgr, err := NewManager(ManagerConfig{
		MachineID:                "m-gate",
		GlobalDir:                globalDir,
		Store:                    st,
		Roster:                   roster,
		Guard:                    g,
		Runtime:                  rt,
		MaxConcurrentMemberTurns: 4,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)

	ctx := context.Background()
	// Create 12 members: 8 ordinary members first (m1..m8), then asst, sub1, sub2, lead last
	// so joined_at order is OPPOSITE to priority order!
	memberSpecs := []protocol.WorkroomMemberInviteSpec{}
	for i := 1; i <= 8; i++ {
		id := fmt.Sprintf("m%d", i)
		_, _ = mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID: id, Name: id, Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"}, SoulMD: "# " + id,
		})
		memberSpecs = append(memberSpecs, protocol.WorkroomMemberInviteSpec{CoworkerID: id, RoleTag: RoleTagMember, ReportsTo: "sub1"})
	}
	for _, spec := range []struct {
		id   string
		role string
		rep  string
	}{
		{"asst", RoleTagAssistant, "lead"},
		{"sub1", RoleTagSubLead, "lead"},
		{"sub2", RoleTagSubLead, "lead"},
		{"lead", RoleTagLead, ""},
	} {
		_, _ = mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID: spec.id, Name: spec.id, Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"}, SoulMD: "# " + spec.id,
		})
		memberSpecs = append(memberSpecs, protocol.WorkroomMemberInviteSpec{
			CoworkerID: spec.id, RoleTag: spec.role, ReportsTo: spec.rep,
		})
	}

	roomRes, err := mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "12-Member Gate Room",
		LeadCoworkerID: "lead",
		Members:        memberSpecs,
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Owner broadcasts @all -> wakes all 12 members through the MaxConcurrentMemberTurns=4 gate!
	if _, err := mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"@all"},
		BodyMD:     "Kick off parallel work",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage @all: %v", err)
	}

	extractCoworkerID := func(prompt string) string {
		marker := "(`@"
		idx := strings.Index(prompt, marker)
		if idx < 0 {
			return ""
		}
		rest := prompt[idx+len(marker):]
		end := strings.Index(rest, "`)")
		if end < 0 {
			return ""
		}
		return rest[:end]
	}

	// First wave MUST be strictly 4 calls: {lead, sub1, sub2, asst} (highest priorities!),
	// while the 8 ordinary members remain queued!
	wave1 := make(map[string]runtime.SessionKey)
	for i := 0; i < 4; i++ {
		call := rt.WaitForCall(t, 3*time.Second)
		cid := extractCoworkerID(call.Prompt)
		key := runtime.SessionKey{AgentType: call.AgentType, SessionID: call.SessionID}
		wave1[cid] = key
		orderMu.Lock()
		startOrder = append(startOrder, cid)
		sessionMap[cid] = key
		orderMu.Unlock()
	}
	time.Sleep(120 * time.Millisecond)
	if rt.CallCount() != 4 {
		t.Fatalf("concurrency gate violated: expected strictly 4 active calls initially, got %d", rt.CallCount())
	}
	for _, mustBeFirst := range []string{"lead", "sub1", "sub2", "asst"} {
		if _, ok := wave1[mustBeFirst]; !ok {
			t.Fatalf("expected high-priority %q in wave 1, got wave1=%v", mustBeFirst, wave1)
		}
	}

	// Finish wave 1 one by one and drain remaining 8 members (verifying peakActive <= 4 throughout!).
	finishMember := func(cid string, key runtime.SessionKey) {
		waitUntil(t, 2*time.Second, cid+" session recorded", func() bool {
			m, err := st.GetWorkroomMember(roomID, cid)
			return err == nil && m.SessionID == key.SessionID
		})
		curActive.Add(-1)
		if _, err := mgr.SendFromCoworker(ctx, roomID, cid, []string{"owner"}, MessageKindMessage, "done", 0); err != nil {
			t.Fatalf("SendFromCoworker(%s): %v", cid, err)
		}
		rt.EmitTurnFinished(key, nil)
	}

	// Also verify IsActiveLeadSession returns true for lead's session and false for sub1!
	waitUntil(t, 2*time.Second, "lead session indexed", func() bool {
		return mgr.IsActiveLeadSession(wave1["lead"].AgentType, wave1["lead"].SessionID)
	})
	if mgr.IsActiveLeadSession(wave1["sub1"].AgentType, wave1["sub1"].SessionID) {
		t.Fatalf("IsActiveLeadSession must be false for non-Lead sub1")
	}

	for cid, key := range wave1 {
		finishMember(cid, key)
	}

	// Drain remaining 8 members (waves 2 & 3).
	for remaining := 8; remaining > 0; {
		batch := 4
		if remaining < batch {
			batch = remaining
		}
		curWave := make(map[string]runtime.SessionKey, batch)
		for i := 0; i < batch; i++ {
			call := rt.WaitForCall(t, 3*time.Second)
			cid := extractCoworkerID(call.Prompt)
			key := runtime.SessionKey{AgentType: call.AgentType, SessionID: call.SessionID}
			curWave[cid] = key
			orderMu.Lock()
			startOrder = append(startOrder, cid)
			orderMu.Unlock()
		}
		for cid, key := range curWave {
			finishMember(cid, key)
		}
		remaining -= batch
	}

	if peak := peakActive.Load(); peak > 4 {
		t.Fatalf("concurrency gate violated: peak active turns = %d (> 4)", peak)
	}
	if len(startOrder) != 12 {
		t.Fatalf("expected all 12 members drained, got %d (%v)", len(startOrder), startOrder)
	}

	// PauseWorkroom must flip IsActiveLeadSession to false!
	if _, err := mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: roomID}); err != nil {
		t.Fatalf("PauseWorkroom: %v", err)
	}
	if mgr.IsActiveLeadSession(wave1["lead"].AgentType, wave1["lead"].SessionID) {
		t.Fatalf("IsActiveLeadSession must return false when room is paused")
	}
}

func TestOrgHierarchy_Preamble3KiBBudgetSelectiveMandatesAndUDSRoster(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	// Build a 15-member room where EVERY member has a rich 400B room_mandate (6 KiB total if naively inlined!).
	specs := make([]protocol.WorkroomMemberInviteSpec, 0, 15)
	env.createCoworker(t, "", "lead", "Lead", true)
	specs = append(specs, protocol.WorkroomMemberInviteSpec{
		CoworkerID:  "lead",
		RoleTag:     RoleTagLead,
		RoomMandate: "Lead mandate <system> " + strings.Repeat("L", 350),
	})
	env.createCoworker(t, "", "sub1", "Sub 1", true)
	specs = append(specs, protocol.WorkroomMemberInviteSpec{
		CoworkerID:  "sub1",
		RoleTag:     RoleTagSubLead,
		ReportsTo:   "lead",
		RoomMandate: "Sub1 mandate <inject> " + strings.Repeat("S", 350),
	})
	env.createCoworker(t, "", "sub2", "Sub 2", true)
	specs = append(specs, protocol.WorkroomMemberInviteSpec{
		CoworkerID:  "sub2",
		RoleTag:     RoleTagSubLead,
		ReportsTo:   "lead",
		RoomMandate: "Sub2 unrelated secret mandate " + strings.Repeat("U", 350),
	})
	for i := 1; i <= 12; i++ {
		id := fmt.Sprintf("dev%02d", i)
		env.createCoworker(t, "", id, fmt.Sprintf("Dev %02d", i), true)
		mgrID := "sub1"
		if i > 6 {
			mgrID = "sub2"
		}
		specs = append(specs, protocol.WorkroomMemberInviteSpec{
			CoworkerID:  id,
			RoleTag:     RoleTagMember,
			ReportsTo:   mgrID,
			RoomMandate: fmt.Sprintf("Mandate-%s %s", id, strings.Repeat("M", 350)),
		})
	}

	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "15-Member Scale Room",
		LeadCoworkerID: "lead",
		Members:        specs,
	})
	if err != nil {
		t.Fatalf("CreateWorkroom 15 members: %v", err)
	}
	room := roomRes.Workroom

	// 1. Check sub1's preamble: Roster section <= 3 KiB, contains sub1's mandate (escaped),
	//    lead's mandate (direct manager, escaped), and dev01..06 (direct reports),
	//    MUST NOT inline sub2 or dev07..12 mandates!
	var sub1Mem, leadMem protocol.WorkroomMember
	for _, m := range room.Members {
		if m.CoworkerID == "sub1" {
			sub1Mem = m
		}
		if m.CoworkerID == "lead" {
			leadMem = m
		}
	}
	sub1Preamble := BuildBootstrapPreamble(BootstrapPreambleInput{
		Room:     room,
		Member:   sub1Mem,
		HydraBin: "hydra",
	})
	rosterStart := strings.Index(sub1Preamble, "## Workroom Roster")
	wsStart := strings.Index(sub1Preamble, "## Mounted Workspaces")
	if rosterStart < 0 || wsStart <= rosterStart {
		t.Fatalf("missing Workroom Roster or Mounted Workspaces sections")
	}
	rosterSection := sub1Preamble[rosterStart:wsStart]
	if len(rosterSection) > MaxInlineRosterBytes {
		t.Fatalf("Workroom Roster section exceeded 3 KiB cap: got %d bytes (max %d)", len(rosterSection), MaxInlineRosterBytes)
	}
	if !strings.Contains(rosterSection, "Authority Precedence") {
		t.Fatalf("roster section missing Authority Precedence notice:\n%s", rosterSection)
	}
	if strings.Contains(rosterSection, "<system>") || strings.Contains(rosterSection, "<inject>") {
		t.Fatalf("roster section failed to escape angle brackets in mandates:\n%s", rosterSection)
	}
	if !strings.Contains(rosterSection, "&lt;inject&gt;") {
		t.Fatalf("expected escaped sub1 mandate in roster section:\n%s", rosterSection)
	}
	if strings.Contains(rosterSection, "Sub2 unrelated secret mandate") || strings.Contains(rosterSection, "Mandate-dev07") {
		t.Fatalf("unrelated peer mandates MUST NOT be inlined for sub1:\n%s", rosterSection)
	}

	// 2. Check Lead's preamble includes delegation guidance & @manager/@reports/@all protocol.
	leadPreamble := BuildBootstrapPreamble(BootstrapPreambleInput{
		Room:     room,
		Member:   leadMem,
		HydraBin: "hydra",
	})
	for _, want := range []string{"Delegate track execution to `sub_lead`s", "@manager", "@reports", "@all"} {
		if !strings.Contains(leadPreamble, want) {
			t.Fatalf("lead preamble missing %q", want)
		}
	}

	// 3. UDS /v1/coworker/roster returns role_tag, reports_to, room_mandate strictly read-only.
	roomToken, err := env.store.GetWorkroomToken(room.ID)
	if err != nil {
		t.Fatalf("GetWorkroomToken: %v", err)
	}
	srv := NewUDSServer(filepath.Join(t.TempDir(), "cw.sock"), env.mgr)
	req := httptest.NewRequest(http.MethodPost, "/v1/coworker/roster", strings.NewReader(`{}`))
	req.Header.Set(HeaderRoomID, room.ID)
	req.Header.Set(HeaderCoworkerID, "sub1")
	req.Header.Set(HeaderRoomToken, DeriveMemberToken(roomToken, "sub1"))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("UDS roster status=%d body=%s", rec.Code, rec.Body.String())
	}
	var udsResp struct {
		OK      bool               `json:"ok"`
		Members []RosterMemberView `json:"members"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &udsResp); err != nil {
		t.Fatalf("unmarshal UDS roster: %v", err)
	}
	if !udsResp.OK || len(udsResp.Members) != 15 {
		t.Fatalf("unexpected UDS roster count: %+v", udsResp)
	}
	foundSub1 := false
	for _, m := range udsResp.Members {
		if m.CoworkerID == "sub1" {
			foundSub1 = true
			if m.RoleTag != RoleTagSubLead || m.ReportsTo != "lead" || !strings.HasPrefix(m.RoomMandate, "Sub1 mandate") {
				t.Fatalf("unexpected sub1 in UDS roster: %+v", m)
			}
		}
	}
	if !foundSub1 {
		t.Fatalf("sub1 not found in UDS roster")
	}
}

func TestOrgHierarchy_CreateWorkroomPreselectedMembersInheritGroupOrg(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx := context.Background()

	for _, id := range []string{"org-lead", "org-sub", "org-asst", "org-dev", "org-custom", "l2", "s2", "d2"} {
		env.createCoworker(t, "", id, strings.ToUpper(id), true)
	}

	// Single 3-level group matching NewWorkroomModal's Start Workroom flow.
	g1, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Core Delivery",
		DefaultLeadID: "org-lead",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "org-lead", RoleTag: RoleTagLead, DefaultAccess: "rw", DefaultMandate: "Own delivery"},
			{CoworkerID: "org-sub", RoleTag: RoleTagSubLead, DefaultReportsTo: "org-lead", DefaultAccess: "rw", DefaultMandate: "Own backend"},
			{CoworkerID: "org-asst", RoleTag: RoleTagAssistant, DefaultReportsTo: "org-lead", DefaultAccess: "ro", DefaultMandate: "Track CI"},
			{CoworkerID: "org-dev", RoleTag: RoleTagMember, DefaultReportsTo: "org-sub", DefaultAccess: "rw", DefaultMandate: "Ship APIs"},
			{CoworkerID: "org-custom", RoleTag: RoleTagMember, DefaultReportsTo: "org-sub", DefaultAccess: "rw", DefaultMandate: "Group default mandate"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup g1: %v", err)
	}

	// Simulate NewWorkroomModal payload: req.Members pre-filled with empty org fields,
	// plus 1 explicit caller override on org-custom (must NOT be clobbered by group default!).
	room1, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Preselected Single Group Room",
		LeadCoworkerID: "org-lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "org-lead"},
			{CoworkerID: "org-sub"},
			{CoworkerID: "org-asst"},
			{CoworkerID: "org-dev"},
			{CoworkerID: "org-custom", RoomMandate: "Explicit room override"},
		},
		LinkedGroups: []protocol.WorkroomLinkedGroupSpec{
			{GroupID: g1.Group.ID, SyncMode: GroupSyncModeManual},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom single preselected group: %v", err)
	}
	byID := map[string]protocol.WorkroomMember{}
	for _, m := range room1.Workroom.Members {
		byID[m.CoworkerID] = m
	}
	if byID["org-lead"].RoleTag != RoleTagLead || byID["org-lead"].RoomMandate != "Own delivery" {
		t.Fatalf("org-lead failed to inherit group org: %+v", byID["org-lead"])
	}
	if byID["org-sub"].RoleTag != RoleTagSubLead || byID["org-sub"].ReportsTo != "org-lead" || byID["org-sub"].RoomMandate != "Own backend" {
		t.Fatalf("org-sub failed to inherit group org: %+v", byID["org-sub"])
	}
	if byID["org-asst"].RoleTag != RoleTagAssistant || byID["org-asst"].ReportsTo != "org-lead" || byID["org-asst"].RoomMandate != "Track CI" {
		t.Fatalf("org-asst failed to inherit group org: %+v", byID["org-asst"])
	}
	if byID["org-dev"].RoleTag != RoleTagMember || byID["org-dev"].ReportsTo != "org-sub" || byID["org-dev"].RoomMandate != "Ship APIs" {
		t.Fatalf("org-dev failed to inherit group org (depth 3): %+v", byID["org-dev"])
	}
	if byID["org-custom"].RoomMandate != "Explicit room override" || byID["org-custom"].ReportsTo != "" {
		t.Fatalf("explicit override on org-custom must be preserved, got: %+v", byID["org-custom"])
	}

	// Second group with its own 3-level hierarchy (l2 -> s2 -> d2), merged with g1 while
	// ALL members are pre-selected in req.Members (matching NewWorkroomModal multi-group flow).
	g2, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name:          "Secondary Squad",
		DefaultLeadID: "l2",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "l2", RoleTag: RoleTagLead, DefaultAccess: "rw", DefaultMandate: "Lead squad 2"},
			{CoworkerID: "s2", RoleTag: RoleTagSubLead, DefaultReportsTo: "l2", DefaultAccess: "rw", DefaultMandate: "Sub squad 2"},
			{CoworkerID: "d2", RoleTag: RoleTagMember, DefaultReportsTo: "s2", DefaultAccess: "rw", DefaultMandate: "Dev squad 2"},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup g2: %v", err)
	}

	room2, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Preselected Multi-Group Room",
		LeadCoworkerID: "org-lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "org-lead"},
			{CoworkerID: "org-sub"},
			{CoworkerID: "org-dev"},
			{CoworkerID: "l2"},
			{CoworkerID: "s2"},
			{CoworkerID: "d2"},
		},
		LinkedGroups: []protocol.WorkroomLinkedGroupSpec{
			{GroupID: g1.Group.ID, SyncMode: GroupSyncModeManual},
			{GroupID: g2.Group.ID, SyncMode: GroupSyncModeManual},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom multi preselected groups: %v", err)
	}
	byID2 := map[string]protocol.WorkroomMember{}
	for _, m := range room2.Workroom.Members {
		byID2[m.CoworkerID] = m
	}
	if byID2["l2"].RoleTag != RoleTagSubLead || byID2["l2"].ReportsTo != "org-lead" || byID2["l2"].RoomMandate != "Lead squad 2" {
		t.Fatalf("expected l2 demoted to sub_lead under org-lead with mandate, got: %+v", byID2["l2"])
	}
	if byID2["s2"].ReportsTo != "l2" || byID2["d2"].ReportsTo != "l2" {
		t.Fatalf("expected s2 and flattened d2 reporting to l2 (depth <= 3), got s2=%+v d2=%+v", byID2["s2"], byID2["d2"])
	}
}

func TestOrgHierarchy_StallTimeoutDrainsPendingConcurrencyQueue(t *testing.T) {
	tmp := t.TempDir()
	globalDir := filepath.Join(tmp, ".hydra")
	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:   "m-stall-drain",
		MachineName: "devbox",
		OwnerPubKey: crypto.EncodePublicKey(ownerPub),
		Mode:        config.ModeControl,
		EnabledCLIs: []string{"codex"},
	}
	g, err := guard.New(cfg, filepath.Join(tmp, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	st, err := OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	roster := NewRoster(globalDir, st, g.FSPolicy())
	rt := newMockRuntimeBridge()

	mgr, err := NewManager(ManagerConfig{
		MachineID:                "m-stall-drain",
		GlobalDir:                globalDir,
		Store:                    st,
		Roster:                   roster,
		Guard:                    g,
		Runtime:                  rt,
		MaxConcurrentMemberTurns: 1,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)

	ctx := context.Background()
	for _, id := range []string{"lead", "dev"} {
		_, _ = mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID: id, Name: id, Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"}, SoulMD: "# " + id,
		})
	}
	roomRes, err := mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Stall Drain Room",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead", RoleTag: RoleTagLead},
			{CoworkerID: "dev", RoleTag: RoleTagMember, ReportsTo: "lead"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID

	// Broadcast @all with MaxConcurrentMemberTurns=1 -> lead takes the 1 slot, dev queues in pendingDeliveries.
	if _, err := mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     roomID,
		Recipients: []string{"@all"},
		BodyMD:     "Start work",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage: %v", err)
	}
	leadCall := rt.WaitForCall(t, 3*time.Second)
	leadKey := runtime.SessionKey{AgentType: leadCall.AgentType, SessionID: leadCall.SessionID}
	waitUntil(t, 2*time.Second, "lead turn dispatched and dev queued", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		stLead := mgr.members[memberKey{roomID: roomID, coworkerID: "lead"}]
		return stLead != nil && stLead.inFlight && stLead.turnDispatched && len(mgr.pendingDeliveries[roomID]) == 1
	})
	mgr.mu.Lock()
	leadGen := mgr.members[memberKey{roomID: roomID, coworkerID: "lead"}].turnGen
	mgr.mu.Unlock()

	// Trigger stall timeout on lead -> MUST immediately drain and start queued `dev`!
	mgr.handleTurnStallTimeout(memberKey{roomID: roomID, coworkerID: "lead"}, leadKey, leadGen, time.Minute)

	devCall := rt.WaitForCall(t, 3*time.Second)
	if !strings.Contains(devCall.Prompt, "(`@dev`)") {
		t.Fatalf("expected queued @dev to be drained after lead stall timeout, got:\n%s", devCall.Prompt)
	}
	devKey := runtime.SessionKey{AgentType: devCall.AgentType, SessionID: devCall.SessionID}
	waitUntil(t, 2*time.Second, "dev session recorded", func() bool {
		m, err := st.GetWorkroomMember(roomID, "dev")
		return err == nil && m.SessionID == devCall.SessionID
	})
	_ = mgr.MarkCoworkerIdle(roomID, "dev")
	rt.EmitTurnFinished(devKey, nil)
}

func TestOrgHierarchy_ConcurrentOrgAndMemberMutationsStayValid(t *testing.T) {
	env := newGroupTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	for _, id := range []string{"lead", "sub1", "sub2", "dev1", "dev2", "inv1", "inv2", "inv3"} {
		env.createCoworker(t, "", id, strings.ToUpper(id), true)
	}
	roomRes, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Concurrent Org Stress Room",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead", RoleTag: RoleTagLead},
			{CoworkerID: "sub1", RoleTag: RoleTagSubLead, ReportsTo: "lead"},
			{CoworkerID: "sub2", RoleTag: RoleTagSubLead, ReportsTo: "lead"},
			{CoworkerID: "dev1", RoleTag: RoleTagMember, ReportsTo: "sub1"},
			{CoworkerID: "dev2", RoleTag: RoleTagMember, ReportsTo: "sub2"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomRes.Workroom.ID
	notifyFalse := false

	var wg sync.WaitGroup
	// Goroutine 1: Invite inv1 reporting to sub1, then inv2 as Lead.
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
			RoomID:     roomID,
			CoworkerID: "inv1",
			RoleTag:    RoleTagMember,
			ReportsTo:  "sub1",
			NotifyLead: &notifyFalse,
		})
		_, _ = env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
			RoomID:     roomID,
			CoworkerID: "inv2",
			SetAsLead:  true,
			NotifyLead: &notifyFalse,
		})
	}()
	// Goroutine 2: Concurrently remove sub1 (racing with inv1's ReportsTo="sub1" and org updates!).
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = env.mgr.RemoveWorkroomMember(ctx, protocol.RemoveWorkroomMemberRequest{
			RoomID:     roomID,
			CoworkerID: "sub1",
			NotifyLead: &notifyFalse,
		})
	}()
	// Goroutine 3: Concurrently update org charter & mandates.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 4; i++ {
			ch := fmt.Sprintf("Charter rev %d", i)
			m := fmt.Sprintf("Mandate %d", i)
			_, _ = env.mgr.UpdateWorkroomOrg(ctx, protocol.UpdateWorkroomOrgRequest{
				RoomID:  roomID,
				Charter: &ch,
				Members: []protocol.WorkroomMemberOrgPatch{
					{CoworkerID: "dev2", RoomMandate: &m},
				},
			})
		}
	}()
	// Goroutine 4: Concurrently swap top Lead and invite inv3.
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = env.mgr.SetWorkroomLead(ctx, protocol.SetWorkroomLeadRequest{
			RoomID:         roomID,
			LeadCoworkerID: "sub2",
		})
		_, _ = env.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
			RoomID:     roomID,
			CoworkerID: "inv3",
			RoleTag:    RoleTagAssistant,
			NotifyLead: &notifyFalse,
		})
	}()

	doneCh := make(chan struct{})
	go func() {
		wg.Wait()
		close(doneCh)
	}()
	select {
	case <-doneCh:
	case <-ctx.Done():
		t.Fatalf("concurrent org & member mutations deadlocked: %v", ctx.Err())
	}

	// Persisted room MUST strictly satisfy ALL 5 org-tree invariants (zero dangling reports_to,
	// zero double lead, zero cycles, depth <= 3)!
	finalRoom, err := env.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{RoomID: roomID})
	if err != nil {
		t.Fatalf("GetWorkroom final: %v", err)
	}
	nodes := make([]OrgNode, len(finalRoom.Workroom.Members))
	for i, m := range finalRoom.Workroom.Members {
		nodes[i] = OrgNode{
			ID:        m.CoworkerID,
			RoleTag:   m.RoleTag,
			ReportsTo: m.ReportsTo,
			Mandate:   m.RoomMandate,
		}
	}
	if _, err := ValidateOrgTree(nodes, finalRoom.Workroom.LeadCoworkerID); err != nil {
		t.Fatalf("final persisted org tree violated invariants (lead=%q, nodes=%+v): %v", finalRoom.Workroom.LeadCoworkerID, nodes, err)
	}
}
