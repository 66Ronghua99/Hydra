package runtime

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/testkit/fakeacp"
	"github.com/66Ronghua99/Hydra/internal/testkit/fakecodex"
)

// TestHelperBrokerACP acts as a deterministic fake ACP v1 stdio CLI controlled via prompt commands
// and signal files when GO_WANT_BROKER_ACP_HELPER=1.
func TestHelperBrokerACP(t *testing.T) {
	if os.Getenv("GO_WANT_BROKER_ACP_HELPER") != "1" {
		return
	}
	fakeacp.RunBrokerServer(os.Stdin, os.Stdout, fakeacp.BrokerServerOptions{
		ExtraEnvKeys: []string{"ACTRL_SOCK"},
	})
	os.Exit(0)
}

// TestHelperBrokerCodex acts as a deterministic fake Codex app-server stdio CLI
// controlled via prompt commands and signal files when GO_WANT_BROKER_CODEX_HELPER=1.
func TestHelperBrokerCodex(t *testing.T) {
	if os.Getenv("GO_WANT_BROKER_CODEX_HELPER") != "1" {
		return
	}
	fakecodex.RunBrokerServer(os.Stdin, os.Stdout)
	os.Exit(0)
}

type brokerTestEnv struct {
	cfgDir    string
	sockPath  string
	lockPath  string
	projDir   string
	acpBin    string
	codexBin  string
	acpPID    string
	codexPID  string
	cfg       *config.Config
	server    *broker.Server
	cancelSrv context.CancelFunc
	srvDone   chan struct{}
}

func startBrokerTestEnv(t *testing.T) *brokerTestEnv {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("runtime-broker UDS tests are Unix-only")
	}
	// Isolate broker tests from inherited Hydra Bot runtime environment variables
	// (e.g. when `go test` runs inside an autonomous Bot session).
	for _, k := range []string{
		"HYDRA_RUNTIME_BROKER_ROLE",
		"HYDRA_RUNTIME_BROKER_SOCK",
		"HYDRA_RUNTIME_BROKER_LOCK",
		"HYDRA_SOCK",
		"ACTRL_SOCK",
	} {
		t.Setenv(k, "")
	}
	// Use a short /tmp path so Unix domain sockets stay well below the macOS 104-byte sun_path limit.
	baseDir, err := os.MkdirTemp("/tmp", "actrl-rt-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() {
		_ = os.RemoveAll(baseDir)
	})

	cfgDir := filepath.Join(baseDir, "cfg")
	projDir := filepath.Join(baseDir, "proj")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("MkdirAll cfgDir: %v", err)
	}
	if err := os.MkdirAll(projDir, 0o700); err != nil {
		t.Fatalf("MkdirAll projDir: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	acpPID := filepath.Join(baseDir, "acp.pid")
	codexPID := filepath.Join(baseDir, "codex.pid")

	acpBin := filepath.Join(baseDir, "fake-acp")
	acpScript := fmt.Sprintf("#!/bin/sh\nGO_WANT_BROKER_ACP_HELPER=1 BROKER_ACP_PID_FILE=%q exec %q -test.run=^TestHelperBrokerACP$ -- \"$@\"\n", acpPID, exe)
	if err := os.WriteFile(acpBin, []byte(acpScript), 0o700); err != nil {
		t.Fatalf("write acp wrapper: %v", err)
	}

	codexBin := filepath.Join(baseDir, "fake-codex")
	codexScript := fmt.Sprintf("#!/bin/sh\nGO_WANT_BROKER_CODEX_HELPER=1 BROKER_CODEX_PID_FILE=%q exec %q -test.run=^TestHelperBrokerCodex$ -- \"$@\"\n", codexPID, exe)
	if err := os.WriteFile(codexBin, []byte(codexScript), 0o700); err != nil {
		t.Fatalf("write codex wrapper: %v", err)
	}

	cfg := &config.Config{
		MachineID:   "m-broker-test",
		MachineName: "broker-test-host",
		Mode:        config.ModeControl,
		EnabledCLIs: []string{"agy", "codex"},
		CLIPolicies: map[string]config.CLIPolicy{
			"agy":   {DefaultPermission: "default", AllowFullAccess: true, BinaryPath: acpBin},
			"codex": {DefaultPermission: "default", AllowFullAccess: true, BinaryPath: codexBin},
		},
	}
	if err := config.Save(filepath.Join(cfgDir, "config.yaml"), cfg); err != nil {
		t.Fatalf("config.Save: %v", err)
	}

	sockPath := broker.DefaultSocketPath(cfgDir)
	lockPath := broker.DefaultLockPath(cfgDir)

	env := &brokerTestEnv{
		cfgDir:   cfgDir,
		sockPath: sockPath,
		lockPath: lockPath,
		projDir:  projDir,
		acpBin:   acpBin,
		codexBin: codexBin,
		acpPID:   acpPID,
		codexPID: codexPID,
		cfg:      cfg,
	}
	env.startServer(t)
	return env
}

func (e *brokerTestEnv) startServer(t *testing.T) {
	t.Helper()
	srv, err := broker.NewServer(broker.Options{
		ConfigDir:      e.cfgDir,
		SocketPath:     e.sockPath,
		LockPath:       e.lockPath,
		IdleExitTTL:    30 * time.Second,
		OrphanEvictTTL: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("broker.NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	doneCh := make(chan struct{})
	go func() {
		_ = srv.Serve(ctx)
		close(doneCh)
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(e.sockPath); err == nil {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, err := os.Stat(e.sockPath); err != nil {
		cancel()
		<-doneCh
		t.Fatalf("broker socket did not appear at %s: %v", e.sockPath, err)
	}

	e.server = srv
	e.cancelSrv = cancel
	e.srvDone = doneCh
	t.Cleanup(func() {
		cancel()
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
		}
	})
}

func (e *brokerTestEnv) newManager(cb ManagerCallbacks) *Manager {
	acpDrv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  e.acpBin,
		InitTimeout:    15 * time.Second,
		RequestTimeout: 15 * time.Second,
	})
	codexDrv := NewCodexDriver(CodexDriverOptions{
		DefaultBinary:  e.codexBin,
		InitTimeout:    15 * time.Second,
		RequestTimeout: 15 * time.Second,
	})
	mgr := NewManager(e.cfg, nil, []Driver{acpDrv, codexDrv}, cb)
	mgr.streamThrottle = 5 * time.Millisecond
	mgr.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  e.cfgDir,
		SocketPath: e.sockPath,
		LockPath:   e.lockPath,
	})
	return mgr
}

func readPIDFile(t *testing.T, path string) int {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read pid file %s: %v", path, err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || pid <= 0 {
		t.Fatalf("invalid pid in %s: %q (%v)", path, string(b), err)
	}
	return pid
}

func processAlive(pid int) bool {
	return procutil.IsPIDAlive(pid)
}

func waitFileExists(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for file %s", path)
}

func TestACPMidTurnRestartCompletesAfterReattach(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	part1Seen := make(chan uint64, 1)
	mgr1 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if strings.Contains(liveEventMarkdown(ev), "part1-") {
				select {
				case part1Seen <- ev.LiveRevision:
				default:
				}
			}
		},
	})

	releaseFile := filepath.Join(env.cfgDir, "release-after-reattach")
	sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "wait:" + releaseFile}, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession: %v", rpcErr)
	}

	var revBefore uint64
	select {
	case revBefore = <-part1Seen:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for part1- delta on mgr1")
	}

	pidBefore := readPIDFile(t, env.acpPID)
	if !processAlive(pidBefore) {
		t.Fatalf("expected ACP CLI pid %d to be alive before detach", pidBefore)
	}

	// Simulate agent-server graceful hot-reload detach.
	mgr1.Detach()

	if !processAlive(pidBefore) {
		t.Fatalf("expected ACP CLI pid %d to survive mgr1.Detach()", pidBefore)
	}

	// Start fresh Manager (simulating restarted agent-server).
	var liveMu sync.Mutex
	var liveSnapshots []string
	var liveRevisions []uint64
	var sessionUpdatedCount int
	mgr2 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			liveMu.Lock()
			liveRevisions = append(liveRevisions, ev.LiveRevision)
			if md := liveEventMarkdown(ev); md != "" {
				liveSnapshots = append(liveSnapshots, md)
			}
			liveMu.Unlock()
		},
		OnSessionUpdated: func(_ context.Context, _, _ string) {
			liveMu.Lock()
			sessionUpdatedCount++
			liveMu.Unlock()
		},
	})
	defer mgr2.Shutdown(context.Background())

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}
	if !mgr2.HasLiveSession("agy", sid) {
		t.Fatalf("expected mgr2.HasLiveSession(agy, %s) == true after AttachExisting", sid)
	}
	if !mgr2.IsSessionBusy("agy", sid) {
		t.Fatalf("expected reattached ACP session %s to be busy mid-turn", sid)
	}
	restoredLive, rpcErr := mgr2.GetSessionLiveState(ctx, "agy", sid, env.projDir, false)
	if rpcErr != nil {
		t.Fatalf("mgr2.GetSessionLiveState after AttachExisting: %v", rpcErr)
	}
	if !strings.Contains(liveStateMarkdown(restoredLive), "part1-") {
		t.Fatalf("expected restored active-turn snapshot to preserve part1- before ReplayBuffered, got %q", liveStateMarkdown(restoredLive))
	}
	if restoredLive.LiveRevision < revBefore {
		t.Fatalf("expected restored LiveRevision (%d) >= pre-detach rev (%d)", restoredLive.LiveRevision, revBefore)
	}

	turnDoneCh := make(chan error, 2)
	mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
		if key.AgentType == "agy" && key.SessionID == sid {
			turnDoneCh <- err
		}
	})

	mgr2.ReplayBuffered(ctx)

	// Release fake-ACP to finish the in-flight turn after reattach.
	if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFile: %v", err)
	}

	select {
	case err := <-turnDoneCh:
		if err != nil {
			t.Fatalf("reattached ACP turn finished with error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for reattached ACP turn to finish")
	}

	if mgr2.IsSessionBusy("agy", sid) {
		t.Fatalf("expected session %s to become idle after turn completion", sid)
	}

	pidAfter := readPIDFile(t, env.acpPID)
	if pidAfter != pidBefore {
		t.Fatalf("ACP CLI PID changed across restart: before=%d after=%d", pidBefore, pidAfter)
	}

	liveMu.Lock()
	joined := strings.Join(liveSnapshots, "|")
	revs := append([]uint64(nil), liveRevisions...)
	updCount := sessionUpdatedCount
	liveMu.Unlock()
	if !strings.Contains(joined, "part1-part2") {
		t.Fatalf("expected mgr2 to recover complete part1-part2 streaming content, got %q", joined)
	}
	if len(revs) == 0 || revs[0] <= revBefore {
		t.Fatalf("expected monotonic LiveRevision > %d after reattach, got %v", revBefore, revs)
	}
	for i := 1; i < len(revs); i++ {
		if revs[i] < revs[i-1] {
			t.Fatalf("expected non-decreasing LiveRevision sequence after reattach, got %v", revs)
		}
	}
	if updCount == 0 {
		t.Fatalf("expected OnSessionUpdated to be invoked")
	}

	// Send a follow-up prompt on mgr2 to verify nextIDFloor avoids JSON-RPC ID collision.
	if rpcErr := mgr2.SendPrompt(ctx, "agy", sid, env.projDir, PromptInput{Text: "followup"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("mgr2.SendPrompt follow-up: %v", rpcErr)
	}
	select {
	case err := <-turnDoneCh:
		if err != nil {
			t.Fatalf("follow-up ACP turn failed (possible RPC ID collision): %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for follow-up ACP turn")
	}
}

func TestACPMidTurnRestartCompletesDuringDisconnect(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	part1Seen := make(chan uint64, 1)
	mgr1 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if strings.Contains(liveEventMarkdown(ev), "part1-") {
				select {
				case part1Seen <- ev.LiveRevision:
				default:
				}
			}
		},
	})

	releaseFile := filepath.Join(env.cfgDir, "release-during-disconnect")
	doneFile := filepath.Join(env.cfgDir, "done-during-disconnect")
	sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "wait:" + releaseFile + "|" + doneFile}, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession: %v", rpcErr)
	}

	var revBefore uint64
	select {
	case revBefore = <-part1Seen:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for part1- delta on mgr1")
	}

	// Detach BEFORE the turn completes.
	mgr1.Detach()

	// Complete the turn while NO agent-server is attached to the broker.
	if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFile: %v", err)
	}
	waitFileExists(t, doneFile, 5*time.Second)
	// Allow broker stdoutLoop to ingest the final lines before mgr2 dials.
	time.Sleep(50 * time.Millisecond)

	var deltaMu sync.Mutex
	var sawFull bool
	var maxRev uint64
	mgr2 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			deltaMu.Lock()
			if ev.LiveRevision > maxRev {
				maxRev = ev.LiveRevision
			}
			if strings.Contains(liveEventMarkdown(ev), "part1-part2") {
				sawFull = true
			}
			deltaMu.Unlock()
		},
	})
	defer mgr2.Shutdown(context.Background())

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}
	if !mgr2.HasLiveSession("agy", sid) {
		t.Fatalf("expected mgr2.HasLiveSession(agy, %s) == true", sid)
	}
	restoredLive, rpcErr := mgr2.GetSessionLiveState(ctx, "agy", sid, env.projDir, false)
	if rpcErr != nil {
		t.Fatalf("mgr2.GetSessionLiveState: %v", rpcErr)
	}
	if !strings.Contains(liveStateMarkdown(restoredLive), "part1-") {
		t.Fatalf("expected restored part1- before ReplayBuffered, got %q", liveStateMarkdown(restoredLive))
	}

	// Register TurnFinished listener AFTER AttachExisting and BEFORE ReplayBuffered (TaskHub startup order).
	turnDoneCh := make(chan error, 2)
	mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
		if key.AgentType == "agy" && key.SessionID == sid {
			turnDoneCh <- err
		}
	})

	mgr2.ReplayBuffered(ctx)

	select {
	case err := <-turnDoneCh:
		if err != nil {
			t.Fatalf("buffered ACP turn completion returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for buffered ACP turn completion during ReplayBuffered")
	}

	deltaMu.Lock()
	gotFull := sawFull
	gotMaxRev := maxRev
	deltaMu.Unlock()
	if !gotFull {
		t.Fatalf("expected mgr2 to recover complete part1-part2 streaming content during ReplayBuffered")
	}
	if gotMaxRev <= revBefore {
		t.Fatalf("expected monotonic LiveRevision > %d after reattach, got %d", revBefore, gotMaxRev)
	}
	if mgr2.IsSessionBusy("agy", sid) {
		t.Fatalf("expected session %s to be idle after replaying completion", sid)
	}
}

func TestACPPendingPermissionRequestSurvivesRestart(t *testing.T) {
	t.Run("arrives_before_detach", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		req1Ch := make(chan protocol.PendingInteraction, 2)
		mgr1 := env.newManager(ManagerCallbacks{})
		mgr1.AddInteractionRequestedListener(func(_ SessionKey, item protocol.PendingInteraction) {
			req1Ch <- item
		})

		decisionLog := filepath.Join(env.cfgDir, "acp-perm-decision-before.json")
		sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "perm:|" + decisionLog}, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("CreateSession: %v", rpcErr)
		}

		select {
		case <-req1Ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for permission request on mgr1")
		}

		// Detach WITHOUT answering the pending permission request.
		// Must NOT send a cancellation response to the detached CLI.
		mgr1.Detach()
		if _, err := os.Stat(decisionLog); err == nil {
			t.Fatalf("Detach() must not send a cancellation response to CLI stdin")
		}

		mgr2 := env.newManager(ManagerCallbacks{})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}

		req2Ch := make(chan protocol.PendingInteraction, 4)
		turnDoneCh := make(chan error, 2)
		mgr2.AddInteractionRequestedListener(func(key SessionKey, item protocol.PendingInteraction) {
			if key.AgentType == "agy" && key.SessionID == sid {
				req2Ch <- item
			}
		})
		mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
			if key.AgentType == "agy" && key.SessionID == sid {
				turnDoneCh <- err
			}
		})

		mgr2.ReplayBuffered(ctx)

		var item protocol.PendingInteraction
		select {
		case item = <-req2Ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for replayed ACP permission request on mgr2")
		}

		// Ensure no duplicate interaction is emitted.
		select {
		case dup := <-req2Ch:
			t.Fatalf("unexpected duplicate ACP permission request: %+v", dup)
		case <-time.After(100 * time.Millisecond):
		}

		if rpcErr := mgr2.RespondInteraction(ctx, "agy", sid, InteractionResponse{
			InteractionID: item.InteractionID,
			Decision:      "allow-once",
		}); rpcErr != nil {
			t.Fatalf("mgr2.RespondInteraction: %v", rpcErr)
		}

		select {
		case err := <-turnDoneCh:
			if err != nil {
				t.Fatalf("ACP turn failed after approving replayed permission: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for ACP turn completion after approval")
		}
	})

	t.Run("arrives_during_disconnect_deduplicated", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		beforePermSeen := make(chan struct{}, 1)
		mgr1 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if strings.Contains(liveEventMarkdown(ev), "before-perm-") {
					select {
					case beforePermSeen <- struct{}{}:
					default:
					}
				}
			},
		})

		triggerPerm := filepath.Join(env.cfgDir, "trigger-perm-during-disconnect")
		decisionLog := filepath.Join(env.cfgDir, "acp-perm-decision-during.json")
		permSentMarker := filepath.Join(env.cfgDir, "acp-perm-sent-during")
		sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "perm:" + triggerPerm + "|" + decisionLog + "|" + permSentMarker}, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("CreateSession: %v", rpcErr)
		}

		select {
		case <-beforePermSeen:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for before-perm- delta on mgr1")
		}

		mgr1.Detach()

		// Trigger permission request while disconnected (lands in BOTH ring buffer and PendingServerRequests).
		if err := os.WriteFile(triggerPerm, []byte("go"), 0o600); err != nil {
			t.Fatalf("write triggerPerm: %v", err)
		}
		waitFileExists(t, permSentMarker, 5*time.Second)
		time.Sleep(30 * time.Millisecond)

		mgr2 := env.newManager(ManagerCallbacks{})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}

		req2Ch := make(chan protocol.PendingInteraction, 4)
		turnDoneCh := make(chan error, 2)
		mgr2.AddInteractionRequestedListener(func(key SessionKey, item protocol.PendingInteraction) {
			if key.AgentType == "agy" && key.SessionID == sid {
				req2Ch <- item
			}
		})
		mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
			if key.AgentType == "agy" && key.SessionID == sid {
				turnDoneCh <- err
			}
		})

		mgr2.ReplayBuffered(ctx)

		var item protocol.PendingInteraction
		select {
		case item = <-req2Ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for replayed permission request")
		}

		select {
		case dup := <-req2Ch:
			t.Fatalf("duplicate permission request emitted despite deduplication: %+v", dup)
		case <-time.After(100 * time.Millisecond):
		}

		if rpcErr := mgr2.RespondInteraction(ctx, "agy", sid, InteractionResponse{
			InteractionID: item.InteractionID,
			Decision:      "allow-once",
		}); rpcErr != nil {
			t.Fatalf("mgr2.RespondInteraction: %v", rpcErr)
		}

		select {
		case err := <-turnDoneCh:
			if err != nil {
				t.Fatalf("ACP turn failed after approval: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for ACP turn completion")
		}
	})
}

func TestCodexMidTurnRestartAndApprovalSurvives(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	req1Ch := make(chan protocol.PendingInteraction, 2)
	mgr1 := env.newManager(ManagerCallbacks{})
	mgr1.AddInteractionRequestedListener(func(_ SessionKey, item protocol.PendingInteraction) {
		req1Ch <- item
	})

	decisionLog := filepath.Join(env.cfgDir, "codex-decision.json")
	tid, _, rpcErr := mgr1.CreateSession(ctx, "codex", env.projDir, PromptInput{Text: "approve:" + decisionLog}, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession(codex): %v", rpcErr)
	}

	select {
	case <-req1Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for Codex command approval request on mgr1")
	}

	pidBefore := readPIDFile(t, env.codexPID)
	if !processAlive(pidBefore) {
		t.Fatalf("expected Codex CLI pid %d to be alive", pidBefore)
	}

	// Detach mid-turn while approval is pending.
	mgr1.Detach()
	if !processAlive(pidBefore) {
		t.Fatalf("expected Codex CLI pid %d to survive Detach()", pidBefore)
	}
	if _, err := os.Stat(decisionLog); err == nil {
		t.Fatalf("Detach() must not send cancel decision to Codex stdin")
	}

	var deltaMu sync.Mutex
	var deltas []string
	mgr2 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if md := liveEventMarkdown(ev); md != "" {
				deltaMu.Lock()
				deltas = append(deltas, md)
				deltaMu.Unlock()
			}
		},
	})
	defer mgr2.Shutdown(context.Background())

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}
	if !mgr2.HasLiveSession("codex", tid) {
		t.Fatalf("expected mgr2.HasLiveSession(codex, %s) == true", tid)
	}
	if !mgr2.IsSessionBusy("codex", tid) {
		t.Fatalf("expected reattached Codex thread %s to be busy", tid)
	}

	req2Ch := make(chan protocol.PendingInteraction, 4)
	turnDoneCh := make(chan error, 2)
	mgr2.AddInteractionRequestedListener(func(key SessionKey, item protocol.PendingInteraction) {
		if key.AgentType == "codex" && key.SessionID == tid {
			req2Ch <- item
		}
	})
	mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
		if key.AgentType == "codex" && key.SessionID == tid {
			turnDoneCh <- err
		}
	})

	mgr2.ReplayBuffered(ctx)

	var item protocol.PendingInteraction
	select {
	case item = <-req2Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for replayed Codex approval request on mgr2")
	}

	select {
	case dup := <-req2Ch:
		t.Fatalf("unexpected duplicate Codex approval request: %+v", dup)
	case <-time.After(100 * time.Millisecond):
	}

	if rpcErr := mgr2.RespondInteraction(ctx, "codex", tid, InteractionResponse{
		InteractionID: item.InteractionID,
		Decision:      "accept",
	}); rpcErr != nil {
		t.Fatalf("mgr2.RespondInteraction(codex): %v", rpcErr)
	}

	select {
	case err := <-turnDoneCh:
		if err != nil {
			t.Fatalf("Codex turn finished with error after approval: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for Codex turn completion")
	}

	deltaMu.Lock()
	joined := strings.Join(deltas, "|")
	deltaMu.Unlock()
	if !strings.Contains(joined, "codex-part2") {
		t.Fatalf("expected mgr2 to receive codex-part2 delta, got %q", joined)
	}

	pidAfter := readPIDFile(t, env.codexPID)
	if pidAfter != pidBefore {
		t.Fatalf("Codex CLI PID changed across restart: before=%d after=%d", pidBefore, pidAfter)
	}

	// Follow-up turn on mgr2 verifies NextRPCIDFloor and continued Codex interactivity.
	if rpcErr := mgr2.SendPrompt(ctx, "codex", tid, env.projDir, PromptInput{Text: "after-reattach"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("mgr2.SendPrompt(codex follow-up): %v", rpcErr)
	}
	select {
	case err := <-turnDoneCh:
		if err != nil {
			t.Fatalf("follow-up Codex turn failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for follow-up Codex turn")
	}
}

func TestBrokerAttachExistingDoesNotSpawnWhenAbsent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("runtime-broker UDS tests are Unix-only")
	}
	baseDir, err := os.MkdirTemp("/tmp", "actrl-nobrk-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(baseDir) })

	sockPath := filepath.Join(baseDir, "missing.sock")
	cfg := &config.Config{MachineID: "m-absent", Mode: config.ModeControl}
	mgr := NewManager(cfg, nil, []Driver{
		NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "/nonexistent"}),
	}, ManagerCallbacks{})
	mgr.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  baseDir,
		SocketPath: sockPath,
		LockPath:   filepath.Join(baseDir, "missing.lock"),
		Executable: "/nonexistent-binary-must-not-be-invoked",
	})

	if err := mgr.AttachExisting(context.Background()); err != nil {
		t.Fatalf("AttachExisting with absent broker should return nil, got: %v", err)
	}
	if _, err := os.Stat(sockPath); !os.IsNotExist(err) {
		t.Fatalf("AttachExisting must not spawn broker or create socket %s", sockPath)
	}
	mgr.Detach()
}

func TestBrokerTombstoneAndKillAllAndDisconnectRecovery(t *testing.T) {
	t.Run("exited_tombstone_during_disconnect", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		deltaSeen := make(chan struct{}, 1)
		mgr1 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if strings.Contains(liveEventMarkdown(ev), "crashing-soon") {
					select {
					case deltaSeen <- struct{}{}:
					default:
					}
				}
			},
		})

		crashTrigger := filepath.Join(env.cfgDir, "crash-trigger")
		sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "crash:" + crashTrigger}, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("CreateSession: %v", rpcErr)
		}
		select {
		case <-deltaSeen:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for crashing-soon delta")
		}

		pid := readPIDFile(t, env.acpPID)
		mgr1.Detach()

		// Trigger CLI crash while disconnected so broker records an ExitedTombstone.
		if err := os.WriteFile(crashTrigger, []byte("boom"), 0o600); err != nil {
			t.Fatalf("write crashTrigger: %v", err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && processAlive(pid) {
			time.Sleep(15 * time.Millisecond)
		}
		time.Sleep(50 * time.Millisecond)

		auditCh := make(chan string, 4)
		mgr2 := env.newManager(ManagerCallbacks{
			Audit: func(action, status, detail string) {
				if action == "runtime_process_exit" {
					auditCh <- detail
				}
			},
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}
		if mgr2.HasLiveSession("agy", sid) {
			t.Fatalf("crashed session %s must not be reported as live", sid)
		}
		mgr2.ReplayBuffered(ctx)

		select {
		case detail := <-auditCh:
			if !strings.Contains(detail, "agy") {
				t.Fatalf("unexpected tombstone audit detail: %q", detail)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for tombstone OnProcessExited audit")
		}
	})

	t.Run("kill_all_terminates_cli_and_clears_sessions", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		mgr := env.newManager(ManagerCallbacks{})
		defer mgr.Shutdown(context.Background())

		sid, _, rpcErr := mgr.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession: %v", rpcErr)
		}
		pid := readPIDFile(t, env.acpPID)
		if !mgr.HasLiveSession("agy", sid) {
			t.Fatalf("expected live session %s before KillAll", sid)
		}

		if err := mgr.KillAll(ctx); err != nil {
			t.Fatalf("KillAll: %v", err)
		}
		if mgr.HasLiveSession("agy", sid) {
			t.Fatalf("expected HasLiveSession == false after KillAll")
		}

		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && processAlive(pid) {
			time.Sleep(15 * time.Millisecond)
		}
		if processAlive(pid) {
			t.Fatalf("expected ACP CLI pid %d to be terminated by KillAll", pid)
		}
	})

	t.Run("unexpected_broker_disconnect_triggers_exit_and_recovers", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		exitAuditCh := make(chan string, 2)
		mgr := env.newManager(ManagerCallbacks{
			Audit: func(action, _, detail string) {
				if action == "runtime_process_exit" {
					exitAuditCh <- detail
				}
			},
		})
		defer mgr.Shutdown(context.Background())

		sid, _, rpcErr := mgr.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession: %v", rpcErr)
		}
		if !mgr.HasLiveSession("agy", sid) {
			t.Fatalf("expected live session before broker crash")
		}

		// Simulate unexpected broker crash.
		env.cancelSrv()
		select {
		case <-env.srvDone:
		case <-time.After(5 * time.Second):
			t.Fatalf("broker server did not shut down")
		}

		select {
		case <-exitAuditCh:
		case <-time.After(5 * time.Second):
			t.Fatalf("expected TriggerRemoteExit / OnProcessExited on unexpected broker disconnect")
		}

		if mgr.HasLiveSession("agy", sid) {
			t.Fatalf("expected HasLiveSession == false after unexpected broker disconnect")
		}

		// Restart broker and verify next OpenNewEmptySession transparently reconnects.
		env.startServer(t)
		newSID, _, rpcErr := mgr.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession after broker recovery: %v", rpcErr)
		}
		if !mgr.HasLiveSession("agy", newSID) {
			t.Fatalf("expected new session %s to be live after recovery", newSID)
		}
	})
}
