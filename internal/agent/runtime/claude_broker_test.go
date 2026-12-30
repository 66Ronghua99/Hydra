package runtime

import (
	"context"
	"errors"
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
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"gopkg.in/yaml.v3"
)

type claudeBrokerTestEnv struct {
	cfgDir      string
	projDir     string
	sockPath    string
	lockPath    string
	botSockPath string
	botLockPath string
	fakeBin     string
	cfg         *config.Config
}

func startClaudeBrokerTestEnv(t *testing.T, scriptBody string, withBot bool) *claudeBrokerTestEnv {
	t.Helper()
	if goruntime.GOOS == "windows" {
		t.Skip("unix domain socket runtime broker tests are unix-only")
	}
	root := makeShortBrokerTestDir(t)
	cfgDir := filepath.Join(root, "cfg")
	projDir := filepath.Join(root, "proj")
	for _, d := range []string{cfgDir, projDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	fakeBin := writeFakeClaudeScript(t, root, scriptBody)
	cfg := &config.Config{
		EnabledCLIs: []string{"claude"},
		CLIPolicies: map[string]config.CLIPolicy{
			"claude": {
				BinaryPath:        fakeBin,
				DefaultPermission: protocol.PermissionModeDefault,
				AllowFullAccess:   true,
			},
		},
	}
	rawCfg, err := yaml.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "config.yaml"), rawCfg, 0o600); err != nil {
		t.Fatalf("write config.yaml: %v", err)
	}

	startSrv := func(sock, lock string, botMode bool) func() {
		srv, err := broker.NewServer(broker.Options{
			ConfigDir:              cfgDir,
			SocketPath:             sock,
			LockPath:               lock,
			BotMode:                botMode,
			IdleExitTTL:            10 * time.Minute,
			OrphanEvictTTL:         10 * time.Minute,
			OrphanSilentTurnTTL:    10 * time.Minute,
			MaxOrphanActiveTurnTTL: 10 * time.Minute,
		})
		if err != nil {
			t.Fatalf("NewServer(bot=%v): %v", botMode, err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- srv.Serve(ctx) }()
		waitCondition(t, 5*time.Second, func() bool {
			pCtx, pCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer pCancel()
			_, err := broker.QueryStatus(pCtx, sock)
			return err == nil
		}, "broker listening on "+sock)
		return func() {
			cancel()
			_ = srv.Close()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
			}
		}
	}

	humanSock := broker.DefaultSocketPath(cfgDir)
	humanLock := broker.DefaultLockPath(cfgDir)
	t.Cleanup(startSrv(humanSock, humanLock, false))

	env := &claudeBrokerTestEnv{
		cfgDir:   cfgDir,
		projDir:  projDir,
		sockPath: humanSock,
		lockPath: humanLock,
		fakeBin:  fakeBin,
		cfg:      cfg,
	}
	if withBot {
		env.botSockPath = broker.DefaultBotSocketPath(cfgDir)
		env.botLockPath = broker.DefaultBotLockPath(cfgDir)
		t.Cleanup(startSrv(env.botSockPath, env.botLockPath, true))
	}
	return env
}

func makeShortBrokerTestDir(t *testing.T) string {
	t.Helper()
	if goruntime.GOOS == "windows" {
		t.Skip("runtime-broker UDS tests require Unix")
	}
	dir, err := os.MkdirTemp("/tmp", "hcb-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func joinLiveSegments(segs []protocol.LiveSegment) string {
	var b strings.Builder
	for _, s := range segs {
		b.WriteString(s.Markdown)
	}
	return b.String()
}

func TestClaudeBrokerMidTurnHotReloadSnapshotAndControlRequestReplayDedup(t *testing.T) {
	gateDir := makeShortBrokerTestDir(t)
	gateFile := filepath.Join(gateDir, "release-after-detach")
	stdinLog := filepath.Join(gateDir, "stdin.log")

	// Fake Claude script:
	// - "HOLD_MIDTURN": emits partial text_delta "Part1-", waits for gateFile, emits "Part2!" + result.
	// - "HOLD_APPROVAL": emits control_request(req-hot-1), logs every stdin line, allows when control_response allow arrives.
	// - "ANSWERED_THEN_HOLD": emits control_request(req-answered-1), waits for control_response, emits "AfterAllow-", waits for gateFile, emits "Finished!" + result.
	script := `
echo '{"type":"system","subtype":"init","session_id":"fake","model":"claude-sonnet-4-6","slash_commands":["/help"]}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + stdinLog + `"
  case "$line" in
    *"HOLD_MIDTURN"*)
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Part1-"}}}'
      while [ ! -f "` + gateFile + `" ]; do sleep 0.05; done
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Part2!"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_stop"}}'
      echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
      ;;
    *"HOLD_APPROVAL"*)
      echo '{"type":"control_request","request_id":"req-hot-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo ok"}}}'
      IFS= read -r resp || exit 0
      printf '%s\n' "$resp" >> "` + stdinLog + `"
      case "$resp" in
        *'"behavior":"allow"'*)
          echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
          echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"ApprovedAcrossRestart"}}}'
          echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
          ;;
        *)
          echo '{"type":"result","subtype":"error","is_error":true,"result":"unexpected deny"}'
          ;;
      esac
      ;;
    *"ANSWERED_THEN_HOLD"*)
      echo '{"type":"control_request","request_id":"req-answered-1","request":{"subtype":"can_use_tool","tool_name":"Write","input":{"file_path":"/tmp/a"}}}'
      IFS= read -r resp || exit 0
      printf '%s\n' "$resp" >> "` + stdinLog + `"
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"AfterAllow-"}}}'
      while [ ! -f "` + gateFile + `" ]; do sleep 0.05; done
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Finished!"}}}'
      echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
      ;;
  esac
done
`
	env := startClaudeBrokerTestEnv(t, script, false)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// --- Scenario 1: Mid-turn hot-reload with ActiveTurnSnapshot restore ---
	var live1Mu sync.Mutex
	var live1Text string
	drv1 := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr1 := NewManager(env.cfg, nil, []Driver{drv1}, ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			live1Mu.Lock()
			if txt := joinLiveSegments(ev.LiveSegments); txt != "" {
				live1Text = txt
			}
			live1Mu.Unlock()
		},
	})
	mgr1.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})

	sid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "claude", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession: %v", rpcErr)
	}
	if rpcErr := mgr1.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "HOLD_MIDTURN"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(HOLD_MIDTURN): %v", rpcErr)
	}

	// Wait until Part1- is projected in mgr1.
	waitCondition(t, 5*time.Second, func() bool {
		live1Mu.Lock()
		defer live1Mu.Unlock()
		return strings.Contains(live1Text, "Part1-")
	}, "Part1- streaming projection in mgr1")

	// Detach mgr1 mid-turn (must NOT kill broker-hosted claude process!).
	mgr1.Detach()

	st, err := broker.QueryStatus(ctx, env.sockPath)
	if err != nil || len(st.Procs) != 1 || st.Procs[0].ProcID != broker.ProcIDForSession("claude", sid) {
		t.Fatalf("expected live broker claude proc after Detach, got err=%v procs=%+v", err, st)
	}

	// Release Part2! while detached so it buffers in broker while no controller is connected.
	if err := os.WriteFile(gateFile, []byte("go"), 0o600); err != nil {
		t.Fatal(err)
	}
	waitCondition(t, 5*time.Second, func() bool {
		curSt, qErr := broker.QueryStatus(ctx, env.sockPath)
		return qErr == nil && len(curSt.Procs) == 1 && curSt.Procs[0].BufferEndSeq >= 5
	}, "Part2! and result buffered in broker while detached")

	// Reattach mgr2 -> ActiveTurnSnapshot restored + Part2! + result replayed cleanly without duplicating Part1-!
	var live2Mu sync.Mutex
	var live2Final string
	int2Ch := make(chan protocol.PendingInteraction, 4)
	turn2Done := make(chan error, 4)
	drv2 := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr2 := NewManager(env.cfg, nil, []Driver{drv2}, ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			live2Mu.Lock()
			if txt := joinLiveSegments(ev.LiveSegments); txt != "" {
				live2Final = txt
			}
			live2Mu.Unlock()
		},
		OnInteractionRequested: func(_ context.Context, ev protocol.InteractionRequestedEvent) {
			int2Ch <- ev.PendingInteraction
		},
		OnTurnFinished: func(_ context.Context, _, finishedSID string, err error) {
			if finishedSID == sid {
				turn2Done <- err
			}
		},
	})
	mgr2.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	defer mgr2.Shutdown(context.Background())

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}
	if !mgr2.HasLiveSession("claude", sid) {
		t.Fatalf("expected reattached claude session %q in mgr2", sid)
	}
	mgr2.ReplayBuffered(ctx)

	select {
	case turnErr := <-turn2Done:
		if turnErr != nil {
			t.Fatalf("reattached turn finished with error: %v", turnErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for reattached claude turn to finish")
	}

	gotFinal := mgr2.LastCompletedMarkdown("claude", sid)
	if gotFinal == "" {
		live2Mu.Lock()
		gotFinal = live2Final
		live2Mu.Unlock()
	}
	if gotFinal != "Part1-Part2!" {
		t.Fatalf("reattached merged markdown = %q, want %q (no duplicate Part1-)", gotFinal, "Part1-Part2!")
	}

	// --- Scenario 2: Pending control_request survives Detach without spurious deny, replays ONCE ---
	_ = os.Remove(gateFile)
	if rpcErr := mgr2.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "HOLD_APPROVAL"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(HOLD_APPROVAL): %v", rpcErr)
	}
	var firstItem protocol.PendingInteraction
	select {
	case firstItem = <-int2Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for control_request interaction in mgr2")
	}

	// Detach mgr2 while approval is pending — MUST NOT write control_response deny!
	mgr2.Detach()

	var int3Mu sync.Mutex
	var int3Items []protocol.PendingInteraction
	int3Ch := make(chan protocol.PendingInteraction, 4)
	turn3Done := make(chan error, 4)
	drv3 := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr3 := NewManager(env.cfg, nil, []Driver{drv3}, ManagerCallbacks{
		OnInteractionRequested: func(_ context.Context, ev protocol.InteractionRequestedEvent) {
			int3Mu.Lock()
			int3Items = append(int3Items, ev.PendingInteraction)
			int3Mu.Unlock()
			int3Ch <- ev.PendingInteraction
		},
		OnTurnFinished: func(_ context.Context, _, finishedSID string, err error) {
			if finishedSID == sid {
				turn3Done <- err
			}
		},
	})
	mgr3.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	defer mgr3.Shutdown(context.Background())

	if err := mgr3.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr3.AttachExisting: %v", err)
	}
	mgr3.ReplayBuffered(ctx)

	var replayedItem protocol.PendingInteraction
	select {
	case replayedItem = <-int3Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for replayed pending control_request in mgr3")
	}

	int3Mu.Lock()
	count := len(int3Items)
	int3Mu.Unlock()
	if count != 1 {
		t.Fatalf("expected exactly 1 replayed interaction, got %d", count)
	}
	if replayedItem.InteractionID != firstItem.InteractionID {
		t.Fatalf("replayed InteractionID = %q, want deterministic %q", replayedItem.InteractionID, firstItem.InteractionID)
	}

	// Verify no spurious deny was written during mgr2.Detach().
	if logged, _ := os.ReadFile(stdinLog); strings.Contains(string(logged), `"behavior":"deny"`) {
		t.Fatalf("mgr2.Detach() wrote spurious deny control_response:\n%s", string(logged))
	}

	// Approve on mgr3 -> turn finishes cleanly!
	if rpcErr := mgr3.RespondInteraction(ctx, "claude", sid, InteractionResponse{
		InteractionID: replayedItem.InteractionID,
		Decision:      "allow_once",
	}); rpcErr != nil {
		t.Fatalf("mgr3.RespondInteraction: %v", rpcErr)
	}
	select {
	case turnErr := <-turn3Done:
		if turnErr != nil {
			t.Fatalf("approved turn after restart failed: %v", turnErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for approved turn to finish")
	}

	// --- Scenario 3: Already-answered control_request is NEVER re-dispatched after restart ---
	if rpcErr := mgr3.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "ANSWERED_THEN_HOLD"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(ANSWERED_THEN_HOLD): %v", rpcErr)
	}
	var ansItem protocol.PendingInteraction
	select {
	case ansItem = <-int3Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for req-answered-1")
	}
	if rpcErr := mgr3.RespondInteraction(ctx, "claude", sid, InteractionResponse{
		InteractionID: ansItem.InteractionID,
		Decision:      "allow_once",
	}); rpcErr != nil {
		t.Fatalf("RespondInteraction(req-answered-1): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		ov, ok := mgr3.OverlaySummary("claude", sid)
		return ok && ov.PendingInteractionCount == 0
	}, "req-answered-1 cleared before detach")

	// Wait until AfterAllow- streams (confirming broker processed control_response stdin).
	waitCondition(t, 5*time.Second, func() bool {
		live, _ := mgr3.GetSessionLiveState(ctx, "claude", sid, env.projDir, false)
		return live != nil && strings.Contains(joinLiveSegments(live.LiveSegments), "AfterAllow-")
	}, "AfterAllow- streamed after control_response")

	mgr3.Detach()

	var dupInteractionCount int
	var dupMu sync.Mutex
	turn4Done := make(chan error, 4)
	drv4 := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr4 := NewManager(env.cfg, nil, []Driver{drv4}, ManagerCallbacks{
		OnInteractionRequested: func(_ context.Context, _ protocol.InteractionRequestedEvent) {
			dupMu.Lock()
			dupInteractionCount++
			dupMu.Unlock()
		},
		OnTurnFinished: func(_ context.Context, _, finishedSID string, err error) {
			if finishedSID == sid {
				turn4Done <- err
			}
		},
	})
	mgr4.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	defer mgr4.Shutdown(context.Background())

	if err := mgr4.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr4.AttachExisting: %v", err)
	}
	mgr4.ReplayBuffered(ctx)

	if err := os.WriteFile(gateFile, []byte("go2"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case turnErr := <-turn4Done:
		if turnErr != nil {
			t.Fatalf("scenario 3 turn failed: %v", turnErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for scenario 3 turn completion")
	}

	dupMu.Lock()
	gotDup := dupInteractionCount
	dupMu.Unlock()
	if gotDup != 0 {
		t.Fatalf("already-answered control_request was re-dispatched %d time(s) after restart", gotDup)
	}
}

func TestClaudeBrokerBotModeTombstoneAndRecycleIdle(t *testing.T) {
	gateDir := makeShortBrokerTestDir(t)
	exitGate := filepath.Join(gateDir, "exit-now")
	argsLog := filepath.Join(gateDir, "args.log")
	sockDump := filepath.Join(gateDir, "bot-sock.txt")

	script := `
printf '%s\n' "$*" >> "` + argsLog + `"
printf '%s\n' "$HYDRA_SOCK" > "` + sockDump + `"
echo '{"type":"system","subtype":"init","session_id":"bot-s"}'
while IFS= read -r line; do
  case "$line" in
    *"EXIT_WHEN_GATED"*)
      while [ ! -f "` + exitGate + `" ]; do sleep 0.05; done
      exit 7
      ;;
    *)
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"BotOK"}}}'
      echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
      ;;
  esac
done
`
	env := startClaudeBrokerTestEnv(t, script, true)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. Fail-closed check: UseBotBroker=true with only human broker provider configured MUST fail.
	t.Run("missing_bot_provider_fails_closed", func(t *testing.T) {
		humanCalled := false
		drv := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
		defer func() { _ = drv.Shutdown(context.Background()) }()
		drv.SetBrokerProvider(func(context.Context) (*broker.Client, error) {
			humanCalled = true
			return nil, fmt.Errorf("human broker must not be used for bot session")
		}, nil, nil)
		snap, err := drv.OpenSession(ctx, OpenSessionRequest{
			AgentType:    "claude",
			ProjectPath:  env.projDir,
			CreateNew:    true,
			UseBotBroker: true,
			Policy:       env.cfg.CLIPolicies["claude"],
		})
		if err != nil {
			t.Fatalf("OpenSession: %v", err)
		}
		if err := drv.SendPrompt(ctx, snap.SessionID, PromptInput{Text: "hi"}, nil, env.cfg.CLIPolicies["claude"]); err == nil {
			t.Fatalf("expected SendPrompt with UseBotBroker=true and nil bot provider to fail closed")
		}
		if humanCalled {
			t.Fatalf("bot session fell back to human brokerEnsureFn")
		}
	})

	// 2. BotMode routes exclusively to Bot Broker (run.sock) and supports RecycleIdle + --resume respawn.
	turnDone := make(chan error, 4)
	drv1 := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr1 := NewManager(env.cfg, nil, []Driver{drv1}, ManagerCallbacks{
		OnTurnFinished: func(_ context.Context, _, _ string, err error) {
			turnDone <- err
		},
	})
	mgr1.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	mgr1.SetBotBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.botSockPath,
		LockPath:   env.botLockPath,
		BotMode:    true,
	})

	sid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "claude", env.projDir, ConfigPatch{UseBotBroker: true})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession(bot): %v", rpcErr)
	}
	if rpcErr := mgr1.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "hello bot"}, ConfigPatch{UseBotBroker: true}); rpcErr != nil {
		t.Fatalf("SendPrompt(bot): %v", rpcErr)
	}
	select {
	case err := <-turnDone:
		if err != nil {
			t.Fatalf("bot turn failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for bot turn")
	}

	// Verify proc lives on Bot Broker (0 procs on human broker, 1 on bot broker) with run.sock!
	hSt, err := broker.QueryStatus(ctx, env.sockPath)
	if err != nil || len(hSt.Procs) != 0 {
		t.Fatalf("expected 0 procs on human broker, got err=%v procs=%+v", err, hSt)
	}
	bSt, err := broker.QueryStatus(ctx, env.botSockPath)
	if err != nil || len(bSt.Procs) != 1 || bSt.Procs[0].ProcID != broker.ProcIDForSession("claude", sid) {
		t.Fatalf("expected 1 claude proc on bot broker, got err=%v procs=%+v", err, bSt)
	}
	gotSock, _ := os.ReadFile(sockDump)
	if strings.TrimSpace(string(gotSock)) != broker.DefaultRunSocketPath(env.cfgDir) {
		t.Fatalf("bot claude HYDRA_SOCK = %q, want %q", strings.TrimSpace(string(gotSock)), broker.DefaultRunSocketPath(env.cfgDir))
	}

	// RecycleIdle kills the idle broker proc via KillProc; next prompt respawns with --resume=<sessionID>.
	recycled, active := drv1.RecycleIdle(ctx)
	if !recycled || active != 0 {
		t.Fatalf("RecycleIdle = (%v, %d), want (true, 0)", recycled, active)
	}
	bSt, err = broker.QueryStatus(ctx, env.botSockPath)
	if err != nil || len(bSt.Procs) != 0 {
		t.Fatalf("expected 0 procs on bot broker after RecycleIdle, got err=%v procs=%+v", err, bSt)
	}

	if rpcErr := mgr1.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "EXIT_WHEN_GATED"}, ConfigPatch{UseBotBroker: true}); rpcErr != nil {
		t.Fatalf("SendPrompt(EXIT_WHEN_GATED): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		raw, _ := os.ReadFile(argsLog)
		return strings.Contains(string(raw), "--resume="+sid)
	}, "respawned broker claude proc with --resume")

	// 3. ExitedTombstone: detach mgr1, let claude process exit with code 7, reattach drv2.
	mgr1.Detach()
	if err := os.WriteFile(exitGate, []byte("die"), 0o600); err != nil {
		t.Fatal(err)
	}
	waitCondition(t, 5*time.Second, func() bool {
		cur, qErr := broker.QueryStatus(ctx, env.botSockPath)
		return qErr == nil && len(cur.Procs) == 0
	}, "bot claude proc exited into tombstone while detached")

	var (
		tombMu         sync.Mutex
		tombTurnDone   []protocol.TurnOutcome
		tombProcExited []string
	)
	drv2 := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	drv2.SetCallbacks(DriverCallbacks{
		OnTurnFinished: func(_ SessionKey, out protocol.TurnOutcome) {
			tombMu.Lock()
			tombTurnDone = append(tombTurnDone, out)
			tombMu.Unlock()
		},
		OnProcessExited: func(_ string, sids []string, _ error) {
			tombMu.Lock()
			tombProcExited = append(tombProcExited, sids...)
			tombMu.Unlock()
		},
	})
	defer func() { _ = drv2.Shutdown(context.Background()) }()

	botClient, welcome, err := broker.Dial(ctx, env.botSockPath, broker.ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial bot broker: %v", err)
	}
	defer func() { _ = botClient.Close() }()

	if len(welcome.ExitedTombstones) != 1 {
		t.Fatalf("expected 1 ExitedTombstone in welcome, got %+v", welcome.ExitedTombstones)
	}
	drv2.mu.Lock()
	drv2.sessions[sid] = &claudeSession{
		sessionID:        sid,
		projectPath:      env.projDir,
		hasStartedOnDisk: false,
		turnActive:       true,
		turnID:           "t-dead",
		pending:          make(map[string]*claudePendingInteraction),
	}
	drv2.mu.Unlock()

	_ = drv2.AttachFromBotBroker(botClient, welcome.Procs, welcome.ExitedTombstones)
	if err := drv2.ReplayFromBroker(ctx, botClient); err != nil {
		t.Fatalf("ReplayFromBroker(tombstone): %v", err)
	}

	drv2.mu.Lock()
	sessAfter := drv2.sessions[sid]
	startedOnDisk := sessAfter != nil && sessAfter.hasStartedOnDisk
	stillActive := sessAfter != nil && sessAfter.turnActive
	drv2.mu.Unlock()
	if !startedOnDisk || stillActive {
		t.Fatalf("after tombstone replay: hasStartedOnDisk=%v turnActive=%v, want true/false", startedOnDisk, stillActive)
	}
	tombMu.Lock()
	gotTurns := len(tombTurnDone)
	gotExited := append([]string(nil), tombProcExited...)
	tombMu.Unlock()
	if gotTurns != 1 || tombTurnDone[0].State != "error" {
		t.Fatalf("expected 1 error TurnOutcome from tombstone, got %+v", tombTurnDone)
	}
	if len(gotExited) != 1 || gotExited[0] != sid {
		t.Fatalf("expected OnProcessExited([%s]), got %v", sid, gotExited)
	}
}

func TestClaudeBrokerUpdateConfigCancelTurnAndCloseSession(t *testing.T) {
	gateDir := makeShortBrokerTestDir(t)
	argsLog := filepath.Join(gateDir, "args.log")

	// Fake Claude script:
	// - "STUCK_CANCEL": ignores interrupt so CancelTurn Step 2 falls back to broker KillProc.
	// - default: completes immediately.
	script := `
printf '%s\n' "$*" >> "` + argsLog + `"
echo '{"type":"system","subtype":"init","session_id":"cfg-s"}'
while IFS= read -r line; do
  case "$line" in
    *"STUCK_CANCEL"*)
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Working"}}}'
      while sleep 1; do :; done
      ;;
    *)
      echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
      ;;
  esac
done
`
	env := startClaudeBrokerTestEnv(t, script, false)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	turnFinished := make(chan error, 8)
	drv := NewClaudeDriver(ClaudeDriverOptions{
		DefaultBinary: env.fakeBin,
		CancelGrace:   120 * time.Millisecond,
	})
	mgr := NewManager(env.cfg, nil, []Driver{drv}, ManagerCallbacks{
		OnTurnFinished: func(_ context.Context, _, _ string, err error) {
			turnFinished <- err
		},
	})
	mgr.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	defer mgr.Shutdown(context.Background())

	sid, _, rpcErr := mgr.OpenNewEmptySession(ctx, "claude", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession: %v", rpcErr)
	}
	if rpcErr := mgr.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "first"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(first): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		return !mgr.IsSessionBusy("claude", sid)
	}, "first turn completed")

	// UpdateConfig changes effort on an idle broker-backed session -> kills idle broker proc.
	highEffort := "high"
	if _, rpcErr := mgr.SetSessionConfig(ctx, "claude", sid, env.projDir, ConfigPatch{Effort: &highEffort}); rpcErr != nil {
		t.Fatalf("SetSessionConfig: %v", rpcErr)
	}
	st, err := broker.QueryStatus(ctx, env.sockPath)
	if err != nil || len(st.Procs) != 0 {
		t.Fatalf("expected 0 broker procs after UpdateConfig on idle claude session, got err=%v procs=%+v", err, st)
	}

	// Next prompt respawns with --resume=<sid> and --effort=high, then CancelTurn Step 2 kills broker proc cleanly.
	if rpcErr := mgr.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "STUCK_CANCEL"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(STUCK_CANCEL): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		raw, _ := os.ReadFile(argsLog)
		return strings.Contains(string(raw), "--resume="+sid) && strings.Contains(string(raw), "--effort=high")
	}, "respawned with --resume and --effort=high")

	if rpcErr := mgr.CancelTurn(ctx, "claude", sid); rpcErr != nil {
		t.Fatalf("CancelTurn: %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		cur, qErr := broker.QueryStatus(ctx, env.sockPath)
		return qErr == nil && len(cur.Procs) == 0
	}, "broker proc killed by CancelTurn Step 2 fallback")
	waitCondition(t, 5*time.Second, func() bool {
		return !mgr.IsSessionBusy("claude", sid)
	}, "cancelled turn settled")

	// Next prompt still resumes cleanly after hard cancel, and CloseSession terminates broker proc.
	if rpcErr := mgr.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "after-cancel"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(after-cancel): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		return !mgr.IsSessionBusy("claude", sid)
	}, "post-cancel turn completed")

	mgr.CloseSession(ctx, "claude", sid)
	st, err = broker.QueryStatus(ctx, env.sockPath)
	if err != nil || len(st.Procs) != 0 {
		t.Fatalf("expected 0 broker procs after CloseSession, got err=%v procs=%+v", err, st)
	}
	if len(turnFinished) < 3 {
		t.Fatalf("expected at least 3 completed/cancelled turn notifications, got %d", len(turnFinished))
	}
}

func TestClaudeBrokerPermissionModesEndToEnd(t *testing.T) {
	gateDir := makeShortBrokerTestDir(t)
	argsLog := filepath.Join(gateDir, "args.log")

	script := `
printf '%s\n' "$*" >> "` + argsLog + `"
echo '{"type":"system","subtype":"init","session_id":"perm-s"}'
while IFS= read -r _; do
  echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
done
`
	env := startClaudeBrokerTestEnv(t, script, false)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	drv := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr := NewManager(env.cfg, nil, []Driver{drv}, ManagerCallbacks{})
	mgr.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	defer mgr.Shutdown(context.Background())

	wsMode := protocol.PermissionModeWorkspaceWrite
	sidWS, _, rpcErr := mgr.OpenNewEmptySession(ctx, "claude", env.projDir, ConfigPatch{PermissionMode: &wsMode})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession(workspace-write): %v", rpcErr)
	}
	if rpcErr := mgr.SendPrompt(ctx, "claude", sidWS, env.projDir, PromptInput{Text: "hi ws"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(workspace-write): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		return !mgr.IsSessionBusy("claude", sidWS)
	}, "workspace-write turn completed")

	roMode := protocol.PermissionModeReadOnly
	sidRO, _, rpcErr := mgr.OpenNewEmptySession(ctx, "claude", env.projDir, ConfigPatch{PermissionMode: &roMode})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession(read-only): %v", rpcErr)
	}
	if rpcErr := mgr.SendPrompt(ctx, "claude", sidRO, env.projDir, PromptInput{Text: "hi ro"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(read-only): %v", rpcErr)
	}
	waitCondition(t, 5*time.Second, func() bool {
		return !mgr.IsSessionBusy("claude", sidRO)
	}, "read-only turn completed")

	rawArgs, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatalf("read args log: %v", err)
	}
	if !strings.Contains(string(rawArgs), "--permission-mode=acceptEdits") {
		t.Fatalf("expected --permission-mode=acceptEdits for workspace-write, got:\n%s", string(rawArgs))
	}
	if !strings.Contains(string(rawArgs), "--permission-mode=plan") {
		t.Fatalf("expected --permission-mode=plan for read-only, got:\n%s", string(rawArgs))
	}
}

func TestClaudeBrokerBotModeFailsClosedWithoutClaudeCapability(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("unix domain socket runtime broker tests are unix-only")
	}
	projDir := makeShortBrokerTestDir(t)
	localSpawnMarker := filepath.Join(projDir, "local-spawned")
	fakeBin := writeFakeClaudeScript(t, projDir, `
touch "`+localSpawnMarker+`"
echo '{"type":"result","subtype":"success","is_error":false}'
`)

	sock := makeShortBrokerTestSock(t, "legacy-bot.sock")
	startMockLegacyBroker(t, sock, func(m *mockLegacyBroker) {
		m.capabilities = []string{broker.CapabilityAgySSHConnectionEnv, broker.CapabilitySyncSpawnEnv}
	})
	client, _, err := broker.Dial(context.Background(), sock, broker.ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial legacy mock broker: %v", err)
	}
	defer func() { _ = client.Close() }()

	drv := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: fakeBin})
	defer func() { _ = drv.Shutdown(context.Background()) }()
	drv.SetBotBrokerProvider(
		func(context.Context) (*broker.Client, error) { return client, nil },
		func(string, brokerProcConn) {},
		func(string, brokerProcConn) {},
	)

	policy := config.CLIPolicy{BinaryPath: fakeBin}
	snap, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:    "claude",
		ProjectPath:  projDir,
		CreateNew:    true,
		UseBotBroker: true,
		Policy:       policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	err = drv.SendPrompt(context.Background(), snap.SessionID, PromptInput{Text: "must fail closed"}, nil, policy)
	if !errors.Is(err, broker.ErrUnsupportedCapability) {
		t.Fatalf("expected ErrUnsupportedCapability for UseBotBroker=true on legacy broker, got %v", err)
	}
	if _, statErr := os.Stat(localSpawnMarker); statErr == nil {
		t.Fatalf("bot session escaped isolation by falling back to direct local exec.Cmd")
	}
}

func TestClaudeBrokerImmediateStartupExitDoesNotStickTurnActive(t *testing.T) {
	gateDir := makeShortBrokerTestDir(t)
	failOnceMarker := filepath.Join(gateDir, "failed-once")

	// First spawn crashes immediately during startup with stderr + non-zero exit;
	// second spawn stays alive and completes turns normally.
	script := `
if [ ! -f "` + failOnceMarker + `" ]; then
  touch "` + failOnceMarker + `"
  echo "fatal startup crash reason" >&2
  exit 42
fi
echo '{"type":"system","subtype":"init","session_id":"recover-s"}'
while IFS= read -r _; do
  echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
  echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"RecoveredOK"}}}'
  echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
done
`
	env := startClaudeBrokerTestEnv(t, script, false)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	firstFinished := make(chan error, 4)
	recoveryFinished := make(chan error, 4)
	var inRecovery atomic.Bool
	var recoveredTextSeen atomic.Bool

	drv := NewClaudeDriver(ClaudeDriverOptions{DefaultBinary: env.fakeBin})
	mgr := NewManager(env.cfg, nil, []Driver{drv}, ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if strings.Contains(joinLiveSegments(ev.LiveSegments), "RecoveredOK") {
				recoveredTextSeen.Store(true)
			}
		},
		OnTurnFinished: func(_ context.Context, _, _ string, err error) {
			if inRecovery.Load() {
				recoveryFinished <- err
			} else {
				firstFinished <- err
			}
		},
	})
	mgr.SetBrokerConfig(broker.SpawnOptions{
		ConfigDir:  env.cfgDir,
		SocketPath: env.sockPath,
		LockPath:   env.lockPath,
	})
	defer mgr.Shutdown(context.Background())

	sid, _, rpcErr := mgr.OpenNewEmptySession(ctx, "claude", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession: %v", rpcErr)
	}

	// First SendPrompt either fails synchronously (if OnProcExited beat SendPrompt's lock)
	// or finishes asynchronously via OnTurnFinished(error) — either way it must NEVER hang
	// with sess.turnActive stuck true!
	firstRPCErr := mgr.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "boom"}, ConfigPatch{})
	if firstRPCErr == nil {
		select {
		case err := <-firstFinished:
			if err == nil {
				t.Fatalf("expected non-nil turn error after immediate startup crash")
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for immediate startup crash to settle (sess.turnActive stuck!)")
		}
	}

	waitCondition(t, 5*time.Second, func() bool {
		return !mgr.IsSessionBusy("claude", sid)
	}, "session not stuck busy after immediate startup crash")

	// Switch to recovery channel before sending the second prompt so any buffered
	// turn-1 failure cannot pollute the recovery turn assertion.
	inRecovery.Store(true)

	// Subsequent SendPrompt must succeed cleanly!
	if rpcErr := mgr.SendPrompt(ctx, "claude", sid, env.projDir, PromptInput{Text: "recover"}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("second SendPrompt after startup crash failed: %v", rpcErr)
	}

	// If firstRPCErr != nil raced with handleTurnFinished releasing m.mu before
	// invoking OnTurnFinished, at most one stale turn-1 error may arrive before
	// RecoveredOK streams; any error after RecoveredOK or second error fails.
	staleSkipped := false
	deadline := time.After(5 * time.Second)
	for {
		select {
		case err := <-recoveryFinished:
			if err == nil {
				waitCondition(t, 2*time.Second, func() bool {
					return recoveredTextSeen.Load()
				}, "recovery turn streamed RecoveredOK")
				return
			}
			if firstRPCErr != nil && !staleSkipped && !recoveredTextSeen.Load() {
				staleSkipped = true
				continue
			}
			t.Fatalf("recovery turn failed: %v", err)
		case <-deadline:
			t.Fatalf("timed out waiting for recovery turn")
		}
	}
}

func TestClaudeBrokerConnInstanceIDFencing(t *testing.T) {
	conn := newClaudeBrokerConn(nil, "claude:s-fence", false, "", nil, nil)
	conn.SetMinBrokerInstanceID(5)

	// Before EnsureProc binds concrete instance_id:
	// - stale exits from retired instances (<= 5) must be ignored
	// - immediate startup crashes of newer instances (> 5) must be accepted
	// - legacy broker events omitting instance_id (0) remain accepted
	if conn.MatchesExitInstance(4) {
		t.Fatalf("expected stale instance 4 (<= min 5) to be rejected")
	}
	if conn.MatchesExitInstance(5) {
		t.Fatalf("expected stale instance 5 (<= min 5) to be rejected")
	}
	if !conn.MatchesExitInstance(6) {
		t.Fatalf("expected newer instance 6 (> min 5) to be accepted before bind")
	}
	if !conn.MatchesExitInstance(0) {
		t.Fatalf("expected legacy instance 0 to remain accepted")
	}

	// After EnsureProc binds concrete instance_id=6: only exact match (or legacy 0) passes.
	conn.SetBrokerInstanceID(6)
	if conn.MatchesExitInstance(5) {
		t.Fatalf("expected stale instance 5 to be rejected after binding to 6")
	}
	if conn.MatchesExitInstance(7) {
		t.Fatalf("expected unrelated instance 7 to be rejected after binding to 6")
	}
	if !conn.MatchesExitInstance(6) {
		t.Fatalf("expected bound instance 6 to be accepted")
	}
	if !conn.MatchesExitInstance(0) {
		t.Fatalf("expected legacy instance 0 to remain accepted after bind")
	}
}
