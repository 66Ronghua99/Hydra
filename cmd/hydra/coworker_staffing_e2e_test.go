package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestCoworkerCLI_CompiledBinaryRealEngineSandboxE2E(t *testing.T) {
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")

	tmp := t.TempDir()
	globalDir := filepath.Join(tmp, ".hydra")
	wsRW := filepath.Join(tmp, "ws-rw")
	wsRO := filepath.Join(tmp, "ws-ro")
	for _, d := range []string{globalDir, wsRW, wsRO} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	g, err := guard.New(&config.Config{
		MachineID:    "m-e2e-cli",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{wsRW, wsRO},
		EnabledCLIs:  []string{"codex", "agy"},
		CLIPolicies: map[string]config.CLIPolicy{
			"codex": {AllowFullAccess: true, AllowedModels: []string{"gpt-5", "gpt-5-mini"}},
			"agy":   {AllowFullAccess: false, AllowedModels: []string{"gemini-2.5-pro"}},
		},
	}, filepath.Join(tmp, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	st, err := coworker.OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	roster := coworker.NewRoster(globalDir, st, g.FSPolicy())
	for _, spec := range []struct {
		id, name, perm string
	}{
		{"lead", "Room Lead", protocol.PermissionModeWorkspaceWrite},
		{"dev", "Owner Dev", protocol.PermissionModeWorkspaceWrite},
		{"admin-bot", "Owner Admin", protocol.PermissionModeFullAccess},
	} {
		if _, err := roster.Create(protocol.CreateCoworkerRequest{
			ID:          spec.id,
			Name:        spec.name,
			Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
			Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: spec.perm},
			SoulMD:      "# " + spec.name,
			MemoryMD:    "OWNER_PRIVATE_MEM_" + spec.id,
		}); err != nil {
			t.Fatalf("roster.Create(%s): %v", spec.id, err)
		}
	}

	sockDir, err := os.MkdirTemp("/tmp", "hcw-real-e2e-*")
	if err != nil {
		t.Fatalf("MkdirTemp sockDir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "coworker.sock")

	mgr, err := coworker.NewManager(coworker.ManagerConfig{
		MachineID: "m-e2e-cli",
		GlobalDir: globalDir,
		SockPath:  sockPath,
		Store:     st,
		Roster:    roster,
		Guard:     g,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)

	uds := coworker.NewUDSServer(sockPath, mgr)
	if err := uds.Start(context.Background()); err != nil {
		t.Fatalf("UDSServer.Start: %v", err)
	}
	t.Cleanup(func() { _ = uds.Close() })

	allowTrue := true
	maxTurns := 4
	createResp, err := mgr.CreateWorkroom(context.Background(), protocol.CreateWorkroomRequest{
		Title:              "CLI Real Engine Sandbox",
		LeadCoworkerID:     "lead",
		AllowLeadStaffing:  &allowTrue,
		MaxConcurrentTurns: &maxTurns,
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "ws-rw", Path: wsRW, Access: coworker.WorkspaceAccessRW, IsPrimary: true},
			{ID: "ws-ro", Path: wsRO, Access: coworker.WorkspaceAccessRW},
		},
		Members: []protocol.WorkroomMemberInviteSpec{
			{
				CoworkerID:      "lead",
				RoleTag:         coworker.RoleTagLead,
				WorkspaceAccess: map[string]string{"ws-rw": "rw", "ws-ro": "ro"},
			},
			{
				CoworkerID:      "dev",
				RoleTag:         coworker.RoleTagMember,
				ReportsTo:       "lead",
				WorkspaceAccess: map[string]string{"ws-rw": "rw", "ws-ro": "ro"},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := createResp.Workroom.ID
	roomTok, err := st.GetWorkroomToken(roomID)
	if err != nil {
		t.Fatalf("GetWorkroomToken: %v", err)
	}

	writeCtx := func(cid string) string {
		p := filepath.Join(tmp, cid+".ctx")
		raw, _ := json.Marshal(coworkerContextFile{
			Version:  coworkerContextFileVersion,
			Sock:     sockPath,
			Room:     roomID,
			Coworker: cid,
			Token:    coworker.DeriveMemberToken(roomTok, cid),
		})
		if err := os.WriteFile(p, raw, 0o600); err != nil {
			t.Fatalf("write ctx %s: %v", cid, err)
		}
		return p
	}
	leadCtx := writeCtx("lead")
	devCtx := writeCtx("dev")

	// Compile real `hydra` binary into temp dir.
	binName := "hydra"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	binPath := filepath.Join(tmp, binName)
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build cmd/hydra failed: %v\n%s", err, string(out))
	}

	runCLI := func(ctxFile, stdin string, args ...string) (string, error) {
		full := append([]string{"coworker", "--ctx", ctxFile}, args...)
		cmd := exec.Command(binPath, full...)
		cmd.Env = append(os.Environ(), "HYDRA_NO_SERVICE_CTL=1")
		if stdin != "" {
			cmd.Stdin = strings.NewReader(stdin)
		}
		out, err := cmd.CombinedOutput()
		return string(out), err
	}

	// 1. runtime list --json
	out, err := runCLI(leadCtx, "", "runtime", "list", "--json")
	if err != nil {
		t.Fatalf("runtime list failed: %v\n%s", err, out)
	}
	var rtResp struct {
		OK                    bool   `json:"ok"`
		AllowLeadStaffing     bool   `json:"allow_lead_staffing"`
		LeadPermissionCeiling string `json:"lead_permission_ceiling"`
		MaxConcurrentTurns    int    `json:"max_concurrent_turns"`
		Runtimes              []struct {
			CLI string `json:"cli"`
		} `json:"runtimes"`
	}
	if err := json.Unmarshal([]byte(out), &rtResp); err != nil || !rtResp.OK || rtResp.LeadPermissionCeiling != protocol.PermissionModeWorkspaceWrite || rtResp.MaxConcurrentTurns != 4 {
		t.Fatalf("unexpected runtime list response: err=%v resp=%+v raw=%s", err, rtResp, out)
	}

	// 2. status (human readable)
	out, err = runCLI(leadCtx, "", "status")
	if err != nil {
		t.Fatalf("status failed: %v\n%s", err, out)
	}
	for _, want := range []string{"lead_staffing=enabled", "members=2/16", "@lead", "@dev"} {
		if !strings.Contains(out, want) {
			t.Fatalf("status output missing %q:\n%s", want, out)
		}
	}

	// 3. member spawn ephemeral via --soul-file - and --task
	out, err = runCLI(leadCtx, "# Ephemeral QA\nVerify all invariants.\n",
		"member", "spawn", "eph-qa",
		"--name", "Ephemeral QA",
		"--cli", "codex",
		"--model", "gpt-5",
		"--permission", "workspace-write",
		"--role", "sub_lead",
		"--reports-to", "@lead",
		"--mandate", "Run E2E verification",
		"--access", "ws-rw=rw",
		"--soul-file", "-",
		"--task", "Execute full smoke check",
	)
	if err != nil {
		t.Fatalf("member spawn failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "Spawned member @eph-qa (room-ephemeral, role=sub_lead) and dispatched initial task (msg #") {
		t.Fatalf("unexpected spawn output: %s", out)
	}
	// Verify disk dir exists and ws-ro materialized to ro.
	ephDir := filepath.Join(globalDir, "workrooms", roomID, "coworkers", "eph-qa")
	if _, err := os.Stat(filepath.Join(ephDir, "SOUL.md")); err != nil {
		t.Fatalf("expected ephemeral SOUL.md on disk: %v", err)
	}
	spawnedMem, err := st.GetWorkroomMember(roomID, "eph-qa")
	if err != nil || spawnedMem.WorkspaceAccess["ws-ro"] != "ro" {
		t.Fatalf("expected spawned member ws-ro=ro, err=%v mem=%+v", err, spawnedMem)
	}

	// 4. talent list + talent show (verify no memory_md leak)
	out, err = runCLI(leadCtx, "", "talent", "list", "--scope", "all", "--templates")
	if err != nil || !strings.Contains(out, "eph-qa") || !strings.Contains(out, "Templates (") {
		t.Fatalf("talent list failed: err=%v out=%s", err, out)
	}
	out, err = runCLI(leadCtx, "", "talent", "show", "dev", "--scope", "global", "--json")
	if err != nil {
		t.Fatalf("talent show failed: %v\n%s", err, out)
	}
	if strings.Contains(out, "OWNER_PRIVATE_MEM_dev") || strings.Contains(out, `"memory_md"`) {
		t.Fatalf("talent show leaked memory_md: %s", out)
	}

	// 5. talent update + member update + member refresh + member abort
	if out, err = runCLI(leadCtx, "", "talent", "update", "eph-qa", "--scope", "room", "--permission", "read-only", "--model", "gpt-5-mini"); err != nil {
		t.Fatalf("talent update failed: %v\n%s", err, out)
	}
	if out, err = runCLI(leadCtx, "", "member", "update", "eph-qa", "--role", "member", "--access", "ws-rw=ro"); err != nil {
		t.Fatalf("member update failed: %v\n%s", err, out)
	}
	if out, err = runCLI(leadCtx, "", "member", "refresh", "eph-qa", "--mode", "hard", "--note", "sandbox rotate"); err != nil {
		t.Fatalf("member refresh failed: %v\n%s", err, out)
	}
	if out, err = runCLI(leadCtx, "", "member", "abort", "eph-qa"); err != nil {
		t.Fatalf("member abort failed: %v\n%s", err, out)
	}

	// 6. Security rejections via compiled CLI:
	//    6a. Non-Lead (dev) blocked with 403
	if out, err = runCLI(devCtx, "", "member", "spawn", "unauthorized-bot"); err == nil || !strings.Contains(out, "ERR_UNAUTHORIZED") {
		t.Fatalf("expected non-Lead spawn rejection with ERR_UNAUTHORIZED, err=%v out=%s", err, out)
	}
	//    6b. Invite privilege escalation (admin-bot has full-access > lead's workspace-write) blocked with 403
	if out, err = runCLI(leadCtx, "", "member", "invite", "admin-bot"); err == nil || !strings.Contains(out, "ERR_UNAUTHORIZED") {
		t.Fatalf("expected invite escalation rejection, err=%v out=%s", err, out)
	}
	//    6c. Owner global coworker protected from talent delete & member remove --destroy
	if out, err = runCLI(leadCtx, "", "talent", "delete", "dev", "--scope", "global"); err == nil || !strings.Contains(out, "ERR_UNAUTHORIZED") {
		t.Fatalf("expected Owner global talent delete rejection, err=%v out=%s", err, out)
	}
	if out, err = runCLI(leadCtx, "", "member", "remove", "dev", "--destroy"); err == nil || !strings.Contains(out, "ERR_UNAUTHORIZED") {
		t.Fatalf("expected Owner global member remove --destroy rejection, err=%v out=%s", err, out)
	}

	// 7. Clean destroy of ephemeral member removes SQLite row, token files, and disk directory!
	if out, err = runCLI(leadCtx, "", "member", "remove", "eph-qa", "--destroy"); err != nil {
		t.Fatalf("member remove --destroy eph-qa failed: %v\n%s", err, out)
	}
	if _, err := st.GetWorkroomMember(roomID, "eph-qa"); err == nil {
		t.Fatalf("expected eph-qa removed from SQLite")
	}
	if _, err := os.Lstat(ephDir); !os.IsNotExist(err) {
		t.Fatalf("expected ephemeral dir %s deleted after --destroy, err=%v", ephDir, err)
	}
	tokFile := filepath.Join(globalDir, "workrooms", "_tokens", roomID+"__eph-qa.tok")
	if _, err := os.Lstat(tokFile); !os.IsNotExist(err) {
		t.Fatalf("expected token file %s deleted after remove, err=%v", tokFile, err)
	}
}
