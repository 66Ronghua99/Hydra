package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
)

type capturedUDSRequest struct {
	Method     string
	Path       string
	RoomID     string
	CoworkerID string
	RoomToken  string
	Body       map[string]any
}

type mockStaffingUDS struct {
	sockPath string
	ctxFile  string
	mu       sync.Mutex
	requests []capturedUDSRequest
	handler  func(req capturedUDSRequest) (int, any)
}

func startMockStaffingUDS(t *testing.T, handler func(req capturedUDSRequest) (int, any)) *mockStaffingUDS {
	t.Helper()
	sockDir, err := os.MkdirTemp("/tmp", "hcw-staff-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })

	sockPath := filepath.Join(sockDir, "coworker.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}

	m := &mockStaffingUDS{
		sockPath: sockPath,
		handler:  handler,
	}

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			if len(bytes.TrimSpace(raw)) > 0 {
				_ = json.Unmarshal(raw, &body)
			}
			capReq := capturedUDSRequest{
				Method:     r.Method,
				Path:       r.URL.Path,
				RoomID:     r.Header.Get(coworkerHeaderRoomID),
				CoworkerID: r.Header.Get(coworkerHeaderCoworkerID),
				RoomToken:  r.Header.Get(coworkerHeaderRoomToken),
				Body:       body,
			}
			m.mu.Lock()
			m.requests = append(m.requests, capReq)
			fn := m.handler
			m.mu.Unlock()

			status := http.StatusOK
			var resp any = map[string]any{"ok": true}
			if fn != nil {
				status, resp = fn(capReq)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			switch v := resp.(type) {
			case string:
				_, _ = io.WriteString(w, v)
			default:
				_ = json.NewEncoder(w).Encode(v)
			}
		}),
	}

	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	ctxPath := filepath.Join(t.TempDir(), "lead.ctx")
	ctxRaw, _ := json.Marshal(coworkerContextFile{
		Version:  coworkerContextFileVersion,
		Sock:     sockPath,
		Room:     "rm-staff-01",
		Coworker: "xqc",
		Token:    "tok-lead-secret",
	})
	if err := os.WriteFile(ctxPath, ctxRaw, 0o600); err != nil {
		t.Fatalf("write ctx file: %v", err)
	}
	m.ctxFile = ctxPath
	return m
}

func (m *mockStaffingUDS) lastRequest(t *testing.T) capturedUDSRequest {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.requests) == 0 {
		t.Fatalf("expected at least one UDS request, got 0")
	}
	return m.requests[len(m.requests)-1]
}

func (m *mockStaffingUDS) requestCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.requests)
}

func (m *mockStaffingUDS) run(stdin string, args ...string) (string, error) {
	var out bytes.Buffer
	full := append([]string{"--ctx", m.ctxFile}, args...)
	err := runCoworkerCmd(full, coworkerGlobalOverrides{
		stdout: &out,
		stdin:  strings.NewReader(stdin),
	})
	return out.String(), err
}

func TestCoworkerCLI_RuntimeList(t *testing.T) {
	mock := startMockStaffingUDS(t, func(req capturedUDSRequest) (int, any) {
		return http.StatusOK, map[string]any{
			"ok":                      true,
			"allow_lead_staffing":     true,
			"lead_permission_ceiling": "full-access",
			"room_member_count":       4,
			"max_members":             16,
			"active_turns":            2,
			"max_concurrent_turns":    6,
			"runtimes": []map[string]any{
				{
					"cli":         "codex",
					"models":      []string{"gpt-5", "gpt-5-mini"},
					"efforts":     []string{"low", "medium", "high", "xhigh"},
					"agent_modes": []string{"default", "plan"},
				},
				{
					"cli": "agy",
					"models": []map[string]any{
						{"id": "gemini-3-pro", "name": "Gemini 3 Pro"},
					},
					"efforts": []string{"medium", "high"},
					"agent_modes": []map[string]any{
						{"id": "architect", "name": "Architect"},
						{"id": "plan_only", "name": "Plan Mode"},
					},
				},
			},
		}
	})

	out, err := mock.run("", "runtime", "list")
	if err != nil {
		t.Fatalf("runtime list failed: %v", err)
	}
	req := mock.lastRequest(t)
	if req.Method != http.MethodPost || req.Path != "/v1/coworker/runtime" {
		t.Fatalf("unexpected request: %+v", req)
	}
	if req.RoomID != "rm-staff-01" || req.CoworkerID != "xqc" || req.RoomToken != "tok-lead-secret" {
		t.Fatalf("unexpected auth headers: %+v", req)
	}
	for _, want := range []string{
		"Lead Staffing: enabled",
		"permission_ceiling=full-access",
		"members=4/16",
		"active_turns=2/6",
		"- codex",
		"models: gpt-5, gpt-5-mini",
		"efforts: low, medium, high, xhigh",
		"- agy",
		"gemini-3-pro (Gemini 3 Pro)",
		"agent_modes: architect, plan_only (Plan Mode)",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("runtime list output missing %q:\n%s", want, out)
		}
	}

	jsonOut, err := mock.run("", "runtime", "list", "--json")
	if err != nil {
		t.Fatalf("runtime list --json failed: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(jsonOut), &parsed); err != nil || parsed["ok"] != true {
		t.Fatalf("unexpected runtime list --json: err=%v out=%q", err, jsonOut)
	}

	if _, err := mock.run("", "runtime"); err == nil {
		t.Fatalf("expected error on missing runtime subaction")
	}
	if _, err := mock.run("", "runtime", "unknown"); err == nil {
		t.Fatalf("expected error on unknown runtime subaction")
	}
	if _, err := mock.run("", "runtime", "list", "extra"); err == nil {
		t.Fatalf("expected error on extra positional arg")
	}
}

func TestCoworkerCLI_Status(t *testing.T) {
	mock := startMockStaffingUDS(t, func(req capturedUDSRequest) (int, any) {
		return http.StatusOK, map[string]any{
			"ok":                   true,
			"room_id":              "rm-staff-01",
			"room_status":          "active",
			"allow_lead_staffing":  true,
			"member_count":         3,
			"max_members":          16,
			"active_turns":         1,
			"max_concurrent_turns": 6,
			"pending_deliveries":   2,
			"members": []map[string]any{
				{
					"coworker_id":          "xqc",
					"display_name":         "XQC",
					"role_tag":             "lead",
					"is_lead":              true,
					"status":               "idle",
					"unread_count":         0,
					"pending_interactions": 0,
					"cli":                  "agy",
					"model":                "gemini-3",
					"cli_permission":       "full-access",
				},
				{
					"coworker_id":          "swarm",
					"display_name":         "Swarm",
					"role_tag":             "member",
					"reports_to":           "xqc",
					"status":               "running",
					"running_for_sec":      125,
					"unread_count":         1,
					"pending_interactions": 1,
					"cli":                  "codex",
					"model":                "gpt-5",
					"cli_permission":       "workspace-write",
					"context_health": map[string]any{
						"level":                 "warm",
						"turn_count":            14,
						"total_bytes":           65536,
						"compaction_count":      1,
						"last_input_tokens":     42000,
						"context_window_tokens": 200000,
					},
				},
				{
					"coworker_id":    "tmp-qa",
					"display_name":   "Temp QA",
					"role_tag":       "assistant",
					"reports_to":     "swarm",
					"ephemeral":      true,
					"created_by":     "lead:xqc",
					"status":         "idle",
					"cli":            "codex",
					"cli_permission": "read-only",
					"context_health": map[string]any{
						"level":       "fresh",
						"turn_count":  2,
						"total_bytes": 4096,
					},
				},
			},
		}
	})

	out, err := mock.run("", "status")
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	req := mock.lastRequest(t)
	if req.Method != http.MethodPost || req.Path != "/v1/coworker/status" {
		t.Fatalf("unexpected request: %+v", req)
	}
	for _, want := range []string{
		"Workroom rm-staff-01 [active]",
		"lead_staffing=enabled",
		"members=3/16",
		"active_turns=1/6",
		"pending_deliveries=2",
		"@xqc",
		"★ lead",
		"@swarm",
		"member -> @xqc",
		"running 2m5s [1 pending]",
		"codex/gpt-5",
		"warm (14t, 42K/200K, c=1)",
		"@tmp-qa (ephemeral)",
		"assistant -> @swarm",
		"fresh (2t, 4 KB)",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("status output missing %q:\n%s", want, out)
		}
	}

	jsonOut, err := mock.run("", "status", "--json")
	if err != nil {
		t.Fatalf("status --json failed: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(jsonOut), &parsed); err != nil || parsed["room_id"] != "rm-staff-01" {
		t.Fatalf("unexpected status --json: err=%v out=%q", err, jsonOut)
	}

	if _, err := mock.run("", "status", "extra"); err == nil {
		t.Fatalf("expected error on extra arg to status")
	}
}

func TestCoworkerCLI_TalentCommands(t *testing.T) {
	mock := startMockStaffingUDS(t, func(req capturedUDSRequest) (int, any) {
		switch req.Body["action"] {
		case "list":
			return http.StatusOK, map[string]any{
				"ok": true,
				"coworkers": []map[string]any{
					{
						"id":             "swarm",
						"name":           "Swarm",
						"title":          "Lead Dev",
						"in_room":        true,
						"ephemeral":      false,
						"created_by":     "",
						"cli_permission": "workspace-write",
						"runtime":        map[string]any{"cli": "codex", "model": "gpt-5"},
					},
					{
						"id":             "tmp-fuzzer",
						"name":           "Fuzzer",
						"in_room":        true,
						"ephemeral":      true,
						"created_by":     "lead:xqc",
						"origin_room_id": "rm-staff-01",
						"cli_permission": "workspace-write",
						"runtime":        map[string]any{"cli": "codex"},
					},
				},
				"templates": []map[string]any{
					{
						"id":          "qa-engineer",
						"category":    "engineering",
						"name":        "QA Engineer",
						"description": "End-to-end QA specialist",
						"runtime":     map[string]any{"cli": "codex"},
					},
				},
			}
		case "show":
			return http.StatusOK, map[string]any{
				"ok": true,
				"coworker": map[string]any{
					"id":             "tmp-fuzzer",
					"name":           "Fuzzer",
					"title":          "Fuzz Engineer",
					"description":    "Stateful fuzz testing",
					"ephemeral":      true,
					"created_by":     "lead:xqc",
					"cli_permission": "workspace-write",
					"skills":         []string{"go-fuzz", "security"},
					"runtime":        map[string]any{"cli": "codex", "model": "gpt-5", "effort": "high"},
					"soul_md":        "# Fuzzer\nBreak invariants.",
				},
			}
		case "update":
			return http.StatusOK, map[string]any{"ok": true, "coworker": map[string]any{"id": req.Body["id"]}}
		case "delete":
			return http.StatusOK, map[string]any{"ok": true}
		default:
			return http.StatusBadRequest, map[string]any{"code": "bad_request", "error": "unknown action"}
		}
	})

	// 1. talent list --scope room --templates
	listOut, err := mock.run("", "talent", "list", "--scope", "room", "--templates")
	if err != nil {
		t.Fatalf("talent list failed: %v", err)
	}
	req := mock.lastRequest(t)
	if req.Path != "/v1/coworker/talent" || req.Body["action"] != "list" || req.Body["scope"] != "room" || req.Body["include_templates"] != true {
		t.Fatalf("unexpected talent list request: %+v", req)
	}
	for _, want := range []string{"Coworkers (2):", "swarm", "room (ephemeral)", "lead:xqc", "Templates (1):", "qa-engineer"} {
		if !strings.Contains(listOut, want) {
			t.Fatalf("talent list output missing %q:\n%s", want, listOut)
		}
	}

	// 2. talent show @tmp-fuzzer --scope room
	showOut, err := mock.run("", "talent", "show", "@tmp-fuzzer", "--scope", "room")
	if err != nil {
		t.Fatalf("talent show failed: %v", err)
	}
	req = mock.lastRequest(t)
	if req.Body["action"] != "show" || req.Body["id"] != "tmp-fuzzer" || req.Body["scope"] != "room" {
		t.Fatalf("unexpected talent show request: %+v", req)
	}
	for _, want := range []string{"Coworker: tmp-fuzzer (Fuzzer)", "Title: Fuzz Engineer", "room (ephemeral)", "Skills: go-fuzz, security", "Break invariants."} {
		if !strings.Contains(showOut, want) {
			t.Fatalf("talent show output missing %q:\n%s", want, showOut)
		}
	}

	// 2b. talent show without --scope must NOT guess/default scope; explicit --scope global passes through verbatim
	if _, err := mock.run("", "talent", "show", "swarm"); err != nil {
		t.Fatalf("talent show (no scope) failed: %v", err)
	}
	req = mock.lastRequest(t)
	if _, hasScope := req.Body["scope"]; hasScope {
		t.Fatalf("talent show without --scope must not guess scope, got %+v", req.Body)
	}
	if _, hasRoomID := req.Body["room_id"]; hasRoomID {
		t.Fatalf("talent show must never send room_id, got %+v", req.Body)
	}
	if _, err := mock.run("", "talent", "show", "swarm", "--scope", "global"); err != nil {
		t.Fatalf("talent show --scope global failed: %v", err)
	}
	req = mock.lastRequest(t)
	if req.Body["scope"] != "global" {
		t.Fatalf("expected explicit scope=global, got %+v", req.Body)
	}

	// 3. talent update partial fields + --soul-file - (strict hyphenated permission enum)
	updOut, err := mock.run("# Updated Soul\n", "talent", "update", "tmp-fuzzer", "--scope", "room", "--model", "gpt-5-mini", "--effort", "medium", "--permission", "read-only", "--soul-file", "-")
	if err != nil {
		t.Fatalf("talent update failed: %v", err)
	}
	if !strings.Contains(updOut, "Updated coworker tmp-fuzzer.") {
		t.Fatalf("unexpected talent update output: %q", updOut)
	}
	req = mock.lastRequest(t)
	if req.Body["action"] != "update" || req.Body["id"] != "tmp-fuzzer" || req.Body["scope"] != "room" {
		t.Fatalf("unexpected talent update metadata: %+v", req.Body)
	}
	if _, exists := req.Body["name"]; exists {
		t.Fatalf("unvisited field 'name' must not be sent on partial update: %+v", req.Body)
	}
	if req.Body["cli_permission"] != "read-only" || req.Body["soul_md"] != "# Updated Soul\n" {
		t.Fatalf("unexpected permission/soul_md: %+v", req.Body)
	}
	rtMap, _ := req.Body["runtime"].(map[string]any)
	if !reflect.DeepEqual(rtMap, map[string]any{"model": "gpt-5-mini", "effort": "medium"}) {
		t.Fatalf("unexpected partial runtime patch: %#v", rtMap)
	}

	// 4. talent delete --scope room --json
	delOut, err := mock.run("", "talent", "delete", "tmp-fuzzer", "--scope", "room", "--json")
	if err != nil {
		t.Fatalf("talent delete failed: %v", err)
	}
	req = mock.lastRequest(t)
	if req.Body["action"] != "delete" || req.Body["id"] != "tmp-fuzzer" || req.Body["scope"] != "room" {
		t.Fatalf("unexpected talent delete request: %+v", req.Body)
	}
	if !strings.Contains(delOut, `"ok": true`) {
		t.Fatalf("unexpected talent delete --json output: %q", delOut)
	}

	// 5. Validation errors (zero extra HTTP calls)
	before := mock.requestCount()
	for _, badArgs := range [][]string{
		{"talent"},
		{"talent", "bogus"},
		{"talent", "list", "--scope", "invalid"},
		{"talent", "show"},
		{"talent", "show", "tmp-fuzzer", "--scope", "all"},
		{"talent", "update", "tmp-fuzzer"},
		{"talent", "update", "tmp-fuzzer", "--soul", "a", "--soul-file", "-"},
		{"talent", "update", "tmp-fuzzer", "--permission", "read_only"},
		{"talent", "update", "tmp-fuzzer", "--permission", "workspace_write"},
		{"talent", "delete"},
	} {
		if _, err := mock.run("stdin", badArgs...); err == nil {
			t.Fatalf("expected validation error for args %v", badArgs)
		}
	}
	if got := mock.requestCount(); got != before {
		t.Fatalf("validation failures should not send HTTP requests (before=%d, after=%d)", before, got)
	}
}

func TestCoworkerCLI_MemberCommandsAndStdinConflict(t *testing.T) {
	mock := startMockStaffingUDS(t, func(req capturedUDSRequest) (int, any) {
		switch req.Body["action"] {
		case "spawn":
			return http.StatusOK, map[string]any{
				"ok":         true,
				"action":     "spawn",
				"message_id": 77,
				"member": map[string]any{
					"coworker_id": req.Body["id"],
					"role_tag":    "sub_lead",
					"ephemeral":   req.Body["global"] != true,
				},
			}
		case "invite":
			return http.StatusOK, map[string]any{"ok": true, "action": "invite", "message_id": 88}
		case "update":
			return http.StatusOK, map[string]any{"ok": true, "action": "update"}
		case "remove":
			return http.StatusOK, map[string]any{"ok": true, "action": "remove"}
		case "abort":
			return http.StatusOK, map[string]any{"ok": true, "action": "abort"}
		case "refresh":
			return http.StatusOK, map[string]any{"ok": true, "action": "refresh", "status": "wrapping_up"}
		default:
			return http.StatusBadRequest, map[string]any{"code": "bad_request", "error": "unexpected action"}
		}
	})

	tmpDir := t.TempDir()
	soulFile := filepath.Join(tmpDir, "soul.md")
	taskFile := filepath.Join(tmpDir, "task.md")
	if err := os.WriteFile(soulFile, []byte("# Fuzz Specialist\n"), 0o600); err != nil {
		t.Fatalf("write soulFile: %v", err)
	}
	if err := os.WriteFile(taskFile, []byte("Run stateful fuzz suite."), 0o600); err != nil {
		t.Fatalf("write taskFile: %v", err)
	}

	// 1. member spawn with repeatable --access, --skill, --soul-file <path>, --task-file -
	spawnOut, err := mock.run("Task from stdin",
		"member", "spawn", "fuzz-bot",
		"--name", "Fuzz Bot",
		"--title", "QA Fuzzer",
		"--description", "Runs stateful fuzzing",
		"--cli", "codex",
		"--model", "gpt-5",
		"--effort", "high",
		"--agent-mode", "default",
		"--permission", "workspace-write",
		"--soul-file", soulFile,
		"--role", "sub_lead",
		"--reports-to", "@xqc",
		"--mandate", "Own Track 2 fuzzing",
		"--access", "actrls=rw",
		"--access", "docs=ro",
		"--skill", "go-fuzz",
		"--skill", "go-test",
		"--task-file", "-",
	)
	if err != nil {
		t.Fatalf("member spawn failed: %v", err)
	}
	if !strings.Contains(spawnOut, "Spawned member @fuzz-bot (room-ephemeral, role=sub_lead) and dispatched initial task (msg #77).") {
		t.Fatalf("unexpected spawn output: %q", spawnOut)
	}
	req := mock.lastRequest(t)
	if req.Path != "/v1/coworker/members" || req.Body["action"] != "spawn" || req.Body["id"] != "fuzz-bot" {
		t.Fatalf("unexpected spawn route/id: %+v", req)
	}
	if req.Body["soul_md"] != "# Fuzz Specialist\n" || req.Body["task"] != "Task from stdin" {
		t.Fatalf("unexpected soul/task payload: %+v", req.Body)
	}
	if req.Body["reports_to"] != "xqc" || req.Body["role_tag"] != "sub_lead" || req.Body["room_mandate"] != "Own Track 2 fuzzing" {
		t.Fatalf("unexpected org payload: %+v", req.Body)
	}
	if !reflect.DeepEqual(req.Body["workspace_access"], map[string]any{"actrls": "rw", "docs": "ro"}) {
		t.Fatalf("unexpected workspace_access: %#v", req.Body["workspace_access"])
	}
	if !reflect.DeepEqual(req.Body["skills"], []any{"go-fuzz", "go-test"}) {
		t.Fatalf("unexpected skills: %#v", req.Body["skills"])
	}

	// 2. member spawn with --soul-file - AND --task-file <path> AND --global AND --clone-from
	spawnOut2, err := mock.run("# Stdin Soul",
		"member", "spawn", "cloned-dev",
		"--clone-from", "@swarm",
		"--global",
		"--soul-file", "-",
		"--task-file", taskFile,
	)
	if err != nil {
		t.Fatalf("member spawn (stdin soul + file task) failed: %v", err)
	}
	if !strings.Contains(spawnOut2, "(global,") {
		t.Fatalf("expected global scope label in spawn output, got: %q", spawnOut2)
	}
	req = mock.lastRequest(t)
	if req.Body["global"] != true || req.Body["clone_from"] != "swarm" || req.Body["soul_md"] != "# Stdin Soul" || req.Body["task"] != "Run stateful fuzz suite." {
		t.Fatalf("unexpected spawn #2 payload: %+v", req.Body)
	}

	// 3. member invite with --scope, repeatable --access, --task-file -
	invOut, err := mock.run("Please review PR #2",
		"member", "invite", "@aegis",
		"--scope", "/repo/actrls",
		"--role", "assistant",
		"--reports-to", "@xqc",
		"--mandate", "Security review",
		"--access", "actrls=ro",
		"--task-file", "-",
	)
	if err != nil {
		t.Fatalf("member invite failed: %v", err)
	}
	if !strings.Contains(invOut, "Invited member @aegis and dispatched initial task (msg #88).") {
		t.Fatalf("unexpected invite output: %q", invOut)
	}
	req = mock.lastRequest(t)
	if req.Body["action"] != "invite" || req.Body["id"] != "aegis" || req.Body["scope_root"] != "/repo/actrls" || req.Body["task"] != "Please review PR #2" {
		t.Fatalf("unexpected invite payload: %+v", req.Body)
	}

	// 4. member update (partial + explicit clear of reports-to)
	updOut, err := mock.run("",
		"member", "update", "@fuzz-bot",
		"--role", "member",
		"--reports-to", "",
		"--access", "actrls=ro",
	)
	if err != nil {
		t.Fatalf("member update failed: %v", err)
	}
	if !strings.Contains(updOut, "Updated member @fuzz-bot.") {
		t.Fatalf("unexpected update output: %q", updOut)
	}
	req = mock.lastRequest(t)
	if req.Body["action"] != "update" || req.Body["role_tag"] != "member" || req.Body["reports_to"] != "" {
		t.Fatalf("unexpected member update payload: %+v", req.Body)
	}
	if _, hasMandate := req.Body["room_mandate"]; hasMandate {
		t.Fatalf("unvisited room_mandate must not be sent: %+v", req.Body)
	}

	// 5. member remove (normal & --destroy)
	remOut, err := mock.run("", "member", "remove", "aegis")
	if err != nil || !strings.Contains(remOut, "Removed member @aegis from workroom.") {
		t.Fatalf("member remove failed: err=%v out=%q", err, remOut)
	}
	if req := mock.lastRequest(t); req.Body["destroy"] != false {
		t.Fatalf("expected destroy=false, got %+v", req.Body)
	}
	desOut, err := mock.run("", "member", "remove", "fuzz-bot", "--destroy")
	if err != nil || !strings.Contains(desOut, "Removed and destroyed member @fuzz-bot.") {
		t.Fatalf("member remove --destroy failed: err=%v out=%q", err, desOut)
	}
	if req := mock.lastRequest(t); req.Body["destroy"] != true {
		t.Fatalf("expected destroy=true, got %+v", req.Body)
	}

	// 6. member abort
	abOut, err := mock.run("", "member", "abort", "@swarm")
	if err != nil || !strings.Contains(abOut, "Aborted active turn for @swarm.") {
		t.Fatalf("member abort failed: err=%v out=%q", err, abOut)
	}
	if req := mock.lastRequest(t); req.Body["action"] != "abort" || req.Body["id"] != "swarm" {
		t.Fatalf("unexpected abort payload: %+v", req.Body)
	}

	// 7. member refresh (graceful & hard + --note)
	refOut, err := mock.run("", "member", "refresh", "@swarm", "--mode", "hard", "--note", "Rotate after PR #1")
	if err != nil || !strings.Contains(refOut, "Scheduled hard refresh for @swarm (status: wrapping_up).") {
		t.Fatalf("member refresh failed: err=%v out=%q", err, refOut)
	}
	if req := mock.lastRequest(t); req.Body["action"] != "refresh" || req.Body["mode"] != "hard" || req.Body["note"] != "Rotate after PR #1" {
		t.Fatalf("unexpected refresh payload: %+v", req.Body)
	}

	// 8. Client-side validation & stdin conflict guards (zero HTTP requests sent)
	before := mock.requestCount()
	conflictCases := []struct {
		args    []string
		wantErr string
	}{
		{[]string{"member", "spawn", "b1", "--soul-file", "-", "--task-file", "-"}, "cannot read both --soul-file - and --task-file - from stdin"},
		{[]string{"member", "spawn", "b1", "--soul", "x", "--soul-file", soulFile}, "cannot specify both --soul and --soul-file"},
		{[]string{"member", "spawn", "b1", "--task", "x", "--task-file", taskFile}, "cannot specify both --task and --task-file"},
		{[]string{"member", "spawn", "b1", "--template", "qa", "--clone-from", "swarm"}, "cannot specify both --template and --clone-from"},
		{[]string{"member", "spawn", "b1", "--role", "lead"}, "invalid --role"},
		{[]string{"member", "spawn", "b1", "--permission", "full_access"}, "invalid --permission"},
		{[]string{"member", "spawn", "b1", "--permission", "workspace_write"}, "invalid --permission"},
		{[]string{"member", "spawn", "b1", "--access", "actrls=rwx"}, "invalid --access"},
		{[]string{"member", "spawn", "b1", "--access", "missing-equals"}, "invalid --access"},
		{[]string{"member", "spawn", "b1", "--task", "   "}, "task prompt must not be empty"},
		{[]string{"member", "invite", "b1", "--task", "a", "--task-file", "-"}, "cannot specify both --task and --task-file"},
		{[]string{"member", "update", "b1"}, "requires at least one field flag"},
		{[]string{"member", "refresh", "b1", "--mode", "nuclear"}, "invalid --mode"},
		{[]string{"member"}, "usage:"},
		{[]string{"member", "nope"}, "unknown member action"},
	}
	for _, tc := range conflictCases {
		_, err := mock.run("stdin payload", tc.args...)
		if err == nil {
			t.Fatalf("expected error for %v, got nil", tc.args)
		}
		if !strings.Contains(err.Error(), tc.wantErr) {
			t.Fatalf("args %v: expected error containing %q, got %q", tc.args, tc.wantErr, err.Error())
		}
	}
	if got := mock.requestCount(); got != before {
		t.Fatalf("validation failures should not send HTTP requests (before=%d, after=%d)", before, got)
	}
}

func TestCoworkerCLI_StaffingErrorPassthroughAndCompiledBinarySmoke(t *testing.T) {
	mock := startMockStaffingUDS(t, func(req capturedUDSRequest) (int, any) {
		switch req.Path {
		case "/v1/coworker/runtime":
			return http.StatusOK, map[string]any{
				"ok":                      true,
				"allow_lead_staffing":     true,
				"lead_permission_ceiling": "workspace-write",
				"room_member_count":       2,
				"max_members":             16,
				"active_turns":            0,
				"max_concurrent_turns":    6,
				"runtimes":                []map[string]any{{"cli": "codex", "models": []string{"gpt-5"}}},
			}
		case "/v1/coworker/members":
			if req.Body["id"] == "forbidden-target" {
				return http.StatusForbidden, map[string]any{
					"code":  "unauthorized",
					"error": "only workroom lead may manage staffing",
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "action": req.Body["action"], "message_id": 101}
		default:
			return http.StatusConflict, map[string]any{"code": "conflict", "error": "coworker is active in another workroom"}
		}
	})

	// 1. In-process error passthrough
	_, err := mock.run("", "member", "remove", "forbidden-target", "--destroy")
	if err == nil || !strings.Contains(err.Error(), "unauthorized: only workroom lead may manage staffing") {
		t.Fatalf("expected structured UDS error passthrough, got: %v", err)
	}
	_, err = mock.run("", "talent", "delete", "busy-dev")
	if err == nil || !strings.Contains(err.Error(), "conflict: coworker is active in another workroom") {
		t.Fatalf("expected 409 conflict passthrough, got: %v", err)
	}

	// 2. Real compiled binary sandbox smoke test over real Unix socket
	binName := "hydra-test-bin"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	binPath := filepath.Join(t.TempDir(), binName)
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build cmd/hydra failed: %v\n%s", err, string(out))
	}

	// 2a. runtime list --json
	cmd := exec.Command(binPath, "coworker", "--ctx", mock.ctxFile, "runtime", "list", "--json")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("compiled binary runtime list failed: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), `"lead_permission_ceiling": "workspace-write"`) {
		t.Fatalf("unexpected compiled binary runtime output: %s", string(out))
	}

	// 2b. member spawn with piped stdin --soul-file -
	spawnCmd := exec.Command(binPath, "coworker", "--ctx", mock.ctxFile, "member", "spawn", "smoke-worker", "--soul-file", "-", "--task", "smoke check")
	spawnCmd.Stdin = strings.NewReader("# Smoke Worker\nBe fast.")
	out, err = spawnCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("compiled binary member spawn failed: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "Spawned member @smoke-worker") || !strings.Contains(string(out), "msg #101") {
		t.Fatalf("unexpected compiled binary spawn output: %s", string(out))
	}

	// 2c. 403 returns non-zero exit code with error on stderr
	errCmd := exec.Command(binPath, "coworker", "--ctx", mock.ctxFile, "member", "remove", "forbidden-target")
	out, err = errCmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected non-zero exit code for 403, got output: %s", string(out))
	}
	if !strings.Contains(string(out), "only workroom lead may manage staffing") {
		t.Fatalf("expected error message in binary stderr/stdout, got: %s", string(out))
	}
}

func TestCoworkerCLI_StaffingFlagFileGuards(t *testing.T) {
	mock := startMockStaffingUDS(t, func(req capturedUDSRequest) (int, any) {
		return http.StatusOK, map[string]any{"ok": true}
	})

	tmp := t.TempDir()
	oversized := strings.Repeat("A", maxStaffingFlagFileBytes+1)
	oversizedFile := filepath.Join(tmp, "too-big.md")
	if err := os.WriteFile(oversizedFile, []byte(oversized), 0o600); err != nil {
		t.Fatalf("write oversizedFile: %v", err)
	}

	// 1. Directory rejected before read
	if _, err := mock.run("", "member", "spawn", "w1", "--soul-file", tmp); err == nil || !strings.Contains(err.Error(), "must be a regular file") {
		t.Fatalf("expected regular-file error for directory --soul-file, got: %v", err)
	}
	if _, err := mock.run("", "member", "invite", "w1", "--task-file", tmp); err == nil || !strings.Contains(err.Error(), "must be a regular file") {
		t.Fatalf("expected regular-file error for directory --task-file, got: %v", err)
	}

	// 2. FIFO rejected immediately without blocking
	fifoPath := filepath.Join(tmp, "trap.fifo")
	if supported, err := createTestFIFO(fifoPath); err != nil {
		t.Fatalf("createTestFIFO: %v", err)
	} else if supported {
		if _, err := mock.run("", "member", "spawn", "w1", "--soul-file", fifoPath); err == nil || !strings.Contains(err.Error(), "must be a regular file") {
			t.Fatalf("expected regular-file error for FIFO --soul-file, got: %v", err)
		}
		if _, err := mock.run("", "talent", "update", "w1", "--scope", "room", "--soul-file", fifoPath); err == nil || !strings.Contains(err.Error(), "must be a regular file") {
			t.Fatalf("expected regular-file error for FIFO talent update --soul-file, got: %v", err)
		}
	}

	// 3. Oversized regular file (> 256 KiB) rejected
	if _, err := mock.run("", "member", "spawn", "w1", "--soul-file", oversizedFile); err == nil || !strings.Contains(err.Error(), "exceeds 256 KiB limit") {
		t.Fatalf("expected size-limit error for oversized --soul-file, got: %v", err)
	}

	// 4. Oversized stdin (> 256 KiB) rejected
	if _, err := mock.run(oversized, "member", "spawn", "w1", "--task-file", "-"); err == nil || !strings.Contains(err.Error(), "exceeds 256 KiB limit") {
		t.Fatalf("expected size-limit error for oversized --task-file stdin, got: %v", err)
	}

	if got := mock.requestCount(); got != 0 {
		t.Fatalf("flag file guard failures must not send HTTP requests, got %d", got)
	}
}
