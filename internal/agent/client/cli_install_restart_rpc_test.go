package client

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func writeFakeExecScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write fake script %s: %v", name, err)
	}
	return p
}

func waitForCLIInstallStatus(t *testing.T, mgr *CLIInstallManager, jobID, wantStatus string, timeout time.Duration) protocol.CLIInstallJobSnapshot {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		var match *protocol.CLIInstallJobSnapshot
		if mgr.lastJob != nil && (jobID == "" || mgr.lastJob.JobID == jobID) && mgr.lastJob.Status == wantStatus {
			cp := cloneJobSnapshot(*mgr.lastJob)
			match = &cp
		} else if mgr.activeJob != nil && (jobID == "" || mgr.activeJob.snapshot.JobID == jobID) && mgr.activeJob.snapshot.Status == wantStatus {
			cp := cloneJobSnapshot(mgr.activeJob.snapshot)
			match = &cp
		}
		mgr.mu.Unlock()
		if match != nil {
			return *match
		}
		time.Sleep(25 * time.Millisecond)
	}
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	t.Fatalf("timed out waiting for CLI install job=%q status=%q; active=%+v last=%+v", jobID, wantStatus, mgr.activeJob, mgr.lastJob)
	return protocol.CLIInstallJobSnapshot{}
}

func setupPhase2TestHarness(t *testing.T, proxyCfg updater.NetworkConfig, upd *updater.Updater) (
	tc *TunnelClient,
	ownerPriv ed25519.PrivateKey,
	cfgMgr *MachineConfigManager,
	netMgr *MachineNetworkManager,
	cliMgr *CLIInstallManager,
	auditPath string,
	events *[]protocol.CLIInstallJobSnapshot,
	eventsMu *sync.Mutex,
) {
	t.Helper()
	tmp := t.TempDir()
	ownerPub, ownerPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	_, machPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	rootDir := filepath.Join(tmp, "workspaces")
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(tmp, "config.yaml")
	auditPath = filepath.Join(tmp, "audit.jsonl")
	cfg := &config.Config{
		HubURL:        "https://hub.example.test",
		MachineID:     "m-p2-test",
		MachineName:   "Phase2-Host",
		OwnerPubKey:   base64.StdEncoding.EncodeToString(ownerPub),
		Mode:          config.ModeControl,
		AllowedRoots:  []string{rootDir},
		EnabledCLIs:   []string{"codex"},
		Network:       proxyCfg,
		CLIPolicies:   map[string]config.CLIPolicy{},
	}
	if err := config.Save(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatal(err)
	}
	cfgMgr = NewMachineConfigManager(MachineConfigManagerOptions{
		ConfigPath: cfgPath,
		Initial:    cfg,
		Guard:      g,
		HomeDir:    tmp,
	})
	g.SetOnModeChange(cfgMgr.PersistMode)
	netMgr = NewMachineNetworkManager(cfg.HubURL, proxyCfg, "config", cfgMgr.PersistNetwork, nil)

	var evList []protocol.CLIInstallJobSnapshot
	var evMu sync.Mutex

	tc = NewTunnelClient(cfg, machPriv, g, nil, nil, files.NewService(g, nil), nil)
	tc.SetMachineConfigManager(cfgMgr)
	tc.SetNetworkConfigHandlers(netMgr.View, netMgr.Update)
	if upd != nil {
		tc.SetUpdater(upd)
		cfgMgr.SetRestartCapFn(func() *protocol.AgentRestartCapability {
			c := upd.RestartCapability(tc.currentActiveSessionCount())
			return &c
		})
	}
	events = &evList
	eventsMu = &evMu

	cliMgr = NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:       cfg.MachineID,
		HubURL:          cfg.HubURL,
		ConfigManager:   cfgMgr,
		NetworkProvider: netMgr.Current,
		Guard:           g,
		HomeDir:         tmp,
		VersionTimeout:  5 * time.Second,
		InstallTimeout:  15 * time.Second,
		EmitThrottle:    20 * time.Millisecond,
		EmitEvent: func(_ context.Context, action string, payload any) error {
			if action == protocol.EventMachineCLIInstallUpdated {
				if snap, ok := payload.(protocol.CLIInstallJobSnapshot); ok {
					evMu.Lock()
					evList = append(evList, snap)
					evMu.Unlock()
				}
			}
			return nil
		},
	})
	tc.SetCLIInstallManager(cliMgr)
	t.Cleanup(func() { cliMgr.Shutdown() })
	return
}

func TestPhase2WriteRPCsRejectUnsignedBadSigReplayAndReadOnly(t *testing.T) {
	ctx := context.Background()
	upd := updater.New(updater.Options{
		Role:             updater.RoleAgent,
		BinaryPath:       filepath.Join(t.TempDir(), "agent-server"),
		SkipServiceCheck: true,
		RestartFn:        func(context.Context, updater.RestartPlan) error { return nil },
	})
	tc, ownerPriv, _, _, _, _, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{Mode: updater.NetworkModeDirect}, upd)
	_, wrongPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	writeCases := []struct {
		action  string
		payload any
	}{
		{protocol.ActionInstallMachineCLI, protocol.InstallMachineCLIPayload{CLI: "codex", Action: "install"}},
		{protocol.ActionCancelMachineCLIInstall, protocol.CancelMachineCLIInstallPayload{}},
		{protocol.ActionRestartMachineAgent, protocol.RestartMachineAgentPayload{Reason: "test"}},
	}

	// 1. Missing / unsigned envelope rejected.
	for _, wc := range writeCases {
		raw, _ := json.Marshal(wc.payload)
		_, rpcErr := tc.dispatch(ctx, wc.action, raw)
		if rpcErr == nil {
			t.Fatalf("unsigned %s: expected rejection, got nil", wc.action)
		}
	}

	// 2. Wrong signature rejected.
	for _, wc := range writeCases {
		env := signUpdateEnvelope(t, wrongPriv, "m-p2-test", wc.action, "bad-"+wc.action, wc.payload)
		_, rpcErr := tc.dispatch(ctx, wc.action, env)
		if rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
			t.Fatalf("wrong-sig %s: got %+v, want ERR_INVALID_SIGNATURE", wc.action, rpcErr)
		}
	}

	// 3. Valid restart succeeds once, replay with same nonce is rejected.
	restartEnv := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionRestartMachineAgent, "replay-nonce-1", protocol.RestartMachineAgentPayload{Reason: "apply"})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, restartEnv); rpcErr != nil {
		t.Fatalf("valid restart failed: %+v", rpcErr)
	}
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, restartEnv); rpcErr == nil || rpcErr.Code != protocol.ErrReplayNonce {
		t.Fatalf("replayed restart: got %+v, want ERR_REPLAY_NONCE", rpcErr)
	}

	// 4. Read-only mode blocks all 3 write RPCs.
	roEnv := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionSetMachineMode, "mode-ro", map[string]string{"mode": config.ModeReadOnly})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionSetMachineMode, roEnv); rpcErr != nil {
		t.Fatalf("set readonly failed: %+v", rpcErr)
	}
	for _, wc := range writeCases {
		env := signUpdateEnvelope(t, ownerPriv, "m-p2-test", wc.action, "ro-"+wc.action, wc.payload)
		_, rpcErr := tc.dispatch(ctx, wc.action, env)
		if rpcErr == nil || rpcErr.Code != protocol.ErrMachineReadOnly {
			t.Fatalf("readonly %s: got %+v, want ERR_MACHINE_READONLY", wc.action, rpcErr)
		}
	}
}

func TestGetMachineCLIStatusProbesVersionsCacheProxyRedactionAndStrategies(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)

	npmPath := writeFakeExecScript(t, testBinDir, "npm", `if [ "$1" = "--version" ]; then echo "10.9.1"; exit 0; fi`)
	uvPath := writeFakeExecScript(t, testBinDir, "uv", `if [ "$1" = "--version" ]; then echo "uv 0.5.14"; exit 0; fi`)
	gitPath := writeFakeExecScript(t, testBinDir, "git", `if [ "$1" = "--version" ]; then echo "git version 2.46.0"; exit 0; fi`)
	codexPath := writeFakeExecScript(t, testBinDir, "codex", `if [ "$1" = "--version" ]; then printf '\033[32mcodex-cli 0.42.0\033[0m\n'; exit 0; fi`)

	proxyCfg := updater.NetworkConfig{
		Mode:            updater.NetworkModeProxy,
		ProxyURL:        "http://alice:supersecret99@127.0.0.1:7890",
		ApplyToRuntimes: false,
	}
	tc, _, _, _, cliMgr, _, _, _ := setupPhase2TestHarness(t, proxyCfg, nil)

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	cliMgr.nowFn = func() time.Time { return now }

	// Isolate discovery so real host tools outside testBinDir don't affect assertions.
	uvEnabled := true
	cliMgr.discoverPrereqFn = func(tool string, opts config.DiscoverPrereqOptions) (string, bool) {
		switch tool {
		case "npm":
			return npmPath, true
		case "uv":
			if uvEnabled {
				return uvPath, true
			}
			return "", false
		case "git":
			return gitPath, true
		default:
			return "", false
		}
	}
	probeCount := 0
	cliMgr.discoverCLIsFn = func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
		probeCount++
		opts.SkipDefaultScanDirs = true
		return config.DiscoverCLIBinaries(opts)
	}

	raw, rpcErr := tc.dispatch(context.Background(), protocol.ActionGetMachineCLIStatus, nil)
	if rpcErr != nil {
		t.Fatalf("get_machine_cli_status failed: %+v", rpcErr)
	}
	resp := raw.(*protocol.GetMachineCLIStatusResponse)

	if !resp.Prereqs["npm"].Available || resp.Prereqs["npm"].Version != "10.9.1" {
		t.Fatalf("unexpected npm prereq: %+v", resp.Prereqs["npm"])
	}
	if !resp.Prereqs["uv"].Available || resp.Prereqs["uv"].Version != "uv 0.5.14" {
		t.Fatalf("unexpected uv prereq: %+v", resp.Prereqs["uv"])
	}
	if !resp.Prereqs["git"].Available || resp.Prereqs["git"].Version != "git version 2.46.0" {
		t.Fatalf("unexpected git prereq: %+v", resp.Prereqs["git"])
	}
	if resp.Proxy.Mode != "proxy" || !resp.Proxy.HasProxyCredentials || strings.Contains(resp.Proxy.ProxyURLRedacted, "supersecret99") {
		t.Fatalf("proxy credentials leaked or misreported: %+v", resp.Proxy)
	}

	byCLI := make(map[string]protocol.MachineCLIItemStatus, len(resp.CLIs))
	for _, c := range resp.CLIs {
		byCLI[c.CLI] = c
	}
	if byCLI["codex"].Version != "codex-cli 0.42.0" || byCLI["codex"].ResolvedPath != codexPath || byCLI["codex"].InstallStrategy != "auto_package" || !byCLI["codex"].Enabled {
		t.Fatalf("unexpected codex status: %+v", byCLI["codex"])
	}
	if byCLI["kimi-code"].InstallStrategy != "auto_package" || byCLI["kimi-code"].PackageManager != "uv" {
		t.Fatalf("expected kimi-code auto_package via uv, got %+v", byCLI["kimi-code"])
	}
	if byCLI["agy"].InstallStrategy != "guided_copy" {
		t.Fatalf("expected agy always guided_copy, got %+v", byCLI["agy"])
	}
	for _, c := range resp.CLIs {
		if strings.Contains(c.GuidedCommand, "supersecret99") || strings.Contains(c.GuidedCommandWithProxy, "supersecret99") {
			t.Fatalf("plaintext proxy password leaked in guided command for %s: %+v", c.CLI, c)
		}
		if c.GuidedCommandWithProxy == "" || !strings.Contains(c.GuidedCommandWithProxy, "HTTPS_PROXY=") {
			t.Fatalf("expected guided_command_with_proxy in proxy mode for %s, got %+v", c.CLI, c)
		}
	}

	// Within 15s cache hit: probeCount does NOT increment.
	now = now.Add(5 * time.Second)
	if _, rpcErr := cliMgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{}); rpcErr != nil {
		t.Fatalf("cached GetStatus failed: %+v", rpcErr)
	}
	if probeCount != 1 {
		t.Fatalf("expected 15s cache hit (probeCount=1), got %d", probeCount)
	}

	// Refresh=true bypasses cache and reflects missing uv -> kimi-code falls back to guided_copy.
	uvEnabled = false
	resp2, rpcErr := cliMgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("refresh GetStatus failed: %+v", rpcErr)
	}
	if probeCount != 2 {
		t.Fatalf("expected refresh=true to re-probe (probeCount=2), got %d", probeCount)
	}
	for _, c := range resp2.CLIs {
		if c.CLI == "kimi-code" {
			if c.InstallStrategy != "guided_copy" || c.InstallPrereqMissing != "uv" {
				t.Fatalf("expected kimi-code guided_copy when uv missing, got %+v", c)
			}
		}
	}

	// Verify resolveBestCLIPath marks needs_binary_path_pin=true when CLI is only in an extra candidate dir (not PATH and not configured).
	if p, pin := resolveBestCLIPath(protocol.CLIBinaryDiscoveryItem{
		CLI:        "kimi-code",
		Candidates: []protocol.CLIBinaryCandidate{{Path: "/Users/alice/.local/bin/kimi", Source: "local_bin"}},
	}); p != "/Users/alice/.local/bin/kimi" || !pin {
		t.Fatalf("expected needs_binary_path_pin=true for non-PATH candidate, got path=%q pin=%v", p, pin)
	}

	// Dedicated non-hanging timeout check: a hanging CLI --version exits cleanly at VersionTimeout.
	slowBin := writeFakeExecScript(t, testBinDir, "omp", `sleep 10`)
	cliMgr.versionTimeout = 300 * time.Millisecond
	t0 := time.Now()
	if ver := cliMgr.probeBinaryVersion(context.Background(), slowBin); ver != "" {
		t.Fatalf("expected hanging binary probe to return empty version, got %q", ver)
	}
	if elapsed := time.Since(t0); elapsed > 2*time.Second {
		t.Fatalf("hanging binary probe did not abort promptly: took %s", elapsed)
	}
}

func TestInstallMachineCLIProxyEnvTruncationRedactionAndReprobe(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)

	argsFile := filepath.Join(t.TempDir(), "npm-args.txt")
	envFile := filepath.Join(t.TempDir(), "npm-env.txt")

	// Fake npm verifies exact args, logs >70 KiB + ANSI + proxy password, and drops a fake codex binary.
	npmPath := writeFakeExecScript(t, testBinDir, "npm", fmt.Sprintf(`
printf '%%s\n' "$@" > %q
printf 'HTTPS_PROXY=%%s\nHTTP_PROXY=%%s\nNO_PROXY=%%s\n' "$HTTPS_PROXY" "$HTTP_PROXY" "$NO_PROXY" > %q
printf '\033[33mInstalling via http://alice:s3cr3tpass@127.0.0.1:7890\033[0m\n'
i=0
while [ $i -lt 1200 ]; do
  printf 'progress-line-%%04d-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n' "$i"
  i=$((i + 1))
done
printf 'leak-tail s3cr3tpass done\n'
cat > %q <<'EOS'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 1.2.3"; exit 0; fi
EOS
chmod 0755 %q
`, argsFile, envFile, filepath.Join(testBinDir, "codex"), filepath.Join(testBinDir, "codex")))

	uvArgsFile := filepath.Join(t.TempDir(), "uv-args.txt")
	uvPath := writeFakeExecScript(t, testBinDir, "uv", fmt.Sprintf(`
printf '%%s\n' "$@" > %q
echo "installed kimi-cli"
`, uvArgsFile))

	proxyCfg := updater.NetworkConfig{
		Mode:            updater.NetworkModeProxy,
		ProxyURL:        "http://alice:s3cr3tpass@127.0.0.1:7890",
		NoProxy:         "corp.internal",
		ApplyToRuntimes: false, // Deliberately false: CLI install MUST still apply proxy!
	}
	tc, ownerPriv, _, _, cliMgr, auditPath, events, eventsMu := setupPhase2TestHarness(t, proxyCfg, nil)
	cliMgr.discoverPrereqFn = func(tool string, opts config.DiscoverPrereqOptions) (string, bool) {
		switch tool {
		case "npm":
			return npmPath, true
		case "uv":
			return uvPath, true
		default:
			return "", false
		}
	}
	cliMgr.discoverCLIsFn = func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
		opts.SkipDefaultScanDirs = true
		return config.DiscoverCLIBinaries(opts)
	}

	// Reject agy, unknown CLI, bad action.
	for _, tcCase := range []struct {
		payload  protocol.InstallMachineCLIPayload
		wantCode protocol.ErrorCode
	}{
		{protocol.InstallMachineCLIPayload{CLI: "agy", Action: "install"}, protocol.ErrNotSupported},
		{protocol.InstallMachineCLIPayload{CLI: "bash", Action: "install"}, protocol.ErrBadRequest},
		{protocol.InstallMachineCLIPayload{CLI: "codex", Action: "uninstall"}, protocol.ErrBadRequest},
	} {
		env := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionInstallMachineCLI, "bad-"+tcCase.payload.CLI+tcCase.payload.Action, tcCase.payload)
		if _, rpcErr := tc.dispatch(context.Background(), protocol.ActionInstallMachineCLI, env); rpcErr == nil || rpcErr.Code != tcCase.wantCode {
			t.Fatalf("payload %+v: got %+v, want %s", tcCase.payload, rpcErr, tcCase.wantCode)
		}
	}

	// Start codex install (UseMachineProxy nil -> defaults to true since machine mode=="proxy").
	env := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionInstallMachineCLI, "inst-codex-1", protocol.InstallMachineCLIPayload{
		CLI:    "codex",
		Action: "install",
	})
	rawResp, rpcErr := tc.dispatch(context.Background(), protocol.ActionInstallMachineCLI, env)
	if rpcErr != nil {
		t.Fatalf("install_machine_cli codex failed: %+v", rpcErr)
	}
	startResp := rawResp.(*protocol.InstallMachineCLIResponse)
	if startResp.Job.Status != "running" || !startResp.Job.UsedProxy || strings.Contains(startResp.Job.ProxyURLRedacted, "s3cr3tpass") {
		t.Fatalf("unexpected initial job snapshot: %+v", startResp.Job)
	}

	finalJob := waitForCLIInstallStatus(t, cliMgr, startResp.Job.JobID, "succeeded", 10*time.Second)
	if finalJob.ExitCode == nil || *finalJob.ExitCode != 0 {
		t.Fatalf("expected exit_code=0, got %+v", finalJob)
	}
	if !finalJob.LogTruncated || len(finalJob.LogTail) > cliInstallLogMaxBytes {
		t.Fatalf("expected truncated log <= 64KiB, got truncated=%v len=%d", finalJob.LogTruncated, len(finalJob.LogTail))
	}
	if strings.Contains(finalJob.LogTail, "s3cr3tpass") {
		t.Fatalf("proxy password leaked into log_tail!")
	}
	if !strings.Contains(finalJob.LogTail, "leak-tail *** done") {
		t.Fatalf("expected redacted tail line in log_tail, got tail end: %q", finalJob.LogTail[max(0, len(finalJob.LogTail)-80):])
	}
	if finalJob.ResolvedPath != filepath.Join(testBinDir, "codex") || finalJob.Version != "codex-cli 1.2.3" {
		t.Fatalf("expected post-install reprobe to populate resolved_path & version, got %+v", finalJob)
	}

	gotArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(gotArgs)) != "install\n-g\n@openai/codex@latest" {
		t.Fatalf("unexpected npm args: %q", string(gotArgs))
	}
	gotEnv, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"HTTPS_PROXY=http://alice:s3cr3tpass@127.0.0.1:7890",
		"HTTP_PROXY=http://alice:s3cr3tpass@127.0.0.1:7890",
		"hub.example.test",
		"127.0.0.1",
		"corp.internal",
	} {
		if !strings.Contains(string(gotEnv), want) {
			t.Fatalf("expected child proxy env to contain %q, got:\n%s", want, string(gotEnv))
		}
	}

	// Audit log must NEVER contain plaintext proxy password.
	auditBytes, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(auditBytes), "s3cr3tpass") {
		t.Fatalf("proxy password leaked into audit.jsonl!")
	}

	eventsMu.Lock()
	evCount := len(*events)
	lastEv := (*events)[evCount-1]
	eventsMu.Unlock()
	if evCount < 2 || lastEv.Status != "succeeded" {
		t.Fatalf("expected streaming + terminal machine.cli_install_updated events, got count=%d last=%+v", evCount, lastEv)
	}

	// Verify kimi-code invokes uv with exact hardcoded args.
	useProxyFalse := false
	uvEnv := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionInstallMachineCLI, "inst-kimi-1", protocol.InstallMachineCLIPayload{
		CLI:             "kimi-code",
		Action:          "update",
		UseMachineProxy: &useProxyFalse,
	})
	uvRaw, rpcErr := tc.dispatch(context.Background(), protocol.ActionInstallMachineCLI, uvEnv)
	if rpcErr != nil {
		t.Fatalf("install_machine_cli kimi-code failed: %+v", rpcErr)
	}
	uvJob := uvRaw.(*protocol.InstallMachineCLIResponse).Job
	waitForCLIInstallStatus(t, cliMgr, uvJob.JobID, "succeeded", 10*time.Second)
	gotUVArgs, err := os.ReadFile(uvArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(gotUVArgs)) != "tool\ninstall\n--upgrade\nkimi-cli" {
		t.Fatalf("unexpected uv args: %q", string(gotUVArgs))
	}
}

func TestInstallMachineCLIConcurrencyConflictCancelAndReadOnlyCancel(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)

	npmPath := writeFakeExecScript(t, testBinDir, "npm", `echo "starting slow install"; sleep 30`)

	tc, ownerPriv, _, _, cliMgr, _, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{Mode: updater.NetworkModeDirect}, nil)
	cliMgr.discoverPrereqFn = func(tool string, opts config.DiscoverPrereqOptions) (string, bool) {
		if tool == "npm" {
			return npmPath, true
		}
		return "", false
	}

	// Start first slow install.
	env1 := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionInstallMachineCLI, "slow-1", protocol.InstallMachineCLIPayload{CLI: "codex", Action: "install"})
	raw1, rpcErr := tc.dispatch(context.Background(), protocol.ActionInstallMachineCLI, env1)
	if rpcErr != nil {
		t.Fatalf("start slow install 1 failed: %+v", rpcErr)
	}
	job1 := raw1.(*protocol.InstallMachineCLIResponse).Job

	// Second concurrent install must fail with ERR_CONFLICT.
	env2 := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionInstallMachineCLI, "slow-2", protocol.InstallMachineCLIPayload{CLI: "omp", Action: "install"})
	if _, rpcErr := tc.dispatch(context.Background(), protocol.ActionInstallMachineCLI, env2); rpcErr == nil || rpcErr.Code != protocol.ErrConflict {
		t.Fatalf("expected ERR_CONFLICT for concurrent install, got %+v", rpcErr)
	}

	// Explicit cancel_machine_cli_install cancels job1.
	cancelEnv := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionCancelMachineCLIInstall, "cancel-1", protocol.CancelMachineCLIInstallPayload{JobID: job1.JobID})
	cancelRaw, rpcErr := tc.dispatch(context.Background(), protocol.ActionCancelMachineCLIInstall, cancelEnv)
	if rpcErr != nil {
		t.Fatalf("cancel_machine_cli_install failed: %+v", rpcErr)
	}
	if !cancelRaw.(*protocol.CancelMachineCLIInstallResponse).Cancelled {
		t.Fatalf("expected cancelled=true")
	}
	waitForCLIInstallStatus(t, cliMgr, job1.JobID, "cancelled", 5*time.Second)

	// Start another slow install, then flip machine mode to readonly -> must immediately cancel job.
	env3 := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionInstallMachineCLI, "slow-3", protocol.InstallMachineCLIPayload{CLI: "omp", Action: "install"})
	raw3, rpcErr := tc.dispatch(context.Background(), protocol.ActionInstallMachineCLI, env3)
	if rpcErr != nil {
		t.Fatalf("start slow install 3 failed: %+v", rpcErr)
	}
	job3 := raw3.(*protocol.InstallMachineCLIResponse).Job
	roEnv := signUpdateEnvelope(t, ownerPriv, "m-p2-test", protocol.ActionSetMachineMode, "ro-kill", map[string]string{"mode": config.ModeReadOnly})
	if _, rpcErr := tc.dispatch(context.Background(), protocol.ActionSetMachineMode, roEnv); rpcErr != nil {
		t.Fatalf("set readonly mode failed: %+v", rpcErr)
	}
	cancelledJob := waitForCLIInstallStatus(t, cliMgr, job3.JobID, "cancelled", 5*time.Second)
	if !strings.Contains(cancelledJob.Error, "read-only") {
		t.Fatalf("expected read-only cancel reason, got %+v", cancelledJob)
	}
}

func TestInstallMachineCLICancelBeforeStartAlwaysFinishesCancelled(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)
	sentinel := filepath.Join(testBinDir, "must-not-run")
	npmPath := writeFakeExecScript(t, testBinDir, "npm", `touch "`+sentinel+`"`)

	_, _, _, _, cliMgr, _, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{Mode: updater.NetworkModeDirect}, nil)

	// Case 1: Context already cancelled before runInstallJob executes (e.g., mode flipped
	// to read-only before the worker goroutine reached cmd.Start).
	jobCtx1, cancel1 := context.WithCancel(context.Background())
	job1 := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:     "job-cancel-before-start-ro",
			MachineID: "m-p2-test",
			CLI:       "omp",
			Action:    "install",
			Status:    "running",
		},
		cancel: cancel1,
	}
	job1.setCancelReason("cancelled: machine switched to read-only mode")
	job1.cancelled.Store(true)
	cancel1()

	cliMgr.mu.Lock()
	cliMgr.activeJob = job1
	cliMgr.wg.Add(1)
	cliMgr.mu.Unlock()
	cliMgr.runInstallJob(jobCtx1, job1, npmPath, []string{"install"}, nil)

	snap1 := waitForCLIInstallStatus(t, cliMgr, job1.snapshot.JobID, "cancelled", 2*time.Second)
	if !strings.Contains(snap1.Error, "read-only") {
		t.Fatalf("expected read-only cancel reason for pre-cancelled job, got %+v", snap1)
	}
	if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatalf("pre-cancelled job must not spawn tool binary, sentinel stat err=%v", err)
	}

	// Case 2: Cancel arrives right in the window before StartProcessGroup returns context.Canceled.
	jobCtx2, cancel2 := context.WithCancel(context.Background())
	job2 := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:     "job-cancel-at-start",
			MachineID: "m-p2-test",
			CLI:       "codex",
			Action:    "install",
			Status:    "running",
		},
		cancel: cancel2,
	}
	job2.setCancelReason("cancelled by owner")
	job2.cancelled.Store(true)
	cancel2()

	cliMgr.mu.Lock()
	cliMgr.activeJob = job2
	cliMgr.mu.Unlock()
	cliMgr.finishInstallFailure(jobCtx2, job2, context.Canceled, nil, "start npm: context canceled")

	snap2 := waitForCLIInstallStatus(t, cliMgr, job2.snapshot.JobID, "cancelled", 2*time.Second)
	if snap2.Error != "cancelled by owner" {
		t.Fatalf("expected owner cancel reason for start-time cancel, got %+v", snap2)
	}

	// Case 3: Pure context.Canceled without explicit reason still maps to cancelled, never failed.
	jobCtx3, cancel3 := context.WithCancel(context.Background())
	cancel3()
	job3 := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:     "job-ctx-canceled-only",
			MachineID: "m-p2-test",
			CLI:       "codex",
			Action:    "install",
			Status:    "running",
		},
		cancel: cancel3,
	}
	cliMgr.mu.Lock()
	cliMgr.activeJob = job3
	cliMgr.mu.Unlock()
	cliMgr.finishInstallFailure(jobCtx3, job3, context.Canceled, nil, "start npm: context canceled")

	snap3 := waitForCLIInstallStatus(t, cliMgr, job3.snapshot.JobID, "cancelled", 2*time.Second)
	if snap3.Error != "cancelled" {
		t.Fatalf("expected fallback cancelled reason, got %+v", snap3)
	}
}

func TestRestartMachineAgentRPCAndConfigRestartCapability(t *testing.T) {
	ctx := context.Background()

	// 1. Sandbox blocked (HYDRA_NO_SERVICE_CTL=1) fails closed on capability and RPC.
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")
	sandboxUpd := updater.New(updater.Options{
		Role:       updater.RoleAgent,
		BinaryPath: filepath.Join(t.TempDir(), "agent-server"),
	})
	tcSandbox, privSandbox, _, _, _, _, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{Mode: updater.NetworkModeDirect}, sandboxUpd)
	tcSandbox.SetActiveSessionCounter(func() int { return 4 })

	cfgRaw, rpcErr := tcSandbox.dispatch(ctx, protocol.ActionGetMachineConfig, nil)
	if rpcErr != nil {
		t.Fatalf("get_machine_config failed: %+v", rpcErr)
	}
	cfgResp := cfgRaw.(protocol.GetMachineConfigResponse)
	if cfgResp.RestartCapability == nil || cfgResp.RestartCapability.Capable || cfgResp.RestartCapability.ActiveSessionCount != 4 {
		t.Fatalf("unexpected sandbox restart_capability: %+v", cfgResp.RestartCapability)
	}

	sbEnv := signUpdateEnvelope(t, privSandbox, "m-p2-test", protocol.ActionRestartMachineAgent, "sb-1", protocol.RestartMachineAgentPayload{})
	if _, rpcErr := tcSandbox.dispatch(ctx, protocol.ActionRestartMachineAgent, sbEnv); rpcErr == nil || rpcErr.Code != protocol.ErrNotSupported {
		t.Fatalf("expected ERR_NOT_SUPPORTED in sandbox, got %+v", rpcErr)
	}

	// 2. Capable updater: validates reason, passes ConfigPath/.bak, enforces 15s cooldown -> ERR_CONFLICT.
	var gotPlan updater.RestartPlan
	capableUpd := updater.New(updater.Options{
		Role:             updater.RoleAgent,
		BinaryPath:       filepath.Join(t.TempDir(), "agent-server"),
		SkipServiceCheck: true,
		RestartFn: func(_ context.Context, plan updater.RestartPlan) error {
			gotPlan = plan
			return nil
		},
	})
	tc, priv, cfgMgr, _, _, _, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{Mode: updater.NetworkModeDirect}, capableUpd)
	tc.SetActiveSessionCounter(func() int { return 2 })

	// Bad reason (control chars / >128 chars) rejected with ERR_BAD_REQUEST.
	badReasonEnv := signUpdateEnvelope(t, priv, "m-p2-test", protocol.ActionRestartMachineAgent, "bad-r1", protocol.RestartMachineAgentPayload{Reason: "line1\nline2"})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, badReasonEnv); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for control chars in reason, got %+v", rpcErr)
	}
	longReasonEnv := signUpdateEnvelope(t, priv, "m-p2-test", protocol.ActionRestartMachineAgent, "bad-r2", protocol.RestartMachineAgentPayload{Reason: strings.Repeat("a", 129)})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, longReasonEnv); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for >128 char reason, got %+v", rpcErr)
	}

	// Valid restart succeeds and attaches config.yaml + config.yaml.bak.
	okEnv := signUpdateEnvelope(t, priv, "m-p2-test", protocol.ActionRestartMachineAgent, "ok-r1", protocol.RestartMachineAgentPayload{Reason: "owner restart"})
	resRaw, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, okEnv)
	if rpcErr != nil {
		t.Fatalf("restart_machine_agent failed: %+v", rpcErr)
	}
	res := resRaw.(*protocol.RestartMachineAgentResponse)
	if res.Status != "restarting" || res.DelaySec != 3 {
		t.Fatalf("unexpected restart response: %+v", res)
	}
	if gotPlan.ConfigPath != cfgMgr.ConfigPath() || gotPlan.ConfigBackupPath != cfgMgr.ConfigPath()+".bak" || !gotPlan.PreserveDetachedChildren {
		t.Fatalf("unexpected RestartPlan: %+v", gotPlan)
	}

	// Immediate second restart hits 15s cooldown -> ERR_CONFLICT.
	coolEnv := signUpdateEnvelope(t, priv, "m-p2-test", protocol.ActionRestartMachineAgent, "cool-r2", protocol.RestartMachineAgentPayload{})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, coolEnv); rpcErr == nil || rpcErr.Code != protocol.ErrConflict {
		t.Fatalf("expected ERR_CONFLICT during 15s cooldown, got %+v", rpcErr)
	}

	// Self-update in progress maps updater.ErrInProgress -> ERR_UPDATE_IN_PROGRESS.
	tc.SetUpdater(&stubRestarterErr{err: updater.ErrInProgress})
	updBusyEnv := signUpdateEnvelope(t, priv, "m-p2-test", protocol.ActionRestartMachineAgent, "busy-r3", protocol.RestartMachineAgentPayload{})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRestartMachineAgent, updBusyEnv); rpcErr == nil || rpcErr.Code != protocol.ErrUpdateInProgress {
		t.Fatalf("expected ERR_UPDATE_IN_PROGRESS when self_update in flight, got %+v", rpcErr)
	}
}

type stubRestarterErr struct {
	err error
}

func (s *stubRestarterErr) Eligible() (bool, string) { return false, "" }
func (s *stubRestarterErr) Apply(context.Context, updater.ApplyParams) (*updater.Result, error) {
	return nil, s.err
}
func (s *stubRestarterErr) RestartCapability(active int) protocol.AgentRestartCapability {
	return protocol.AgentRestartCapability{Capable: true, Strategy: "launchd", ActiveSessionCount: active}
}
func (s *stubRestarterErr) ScheduleServiceRestart(context.Context, updater.ServiceRestartParams) (*updater.ServiceRestartResult, error) {
	return nil, s.err
}

func TestResolveWindowsNPMDirectTargetContainmentAndSymlinkRejection(t *testing.T) {
	// 1. Unsafe Windows path syntax rejected zero-syscall.
	for _, bad := range []string{
		`\\evil-server\share\npm.cmd`,
		`C:\Node\npm.cmd:ads`,
		`C:\Node\npm.sh`,
		`C:\Node\npm.cmd` + "\x00",
	} {
		if _, _, err := resolveWindowsNPMDirectTarget(bad); err == nil {
			t.Fatalf("expected resolveWindowsNPMDirectTarget(%q) to fail", bad)
		}
	}

	if goruntime.GOOS == "windows" {
		t.Skip("symlink fixture uses POSIX os.Symlink")
	}

	// 2. Clean layout inside a single directory succeeds.
	makeCleanNodeDir := func(t *testing.T) (dir, npmCmd, outsideDir string) {
		t.Helper()
		base := t.TempDir()
		dir = filepath.Join(base, "nodejs")
		outsideDir = filepath.Join(base, "outside")
		binDir := filepath.Join(dir, "node_modules", "npm", "bin")
		if err := os.MkdirAll(binDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(outsideDir, 0o755); err != nil {
			t.Fatal(err)
		}
		npmCmd = filepath.Join(dir, "npm.cmd")
		if err := os.WriteFile(npmCmd, []byte("@echo off\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "node.exe"), []byte("MZ"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(binDir, "npm-cli.js"), []byte("// npm"), 0o644); err != nil {
			t.Fatal(err)
		}
		return dir, npmCmd, outsideDir
	}

	dir, npmCmd, _ := makeCleanNodeDir(t)
	evalDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	gotNode, gotCLI, err := resolveWindowsNPMDirectTargetForOS(npmCmd, goruntime.GOOS)
	if err != nil {
		t.Fatalf("expected clean npm layout to resolve, got err=%v", err)
	}
	if gotNode != filepath.Join(evalDir, "node.exe") || gotCLI != filepath.Join(evalDir, "node_modules", "npm", "bin", "npm-cli.js") {
		t.Fatalf("unexpected resolved targets: node=%q cli=%q", gotNode, gotCLI)
	}

	// 3. Symlinked node.exe escaping directory is rejected.
	t.Run("node.exe symlink rejected", func(t *testing.T) {
		d, cmdPath, outside := makeCleanNodeDir(t)
		evilNode := filepath.Join(outside, "evil-node.exe")
		_ = os.WriteFile(evilNode, []byte("MZ"), 0o755)
		_ = os.Remove(filepath.Join(d, "node.exe"))
		if err := os.Symlink(evilNode, filepath.Join(d, "node.exe")); err != nil {
			t.Fatal(err)
		}
		if _, _, err := resolveWindowsNPMDirectTargetForOS(cmdPath, goruntime.GOOS); err == nil {
			t.Fatalf("expected symlinked node.exe to be rejected")
		}
	})

	// 4. Symlinked node_modules parent dir escaping directory is rejected.
	t.Run("node_modules symlink rejected", func(t *testing.T) {
		d, cmdPath, outside := makeCleanNodeDir(t)
		evilNM := filepath.Join(outside, "nm")
		_ = os.MkdirAll(filepath.Join(evilNM, "npm", "bin"), 0o755)
		_ = os.WriteFile(filepath.Join(evilNM, "npm", "bin", "npm-cli.js"), []byte("// evil"), 0o644)
		_ = os.RemoveAll(filepath.Join(d, "node_modules"))
		if err := os.Symlink(evilNM, filepath.Join(d, "node_modules")); err != nil {
			t.Fatal(err)
		}
		if _, _, err := resolveWindowsNPMDirectTargetForOS(cmdPath, goruntime.GOOS); err == nil {
			t.Fatalf("expected symlinked node_modules to be rejected")
		}
	})

	// 5. Symlinked node_modules/npm/bin dir escaping directory is rejected.
	t.Run("npm bin symlink rejected", func(t *testing.T) {
		d, cmdPath, outside := makeCleanNodeDir(t)
		evilBin := filepath.Join(outside, "bin")
		_ = os.MkdirAll(evilBin, 0o755)
		_ = os.WriteFile(filepath.Join(evilBin, "npm-cli.js"), []byte("// evil"), 0o644)
		_ = os.RemoveAll(filepath.Join(d, "node_modules", "npm", "bin"))
		if err := os.Symlink(evilBin, filepath.Join(d, "node_modules", "npm", "bin")); err != nil {
			t.Fatal(err)
		}
		if _, _, err := resolveWindowsNPMDirectTargetForOS(cmdPath, goruntime.GOOS); err == nil {
			t.Fatalf("expected symlinked node_modules/npm/bin to be rejected")
		}
	})

	// 6. Symlinked npm-cli.js file escaping directory is rejected.
	t.Run("npm-cli.js symlink rejected", func(t *testing.T) {
		d, cmdPath, outside := makeCleanNodeDir(t)
		evilJS := filepath.Join(outside, "evil.js")
		_ = os.WriteFile(evilJS, []byte("// evil"), 0o644)
		targetJS := filepath.Join(d, "node_modules", "npm", "bin", "npm-cli.js")
		_ = os.Remove(targetJS)
		if err := os.Symlink(evilJS, targetJS); err != nil {
			t.Fatal(err)
		}
		if _, _, err := resolveWindowsNPMDirectTargetForOS(cmdPath, goruntime.GOOS); err == nil {
			t.Fatalf("expected symlinked npm-cli.js to be rejected")
		}
	})
}

func TestCLIInstallRedactionChunkBoundaryAndPercentEncoding(t *testing.T) {
	// 1. Space & special char password (%20 PathEscape, + QueryEscape, u.User.String, and generic URL fallback).
	rawProxy := "http://alice:my%20secret%2Fpass@127.0.0.1:7890"
	sample := strings.Join([]string{
		"direct: my secret/pass",
		"pathEsc: my%20secret%2Fpass",
		"queryEsc: my+secret%2Fpass",
		"userInfo: alice:my%20secret%2Fpass",
		"otherProxy: socks5h://bob:OtherSecret42@10.0.0.5:1080/path",
	}, "\n")
	redacted := redactInstallText(sample, rawProxy)
	for _, secret := range []string{"my secret/pass", "my%20secret%2Fpass", "my+secret%2Fpass", "OtherSecret42"} {
		if strings.Contains(redacted, secret) {
			t.Fatalf("secret %q leaked after redactInstallText:\n%s", secret, redacted)
		}
	}
	if !strings.Contains(redacted, "socks5h://***:***@10.0.0.5:1080/path") {
		t.Fatalf("expected generic proxy fallback redaction, got:\n%s", redacted)
	}

	// 2. Credential split right across the 8192-byte readInstallLineChunk boundary.
	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:    "m-redact",
		EmitThrottle: time.Hour,
	})
	defer mgr.Shutdown()

	splitProxy := "http://alice:BoundarySecret99@127.0.0.1:7890"
	job := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:  "cli-inst-boundary",
			Status: "running",
		},
		rawProxyURL: splitProxy,
	}
	// Place "BoundarySecret99" so bytes 0..7 land at the end of chunk 1 (8192B)
	// and bytes 8..15 land at the start of chunk 2.
	prefix := strings.Repeat("A", 8192-len("http://alice:Boundary"))
	streamInput := prefix + splitProxy + " trailing-ok\n"
	mgr.streamInstallOutput(job, strings.NewReader(streamInput))

	if strings.Contains(job.snapshot.LogTail, "BoundarySecret99") || strings.Contains(job.snapshot.LogTail, "Boundary") && strings.Contains(job.snapshot.LogTail, "Secret99") {
		t.Fatalf("credential split across 8 KiB chunk boundary leaked into LogTail: %q", job.snapshot.LogTail[len(job.snapshot.LogTail)-120:])
	}
	if !strings.Contains(job.snapshot.LogTail, "trailing-ok") {
		t.Fatalf("expected trailing non-secret output preserved, got tail=%q", job.snapshot.LogTail[max(0, len(job.snapshot.LogTail)-80):])
	}
}

func TestCLIInstallOpenCodeAndQwenCodeNode20GateAndAutoInstall(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell fake script test is unix-only")
	}
	ctx := context.Background()
	binDir := t.TempDir()
	nodeVerFile := filepath.Join(binDir, "node-version.txt")
	if err := os.WriteFile(nodeVerFile, []byte("v18.20.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	nodeBin := writeFakeExecScript(t, binDir, "node", fmt.Sprintf(`cat %q`, nodeVerFile))
	argsLog := filepath.Join(binDir, "npm-args.log")
	npmBin := writeFakeExecScript(t, binDir, "npm", fmt.Sprintf(`
if [ "$1" = "--version" ]; then
  echo "10.8.2"
  exit 0
fi
printf '%%s\n' "$*" >> %q
if echo "$*" | grep -q "@opencode/cli@latest"; then
  cat > %q <<'EOS'
#!/bin/sh
echo "opencode 2.6.7"
EOS
  chmod 0755 %q
fi
if echo "$*" | grep -q "@qwen-code/qwen-code@latest"; then
  cat > %q <<'EOS'
#!/bin/sh
echo "qwen-code 0.32.0"
EOS
  chmod 0755 %q
fi
echo "installed ok"
`, argsLog, filepath.Join(binDir, "opencode"), filepath.Join(binDir, "opencode"), filepath.Join(binDir, "qwen"), filepath.Join(binDir, "qwen")))

	_, _, cfgMgr, netMgr, _, _, _, _ := setupPhase2TestHarness(t, updater.NetworkConfig{
		Mode:     updater.NetworkModeProxy,
		ProxyURL: "http://127.0.0.1:7890",
	}, nil)

	discoverPrereq := func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
		switch tool {
		case "npm":
			return npmBin, true
		case "node":
			return nodeBin, true
		default:
			return "", false
		}
	}
	discoverCLIs := func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
		opts.SkipDefaultScanDirs = true
		opts.TempDirs = []string{"/nonexistent-tmp-sentinel"}
		opts.ExtraScanDirs = []config.DiscoverScanDir{{Dir: binDir, Source: "path", FromPathEnv: true}}
		return config.DiscoverCLIBinaries(opts)
	}

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:        "m-stage1",
		HubURL:           "https://hub.example.test",
		ConfigManager:    cfgMgr,
		NetworkProvider:  netMgr.Current,
		DiscoverPrereqFn: discoverPrereq,
		DiscoverCLIsFn:   discoverCLIs,
		VersionTimeout:   5 * time.Second,
		InstallTimeout:   15 * time.Second,
		EmitThrottle:     10 * time.Millisecond,
	})
	defer mgr.Shutdown()

	// 1. With Node v18.20.0: qwen-code degrades to guided_copy with install_prereq_missing="node20",
	//    while opencode is auto_package with npm.
	st18, rpcErr := mgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus(node18) failed: %+v", rpcErr)
	}
	if !st18.Prereqs["node"].Available || st18.Prereqs["node"].Version != "v18.20.0" {
		t.Fatalf("expected prereqs[node] v18.20.0, got %+v", st18.Prereqs["node"])
	}
	findCLI := func(resp *protocol.GetMachineCLIStatusResponse, id string) protocol.MachineCLIItemStatus {
		for _, c := range resp.CLIs {
			if c.CLI == id {
				return c
			}
		}
		t.Fatalf("CLI %q not found in status response", id)
		return protocol.MachineCLIItemStatus{}
	}
	oc18 := findCLI(st18, "opencode")
	if oc18.InstallStrategy != "auto_package" || oc18.PackageManager != "npm" {
		t.Fatalf("expected opencode auto_package/npm, got %+v", oc18)
	}
	qw18 := findCLI(st18, "qwen-code")
	if qw18.InstallStrategy != "guided_copy" || qw18.InstallPrereqMissing != "node20" || qw18.InstallPrereqDocsURL != "https://nodejs.org/" {
		t.Fatalf("expected qwen-code guided_copy + node20 under Node 18, got %+v", qw18)
	}
	// Server-side StartInstall must also reject qwen-code under Node 18.
	if _, err := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "qwen-code", Action: "install"}); err == nil || err.Code != protocol.ErrNotSupported {
		t.Fatalf("expected StartInstall(qwen-code) rejected under Node 18, got %+v", err)
	}

	// 2. Upgrade fake node to v20.11.0 -> qwen-code becomes auto_package and installs cleanly.
	if err := os.WriteFile(nodeVerFile, []byte("v20.11.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	st20, rpcErr := mgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus(node20) failed: %+v", rpcErr)
	}
	qw20 := findCLI(st20, "qwen-code")
	if qw20.InstallStrategy != "auto_package" || qw20.PackageManager != "npm" {
		t.Fatalf("expected qwen-code auto_package/npm under Node 20, got %+v", qw20)
	}

	// Install opencode and verify auto-reprobe of path and version.
	ocStart, ocErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "opencode", Action: "install"})
	if ocErr != nil {
		t.Fatalf("StartInstall(opencode) failed: %+v", ocErr)
	}
	ocDone := waitForCLIInstallStatus(t, mgr, ocStart.Job.JobID, "succeeded", 10*time.Second)
	if ocDone.ResolvedPath != filepath.Join(binDir, "opencode") || ocDone.Version != "opencode 2.6.7" {
		t.Fatalf("unexpected opencode post-install probe: %+v", ocDone)
	}

	// Install qwen-code and verify auto-reprobe of path and version.
	qwStart, qwErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "qwen-code", Action: "install"})
	if qwErr != nil {
		t.Fatalf("StartInstall(qwen-code) failed: %+v", qwErr)
	}
	qwDone := waitForCLIInstallStatus(t, mgr, qwStart.Job.JobID, "succeeded", 10*time.Second)
	if qwDone.ResolvedPath != filepath.Join(binDir, "qwen") || qwDone.Version != "qwen-code 0.32.0" {
		t.Fatalf("unexpected qwen-code post-install probe: %+v", qwDone)
	}

	// Confirm exact hardcoded npm package names were passed.
	rawArgs, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatalf("read npm args log: %v", err)
	}
	argsStr := string(rawArgs)
	if !strings.Contains(argsStr, "install -g @opencode/cli@latest") || !strings.Contains(argsStr, "install -g @qwen-code/qwen-code@latest") {
		t.Fatalf("unexpected npm install invocations:\n%s", argsStr)
	}
}

func TestCLIInstallVersionProbeTimeoutRetryAndNoIncompleteCachePoison(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)
	stateDir := t.TempDir()

	// 1. Verify probeBinaryVersion retries once on transient timeout and succeeds on 2nd attempt,
	//    and does not retry on non-timeout errors.
	cliMgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID: "m_probe_retry",
		HomeDir:   t.TempDir(),
		CacheDir:  t.TempDir(),
	})
	defer cliMgr.Shutdown()

	var timeoutAttempts atomic.Int32
	cliMgr.probeBinaryVersionFn = func(_ context.Context, _ string) (string, error) {
		if timeoutAttempts.Add(1) == 1 {
			return "", fmt.Errorf("timeout: %w", context.DeadlineExceeded)
		}
		return "codex-cli 0.42.0", nil
	}
	if got := cliMgr.probeBinaryVersion(context.Background(), "/fake/codex"); got != "codex-cli 0.42.0" {
		t.Fatalf("expected timeout retry to recover version \"codex-cli 0.42.0\", got %q", got)
	}
	if got := timeoutAttempts.Load(); got != 2 {
		t.Fatalf("expected exactly 2 attempts on transient timeout, got %d", got)
	}

	var hardErrAttempts atomic.Int32
	cliMgr.probeBinaryVersionFn = func(_ context.Context, _ string) (string, error) {
		hardErrAttempts.Add(1)
		return "", fmt.Errorf("wait: exit status 1")
	}
	if got := cliMgr.probeBinaryVersion(context.Background(), "/fake/codex"); got != "" {
		t.Fatalf("expected empty version on hard error, got %q", got)
	}
	if got := hardErrAttempts.Load(); got != 1 {
		t.Fatalf("expected no retry on non-timeout error, got %d attempts", got)
	}

	// 2. Verify GetStatus does NOT poison the 15s cache when an installed binary returns an empty version.
	gateFile := filepath.Join(stateDir, "ready.flag")
	_ = writeFakeExecScript(t, testBinDir, "opencode", fmt.Sprintf(`
if [ ! -f %q ]; then
  exit 0
fi
echo "0.15.2"
`, gateFile))

	now := time.Now()
	statusMgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:      "m_no_poison",
		HomeDir:        t.TempDir(),
		CacheDir:       t.TempDir(),
		VersionTimeout: 5 * time.Second,
		NowFn:          func() time.Time { return now },
		BaseEnv: func() []string {
			return []string{"PATH=" + testBinDir + ":/usr/bin:/bin"}
		},
	})
	defer statusMgr.Shutdown()

	first, rpcErr := statusMgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{})
	if rpcErr != nil {
		t.Fatalf("first GetStatus failed: %+v", rpcErr)
	}
	var firstOC string
	for _, c := range first.CLIs {
		if c.CLI == "opencode" {
			firstOC = c.Version
		}
	}
	if firstOC != "" {
		t.Fatalf("expected empty opencode version before gate, got %q", firstOC)
	}

	// Enable version output without advancing clock or passing Refresh=true:
	// incomplete first probe must not have been cached for 15s.
	if err := os.WriteFile(gateFile, []byte("ok"), 0o600); err != nil {
		t.Fatalf("write gateFile: %v", err)
	}
	second, rpcErr := statusMgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{})
	if rpcErr != nil {
		t.Fatalf("second GetStatus failed: %+v", rpcErr)
	}
	var secondOC string
	for _, c := range second.CLIs {
		if c.CLI == "opencode" {
			secondOC = c.Version
		}
	}
	if secondOC != "0.15.2" {
		t.Fatalf("expected uncached re-probe to return opencode \"0.15.2\", got %q", secondOC)
	}
}
