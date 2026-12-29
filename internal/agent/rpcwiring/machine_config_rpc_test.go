package rpcwiring

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestMachineConfigRPC_GuardsValidationAndHotReload(t *testing.T) {
	tmp := t.TempDir()
	homeDir := filepath.Join(tmp, "home")
	rootA := filepath.Join(tmp, "rootA")
	rootB := filepath.Join(tmp, "rootB")
	sshDir := filepath.Join(homeDir, ".ssh")
	hydraDir := filepath.Join(homeDir, ".hydra")
	for _, d := range []string{homeDir, rootA, rootB, sshDir, hydraDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	if err := os.WriteFile(filepath.Join(rootB, "hello.txt"), []byte("world"), 0o644); err != nil {
		t.Fatalf("write rootB/hello.txt: %v", err)
	}

	ownerPub, ownerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair owner: %v", err)
	}
	_, machinePriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair machine: %v", err)
	}

	cfgPath := filepath.Join(hydraDir, "config.yaml")
	origYAML := "hub_url: https://hub.example.ts.net\nmachine_id: m1\nmachine_name: OrigBox\nowner_pubkey: " +
		crypto.EncodePublicKey(ownerPub) + "\nmode: control\nallowed_roots:\n  - " + rootA +
		"\nenabled_clis:\n  - codex\nunknown_preserved_key: intact\n"
	if err := os.WriteFile(cfgPath, []byte(origYAML), 0o600); err != nil {
		t.Fatalf("write config.yaml: %v", err)
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}

	g, err := guard.New(cfg, filepath.Join(tmp, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	fileSvc := files.NewService(g, cfg.SecretDenyGlobs)
	cwStore, err := coworker.OpenStore(filepath.Join(tmp, "cw.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer cwStore.Close()
	cwRoster := coworker.NewRoster(hydraDir, cwStore, g.FSPolicy())
	rtMgr := runtime.NewManager(cfg, nil, nil, runtime.ManagerCallbacks{})
	defer rtMgr.Shutdown(context.Background())

	vettedCodex := filepath.Join(tmp, "trusted-bin", "codex")
	cfgMgr := sysconfig.NewMachineConfigManager(sysconfig.MachineConfigManagerOptions{
		ConfigPath: cfgPath,
		Initial:    cfg,
		Guard:      g,
		HomeDir:    homeDir,
		DiscoverFn: func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			return &protocol.DiscoverCLIBinariesResponse{
				OS: goruntime.GOOS,
				CLIs: []protocol.CLIBinaryDiscoveryItem{
					{
						CLI:               "codex",
						DefaultBinaryName: "codex",
						ConfiguredValid:   true,
						AutoResolvedPath:  vettedCodex,
						Candidates: []protocol.CLIBinaryCandidate{
							{Path: vettedCodex, Source: "homebrew", IsAutoDefault: true},
						},
					},
				},
			}, nil
		},
	})
	tc := newTestTunnelClient(cfg, machinePriv, g, nil, nil, fileSvc, nil)
	tc.SetMachineConfigManager(cfgMgr)
	cfgMgr.SetOnApply(func(applyCtx context.Context, next *config.Config) []string {
		g.ApplyConfig(next)
		cwRoster.UpdatePolicy(g.FSPolicy())
		warnings := rtMgr.UpdateConfig(applyCtx, next)
		tc.SetMachineName(next.MachineName)
		return warnings
	})

	ctx := context.Background()

	// 1. Read RPCs work cleanly.
	rawGet, rpcErr := tc.dispatch(ctx, protocol.ActionGetMachineConfig, json.RawMessage(`{}`))
	if rpcErr != nil {
		t.Fatalf("get_machine_config failed: %+v", rpcErr)
	}
	getResp := rawGet.(protocol.GetMachineConfigResponse)
	if getResp.MachineName != "OrigBox" || !getResp.CLIPolicies["codex"].AllowFullAccess {
		t.Fatalf("unexpected initial get_machine_config: %+v", getResp)
	}
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionDiscoverCLIBinaries, json.RawMessage(`{"cli":"codex"}`)); rpcErr != nil {
		t.Fatalf("discover_cli_binaries failed: %+v", rpcErr)
	}

	// 2. Unsigned write MUST be rejected.
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionUpdateMachineConfig, json.RawMessage(`{"machine_name":"Nope"}`)); rpcErr == nil {
		t.Fatalf("expected unsigned update_machine_config to fail")
	}

	// 3. Invalid inputs rejected fail-closed.
	seq := 1
	sendUpdate := func(payload protocol.UpdateMachineConfigPayload) (*protocol.UpdateMachineConfigResponse, *protocol.RPCError) {
		seq++
		signed := signCoworkerRPC(t, ownerPriv, "m1", protocol.ActionUpdateMachineConfig, seq, payload)
		res, err := tc.dispatch(ctx, protocol.ActionUpdateMachineConfig, signed)
		if err != nil {
			return nil, err
		}
		return res.(*protocol.UpdateMachineConfigResponse), nil
	}

	// Empty payload -> ERR_BAD_REQUEST
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{}); err == nil || err.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST on empty payload, got %+v", err)
	}
	// Empty allowed_roots -> ERR_BAD_REQUEST
	emptyRoots := []string{}
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{AllowedRoots: &emptyRoots}); err == nil || err.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST on empty allowed_roots, got %+v", err)
	}
	// Relative, .., sensitive, nonexistent roots
	for _, bad := range []struct {
		path string
		code protocol.ErrorCode
	}{
		{"relative/dir", protocol.ErrPathForbidden},
		{rootA + "/../rootB", protocol.ErrPathForbidden},
		{sshDir, protocol.ErrPathForbidden},
		{hydraDir, protocol.ErrPathForbidden},
		{filepath.Join(tmp, "does-not-exist"), protocol.ErrNotFound},
	} {
		roots := []string{bad.path}
		if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{AllowedRoots: &roots}); err == nil || err.Code != bad.code {
			t.Fatalf("root %q: expected %s, got %+v", bad.path, bad.code, err)
		}
	}
	// Symlink to sensitive directory & dangling symlink rejected as ERR_PATH_FORBIDDEN.
	if goruntime.GOOS != "windows" {
		symSSH := filepath.Join(tmp, "link-ssh")
		_ = os.Symlink(sshDir, symSSH)
		roots := []string{symSSH}
		if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{AllowedRoots: &roots}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("symlink to .ssh: expected ERR_PATH_FORBIDDEN, got %+v", err)
		}
		dangling := filepath.Join(tmp, "dangling-link")
		_ = os.Symlink(filepath.Join(tmp, "missing-target"), dangling)
		roots = []string{dangling}
		if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{AllowedRoots: &roots}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("dangling symlink: expected ERR_PATH_FORBIDDEN, got %+v", err)
		}
	}

	// Broad root ($HOME) without confirm_broad_root -> ERR_BAD_REQUEST; with confirm_broad_root=true -> allowed!
	homeRoots := []string{homeDir}
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{AllowedRoots: &homeRoots}); err == nil || err.Code != protocol.ErrBadRequest || !strings.Contains(err.Message, "confirm_broad_root") {
		t.Fatalf("broad root without confirm: expected ERR_BAD_REQUEST mentioning confirm_broad_root, got %+v", err)
	}
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{AllowedRoots: &homeRoots, ConfirmBroadRoot: true}); err != nil {
		t.Fatalf("broad root with confirm_broad_root=true failed: %+v", err)
	}
	// Once $HOME is already configured, modifying machine_name does NOT re-trigger broad-root error.
	rename1 := "HomeBox"
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{MachineName: &rename1}); err != nil {
		t.Fatalf("updating machine_name while broad root already exists failed: %+v", err)
	}

	// Arbitrary free-form binary_path MUST be rejected with ERR_PATH_FORBIDDEN!
	evilBin := "/bin/sh"
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{
		CLIPolicies: map[string]protocol.MachineCLIPolicyPatch{
			"codex": {BinaryPath: &evilBin},
		},
	}); err == nil || err.Code != protocol.ErrPathForbidden {
		t.Fatalf("arbitrary binary_path: expected ERR_PATH_FORBIDDEN, got %+v", err)
	}

	// Valid binary_path from candidates + full-access -> false downgrade warning.
	fullPerm := "full-access"
	if _, err := sendUpdate(protocol.UpdateMachineConfigPayload{
		CLIPolicies: map[string]protocol.MachineCLIPolicyPatch{
			"codex": {BinaryPath: &vettedCodex, DefaultPermission: &fullPerm},
		},
	}); err != nil {
		t.Fatalf("setting vetted binary_path + full-access failed: %+v", err)
	}
	disableFull := false
	emptyModels := []string{}
	updDowngrade, rpcErr := sendUpdate(protocol.UpdateMachineConfigPayload{
		CLIPolicies: map[string]protocol.MachineCLIPolicyPatch{
			"codex": {AllowFullAccess: &disableFull, AllowedModels: &emptyModels},
		},
	})
	if rpcErr != nil {
		t.Fatalf("disabling allow_full_access failed: %+v", rpcErr)
	}
	if updDowngrade.Config.CLIPolicies["codex"].AllowFullAccess || updDowngrade.Config.CLIPolicies["codex"].DefaultPermission != "default" {
		t.Fatalf("expected auto-downgrade of default_permission to default, got %+v", updDowngrade.Config.CLIPolicies["codex"])
	}
	if len(updDowngrade.Warnings) == 0 {
		t.Fatalf("expected downgrade warning when disabling allow_full_access")
	}

	// 4. Hot-reload race & live propagation test: switch allowed_roots from [homeDir] to [rootB],
	//    rename machine, and verify guard + files.Service + coworker.Roster immediately reflect rootB & reject rootA.
	var wg sync.WaitGroup
	stopReaders := make(chan struct{})
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopReaders:
					return
				default:
					_ = g.IsPathAllowed(rootB)
					_, _ = fileSvc.ListDirs(rootB, false)
					_ = g.AllowFullAccess("codex")
				}
			}
		}()
	}

	newName := "HotReloadBox"
	newRoots := []string{rootB}
	newCLIs := []string{"codex", "agy"}
	reEnableFull := true
	emptyBin := ""
	updResp, rpcErr := sendUpdate(protocol.UpdateMachineConfigPayload{
		MachineName:  &newName,
		AllowedRoots: &newRoots,
		EnabledCLIs:  &newCLIs,
		CLIPolicies: map[string]protocol.MachineCLIPolicyPatch{
			"codex": {BinaryPath: &emptyBin, AllowFullAccess: &reEnableFull},
		},
	})
	close(stopReaders)
	wg.Wait()

	if rpcErr != nil || !updResp.HotReloaded || !updResp.BackupCreated {
		t.Fatalf("hot-reload update failed: err=%+v resp=%+v", rpcErr, updResp)
	}
	if !g.IsPathAllowed(rootB) || g.IsPathAllowed(rootA) {
		t.Fatalf("guard.IsPathAllowed did not hot-reload: rootB=%v rootA=%v", g.IsPathAllowed(rootB), g.IsPathAllowed(rootA))
	}
	if _, listErr := fileSvc.ListDirs(rootB, false); listErr != nil {
		t.Fatalf("files.Service did not hot-reload rootB: %+v", listErr)
	}
	if _, listErr := fileSvc.ListDirs(rootA, false); listErr == nil || listErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("files.Service did not drop removed rootA: %+v", listErr)
	}
	if tc.MachineName() != "HotReloadBox" {
		t.Fatalf("TunnelClient machineName=%q, want HotReloadBox", tc.MachineName())
	}

	// Verify unknown YAML field preserved on disk & .bak exists.
	diskRaw, rerr := os.ReadFile(cfgPath)
	if rerr != nil || !strings.Contains(string(diskRaw), "unknown_preserved_key: intact") {
		t.Fatalf("expected unknown_preserved_key intact on disk, err=%v", rerr)
	}
	if _, statErr := os.Stat(cfgPath + ".bak"); statErr != nil {
		t.Fatalf("expected config.yaml.bak created, err=%v", statErr)
	}

	// 5. ModeReadOnly MUST block update_machine_config while allowing get_machine_config & discover_cli_binaries.
	if setErr := g.SetMode(config.ModeReadOnly); setErr != nil {
		t.Fatalf("SetMode readonly: %v", setErr)
	}
	if _, roErr := sendUpdate(protocol.UpdateMachineConfigPayload{MachineName: &newName}); roErr == nil || roErr.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("readonly update_machine_config: expected ERR_MACHINE_READONLY, got %+v", roErr)
	}
	if _, roGetErr := tc.dispatch(ctx, protocol.ActionGetMachineConfig, json.RawMessage(`{}`)); roGetErr != nil {
		t.Fatalf("readonly get_machine_config should succeed: %+v", roGetErr)
	}
	if _, roDiscErr := tc.dispatch(ctx, protocol.ActionDiscoverCLIBinaries, json.RawMessage(`{}`)); roDiscErr != nil {
		t.Fatalf("readonly discover_cli_binaries should succeed: %+v", roDiscErr)
	}
}

func TestCreateProjectDirRPC_SecurityConflictAndGitInit(t *testing.T) {
	tc, g, ownerPriv, allowedDir, outsideDir := newCoworkerTestTunnel(t, config.ModeControl)
	ctx := context.Background()

	seq := 500
	sendCreate := func(payload protocol.CreateProjectDirPayload) (*protocol.CreateProjectDirResponse, *protocol.RPCError) {
		seq++
		signed := signCoworkerRPC(t, ownerPriv, "m1", protocol.ActionCreateProjectDir, seq, payload)
		res, err := tc.dispatch(ctx, protocol.ActionCreateProjectDir, signed)
		if err != nil {
			return nil, err
		}
		return res.(*protocol.CreateProjectDirResponse), nil
	}

	// 1. Unsigned write rejected.
	if _, err := tc.dispatch(ctx, protocol.ActionCreateProjectDir, json.RawMessage(`{"parent_path":"`+allowedDir+`","name":"nope"}`)); err == nil {
		t.Fatalf("expected unsigned create_project_dir to fail")
	}

	// 2. Create plain project dir (init_git: false).
	resp1, rpcErr := sendCreate(protocol.CreateProjectDirPayload{
		ParentPath: allowedDir,
		Name:       "alpha-app",
		InitGit:    false,
	})
	if rpcErr != nil {
		t.Fatalf("create alpha-app failed: %+v", rpcErr)
	}
	if resp1.Name != "alpha-app" || resp1.IsGitRepo {
		t.Fatalf("unexpected alpha-app response: %+v", resp1)
	}
	if info, err := os.Stat(resp1.Path); err != nil || !info.IsDir() {
		t.Fatalf("expected directory created at %q, err=%v", resp1.Path, err)
	}

	// 3. Create project dir with init_git: true -> valid .git created.
	respGit, rpcErr := sendCreate(protocol.CreateProjectDirPayload{
		ParentPath: allowedDir,
		Name:       "beta-git-app",
		InitGit:    true,
	})
	if rpcErr != nil {
		t.Fatalf("create beta-git-app failed: %+v", rpcErr)
	}
	if !respGit.IsGitRepo || respGit.GitInitError != "" {
		t.Fatalf("expected git init success, got %+v", respGit)
	}
	if _, err := os.Stat(filepath.Join(respGit.Path, ".git")); err != nil {
		t.Fatalf("expected .git dir in %q, err=%v", respGit.Path, err)
	}

	// 4. Conflict checks: existing dir, existing file, dangling symlink -> ERR_CONFLICT without overwriting.
	if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: allowedDir, Name: "alpha-app"}); err == nil || err.Code != protocol.ErrConflict {
		t.Fatalf("duplicate dir: expected ERR_CONFLICT, got %+v", err)
	}
	existingFile := filepath.Join(allowedDir, "existing-file")
	_ = os.WriteFile(existingFile, []byte("keep-content"), 0o600)
	if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: allowedDir, Name: "existing-file"}); err == nil || err.Code != protocol.ErrConflict {
		t.Fatalf("existing file: expected ERR_CONFLICT, got %+v", err)
	}
	if data, _ := os.ReadFile(existingFile); string(data) != "keep-content" {
		t.Fatalf("existing file content was altered!")
	}
	if goruntime.GOOS != "windows" {
		_ = os.Symlink(filepath.Join(allowedDir, "missing"), filepath.Join(allowedDir, "dangling-entry"))
		if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: allowedDir, Name: "dangling-entry"}); err == nil || err.Code != protocol.ErrConflict {
			t.Fatalf("dangling symlink: expected ERR_CONFLICT, got %+v", err)
		}
	}

	// 5. Forbidden parent_path cases: outside allowed_roots, filesystem root "/", symlink escape.
	if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: outsideDir, Name: "x"}); err == nil || err.Code != protocol.ErrPathForbidden {
		t.Fatalf("outsideDir parent: expected ERR_PATH_FORBIDDEN, got %+v", err)
	}
	if goruntime.GOOS != "windows" {
		if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: "/", Name: "x"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("root '/' parent: expected ERR_PATH_FORBIDDEN, got %+v", err)
		}
		escapeLink := filepath.Join(allowedDir, "escape-parent")
		_ = os.Symlink(outsideDir, escapeLink)
		if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: escapeLink, Name: "x"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("symlink escape parent: expected ERR_PATH_FORBIDDEN, got %+v", err)
		}
	}

	// 6. Invalid & forbidden project names.
	for _, bad := range []struct {
		name string
		code protocol.ErrorCode
	}{
		{"", protocol.ErrBadRequest},
		{".", protocol.ErrBadRequest},
		{"..", protocol.ErrBadRequest},
		{"a/b", protocol.ErrBadRequest},
		{`a\b`, protocol.ErrBadRequest},
		{"a:b", protocol.ErrBadRequest},
		{"bad\nname", protocol.ErrBadRequest},
		{"CON", protocol.ErrBadRequest},
		{"NUL", protocol.ErrBadRequest},
		{"COM1.txt", protocol.ErrBadRequest},
		{"trailing.", protocol.ErrBadRequest},
		{"trailing ", protocol.ErrBadRequest},
		{".git", protocol.ErrPathForbidden},
		{".ssh", protocol.ErrPathForbidden},
		{".hydra", protocol.ErrPathForbidden},
		{".actrl", protocol.ErrPathForbidden},
	} {
		if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: allowedDir, Name: bad.name}); err == nil || err.Code != bad.code {
			t.Fatalf("bad name %q: expected %s, got %+v", bad.name, bad.code, err)
		}
	}

	// 7. ModeReadOnly rejects create_project_dir.
	if err := g.SetMode(config.ModeReadOnly); err != nil {
		t.Fatalf("SetMode readonly: %v", err)
	}
	if _, err := sendCreate(protocol.CreateProjectDirPayload{ParentPath: allowedDir, Name: "ro-app"}); err == nil || err.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("readonly create_project_dir: expected ERR_MACHINE_READONLY, got %+v", err)
	}
}

func TestMachineConfigAndSetModeConcurrentNoDeadlockAndReadOnlyTOCTOU(t *testing.T) {
	tmp := t.TempDir()
	rootA := filepath.Join(tmp, "rootA")
	rootB := filepath.Join(tmp, "rootB")
	_ = os.MkdirAll(rootA, 0o755)
	_ = os.MkdirAll(rootB, 0o755)

	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfgPath := filepath.Join(tmp, "config.yaml")
	cfg := &config.Config{
		HubURL:       "https://hub.example.ts.net",
		MachineID:    "m-stress",
		MachineName:  "StressBox",
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{rootA},
		EnabledCLIs:  []string{"codex"},
	}
	if err := config.Save(cfgPath, cfg); err != nil {
		t.Fatalf("config.Save: %v", err)
	}

	g, err := guard.New(cfg, filepath.Join(tmp, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	cfgMgr := sysconfig.NewMachineConfigManager(sysconfig.MachineConfigManagerOptions{
		ConfigPath: cfgPath,
		Initial:    cfg,
		Guard:      g,
		HomeDir:    tmp,
	})
	// Exact main.go wiring that previously formed an AB-BA cycle:
	// SetMode -> cfgMgr.PersistMode (acquires cfgMgr.mu) vs UpdateMachineConfig -> g.ApplyConfig (acquires g.mu).
	g.SetOnModeChange(cfgMgr.PersistMode)
	cfgMgr.SetOnApply(func(_ context.Context, next *config.Config) []string {
		g.ApplyConfig(next)
		return nil
	})

	// 1. Direct ReadOnly TOCTOU guard inside UpdateMachineConfig (without VerifyWrite).
	if err := g.SetMode(config.ModeReadOnly); err != nil {
		t.Fatalf("SetMode(readonly): %v", err)
	}
	beforeDisk, _ := os.ReadFile(cfgPath)
	roName := "ShouldNeverWrite"
	if _, rpcErr := cfgMgr.UpdateMachineConfig(context.Background(), protocol.UpdateMachineConfigPayload{
		MachineName: &roName,
	}); rpcErr == nil || rpcErr.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("direct UpdateMachineConfig in readonly mode: expected ERR_MACHINE_READONLY, got %+v", rpcErr)
	}
	afterDisk, _ := os.ReadFile(cfgPath)
	if string(afterDisk) != string(beforeDisk) {
		t.Fatalf("UpdateMachineConfig mutated config.yaml while in readonly mode")
	}
	if err := g.SetMode(config.ModeControl); err != nil {
		t.Fatalf("SetMode(control): %v", err)
	}

	// 2. High-concurrency stress test with strict deadlock timeout:
	//    concurrent SetMode toggles + UpdateMachineConfig + GetMachineConfig + Guard reads.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	done := make(chan struct{})
	go func() {
		defer close(done)
		var wg sync.WaitGroup

		// Goroutine 1: rapid SetMode flips.
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				if ctx.Err() != nil {
					return
				}
				mode := config.ModeReadOnly
				if i%2 == 1 {
					mode = config.ModeControl
				}
				if err := g.SetMode(mode); err != nil {
					t.Errorf("SetMode(%s): %v", mode, err)
					return
				}
			}
		}()

		// Goroutine 2 & 3: concurrent UpdateMachineConfig calls.
		for worker := 0; worker < 2; worker++ {
			wg.Add(1)
			go func(w int) {
				defer wg.Done()
				for i := 0; i < 25; i++ {
					if ctx.Err() != nil {
						return
					}
					name := "StressBox-A"
					roots := []string{rootA}
					if (i+w)%2 == 1 {
						name = "StressBox-B"
						roots = []string{rootB}
					}
					_, rpcErr := cfgMgr.UpdateMachineConfig(ctx, protocol.UpdateMachineConfigPayload{
						MachineName:  &name,
						AllowedRoots: &roots,
					})
					if rpcErr != nil && rpcErr.Code != protocol.ErrMachineReadOnly {
						t.Errorf("unexpected UpdateMachineConfig error: %+v", rpcErr)
						return
					}
				}
			}(worker)
		}

		// Goroutine 4: concurrent GetMachineConfig & Guard readers.
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 80; i++ {
				if ctx.Err() != nil {
					return
				}
				_ = cfgMgr.GetMachineConfig()
				_ = g.Mode()
				_ = g.IsPathAllowed(rootA)
				_ = g.IsPathAllowed(rootB)
			}
		}()

		wg.Wait()
	}()

	select {
	case <-done:
	case <-ctx.Done():
		t.Fatalf("DEADLOCK DETECTED: concurrent SetMode + UpdateMachineConfig did not finish within 10s")
	}

	// Ensure config.yaml remains valid and loadable after heavy concurrent mutations.
	if _, err := config.Load(cfgPath); err != nil {
		t.Fatalf("config.Load after concurrent stress failed: %v", err)
	}
}
