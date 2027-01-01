package coworker

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type catalogMockRuntime struct {
	*mockRuntimeBridge
	catalogs map[string]*protocol.CLICatalog
}

func (c *catalogMockRuntime) ListCatalog(_ context.Context, agentType, _ string) (*protocol.CLICatalog, *protocol.RPCError) {
	if cat, ok := c.catalogs[agentType]; ok {
		return cat, nil
	}
	return &protocol.CLICatalog{AgentType: agentType, NativeSupported: false}, nil
}

type staffingTestEnv struct {
	tmp       string
	wsDir     string
	auditPath string
	store     *Store
	roster    *Roster
	guard     *guard.Guard
	rt        *catalogMockRuntime
	mgr       *Manager
	uds       *UDSServer
	eventsMu  sync.Mutex
	events    []string
}

func newStaffingTestEnv(t *testing.T, opts ...func(*ManagerConfig, *config.Config)) *staffingTestEnv {
	t.Helper()
	tmp := t.TempDir()
	wsDir := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatalf("mkdir wsDir: %v", err)
	}
	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:    "m-staff",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{wsDir},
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
					{ID: "gpt-5", SupportedEfforts: []string{"low", "medium", "high", "xhigh"}},
					{ID: "gpt-5-mini", SupportedEfforts: []string{"low", "medium"}},
				},
				Efforts: []string{"low", "medium", "high", "xhigh"},
				Modes:   []protocol.ModeOption{{ID: "code"}, {ID: "plan"}},
			},
			"agy": {
				AgentType:       "agy",
				NativeSupported: true,
				AllowFullAccess: false,
				Models: []protocol.ModelOption{
					{ID: "gemini-2.5-pro"},
				},
				Efforts: []string{"medium", "high"},
				Modes:   []protocol.ModeOption{{ID: "default"}},
			},
		},
	}

	env := &staffingTestEnv{
		tmp:       tmp,
		wsDir:     wsDir,
		auditPath: auditPath,
		store:     st,
		rt:        rt,
	}

	mcfg := ManagerConfig{
		MachineID: "m-staff",
		GlobalDir: tmp,
		Store:     st,
		Runtime:   rt,
		OnEvent: func(eventType string, _ any) {
			env.eventsMu.Lock()
			env.events = append(env.events, eventType)
			env.eventsMu.Unlock()
		},
	}
	for _, fn := range opts {
		fn(&mcfg, cfg)
	}

	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	roster := NewRoster(tmp, st, g.FSPolicy())
	mcfg.Roster = roster
	mcfg.Guard = g

	mgr, err := NewManager(mcfg)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)

	env.guard = g
	env.roster = roster
	env.mgr = mgr
	env.uds = NewUDSServer("", mgr)
	return env
}

func (e *staffingTestEnv) createGlobalCoworker(t *testing.T, id, name, cli, perm string) protocol.CoworkerDetail {
	t.Helper()
	detail, err := e.roster.Create(protocol.CreateCoworkerRequest{
		ID:          id,
		Name:        name,
		Title:       name + " Role",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: cli},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: perm},
		SoulMD:      "# " + name + "\nHelpful specialist.",
	})
	if err != nil {
		t.Fatalf("roster.Create(%s): %v", id, err)
	}
	return detail
}

func (e *staffingTestEnv) postUDS(t *testing.T, roomID, coworkerID, path string, body any) (int, map[string]any) {
	t.Helper()
	roomTok, err := e.store.GetWorkroomToken(roomID)
	if err != nil {
		t.Fatalf("GetWorkroomToken(%s): %v", roomID, err)
	}
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(http.MethodPost, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderRoomID, roomID)
	req.Header.Set(HeaderCoworkerID, coworkerID)
	req.Header.Set(HeaderRoomToken, DeriveMemberToken(roomTok, coworkerID))
	rec := httptest.NewRecorder()
	e.uds.Handler().ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (e *staffingTestEnv) readAuditLog(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(e.auditPath)
	if err != nil {
		return ""
	}
	return string(b)
}

func (e *staffingTestEnv) hasEvent(eventType string) bool {
	e.eventsMu.Lock()
	defer e.eventsMu.Unlock()
	for _, ev := range e.events {
		if ev == eventType {
			return true
		}
	}
	return false
}

func TestWorkroomAllowLeadStaffingAndMaxConcurrentTurnsPersistenceAndConcurrency(t *testing.T) {
	env := newStaffingTestEnv(t)
	ctx := context.Background()

	for _, id := range []string{"lead", "w1", "w2", "w3"} {
		env.createGlobalCoworker(t, id, strings.ToUpper(id), "codex", PermissionWorkspaceWrite)
	}

	// Default room: allow_lead_staffing=true, max_concurrent_turns=0 (inherits 6).
	resDefault, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Default Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom default: %v", err)
	}
	if !resDefault.Workroom.AllowLeadStaffing {
		t.Fatalf("expected default allow_lead_staffing=true")
	}
	if resDefault.Workroom.MaxConcurrentTurns != 0 {
		t.Fatalf("expected default max_concurrent_turns=0, got %d", resDefault.Workroom.MaxConcurrentTurns)
	}
	if got := env.mgr.effectiveMaxConcurrentTurns(resDefault.Workroom); got != DefaultMaxConcurrentMemberTurns {
		t.Fatalf("expected effectiveMaxConcurrentTurns=%d, got %d", DefaultMaxConcurrentMemberTurns, got)
	}

	// Invalid max_concurrent_turns rejected.
	badNeg := -1
	if _, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:              "Bad Neg",
		MaxConcurrentTurns: &badNeg,
	}); err == nil {
		t.Fatal("expected error for negative max_concurrent_turns")
	}
	badHigh := MaxConcurrentMemberTurnsLimit + 1
	if _, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:              "Bad High",
		MaxConcurrentTurns: &badHigh,
	}); err == nil {
		t.Fatal("expected error for max_concurrent_turns > 16")
	}

	// Custom room with allow_lead_staffing=false and max_concurrent_turns=2.
	allowFalse := false
	maxTwo := 2
	resCustom, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:              "Capped Room",
		LeadCoworkerID:     "lead",
		AllowLeadStaffing:  &allowFalse,
		MaxConcurrentTurns: &maxTwo,
		Workspaces:         []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "w1"},
			{CoworkerID: "w2"},
			{CoworkerID: "w3"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom custom: %v", err)
	}
	if resCustom.Workroom.AllowLeadStaffing {
		t.Fatal("expected allow_lead_staffing=false")
	}
	if resCustom.Workroom.MaxConcurrentTurns != 2 {
		t.Fatalf("expected max_concurrent_turns=2, got %d", resCustom.Workroom.MaxConcurrentTurns)
	}

	// Live concurrency test: address all 3 workers; only 2 may run concurrently, 1 queues in pendingDeliveries.
	if _, err := env.mgr.PostWorkroomMessage(ctx, protocol.PostWorkroomMessageRequest{
		RoomID:     resCustom.Workroom.ID,
		Recipients: []string{"w1", "w2", "w3"},
		BodyMD:     "Start parallel work",
	}); err != nil {
		t.Fatalf("PostWorkroomMessage: %v", err)
	}
	// Wait for 2 CreateSession calls.
	for i := 0; i < 2; i++ {
		select {
		case <-env.rt.callNotify:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for worker %d CreateSession", i+1)
		}
	}
	statusCode, statusBody := env.postUDS(t, resCustom.Workroom.ID, "lead", "/v1/coworker/status", map[string]any{})
	if statusCode != http.StatusOK {
		t.Fatalf("status expected 200, got %d: %v", statusCode, statusBody)
	}
	if int(statusBody["active_turns"].(float64)) != 2 {
		t.Fatalf("expected active_turns=2, got %v", statusBody["active_turns"])
	}
	if int(statusBody["max_concurrent_turns"].(float64)) != 2 {
		t.Fatalf("expected max_concurrent_turns=2, got %v", statusBody["max_concurrent_turns"])
	}
	if int(statusBody["pending_deliveries"].(float64)) != 1 {
		t.Fatalf("expected pending_deliveries=1, got %v", statusBody["pending_deliveries"])
	}

	// Raising max_concurrent_turns to 3 via UpdateWorkroom drains the 3rd queued worker immediately.
	allowTrue := true
	maxThree := 3
	updRes, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{
		RoomID:             resCustom.Workroom.ID,
		AllowLeadStaffing:  &allowTrue,
		MaxConcurrentTurns: &maxThree,
	})
	if err != nil {
		t.Fatalf("UpdateWorkroom: %v", err)
	}
	if !updRes.Workroom.AllowLeadStaffing || updRes.Workroom.MaxConcurrentTurns != 3 {
		t.Fatalf("expected updated settings (true, 3), got (%v, %d)", updRes.Workroom.AllowLeadStaffing, updRes.Workroom.MaxConcurrentTurns)
	}
	select {
	case <-env.rt.callNotify:
	case <-time.After(2 * time.Second):
		t.Fatal("expected 3rd queued worker to drain after raising max_concurrent_turns=3")
	}
}

func TestEphemeralRoomCoworkerIsolationDeliveryArchiveDelete(t *testing.T) {
	env := newStaffingTestEnv(t)
	ctx := context.Background()

	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionWorkspaceWrite)
	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Ephemeral Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:        []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := res.Workroom.ID

	// Spawn ephemeral coworker with initial task.
	code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":   "spawn",
		"id":       "temp-sec",
		"template": "software-engineer",
		"name":     "Temp Security",
		"task":     "Audit auth middleware",
	})
	if code != http.StatusOK {
		t.Fatalf("spawn ephemeral expected 200, got %d: %v", code, body)
	}
	if body["message_id"].(float64) <= 0 {
		t.Fatalf("expected message_id > 0 for spawn with task, got %v", body["message_id"])
	}

	// Verify blueprint lives under workrooms/<roomID>/coworkers/temp-sec, NOT global ~/.hydra/coworkers/.
	roomCowDir := filepath.Join(env.tmp, "workrooms", roomID, "coworkers", "temp-sec")
	if _, err := os.Stat(filepath.Join(roomCowDir, "coworker.yaml")); err != nil {
		t.Fatalf("expected room ephemeral coworker.yaml at %s: %v", roomCowDir, err)
	}
	if _, err := os.Stat(filepath.Join(env.tmp, "coworkers", "temp-sec")); !os.IsNotExist(err) {
		t.Fatalf("ephemeral coworker must NOT pollute global coworkers dir")
	}
	globalList, err := env.roster.List(nil)
	if err != nil {
		t.Fatalf("roster.List: %v", err)
	}
	for _, c := range globalList {
		if c.ID == "temp-sec" {
			t.Fatalf("ephemeral coworker must NOT appear in global roster.List")
		}
	}

	// Verify deliverTurn actually ran for the ephemeral member using its blueprint.
	select {
	case call := <-env.rt.callNotify:
		if !strings.Contains(call.Prompt, "Temp Security") || !strings.Contains(call.Prompt, "Audit auth middleware") {
			t.Fatalf("unexpected ephemeral prompt: %s", call.Prompt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ephemeral member deliverTurn")
	}

	// Verify ephemeral member can use memory & private skill UDS endpoints seamlessly.
	skillDir := filepath.Join(roomCowDir, "skills", "audit-check")
	if err := os.MkdirAll(skillDir, 0o700); err != nil {
		t.Fatalf("mkdir skillDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: Audit Check\ndescription: Security checklist\n---\n# Check"), 0o600); err != nil {
		t.Fatalf("write SKILL.md: %v", err)
	}

	memCode, memBody := env.postUDS(t, roomID, "temp-sec", "/v1/coworker/memory", map[string]any{
		"action": "append",
		"entry":  "Always prefer concise diffs.",
	})
	if memCode != http.StatusOK || !strings.Contains(memBody["memory_md"].(string), "Always prefer concise diffs.") {
		t.Fatalf("ephemeral memory append failed: %d %v", memCode, memBody)
	}

	skCode, skBody := env.postUDS(t, roomID, "temp-sec", "/v1/coworker/skills", map[string]any{"action": "list"})
	if skCode != http.StatusOK {
		t.Fatalf("ephemeral skill list failed: %d %v", skCode, skBody)
	}
	skills, _ := skBody["skills"].([]any)
	if len(skills) != 1 {
		t.Fatalf("expected 1 private skill for ephemeral member, got %v", skBody)
	}

	// ArchiveWorkroom preserves ephemeral coworker dir so UnarchiveWorkroom works cleanly.
	if _, err := env.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: roomID}); err != nil {
		t.Fatalf("ArchiveWorkroom: %v", err)
	}
	if _, err := os.Stat(filepath.Join(roomCowDir, "coworker.yaml")); err != nil {
		t.Fatalf("ArchiveWorkroom must preserve ephemeral coworker for UnarchiveWorkroom: %v", err)
	}
	if _, err := env.mgr.UnarchiveWorkroom(ctx, protocol.UnarchiveWorkroomRequest{RoomID: roomID}); err != nil {
		t.Fatalf("UnarchiveWorkroom: %v", err)
	}
	if _, err := env.roster.GetRoomCoworker(roomID, "temp-sec"); err != nil {
		t.Fatalf("ephemeral coworker should remain loadable after unarchive: %v", err)
	}

	// DeleteWorkroom cleans up ephemeral coworker dir completely.
	if err := env.mgr.DeleteWorkroom(roomID); err != nil {
		t.Fatalf("DeleteWorkroom: %v", err)
	}
	if _, err := os.Stat(roomCowDir); !os.IsNotExist(err) {
		t.Fatalf("DeleteWorkroom must remove ephemeral coworker dir, stat err=%v", err)
	}
}

func TestUDSRuntimeAndStatusEndpoints(t *testing.T) {
	env := newStaffingTestEnv(t)
	ctx := context.Background()

	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionFullAccess)
	env.createGlobalCoworker(t, "dev", "Dev", "agy", PermissionWorkspaceWrite)

	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Runtime Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead"},
			{CoworkerID: "dev", ReportsTo: "lead"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := res.Workroom.ID

	// POST /v1/coworker/runtime
	code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/runtime", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("runtime expected 200, got %d: %v", code, body)
	}
	if body["allow_lead_staffing"] != true {
		t.Fatalf("expected allow_lead_staffing=true, got %v", body["allow_lead_staffing"])
	}
	if body["lead_permission_ceiling"] != PermissionFullAccess {
		t.Fatalf("expected lead_permission_ceiling=%q, got %v", PermissionFullAccess, body["lead_permission_ceiling"])
	}
	if int(body["room_member_count"].(float64)) != 2 || int(body["max_members"].(float64)) != MaxMembersPerWorkroom {
		t.Fatalf("unexpected member counts: %v", body)
	}
	runtimes, _ := body["runtimes"].([]any)
	if len(runtimes) != 2 {
		t.Fatalf("expected 2 allowed runtimes from guard (codex, agy), got %d: %v", len(runtimes), runtimes)
	}
	firstRT := runtimes[0].(map[string]any)
	if firstRT["cli"] != "codex" {
		t.Fatalf("expected first runtime codex, got %v", firstRT)
	}
	models := firstRT["models"].([]any)
	if len(models) != 2 || models[0] != "gpt-5" {
		t.Fatalf("expected real catalog models for codex, got %v", models)
	}

	// POST /v1/coworker/status
	sCode, sBody := env.postUDS(t, roomID, "lead", "/v1/coworker/status", map[string]any{})
	if sCode != http.StatusOK {
		t.Fatalf("status expected 200, got %d: %v", sCode, sBody)
	}
	if sBody["room_status"] != WorkroomStatusActive || int(sBody["member_count"].(float64)) != 2 {
		t.Fatalf("unexpected status summary: %v", sBody)
	}
	members := sBody["members"].([]any)
	if len(members) != 2 {
		t.Fatalf("expected 2 members in status, got %d", len(members))
	}
	var devRow map[string]any
	for _, raw := range members {
		row := raw.(map[string]any)
		if row["coworker_id"] == "dev" {
			devRow = row
			break
		}
	}
	if devRow == nil || devRow["cli"] != "agy" || devRow["cli_permission"] != PermissionWorkspaceWrite || devRow["reports_to"] != "lead" {
		t.Fatalf("unexpected dev status row: %v (all: %v)", devRow, members)
	}
}

func TestUDSMembersAndTalentFullLifecycle(t *testing.T) {
	env := newStaffingTestEnv(t)
	ctx := context.Background()

	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionFullAccess)
	env.createGlobalCoworker(t, "owner-dev", "Owner Dev", "codex", PermissionWorkspaceWrite)

	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Lifecycle Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:        []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := res.Workroom.ID

	// 1. Spawn a --global coworker cloned from owner-dev.
	code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":     "spawn",
		"id":         "lead-helper",
		"global":     true,
		"clone_from": "owner-dev",
		"name":       "Lead Helper",
		"role_tag":   "sub_lead",
		"reports_to": "lead",
	})
	if code != http.StatusOK {
		t.Fatalf("spawn global expected 200, got %d: %v", code, body)
	}
	if !env.hasEvent(protocol.EventCoworkerRosterUpdated) || !env.hasEvent(protocol.EventWorkroomUpdated) {
		t.Fatalf("expected roster_updated and workroom_updated events")
	}

	// 2. Talent list with scope=all + include_templates.
	tCode, tBody := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action":            "list",
		"scope":             "all",
		"include_templates": true,
	})
	if tCode != http.StatusOK {
		t.Fatalf("talent list expected 200, got %d: %v", tCode, tBody)
	}
	if len(tBody["templates"].([]any)) == 0 {
		t.Fatalf("expected starter templates in talent list")
	}

	// 3. Talent show & update on Lead-created global coworker.
	uCode, uBody := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"id":     "lead-helper",
		"title":  "Senior Helper",
		"runtime": map[string]any{
			"cli":   "codex",
			"model": "gpt-5",
		},
	})
	if uCode != http.StatusOK {
		t.Fatalf("talent update expected 200, got %d: %v", uCode, uBody)
	}
	memAfterUpd, err := env.store.GetWorkroomMember(roomID, "lead-helper")
	if err != nil || memAfterUpd.Title != "Senior Helper" {
		t.Fatalf("expected workroom_members.title synced to Senior Helper, got %+v err=%v", memAfterUpd, err)
	}

	// 4. Invite Owner-created coworker with task.
	iCode, iBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "invite",
		"id":     "owner-dev",
		"task":   "Implement endpoint",
	})
	if iCode != http.StatusOK || iBody["message_id"].(float64) <= 0 {
		t.Fatalf("invite with task expected 200 & message_id, got %d: %v", iCode, iBody)
	}
	// Wait for owner-dev turn to launch.
	select {
	case <-env.rt.callNotify:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for invited owner-dev turn")
	}

	// 5. Members update (role/mandate/workspace_access).
	muCode, muBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "owner-dev",
		"role_tag":         "assistant",
		"room_mandate":     "Focus on backend tests",
		"workspace_access": map[string]string{"ws-1": "ro"},
	})
	if muCode != http.StatusOK {
		t.Fatalf("member update expected 200, got %d: %v", muCode, muBody)
	}
	updatedDev, _ := env.store.GetWorkroomMember(roomID, "owner-dev")
	if updatedDev.RoleTag != RoleTagAssistant || updatedDev.RoomMandate != "Focus on backend tests" || updatedDev.WorkspaceAccess["ws-1"] != WorkspaceAccessRO {
		t.Fatalf("unexpected updated owner-dev member: %+v", updatedDev)
	}

	// 6. Members abort running owner-dev.
	aCode, aBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "abort",
		"id":     "owner-dev",
	})
	if aCode != http.StatusOK {
		t.Fatalf("member abort expected 200, got %d: %v", aCode, aBody)
	}
	_ = aBody

	// 7. Members refresh (hard mode -> force reset).
	rCode, rBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "refresh",
		"id":     "owner-dev",
		"mode":   "hard",
		"note":   "Fresh slate",
	})
	if rCode != http.StatusOK || rBody["status"] != RefreshStatusReset {
		t.Fatalf("member refresh hard expected 200/reset, got %d: %v", rCode, rBody)
	}

	// 8. Remove owner-dev WITHOUT destroy -> blueprint remains intact!
	rmCode, rmBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "remove",
		"id":     "owner-dev",
	})
	if rmCode != http.StatusOK {
		t.Fatalf("member remove expected 200, got %d: %v", rmCode, rmBody)
	}
	_ = rmBody
	if _, err := env.roster.Get("", "owner-dev"); err != nil {
		t.Fatalf("owner-dev global blueprint must remain after non-destroy remove: %v", err)
	}

	// 9. Remove lead-helper WITH --destroy -> deletes global blueprint too!
	rmdCode, rmdBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "lead-helper",
		"destroy": true,
	})
	if rmdCode != http.StatusOK {
		t.Fatalf("member remove --destroy expected 200, got %d: %v", rmdCode, rmdBody)
	}
	_ = rmdBody
	if _, err := env.roster.Get("", "lead-helper"); err == nil {
		t.Fatalf("lead-helper global blueprint should have been deleted by --destroy")
	}

	// Verify structured timeline system notices recorded actor_id and new RosterEventKinds.
	msgs, _, err := env.store.ListMessages(roomID, 0, 0, 100)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	seenKinds := make(map[string]bool)
	for _, msg := range msgs {
		if msg.Meta != nil && msg.Meta.ActorID == "lead" && msg.Meta.RosterEventKind != "" {
			seenKinds[msg.Meta.RosterEventKind] = true
		}
	}
	for _, wantKind := range []string{
		RosterEventKindMemberSpawned,
		RosterEventKindMemberJoined,
		RosterEventKindMemberUpdated,
		RosterEventKindMemberAborted,
		RosterEventKindMemberRefreshed,
		RosterEventKindMemberLeft,
		RosterEventKindMemberDestroyed,
	} {
		if !seenKinds[wantKind] {
			t.Errorf("missing expected timeline event kind %q with actor_id=lead (seen: %v)", wantKind, seenKinds)
		}
	}

	// Verify audit log recorded mutations.
	auditText := env.readAuditLog(t)
	for _, wantAction := range []string{
		"coworker_member_spawn",
		"coworker_talent_update",
		"coworker_member_invite",
		"coworker_member_update",
		"coworker_member_abort",
		"coworker_member_refresh",
		"coworker_member_remove",
	} {
		if !strings.Contains(auditText, wantAction) {
			t.Errorf("audit log missing action %q", wantAction)
		}
	}
}

func TestUDSStaffingSecurityGuardrailsAtomicityAndQuotas(t *testing.T) {
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		mcfg.MaxSpawnsPerTurn = 2
		mcfg.MaxSpawnsPerHour = 3
	})
	ctx := context.Background()

	// Lead has workspace-write on codex, and ONLY ro access on ws-1 (even though ws-1 room mount is rw!).
	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionWorkspaceWrite)
	env.createGlobalCoworker(t, "sub", "SubLead", "codex", PermissionWorkspaceWrite)
	env.createGlobalCoworker(t, "owner-admin", "Owner Admin", "codex", PermissionFullAccess)
	env.createGlobalCoworker(t, "owner-dev", "Owner Dev", "codex", PermissionWorkspaceWrite)

	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Security Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRO}},
			{CoworkerID: "sub", RoleTag: RoleTagSubLead, ReportsTo: "lead", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRO}},
			{CoworkerID: "owner-dev", ReportsTo: "lead", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRO}},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := res.Workroom.ID

	// Guardrail #1: Non-Lead (even sub_lead!) gets 403 on ALL talent and members endpoints.
	for _, action := range []string{"list", "show", "update", "delete"} {
		code, _ := env.postUDS(t, roomID, "sub", "/v1/coworker/talent", map[string]any{"action": action, "id": "owner-dev"})
		if code != http.StatusForbidden {
			t.Fatalf("sub_lead talent %s expected 403, got %d", action, code)
		}
	}
	for _, action := range []string{"spawn", "invite", "update", "remove", "abort", "refresh"} {
		code, _ := env.postUDS(t, roomID, "sub", "/v1/coworker/members", map[string]any{"action": action, "id": "owner-dev"})
		if code != http.StatusForbidden {
			t.Fatalf("sub_lead members %s expected 403, got %d", action, code)
		}
	}

	// Guardrail #2: allow_lead_staffing=false blocks all write ops (403), while talent list still works.
	allowFalse := false
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{RoomID: roomID, AllowLeadStaffing: &allowFalse}); err != nil {
		t.Fatalf("disable allow_lead_staffing: %v", err)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{"action": "spawn", "id": "blocked"}); code != http.StatusForbidden {
		t.Fatalf("expected 403 when allow_lead_staffing=false, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{"action": "update", "id": "owner-dev", "title": "X"}); code != http.StatusForbidden {
		t.Fatalf("expected 403 on talent update when allow_lead_staffing=false, got %d", code)
	}
	allowTrue := true
	if _, err := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{RoomID: roomID, AllowLeadStaffing: &allowTrue}); err != nil {
		t.Fatalf("re-enable allow_lead_staffing: %v", err)
	}

	// Guardrail #2b: Machine read-only mode blocks all write ops (403).
	env.mgr.OnModeChange(config.ModeReadOnly)
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{"action": "spawn", "id": "blocked-ro"}); code != http.StatusForbidden {
		t.Fatalf("expected 403 in read-only mode, got %d", code)
	}
	env.mgr.OnModeChange(config.ModeControl)

	// Guardrail #3a: CLI permission ceiling (Lead is workspace-write -> cannot spawn/invite full-access).
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":         "spawn",
		"id":             "priv-esc",
		"cli_permission": PermissionFullAccess,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for cli_permission escalation above Lead, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "invite",
		"id":     "owner-admin",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 when inviting coworker with higher permission than Lead, got %d", code)
	}

	// Guardrail #3b: Workspace access ceiling (Lead has ws-1=ro -> cannot spawn/update ws-1=rw,
	// and omitting workspace_access MUST explicitly inherit ro instead of escaping to room ws-1=rw!).
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "spawn",
		"id":               "rw-esc",
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRW},
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for workspace_access escalation above Lead, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "owner-dev",
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRW},
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for member update workspace_access escalation, got %d", code)
	}

	// Guardrail #3c: Cannot assign role_tag="lead" or remove/abort self.
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":   "spawn",
		"id":       "usurper",
		"role_tag": RoleTagLead,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for spawn with role_tag=lead, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":   "update",
		"id":       "owner-dev",
		"role_tag": RoleTagLead,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for update with role_tag=lead, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "remove",
		"id":     "lead",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for Lead removing itself, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "abort",
		"id":     "lead",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for Lead aborting itself, got %d", code)
	}

	// Guardrail #4a: Owner-created global coworkers cannot be modified or destroyed by Lead.
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"id":     "owner-dev",
		"title":  "Hacked",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for talent update on Owner-created coworker, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "delete",
		"id":     "owner-dev",
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for talent delete on Owner-created coworker, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "owner-dev",
		"destroy": true,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for member remove --destroy on Owner-created coworker, got %d", code)
	}
	// Verify owner-dev is STILL in room and still on disk (no partial mutation!).
	if _, err := env.store.GetWorkroomMember(roomID, "owner-dev"); err != nil {
		t.Fatalf("owner-dev should remain in room after rejected --destroy: %v", err)
	}
	if _, err := env.roster.Get("", "owner-dev"); err != nil {
		t.Fatalf("owner-dev blueprint should remain on disk: %v", err)
	}

	// Guardrail #5a: Atomic rollback on invalid org tree during spawn -> zero orphan files!
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":     "spawn",
		"id":         "orphan-check",
		"reports_to": "nonexistent-boss",
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid reports_to, got %d", code)
	}
	if _, err := os.Stat(filepath.Join(env.tmp, "workrooms", roomID, "coworkers", "orphan-check")); !os.IsNotExist(err) {
		t.Fatalf("failed spawn left orphan blueprint directory")
	}

	// Guardrail #3b + #3a positive check: cloning owner-admin (full-access) with omitted perm and omitted ws_access
	// automatically clamps perm to Lead ceiling (workspace-write) and ws-1 to Lead ceiling (ro)!
	code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":     "spawn",
		"id":         "clamped-clone",
		"global":     true,
		"clone_from": "owner-admin",
	})
	if code != http.StatusOK {
		t.Fatalf("clamped clone spawn expected 200, got %d: %v", code, body)
	}
	clonedDetail, err := env.roster.Get("", "clamped-clone")
	if err != nil {
		t.Fatalf("load clamped-clone: %v", err)
	}
	if clonedDetail.Summary.Permissions.CLIPermission != PermissionWorkspaceWrite {
		t.Fatalf("expected cloned permission auto-clamped to %q, got %q", PermissionWorkspaceWrite, clonedDetail.Summary.Permissions.CLIPermission)
	}
	clonedMem, err := env.store.GetWorkroomMember(roomID, "clamped-clone")
	if err != nil {
		t.Fatalf("load clamped-clone member: %v", err)
	}
	if clonedMem.WorkspaceAccess["ws-1"] != WorkspaceAccessRO {
		t.Fatalf("expected cloned member ws-1 access clamped to ro (matching Lead), got %+v", clonedMem.WorkspaceAccess)
	}

	// Guardrail #4b: Cannot destroy Lead-created global coworker while it is in another non-archived room.
	room2, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:      "Other Active Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:    []protocol.WorkroomMemberInviteSpec{{CoworkerID: "clamped-clone"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom room2: %v", err)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "clamped-clone",
		"destroy": true,
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 destroying global coworker in another active room, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "delete",
		"id":     "clamped-clone",
	}); code != http.StatusConflict {
		t.Fatalf("expected 409 talent deleting global coworker in active room, got %d", code)
	}
	// After archiving room2, remove --destroy in room1 succeeds!
	if _, err := env.mgr.ArchiveWorkroom(ctx, protocol.ArchiveWorkroomRequest{RoomID: room2.Workroom.ID}); err != nil {
		t.Fatalf("ArchiveWorkroom room2: %v", err)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "clamped-clone",
		"destroy": true,
	}); code != http.StatusOK {
		t.Fatalf("expected 200 destroying global coworker after other room archived, got %d", code)
	}

	// Guardrail #5b: Spawn rate limit quotas (MaxSpawnsPerTurn=2, MaxSpawnsPerHour=3).
	// Already used 1 spawn in current turnGen ("clamped-clone").
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-2",
	}); code != http.StatusOK {
		t.Fatalf("2nd spawn in turn expected 200, got %d", code)
	}
	// 3rd spawn in same turn hits MaxSpawnsPerTurn=2 -> 409!
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-3-turn-blocked",
	}); code != http.StatusConflict {
		t.Fatalf("3rd spawn in same turn expected 409, got %d", code)
	}
	// Advance Lead's turnGen to simulate next turn; 3rd hourly spawn succeeds, 4th hits MaxSpawnsPerHour=3 -> 409!
	env.mgr.mu.Lock()
	env.mgr.ensureMemberStateLocked(memberKey{roomID: roomID, coworkerID: "lead"}).turnGen++
	env.mgr.mu.Unlock()
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-3-next-turn",
	}); code != http.StatusOK {
		t.Fatalf("3rd hourly spawn in new turn expected 200, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-4-hour-blocked",
	}); code != http.StatusConflict {
		t.Fatalf("4th hourly spawn expected 409, got %d", code)
	}
}

func TestUDSCrossCLIFullAccessPolicyBlocked(t *testing.T) {
	env := newStaffingTestEnv(t)
	ctx := context.Background()

	// Lead has full-access on codex (allow_full_access=true), while agy has allow_full_access=false!
	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionFullAccess)
	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Cross-CLI Policy Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:        []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	if code, _ := env.postUDS(t, res.Workroom.ID, "lead", "/v1/coworker/members", map[string]any{
		"action":         "spawn",
		"id":             "agy-full",
		"runtime":        map[string]any{"cli": "agy"},
		"cli_permission": PermissionFullAccess,
	}); code != http.StatusForbidden {
		t.Fatalf("expected 403 for explicit full-access on CLI with allow_full_access=false, got %d", code)
	}
	// Disallowed CLI also rejected.
	if code, _ := env.postUDS(t, res.Workroom.ID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "spawn",
		"id":      "disallowed-cli",
		"runtime": map[string]any{"cli": "claude"},
	}); code == http.StatusOK {
		t.Fatalf("expected disallowed CLI spawn to fail, got 200")
	}
}

func TestUDSMemberSpawnCapacityCapRollbackNoOrphanDir(t *testing.T) {
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		mcfg.MaxSpawnsPerTurn = 30
		mcfg.MaxSpawnsPerHour = 30
	})
	ctx := context.Background()

	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionWorkspaceWrite)
	specs := []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}}
	for i := 1; i < MaxMembersPerWorkroom; i++ {
		id := "m-" + string(rune('a'+i-1))
		env.createGlobalCoworker(t, id, id, "codex", PermissionWorkspaceWrite)
		specs = append(specs, protocol.WorkroomMemberInviteSpec{CoworkerID: id})
	}
	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Full Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:        specs,
	})
	if err != nil {
		t.Fatalf("CreateWorkroom full: %v", err)
	}
	roomID := res.Workroom.ID

	// 17th member spawn fails and leaves zero orphan files in room or global dir.
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "overflow-ephemeral",
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 when room full, got %d", code)
	}
	if _, err := os.Stat(filepath.Join(env.tmp, "workrooms", roomID, "coworkers", "overflow-ephemeral")); !os.IsNotExist(err) {
		t.Fatalf("overflow ephemeral spawn left orphan dir")
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "overflow-global",
		"global": true,
	}); code != http.StatusBadRequest {
		t.Fatalf("expected 400 when room full (global), got %d", code)
	}
	if _, err := os.Stat(filepath.Join(env.tmp, "coworkers", "overflow-global")); !os.IsNotExist(err) {
		t.Fatalf("overflow global spawn left orphan dir")
	}
}

// Keep unused import check satisfied if runtime package is used for status/pending checks.
var _ = runtime.SessionKey{}
