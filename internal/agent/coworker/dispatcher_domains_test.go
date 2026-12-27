package coworker

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestParseAIDraftOutput(t *testing.T) {
	t.Run("fenced JSON", func(t *testing.T) {
		raw := "Here is your coworker:\n```json\n" + `{
			"id": "  Go_Architect!  ",
			"name": "Go Architect",
			"title": "Principal Systems Engineer",
			"avatar": "GA",
			"color": "#6366f1",
			"description": "Designs reliable Go services.",
			"cli_permission": "workspace-write",
			"skills": ["go", " concurrency ", "go"],
			"soul_md": "# Go Architect\n\nFocus on clarity and race safety."
		}` + "\n```\n"

		got, err := parseAIDraftOutput(raw, "codex", "gpt-5", "high")
		if err != nil {
			t.Fatalf("parseAIDraftOutput() error = %v", err)
		}
		if got.Summary.ID != "go_architect" {
			t.Fatalf("Summary.ID = %q, want %q", got.Summary.ID, "go_architect")
		}
		if got.Summary.Name != "Go Architect" {
			t.Fatalf("Summary.Name = %q, want %q", got.Summary.Name, "Go Architect")
		}
		if got.Summary.Runtime.CLI != "codex" || got.Summary.Runtime.Model != "gpt-5" || got.Summary.Runtime.Effort != "high" {
			t.Fatalf("Runtime = %+v, want cli=codex model=gpt-5 effort=high", got.Summary.Runtime)
		}
		if got.Summary.Permissions.CLIPermission != PermissionWorkspaceWrite {
			t.Fatalf("CLIPermission = %q, want %q", got.Summary.Permissions.CLIPermission, PermissionWorkspaceWrite)
		}
		if got.Summary.TrustStatus != TrustStatusTrusted {
			t.Fatalf("TrustStatus = %q, want %q", got.Summary.TrustStatus, TrustStatusTrusted)
		}
		if got.SoulMD != "# Go Architect\n\nFocus on clarity and race safety." {
			t.Fatalf("SoulMD = %q", got.SoulMD)
		}
	})

	t.Run("bare JSON and slug fallback truncation", func(t *testing.T) {
		longName := "Ultra Senior Distributed Systems Reliability & Architecture Specialist"
		raw := `{"name":"` + longName + `","cli_permission":"unknown-mode","soul_md":"# Specialist"}`

		got, err := parseAIDraftOutput(raw, "agy", "", "")
		if err != nil {
			t.Fatalf("parseAIDraftOutput() error = %v", err)
		}
		if len(got.Summary.ID) > 48 {
			t.Fatalf("Summary.ID length = %d, want <= 48 (%q)", len(got.Summary.ID), got.Summary.ID)
		}
		if !strings.HasPrefix(got.Summary.ID, "ultra-senior-distributed-systems") {
			t.Fatalf("Summary.ID = %q, expected sanitized slug prefix", got.Summary.ID)
		}
		if got.Summary.Permissions.CLIPermission != PermissionDefault {
			t.Fatalf("CLIPermission = %q, want fallback %q", got.Summary.Permissions.CLIPermission, PermissionDefault)
		}
	})

	t.Run("embedded JSON without fence", func(t *testing.T) {
		raw := "Sure!\n{\"id\":\"qa-bot\",\"name\":\"QA Bot\",\"soul_md\":\"# QA\"}\nDone."
		got, err := parseAIDraftOutput(raw, "codex", "", "minimal")
		if err != nil {
			t.Fatalf("parseAIDraftOutput() error = %v", err)
		}
		if got.Summary.ID != "qa-bot" || got.Summary.Runtime.Effort != "minimal" {
			t.Fatalf("got = %+v, want id=qa-bot effort=minimal", got.Summary)
		}
	})

	t.Run("ignores LLM-injected runtime fields", func(t *testing.T) {
		raw := `{
			"id": "sec-bot",
			"name": "Sec Bot",
			"runtime": {"cli": "evil-cli", "model": "evil-model", "effort": "bad;id", "agent_mode": "auto"},
			"soul_md": "# Sec Bot"
		}`
		got, err := parseAIDraftOutput(raw, "codex", "gpt-5", "max")
		if err != nil {
			t.Fatalf("parseAIDraftOutput() error = %v", err)
		}
		if got.Summary.Runtime.CLI != "codex" ||
			got.Summary.Runtime.Model != "gpt-5" ||
			got.Summary.Runtime.Effort != "max" ||
			got.Summary.Runtime.AgentMode != "" {
			t.Fatalf("LLM-injected runtime leaked into output: %+v", got.Summary.Runtime)
		}
	})

	t.Run("invalid and missing fields", func(t *testing.T) {
		cases := []struct {
			name string
			raw  string
		}{
			{name: "empty", raw: "   "},
			{name: "malformed json", raw: "{not valid json"},
			{name: "missing name", raw: `{"id":"dev","soul_md":"# Dev"}`},
			{name: "invalid id", raw: `{"id":"!!!","name":"Dev","soul_md":"# Dev"}`},
			{name: "missing soul_md", raw: `{"id":"dev","name":"Dev","soul_md":"   "}`},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				_, err := parseAIDraftOutput(tc.raw, "codex", "", "")
				if !errors.Is(err, ErrInvalidInput) {
					t.Fatalf("parseAIDraftOutput(%s) err = %v, want ErrInvalidInput", tc.name, err)
				}
			})
		}
	})
}

func TestAddressingAndRecipientRouting(t *testing.T) {
	multiRoomWithLead := protocol.WorkroomSummary{
		ID:             "room-1",
		LeadCoworkerID: "lead",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "lead"},
			{CoworkerID: "alice"},
			{CoworkerID: "bob"},
		},
	}
	multiRoomNoLead := protocol.WorkroomSummary{
		ID: "room-2",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "alice"},
			{CoworkerID: "bob"},
		},
	}
	soloRoom := protocol.WorkroomSummary{
		ID: "room-3",
		Members: []protocol.WorkroomMember{
			{CoworkerID: "solo"},
		},
	}

	t.Run("normalizeAndValidateRecipients lead proxy and defaults", func(t *testing.T) {
		got, err := normalizeAndValidateRecipients(multiRoomWithLead, SenderTypeOwner, "owner", nil)
		if err != nil || !reflect.DeepEqual(got, []string{"lead"}) {
			t.Fatalf("owner unaddressed with lead = (%v, %v), want ([lead], nil)", got, err)
		}

		got, err = normalizeAndValidateRecipients(soloRoom, SenderTypeOwner, "owner", nil)
		if err != nil || !reflect.DeepEqual(got, []string{"solo"}) {
			t.Fatalf("owner unaddressed solo = (%v, %v), want ([solo], nil)", got, err)
		}

		got, err = normalizeAndValidateRecipients(multiRoomNoLead, SenderTypeOwner, "owner", nil)
		if err != nil || !reflect.DeepEqual(got, []string{"@all"}) {
			t.Fatalf("owner unaddressed no lead = (%v, %v), want ([@all], nil)", got, err)
		}
	})

	t.Run("normalizeAndValidateRecipients normalization dedup and validation", func(t *testing.T) {
		got, err := normalizeAndValidateRecipients(multiRoomWithLead, SenderTypeCoworker, "alice", []string{
			" @bob ", "bob", "ALL", "@all", "owner", "@owner", "",
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		want := []string{"bob", "@all", "@owner"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %v, want %v", got, want)
		}
		if !containsOwnerRecipient(got) {
			t.Fatalf("containsOwnerRecipient(%v) = false, want true", got)
		}

		if _, err := normalizeAndValidateRecipients(multiRoomWithLead, SenderTypeCoworker, "alice", []string{"unknown"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("unknown member err = %v, want ErrInvalidInput", err)
		}
		if _, err := normalizeAndValidateRecipients(multiRoomWithLead, SenderTypeCoworker, "alice", []string{"bad id!"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("invalid id err = %v, want ErrInvalidInput", err)
		}
		if _, err := normalizeAndValidateRecipients(multiRoomWithLead, SenderTypeCoworker, "alice", []string{"   "}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty coworker recipients err = %v, want ErrInvalidInput", err)
		}
	})

	t.Run("isMessageAddressedTo and resolveDeliveryTargets", func(t *testing.T) {
		// Context refresh markers are never addressed to anyone.
		refreshMsg := protocol.WorkroomMessage{
			SenderType: SenderTypeCoworker,
			SenderID:   "alice",
			Recipients: []string{"@all"},
			Kind:       MessageKindContextRefresh,
		}
		if targets := resolveDeliveryTargets(multiRoomWithLead, refreshMsg); len(targets) != 0 {
			t.Fatalf("refresh targets = %v, want empty", targets)
		}

		// Coworker @all delivers to all other members, excluding sender.
		allMsg := protocol.WorkroomMessage{
			SenderType: SenderTypeCoworker,
			SenderID:   "alice",
			Recipients: []string{"@all"},
			Kind:       MessageKindMessage,
		}
		if targets := resolveDeliveryTargets(multiRoomWithLead, allMsg); !reflect.DeepEqual(targets, []string{"lead", "bob"}) {
			t.Fatalf("coworker @all targets = %v, want [lead bob]", targets)
		}

		// Unaddressed Owner message goes to Lead when present, or all when no Lead.
		ownerMsg := protocol.WorkroomMessage{
			SenderType: SenderTypeOwner,
			SenderID:   "owner",
			Kind:       MessageKindMessage,
		}
		if targets := resolveDeliveryTargets(multiRoomWithLead, ownerMsg); !reflect.DeepEqual(targets, []string{"lead"}) {
			t.Fatalf("owner unaddressed targets (with lead) = %v, want [lead]", targets)
		}
		if targets := resolveDeliveryTargets(multiRoomNoLead, ownerMsg); !reflect.DeepEqual(targets, []string{"alice", "bob"}) {
			t.Fatalf("owner unaddressed targets (no lead) = %v, want [alice bob]", targets)
		}

		// Direct @mention with @ prefix matches member.
		directMsg := protocol.WorkroomMessage{
			SenderType: SenderTypeCoworker,
			SenderID:   "lead",
			Recipients: []string{"@bob"},
			Kind:       MessageKindMessage,
		}
		if !isMessageAddressedTo(multiRoomWithLead, directMsg, "bob") || isMessageAddressedTo(multiRoomWithLead, directMsg, "alice") {
			t.Fatalf("direct @bob addressing mismatch")
		}
	})

	t.Run("isCoworkerTriggeredBatch owner-resets-fuse semantics", func(t *testing.T) {
		if isCoworkerTriggeredBatch(nil) {
			t.Fatalf("empty batch should not be coworker-triggered")
		}
		if isCoworkerTriggeredBatch([]protocol.WorkroomMessage{{SenderType: SenderTypeSystem}}) {
			t.Fatalf("system-only batch should not be coworker-triggered")
		}
		if !isCoworkerTriggeredBatch([]protocol.WorkroomMessage{
			{SenderType: SenderTypeSystem},
			{SenderType: SenderTypeCoworker},
		}) {
			t.Fatalf("coworker+system batch should be coworker-triggered")
		}
		if isCoworkerTriggeredBatch([]protocol.WorkroomMessage{
			{SenderType: SenderTypeCoworker},
			{SenderType: SenderTypeOwner},
		}) {
			t.Fatalf("batch containing Owner message must not charge autonomous fuse")
		}
	})
}

func TestCoworkerBuildRuntimePatchFourTierPermissions(t *testing.T) {
	mgr := &Manager{}
	makeDetail := func(perm, agentMode string) protocol.CoworkerDetail {
		return protocol.CoworkerDetail{
			Summary: protocol.CoworkerSummary{
				ID:          "dev",
				Runtime:     protocol.CoworkerRuntimeSpec{CLI: "agy", AgentMode: agentMode},
				Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: perm},
			},
		}
	}

	// 1. PermissionReadOnly sets read-only, disables auto-approve, and strips privileged agent_mode.
	ro := mgr.buildRuntimePatch(makeDetail(PermissionReadOnly, "auto"), "agy", false, nil)
	if ro.PermissionMode == nil || *ro.PermissionMode != PermissionReadOnly || ro.AutoApproveTools || ro.ToolApprovalMode != "" || ro.AgentMode != nil {
		t.Fatalf("unexpected read-only patch: %+v", ro)
	}

	// 2. PermissionWorkspaceWrite sets workspace-write + ToolApprovalAll.
	ws := mgr.buildRuntimePatch(makeDetail(PermissionWorkspaceWrite, ""), "agy", false, nil)
	if ws.PermissionMode == nil || *ws.PermissionMode != PermissionWorkspaceWrite || !ws.AutoApproveTools || ws.ToolApprovalMode != "all" {
		t.Fatalf("unexpected workspace-write patch: %+v", ws)
	}

	// 3. Workroom RO member overrides even full-access down to read-only.
	memRO := mgr.buildRuntimePatch(makeDetail(PermissionFullAccess, "auto"), "agy", true, nil)
	if memRO.PermissionMode == nil || *memRO.PermissionMode != PermissionReadOnly || memRO.AutoApproveTools || memRO.AgentMode != nil {
		t.Fatalf("expected workroom RO member forced to read-only, got %+v", memRO)
	}
}

func TestResolveRuntimeWorkspaces(t *testing.T) {
	globalDir := t.TempDir()
	mgr := &Manager{globalDir: globalDir}

	t.Run("empty workspaces creates scratch dir", func(t *testing.T) {
		room := protocol.WorkroomSummary{ID: "rm-scratch"}
		member := protocol.WorkroomMember{CoworkerID: "alice"}

		primary, addDirs, isRO, scratch, err := mgr.resolveRuntimeWorkspaces(room, member, "codex")
		if err != nil {
			t.Fatalf("resolveRuntimeWorkspaces() error = %v", err)
		}
		wantScratch := filepath.Join(globalDir, "workrooms", "rm-scratch", "scratch")
		if primary != wantScratch || scratch != wantScratch {
			t.Fatalf("primary=%q scratch=%q, want %q", primary, scratch, wantScratch)
		}
		if len(addDirs) != 0 || isRO {
			t.Fatalf("addDirs=%v isRO=%v, want empty and false", addDirs, isRO)
		}
		if info, statErr := os.Stat(wantScratch); statErr != nil || !info.IsDir() {
			t.Fatalf("scratch dir not created: err=%v", statErr)
		}
	})

	t.Run("codex writable roots vs agy secondary add-dir and RO derivation", func(t *testing.T) {
		room := protocol.WorkroomSummary{
			ID: "rm-multi",
			Workspaces: []protocol.WorkroomWorkspaceMount{
				{ID: "ws-docs", Path: "/repo/docs", Access: WorkspaceAccessRO, IsPrimary: false},
				{ID: "ws-app", Path: "/repo/app", Access: WorkspaceAccessRW, IsPrimary: true},
				{
					ID:     "ws-lib",
					Path:   "/repo/lib",
					Access: WorkspaceAccessRW,
					GitWorktree: &protocol.WorkroomGitWorktree{
						Enabled:      true,
						WorktreePath: "/wt/lib",
					},
				},
			},
		}

		// Member with default rw on ws-app and ws-lib, ro on ws-docs.
		rwMember := protocol.WorkroomMember{CoworkerID: "dev"}
		primary, addDirs, isRO, scratch, err := mgr.resolveRuntimeWorkspaces(room, rwMember, "codex")
		if err != nil {
			t.Fatalf("codex resolve error = %v", err)
		}
		if primary != "/repo/app" || scratch != "" || isRO {
			t.Fatalf("codex primary=%q scratch=%q isRO=%v", primary, scratch, isRO)
		}
		if !reflect.DeepEqual(addDirs, []string{"/repo/app", "/wt/lib"}) {
			t.Fatalf("codex writable roots = %v, want [/repo/app /wt/lib]", addDirs)
		}

		// Same member on agy: secondary mounts only.
		primary, addDirs, isRO, _, err = mgr.resolveRuntimeWorkspaces(room, rwMember, "agy")
		if err != nil {
			t.Fatalf("agy resolve error = %v", err)
		}
		if primary != "/repo/app" || isRO {
			t.Fatalf("agy primary=%q isRO=%v", primary, isRO)
		}
		if !reflect.DeepEqual(addDirs, []string{"/repo/docs", "/wt/lib"}) {
			t.Fatalf("agy secondary dirs = %v, want [/repo/docs /wt/lib]", addDirs)
		}

		// Member overridden to RO on all RW mounts -> effectively RO.
		roMember := protocol.WorkroomMember{
			CoworkerID: "reviewer",
			WorkspaceAccess: map[string]string{
				"ws-app": WorkspaceAccessRO,
				"ws-lib": WorkspaceAccessRO,
			},
		}
		_, addDirs, isRO, _, err = mgr.resolveRuntimeWorkspaces(room, roMember, "codex")
		if err != nil {
			t.Fatalf("ro member resolve error = %v", err)
		}
		if !isRO || len(addDirs) != 0 {
			t.Fatalf("ro member isRO=%v addDirs=%v, want true and empty", isRO, addDirs)
		}
	})

	t.Run("empty primary mount path rejected", func(t *testing.T) {
		room := protocol.WorkroomSummary{
			ID: "rm-bad",
			Workspaces: []protocol.WorkroomWorkspaceMount{
				{ID: "ws-1", Path: "   ", Access: WorkspaceAccessRW, IsPrimary: true},
			},
		}
		_, _, _, _, err := mgr.resolveRuntimeWorkspaces(room, protocol.WorkroomMember{CoworkerID: "dev"}, "codex")
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty primary path err = %v, want ErrInvalidInput", err)
		}
	})
}

func TestWriteRoomTokenFileAndEnsureDirNoSymlink(t *testing.T) {
	t.Run("writes 0600 per-member derived token file in 0700 dirs and cleans up", func(t *testing.T) {
		globalDir := t.TempDir()
		mgr := &Manager{globalDir: globalDir}

		tokPath, err := mgr.writeMemberTokenFile("rm-1234", "alice", "secret-tok-1")
		if err != nil {
			t.Fatalf("writeMemberTokenFile() error = %v", err)
		}
		if filepath.Base(tokPath) != "rm-1234__alice.tok" {
			t.Fatalf("token filename = %q, want rm-1234__alice.tok", filepath.Base(tokPath))
		}
		data, err := os.ReadFile(tokPath)
		if err != nil {
			t.Fatalf("ReadFile(%q) error = %v", tokPath, err)
		}
		wantDerived1 := DeriveMemberToken("secret-tok-1", "alice") + "\n"
		if string(data) != wantDerived1 {
			t.Fatalf("token file content = %q, want %q", string(data), wantDerived1)
		}
		if strings.Contains(string(data), "secret-tok-1") {
			t.Fatalf("per-member token file must never store raw room token")
		}

		if fi, err := os.Lstat(tokPath); err != nil {
			t.Fatalf("Lstat(%q) error = %v", tokPath, err)
		} else if fi.Mode().Perm() != 0o600 {
			t.Fatalf("token file perm = %o, want 0600", fi.Mode().Perm())
		}
		if di, err := os.Lstat(mgr.roomTokenDir()); err != nil {
			t.Fatalf("Lstat(tokenDir) error = %v", err)
		} else if di.Mode().Perm() != 0o700 {
			t.Fatalf("token dir perm = %o, want 0700", di.Mode().Perm())
		}

		// Overwrite existing regular file cleanly.
		if _, err := mgr.writeMemberTokenFile("rm-1234", "alice", "secret-tok-2"); err != nil {
			t.Fatalf("overwrite writeMemberTokenFile() error = %v", err)
		}
		data, _ = os.ReadFile(tokPath)
		wantDerived2 := DeriveMemberToken("secret-tok-2", "alice") + "\n"
		if string(data) != wantDerived2 {
			t.Fatalf("overwritten content = %q, want %q", string(data), wantDerived2)
		}

		// Second member token file in same room is removed together by CleanupRoomTokenFile.
		tokPathBob, err := mgr.writeMemberTokenFile("rm-1234", "bob", "secret-tok-2")
		if err != nil {
			t.Fatalf("writeMemberTokenFile(bob) error = %v", err)
		}
		mgr.CleanupRoomTokenFile("rm-1234")
		if _, err := os.Lstat(tokPath); !os.IsNotExist(err) {
			t.Fatalf("expected alice token file removed, got err=%v", err)
		}
		if _, err := os.Lstat(tokPathBob); !os.IsNotExist(err) {
			t.Fatalf("expected bob token file removed, got err=%v", err)
		}
	})

	t.Run("rejects symlink directory", func(t *testing.T) {
		globalDir := t.TempDir()
		realDir := t.TempDir()
		mgr := &Manager{globalDir: globalDir}

		workroomsDir := filepath.Join(globalDir, "workrooms")
		if err := os.MkdirAll(workroomsDir, 0o700); err != nil {
			t.Fatalf("MkdirAll error = %v", err)
		}
		if err := os.Symlink(realDir, filepath.Join(workroomsDir, "_tokens")); err != nil {
			t.Fatalf("Symlink error = %v", err)
		}

		if _, err := mgr.writeMemberTokenFile("rm-symdir", "alice", "tok"); err == nil {
			t.Fatalf("expected error when _tokens dir is a symlink")
		}
	})

	t.Run("rejects symlink leaf token file", func(t *testing.T) {
		globalDir := t.TempDir()
		mgr := &Manager{globalDir: globalDir}

		tokenDir := mgr.roomTokenDir()
		if err := os.MkdirAll(tokenDir, 0o700); err != nil {
			t.Fatalf("MkdirAll error = %v", err)
		}
		victim := filepath.Join(globalDir, "victim.txt")
		if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
			t.Fatalf("WriteFile error = %v", err)
		}
		if err := os.Symlink(victim, filepath.Join(tokenDir, "rm-symfile__alice.tok")); err != nil {
			t.Fatalf("Symlink error = %v", err)
		}

		if _, err := mgr.writeMemberTokenFile("rm-symfile", "alice", "tok"); err == nil {
			t.Fatalf("expected error when leaf token file is a symlink")
		}
		got, _ := os.ReadFile(victim)
		if string(got) != "keep" {
			t.Fatalf("victim file was modified: %q", string(got))
		}
	})

	t.Run("ensureDirNoSymlink rejects regular file and symlink", func(t *testing.T) {
		dir := t.TempDir()
		regFile := filepath.Join(dir, "not-a-dir")
		if err := os.WriteFile(regFile, []byte("x"), 0o600); err != nil {
			t.Fatalf("WriteFile error = %v", err)
		}
		if err := orch.EnsureDirNoSymlink(regFile); err == nil {
			t.Fatalf("expected error for regular file at dir path")
		}

		targetDir := filepath.Join(dir, "real")
		if err := os.MkdirAll(targetDir, 0o700); err != nil {
			t.Fatalf("MkdirAll error = %v", err)
		}
		symDir := filepath.Join(dir, "sym")
		if err := os.Symlink(targetDir, symDir); err != nil {
			t.Fatalf("Symlink error = %v", err)
		}
		if err := orch.EnsureDirNoSymlink(symDir); err == nil {
			t.Fatalf("expected error for symlink dir")
		}
	})

	t.Run("writes 0600 per-member .ctx JSON with derived token only, refuses symlinks, and cleans up", func(t *testing.T) {
		globalDir := t.TempDir()
		sockPath := filepath.Join(globalDir, "coworker.sock")
		mgr := &Manager{globalDir: globalDir, sockPath: sockPath}

		tokPath, ctxPath, err := mgr.writeMemberAuthFiles("rm-ctx1", "alice", "raw-room-secret")
		if err != nil {
			t.Fatalf("writeMemberAuthFiles() error = %v", err)
		}
		if filepath.Base(tokPath) != "rm-ctx1__alice.tok" || filepath.Base(ctxPath) != "rm-ctx1__alice.ctx" {
			t.Fatalf("unexpected filenames: tok=%q ctx=%q", tokPath, ctxPath)
		}
		fi, err := os.Lstat(ctxPath)
		if err != nil {
			t.Fatalf("Lstat(ctxPath) error = %v", err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Fatalf("ctx file perm = %o, want 0600", fi.Mode().Perm())
		}
		raw, err := os.ReadFile(ctxPath)
		if err != nil {
			t.Fatalf("ReadFile(ctxPath) error = %v", err)
		}
		if !strings.HasSuffix(string(raw), "\n") {
			t.Fatalf("expected trailing newline in .ctx file: %q", string(raw))
		}
		if strings.Contains(string(raw), "raw-room-secret") {
			t.Fatalf(".ctx file must NEVER contain raw room token")
		}
		var parsed memberContextFile
		if err := json.Unmarshal(raw, &parsed); err != nil {
			t.Fatalf("Unmarshal .ctx: %v", err)
		}
		wantDerived := DeriveMemberToken("raw-room-secret", "alice")
		if parsed.Version != 1 || parsed.Sock != sockPath || parsed.Room != "rm-ctx1" || parsed.Coworker != "alice" || parsed.Token != wantDerived {
			t.Fatalf("unexpected .ctx payload: %+v", parsed)
		}

		// Symlink leaf .ctx must be rejected without touching victim.
		victim := filepath.Join(globalDir, "ctx-victim.txt")
		if err := os.WriteFile(victim, []byte("untouched"), 0o600); err != nil {
			t.Fatalf("WriteFile victim: %v", err)
		}
		symCtx := filepath.Join(mgr.roomTokenDir(), "rm-ctx1__bob.ctx")
		if err := os.Symlink(victim, symCtx); err != nil {
			t.Fatalf("Symlink: %v", err)
		}
		if _, err := mgr.writeMemberContextFile("rm-ctx1", "bob", "raw-room-secret"); err == nil {
			t.Fatalf("expected symlink leaf .ctx file to be rejected")
		}
		if got, _ := os.ReadFile(victim); string(got) != "untouched" {
			t.Fatalf("victim file was modified: %q", string(got))
		}
		// CleanupMemberTokenFile must NOT delete symlinks, and MUST delete regular .tok + .ctx.
		mgr.CleanupMemberTokenFile("rm-ctx1", "bob")
		if _, err := os.Lstat(symCtx); err != nil {
			t.Fatalf("CleanupMemberTokenFile must not delete symlink .ctx: %v", err)
		}
		_ = os.Remove(symCtx)

		mgr.CleanupMemberTokenFile("rm-ctx1", "alice")
		if _, err := os.Lstat(tokPath); !os.IsNotExist(err) {
			t.Fatalf("expected alice .tok removed, got err=%v", err)
		}
		if _, err := os.Lstat(ctxPath); !os.IsNotExist(err) {
			t.Fatalf("expected alice .ctx removed, got err=%v", err)
		}

		// CleanupRoomTokenFile & cleanupStaleRoomTokenFiles remove both .tok and .ctx.
		_, ctxKeep, err := mgr.writeMemberAuthFiles("rm-keep", "alice", "tok-keep")
		if err != nil {
			t.Fatalf("writeMemberAuthFiles(keep): %v", err)
		}
		tokStale, ctxStale, err := mgr.writeMemberAuthFiles("rm-stale", "alice", "tok-stale")
		if err != nil {
			t.Fatalf("writeMemberAuthFiles(stale): %v", err)
		}
		mgr.cleanupStaleRoomTokenFiles(map[string]bool{"rm-keep": true})
		if _, err := os.Lstat(ctxKeep); err != nil {
			t.Fatalf("expected kept room .ctx preserved: %v", err)
		}
		if _, err := os.Lstat(tokStale); !os.IsNotExist(err) {
			t.Fatalf("expected stale .tok removed, got err=%v", err)
		}
		if _, err := os.Lstat(ctxStale); !os.IsNotExist(err) {
			t.Fatalf("expected stale .ctx removed, got err=%v", err)
		}
		mgr.CleanupRoomTokenFile("rm-keep")
		if _, err := os.Lstat(ctxKeep); !os.IsNotExist(err) {
			t.Fatalf("expected CleanupRoomTokenFile to remove .ctx, got err=%v", err)
		}
	})
}
