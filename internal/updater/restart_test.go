package updater

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestIsServiceControlBlockedBySandboxWith(t *testing.T) {
	tempDirs := []string{"/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/private/var/folders/xx/T"}

	cases := []struct {
		name        string
		noCtl       string
		homeEnv     string
		osUserHome  string
		goos        string
		wantBlocked bool
		wantSubstr  string
	}{
		{
			name:        "explicit HYDRA_NO_SERVICE_CTL=1 blocks",
			noCtl:       "1",
			homeEnv:     "/Users/alice",
			osUserHome:  "/Users/alice",
			goos:        "darwin",
			wantBlocked: true,
			wantSubstr:  "HYDRA_NO_SERVICE_CTL=1",
		},
		{
			name:        "empty HOME fails closed",
			noCtl:       "",
			homeEnv:     "",
			osUserHome:  "/Users/alice",
			goos:        "darwin",
			wantBlocked: true,
			wantSubstr:  "HOME environment variable is empty",
		},
		{
			name:        "empty osUserHome fails closed",
			noCtl:       "",
			homeEnv:     "/Users/alice",
			osUserHome:  "",
			goos:        "darwin",
			wantBlocked: true,
			wantSubstr:  "could not resolve OS user home",
		},
		{
			name:        "HOME under /tmp blocks",
			noCtl:       "",
			homeEnv:     "/tmp/hqa-1234",
			osUserHome:  "/Users/alice",
			goos:        "darwin",
			wantBlocked: true,
			wantSubstr:  "temporary sandbox",
		},
		{
			name:        "HOME under /private/tmp blocks",
			noCtl:       "",
			homeEnv:     "/private/tmp/hqa-5678",
			osUserHome:  "/Users/alice",
			goos:        "darwin",
			wantBlocked: true,
			wantSubstr:  "temporary sandbox",
		},
		{
			name:        "HOME under /var/tmp blocks",
			noCtl:       "",
			homeEnv:     "/var/tmp/test-home",
			osUserHome:  "/home/alice",
			goos:        "linux",
			wantBlocked: true,
			wantSubstr:  "temporary sandbox",
		},
		{
			name:        "HOME mismatching OS user home blocks",
			noCtl:       "",
			homeEnv:     "/opt/isolated-home",
			osUserHome:  "/home/alice",
			goos:        "linux",
			wantBlocked: true,
			wantSubstr:  "does not match OS user home",
		},
		{
			name:        "clean matching HOME outside temp dirs allowed",
			noCtl:       "",
			homeEnv:     "/home/alice",
			osUserHome:  "/home/alice",
			goos:        "linux",
			wantBlocked: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			blocked, reason := isServiceControlBlockedBySandboxWith(tc.noCtl, tc.homeEnv, tc.osUserHome, tempDirs, tc.goos)
			if blocked != tc.wantBlocked {
				t.Fatalf("blocked=%v (reason=%q), want %v", blocked, reason, tc.wantBlocked)
			}
			if tc.wantSubstr != "" && !strings.Contains(reason, tc.wantSubstr) {
				t.Fatalf("reason=%q, want substring %q", reason, tc.wantSubstr)
			}
		})
	}
}

func TestIsServiceControlBlockedBySandboxHonorsEnv(t *testing.T) {
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")
	blocked, reason := IsServiceControlBlockedBySandbox()
	if !blocked || !strings.Contains(reason, "HYDRA_NO_SERVICE_CTL=1") {
		t.Fatalf("expected sandbox block when HYDRA_NO_SERVICE_CTL=1, got blocked=%v reason=%q", blocked, reason)
	}
}

func TestUpdaterRestartCapabilityAndScheduleGates(t *testing.T) {
	tmp := t.TempDir()
	binPath := filepath.Join(tmp, "agent-server")
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Gate 1: Sandbox block returns incapable + ErrNotSupported and never invokes RestartFn.
	called := false
	sandboxUpd := New(Options{
		Role:       RoleAgent,
		BinaryPath: binPath,
		SandboxCheckFn: func() (bool, string) {
			return true, "service control disabled by HYDRA_NO_SERVICE_CTL=1"
		},
		RestartFn: func(ctx context.Context, plan RestartPlan) error {
			called = true
			return nil
		},
	})
	capView := sandboxUpd.RestartCapability(3)
	if capView.Capable || capView.Strategy != "unsupported" || capView.ActiveSessionCount != 3 {
		t.Fatalf("unexpected sandbox RestartCapability: %+v", capView)
	}
	if _, err := sandboxUpd.ScheduleServiceRestart(context.Background(), ServiceRestartParams{}); !errors.Is(err, ErrNotSupported) {
		t.Fatalf("expected ErrNotSupported when sandbox blocked, got %v", err)
	}
	if called {
		t.Fatalf("RestartFn must not be called when sandbox blocked")
	}

	// Gate 2: Uninstalled service fails closed (SkipServiceCheck=false, nonexistent label).
	unmanagedUpd := New(Options{
		Role:         RoleAgent,
		BinaryPath:   binPath,
		ServiceLabel: "com.hydra.nonexistent.test.agent.99999",
		ServiceName:  "hydra-nonexistent-test-agent-99999",
		SandboxCheckFn: func() (bool, string) {
			return false, ""
		},
		RestartFn: func(ctx context.Context, plan RestartPlan) error {
			called = true
			return nil
		},
	})
	unmanagedCap := unmanagedUpd.RestartCapability(1)
	if unmanagedCap.Capable || unmanagedCap.Strategy != "unsupported" {
		t.Fatalf("expected unmanaged service incapable, got %+v", unmanagedCap)
	}
	if _, err := unmanagedUpd.ScheduleServiceRestart(context.Background(), ServiceRestartParams{}); !errors.Is(err, ErrNotSupported) {
		t.Fatalf("expected ErrNotSupported for unmanaged service, got %v", err)
	}
	if called {
		t.Fatalf("RestartFn must not be called for unmanaged service")
	}

	// Gates 3, 4, 5: Capable restart, PreserveDetachedChildren, ConfigBackupPath,
	// self-update mutual exclusion (ErrInProgress), 15s cooldown (ErrRestartCooldown),
	// and cooldown rollback on RestartFn failure.
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	var capturedPlan RestartPlan
	var failRestart error
	u := New(Options{
		Role:             RoleAgent,
		BinaryPath:       binPath,
		SkipServiceCheck: true,
		RestartFn: func(ctx context.Context, plan RestartPlan) error {
			if failRestart != nil {
				return failRestart
			}
			capturedPlan = plan
			return nil
		},
	})
	u.nowFn = func() time.Time { return now }

	// Self-update in flight blocks service restart with ErrInProgress.
	u.inFlight.Store(true)
	if _, err := u.ScheduleServiceRestart(context.Background(), ServiceRestartParams{}); !errors.Is(err, ErrInProgress) {
		t.Fatalf("expected ErrInProgress during self_update, got %v", err)
	}
	u.inFlight.Store(false)

	// Failed restart rolls back cooldown so user can retry immediately.
	failRestart = errors.New("boom")
	if _, err := u.ScheduleServiceRestart(context.Background(), ServiceRestartParams{}); err == nil {
		t.Fatalf("expected error from failing RestartFn")
	}
	if c := u.RestartCapability(0); c.CooldownRemainingSec != 0 {
		t.Fatalf("expected cooldown reset after RestartFn failure, got %+v", c)
	}
	failRestart = nil

	// Successful restart populates plan and engages 15s cooldown.
	cfgPath := filepath.Join(tmp, "config.yaml")
	cfgBak := cfgPath + ".bak"
	res, err := u.ScheduleServiceRestart(context.Background(), ServiceRestartParams{
		Delay:            3 * time.Second,
		ConfigPath:       cfgPath,
		ConfigBackupPath: cfgBak,
		Reason:           "owner requested",
	})
	if err != nil {
		t.Fatalf("ScheduleServiceRestart failed: %v", err)
	}
	if res.Status != "restarting" || res.DelaySec != 3 {
		t.Fatalf("unexpected restart result: %+v", res)
	}
	if !capturedPlan.PreserveDetachedChildren {
		t.Fatalf("expected PreserveDetachedChildren=true for RoleAgent")
	}
	if capturedPlan.ConfigPath != cfgPath || capturedPlan.ConfigBackupPath != cfgBak {
		t.Fatalf("expected config rollback paths in RestartPlan, got %+v", capturedPlan)
	}
	if capturedPlan.BackupPath != "" {
		t.Fatalf("standalone service restart must leave binary BackupPath empty, got %q", capturedPlan.BackupPath)
	}

	// Inside 15s cooldown: capability shows remaining seconds and repeat fails with ErrRestartCooldown.
	now = now.Add(5 * time.Second)
	capCool := u.RestartCapability(2)
	if !capCool.Capable || capCool.ActiveSessionCount != 2 || capCool.CooldownRemainingSec != 10 {
		t.Fatalf("unexpected cooldown capability: %+v", capCool)
	}
	if _, err := u.ScheduleServiceRestart(context.Background(), ServiceRestartParams{}); !errors.Is(err, ErrRestartCooldown) {
		t.Fatalf("expected ErrRestartCooldown within 15s window, got %v", err)
	}

	// After 15s cooldown expires, restart is allowed again.
	now = now.Add(11 * time.Second)
	if capAfter := u.RestartCapability(0); capAfter.CooldownRemainingSec != 0 {
		t.Fatalf("expected cooldown expired, got %+v", capAfter)
	}
	if _, err := u.ScheduleServiceRestart(context.Background(), ServiceRestartParams{}); err != nil {
		t.Fatalf("expected restart allowed after cooldown, got %v", err)
	}
}

func TestRestartScriptsIncludePreserveDetachedAnd0600ConfigRollback(t *testing.T) {
	plan := RestartPlan{
		Role:                     RoleAgent,
		BinaryPath:               "/usr/local/bin/agent-server",
		ConfigPath:               "/home/alice/.hydra/config.yaml",
		ConfigBackupPath:         "/home/alice/.hydra/config.yaml.bak",
		ServiceLabel:             "com.hydra.agent",
		ServiceName:              "hydra-agent",
		PreserveDetachedChildren: true,
		Delay:                    3 * time.Second,
		LogPath:                  "/home/alice/.hydra/logs/self-update.log",
	}
	hooks := defaultScriptHooks()

	darwinScript := renderDarwinRestartScript(plan, "com.hydra.agent.restart", "/Users/alice/Library/LaunchAgents/com.hydra.agent.plist", "/tmp/r.plist", "/tmp/r.sh", hooks)
	linuxScript := renderLinuxRestartScript(plan, "/tmp/r.sh", hooks)

	for _, tc := range []struct {
		name           string
		script         string
		preserveMarker string
	}{
		{"darwin", darwinScript, "AbandonProcessGroup"},
		{"linux", linuxScript, "KillMode=process"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, want := range []string{
				tc.preserveMarker,
				"CONFIG_PATH='/home/alice/.hydra/config.yaml'",
				"CONFIG_BACKUP_PATH='/home/alice/.hydra/config.yaml.bak'",
				"restore_config_backup()",
				`! -L "${src}" && ! -L "${dst}"`,
				"umask 077",
				"chmod 0600",
				`restore_config_backup "${CONFIG_BACKUP_PATH}" "${CONFIG_PATH}"`,
			} {
				if !strings.Contains(tc.script, want) {
					t.Fatalf("%s script missing %q", tc.name, want)
				}
			}
			// Ensure restore_config_backup itself uses 0600, never 0755.
			idx := strings.Index(tc.script, "restore_config_backup()")
			fnBody := tc.script[idx : idx+300]
			if strings.Contains(fnBody, "0755") {
				t.Fatalf("%s restore_config_backup must never chmod 0755: %s", tc.name, fnBody)
			}
			if runtime.GOOS != "windows" {
				if bashPath, err := exec.LookPath("bash"); err == nil {
					cmd := exec.Command(bashPath, "-n")
					cmd.Stdin = strings.NewReader(tc.script)
					if out, err := cmd.CombinedOutput(); err != nil {
						t.Fatalf("%s script failed bash -n syntax check: %v\n%s", tc.name, err, string(out))
					}
				}
			}
		})
	}
}
