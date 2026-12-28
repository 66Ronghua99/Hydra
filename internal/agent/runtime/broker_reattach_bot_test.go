package runtime

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func waitCondition(t *testing.T, timeout time.Duration, pred func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out after %v waiting for %s", timeout, desc)
}

func waitStdoutContains(t *testing.T, ch <-chan string, substr string, timeout time.Duration) string {
	t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case line := <-ch:
			if strings.Contains(line, substr) {
				return line
			}
		case <-deadline:
			t.Fatalf("timed out waiting for stdout containing %q", substr)
		}
	}
}

func TestDedicatedBotBrokerIsolationAndDualReattach(t *testing.T) {
	env := startBrokerTestEnv(t)

	// Start dedicated Bot Broker alongside the human broker.
	botSock := broker.DefaultBotSocketPath(env.cfgDir)
	botLock := broker.DefaultBotLockPath(env.cfgDir)
	botSrv, err := broker.NewServer(broker.Options{
		ConfigDir:      env.cfgDir,
		SocketPath:     botSock,
		LockPath:       botLock,
		BotMode:        true,
		IdleExitTTL:    30 * time.Second,
		OrphanEvictTTL: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("broker.NewServer(bot): %v", err)
	}
	botCtx, botCancel := context.WithCancel(context.Background())
	botDone := make(chan struct{})
	go func() {
		_ = botSrv.Serve(botCtx)
		close(botDone)
	}()
	t.Cleanup(func() {
		botCancel()
		select {
		case <-botDone:
		case <-time.After(5 * time.Second):
		}
	})
	waitCondition(t, 5*time.Second, func() bool {
		_, err := os.Stat(botSock)
		return err == nil
	}, "bot broker socket creation")

	controlSock := filepath.Join(env.cfgDir, "run", "control.sock")
	wantRunSock := broker.DefaultRunSocketPath(env.cfgDir)

	newDualManager := func(cb ManagerCallbacks) *Manager {
		extraEnv := []string{"HYDRA_SOCK=" + controlSock, "ACTRL_SOCK=" + controlSock}
		acpDrv := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  env.acpBin,
			ExtraEnv:       extraEnv,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		codexDrv := NewCodexDriver(CodexDriverOptions{
			DefaultBinary:  env.codexBin,
			ExtraEnv:       extraEnv,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		mgr := NewManager(env.cfg, nil, []Driver{acpDrv, codexDrv}, cb)
		mgr.streamThrottle = 5 * time.Millisecond
		mgr.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})
		return mgr
	}

	ctx := context.Background()
	var turnDoneMu sync.Mutex
	turnDone1 := make(map[string]bool)
	mgr1 := newDualManager(ManagerCallbacks{
		OnTurnFinished: func(_ context.Context, agentType, sessionID string, err error) {
			if err == nil {
				turnDoneMu.Lock()
				turnDone1[agentType+":"+sessionID] = true
				turnDoneMu.Unlock()
			}
		},
	})

	// 1. Open human agy session (routes to runtime-broker-v1.sock with control.sock).
	humanEnvFile := filepath.Join(env.projDir, "human-env.txt")
	humanSID, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "env:" + humanEnvFile}, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession(human agy): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		turnDoneMu.Lock()
		defer turnDoneMu.Unlock()
		return turnDone1["agy:"+humanSID]
	}, "human agy env turn finish")

	// 2. Open bot agy session (routes to runtime-broker-bot-v1.sock with HYDRA_SOCK=run.sock).
	botEnvFile := filepath.Join(env.projDir, "bot-env.txt")
	botSID, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "env:" + botEnvFile}, ConfigPatch{UseBotBroker: true})
	if rpcErr != nil {
		t.Fatalf("CreateSession(bot agy): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		turnDoneMu.Lock()
		defer turnDoneMu.Unlock()
		return turnDone1["agy:"+botSID]
	}, "bot agy env turn finish")

	humanEnvRaw, err := os.ReadFile(humanEnvFile)
	if err != nil {
		t.Fatalf("read human env file: %v", err)
	}
	botEnvRaw, err := os.ReadFile(botEnvFile)
	if err != nil {
		t.Fatalf("read bot env file: %v", err)
	}
	if !strings.Contains(string(humanEnvRaw), "hydra_sock="+controlSock) {
		t.Fatalf("expected human session to receive control.sock, got:\n%s", string(humanEnvRaw))
	}
	if !strings.Contains(string(botEnvRaw), "hydra_sock="+wantRunSock) {
		t.Fatalf("expected bot session to receive run.sock (%s), got:\n%s", wantRunSock, string(botEnvRaw))
	}
	if string(humanEnvRaw) == string(botEnvRaw) {
		t.Fatalf("expected isolated human and bot child processes, got identical output:\n%s", string(humanEnvRaw))
	}

	// Verify human broker and bot broker each host their own isolated proc with unchanged ProcID format ("agy:").
	humanStatus, err := broker.QueryStatus(ctx, env.sockPath)
	if err != nil {
		t.Fatalf("QueryStatus(human): %v", err)
	}
	botStatus, err := broker.QueryStatus(ctx, botSock)
	if err != nil {
		t.Fatalf("QueryStatus(bot): %v", err)
	}
	if len(humanStatus.Procs) != 1 || humanStatus.Procs[0].ProcID != "agy:" {
		t.Fatalf("unexpected human broker procs: %+v", humanStatus.Procs)
	}
	if len(botStatus.Procs) != 1 || botStatus.Procs[0].ProcID != "agy:" {
		t.Fatalf("unexpected bot broker procs: %+v", botStatus.Procs)
	}
	if humanStatus.Procs[0].PID == botStatus.Procs[0].PID {
		t.Fatalf("expected distinct child PIDs across human (%d) and bot (%d) brokers", humanStatus.Procs[0].PID, botStatus.Procs[0].PID)
	}

	// 3. Also open human + bot Codex sessions simultaneously to verify Codex dual-broker isolation.
	humanCodexTID, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession(human codex): %v", rpcErr)
	}
	botCodexTID, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{UseBotBroker: true})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession(bot codex): %v", rpcErr)
	}

	// 4. Start concurrent in-flight turns on BOTH human (simulating pre-upgrade surviving run) and bot agy sessions.
	humanRelease := filepath.Join(env.projDir, "human-release")
	botRelease := filepath.Join(env.projDir, "bot-release")
	if rpcErr := mgr1.SendPrompt(ctx, "agy", humanSID, env.projDir, PromptInput{Text: "wait:" + humanRelease}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(human wait): %v", rpcErr)
	}
	if rpcErr := mgr1.SendPrompt(ctx, "agy", botSID, env.projDir, PromptInput{Text: "wait:" + botRelease}, ConfigPatch{UseBotBroker: true}); rpcErr != nil {
		t.Fatalf("SendPrompt(bot wait): %v", rpcErr)
	}

	// Wait until both in-flight wait: turns emit part1- (ensuring one-way UpsertSession(ActiveTurn=true)
	// and SendStdin(session/prompt) frames have been processed by both brokers) and both newly opened
	// Codex sessions are persisted in their respective broker snapshots before detaching mgr1.
	waitCondition(t, 5*time.Second, func() bool {
		humanLive, _ := mgr1.GetSessionLiveState(ctx, "agy", humanSID, env.projDir, false)
		botLive, _ := mgr1.GetSessionLiveState(ctx, "agy", botSID, env.projDir, false)
		return humanLive != nil && strings.Contains(liveStateMarkdown(humanLive), "part1-") &&
			botLive != nil && strings.Contains(liveStateMarkdown(botLive), "part1-") &&
			brokerHasSession(ctx, env.sockPath, broker.ProcID("codex", ""), humanCodexTID) &&
			brokerHasSession(ctx, botSock, broker.ProcID("codex", ""), botCodexTID)
	}, "human and bot wait: turns to emit part1- and Codex sessions persisted in brokers before detach")

	// 5. Simulate agent-server restart: detach mgr1 without killing either broker's children.
	mgr1.Detach()
	if !processAlive(humanStatus.Procs[0].PID) || !processAlive(botStatus.Procs[0].PID) {
		t.Fatalf("expected both human (%d) and bot (%d) child processes to survive Detach",
			humanStatus.Procs[0].PID, botStatus.Procs[0].PID)
	}

	// 6. Start mgr2, re-attach BOTH brokers, and verify all 4 sessions survive and finish cleanly.
	turnDone2 := make(map[string]bool)
	mgr2 := newDualManager(ManagerCallbacks{
		OnTurnFinished: func(_ context.Context, agentType, sessionID string, err error) {
			if err == nil {
				turnDoneMu.Lock()
				turnDone2[agentType+":"+sessionID] = true
				turnDoneMu.Unlock()
			}
		},
	})
	defer mgr2.Detach()

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}
	mgr2.ReplayBuffered(ctx)

	for _, check := range []struct {
		agent string
		sid   string
		label string
	}{
		{"agy", humanSID, "human/pre-upgrade agy"},
		{"agy", botSID, "bot agy"},
		{"codex", humanCodexTID, "human codex"},
		{"codex", botCodexTID, "bot codex"},
	} {
		if !mgr2.HasLiveSession(check.agent, check.sid) {
			t.Fatalf("expected mgr2 to re-attach %s session (%s:%s)", check.label, check.agent, check.sid)
		}
	}

	// Release both in-flight turns and verify both complete on mgr2!
	_ = os.WriteFile(humanRelease, []byte("go"), 0o600)
	_ = os.WriteFile(botRelease, []byte("go"), 0o600)
	waitCondition(t, 5*time.Second, func() bool {
		turnDoneMu.Lock()
		defer turnDoneMu.Unlock()
		return turnDone2["agy:"+humanSID] && turnDone2["agy:"+botSID]
	}, "both human and bot reattached turns to finish")
}

func brokerHasSession(ctx context.Context, sockPath, procID, sessionID string) bool {
	status, err := broker.QueryStatus(ctx, sockPath)
	if err != nil {
		return false
	}
	for _, p := range status.Procs {
		if p.ProcID != procID {
			continue
		}
		if _, ok := p.Sessions[sessionID]; ok {
			return true
		}
	}
	return false
}

type hookBotAttachDriver struct {
	Driver
	BrokerAttachableDriver
	BotBrokerAwareDriver
	beforeBotAttach func()
}

func (h *hookBotAttachDriver) AttachFromBotBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	if h.beforeBotAttach != nil {
		h.beforeBotAttach()
	}
	return h.BotBrokerAwareDriver.AttachFromBotBroker(client, procs, tombstones)
}

func TestBotBrokerDisconnectBeforeRegisterPreservesLiveHumanSession(t *testing.T) {
	for _, target := range []string{"acp", "codex"} {
		t.Run(target, func(t *testing.T) {
			env := startBrokerTestEnv(t)
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()

			// Start dedicated Bot Broker alongside the human broker.
			botSock := broker.DefaultBotSocketPath(env.cfgDir)
			botLock := broker.DefaultBotLockPath(env.cfgDir)
			botSrv, err := broker.NewServer(broker.Options{
				ConfigDir:      env.cfgDir,
				SocketPath:     botSock,
				LockPath:       botLock,
				BotMode:        true,
				IdleExitTTL:    30 * time.Second,
				OrphanEvictTTL: 30 * time.Second,
			})
			if err != nil {
				t.Fatalf("broker.NewServer(bot): %v", err)
			}
			botCtx, botCancel := context.WithCancel(context.Background())
			botDone := make(chan struct{})
			go func() {
				_ = botSrv.Serve(botCtx)
				close(botDone)
			}()
			t.Cleanup(func() {
				botCancel()
				select {
				case <-botDone:
				case <-time.After(5 * time.Second):
				}
			})
			waitCondition(t, 5*time.Second, func() bool {
				_, err := os.Stat(botSock)
				return err == nil
			}, "bot broker socket creation")

			mgr1 := env.newManager(ManagerCallbacks{})
			var agentType, humanSID, botSID string
			if target == "acp" {
				agentType = "agy"
			} else {
				agentType = "codex"
			}
			var rpcErr *protocol.RPCError
			humanSID, _, rpcErr = mgr1.OpenNewEmptySession(ctx, agentType, env.projDir, ConfigPatch{})
			if rpcErr != nil {
				t.Fatalf("OpenNewEmptySession(human %s): %v", agentType, rpcErr)
			}
			botSID, _, rpcErr = mgr1.OpenNewEmptySession(ctx, agentType, env.projDir, ConfigPatch{UseBotBroker: true})
			if rpcErr != nil {
				t.Fatalf("OpenNewEmptySession(bot %s): %v", agentType, rpcErr)
			}
			procID := broker.ProcID(agentType, "")
			waitCondition(t, 5*time.Second, func() bool {
				return brokerHasSession(ctx, env.sockPath, procID, humanSID) &&
					brokerHasSession(ctx, botSock, procID, botSID)
			}, "human and bot sessions persisted in brokers before detach")
			mgr1.Detach()

			var acpDrv *ACPDriver
			var codexDrv *CodexDriver
			var baseDrv Driver
			var badDrv BrokerAttachableDriver
			var bbaDrv BotBrokerAwareDriver
			if target == "acp" {
				acpDrv = NewACPDriver(ACPDriverOptions{
					AgentType:      "agy",
					DefaultBinary:  env.acpBin,
					InitTimeout:    5 * time.Second,
					RequestTimeout: 5 * time.Second,
				})
				baseDrv, badDrv, bbaDrv = acpDrv, acpDrv, acpDrv
			} else {
				codexDrv = NewCodexDriver(CodexDriverOptions{
					DefaultBinary:  env.codexBin,
					InitTimeout:    5 * time.Second,
					RequestTimeout: 5 * time.Second,
				})
				baseDrv, badDrv, bbaDrv = codexDrv, codexDrv, codexDrv
			}

			var mgr2 *Manager
			var humanConnBefore brokerProcConn
			hook := &hookBotAttachDriver{
				Driver:                 baseDrv,
				BrokerAttachableDriver: badDrv,
				BotBrokerAwareDriver:   bbaDrv,
				beforeBotAttach: func() {
					mgr2.brokerMu.Lock()
					humanConnBefore = mgr2.brokerConns[procID]
					genBefore := mgr2.botBroker.clientGen
					mgr2.brokerMu.Unlock()

					// Shut down Bot Broker BEFORE AttachFromBotBroker registers botConn so
					// botBrokerClientHandlers.OnDisconnected clears client/attachingClient first.
					botCancel()
					select {
					case <-botDone:
					case <-time.After(5 * time.Second):
						t.Errorf("bot broker server did not shut down")
						return
					}
					waitCondition(t, 5*time.Second, func() bool {
						mgr2.brokerMu.Lock()
						changed := mgr2.botBroker.clientGen != genBefore
						mgr2.brokerMu.Unlock()
						return changed
					}, "bot OnDisconnected to run before registerBotBrokerConn")
				},
			}

			turnDoneCh := make(chan error, 2)
			mgr2 = NewManager(env.cfg, nil, []Driver{hook}, ManagerCallbacks{
				OnTurnFinished: func(_ context.Context, at, sid string, err error) {
					if at == agentType && sid == humanSID {
						turnDoneCh <- err
					}
				},
			})
			mgr2.SetBrokerConfig(broker.SpawnOptions{
				ConfigDir:  env.cfgDir,
				SocketPath: env.sockPath,
				LockPath:   env.lockPath,
			})
			defer mgr2.Shutdown(context.Background())

			if err := mgr2.AttachExisting(ctx); err == nil {
				t.Fatalf("expected AttachExisting to return error when bot broker disconnected before registerFn")
			}

			// 1. Live human session and its m.brokerConns[procID] must be completely undisturbed.
			if humanConnBefore == nil {
				t.Fatalf("expected live human conn in m.brokerConns[%q] before bot attach", procID)
			}
			mgr2.brokerMu.Lock()
			humanConnAfter := mgr2.brokerConns[procID]
			botConnsLen := len(mgr2.botBroker.conns)
			botClientAfter := mgr2.botBroker.client
			mgr2.brokerMu.Unlock()
			if humanConnAfter != humanConnBefore {
				t.Fatalf("human m.brokerConns[%q] was clobbered by disconnected bot conn (before=%p after=%p)",
					procID, humanConnBefore, humanConnAfter)
			}
			if botConnsLen != 0 || botClientAfter != nil {
				t.Fatalf("expected empty bot broker state after disconnect, got conns=%d client=%v", botConnsLen, botClientAfter != nil)
			}
			if !mgr2.HasLiveSession(agentType, humanSID) {
				t.Fatalf("expected human session %s:%s to remain live", agentType, humanSID)
			}
			if mgr2.HasLiveSession(agentType, botSID) {
				t.Fatalf("expected zero zombie bot session %s:%s after orphan TriggerRemoteExit", agentType, botSID)
			}

			// 2. Driver state must have ONLY the live human conn/session and zero orphan bot conns/sessions.
			if acpDrv != nil {
				acpDrv.mu.Lock()
				hasHumanConn := acpDrv.conns[acpConnKey{dirKey: "", botBroker: false}] != nil
				hasBotConn := acpDrv.conns[acpConnKey{dirKey: "", botBroker: true}] != nil
				_, hasHumanMeta := acpDrv.sessions[humanSID]
				_, hasBotMeta := acpDrv.sessions[botSID]
				acpDrv.mu.Unlock()
				if !hasHumanConn || hasBotConn || !hasHumanMeta || hasBotMeta {
					t.Fatalf("unexpected ACPDriver state: hasHumanConn=%v hasBotConn=%v hasHumanMeta=%v hasBotMeta=%v",
						hasHumanConn, hasBotConn, hasHumanMeta, hasBotMeta)
				}
			} else {
				codexDrv.mu.Lock()
				hasHumanConn := codexDrv.conn != nil
				hasBotConn := codexDrv.botConn != nil
				_, hasHumanMeta := codexDrv.threads[humanSID]
				_, hasBotMeta := codexDrv.threads[botSID]
				codexDrv.mu.Unlock()
				if !hasHumanConn || hasBotConn || !hasHumanMeta || hasBotMeta {
					t.Fatalf("unexpected CodexDriver state: hasHumanConn=%v hasBotConn=%v hasHumanMeta=%v hasBotMeta=%v",
						hasHumanConn, hasBotConn, hasHumanMeta, hasBotMeta)
				}
			}

			// 3. Prove the live human session still delivers inbound stdout/turn completion cleanly.
			mgr2.ReplayBuffered(ctx)
			if rpcErr := mgr2.SendPrompt(ctx, agentType, humanSID, env.projDir, PromptInput{Text: "after-bot-disconnect"}, ConfigPatch{}); rpcErr != nil {
				t.Fatalf("SendPrompt on live human session failed after bot broker disconnect: %v", rpcErr)
			}
			select {
			case err := <-turnDoneCh:
				if err != nil {
					t.Fatalf("live human turn failed after bot broker disconnect: %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for live human turn completion after bot broker disconnect")
			}
		})
	}
}

func TestUseBotBrokerFailClosed(t *testing.T) {
	t.Run("manager_ensure_bot_broker_disabled", func(t *testing.T) {
		cfg := &config.Config{MachineID: "m-failclosed", Mode: config.ModeControl}
		mgr := NewManager(cfg, nil, nil, ManagerCallbacks{})
		mgr.brokerMu.Lock()
		mgr.brokerEnabled = true
		mgr.botBroker.enabled = false
		mgr.brokerMu.Unlock()

		client, err := mgr.ensureBotBrokerClient(context.Background())
		if err == nil || client != nil {
			t.Fatalf("expected ensureBotBrokerClient to fail closed when botBroker.enabled=false, got client=%v err=%v", client, err)
		}
		if !strings.Contains(err.Error(), "bot runtime broker is not configured") {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("acp_driver_missing_bot_provider", func(t *testing.T) {
		humanCalled := false
		drv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "/nonexistent"})
		defer drv.Shutdown(context.Background())
		drv.SetBrokerProvider(func(context.Context) (*broker.Client, error) {
			humanCalled = true
			return nil, fmt.Errorf("human broker should never be called for UseBotBroker=true")
		}, nil, nil)

		_, _, err := drv.acquireConnForDir(context.Background(), config.CLIPolicy{}, "", true)
		if err == nil {
			t.Fatalf("expected ACPDriver.acquireConnForDir(useBotBroker=true) to fail closed when brokerBotEnsureFn is nil")
		}
		if humanCalled {
			t.Fatalf("ACPDriver fell back to human brokerEnsureFn when UseBotBroker=true")
		}
	})

	t.Run("codex_driver_missing_bot_provider", func(t *testing.T) {
		humanCalled := false
		drv := NewCodexDriver(CodexDriverOptions{DefaultBinary: "/nonexistent"})
		defer drv.Shutdown(context.Background())
		drv.SetBrokerProvider(func(context.Context) (*broker.Client, error) {
			humanCalled = true
			return nil, fmt.Errorf("human broker should never be called for UseBotBroker=true")
		}, nil, nil)

		_, err := drv.ensureConnFor(context.Background(), config.CLIPolicy{}, true)
		if err == nil {
			t.Fatalf("expected CodexDriver.ensureConnFor(useBotBroker=true) to fail closed when brokerBotEnsureFn is nil")
		}
		if humanCalled {
			t.Fatalf("CodexDriver fell back to human brokerEnsureFn when UseBotBroker=true")
		}
	})
}

func TestACPDriverForkSessionPreservesBotBrokerAndAppDataDir(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	root := t.TempDir()
	geminiDir := filepath.Join(root, ".gemini")
	isolatedDir := filepath.Join(geminiDir, "sessions", "iso-fork")
	projDir := filepath.Join(root, "proj")
	for _, d := range []string{geminiDir, isolatedDir, projDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	drv := NewACPDriver(ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  exe,
		ACPArgs:        []string{"-test.run=TestHelperACPServer", "--"},
		ExtraEnv:       []string{"GO_WANT_ACP_HELPER=1", "ACP_FLAVOR=agy"},
		GeminiDir:      geminiDir,
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	defer drv.Shutdown(context.Background())

	policy := config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true}
	ctx := context.Background()

	// Open a bot-broker session with isolated AppDataDir (in direct mode both ensureFns are nil).
	snap, err := drv.OpenSession(ctx, OpenSessionRequest{
		AgentType:    "agy",
		SessionID:    "bot-iso-src",
		ProjectPath:  projDir,
		AppDataDir:   isolatedDir,
		UseBotBroker: true,
		Policy:       policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	forkID, err := drv.ForkSession(ctx, snap.SessionID, projDir, "", -1, policy)
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}

	drv.mu.Lock()
	forkMeta := drv.sessions[forkID]
	_, hasHumanDefaultConn := drv.conns[acpConnKey{dirKey: "", botBroker: false}]
	botIsoEntry := drv.conns[acpConnKey{dirKey: isolatedDir, botBroker: true}]
	drv.mu.Unlock()

	if forkMeta == nil {
		t.Fatalf("expected forkMeta for %q", forkID)
	}
	if !forkMeta.botBroker || forkMeta.appDataDir != isolatedDir {
		t.Fatalf("forkMeta lost routing attributes: botBroker=%v appDataDir=%q (want true, %q)",
			forkMeta.botBroker, forkMeta.appDataDir, isolatedDir)
	}
	if hasHumanDefaultConn {
		t.Fatalf("ForkSession unexpectedly spawned a human default connection instead of reusing (isolatedDir, botBroker=true)")
	}
	if botIsoEntry == nil || forkMeta.conn != botIsoEntry.conn {
		t.Fatalf("expected forkMeta to share the (isolatedDir, botBroker=true) connection")
	}
}

func startTestBotBroker(t *testing.T, env *brokerTestEnv) {
	t.Helper()
	botSock := broker.DefaultBotSocketPath(env.cfgDir)
	botLock := broker.DefaultBotLockPath(env.cfgDir)
	botSrv, err := broker.NewServer(broker.Options{
		ConfigDir:      env.cfgDir,
		SocketPath:     botSock,
		LockPath:       botLock,
		BotMode:        true,
		IdleExitTTL:    30 * time.Second,
		OrphanEvictTTL: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("broker.NewServer(bot): %v", err)
	}
	botCtx, botCancel := context.WithCancel(context.Background())
	botDone := make(chan struct{})
	go func() {
		_ = botSrv.Serve(botCtx)
		close(botDone)
	}()
	t.Cleanup(func() {
		botCancel()
		select {
		case <-botDone:
		case <-time.After(5 * time.Second):
		}
	})
	waitCondition(t, 5*time.Second, func() bool {
		_, err := os.Stat(botSock)
		return err == nil
	}, "bot broker socket creation")
}

func TestCodexMidTurnRestartPart1Part2AndSkillsDurability(t *testing.T) {
	for _, tc := range []struct {
		name               string
		useBotBroker       bool
		completeDisconnect bool
	}{
		{name: "primary_completes_after_reattach", useBotBroker: false, completeDisconnect: false},
		{name: "bot_completes_after_reattach", useBotBroker: true, completeDisconnect: false},
		{name: "primary_completes_during_disconnect", useBotBroker: false, completeDisconnect: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := startBrokerTestEnv(t)
			if tc.useBotBroker {
				startTestBotBroker(t, env)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()

			part1Seen := make(chan uint64, 1)
			mgr1 := env.newManager(ManagerCallbacks{
				OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
					if strings.Contains(liveEventMarkdown(ev), "codex-wait-part1-") {
						select {
						case part1Seen <- ev.LiveRevision:
						default:
						}
					}
				},
			})

			releaseFile := filepath.Join(env.cfgDir, "codex-release-"+tc.name)
			doneFile := filepath.Join(env.cfgDir, "codex-done-"+tc.name)
			promptText := "wait:" + releaseFile
			if tc.completeDisconnect {
				promptText += "|" + doneFile
			}
			tid, _, rpcErr := mgr1.CreateSession(ctx, "codex", env.projDir, PromptInput{Text: promptText}, ConfigPatch{
				UseBotBroker: tc.useBotBroker,
			})
			if rpcErr != nil {
				t.Fatalf("CreateSession(codex): %v", rpcErr)
			}

			var revBefore uint64
			select {
			case revBefore = <-part1Seen:
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for codex-wait-part1- delta on mgr1")
			}

			mgr1.Detach()

			if tc.completeDisconnect {
				if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
					t.Fatalf("write releaseFile: %v", err)
				}
				waitFileExists(t, doneFile, 5*time.Second)
				time.Sleep(50 * time.Millisecond)
			}

			var liveMu sync.Mutex
			var liveSnapshots []string
			var maxRev uint64
			mgr2 := env.newManager(ManagerCallbacks{
				OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
					liveMu.Lock()
					if ev.LiveRevision > maxRev {
						maxRev = ev.LiveRevision
					}
					if md := liveEventMarkdown(ev); md != "" {
						liveSnapshots = append(liveSnapshots, md)
					}
					liveMu.Unlock()
				},
			})
			defer mgr2.Shutdown(context.Background())

			if err := mgr2.AttachExisting(ctx); err != nil {
				t.Fatalf("mgr2.AttachExisting: %v", err)
			}
			restoredLive, rpcErr := mgr2.GetSessionLiveState(ctx, "codex", tid, env.projDir, false)
			if rpcErr != nil {
				t.Fatalf("mgr2.GetSessionLiveState after AttachExisting: %v", rpcErr)
			}
			if !strings.Contains(liveStateMarkdown(restoredLive), "codex-wait-part1-") {
				t.Fatalf("expected restored Codex snapshot to preserve codex-wait-part1-, got %q", liveStateMarkdown(restoredLive))
			}
			if restoredLive.LiveRevision < revBefore {
				t.Fatalf("expected restored LiveRevision (%d) >= pre-detach rev (%d)", restoredLive.LiveRevision, revBefore)
			}
			foundSkill := false
			for _, cmd := range restoredLive.AvailableCommands {
				if cmd.Name == "deploy-check" {
					foundSkill = true
					break
				}
			}
			if !foundSkill {
				t.Fatalf("expected persisted Codex project skill 'deploy-check' in restored AvailableCommands, got %+v", restoredLive.AvailableCommands)
			}

			turnDoneCh := make(chan error, 2)
			mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
				if key.AgentType == "codex" && key.SessionID == tid {
					turnDoneCh <- err
				}
			})

			mgr2.ReplayBuffered(ctx)

			if !tc.completeDisconnect {
				if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
					t.Fatalf("write releaseFile: %v", err)
				}
			}

			select {
			case err := <-turnDoneCh:
				if err != nil {
					t.Fatalf("reattached Codex turn finished with error: %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for reattached Codex turn to finish")
			}

			liveMu.Lock()
			joined := strings.Join(liveSnapshots, "|")
			gotMaxRev := maxRev
			liveMu.Unlock()
			if !strings.Contains(joined, "codex-wait-part1-codex-wait-part2") {
				t.Fatalf("expected complete codex-wait-part1-codex-wait-part2 recovery, got %q", joined)
			}
			if gotMaxRev <= revBefore {
				t.Fatalf("expected monotonic LiveRevision > %d after reattach, got %d", revBefore, gotMaxRev)
			}
		})
	}
}
