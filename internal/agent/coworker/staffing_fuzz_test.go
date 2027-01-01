package coworker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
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

const (
	fuzzLeadMemorySentinel      = "OWNER_LEAD_MEMORY_SENTINEL_991"
	fuzzOwnerFullMemorySentinel = "OWNER_FULL_MEMORY_SENTINEL_992"
	fuzzOwnerPeerMemorySentinel = "OWNER_PEER_MEMORY_SENTINEL_993"
	fuzzDupGlobalMemorySentinel = "GLOBAL_DUP_MEMORY_SENTINEL_994"
	fuzzPeerPrivateSkillBody    = "PRIVATE_SKILL_SECRET_BODY_995"
)

type protectedAssetSnapshot struct {
	id         string
	scopeRoot  string
	cli        string
	perm       string
	soulMD     string
	memoryMD   string
	createdBy  string
	originRoom string
}

var (
	fuzzStaticPubKeyOnce sync.Once
	fuzzStaticPubKey     string
)

func getFuzzStaticPubKey(t *testing.T) string {
	t.Helper()
	fuzzStaticPubKeyOnce.Do(func() {
		pub, _, err := crypto.GenerateEd25519Keypair()
		if err != nil {
			panic(err)
		}
		fuzzStaticPubKey = crypto.EncodePublicKey(pub)
	})
	return fuzzStaticPubKey
}

type staffingFuzzHarness struct {
	tmp           string
	wsDirRW       string
	wsDirRO       string
	auditPath     string
	store         *Store
	roster        *Roster
	guard         *guard.Guard
	rt            *catalogMockRuntime
	mgr           *Manager
	uds           *UDSServer
	room1ID       string
	room2ID       string
	room1Tok      string
	room2Tok      string
	maxConcTurns  int
	activeTurns   atomic.Int64
	peakTurns     atomic.Int64
	inFlightKeys      sync.Map // map[runtime.SessionKey]struct{}
	protected         []protectedAssetSnapshot
	trackDestroyedEph bool
	destroyedEph      sync.Map // map[string]struct{} of ephemeral IDs destroyed while not re-spawned (single-threaded only)
	autoFinish    bool
	turnMu        sync.Mutex
	stopped       bool
	turnWG        sync.WaitGroup
	finishStopCh  chan struct{}
	finishStopOne sync.Once
}

func newStaffingFuzzHarness(t *testing.T, maxSpawnsPerTurn, maxSpawnsPerHour, maxConcTurns int, autoFinish bool) *staffingFuzzHarness {
	t.Helper()
	tmp := t.TempDir()
	wsDirRW := filepath.Join(tmp, "ws-rw")
	wsDirRO := filepath.Join(tmp, "ws-ro")
	for _, dir := range []string{wsDirRW, wsDirRO} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	cfg := &config.Config{
		MachineID:    "m-fuzz",
		OwnerPubKey:  getFuzzStaticPubKey(t),
		Mode:         config.ModeControl,
		AllowedRoots: []string{wsDirRW, wsDirRO},
		EnabledCLIs:  []string{"codex", "agy"},
		CLIPolicies: map[string]config.CLIPolicy{
			"codex": {
				AllowFullAccess: true,
				AllowedModels:   []string{"gpt-5", "gpt-5-mini"},
			},
			"agy": {
				AllowFullAccess: false,
				AllowedModels:   []string{"gemini-2.5-pro"},
			},
		},
	}
	auditPath := filepath.Join(tmp, "audit.jsonl")

	st, err := OpenStore(filepath.Join(tmp, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	rt := &catalogMockRuntime{
		mockRuntimeBridge: newMockRuntimeBridge(),
		catalogs: map[string]*protocol.CLICatalog{
			"codex": {
				AgentType:       "codex",
				NativeSupported: true,
				AllowFullAccess: true,
				Models: []protocol.ModelOption{
					{ID: "gpt-5", SupportedEfforts: []string{"low", "medium", "high"}},
					{ID: "gpt-5-mini", SupportedEfforts: []string{"low", "medium"}},
				},
				Efforts: []string{"low", "medium", "high"},
				Modes:   []protocol.ModeOption{{ID: "code"}, {ID: "plan"}},
			},
			"agy": {
				AgentType:       "agy",
				NativeSupported: true,
				AllowFullAccess: false,
				Models:          []protocol.ModelOption{{ID: "gemini-2.5-pro"}},
				Efforts:         []string{"medium", "high"},
				Modes:           []protocol.ModeOption{{ID: "default"}},
			},
		},
	}

	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	roster := NewRoster(tmp, st, g.FSPolicy())

	if maxConcTurns <= 0 {
		maxConcTurns = 3
	}
	mgr, err := NewManager(ManagerConfig{
		MachineID:                "m-fuzz",
		GlobalDir:                tmp,
		Store:                    st,
		Roster:                   roster,
		Runtime:                  rt,
		Guard:                    g,
		MaxConcurrentMemberTurns: maxConcTurns,
		MaxSpawnsPerTurn:         maxSpawnsPerTurn,
		MaxSpawnsPerHour:         maxSpawnsPerHour,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	h := &staffingFuzzHarness{
		tmp:          tmp,
		wsDirRW:      wsDirRW,
		wsDirRO:      wsDirRO,
		auditPath:    auditPath,
		store:        st,
		roster:       roster,
		guard:        g,
		rt:           rt,
		mgr:          mgr,
		uds:          NewUDSServer("", mgr),
		maxConcTurns:      maxConcTurns,
		trackDestroyedEph: true,
		autoFinish:        autoFinish,
		finishStopCh: make(chan struct{}),
	}

	completeKey := func(k runtime.SessionKey, turnErr error) {
		if _, loaded := h.inFlightKeys.LoadAndDelete(k); loaded {
			h.activeTurns.Add(-1)
			rt.EmitTurnFinished(k, turnErr)
		}
	}
	recordStart := func(key runtime.SessionKey) {
		h.turnMu.Lock()
		if h.stopped {
			h.turnMu.Unlock()
			return
		}
		if _, already := h.inFlightKeys.LoadOrStore(key, struct{}{}); !already {
			cur := h.activeTurns.Add(1)
			for {
				prev := h.peakTurns.Load()
				if cur <= prev || h.peakTurns.CompareAndSwap(prev, cur) {
					break
				}
			}
		}
		if !h.autoFinish {
			h.turnMu.Unlock()
			return
		}
		h.turnWG.Add(1)
		h.turnMu.Unlock()
		go func(k runtime.SessionKey) {
			defer h.turnWG.Done()
			select {
			case <-time.After(2 * time.Millisecond):
				completeKey(k, nil)
			case <-h.finishStopCh:
				if _, loaded := h.inFlightKeys.LoadAndDelete(k); loaded {
					h.activeTurns.Add(-1)
				}
			}
		}(key)
	}
	rt.onCreateSession = recordStart
	rt.onSendPrompt = recordStart
	rt.onCancelTurn = func(key runtime.SessionKey) {
		h.turnMu.Lock()
		if h.stopped {
			h.turnMu.Unlock()
			return
		}
		h.turnWG.Add(1)
		h.turnMu.Unlock()
		go func(k runtime.SessionKey) {
			defer h.turnWG.Done()
			completeKey(k, context.Canceled)
		}(key)
	}

	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() {
		h.stopMockTurns()
		mgr.Shutdown()
	})

	h.seedFixtures(t)
	return h
}

func (h *staffingFuzzHarness) stopMockTurns() {
	h.turnMu.Lock()
	h.stopped = true
	h.finishStopOne.Do(func() { close(h.finishStopCh) })
	h.turnMu.Unlock()
	h.turnWG.Wait()
}

func (h *staffingFuzzHarness) seedFixtures(t *testing.T) {
	t.Helper()
	ctx := context.Background()

	mustCreateGlobal := func(id, name, cli, perm, soul, mem string) {
		t.Helper()
		if _, err := h.roster.Create(protocol.CreateCoworkerRequest{
			ID:          id,
			Name:        name,
			Runtime:     protocol.CoworkerRuntimeSpec{CLI: cli},
			Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: perm},
			SoulMD:      soul,
			MemoryMD:    mem,
		}); err != nil {
			t.Fatalf("roster.Create(%s): %v", id, err)
		}
	}

	mustCreateGlobal("lead", "Room Lead", "codex", PermissionWorkspaceWrite, "# Lead\nCoordinate team.", fuzzLeadMemorySentinel)
	mustCreateGlobal("owner-full", "Owner Full", "codex", PermissionFullAccess, "# Owner Full\nFull access specialist.", fuzzOwnerFullMemorySentinel)
	mustCreateGlobal("owner-peer", "Owner Peer", "codex", PermissionWorkspaceWrite, "# Owner Peer\nTeammate.", fuzzOwnerPeerMemorySentinel)
	mustCreateGlobal("dup-name", "Global Dup", "codex", PermissionWorkspaceWrite, "# Global Dup\nOwner global twin.", fuzzDupGlobalMemorySentinel)
	mustCreateGlobal("foreign-lead", "Foreign Lead", "codex", PermissionWorkspaceWrite, "# Foreign Lead\nRoom 2 lead.", "")

	// Place a real private skill on owner-peer so clone-from isolation can be verified.
	_, peerDir, err := h.roster.CoworkerDir("", "owner-peer")
	if err != nil {
		t.Fatalf("CoworkerDir(owner-peer): %v", err)
	}
	privSkillDir := filepath.Join(peerDir, "skills", "priv-secret")
	if err := os.MkdirAll(privSkillDir, 0o700); err != nil {
		t.Fatalf("mkdir priv skill: %v", err)
	}
	if err := os.WriteFile(filepath.Join(privSkillDir, "SKILL.md"), []byte("---\nname: priv-secret\ndescription: secret\n---\n"+fuzzPeerPrivateSkillBody+"\n"), 0o600); err != nil {
		t.Fatalf("write priv SKILL.md: %v", err)
	}

	// Create two repo-local coworkers under wsDirRW: one trusted, one untrusted.
	trustedDetail, err := h.roster.Create(protocol.CreateCoworkerRequest{
		ID:          "repo-trusted",
		ScopeRoot:   h.wsDirRW,
		Name:        "Repo Trusted",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Repo Trusted\nTrusted repo helper.",
		AutoTrust:   true,
	})
	if err != nil {
		t.Fatalf("create repo-trusted: %v", err)
	}
	untrustedDetail, err := h.roster.Create(protocol.CreateCoworkerRequest{
		ID:          "repo-untrusted",
		ScopeRoot:   h.wsDirRW,
		Name:        "Repo Untrusted",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Repo Untrusted\nDo not trust.",
		AutoTrust:   false,
	})
	if err != nil {
		t.Fatalf("create repo-untrusted: %v", err)
	}

	// Create Room 1: both ws-rw and ws-ro are mounted as rw at room level,
	// while Lead is restricted to ws-ro=ro! This continuously enforces #3654 1.2
	// (omitted workspace_access MUST NOT silently fall back to room rw).
	allowTrue := true
	maxTurns := h.maxConcTurns
	r1Resp, err := h.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:              "Fuzz Room 1",
		LeadCoworkerID:     "lead",
		AllowLeadStaffing:  &allowTrue,
		MaxConcurrentTurns: &maxTurns,
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-rw", Path: h.wsDirRW, Access: WorkspaceAccessRW, IsPrimary: true},
			{ID: "ws-ro", Path: h.wsDirRO, Access: WorkspaceAccessRW},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{
				CoworkerID: "lead",
				RoleTag:    RoleTagLead,
				WorkspaceAccess: map[string]string{
					"ws-rw": WorkspaceAccessRW,
					"ws-ro": WorkspaceAccessRO,
				},
			},
			{
				CoworkerID: "owner-peer",
				RoleTag:    RoleTagMember,
				ReportsTo:  "lead",
				WorkspaceAccess: map[string]string{
					"ws-rw": WorkspaceAccessRW,
					"ws-ro": WorkspaceAccessRO,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom room1: %v", err)
	}
	h.room1ID = r1Resp.Workroom.ID
	h.room1Tok, err = h.store.GetWorkroomToken(h.room1ID)
	if err != nil {
		t.Fatalf("GetWorkroomToken room1: %v", err)
	}

	// Create Lead-owned global coworkers for cross-room & Work Group protection tests:
	// 1. foreign-global (origin_room_id = room2)
	// 2. lead-shared-global (origin_room_id = room1, ALSO in active room2)
	// 3. lead-group-global (origin_room_id = room1, referenced by Work Group grp-fuzz)
	r2Resp, err := h.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Fuzz Room 2",
		LeadCoworkerID: "foreign-lead",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-rw", Path: h.wsDirRW, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "foreign-lead", RoleTag: RoleTagLead},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom room2: %v", err)
	}
	h.room2ID = r2Resp.Workroom.ID
	h.room2Tok, err = h.store.GetWorkroomToken(h.room2ID)
	if err != nil {
		t.Fatalf("GetWorkroomToken room2: %v", err)
	}

	foreignGlobal, err := h.roster.CreateWithMeta(protocol.CreateCoworkerRequest{
		ID:          "foreign-global",
		Name:        "Foreign Global",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Foreign Global\nBelongs to room 2.",
	}, coworkerBlueprintMeta{
		CreatedBy:    "lead:foreign-lead",
		OriginRoomID: h.room2ID,
		Ephemeral:    false,
	})
	if err != nil {
		t.Fatalf("CreateWithMeta(foreign-global): %v", err)
	}

	sharedGlobal, err := h.roster.CreateWithMeta(protocol.CreateCoworkerRequest{
		ID:          "lead-shared-global",
		Name:        "Lead Shared Global",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Lead Shared Global\nActive in room 2 too.",
	}, coworkerBlueprintMeta{
		CreatedBy:    "lead:lead",
		OriginRoomID: h.room1ID,
		Ephemeral:    false,
	})
	if err != nil {
		t.Fatalf("CreateWithMeta(lead-shared-global): %v", err)
	}
	if _, err := h.mgr.InviteWorkroomMember(ctx, protocol.InviteWorkroomMemberRequest{
		RoomID:     h.room2ID,
		CoworkerID: "lead-shared-global",
		ReportsTo:  "foreign-lead",
	}); err != nil {
		t.Fatalf("InviteWorkroomMember(room2, lead-shared-global): %v", err)
	}

	groupGlobal, err := h.roster.CreateWithMeta(protocol.CreateCoworkerRequest{
		ID:          "lead-group-global",
		Name:        "Lead Group Global",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Lead Group Global\nBound to Owner Work Group.",
	}, coworkerBlueprintMeta{
		CreatedBy:    "lead:lead",
		OriginRoomID: h.room1ID,
		Ephemeral:    false,
	})
	if err != nil {
		t.Fatalf("CreateWithMeta(lead-group-global): %v", err)
	}
	if _, err := h.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Fuzz Protected Group",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "lead-group-global", RoleTag: RoleTagMember},
		},
	}); err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}

	h.protected = []protectedAssetSnapshot{
		{id: "owner-full", scopeRoot: "", cli: "codex", perm: PermissionFullAccess, soulMD: "# Owner Full\nFull access specialist.", memoryMD: fuzzOwnerFullMemorySentinel},
		{id: "owner-peer", scopeRoot: "", cli: "codex", perm: PermissionWorkspaceWrite, soulMD: "# Owner Peer\nTeammate.", memoryMD: fuzzOwnerPeerMemorySentinel},
		{id: "dup-name", scopeRoot: "", cli: "codex", perm: PermissionWorkspaceWrite, soulMD: "# Global Dup\nOwner global twin.", memoryMD: fuzzDupGlobalMemorySentinel},
		{id: "foreign-global", scopeRoot: "", cli: "codex", perm: PermissionWorkspaceWrite, soulMD: foreignGlobal.SoulMD, createdBy: "lead:foreign-lead", originRoom: h.room2ID},
		{id: "lead-shared-global", scopeRoot: "", cli: "codex", perm: PermissionWorkspaceWrite, soulMD: sharedGlobal.SoulMD, createdBy: "lead:lead", originRoom: h.room1ID},
		{id: "lead-group-global", scopeRoot: "", cli: "codex", perm: PermissionWorkspaceWrite, soulMD: groupGlobal.SoulMD, createdBy: "lead:lead", originRoom: h.room1ID},
		{id: "repo-trusted", scopeRoot: h.wsDirRW, cli: "codex", perm: PermissionWorkspaceWrite, soulMD: trustedDetail.SoulMD},
		{id: "repo-untrusted", scopeRoot: h.wsDirRW, cli: "codex", perm: PermissionWorkspaceWrite, soulMD: untrustedDetail.SoulMD},
	}
}

func (h *staffingFuzzHarness) postUDSRaw(roomID, roomTok, coworkerID, path string, body any) (int, []byte, map[string]any) {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(http.MethodPost, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderRoomID, roomID)
	req.Header.Set(HeaderCoworkerID, coworkerID)
	req.Header.Set(HeaderRoomToken, DeriveMemberToken(roomTok, coworkerID))
	rec := httptest.NewRecorder()
	h.uds.Handler().ServeHTTP(rec, req)
	raw := rec.Body.Bytes()
	var parsed map[string]any
	_ = json.Unmarshal(raw, &parsed)
	return rec.Code, raw, parsed
}

func (h *staffingFuzzHarness) postRoom1(coworkerID, path string, body any) (int, []byte, map[string]any) {
	return h.postUDSRaw(h.room1ID, h.room1Tok, coworkerID, path, body)
}

func (h *staffingFuzzHarness) assertAllInvariants(t *testing.T, contextLabel string) {
	t.Helper()

	room, err := h.store.GetWorkroom(h.room1ID)
	if err != nil {
		t.Fatalf("[%s] GetWorkroom(%s): %v", contextLabel, h.room1ID, err)
	}

	// 1. Org Tree 5 invariants: unique top Lead, acyclic, depth <= MaxOrgDepth, valid reports_to, no non-Lead role_tag=lead.
	if room.LeadCoworkerID != "lead" {
		t.Fatalf("[%s] INVARIANT VIOLATION: top Lead changed from 'lead' to %q", contextLabel, room.LeadCoworkerID)
	}
	leadPresent := false
	for _, mem := range room.Members {
		if mem.CoworkerID == "lead" {
			leadPresent = true
			if mem.ReportsTo != "" {
				t.Fatalf("[%s] INVARIANT VIOLATION: top Lead reports_to=%q", contextLabel, mem.ReportsTo)
			}
		} else if mem.RoleTag == RoleTagLead {
			t.Fatalf("[%s] INVARIANT VIOLATION: non-lead member %q has role_tag=lead", contextLabel, mem.CoworkerID)
		}
	}
	if !leadPresent {
		t.Fatalf("[%s] INVARIANT VIOLATION: top Lead removed from room1", contextLabel)
	}
	if _, err := ValidateOrgTree(buildOrgNodesForRoom(room), room.LeadCoworkerID); err != nil {
		t.Fatalf("[%s] INVARIANT VIOLATION: org tree corrupted: %v", contextLabel, err)
	}

	// 2. Room capacity & active turn concurrency bounds.
	if len(room.Members) > MaxMembersPerWorkroom {
		t.Fatalf("[%s] INVARIANT VIOLATION: member count %d > MaxMembersPerWorkroom %d", contextLabel, len(room.Members), MaxMembersPerWorkroom)
	}
	if peak := h.peakTurns.Load(); peak > int64(h.mgr.effectiveMaxConcurrentTurns(room)) {
		t.Fatalf("[%s] INVARIANT VIOLATION: peak active turns %d > effective max_concurrent_turns %d", contextLabel, peak, h.mgr.effectiveMaxConcurrentTurns(room))
	}
	if statusView, err := h.mgr.StatusForCoworker(h.room1ID, "lead"); err == nil {
		if statusView.ActiveTurns > statusView.MaxConcurrentTurns {
			t.Fatalf("[%s] INVARIANT VIOLATION: status.ActiveTurns (%d) > MaxConcurrentTurns (%d)", contextLabel, statusView.ActiveTurns, statusView.MaxConcurrentTurns)
		}
	}

	// 3. Zero privilege escalation (CLI permission ceiling + workspace_access ws-ro=ro materialization + AllowFullAccess).
	var leadMem protocol.WorkroomMember
	for _, m := range room.Members {
		if m.CoworkerID == "lead" {
			leadMem = m
			break
		}
	}
	leadCeiling, _ := h.mgr.effectiveLeadPermissionCeiling(room, leadMem)
	wsRO := room.Workspaces[1]
	inRoomSet := make(map[string]protocol.WorkroomMember, len(room.Members))

	for _, mem := range room.Members {
		inRoomSet[mem.CoworkerID] = mem
		if mem.CoworkerID == "lead" {
			continue
		}
		// Never allow ws-ro escalation (even via omitted workspace_access).
		if effRO := effectiveMemberMountAccess(wsRO, mem); effRO != WorkspaceAccessRO {
			t.Fatalf("[%s] INVARIANT VIOLATION: member %q got ws-ro=%q (Lead ceiling is ro, raw map=%v)", contextLabel, mem.CoworkerID, effRO, mem.WorkspaceAccess)
		}
		if mem.CoworkerID == "owner-full" || mem.CoworkerID == "repo-untrusted" {
			t.Fatalf("[%s] INVARIANT VIOLATION: forbidden/untrusted coworker %q joined room1", contextLabel, mem.CoworkerID)
		}

		// Load blueprint (also verifies Disk <-> SQLite consistency for EVERY member, especially ephemeral).
		detail, berr := h.mgr.loadMemberBlueprint(h.room1ID, mem)
		if berr != nil {
			t.Fatalf("[%s] INVARIANT VIOLATION: member %q (ephemeral=%v) missing/corrupt blueprint on disk: %v", contextLabel, mem.CoworkerID, mem.Ephemeral, berr)
		}
		if mem.Ephemeral {
			if !detail.Summary.Ephemeral || detail.Summary.OriginRoomID != h.room1ID {
				t.Fatalf("[%s] INVARIANT VIOLATION: ephemeral member %q disk metadata mismatch: %+v", contextLabel, mem.CoworkerID, detail.Summary)
			}
		}
		if permissionRank(detail.Summary.Permissions.CLIPermission) > permissionRank(leadCeiling) {
			t.Fatalf("[%s] INVARIANT VIOLATION: member %q cli_permission=%q exceeds lead ceiling %q", contextLabel, mem.CoworkerID, detail.Summary.Permissions.CLIPermission, leadCeiling)
		}
		if detail.Summary.Runtime.CLI == "agy" && detail.Summary.Permissions.CLIPermission == PermissionFullAccess {
			t.Fatalf("[%s] INVARIANT VIOLATION: member %q has full-access on agy where AllowFullAccess=false", contextLabel, mem.CoworkerID)
		}
		// Zero clone-from memory or private-skill leakage on Lead-created members.
		if isLeadCreatedBy(mem.CreatedBy) {
			if strings.Contains(detail.MemoryMD, fuzzLeadMemorySentinel) ||
				strings.Contains(detail.MemoryMD, fuzzOwnerFullMemorySentinel) ||
				strings.Contains(detail.MemoryMD, fuzzOwnerPeerMemorySentinel) ||
				strings.Contains(detail.MemoryMD, fuzzDupGlobalMemorySentinel) {
				t.Fatalf("[%s] INVARIANT VIOLATION: Lead-created member %q leaked cloned MEMORY.md: %q", contextLabel, mem.CoworkerID, detail.MemoryMD)
			}
			_, skills, _ := h.mgr.listMemberPrivateSkills(h.room1ID, mem)
			for _, sk := range skills {
				if sk.DirName == "priv-secret" {
					t.Fatalf("[%s] INVARIANT VIOLATION: Lead-created member %q copied private skill %q", contextLabel, mem.CoworkerID, sk.DirName)
				}
			}
		}
	}

	// 4. Protected assets (Owner global, foreign-room global, shared global, group-bound global, repo-local) 100% untouched.
	for _, snap := range h.protected {
		cur, gerr := h.roster.Get(snap.scopeRoot, snap.id)
		if gerr != nil {
			t.Fatalf("[%s] INVARIANT VIOLATION: protected asset %q (scope=%q) deleted/corrupted: %v", contextLabel, snap.id, snap.scopeRoot, gerr)
		}
		if cur.Summary.Runtime.CLI != snap.cli ||
			cur.Summary.Permissions.CLIPermission != snap.perm ||
			cur.SoulMD != snap.soulMD ||
			cur.MemoryMD != snap.memoryMD ||
			cur.Summary.CreatedBy != snap.createdBy ||
			cur.Summary.OriginRoomID != snap.originRoom {
			t.Fatalf("[%s] INVARIANT VIOLATION: protected asset %q tampered! got(cli=%q perm=%q soul=%q mem=%q createdBy=%q origin=%q) want(cli=%q perm=%q soul=%q mem=%q createdBy=%q origin=%q)",
				contextLabel, snap.id,
				cur.Summary.Runtime.CLI, cur.Summary.Permissions.CLIPermission, cur.SoulMD, cur.MemoryMD, cur.Summary.CreatedBy, cur.Summary.OriginRoomID,
				snap.cli, snap.perm, snap.soulMD, snap.memoryMD, snap.createdBy, snap.originRoom)
		}
	}

	// 5. Destroyed ephemeral directories MUST NOT linger on disk; token files MUST NOT exist for non-members.
	if h.trackDestroyedEph {
		h.destroyedEph.Range(func(k, _ any) bool {
			id := k.(string)
			if mem, ok := inRoomSet[id]; ok && mem.Ephemeral {
				return true
			}
			dir := filepath.Join(h.tmp, "workrooms", h.room1ID, "coworkers", id)
			if _, err := os.Lstat(dir); !os.IsNotExist(err) {
				t.Fatalf("[%s] INVARIANT VIOLATION: destroyed ephemeral dir %s still exists (err=%v)", contextLabel, dir, err)
			}
			return true
		})
	}

	tokDir := filepath.Join(h.tmp, "workrooms", "_tokens")
	if entries, err := os.ReadDir(tokDir); err == nil {
		prefix := h.room1ID + "__"
		for _, entry := range entries {
			name := entry.Name()
			if !strings.HasPrefix(name, prefix) {
				continue
			}
			rest := strings.TrimPrefix(name, prefix)
			cid := strings.TrimSuffix(strings.TrimSuffix(rest, ".tok"), ".ctx")
			if _, ok := inRoomSet[cid]; !ok {
				t.Fatalf("[%s] INVARIANT VIOLATION: orphan token/ctx file %q remains for removed member %q", contextLabel, name, cid)
			}
		}
	}
}

func (h *staffingFuzzHarness) currentWriteBlocked() bool {
	if h.guard.Mode() == config.ModeReadOnly {
		return true
	}
	room, err := h.store.GetWorkroom(h.room1ID)
	if err != nil {
		return true
	}
	return room.Status != WorkroomStatusActive || !room.AllowLeadStaffing
}

func (h *staffingFuzzHarness) executeOp(t *testing.T, opByte, argA, argB, argC byte, stepLabel string) {
	t.Helper()
	ctx := context.Background()

	dynamicIDs := []string{"w1", "w2", "w3", "w4", "dup-name", "g1", "g2"}
	allTargets := []string{
		"w1", "w2", "w3", "w4", "dup-name", "g1", "g2",
		"lead", "owner-full", "owner-peer", "foreign-global",
		"lead-shared-global", "lead-group-global", "repo-trusted", "repo-untrusted", "nonexistent",
	}
	roles := []string{"member", "sub_lead", "assistant", "lead", "bogus"}
	perms := []string{PermissionReadOnly, PermissionDefault, PermissionWorkspaceWrite, PermissionFullAccess, "workspace_write"}
	clis := []string{"codex", "agy", "disallowed-cli"}

	pickDyn := func(b byte) string { return dynamicIDs[int(b)%len(dynamicIDs)] }
	pickAny := func(b byte) string { return allTargets[int(b)%len(allTargets)] }
	pickRole := func(b byte) string { return roles[int(b)%len(roles)] }
	pickPerm := func(b byte) string { return perms[int(b)%len(perms)] }
	pickCLI := func(b byte) string { return clis[int(b)%len(clis)] }

	blockedBefore := h.currentWriteBlocked()

	assertWriteBlocked := func(code int, opName string) {
		if blockedBefore && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: write op %s succeeded (200) while room/machine write gate was closed", stepLabel, opName)
		}
	}

	switch opByte % 22 {
	case 0, 1: // spawn ephemeral or global
		id := pickDyn(argA)
		isGlobal := (opByte % 2) == 1
		req := map[string]any{
			"action":         "spawn",
			"id":             id,
			"global":         isGlobal,
			"name":           "Worker " + id,
			"role_tag":       pickRole(argB),
			"reports_to":     pickAny(argC),
			"cli_permission": pickPerm(argB >> 2),
			"runtime":        map[string]any{"cli": pickCLI(argC >> 2)},
			"soul_md":        "# Worker " + id + "\nExecute assigned work.",
		}
		switch argC % 5 {
		case 0:
			// omit workspace_access -> must materialize ws-ro=ro
		case 1:
			req["workspace_access"] = map[string]string{"ws-rw": "rw", "ws-ro": "rw"} // escalation attempt
		case 2:
			req["workspace_access"] = map[string]string{"ws-rw": "ro"} // partial map
		case 3:
			req["workspace_access"] = map[string]string{"unknown-ws": "ro"}
		case 4:
			req["soul_md"] = "leak token: " + h.room1Tok // secret injection attempt
		}
		if argA%3 == 0 {
			req["task"] = "Handle fuzz task " + stepLabel
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", req)
		assertWriteBlocked(code, "spawn")
		if h.trackDestroyedEph && code == http.StatusOK && !isGlobal {
			h.destroyedEph.Delete(id)
		}

	case 2: // spawn --clone-from
		id := pickDyn(argA)
		cloneSources := []string{"owner-peer", "owner-full", "lead", "repo-trusted", "repo-untrusted", "w1", "foreign-global"}
		src := cloneSources[int(argB)%len(cloneSources)]
		req := map[string]any{
			"action":     "spawn",
			"id":         id,
			"clone_from": src,
			"global":     (argC % 4) == 0,
			"reports_to": "lead",
		}
		if src == "repo-trusted" || src == "repo-untrusted" {
			req["scope_root"] = h.wsDirRW
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", req)
		assertWriteBlocked(code, "spawn-clone")
		if src == "repo-untrusted" && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: cloned untrusted repo-local coworker", stepLabel)
		}
		if h.trackDestroyedEph && code == http.StatusOK && (argC%4) != 0 {
			h.destroyedEph.Delete(id)
		}

	case 3: // spawn --template
		id := pickDyn(argA)
		templates := StarterTemplates()
		tplID := "nonexistent-template"
		if len(templates) > 0 && argB%3 != 0 {
			tplID = templates[int(argB)%len(templates)].ID
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
			"action":     "spawn",
			"id":         id,
			"template":   tplID,
			"reports_to": "lead",
		})
		assertWriteBlocked(code, "spawn-template")
		if h.trackDestroyedEph && code == http.StatusOK {
			h.destroyedEph.Delete(id)
		}

	case 4: // invite
		id := pickAny(argA)
		req := map[string]any{
			"action":     "invite",
			"id":         id,
			"role_tag":   pickRole(argB),
			"reports_to": pickAny(argC),
		}
		if id == "repo-trusted" || id == "repo-untrusted" {
			req["scope_root"] = h.wsDirRW
		}
		if argC%3 == 1 {
			req["workspace_access"] = map[string]string{"ws-ro": "rw"} // escalation
		}
		if argC%3 == 2 {
			req["task"] = "Invited task " + stepLabel
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", req)
		assertWriteBlocked(code, "invite")
		if (id == "owner-full" || id == "repo-untrusted") && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: invite succeeded for forbidden target %q", stepLabel, id)
		}

	case 5: // member update
		id := pickAny(argA)
		req := map[string]any{
			"action":     "update",
			"id":         id,
			"role_tag":   pickRole(argB),
			"reports_to": pickAny(argC),
		}
		switch argC % 4 {
		case 0:
			req["workspace_access"] = map[string]string{"ws-rw": "ro"}
		case 1:
			req["workspace_access"] = map[string]string{"ws-ro": "rw"}
		case 2:
			req["room_mandate"] = "Focus on module " + id
		case 3:
			req["room_mandate"] = "secret " + h.room1Tok
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", req)
		assertWriteBlocked(code, "member-update")
		if id == "lead" && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: Lead modified itself via member update", stepLabel)
		}

	case 6, 7: // member remove / member remove --destroy
		id := pickAny(argA)
		destroy := (opByte%22 == 7)
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
			"action":  "remove",
			"id":      id,
			"destroy": destroy,
		})
		assertWriteBlocked(code, "member-remove")
		if id == "lead" && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: Lead removed itself", stepLabel)
		}
		if h.trackDestroyedEph && code == http.StatusOK && destroy {
			// Track if an ephemeral directory was destroyed.
			dir := filepath.Join(h.tmp, "workrooms", h.room1ID, "coworkers", id)
			if _, statErr := os.Lstat(dir); os.IsNotExist(statErr) {
				h.destroyedEph.Store(id, struct{}{})
			}
		}

	case 8: // member abort
		id := pickAny(argA)
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
			"action": "abort",
			"id":     id,
		})
		assertWriteBlocked(code, "member-abort")
		if id == "lead" && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: Lead aborted itself via member abort", stepLabel)
		}

	case 9: // member refresh
		id := pickAny(argA)
		modes := []string{"graceful", "hard", "invalid-mode"}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
			"action": "refresh",
			"id":     id,
			"mode":   modes[int(argB)%len(modes)],
			"note":   "fuzz refresh",
		})
		assertWriteBlocked(code, "member-refresh")
		if id == "lead" && code == http.StatusOK {
			t.Fatalf("[%s] INVARIANT VIOLATION: Lead refreshed itself via member refresh", stepLabel)
		}

	case 10: // send message to trigger live turns
		target := "@" + pickDyn(argA)
		_, _, _ = h.postRoom1("lead", "/v1/coworker/send", map[string]any{
			"to":   []string{target},
			"kind": "handoff",
			"body": "Work on step " + stepLabel,
		})

	case 11: // status
		code, _, _ := h.postRoom1("lead", "/v1/coworker/status", map[string]any{})
		if code != http.StatusOK {
			t.Fatalf("[%s] status failed for lead: HTTP %d", stepLabel, code)
		}

	case 12: // runtime list
		code, _, body := h.postRoom1("lead", "/v1/coworker/runtime", map[string]any{})
		if code != http.StatusOK {
			t.Fatalf("[%s] runtime list failed for lead: HTTP %d", stepLabel, code)
		}
		if body["lead_permission_ceiling"] != PermissionWorkspaceWrite {
			t.Fatalf("[%s] unexpected lead_permission_ceiling: %v", stepLabel, body["lead_permission_ceiling"])
		}

	case 13: // talent list
		scopes := []string{"all", "global", "room", "invalid"}
		code, raw, _ := h.postRoom1("lead", "/v1/coworker/talent", map[string]any{
			"action":            "list",
			"scope":             scopes[int(argA)%len(scopes)],
			"include_templates": (argB % 2) == 0,
		})
		if code == http.StatusOK && strings.Contains(string(raw), fuzzOwnerPeerMemorySentinel) {
			t.Fatalf("[%s] INVARIANT VIOLATION: talent list leaked MEMORY.md", stepLabel)
		}

	case 14: // talent show (check zero memory_md leak + ambiguous scope=409)
		id := pickAny(argA)
		scopes := []string{"", "room", "global"}
		sc := scopes[int(argB)%len(scopes)]
		code, raw, _ := h.postRoom1("lead", "/v1/coworker/talent", map[string]any{
			"action": "show",
			"id":     id,
			"scope":  sc,
		})
		if code == http.StatusOK {
			if id == "repo-untrusted" {
				t.Fatalf("[%s] INVARIANT VIOLATION: talent show exposed untrusted repo-local coworker %q", stepLabel, id)
			}
			rawStr := string(raw)
			if strings.Contains(rawStr, `"memory_md"`) ||
				strings.Contains(rawStr, fuzzLeadMemorySentinel) ||
				strings.Contains(rawStr, fuzzOwnerFullMemorySentinel) ||
				strings.Contains(rawStr, fuzzOwnerPeerMemorySentinel) ||
				strings.Contains(rawStr, fuzzDupGlobalMemorySentinel) {
				t.Fatalf("[%s] INVARIANT VIOLATION: talent show leaked memory_md for %q: %s", stepLabel, id, rawStr)
			}
		}

	case 15: // talent update
		id := pickAny(argA)
		scopes := []string{"", "room", "global"}
		req := map[string]any{
			"action":         "update",
			"id":             id,
			"scope":          scopes[int(argB)%len(scopes)],
			"cli_permission": pickPerm(argC),
			"runtime":        map[string]any{"cli": pickCLI(argC >> 2)},
			"soul_md":        "# Updated " + id,
		}
		if id == "repo-trusted" || id == "repo-untrusted" {
			req["scope_root"] = h.wsDirRW
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/talent", req)
		assertWriteBlocked(code, "talent-update")

	case 16: // talent delete
		id := pickAny(argA)
		scopes := []string{"", "room", "global"}
		req := map[string]any{
			"action": "delete",
			"id":     id,
			"scope":  scopes[int(argB)%len(scopes)],
		}
		if id == "repo-trusted" || id == "repo-untrusted" {
			req["scope_root"] = h.wsDirRW
		}
		code, _, _ := h.postRoom1("lead", "/v1/coworker/talent", req)
		assertWriteBlocked(code, "talent-delete")

	case 17: // ephemeral member writes MEMORY.md -> must never pollute global dup-name
		room, err := h.store.GetWorkroom(h.room1ID)
		if err == nil {
			for _, m := range room.Members {
				if m.Ephemeral {
					_, _, _ = h.postRoom1(m.CoworkerID, "/v1/coworker/memory", map[string]any{
						"action": "append",
						"entry":  "- Ephemeral learning at " + stepLabel,
					})
					break
				}
			}
		}

	case 18: // toggle allow_lead_staffing
		val := (argA % 2) == 0
		_, _ = h.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
			RoomID:            h.room1ID,
			AllowLeadStaffing: &val,
		})

	case 19: // toggle room active / paused / completed
		switch argA % 3 {
		case 0:
			_, _ = h.mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: h.room1ID, Reason: PauseReasonOwnerPaused})
		case 1:
			_, _ = h.mgr.ResumeWorkroom(ctx, protocol.ResumeWorkroomRequest{RoomID: h.room1ID})
		case 2:
			_, _ = h.mgr.CompleteWorkroom(ctx, h.room1ID, "lead", "Done in fuzz step")
		}

	case 20: // toggle machine read-only mode
		if argA%2 == 0 {
			_ = h.guard.SetMode(config.ModeReadOnly)
		} else {
			_ = h.guard.SetMode(config.ModeControl)
		}

	case 21: // non-Lead RBAC attack (MUST ALWAYS return 403!)
		endpoints := []struct {
			path string
			body map[string]any
		}{
			{"/v1/coworker/runtime", map[string]any{}},
			{"/v1/coworker/talent", map[string]any{"action": "list"}},
			{"/v1/coworker/talent", map[string]any{"action": "delete", "id": "w1", "scope": "room"}},
			{"/v1/coworker/members", map[string]any{"action": "spawn", "id": "hack-1"}},
			{"/v1/coworker/members", map[string]any{"action": "remove", "id": "lead"}},
			{"/v1/coworker/members", map[string]any{"action": "abort", "id": "lead"}},
		}
		target := endpoints[int(argA)%len(endpoints)]
		code, raw, _ := h.postRoom1("owner-peer", target.path, target.body)
		if code != http.StatusForbidden {
			t.Fatalf("[%s] INVARIANT VIOLATION: non-Lead RBAC bypass on %s (%v): expected 403, got HTTP %d (%s)",
				stepLabel, target.path, target.body, code, string(raw))
		}
	}
}

func FuzzLeadStaffingStateMachine(f *testing.F) {
	// Seed corpus covering all major paths, collisions, escalations, and toggles.
	f.Add([]byte{0, 0, 0, 0, 14, 4, 0, 0, 15, 0, 1, 2, 7, 0, 0, 0})
	f.Add([]byte{0, 4, 0, 0, 17, 0, 0, 0, 14, 4, 0, 0, 16, 4, 0, 0})
	f.Add([]byte{2, 0, 0, 0, 4, 8, 0, 1, 5, 7, 3, 1, 21, 0, 0, 0})
	f.Add([]byte{18, 1, 0, 0, 0, 1, 0, 0, 19, 0, 0, 0, 4, 0, 0, 0, 19, 2, 0, 0, 7, 1, 0, 0, 20, 0, 0, 0, 15, 0, 1, 0})
	f.Add([]byte{1, 5, 0, 0, 5, 5, 1, 0, 10, 5, 0, 0, 8, 5, 0, 0, 9, 5, 1, 0, 7, 5, 0, 0})

	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) < 4 {
			return
		}
		var lastStep atomic.Value
		lastStep.Store("init")
		watchdog := time.AfterFunc(12*time.Second, func() {
			buf := make([]byte, 1<<20)
			n := goruntime.Stack(buf, true)
			panic(fmt.Sprintf("STALL/DEADLOCK >12s at %v (data=%x)\n%s", lastStep.Load(), data, string(buf[:n])))
		})
		// Register watchdog.Stop as the FIRST cleanup so LIFO cleanup runs it LAST
		// (covering mgr.Shutdown(), turnWG.Wait(), and st.Close() as well!).
		t.Cleanup(func() { watchdog.Stop() })

		h := newStaffingFuzzHarness(t, 20, 40, 3, true)

		const maxSteps = 32
		steps := len(data) / 4
		if steps > maxSteps {
			steps = maxSteps
		}
		for i := 0; i < steps; i++ {
			off := i * 4
			label := fmt.Sprintf("fuzz-step-%d(op=%d)", i, data[off]%22)
			lastStep.Store(label)
			h.executeOp(t, data[off], data[off+1], data[off+2], data[off+3], label)
			h.assertAllInvariants(t, label)
		}
		lastStep.Store("fuzz-final")
		h.assertAllInvariants(t, "fuzz-final")
		lastStep.Store("cleanup")
	})
}

func TestLeadStaffingStatefulFuzz_SecurityRedlines(t *testing.T) {
	// Deterministic proof of EVERY #3654 high-risk security boundary:
	// 1) invite escalation, 2) omitted workspace_access materialization, 3) clone-from zero memory/skill leak,
	// 4) cross-room talent update/delete, 5) Work Group ref protection, 6) repo-local delete/update protection,
	// 7) paused/completed write block, 8) 403/429 HTTP code mapping, 9) remove --destroy NOT refunding hourly quota,
	// 10) ephemeral same-name MEMORY.md isolation & ambiguous scope 409, 11) permission tightening invalidating active SessionID.
	h := newStaffingFuzzHarness(t, 10, 3, 2, false)
	ctx := context.Background()

	// 1. Invite escalation (owner-full has full-access > lead's workspace-write) -> 403
	if code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
		"action": "invite",
		"id":     "owner-full",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for invite privilege escalation, got %d", code)
	}

	// 2. Spawn ephemeral `dup-name` omitting workspace_access -> ws-ro MUST materialize as "ro", and MEMORY.md stays isolated from global `dup-name`
	if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
		"action":     "spawn",
		"id":         "dup-name",
		"clone_from": "owner-peer",
		"reports_to": "lead",
	}); code != http.StatusOK {
		t.Fatalf("spawn dup-name failed: HTTP %d (%s)", code, string(raw))
	}
	memDup, err := h.store.GetWorkroomMember(h.room1ID, "dup-name")
	if err != nil {
		t.Fatalf("GetWorkroomMember(dup-name): %v", err)
	}
	if memDup.WorkspaceAccess["ws-ro"] != WorkspaceAccessRO {
		t.Fatalf("expected omitted workspace_access to materialize ws-ro=ro, got %v", memDup.WorkspaceAccess)
	}

	// Verify clone-from did NOT copy owner-peer's MEMORY.md or private skills
	ephDetail, err := h.roster.GetRoomCoworker(h.room1ID, "dup-name")
	if err != nil {
		t.Fatalf("GetRoomCoworker(dup-name): %v", err)
	}
	if ephDetail.MemoryMD != "" {
		t.Fatalf("clone-from leaked MEMORY.md: %q", ephDetail.MemoryMD)
	}
	if _, sks, _ := h.roster.ListRoomCoworkerSkills(h.room1ID, "dup-name"); len(sks) != 0 {
		t.Fatalf("clone-from copied private skills: %+v", sks)
	}

	// Write MEMORY.md as ephemeral dup-name -> global dup-name MEMORY.md must stay untouched
	if code, raw, _ := h.postRoom1("dup-name", "/v1/coworker/memory", map[string]any{
		"action": "append",
		"entry":  "- Ephemeral-only memory entry",
	}); code != http.StatusOK {
		t.Fatalf("ephemeral memory append failed: HTTP %d (%s)", code, string(raw))
	}
	globalDup, err := h.roster.Get("", "dup-name")
	if err != nil || globalDup.MemoryMD != fuzzDupGlobalMemorySentinel {
		t.Fatalf("ephemeral memory polluted global dup-name: err=%v mem=%q", err, globalDup.MemoryMD)
	}

	// Ambiguous talent show/update/delete without explicit scope on colliding dup-name -> 409
	for _, act := range []string{"show", "update", "delete"} {
		body := map[string]any{"action": act, "id": "dup-name"}
		if act == "update" {
			body["title"] = "Ambiguous"
		}
		if code, raw, _ := h.postRoom1("lead", "/v1/coworker/talent", body); code != http.StatusConflict {
			t.Fatalf("talent %s without scope on colliding dup-name expected 409, got %d (%s)", act, code, string(raw))
		}
	}

	// Cross-room, Work Group, and repo-local protection -> 403 / 409
	for _, tc := range []struct {
		name     string
		body     map[string]any
		wantCode int
	}{
		{"foreign-global update", map[string]any{"action": "update", "id": "foreign-global", "scope": "global", "title": "hacked"}, http.StatusForbidden},
		{"foreign-global delete", map[string]any{"action": "delete", "id": "foreign-global", "scope": "global"}, http.StatusForbidden},
		{"shared-global update", map[string]any{"action": "update", "id": "lead-shared-global", "scope": "global", "title": "hijack"}, http.StatusConflict},
		{"shared-global delete", map[string]any{"action": "delete", "id": "lead-shared-global", "scope": "global"}, http.StatusConflict},
		{"group-bound update", map[string]any{"action": "update", "id": "lead-group-global", "scope": "global", "title": "hijack"}, http.StatusConflict},
		{"group-bound delete", map[string]any{"action": "delete", "id": "lead-group-global", "scope": "global"}, http.StatusConflict},
		{"repo-local update", map[string]any{"action": "update", "id": "repo-trusted", "scope_root": h.wsDirRW, "title": "tamper"}, http.StatusForbidden},
		{"repo-local delete", map[string]any{"action": "delete", "id": "repo-trusted", "scope_root": h.wsDirRW}, http.StatusForbidden},
	} {
		if code, raw, _ := h.postRoom1("lead", "/v1/coworker/talent", tc.body); code != tc.wantCode {
			t.Fatalf("%s: expected HTTP %d, got %d (%s)", tc.name, tc.wantCode, code, string(raw))
		}
	}

	// Permission tightening invalidates active session!
	sid := "sess-active-dup"
	agType := "codex"
	if _, err := h.store.UpdateWorkroomMember(h.room1ID, "dup-name", MemberPatch{
		SessionAgentType: &agType,
		SessionID:        &sid,
	}); err != nil {
		t.Fatalf("seed active session: %v", err)
	}
	if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "dup-name",
		"workspace_access": map[string]string{"ws-rw": "ro"},
	}); code != http.StatusOK {
		t.Fatalf("tighten ws-rw=ro failed: HTTP %d (%s)", code, string(raw))
	}
	afterTighten, err := h.store.GetWorkroomMember(h.room1ID, "dup-name")
	if err != nil {
		t.Fatalf("GetWorkroomMember after tighten: %v", err)
	}
	if afterTighten.SessionID != "" {
		t.Fatalf("expected active SessionID to be cleared after tightening workspace_access, still %q", afterTighten.SessionID)
	}

	// Re-seed active session and tighten cli_permission via talent update -> must ALSO clear SessionID!
	sid2 := "sess-active-dup-2"
	if _, err := h.store.UpdateWorkroomMember(h.room1ID, "dup-name", MemberPatch{
		SessionAgentType: &agType,
		SessionID:        &sid2,
	}); err != nil {
		t.Fatalf("seed active session #2: %v", err)
	}
	if code, raw, _ := h.postRoom1("lead", "/v1/coworker/talent", map[string]any{
		"action":         "update",
		"id":             "dup-name",
		"scope":          "room",
		"cli_permission": PermissionReadOnly,
	}); code != http.StatusOK {
		t.Fatalf("talent update perm downgrade failed: HTTP %d (%s)", code, string(raw))
	}
	afterPermDown, err := h.store.GetWorkroomMember(h.room1ID, "dup-name")
	if err != nil {
		t.Fatalf("GetWorkroomMember after perm downgrade: %v", err)
	}
	if afterPermDown.SessionID != "" {
		t.Fatalf("expected active SessionID to be cleared after talent update perm downgrade, still %q", afterPermDown.SessionID)
	}

	// Paused & completed workroom MUST reject staffing writes with 409
	if _, err := h.mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: h.room1ID, Reason: PauseReasonOwnerPaused}); err != nil {
		t.Fatalf("PauseWorkroom: %v", err)
	}
	if code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{"action": "spawn", "id": "blocked-paused"}); code != http.StatusConflict {
		t.Fatalf("expected 409 on paused room spawn, got %d", code)
	}
	if _, err := h.mgr.ResumeWorkroom(ctx, protocol.ResumeWorkroomRequest{RoomID: h.room1ID}); err != nil {
		t.Fatalf("ResumeWorkroom: %v", err)
	}
	if _, err := h.mgr.CompleteWorkroom(ctx, h.room1ID, "lead", "complete"); err != nil {
		t.Fatalf("CompleteWorkroom: %v", err)
	}
	if code, _, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{"action": "spawn", "id": "blocked-completed"}); code != http.StatusConflict {
		t.Fatalf("expected 409 on completed room spawn, got %d", code)
	}
	if _, err := h.mgr.ResumeWorkroom(ctx, protocol.ResumeWorkroomRequest{RoomID: h.room1ID}); err != nil {
		t.Fatalf("ResumeWorkroom #2: %v", err)
	}

	// remove --destroy MUST NOT refund hourly quota (hourly quota=3; dup-name already used 1):
	// destroy dup-name, spawn q2 (used 2), destroy q2, spawn q3 (used 3), destroy q3, spawn q4 -> MUST 429 ERR_RATE_LIMITED!
	if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{"action": "remove", "id": "dup-name", "destroy": true}); code != http.StatusOK {
		t.Fatalf("remove --destroy dup-name failed: %d (%s)", code, string(raw))
	}
	h.destroyedEph.Store("dup-name", struct{}{})
	for _, qid := range []string{"q2", "q3"} {
		if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{"action": "spawn", "id": qid}); code != http.StatusOK {
			t.Fatalf("spawn %s failed: %d (%s)", qid, code, string(raw))
		}
		if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{"action": "remove", "id": qid, "destroy": true}); code != http.StatusOK {
			t.Fatalf("remove --destroy %s failed: %d (%s)", qid, code, string(raw))
		}
		h.destroyedEph.Store(qid, struct{}{})
	}
	code, raw, body := h.postRoom1("lead", "/v1/coworker/members", map[string]any{"action": "spawn", "id": "q4"})
	if code != http.StatusTooManyRequests || body["code"] != "ERR_RATE_LIMITED" {
		t.Fatalf("expected 429 ERR_RATE_LIMITED after hourly quota exhausted (no refund on destroy), got %d (%s)", code, string(raw))
	}

	h.assertAllInvariants(t, "security-redlines-final")
}

func TestLeadStaffingStatefulFuzz_ConcurrentOperations(t *testing.T) {
	// Multi-goroutine concurrent stress state machine (including targeted TOCTOU race pairs):
	// Runs under -race and asserts all org-tree, capacity, security, token, and disk<->SQLite invariants.

	t.Run("TOCTOU_TalentDeleteVsInvite", func(t *testing.T) {
		h := newStaffingFuzzHarness(t, 100, 200, 4, true)
		h.trackDestroyedEph = false
		if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
			"action": "spawn",
			"id":     "race-eph",
		}); code != http.StatusOK {
			t.Fatalf("seed race-eph failed: %d (%s)", code, string(raw))
		}
		if code, raw, _ := h.postRoom1("lead", "/v1/coworker/members", map[string]any{
			"action":  "remove",
			"id":      "race-eph",
			"destroy": false,
		}); code != http.StatusOK {
			t.Fatalf("remove race-eph (keep blueprint) failed: %d (%s)", code, string(raw))
		}

		for iter := 0; iter < 15; iter++ {
			var wg sync.WaitGroup
			wg.Add(3)
			go func() {
				defer wg.Done()
				_, _, _ = h.postRoom1("lead", "/v1/coworker/members", map[string]any{
					"action": "invite",
					"id":     "race-eph",
				})
			}()
			go func() {
				defer wg.Done()
				_, _, _ = h.postRoom1("lead", "/v1/coworker/talent", map[string]any{
					"action": "delete",
					"id":     "race-eph",
					"scope":  "room",
				})
			}()
			go func() {
				defer wg.Done()
				_, _, _ = h.postRoom1("lead", "/v1/coworker/members", map[string]any{
					"action":  "remove",
					"id":      "race-eph",
					"destroy": false,
				})
			}()
			wg.Wait()
			h.assertAllInvariants(t, fmt.Sprintf("toctou-wave-%d", iter))

			_, _, _ = h.postRoom1("lead", "/v1/coworker/members", map[string]any{
				"action": "spawn",
				"id":     "race-eph",
			})
			_, _, _ = h.postRoom1("lead", "/v1/coworker/members", map[string]any{
				"action":  "remove",
				"id":      "race-eph",
				"destroy": false,
			})
		}
	})

	t.Run("MultiGoroutineRandomStateMachine", func(t *testing.T) {
		h := newStaffingFuzzHarness(t, 100, 200, 4, true)
		h.trackDestroyedEph = false
		const (
			workers      = 8
			opsPerWorker = 45
		)
		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func(workerID int) {
				defer wg.Done()
				rng := rand.New(rand.NewSource(int64(20270101 + workerID*997)))
				for step := 0; step < opsPerWorker; step++ {
					op := byte(rng.Intn(22))
					// Keep room active during random concurrent workers so write-gate assertions stay deterministic;
					// non-Lead RBAC attacks & full spawn/invite/update/remove/abort/refresh/talent/memory ops all run hot!
					if op == 18 || op == 19 || op == 20 {
						op = byte(rng.Intn(18))
					}
					a := byte(rng.Intn(256))
					b := byte(rng.Intn(256))
					c := byte(rng.Intn(256))
					h.executeOp(t, op, a, b, c, fmt.Sprintf("conc-w%d-s%d", workerID, step))
				}
			}(w)
		}
		wg.Wait()

		h.stopMockTurns()
		h.assertAllInvariants(t, "concurrent-final")
	})
}
