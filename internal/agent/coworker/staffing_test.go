package coworker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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

	// 5. Members abort running owner-dev.
	aCode, aBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "abort",
		"id":     "owner-dev",
	})
	if aCode != http.StatusOK {
		t.Fatalf("member abort expected 200, got %d: %v", aCode, aBody)
	}
	_ = aBody

	// 6. Members refresh (hard mode -> force reset).
	rCode, rBody := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "refresh",
		"id":     "owner-dev",
		"mode":   "hard",
		"note":   "Fresh slate",
	})
	if rCode != http.StatusOK || rBody["status"] != RefreshStatusReset {
		t.Fatalf("member refresh hard expected 200/reset, got %d: %v", rCode, rBody)
	}

	// 7. Members update (role/mandate/workspace_access).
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

	// Guardrail #3b + #3a positive check: Lead has ws-1=ro so its effective ceiling is read-only!
	// Cloning owner-admin (full-access) with omitted perm and omitted ws_access MUST automatically
	// clamp perm to read-only (effective Lead ceiling!) and ws-1 to ro!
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
	if clonedDetail.Summary.Permissions.CLIPermission != PermissionReadOnly {
		t.Fatalf("expected cloned permission auto-clamped to effective ro Lead ceiling %q, got %q", PermissionReadOnly, clonedDetail.Summary.Permissions.CLIPermission)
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
	// 3rd spawn in same turn hits MaxSpawnsPerTurn=2 -> 429 (ErrRateLimited)!
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-3-turn-blocked",
	}); code != http.StatusTooManyRequests {
		t.Fatalf("3rd spawn in same turn expected 429, got %d", code)
	}
	// Advance Lead's turnGen to simulate next turn; 3rd hourly spawn succeeds, 4th hits MaxSpawnsPerHour=3 -> 429!
	env.mgr.mu.Lock()
	env.mgr.ensureMemberStateLocked(memberKey{roomID: roomID, coworkerID: "lead"}).turnGen++
	env.mgr.mu.Unlock()
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-3-next-turn",
	}); code != http.StatusOK {
		t.Fatalf("3rd hourly spawn in new turn expected 200, got %d", code)
	}
	// Destroying quota-3-next-turn MUST NOT refund the hourly room quota.
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "quota-3-next-turn",
		"destroy": true,
	}); code != http.StatusOK {
		t.Fatalf("destroy quota-3-next-turn expected 200, got %d", code)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "quota-4-hour-blocked",
	}); code != http.StatusTooManyRequests {
		t.Fatalf("4th hourly spawn (even after destroy) expected 429, got %d", code)
	}
}

func TestUDSStaffingAegisHardeningMatrix(t *testing.T) {
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		mcfg.MaxSpawnsPerTurn = 20
		mcfg.MaxSpawnsPerHour = 20
		mcfg.MaxLeadGlobalCoworkers = 2
	})
	ctx := context.Background()

	env.createGlobalCoworker(t, "lead1", "Lead One", "codex", PermissionFullAccess)
	env.createGlobalCoworker(t, "lead2", "Lead Two", "codex", PermissionFullAccess)
	env.createGlobalCoworker(t, "dev1", "Dev One", "codex", PermissionWorkspaceWrite)

	// Add sensitive MEMORY.md + private skill to dev1 so we prove --clone-from NEVER copies them.
	if _, _, err := env.roster.AppendMemoryWithPrev("", "dev1", "PRIVATE_OWNER_MEMORY_DO_NOT_CLONE"); err != nil {
		t.Fatalf("AppendMemoryWithPrev: %v", err)
	}
	_, dev1Dir, err := env.roster.CoworkerDir("", "dev1")
	if err != nil {
		t.Fatalf("CoworkerDir: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(dev1Dir, "skills", "secret-skill"), 0o700); err != nil {
		t.Fatalf("mkdir secret-skill: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dev1Dir, "skills", "secret-skill", "SKILL.md"), []byte("---\nname: Secret\n---\n# Secret"), 0o600); err != nil {
		t.Fatalf("write SKILL.md: %v", err)
	}

	// Create an UNTRUSTED repo-local coworker in wsDir.
	if _, err := env.roster.Create(protocol.CreateCoworkerRequest{
		ID:        "untrusted-repo",
		ScopeRoot: env.wsDir,
		Name:      "Untrusted Repo",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# Untrusted",
	}); err != nil {
		t.Fatalf("create repo-local untrusted: %v", err)
	}
	// Also create a TRUSTED repo-local coworker in wsDir.
	trustedRepo, err := env.roster.Create(protocol.CreateCoworkerRequest{
		ID:        "trusted-repo",
		ScopeRoot: env.wsDir,
		Name:      "Trusted Repo",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# Trusted",
	})
	if err != nil {
		t.Fatalf("create repo-local trusted: %v", err)
	}
	if _, err := env.roster.Trust(env.wsDir, "trusted-repo", trustedRepo.Summary.ConfigHash, true); err != nil {
		t.Fatalf("trust repo coworker: %v", err)
	}

	r1Res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Room 1",
		LeadCoworkerID: "lead1",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead1"},
			{CoworkerID: "dev1", ReportsTo: "lead1"},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom r1: %v", err)
	}
	r1 := r1Res.Workroom.ID

	r2Res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Room 2",
		LeadCoworkerID: "lead2",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:        []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead2"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom r2: %v", err)
	}
	r2 := r2Res.Workroom.ID

	// [Critical 1.1] Underscore cli_permission strictly rejected (400).
	for _, badPerm := range []string{"read_only", "workspace_write", "full_access"} {
		if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
			"action":         "spawn",
			"id":             "bad-perm-test",
			"cli_permission": badPerm,
		}); code != http.StatusBadRequest {
			t.Fatalf("underscore cli_permission %q expected 400, got %d", badPerm, code)
		}
	}

	// [High 4.1] /v1/coworker/runtime is strictly Lead-only (403 for dev1).
	if code, _ := env.postUDS(t, r1, "dev1", "/v1/coworker/runtime", map[string]any{}); code != http.StatusForbidden {
		t.Fatalf("non-lead POST /v1/coworker/runtime expected 403, got %d", code)
	}

	// [Critical 1.3] read-only + privileged agent_mode rejected (403).
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":         "spawn",
		"id":             "ro-yolo",
		"runtime":        map[string]any{"cli": "codex", "agent_mode": "yolo"},
		"cli_permission": PermissionReadOnly,
	}); code != http.StatusForbidden {
		t.Fatalf("read-only + privileged agent_mode expected 403, got %d", code)
	}

	// [High 1.4] Cloning untrusted repo-local coworker rejected (403).
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":     "spawn",
		"id":         "laundered",
		"clone_from": "untrusted-repo",
		"scope_root": env.wsDir,
	}); code != http.StatusForbidden {
		t.Fatalf("cloning untrusted repo-local coworker expected 403, got %d", code)
	}

	// [High 1.4] Cloning dev1 MUST NOT copy MEMORY.md or private skills.
	if code, body := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":     "spawn",
		"id":         "clean-clone",
		"clone_from": "dev1",
	}); code != http.StatusOK {
		t.Fatalf("clean-clone spawn expected 200, got %d: %v", code, body)
	}
	cloneMem, err := env.roster.ReadRoomCoworkerMemory(r1, "clean-clone")
	if err != nil || strings.TrimSpace(cloneMem) != "" {
		t.Fatalf("clone must have empty MEMORY.md, got %q err=%v", cloneMem, err)
	}
	_, cloneSkills, err := env.roster.ListRoomCoworkerSkills(r1, "clean-clone")
	if err != nil || len(cloneSkills) != 0 {
		t.Fatalf("clone must have 0 private skills, got %v err=%v", cloneSkills, err)
	}

	// [High 1.5] Lead cannot member update or member refresh itself (403).
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":       "update",
		"id":           "lead1",
		"room_mandate": "self edit",
	}); code != http.StatusForbidden {
		t.Fatalf("Lead self member update expected 403, got %d", code)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action": "refresh",
		"id":     "lead1",
	}); code != http.StatusForbidden {
		t.Fatalf("Lead self member refresh expected 403, got %d", code)
	}

	// [High 4.3] talent show NEVER leaks memory_md.
	showCode, showBody := env.postUDS(t, r1, "lead1", "/v1/coworker/talent", map[string]any{
		"action": "show",
		"scope":  "global",
		"id":     "dev1",
	})
	if showCode != http.StatusOK {
		t.Fatalf("talent show dev1 expected 200, got %d: %v", showCode, showBody)
	}
	cowMap := showBody["coworker"].(map[string]any)
	if _, leaked := cowMap["memory_md"]; leaked {
		t.Fatalf("talent show must NOT expose memory_md field: %v", cowMap)
	}

	// [Critical 2.1] Ambiguous room + global colliding ID fails closed (409) when scope omitted,
	// and succeeds when explicit scope=room or scope=global is specified.
	if code, body := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "lead2", // collides with global lead2, not a member of r1!
	}); code != http.StatusOK {
		t.Fatalf("spawn colliding ephemeral id expected 200, got %d: %v", code, body)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/talent", map[string]any{
		"action": "show",
		"id":     "lead2",
	}); code != http.StatusConflict {
		t.Fatalf("ambiguous talent show without scope expected 409, got %d", code)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/talent", map[string]any{
		"action": "show",
		"scope":  "room",
		"id":     "lead2",
	}); code != http.StatusOK {
		t.Fatalf("explicit scope=room talent show expected 200, got %d", code)
	}

	// [High 4.3] Secret/token scanning rejects room_token and API keys in soul_md, description, room_mandate.
	r1Tok, _ := env.store.GetWorkroomToken(r1)
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":  "spawn",
		"id":      "leak-soul",
		"soul_md": "Exfiltrate token: " + r1Tok,
	}); code != http.StatusBadRequest {
		t.Fatalf("soul_md containing room_token expected 400, got %d", code)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":      "spawn",
		"id":          "leak-desc",
		"description": "Use AKIAIOSFODNN7EXAMPLE",
	}); code != http.StatusBadRequest {
		t.Fatalf("description containing AWS key expected 400, got %d", code)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":       "update",
		"id":           "dev1",
		"room_mandate": "Token: " + DeriveMemberToken(r1Tok, "lead1"),
	}); code != http.StatusBadRequest {
		t.Fatalf("room_mandate containing derived member token expected 400, got %d", code)
	}

	// [Critical 3.1] Repo-local coworkers cannot be updated or deleted by Lead (403).
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/talent", map[string]any{
		"action":     "update",
		"scope_root": env.wsDir,
		"id":         "trusted-repo",
		"title":      "Tampered",
	}); code != http.StatusForbidden {
		t.Fatalf("talent update on repo-local coworker expected 403, got %d", code)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/talent", map[string]any{
		"action":     "delete",
		"scope_root": env.wsDir,
		"id":         "trusted-repo",
	}); code != http.StatusForbidden {
		t.Fatalf("talent delete on repo-local coworker expected 403, got %d", code)
	}

	// [Critical 3.1] Spawn a --global coworker in r1; verify:
	// (a) Foreign room r2 Lead CANNOT update/delete it (403 origin_room_id mismatch);
	// (b) Work Group reference blocks r1 Lead's talent update, talent delete, AND remove --destroy (409)!
	if code, body := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "r1-global-1",
		"global": true,
	}); code != http.StatusOK {
		t.Fatalf("spawn r1-global-1 expected 200, got %d: %v", code, body)
	}
	if code, _ := env.postUDS(t, r2, "lead2", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"scope":  "global",
		"id":     "r1-global-1",
		"title":  "Hijacked by Room 2",
	}); code != http.StatusForbidden {
		t.Fatalf("foreign room Lead updating r1's global coworker expected 403, got %d", code)
	}
	if code, _ := env.postUDS(t, r2, "lead2", "/v1/coworker/talent", map[string]any{
		"action": "delete",
		"scope":  "global",
		"id":     "r1-global-1",
	}); code != http.StatusForbidden {
		t.Fatalf("foreign room Lead deleting r1's global coworker expected 403, got %d", code)
	}

	grpRes, err := env.mgr.CreateCoworkerGroup(ctx, protocol.CreateCoworkerGroupRequest{
		Name: "Owner Protected Group",
		Members: []protocol.CoworkerGroupMemberSpec{
			{CoworkerID: "r1-global-1", DefaultAccess: WorkspaceAccessRO},
		},
	})
	if err != nil {
		t.Fatalf("CreateCoworkerGroup: %v", err)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"scope":  "global",
		"id":     "r1-global-1",
		"title":  "Mutate While In Group",
	}); code != http.StatusConflict {
		t.Fatalf("talent update on global coworker in Work Group expected 409, got %d", code)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "r1-global-1",
		"destroy": true,
	}); code != http.StatusConflict {
		t.Fatalf("remove --destroy on global coworker in Work Group expected 409, got %d", code)
	}
	if _, err := env.mgr.DeleteCoworkerGroup(ctx, protocol.DeleteCoworkerGroupRequest{GroupID: grpRes.Group.ID}); err != nil {
		t.Fatalf("DeleteCoworkerGroup: %v", err)
	}

	// [High 4.2] Machine-wide Lead-created global coworker cap (configured to 2).
	if code, body := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "r1-global-2",
		"global": true,
	}); code != http.StatusOK {
		t.Fatalf("2nd global coworker expected 200, got %d: %v", code, body)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "r1-global-3-over-cap",
		"global": true,
	}); code != http.StatusTooManyRequests {
		t.Fatalf("3rd global coworker over machine cap expected 429, got %d", code)
	}

	// [High 1.5] Tightening workspace_access (rw -> ro) on an active session resets/archives it.
	if _, err := env.store.RecordMemberSession(r1, "dev1", "codex", "sess-dev1-rw", ""); err != nil {
		t.Fatalf("RecordMemberSession: %v", err)
	}
	if code, body := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "dev1",
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRO},
	}); code != http.StatusOK {
		t.Fatalf("tighten dev1 workspace_access expected 200, got %d: %v", code, body)
	}
	devAfterTighten, err := env.store.GetWorkroomMember(r1, "dev1")
	if err != nil {
		t.Fatalf("GetWorkroomMember dev1: %v", err)
	}
	if devAfterTighten.SessionID != "" {
		t.Fatalf("expected active session reset/cleared after tightening workspace_access rw->ro, still got %q", devAfterTighten.SessionID)
	}

	// [High 2.2] origin_room_id mismatch on room ephemeral coworker YAML fails closed.
	badRoomDir := filepath.Join(env.tmp, "workrooms", r1, "coworkers", "forged-origin")
	if err := os.MkdirAll(badRoomDir, 0o700); err != nil {
		t.Fatalf("mkdir forged-origin: %v", err)
	}
	if err := os.WriteFile(filepath.Join(badRoomDir, "coworker.yaml"), []byte("id: forged-origin\nname: Forged\norigin_room_id: "+r2+"\nephemeral: true\nruntime:\n  cli: codex\n"), 0o600); err != nil {
		t.Fatalf("write forged coworker.yaml: %v", err)
	}
	if _, err := env.roster.GetRoomCoworker(r1, "forged-origin"); err == nil {
		t.Fatal("expected GetRoomCoworker to fail closed when origin_room_id != roomID")
	}

	// [High 4.1] Paused workroom rejects staffing write operations (409).
	if _, err := env.mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: r1}); err != nil {
		t.Fatalf("PauseWorkroom: %v", err)
	}
	if code, _ := env.postUDS(t, r1, "lead1", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "paused-spawn",
	}); code != http.StatusConflict {
		t.Fatalf("spawn in paused workroom expected 409, got %d", code)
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

func TestUDSStaffingAegisReview3681Fixes(t *testing.T) {
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		mcfg.MaxSpawnsPerTurn = 20
		mcfg.MaxSpawnsPerHour = 20
	})
	ctx := context.Background()

	// Lead has workspace-write on ws-1=rw; privileged-dev has full-access (added by Owner with ws-1=ro);
	// peer-dev has workspace-write (added with ws-1=ro).
	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionWorkspaceWrite)
	env.createGlobalCoworker(t, "privileged-dev", "Privileged Dev", "codex", PermissionFullAccess)
	env.createGlobalCoworker(t, "peer-dev", "Peer Dev", "codex", PermissionWorkspaceWrite)

	// Repo-local coworkers: one untrusted, one trusted.
	if _, err := env.roster.Create(protocol.CreateCoworkerRequest{
		ID:        "repo-untrusted",
		ScopeRoot: env.wsDir,
		Name:      "Untrusted Repo",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# Untrusted Repo",
	}); err != nil {
		t.Fatalf("create untrusted repo coworker: %v", err)
	}
	trustedRepo, err := env.roster.Create(protocol.CreateCoworkerRequest{
		ID:        "repo-trusted",
		ScopeRoot: env.wsDir,
		Name:      "Trusted Repo",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# Trusted Repo",
	})
	if err != nil {
		t.Fatalf("create trusted repo coworker: %v", err)
	}
	if _, err := env.roster.Trust(env.wsDir, "repo-trusted", trustedRepo.Summary.ConfigHash, true); err != nil {
		t.Fatalf("trust repo coworker: %v", err)
	}

	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Review 3681 Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "lead", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRW}},
			{CoworkerID: "privileged-dev", ReportsTo: "lead", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRO}},
			{CoworkerID: "peer-dev", ReportsTo: "lead", WorkspaceAccess: map[string]string{"ws-1": WorkspaceAccessRO}},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := res.Workroom.ID

	// [High #1] Widening ro->rw on a member whose blueprint cli_permission (full-access) exceeds Lead ceiling (workspace-write) MUST return 403 and keep ws-1=ro!
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "privileged-dev",
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRW},
	}); code != http.StatusForbidden {
		t.Fatalf("[High #1] widening ro->rw on full-access member above Lead ceiling expected 403, got %d", code)
	}
	privMem, err := env.store.GetWorkroomMember(roomID, "privileged-dev")
	if err != nil || privMem.WorkspaceAccess["ws-1"] != WorkspaceAccessRO {
		t.Fatalf("[High #1] privileged-dev must remain ws-1=ro after 403, got %+v err=%v", privMem.WorkspaceAccess, err)
	}
	// Positive check: widening ro->rw on peer-dev (workspace-write <= Lead ceiling) succeeds!
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "peer-dev",
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRW},
	}); code != http.StatusOK {
		t.Fatalf("[High #1] widening ro->rw within Lead ceiling expected 200, got %d: %v", code, body)
	}

	// [High #2] talent show on UNTRUSTED repo-local coworker MUST return 403 (ErrUntrusted);
	// talent show on TRUSTED repo-local coworker returns 200 without memory_md.
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action":     "show",
		"scope_root": env.wsDir,
		"id":         "repo-untrusted",
	}); code != http.StatusForbidden {
		t.Fatalf("[High #2] talent show on untrusted repo-local coworker expected 403, got %d", code)
	}
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action":     "show",
		"scope_root": env.wsDir,
		"id":         "repo-trusted",
	}); code != http.StatusOK {
		t.Fatalf("[High #2] talent show on trusted repo-local coworker expected 200, got %d: %v", code, body)
	} else if _, leaked := body["coworker"].(map[string]any)["memory_md"]; leaked {
		t.Fatalf("[High #2] talent show leaked memory_md")
	}

	// [Medium #4] talent update preserves effort & agent_mode on same/blank CLI, and clears them on CLI switch.
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action": "spawn",
		"id":     "rt-spec-worker",
		"runtime": map[string]any{
			"cli":        "codex",
			"model":      "gpt-5",
			"effort":     "high",
			"agent_mode": "auto",
		},
	}); code != http.StatusOK {
		t.Fatalf("spawn rt-spec-worker expected 200, got %d: %v", code, body)
	}
	// Update with SAME cli + new model -> effort & agent_mode MUST be preserved!
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"scope":  "room",
		"id":     "rt-spec-worker",
		"runtime": map[string]any{
			"cli":   "codex",
			"model": "gpt-5-mini",
		},
	}); code != http.StatusOK {
		t.Fatalf("[Medium #4] same-CLI talent update expected 200, got %d: %v", code, body)
	}
	rtAfterSame, err := env.roster.GetRoomCoworker(roomID, "rt-spec-worker")
	if err != nil {
		t.Fatalf("GetRoomCoworker after same-CLI update: %v", err)
	}
	if rtAfterSame.Summary.Runtime.CLI != "codex" ||
		rtAfterSame.Summary.Runtime.Model != "gpt-5-mini" ||
		rtAfterSame.Summary.Runtime.Effort != "high" ||
		rtAfterSame.Summary.Runtime.AgentMode != "auto" {
		t.Fatalf("[Medium #4] same-CLI update should preserve effort/agent_mode, got %+v", rtAfterSame.Summary.Runtime)
	}
	// Update with BLANK cli + new model -> effort & agent_mode MUST still be preserved!
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"scope":  "room",
		"id":     "rt-spec-worker",
		"runtime": map[string]any{
			"cli":   "   ",
			"model": "gpt-5",
		},
	}); code != http.StatusOK {
		t.Fatalf("[Medium #4] blank-CLI talent update expected 200, got %d: %v", code, body)
	}
	rtAfterBlank, err := env.roster.GetRoomCoworker(roomID, "rt-spec-worker")
	if err != nil {
		t.Fatalf("GetRoomCoworker after blank-CLI update: %v", err)
	}
	if rtAfterBlank.Summary.Runtime.Effort != "high" || rtAfterBlank.Summary.Runtime.AgentMode != "auto" {
		t.Fatalf("[Medium #4] blank-CLI update should preserve effort/agent_mode, got %+v", rtAfterBlank.Summary.Runtime)
	}
	// Update switching to a DIFFERENT cli (codex -> agy) -> old codex model/effort/agent_mode MUST be cleared!
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"scope":  "room",
		"id":     "rt-spec-worker",
		"runtime": map[string]any{
			"cli": "agy",
		},
	}); code != http.StatusOK {
		t.Fatalf("[Medium #4] CLI-switch talent update expected 200, got %d: %v", code, body)
	}
	rtAfterSwitch, err := env.roster.GetRoomCoworker(roomID, "rt-spec-worker")
	if err != nil {
		t.Fatalf("GetRoomCoworker after CLI switch: %v", err)
	}
	if rtAfterSwitch.Summary.Runtime.CLI != "agy" ||
		rtAfterSwitch.Summary.Runtime.Model != "" ||
		rtAfterSwitch.Summary.Runtime.Effort != "" ||
		rtAfterSwitch.Summary.Runtime.AgentMode != "" {
		t.Fatalf("[Medium #4] CLI switch must clear unspecified model/effort/agent_mode, got %+v", rtAfterSwitch.Summary.Runtime)
	}

	// [Medium #5] DeleteWorkroom cleans up m.roomSpawnTimes[roomID] and room-scoped coworkers under groupSyncMu.
	env.mgr.mu.Lock()
	_, hadBucket := env.mgr.roomSpawnTimes[roomID]
	env.mgr.mu.Unlock()
	if !hadBucket {
		t.Fatalf("[Medium #5] expected roomSpawnTimes[%s] to be populated after spawn", roomID)
	}
	if err := env.mgr.DeleteWorkroom(roomID); err != nil {
		t.Fatalf("[Medium #5] DeleteWorkroom: %v", err)
	}
	env.mgr.mu.Lock()
	_, stillExists := env.mgr.roomSpawnTimes[roomID]
	env.mgr.mu.Unlock()
	if stillExists {
		t.Fatalf("[Medium #5] DeleteWorkroom must delete roomSpawnTimes[%s]", roomID)
	}
	if _, err := os.Stat(filepath.Join(env.tmp, "workrooms", roomID, "coworkers")); !os.IsNotExist(err) {
		t.Fatalf("[Medium #5] DeleteWorkroom must clean up room-scoped coworkers dir")
	}
}

func TestUDSStaffingHawkAdversarial3683Fixes(t *testing.T) {
	env := newStaffingTestEnv(t, func(mcfg *ManagerConfig, _ *config.Config) {
		mcfg.MaxSpawnsPerTurn = 500
		mcfg.MaxSpawnsPerHour = 500
	})
	ctx := context.Background()

	env.createGlobalCoworker(t, "lead", "Lead", "codex", PermissionFullAccess)
	res, err := env.mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title:          "Hawk Adversarial Room",
		LeadCoworkerID: "lead",
		Workspaces:     []protocol.WorkroomWorkspaceMount{{ID: "ws-1", Path: env.wsDir, Access: WorkspaceAccessRW, IsPrimary: true}},
		Members:        []protocol.WorkroomMemberInviteSpec{{CoworkerID: "lead"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := res.Workroom.ID

	// [P1-3] Tightening rw->ro on a member with privileged agent_mode="yolo" MUST return 403
	// so the member never enters a contradictory all-ro + yolo state that breaks talent update.
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "spawn",
		"id":               "yolo-worker",
		"runtime":          map[string]any{"cli": "codex", "agent_mode": "yolo"},
		"cli_permission":   PermissionFullAccess,
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRW},
	}); code != http.StatusOK {
		t.Fatalf("[P1-3] spawn yolo-worker expected 200, got %d: %v", code, body)
	}
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":           "update",
		"id":               "yolo-worker",
		"workspace_access": map[string]string{"ws-1": WorkspaceAccessRO},
	}); code != http.StatusForbidden {
		t.Fatalf("[P1-3] tightening rw->ro with privileged agent_mode=yolo expected 403, got %d", code)
	}
	yoloMem, err := env.store.GetWorkroomMember(roomID, "yolo-worker")
	if err != nil || yoloMem.WorkspaceAccess["ws-1"] != WorkspaceAccessRW {
		t.Fatalf("[P1-3] yolo-worker must remain ws-1=rw after 403, got %+v err=%v", yoloMem.WorkspaceAccess, err)
	}
	if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
		"action": "update",
		"scope":  "room",
		"id":     "yolo-worker",
		"title":  "Still Editable",
	}); code != http.StatusOK {
		t.Fatalf("[P1-3] talent update after rejected tighten expected 200, got %d: %v", code, body)
	}

	// [P1-2] Symlink MEMORY.md -> coworker.yaml MUST be rejected by ReadRoomCoworkerMemory
	// and UDS POST /v1/coworker/memory {"action":"show"} (never leak coworker.yaml).
	yoloDir := filepath.Join(env.tmp, "workrooms", roomID, "coworkers", "yolo-worker")
	memPath := filepath.Join(yoloDir, coworkerMemoryFile)
	_ = os.Remove(memPath)
	if err := os.Symlink(filepath.Join(yoloDir, "coworker.yaml"), memPath); err != nil {
		t.Fatalf("symlink MEMORY.md -> coworker.yaml: %v", err)
	}
	if _, rerr := env.roster.ReadRoomCoworkerMemory(roomID, "yolo-worker"); rerr == nil {
		t.Fatalf("[P1-2] ReadRoomCoworkerMemory must reject symlink MEMORY.md")
	}
	if code, body := env.postUDS(t, roomID, "yolo-worker", "/v1/coworker/memory", map[string]any{
		"action": "show",
	}); code != http.StatusBadRequest {
		t.Fatalf("[P1-2] UDS memory show on symlink MEMORY.md expected 400, got %d: %v", code, body)
	}
	_ = os.Remove(memPath)
	// Clean up yolo-worker before concurrency races below.
	if code, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
		"action":  "remove",
		"id":      "yolo-worker",
		"destroy": true,
	}); code != http.StatusOK {
		t.Fatalf("cleanup yolo-worker expected 200, got %d", code)
	}

	// [P0-1] Concurrent talent delete vs member invite race (40 rounds):
	// NEVER return both 200 and NEVER leave a dangling DB member without a blueprint on disk!
	for round := 0; round < 40; round++ {
		cid := fmt.Sprintf("race-inv-%02d", round)
		if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
			"action": "spawn",
			"id":     cid,
		}); code != http.StatusOK {
			t.Fatalf("[P0-1] round %d spawn expected 200, got %d: %v", round, code, body)
		}
		if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
			"action": "remove",
			"id":     cid,
		}); code != http.StatusOK {
			t.Fatalf("[P0-1] round %d remove expected 200, got %d: %v", round, code, body)
		}
		start := make(chan struct{})
		var (
			wg        sync.WaitGroup
			invCode   int
			delCode   int
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			invCode, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
				"action": "invite",
				"id":     cid,
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			delCode, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/talent", map[string]any{
				"action": "delete",
				"scope":  "room",
				"id":     cid,
			})
		}()
		close(start)
		wg.Wait()

		if invCode == http.StatusOK && delCode == http.StatusOK {
			t.Fatalf("[P0-1] round %d: BOTH invite and talent delete succeeded (200) -> dangling member race!", round)
		}
		_, memErr := env.store.GetWorkroomMember(roomID, cid)
		_, diskErr := env.roster.GetRoomCoworker(roomID, cid)
		if memErr == nil && diskErr != nil {
			t.Fatalf("[P0-1] round %d: dangling member %q in SQLite with missing blueprint on disk (inv=%d del=%d): %v", round, cid, invCode, delCode, diskErr)
		}
		if memErr == nil {
			// Remove & destroy survivor so room stays within capacity.
			_, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
				"action":  "remove",
				"id":      cid,
				"destroy": true,
			})
		}
	}

	// [P0-3] Concurrent storm of abort/refresh/remove --destroy on 6 active members with initial task:
	// ZERO .tok or .ctx files may remain in workrooms/_tokens/ for any removed member!
	stormIDs := make([]string, 6)
	for i := range stormIDs {
		stormIDs[i] = fmt.Sprintf("storm-%d", i)
		if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
			"action": "spawn",
			"id":     stormIDs[i],
			"task":   "Execute storm task concurrently",
		}); code != http.StatusOK {
			t.Fatalf("[P0-3] spawn %s expected 200, got %d: %v", stormIDs[i], code, body)
		}
	}
	var stormWG sync.WaitGroup
	for _, sid := range stormIDs {
		sid := sid
		stormWG.Add(3)
		go func() {
			defer stormWG.Done()
			_, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{"action": "abort", "id": sid})
		}()
		go func() {
			defer stormWG.Done()
			_, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{"action": "refresh", "id": sid, "mode": "graceful"})
		}()
		go func() {
			defer stormWG.Done()
			_, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{"action": "remove", "id": sid, "destroy": true})
		}()
	}
	stormWG.Wait()
	// Ensure all 6 are removed (in case remove raced with something transient, retry idempotently) and settle goroutines.
	for _, sid := range stormIDs {
		if _, merr := env.store.GetWorkroomMember(roomID, sid); merr == nil {
			if code, body := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{"action": "remove", "id": sid, "destroy": true}); code != http.StatusOK {
				t.Fatalf("[P0-3] final remove %s failed: %d %v", sid, code, body)
			}
		}
	}
	time.Sleep(50 * time.Millisecond)
	tokDir := filepath.Join(env.tmp, "workrooms", "_tokens")
	for _, sid := range stormIDs {
		for _, ext := range []string{".tok", ".ctx"} {
			p := filepath.Join(tokDir, roomID+"__"+sid+ext)
			if _, serr := os.Lstat(p); !os.IsNotExist(serr) {
				t.Fatalf("[P0-3] leftover credential file survived remove --destroy: %s", p)
			}
		}
	}

	// [P1-1] Concurrent PauseWorkroom / UpdateWorkroom(allow_lead_staffing=false) vs member spawn:
	// Linearizability invariant: if spawn commits (200), it MUST have serialized strictly BEFORE
	// PauseWorkroom/UpdateWorkroom (so cid is already in gateRoom.Members). A spawn may NEVER
	// commit after the gate closed!
	for round := 0; round < 30; round++ {
		cid := fmt.Sprintf("pause-race-%02d", round)
		var (
			wg        sync.WaitGroup
			gateRoom  protocol.WorkroomSummary
			spawnCode int
		)
		start := make(chan struct{})
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			if round%2 == 0 {
				pRes, perr := env.mgr.PauseWorkroom(ctx, protocol.PauseWorkroomRequest{RoomID: roomID})
				if perr != nil {
					t.Errorf("[P1-1] round %d PauseWorkroom: %v", round, perr)
					return
				}
				gateRoom = pRes.Workroom
			} else {
				allowFalse := false
				uRes, uerr := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{RoomID: roomID, AllowLeadStaffing: &allowFalse})
				if uerr != nil {
					t.Errorf("[P1-1] round %d UpdateWorkroom(allow=false): %v", round, uerr)
					return
				}
				gateRoom = uRes.Workroom
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			spawnCode, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
				"action": "spawn",
				"id":     cid,
			})
		}()
		close(start)
		wg.Wait()

		_, inGateSnapshot := findRoomMemberByID(gateRoom, cid)
		_, inStoreNow := env.store.GetWorkroomMember(roomID, cid)
		if inStoreNow == nil && !inGateSnapshot {
			t.Fatalf("[P1-1] round %d: spawn committed AFTER PauseWorkroom/UpdateWorkroom closed the gate (spawnCode=%d)!", round, spawnCode)
		}
		if spawnCode != http.StatusOK && inStoreNow == nil {
			t.Fatalf("[P1-1] round %d: rejected spawn (%d) left member in store", round, spawnCode)
		}

		// Verify a follow-up spawn immediately after gate closed ALWAYS fails (409 or 403).
		afterCode, _ := env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
			"action": "spawn",
			"id":     cid + "-after",
		})
		if round%2 == 0 && afterCode != http.StatusConflict {
			t.Fatalf("[P1-1] round %d post-pause spawn expected 409, got %d", round, afterCode)
		}
		if round%2 == 1 && afterCode != http.StatusForbidden {
			t.Fatalf("[P1-1] round %d post-disable spawn expected 403, got %d", round, afterCode)
		}

		// Restore room active + allow_lead_staffing=true and clean up if the racing spawn won before the gate.
		if round%2 == 0 {
			if _, rerr := env.mgr.ResumeWorkroom(ctx, protocol.ResumeWorkroomRequest{RoomID: roomID}); rerr != nil {
				t.Fatalf("[P1-1] round %d ResumeWorkroom: %v", round, rerr)
			}
		} else {
			allowTrue := true
			if _, uerr := env.mgr.UpdateWorkroom(ctx, protocol.UpdateWorkroomRequest{RoomID: roomID, AllowLeadStaffing: &allowTrue}); uerr != nil {
				t.Fatalf("[P1-1] round %d re-enable allow_lead_staffing: %v", round, uerr)
			}
		}
		if spawnCode == http.StatusOK {
			_, _ = env.postUDS(t, roomID, "lead", "/v1/coworker/members", map[string]any{
				"action":  "remove",
				"id":      cid,
				"destroy": true,
			})
		}
	}
}

// Keep unused import check satisfied if runtime package is used for status/pending checks.
var _ = runtime.SessionKey{}
