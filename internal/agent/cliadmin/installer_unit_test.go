package cliadmin

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func writeFakeScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write fake script %s: %v", name, err)
	}
	return p
}

func waitForJobStatus(t *testing.T, mgr *CLIInstallManager, jobID, wantStatus string, timeout time.Duration) protocol.CLIInstallJobSnapshot {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if snap, ok := mgr.JobSnapshot(jobID); ok && snap.Status == wantStatus {
			return snap
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for job %s to reach status %q", jobID, wantStatus)
	return protocol.CLIInstallJobSnapshot{}
}

func TestInstallMachineCLICancelBeforeStartAlwaysFinishesCancelled(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)
	sentinel := filepath.Join(testBinDir, "must-not-run")
	npmPath := writeFakeScript(t, testBinDir, "npm", `if [ "$1" = "--version" ]; then echo "10.0.0"; exit 0; fi; touch "`+sentinel+`"`)

	cliMgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-cancel-test",
		HomeDir:                      t.TempDir(),
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
	})
	defer cliMgr.Shutdown()

	// Case 1: Already cancelled before runInstallJob executes.
	jobCtx1, cancel1 := context.WithCancel(context.Background())
	job1 := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:     "job-cancel-before-start-ro",
			MachineID: "m-cancel-test",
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

	snap1 := waitForJobStatus(t, cliMgr, job1.snapshot.JobID, "cancelled", 2*time.Second)
	if !strings.Contains(snap1.Error, "read-only") {
		t.Fatalf("expected read-only cancel reason for pre-cancelled job, got %+v", snap1)
	}
	if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatalf("pre-cancelled job must not spawn tool binary, sentinel stat err=%v", err)
	}

	// Case 2: Cancel right before StartProcessGroup returns context.Canceled.
	jobCtx2, cancel2 := context.WithCancel(context.Background())
	job2 := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:     "job-cancel-at-start",
			MachineID: "m-cancel-test",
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

	snap2 := waitForJobStatus(t, cliMgr, job2.snapshot.JobID, "cancelled", 2*time.Second)
	if snap2.Error != "cancelled by owner" {
		t.Fatalf("expected owner cancel reason for start-time cancel, got %+v", snap2)
	}

	// Case 3: Pure context.Canceled without explicit reason still maps to cancelled.
	jobCtx3, cancel3 := context.WithCancel(context.Background())
	cancel3()
	job3 := &activeCLIInstallJob{
		snapshot: protocol.CLIInstallJobSnapshot{
			JobID:     "job-ctx-canceled-only",
			MachineID: "m-cancel-test",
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

	snap3 := waitForJobStatus(t, cliMgr, job3.snapshot.JobID, "cancelled", 2*time.Second)
	if snap3.Error != "cancelled" {
		t.Fatalf("expected fallback cancelled reason, got %+v", snap3)
	}
}

func TestResolveWindowsNPMDirectTargetContainmentAndSymlinkRejection(t *testing.T) {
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

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-redact",
		EmitThrottle:                 time.Hour,
		DisableBackgroundUpdateCheck: true,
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
	prefix := strings.Repeat("A", 8192-len("http://alice:Boundary"))
	mgr.streamInstallOutput(job, strings.NewReader(prefix+splitProxy+" trailing-ok\n"))

	if strings.Contains(job.snapshot.LogTail, "BoundarySecret99") {
		t.Fatalf("credential split across 8 KiB chunk boundary leaked into LogTail")
	}
	if !strings.Contains(job.snapshot.LogTail, "trailing-ok") {
		t.Fatalf("expected trailing non-secret output preserved")
	}
}

func TestCLIInstallVersionProbeTimeoutRetryAndNoIncompleteCachePoison(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell fake binary test")
	}
	testBinDir := t.TempDir()
	t.Setenv(config.EnvCLIInstallTestBinDir, testBinDir)
	stateDir := t.TempDir()

	cliMgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m_probe_retry",
		HomeDir:                      t.TempDir(),
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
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
		t.Fatalf("expected timeout retry to recover version, got %q", got)
	}
	if got := timeoutAttempts.Load(); got != 2 {
		t.Fatalf("expected 2 attempts on transient timeout, got %d", got)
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
		t.Fatalf("expected no retry on non-timeout error, got %d", got)
	}

	gateFile := filepath.Join(stateDir, "ready.flag")
	_ = writeFakeScript(t, testBinDir, "opencode", fmt.Sprintf(`
if [ ! -f %q ]; then
  exit 0
fi
echo "0.15.2"
`, gateFile))

	now := time.Now()
	statusMgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m_no_poison",
		HomeDir:                      t.TempDir(),
		CacheDir:                     t.TempDir(),
		VersionTimeout:               5 * time.Second,
		DisableBackgroundUpdateCheck: true,
		NowFn:                        func() time.Time { return now },
		BaseEnv: func() []string {
			return []string{"PATH=" + testBinDir + ":/usr/bin:/bin"}
		},
	})
	defer statusMgr.Shutdown()

	first, rpcErr := statusMgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{})
	if rpcErr != nil {
		t.Fatalf("first GetStatus failed: %+v", rpcErr)
	}
	for _, c := range first.CLIs {
		if c.CLI == "opencode" && c.Version != "" {
			t.Fatalf("expected empty opencode version before gate, got %q", c.Version)
		}
	}

	if err := os.WriteFile(gateFile, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	second, rpcErr := statusMgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{})
	if rpcErr != nil {
		t.Fatalf("second GetStatus failed: %+v", rpcErr)
	}
	for _, c := range second.CLIs {
		if c.CLI == "opencode" && c.Version != "0.15.2" {
			t.Fatalf("expected uncached re-probe to return 0.15.2, got %q", c.Version)
		}
	}

	// Verify resolveBestCLIPath marks needs_binary_path_pin=true for non-PATH candidates.
	if p, pin := resolveBestCLIPath(protocol.CLIBinaryDiscoveryItem{
		CLI:        "kimi-code",
		Candidates: []protocol.CLIBinaryCandidate{{Path: "/Users/alice/.local/bin/kimi", Source: "local_bin"}},
	}); p != "/Users/alice/.local/bin/kimi" || !pin {
		t.Fatalf("expected needs_binary_path_pin=true for non-PATH candidate, got path=%q pin=%v", p, pin)
	}

	// Hanging CLI --version exits promptly at VersionTimeout.
	slowBin := writeFakeScript(t, testBinDir, "omp", `sleep 10`)
	statusMgr.versionTimeout = 300 * time.Millisecond
	t0 := time.Now()
	if ver := statusMgr.probeBinaryVersion(context.Background(), slowBin); ver != "" {
		t.Fatalf("expected hanging binary probe to return empty version, got %q", ver)
	}
	if elapsed := time.Since(t0); elapsed > 2*time.Second {
		t.Fatalf("hanging binary probe did not abort promptly: took %s", elapsed)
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
	nodeBin := writeFakeScript(t, binDir, "node", fmt.Sprintf(`cat %q`, nodeVerFile))
	argsLog := filepath.Join(binDir, "npm-args.log")
	npmBin := writeFakeScript(t, binDir, "npm", fmt.Sprintf(`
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

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-stage1",
		HubURL:                       "https://hub.example.test",
		HomeDir:                      t.TempDir(),
		CacheDir:                     t.TempDir(),
		DisableBackgroundUpdateCheck: true,
		NetworkProvider: func() updater.NetworkConfig {
			return updater.NetworkConfig{Mode: updater.NetworkModeProxy, ProxyURL: "http://127.0.0.1:7890"}
		},
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			switch tool {
			case "npm":
				return npmBin, true
			case "node":
				return nodeBin, true
			default:
				return "", false
			}
		},
		DiscoverCLIsFn: func(opts config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			opts.SkipDefaultScanDirs = true
			opts.TempDirs = []string{"/nonexistent-tmp-sentinel"}
			opts.ExtraScanDirs = []config.DiscoverScanDir{{Dir: binDir, Source: "path", FromPathEnv: true}}
			return config.DiscoverCLIBinaries(opts)
		},
		VersionTimeout: 5 * time.Second,
		InstallTimeout: 15 * time.Second,
		EmitThrottle:   10 * time.Millisecond,
	})
	defer mgr.Shutdown()

	findCLI := func(resp *protocol.GetMachineCLIStatusResponse, id string) protocol.MachineCLIItemStatus {
		for _, c := range resp.CLIs {
			if c.CLI == id {
				return c
			}
		}
		t.Fatalf("CLI %q not found", id)
		return protocol.MachineCLIItemStatus{}
	}

	st18, rpcErr := mgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus(node18) failed: %+v", rpcErr)
	}
	if qw18 := findCLI(st18, "qwen-code"); qw18.InstallStrategy != "guided_copy" || qw18.InstallPrereqMissing != "node20" {
		t.Fatalf("expected qwen-code guided_copy + node20 under Node 18, got %+v", qw18)
	}
	if _, err := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "qwen-code", Action: "install"}); err == nil || err.Code != protocol.ErrNotSupported {
		t.Fatalf("expected StartInstall(qwen-code) rejected under Node 18, got %+v", err)
	}

	if err := os.WriteFile(nodeVerFile, []byte("v20.11.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	st20, rpcErr := mgr.GetStatus(ctx, protocol.GetMachineCLIStatusRequest{Refresh: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus(node20) failed: %+v", rpcErr)
	}
	if qw20 := findCLI(st20, "qwen-code"); qw20.InstallStrategy != "auto_package" || qw20.PackageManager != "npm" {
		t.Fatalf("expected qwen-code auto_package/npm under Node 20, got %+v", qw20)
	}

	ocStart, ocErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "opencode", Action: "install"})
	if ocErr != nil {
		t.Fatalf("StartInstall(opencode) failed: %+v", ocErr)
	}
	if ocDone := waitForJobStatus(t, mgr, ocStart.Job.JobID, "succeeded", 10*time.Second); ocDone.Version != "opencode 2.6.7" {
		t.Fatalf("unexpected opencode post-install probe: %+v", ocDone)
	}

	qwStart, qwErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{CLI: "qwen-code", Action: "install"})
	if qwErr != nil {
		t.Fatalf("StartInstall(qwen-code) failed: %+v", qwErr)
	}
	if qwDone := waitForJobStatus(t, mgr, qwStart.Job.JobID, "succeeded", 10*time.Second); qwDone.Version != "qwen-code 0.32.0" {
		t.Fatalf("unexpected qwen-code post-install probe: %+v", qwDone)
	}
}
