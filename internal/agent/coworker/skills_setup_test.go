package coworker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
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

func newSkillsSetupTestManager(t *testing.T, rt RuntimeBridge, allowedRoots []string, onEvent func(event string, payload any)) (*Manager, *guard.Guard, *Store, string) {
	t.Helper()
	tmp := t.TempDir()
	globalDir := filepath.Join(tmp, ".hydra")
	if err := os.MkdirAll(globalDir, 0o700); err != nil {
		t.Fatalf("mkdir globalDir: %v", err)
	}
	st, err := OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	roots := append([]string{tmp}, allowedRoots...)
	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	g, err := guard.New(&config.Config{
		MachineID:    "m-skills-test",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		Mode:         config.ModeControl,
		EnabledCLIs:  []string{"codex", "agy"},
		AllowedRoots: roots,
	}, filepath.Join(tmp, "audit.log"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	roster := NewRoster(globalDir, st, g.FSPolicy())
	mgr, err := NewManager(ManagerConfig{
		MachineID: "m-skills-test",
		GlobalDir: globalDir,
		Store:     st,
		Roster:    roster,
		Runtime:   rt,
		Guard:     g,
		OnEvent:   onEvent,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)
	return mgr, g, st, tmp
}

func TestPrivateSkillsScanReadDeleteAndSecurityGuards(t *testing.T) {
	mgr, _, _, _ := newSkillsSetupTestManager(t, nil, nil, nil)
	ctx := context.Background()

	created, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:      "dev",
		Name:    "Dev",
		Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:  "# Dev\n",
	})
	if err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}
	baseHash := created.Coworker.Summary.ConfigHash
	if created.Coworker.Summary.PrivateSkillCount != 0 {
		t.Fatalf("expected PrivateSkillCount=0 initially, got %d", created.Coworker.Summary.PrivateSkillCount)
	}

	// Empty skills/ directory must keep ConfigHash byte-identical to legacy hash (zero regression).
	_, cwDir, err := mgr.Roster().CoworkerDir("", "dev")
	if err != nil {
		t.Fatalf("CoworkerDir: %v", err)
	}
	skillsDir := filepath.Join(cwDir, "skills")
	if err := os.MkdirAll(skillsDir, 0o700); err != nil {
		t.Fatalf("mkdir skills: %v", err)
	}
	afterEmpty, err := mgr.Roster().Get("", "dev")
	if err != nil {
		t.Fatalf("Get after empty skills dir: %v", err)
	}
	if afterEmpty.Summary.ConfigHash != baseHash {
		t.Fatalf("empty skills/ changed ConfigHash: got %s want %s", afterEmpty.Summary.ConfigHash, baseHash)
	}

	// Add two private skills: one with YAML frontmatter + helper file, one without frontmatter (fallback).
	s1Dir := filepath.Join(skillsDir, "release-check")
	if err := os.MkdirAll(filepath.Join(s1Dir, "scripts"), 0o700); err != nil {
		t.Fatalf("mkdir s1: %v", err)
	}
	if err := os.WriteFile(filepath.Join(s1Dir, "SKILL.md"), []byte("---\nname: Release Check\ndescription: \"Verify tests and tags before release\"\n---\n\n# Release Check\nStep 1.\n"), 0o600); err != nil {
		t.Fatalf("write s1 SKILL.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(s1Dir, "scripts", "run.sh"), []byte("#!/bin/sh\necho check\n"), 0o600); err != nil {
		t.Fatalf("write s1 helper: %v", err)
	}

	s2Dir := filepath.Join(skillsDir, "quick-lint")
	if err := os.MkdirAll(s2Dir, 0o700); err != nil {
		t.Fatalf("mkdir s2: %v", err)
	}
	if err := os.WriteFile(filepath.Join(s2Dir, "SKILL.md"), []byte("# Quick Lint\nRun go vet and golangci-lint.\nMore details."), 0o600); err != nil {
		t.Fatalf("write s2 SKILL.md: %v", err)
	}

	listResp, err := mgr.ListCoworkerSkills(ctx, protocol.ListCoworkerSkillsRequest{ID: "dev"})
	if err != nil {
		t.Fatalf("ListCoworkerSkills: %v", err)
	}
	if len(listResp.Skills) != 2 {
		t.Fatalf("expected 2 skills, got %+v", listResp.Skills)
	}
	if listResp.Skills[0].DirName != "quick-lint" || listResp.Skills[0].Name != "quick-lint" || !strings.Contains(listResp.Skills[0].Description, "Run go vet") {
		t.Fatalf("unexpected fallback skill summary: %+v", listResp.Skills[0])
	}
	if listResp.Skills[1].DirName != "release-check" || listResp.Skills[1].Name != "Release Check" || listResp.Skills[1].Description != "Verify tests and tags before release" || listResp.Skills[1].FileCount != 2 {
		t.Fatalf("unexpected frontmatter skill summary: %+v", listResp.Skills[1])
	}

	// ConfigHash must change when skills exist, and PrivateSkillCount == 2.
	withSkills, err := mgr.Roster().Get("", "dev")
	if err != nil {
		t.Fatalf("Get with skills: %v", err)
	}
	if withSkills.Summary.PrivateSkillCount != 2 {
		t.Fatalf("expected PrivateSkillCount=2, got %d", withSkills.Summary.PrivateSkillCount)
	}
	if withSkills.Summary.ConfigHash == baseHash {
		t.Fatalf("expected ConfigHash to change after adding private skills")
	}

	// Read default SKILL.md and nested helper file.
	gotMD, err := mgr.GetCoworkerSkill(ctx, protocol.GetCoworkerSkillRequest{ID: "dev", SkillName: "release-check"})
	if err != nil || gotMD.Skill.RelPath != "SKILL.md" || !strings.Contains(gotMD.Skill.Content, "Step 1.") {
		t.Fatalf("GetCoworkerSkill SKILL.md failed: err=%v resp=%+v", err, gotMD)
	}
	gotHelper, err := mgr.GetCoworkerSkill(ctx, protocol.GetCoworkerSkillRequest{ID: "dev", SkillName: "release-check", RelPath: "scripts/run.sh"})
	if err != nil || gotHelper.Skill.RelPath != "scripts/run.sh" || !strings.Contains(gotHelper.Skill.Content, "echo check") {
		t.Fatalf("GetCoworkerSkill helper failed: err=%v resp=%+v", err, gotHelper)
	}

	// Invalid names & traversal paths rejected.
	for _, badName := range []string{"", "../evil", "BadUpper", ".hidden", "has space"} {
		if _, err := mgr.GetCoworkerSkill(ctx, protocol.GetCoworkerSkillRequest{ID: "dev", SkillName: badName}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for bad skill name %q, got %v", badName, err)
		}
	}
	for _, badRel := range []string{"../SOUL.md", "/etc/passwd", "scripts/../../SOUL.md", `scripts\..\SOUL.md`} {
		if _, err := mgr.GetCoworkerSkill(ctx, protocol.GetCoworkerSkillRequest{ID: "dev", SkillName: "release-check", RelPath: badRel}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for bad relpath %q, got %v", badRel, err)
		}
	}

	// Binary file with NUL byte rejected on read.
	binPath := filepath.Join(s1Dir, "scripts", "bin.dat")
	if err := os.WriteFile(binPath, []byte{0x89, 'P', 'N', 'G', 0x00, 0x01}, 0o600); err != nil {
		t.Fatalf("write bin.dat: %v", err)
	}
	if _, err := mgr.GetCoworkerSkill(ctx, protocol.GetCoworkerSkillRequest{ID: "dev", SkillName: "release-check", RelPath: "scripts/bin.dat"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for binary NUL file, got %v", err)
	}
	_ = os.Remove(binPath)

	// Oversized SKILL.md (> 256 KiB) rejected by scanner and marks coworker untrusted + validation_error.
	bigSkillDir := filepath.Join(skillsDir, "too-big")
	if err := os.MkdirAll(bigSkillDir, 0o700); err != nil {
		t.Fatalf("mkdir too-big: %v", err)
	}
	if err := os.WriteFile(filepath.Join(bigSkillDir, "SKILL.md"), make([]byte, MaxSkillMDBytes+1), 0o600); err != nil {
		t.Fatalf("write big SKILL.md: %v", err)
	}
	oversized, err := mgr.Roster().Get("", "dev")
	if err != nil {
		t.Fatalf("Get with oversized skill: %v", err)
	}
	if oversized.Summary.ValidationError == "" || oversized.Summary.TrustStatus != TrustStatusUntrusted {
		t.Fatalf("expected untrusted + validation_error for oversized SKILL.md, got %+v", oversized.Summary)
	}
	_ = os.RemoveAll(bigSkillDir)

	// Symlink inside skills/ rejected (Unix / non-Windows or when symlinks allowed).
	if goruntime.GOOS != "windows" {
		outside := filepath.Join(t.TempDir(), "secret.txt")
		_ = os.WriteFile(outside, []byte("top-secret"), 0o600)
		linkPath := filepath.Join(s1Dir, "leak.md")
		if err := os.Symlink(outside, linkPath); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if _, err := mgr.ListCoworkerSkills(ctx, protocol.ListCoworkerSkillsRequest{ID: "dev"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput on symlink inside skill, got %v", err)
		}
		symDetail, err := mgr.Roster().Get("", "dev")
		if err != nil {
			t.Fatalf("Get with symlink: %v", err)
		}
		if symDetail.Summary.ValidationError == "" || symDetail.Summary.TrustStatus != TrustStatusUntrusted {
			t.Fatalf("expected untrusted + validation_error on symlink inside skill, got %+v", symDetail.Summary)
		}
		_ = os.Remove(linkPath)

		// Symlinked skill directory cannot be deleted via DeleteCoworkerSkill.
		symSkillDir := filepath.Join(skillsDir, "sym-skill")
		outsideDir := t.TempDir()
		if err := os.Symlink(outsideDir, symSkillDir); err != nil {
			t.Fatalf("symlink dir: %v", err)
		}
		if _, err := mgr.DeleteCoworkerSkill(ctx, protocol.DeleteCoworkerSkillRequest{ID: "dev", SkillName: "sym-skill"}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput refusing to delete symlinked skill dir, got %v", err)
		}
		_ = os.Remove(symSkillDir)
	}

	// Capacity cap: > 32 skills rejected.
	for i := 0; i < MaxCoworkerPrivateSkills+1; i++ {
		d := filepath.Join(skillsDir, fmt.Sprintf("cap-%02d", i))
		_ = os.MkdirAll(d, 0o700)
		_ = os.WriteFile(filepath.Join(d, "SKILL.md"), []byte("# Cap\n"), 0o600)
	}
	if _, err := mgr.ListCoworkerSkills(ctx, protocol.ListCoworkerSkillsRequest{ID: "dev"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when exceeding 32 skills, got %v", err)
	}
	for i := 0; i < MaxCoworkerPrivateSkills+1; i++ {
		_ = os.RemoveAll(filepath.Join(skillsDir, fmt.Sprintf("cap-%02d", i)))
	}

	// DeleteCoworkerSkill removes the skill cleanly and recomputes PrivateSkillCount & ConfigHash.
	delResp, err := mgr.DeleteCoworkerSkill(ctx, protocol.DeleteCoworkerSkillRequest{ID: "dev", SkillName: "quick-lint"})
	if err != nil || !delResp.OK || delResp.Coworker.PrivateSkillCount != 1 {
		t.Fatalf("DeleteCoworkerSkill failed: err=%v resp=%+v", err, delResp)
	}
	delResp2, err := mgr.DeleteCoworkerSkill(ctx, protocol.DeleteCoworkerSkillRequest{ID: "dev", SkillName: "release-check"})
	if err != nil || !delResp2.OK || delResp2.Coworker.PrivateSkillCount != 0 || delResp2.Coworker.ConfigHash != baseHash {
		t.Fatalf("DeleteCoworkerSkill second failed or hash did not return to base: err=%v resp=%+v wantHash=%s", err, delResp2, baseHash)
	}
}

func TestPrivateSkillsProjectLocalTrustInvalidationAndWorkroomGate(t *testing.T) {
	mgr, _, _, tmp := newSkillsSetupTestManager(t, nil, nil, nil)
	ctx := context.Background()

	projectDir := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatalf("mkdir projectDir: %v", err)
	}

	created, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:        "auditor",
		ScopeRoot: projectDir,
		Name:      "Auditor",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# Auditor\n",
		AutoTrust: true,
	})
	if err != nil {
		t.Fatalf("CreateCoworker project-local: %v", err)
	}
	if created.Coworker.Summary.TrustStatus != TrustStatusTrusted {
		t.Fatalf("expected trusted after AutoTrust=true, got %s", created.Coworker.Summary.TrustStatus)
	}
	origHash := created.Coworker.Summary.ConfigHash

	// Modify private skills on disk -> ConfigHash MUST change and TrustStatus MUST flip to modified.
	_, cwDir, err := mgr.Roster().CoworkerDir(projectDir, "auditor")
	if err != nil {
		t.Fatalf("CoworkerDir: %v", err)
	}
	skDir := filepath.Join(cwDir, "skills", "sec-audit")
	if err := os.MkdirAll(skDir, 0o700); err != nil {
		t.Fatalf("mkdir skDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(skDir, "SKILL.md"), []byte("---\nname: sec-audit\ndescription: Security audit rules\n---\nCheck everything.\n"), 0o600); err != nil {
		t.Fatalf("write SKILL.md: %v", err)
	}

	reloaded, err := mgr.Roster().Get(projectDir, "auditor")
	if err != nil {
		t.Fatalf("Get reloaded: %v", err)
	}
	if reloaded.Summary.ConfigHash == origHash {
		t.Fatalf("expected ConfigHash to change after private skill addition")
	}
	if reloaded.Summary.TrustStatus != TrustStatusModified {
		t.Fatalf("expected TrustStatus=modified after private skill addition, got %s", reloaded.Summary.TrustStatus)
	}

	// CreateWorkroom MUST reject the modified Project-Local coworker with ErrUntrusted.
	_, err = mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Blocked Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo", Path: projectDir, Access: "rw", IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "auditor", ScopeRoot: projectDir},
		},
	})
	if !errors.Is(err, ErrUntrusted) {
		t.Fatalf("expected CreateWorkroom to reject modified coworker with ErrUntrusted, got %v", err)
	}

	// Re-Trust with new hash restores TrustStatus=trusted and unblocks CreateWorkroom.
	if _, err := mgr.TrustCoworker(ctx, protocol.TrustCoworkerRequest{
		ID:         "auditor",
		ScopeRoot:  projectDir,
		ConfigHash: reloaded.Summary.ConfigHash,
		Trusted:    true,
	}); err != nil {
		t.Fatalf("TrustCoworker: %v", err)
	}
	if _, err := mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Trusted Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "repo", Path: projectDir, Access: "rw", IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{CoworkerID: "auditor", ScopeRoot: projectDir},
		},
	}); err != nil {
		t.Fatalf("CreateWorkroom after re-trust failed: %v", err)
	}
}

func TestPrivateSkillsPreambleAndUDSIsolation(t *testing.T) {
	// 1. Preamble injection bounded at MaxInlinePrivateSkillsBytes even with 30 verbose skills.
	var many []protocol.CoworkerSkillSummary
	for i := 0; i < 30; i++ {
		many = append(many, protocol.CoworkerSkillSummary{
			DirName:     fmt.Sprintf("skill-%02d", i),
			Name:        fmt.Sprintf("Skill %02d", i),
			Description: strings.Repeat("Detailed operational playbook instructions. ", 8),
			Files:       []string{"SKILL.md", "scripts/run.sh"},
		})
	}
	preamble := BuildBootstrapPreamble(BootstrapPreambleInput{
		Room:             protocol.WorkroomSummary{ID: "rm-1", Title: "Room"},
		Member:           protocol.WorkroomMember{RoomID: "rm-1", CoworkerID: "dev", DisplayName: "Dev"},
		Blueprint:        protocol.CoworkerDetail{Summary: protocol.CoworkerSummary{ID: "dev", Name: "Dev"}},
		PrivateSkills:    many,
		PrivateSkillsDir: "/tmp/coworkers/dev/skills",
		HydraBin:         "/bin/hydra",
		ContextFilePath:  "/tmp/rm-1__dev.ctx",
	})
	if !strings.Contains(preamble, "## Your Private Skills") {
		t.Fatalf("expected ## Your Private Skills section in preamble")
	}
	if !strings.Contains(preamble, "<cw> skill list|read") {
		t.Fatalf("expected <cw> skill command in preamble")
	}
	if !strings.Contains(preamble, "more private skill(s)") {
		t.Fatalf("expected 4 KiB budget truncation notice for 30 verbose skills")
	}
	startIdx := strings.Index(preamble, "## Your Private Skills")
	endIdx := strings.Index(preamble[startIdx:], "\n## ")
	if endIdx > MaxInlinePrivateSkillsBytes {
		t.Fatalf("private skills section exceeded bounded budget: %d > %d bytes", endIdx, MaxInlinePrivateSkillsBytes)
	}

	// 2. UDS isolation: coworker A cannot read coworker B's private skills via CoworkerSkillOp.
	mgr, _, st, _ := newSkillsSetupTestManager(t, nil, nil, nil)
	ctx := context.Background()
	for _, id := range []string{"alice", "bob"} {
		if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID:      id,
			Name:    strings.ToUpper(id),
			Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
			SoulMD:  "# " + id,
		}); err != nil {
			t.Fatalf("CreateCoworker(%s): %v", id, err)
		}
		_, dir, _ := mgr.Roster().CoworkerDir("", id)
		sdir := filepath.Join(dir, "skills", id+"-only")
		_ = os.MkdirAll(sdir, 0o700)
		_ = os.WriteFile(filepath.Join(sdir, "SKILL.md"), []byte("# "+id+" secret skill\n"), 0o600)
	}
	if _, err := st.CreateWorkroom(CreateWorkroomInput{
		ID:             "rm-iso",
		Title:          "Iso Room",
		LeadCoworkerID: "alice",
		Members: []protocol.WorkroomMember{
			{RoomID: "rm-iso", CoworkerID: "alice", DisplayName: "ALICE", Status: MemberStatusIdle},
			{RoomID: "rm-iso", CoworkerID: "bob", DisplayName: "BOB", Status: MemberStatusIdle},
		},
	}); err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	aliceList, err := mgr.CoworkerSkillOp("rm-iso", "alice", CoworkerSkillInput{Action: "list"})
	if err != nil || len(aliceList.Skills) != 1 || aliceList.Skills[0].DirName != "alice-only" {
		t.Fatalf("unexpected alice skill list: err=%v res=%+v", err, aliceList)
	}
	if _, err := mgr.CoworkerSkillOp("rm-iso", "alice", CoworkerSkillInput{Action: "read", Name: "bob-only"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound when alice tries to read bob-only, got %v", err)
	}
}

func TestSetupSessionSecurityGateAndLockedRuntimePatch(t *testing.T) {
	rt := newMockRuntimeBridge()
	mgr, _, _, tmp := newSkillsSetupTestManager(t, rt, nil, nil)
	ctx := context.Background()

	projectDir := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}

	// Create Project-Local coworker with AutoTrust=false (untrusted) and an explicit AgentMode
	// to verify Setup Session strictly strips AgentMode and never elevates privileges.
	created, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:        "local-bot",
		ScopeRoot: projectDir,
		Name:      "Local Bot",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex", AgentMode: "plan"},
		SoulMD:    "# Local Bot\n",
		AutoTrust: false,
	})
	if err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	// Untrusted Project-Local coworker MUST be rejected before launching any runtime session.
	if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:        "local-bot",
		ScopeRoot: projectDir,
		Prompt:    "Add a skill",
	}); !errors.Is(err, ErrUntrusted) {
		t.Fatalf("expected ErrUntrusted starting setup session on untrusted coworker, got %v", err)
	}
	rt.mu.Lock()
	if len(rt.calls) != 0 {
		rt.mu.Unlock()
		t.Fatalf("expected zero runtime calls for untrusted coworker, got %d", len(rt.calls))
	}
	rt.mu.Unlock()

	// Trust coworker -> StartCoworkerSetupSession succeeds with strictly locked runtime patch & cwd.
	if _, err := mgr.TrustCoworker(ctx, protocol.TrustCoworkerRequest{
		ID:         "local-bot",
		ScopeRoot:  projectDir,
		ConfigHash: created.Coworker.Summary.ConfigHash,
		Trusted:    true,
	}); err != nil {
		t.Fatalf("TrustCoworker: %v", err)
	}
	_, expectedDir, err := mgr.Roster().CoworkerDir(projectDir, "local-bot")
	if err != nil {
		t.Fatalf("CoworkerDir: %v", err)
	}

	startResp, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:        "local-bot",
		ScopeRoot: projectDir,
		Prompt:    "Please author a private skill for changelog checks.",
	})
	if err != nil || !startResp.OK {
		t.Fatalf("StartCoworkerSetupSession failed: err=%v resp=%+v", err, startResp)
	}
	if startResp.Session.WorkDir != expectedDir {
		t.Fatalf("expected WorkDir=%q, got %q", expectedDir, startResp.Session.WorkDir)
	}

	rt.mu.Lock()
	if len(rt.calls) != 1 {
		rt.mu.Unlock()
		t.Fatalf("expected 1 CreateSession call, got %d", len(rt.calls))
	}
	call := rt.calls[0]
	rt.mu.Unlock()

	if call.ProjectPath != expectedDir {
		t.Fatalf("expected runtime cwd=%q, got %q", expectedDir, call.ProjectPath)
	}
	if call.Patch.PermissionMode == nil || *call.Patch.PermissionMode != PermissionDefault {
		t.Fatalf("expected PermissionDefault (never workspace-write/full-access), got %+v", call.Patch.PermissionMode)
	}
	if call.Patch.AutoApproveTools {
		t.Fatalf("expected AutoApproveTools=false in setup session")
	}
	if call.Patch.ToolApprovalMode != runtime.ToolApprovalNone {
		t.Fatalf("expected ToolApprovalNone, got %q", call.Patch.ToolApprovalMode)
	}
	if call.Patch.AgentMode != nil {
		t.Fatalf("expected nil AgentMode (no privilege elevation), got %q", *call.Patch.AgentMode)
	}
	if !call.Patch.UseBotBroker {
		t.Fatalf("expected UseBotBroker=true")
	}

	// Direct check on buildSetupRuntimePatch for both ACP and Codex CLIs.
	for _, cli := range []string{"agy", "codex"} {
		patch := mgr.buildSetupRuntimePatch(cli, "", "medium")
		if patch.PermissionMode == nil || *patch.PermissionMode != PermissionDefault {
			t.Fatalf("buildSetupRuntimePatch(%s): expected PermissionDefault, got %+v", cli, patch.PermissionMode)
		}
		if patch.AutoApproveTools || patch.ToolApprovalMode != runtime.ToolApprovalNone || patch.AgentMode != nil {
			t.Fatalf("buildSetupRuntimePatch(%s): unexpected approval/mode elevation: %+v", cli, patch)
		}
	}
}

func TestSetupSessionFullLifecycleInteractionsThrottleAndWatcherIsolation(t *testing.T) {
	rt := newMockRuntimeBridge()
	var (
		evMu          sync.Mutex
		setupEvents   []protocol.CoworkerSetupSessionUpdatedEvent
		rosterUpdates int
	)
	onEvent := func(event string, payload any) {
		evMu.Lock()
		defer evMu.Unlock()
		switch event {
		case protocol.EventCoworkerSetupSessionUpdated:
			if ev, ok := payload.(protocol.CoworkerSetupSessionUpdatedEvent); ok {
				setupEvents = append(setupEvents, ev)
			}
		case protocol.EventCoworkerRosterUpdated:
			rosterUpdates++
		}
	}

	mgr, g, st, tmp := newSkillsSetupTestManager(t, rt, nil, onEvent)
	ctx := context.Background()

	projectDir := filepath.Join(tmp, "proj")
	_ = os.MkdirAll(projectDir, 0o755)
	created, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:        "ops",
		ScopeRoot: projectDir,
		Name:      "Ops",
		Runtime:   protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:    "# Ops\n",
		AutoTrust: true,
	})
	if err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	// Start setup session.
	startResp, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:        "ops",
		ScopeRoot: projectDir,
		Prompt:    "Create deploy-check skill",
	})
	if err != nil {
		t.Fatalf("StartCoworkerSetupSession: %v", err)
	}
	revStart := startResp.Session.Revision
	if revStart < 1 {
		t.Fatalf("expected initial setup session Revision >= 1, got %d", revStart)
	}
	rt.mu.Lock()
	sessID := rt.calls[0].SessionID
	rt.mu.Unlock()
	key := runtime.SessionKey{AgentType: "codex", SessionID: sessID}

	// IsSetupSession & IsCoworkerSession & IsInternalPath checks (watcher zero-pollution).
	if !mgr.IsSetupSession("codex", sessID) {
		t.Fatalf("expected IsSetupSession=true")
	}
	if !mgr.IsCoworkerSession("codex", sessID) {
		t.Fatalf("expected IsCoworkerSession=true")
	}
	if !mgr.IsInternalPath(startResp.Session.WorkDir) {
		t.Fatalf("expected IsInternalPath=true for coworker config dir %q", startResp.Session.WorkDir)
	}
	if mgr.IsInternalPath(projectDir) {
		t.Fatalf("IsInternalPath must NEVER hide project root %q", projectDir)
	}
	if !mgr.IsInternalPath(filepath.Join(mgr.globalDir, "coworkers", "global-bot")) {
		t.Fatalf("expected IsInternalPath=true for global coworker dir")
	}
	// IsCoworkerConfigPath matches ONLY coworker config dirs (global & project-local),
	// NEVER workrooms/<id>/scratch, workroom-worktrees/<id>/<member>, or normal project roots.
	if !mgr.IsCoworkerConfigPath(startResp.Session.WorkDir) {
		t.Fatalf("expected IsCoworkerConfigPath=true for project-local coworker dir %q", startResp.Session.WorkDir)
	}
	if !mgr.IsCoworkerConfigPath(filepath.Join(mgr.globalDir, "coworkers", "global-bot")) {
		t.Fatalf("expected IsCoworkerConfigPath=true for global coworker dir")
	}
	for _, nonConfigPath := range []string{
		filepath.Join(mgr.globalDir, "workrooms", "rm-1", "scratch"),
		filepath.Join(mgr.globalDir, "workroom-worktrees", "rm-1", "m1"),
		projectDir,
	} {
		if mgr.IsCoworkerConfigPath(nonConfigPath) {
			t.Fatalf("expected IsCoworkerConfigPath=false for %q", nonConfigPath)
		}
	}

	// GetCoworkerSetupSession recovers state.
	got, err := mgr.GetCoworkerSetupSession(ctx, protocol.GetCoworkerSetupSessionRequest{ID: "ops", ScopeRoot: projectDir})
	if err != nil || !got.Active || got.Session == nil || got.Session.SetupID != startResp.Session.SetupID {
		t.Fatalf("GetCoworkerSetupSession failed: err=%v resp=%+v", err, got)
	}

	// Rapid OnRuntimeLiveUpdate calls are throttled (150ms) and update streaming state.
	for i := 0; i < 5; i++ {
		mgr.OnRuntimeLiveUpdate(protocol.SessionLiveUpdateEvent{
			AgentType:         "codex",
			SessionID:         sessID,
			StreamingMarkdown: fmt.Sprintf("chunk-%d", i),
			Activity:          &protocol.LiveActivity{Phase: "tool", Label: "write_file"},
		})
	}
	time.Sleep(220 * time.Millisecond)
	gotAfterStream, err := mgr.GetCoworkerSetupSession(ctx, protocol.GetCoworkerSetupSessionRequest{ID: "ops", ScopeRoot: projectDir})
	if err != nil || gotAfterStream.Session.StreamingMarkdown != "chunk-4" || gotAfterStream.Session.Activity == nil {
		t.Fatalf("expected latest throttled live update, got %+v", gotAfterStream.Session)
	}
	revStream := gotAfterStream.Session.Revision
	if revStream <= revStart {
		t.Fatalf("expected Revision to advance on live updates: stream=%d <= start=%d", revStream, revStart)
	}

	// InteractionRequested -> waiting_input -> RespondCoworkerSetupInteraction -> running.
	item := protocol.PendingInteraction{
		InteractionID: "int-write-1",
		AgentType:     "codex",
		SessionID:     sessID,
		Kind:          "approval",
		Title:         "Write skills/deploy-check/SKILL.md",
	}
	rt.EmitInteractionRequested(key, item)
	gotWait, _ := mgr.GetCoworkerSetupSession(ctx, protocol.GetCoworkerSetupSessionRequest{ID: "ops", ScopeRoot: projectDir})
	if gotWait.Session.Status != SetupStatusWaitingInput || len(gotWait.Session.PendingInteractions) != 1 {
		t.Fatalf("expected waiting_input with 1 pending interaction, got %+v", gotWait.Session)
	}
	revWait := gotWait.Session.Revision
	if revWait <= revStream {
		t.Fatalf("expected Revision to advance on InteractionRequested: wait=%d <= stream=%d", revWait, revStream)
	}
	respInt, err := mgr.RespondCoworkerSetupInteraction(ctx, protocol.RespondCoworkerSetupInteractionRequest{
		ID:            "ops",
		ScopeRoot:     projectDir,
		InteractionID: "int-write-1",
		Decision:      "allow_once",
	})
	if err != nil || respInt.Session.Status != SetupStatusRunning || len(respInt.Session.PendingInteractions) != 0 {
		t.Fatalf("RespondCoworkerSetupInteraction failed: err=%v resp=%+v", err, respInt)
	}
	revRespond := respInt.Session.Revision
	if revRespond <= revWait {
		t.Fatalf("expected Revision to advance on RespondCoworkerSetupInteraction: respond=%d <= wait=%d", revRespond, revWait)
	}

	// Simulate coworker writing a private skill into its config dir before turn completes.
	newSkillDir := filepath.Join(startResp.Session.WorkDir, "skills", "deploy-check")
	_ = os.MkdirAll(newSkillDir, 0o700)
	_ = os.WriteFile(filepath.Join(newSkillDir, "SKILL.md"), []byte("---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nDone.\n"), 0o600)

	rt.mu.Lock()
	rt.completedMarkdown[key] = "Created `skills/deploy-check/SKILL.md`."
	rt.busySessions[key] = false
	rt.mu.Unlock()
	rt.EmitTurnFinished(key, nil)

	gotIdle, _ := mgr.GetCoworkerSetupSession(ctx, protocol.GetCoworkerSetupSessionRequest{ID: "ops", ScopeRoot: projectDir})
	if gotIdle.Session.Status != SetupStatusIdle || len(gotIdle.Session.Messages) != 2 || gotIdle.Session.Messages[1].Role != "assistant" {
		t.Fatalf("expected idle with 2 messages after TurnFinished, got %+v", gotIdle.Session)
	}
	revIdle := gotIdle.Session.Revision
	if revIdle <= revRespond {
		t.Fatalf("expected Revision to advance on TurnFinished: idle=%d <= respond=%d", revIdle, revRespond)
	}

	// Project-Local coworker is now `modified` because it edited its own files — ongoing setup session MUST still allow follow-up turns!
	reloaded, _ := mgr.Roster().Get(projectDir, "ops")
	if reloaded.Summary.TrustStatus != TrustStatusModified || reloaded.Summary.ConfigHash == created.Coworker.Summary.ConfigHash {
		t.Fatalf("expected TrustStatus=modified after coworker self-edited skills, got %+v", reloaded.Summary)
	}

	sendResp, err := mgr.SendCoworkerSetupPrompt(ctx, protocol.SendCoworkerSetupPromptRequest{
		ID:        "ops",
		ScopeRoot: projectDir,
		Prompt:    "Also add a dry-run flag note.",
	})
	if err != nil || !sendResp.OK || sendResp.Session.Status != SetupStatusRunning || len(sendResp.Session.Messages) != 3 {
		t.Fatalf("follow-up SendCoworkerSetupPrompt failed: err=%v resp=%+v", err, sendResp)
	}
	revSend := sendResp.Session.Revision
	if revSend <= revIdle {
		t.Fatalf("expected Revision to advance on SendCoworkerSetupPrompt: send=%d <= idle=%d", revSend, revIdle)
	}

	// AbortCoworkerSetupTurn resets session back to idle.
	abortResp, err := mgr.AbortCoworkerSetupTurn(ctx, protocol.AbortCoworkerSetupTurnRequest{ID: "ops", ScopeRoot: projectDir})
	if err != nil || !abortResp.OK || abortResp.Session.Status != SetupStatusIdle {
		t.Fatalf("AbortCoworkerSetupTurn failed: err=%v resp=%+v", err, abortResp)
	}
	if abortResp.Session.Revision <= revSend {
		t.Fatalf("expected Revision to advance on AbortCoworkerSetupTurn: abort=%d <= send=%d", abortResp.Session.Revision, revSend)
	}

	// CloseCoworkerSetupSession closes runtime session and emits closed=true + roster refresh.
	closeResp, err := mgr.CloseCoworkerSetupSession(ctx, protocol.CloseCoworkerSetupSessionRequest{ID: "ops", ScopeRoot: projectDir})
	if err != nil || !closeResp.OK || closeResp.Coworker == nil || closeResp.Coworker.PrivateSkillCount != 1 {
		t.Fatalf("CloseCoworkerSetupSession failed: err=%v resp=%+v", err, closeResp)
	}
	if mgr.IsSetupSession("codex", sessID) {
		t.Fatalf("expected IsSetupSession=false after Close")
	}

	// Verify closed event was emitted and roster refreshed.
	evMu.Lock()
	sawClosed := false
	for _, ev := range setupEvents {
		if ev.Closed && ev.CoworkerID == "ops" {
			sawClosed = true
			break
		}
	}
	ru := rosterUpdates
	evMu.Unlock()
	if !sawClosed || ru == 0 {
		t.Fatalf("expected closed setup event and roster refresh, sawClosed=%v rosterUpdates=%d", sawClosed, ru)
	}

	// Simulate daemon restart: a fresh Manager backed by the same SQLite store still filters
	// the historical setup session via IsCoworkerSession (watcher zero-pollution across restarts).
	freshRoster := NewRoster(mgr.globalDir, st, g.FSPolicy())
	freshMgr, err := NewManager(ManagerConfig{
		MachineID: "m-skills-test",
		GlobalDir: mgr.globalDir,
		Store:     st,
		Roster:    freshRoster,
		Guard:     g,
	})
	if err != nil {
		t.Fatalf("fresh NewManager: %v", err)
	}
	if !freshMgr.IsCoworkerSession("codex", sessID) {
		t.Fatalf("expected fresh Manager after restart to still recognize persisted setup session %s", sessID)
	}
}

func TestSetupSessionConcurrencyLimitsIdleReaperReadOnlyAndShutdown(t *testing.T) {
	rt := newMockRuntimeBridge()
	mgr, g, _, _ := newSkillsSetupTestManager(t, rt, nil, nil)
	ctx := context.Background()

	// Create 5 global coworkers.
	for i := 1; i <= 5; i++ {
		id := fmt.Sprintf("cw-%d", i)
		if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID:      id,
			Name:    id,
			Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
			SoulMD:  "# " + id,
		}); err != nil {
			t.Fatalf("CreateCoworker(%s): %v", id, err)
		}
	}

	// Start 4 concurrent setup sessions.
	for i := 1; i <= 4; i++ {
		id := fmt.Sprintf("cw-%d", i)
		if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
			ID:     id,
			Prompt: "Configure me",
		}); err != nil {
			t.Fatalf("StartCoworkerSetupSession(%s): %v", id, err)
		}
	}
	// Duplicate start for same coworker rejected.
	if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:     "cw-1",
		Prompt: "Duplicate",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for duplicate coworker setup session, got %v", err)
	}
	// 5th concurrent session rejected (max 4).
	if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:     "cw-5",
		Prompt: "Over limit",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for 5th concurrent setup session, got %v", err)
	}

	// Idle reaper cleans up stale idle sessions while preserving in-flight ones.
	mgr.mu.Lock()
	mgr.setupIdleTTL = 10 * time.Millisecond
	for _, rec := range mgr.setupSessions {
		rec.inFlight = false
		rec.status = SetupStatusIdle
		rec.lastActivityAt = time.Now().Add(-time.Minute)
		break
	}
	mgr.mu.Unlock()
	mgr.reapIdleSetupSessions(time.Now())
	mgr.mu.Lock()
	remaining := len(mgr.setupSessions)
	mgr.mu.Unlock()
	if remaining != 3 {
		t.Fatalf("expected idle reaper to close 1 stale session leaving 3, got %d", remaining)
	}

	// OnModeChange(ModeReadOnly) immediately closes all remaining setup sessions.
	g.SetMode(config.ModeReadOnly)
	mgr.OnModeChange(config.ModeReadOnly)
	mgr.mu.Lock()
	afterRO := len(mgr.setupSessions)
	mgr.mu.Unlock()
	if afterRO != 0 {
		t.Fatalf("expected 0 active setup sessions after ModeReadOnly, got %d", afterRO)
	}

	// Switch back to control mode, start one session, verify Shutdown closes it cleanly.
	g.SetMode(config.ModeControl)
	mgr.OnModeChange(config.ModeControl)
	if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:     "cw-1",
		Prompt: "Fresh session before shutdown",
	}); err != nil {
		t.Fatalf("StartCoworkerSetupSession after control restore: %v", err)
	}
	mgr.Shutdown()
	mgr.mu.Lock()
	afterShut := len(mgr.setupSessions)
	mgr.mu.Unlock()
	if afterShut != 0 {
		t.Fatalf("expected 0 active setup sessions after Shutdown, got %d", afterShut)
	}
}

func TestDeleteCoworkerDestroysActiveSetupSessionFirst(t *testing.T) {
	rt := newMockRuntimeBridge()
	var (
		evMu          sync.Mutex
		closedEvents  []protocol.CoworkerSetupSessionUpdatedEvent
		cancelCalls   []runtime.SessionKey
		dirExistsAtCancel bool
	)
	onEvent := func(event string, payload any) {
		if event != protocol.EventCoworkerSetupSessionUpdated {
			return
		}
		if ev, ok := payload.(protocol.CoworkerSetupSessionUpdatedEvent); ok && ev.Closed {
			evMu.Lock()
			closedEvents = append(closedEvents, ev)
			evMu.Unlock()
		}
	}

	mgr, _, _, _ := newSkillsSetupTestManager(t, rt, nil, onEvent)
	ctx := context.Background()

	// Fill all 4 global concurrent setup slots (cw-1..cw-4) plus create cw-5.
	for i := 1; i <= 5; i++ {
		id := fmt.Sprintf("cw-%d", i)
		if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID:      id,
			Name:    id,
			Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
			SoulMD:  "# " + id,
		}); err != nil {
			t.Fatalf("CreateCoworker(%s): %v", id, err)
		}
	}
	for i := 1; i <= 4; i++ {
		id := fmt.Sprintf("cw-%d", i)
		if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
			ID:     id,
			Prompt: "Configure " + id,
		}); err != nil {
			t.Fatalf("StartCoworkerSetupSession(%s): %v", id, err)
		}
	}

	_, cw1Dir, err := mgr.Roster().CoworkerDir("", "cw-1")
	if err != nil {
		t.Fatalf("CoworkerDir(cw-1): %v", err)
	}
	rt.mu.Lock()
	cw1SessKey := runtime.SessionKey{AgentType: rt.calls[0].AgentType, SessionID: rt.calls[0].SessionID}
	rt.onCancelTurn = func(key runtime.SessionKey) {
		cancelCalls = append(cancelCalls, key)
		if key == cw1SessKey {
			if _, statErr := os.Stat(cw1Dir); statErr == nil {
				dirExistsAtCancel = true
			}
		}
	}
	rt.mu.Unlock()

	// DeleteCoworker on cw-1 while its Setup Session is active MUST:
	// 1) CancelTurn & CloseSession BEFORE removing cw1Dir (critical on Windows),
	// 2) Broadcast closed=true,
	// 3) Delete cw1Dir cleanly,
	// 4) Immediately free the concurrent setup slot so cw-5 can start!
	if _, err := mgr.DeleteCoworker(ctx, protocol.DeleteCoworkerRequest{ID: "cw-1"}); err != nil {
		t.Fatalf("DeleteCoworker(cw-1): %v", err)
	}
	if _, statErr := os.Stat(cw1Dir); !os.IsNotExist(statErr) {
		t.Fatalf("expected cw-1 dir to be deleted, stat err=%v", statErr)
	}
	if !dirExistsAtCancel {
		t.Fatalf("expected CancelTurn to run BEFORE coworker directory removal")
	}

	rt.mu.Lock()
	foundClosed := false
	for _, k := range rt.closed {
		if k == cw1SessKey {
			foundClosed = true
			break
		}
	}
	rt.mu.Unlock()
	if !foundClosed || len(cancelCalls) == 0 {
		t.Fatalf("expected cw-1 setup session to be cancelled and closed, foundClosed=%v cancelCalls=%+v", foundClosed, cancelCalls)
	}
	if mgr.IsSetupSession(cw1SessKey.AgentType, cw1SessKey.SessionID) {
		t.Fatalf("expected IsSetupSession=false after DeleteCoworker")
	}

	evMu.Lock()
	sawCW1Closed := false
	for _, ev := range closedEvents {
		if ev.CoworkerID == "cw-1" && ev.Closed {
			sawCW1Closed = true
			break
		}
	}
	evMu.Unlock()
	if !sawCW1Closed {
		t.Fatalf("expected coworker.setup_session_updated with closed=true for cw-1")
	}

	// Verify concurrent setup slot was freed: cw-5 can now start immediately!
	if _, err := mgr.StartCoworkerSetupSession(ctx, protocol.StartCoworkerSetupSessionRequest{
		ID:     "cw-5",
		Prompt: "Slot freed!",
	}); err != nil {
		t.Fatalf("expected cw-5 to claim freed setup slot after DeleteCoworker(cw-1), got %v", err)
	}
}
