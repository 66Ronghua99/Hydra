package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestBrokerJSONRPCConnReentrantCloseFromOnExitDoesNotDeadlock(t *testing.T) {
	exitCalled := make(chan struct{}, 1)
	conn := newBrokerJSONRPCConn(context.Background(), &broker.Client{}, "agy:", "", 10, rpcHandlers{
		OnExit: func(c *jsonrpcConn, _ error) {
			// Re-entrant Close() from OnExit must return immediately without deadlocking.
			_ = c.Close(context.Background())
			exitCalled <- struct{}{}
		},
	})
	if got := conn.NextID(); got != 11 {
		t.Fatalf("expected NextID() == 11 with floor 10, got %d", got)
	}
	conn.TriggerRemoteExit(fmt.Errorf("simulated remote exit"))
	select {
	case <-exitCalled:
	case <-time.After(2 * time.Second):
		t.Fatalf("re-entrant Close() inside OnExit deadlocked")
	}
}

func TestBrokerReattachHoldWindowDoesNotAutoAckUnreplayedFrames(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	release1 := filepath.Join(env.projDir, "release1.flag")
	done1 := filepath.Join(env.projDir, "done1.flag")
	burstRelease := filepath.Join(env.projDir, "burst-release.flag")
	burstDone := filepath.Join(env.projDir, "burst-done.flag")
	finishRelease := filepath.Join(env.projDir, "finish-release.flag")

	mgr1 := env.newManager(ManagerCallbacks{})
	sid1, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession sid1: %v", rpcErr)
	}
	sid2, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession sid2: %v", rpcErr)
	}

	if rpcErr := mgr1.SendPrompt(ctx, "agy", sid1, env.projDir, PromptInput{
		Text: "wait:" + release1 + "|" + done1,
	}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt sid1: %v", rpcErr)
	}
	if rpcErr := mgr1.SendPrompt(ctx, "agy", sid2, env.projDir, PromptInput{
		Text: fmt.Sprintf("holdburst:%s|%s|%s|40", burstRelease, burstDone, finishRelease),
	}, ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt sid2: %v", rpcErr)
	}

	// Wait until sid1's initial chunk arrives, then detach mgr1.
	waitCondition(t, 5*time.Second, func() bool {
		st, _ := mgr1.GetSessionLiveState(ctx, "agy", sid1, env.projDir, false)
		return st != nil && strings.Contains(liveStateMarkdown(st), "part1-")
	}, "sid1 part1- before detach")

	mgr1.Detach()

	// Complete sid1 while disconnected so its buffered chunk ("part2") and critical
	// session/prompt response sit unacked in the broker buffer.
	if err := os.WriteFile(release1, []byte("go"), 0o600); err != nil {
		t.Fatalf("write release1: %v", err)
	}
	waitFileExists(t, done1, 5*time.Second)

	// Start mgr2 and call AttachExisting (entering the hold window).
	finished := make(map[string]bool)
	streamed := make(map[string]string)
	var finMu sync.Mutex
	mgr2 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if md := liveEventMarkdown(ev); md != "" {
				finMu.Lock()
				streamed[ev.SessionID] = md
				finMu.Unlock()
			}
		},
		OnTurnFinished: func(_ context.Context, agentType, sessionID string, err error) {
			if err != nil {
				t.Errorf("unexpected turn error for %s/%s: %v", agentType, sessionID, err)
			}
			finMu.Lock()
			finished[sessionID] = true
			finMu.Unlock()
		},
	})
	defer mgr2.Shutdown(context.Background())

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}

	// While mgr2 is holding procID (BEFORE ReplayBuffered), trigger 40 live stdout
	// frames (> ackFlushBatchCount=32) and sleep 150ms (> ackFlushInterval=50ms).
	// Auto-ack used to evict sid1's unreplayed chunk + critical response here.
	if err := os.WriteFile(burstRelease, []byte("burst"), 0o600); err != nil {
		t.Fatalf("write burstRelease: %v", err)
	}
	waitFileExists(t, burstDone, 5*time.Second)
	time.Sleep(150 * time.Millisecond)

	// Now replay buffered frames and drain held live frames.
	mgr2.ReplayBuffered(ctx)

	// sid1's disconnected buffered chunk AND critical turn completion must both survive.
	waitCondition(t, 5*time.Second, func() bool {
		finMu.Lock()
		ok := finished[sid1]
		finMu.Unlock()
		return ok
	}, "sid1 critical turn completion replayed after hold window")

	finMu.Lock()
	got1 := streamed[sid1]
	finMu.Unlock()
	if !strings.Contains(got1, "part2") {
		t.Fatalf("expected sid1 buffered chunk part2 to survive hold window, got %q", got1)
	}

	// Verify all 40 held live burst chunks arrived in sid2's live state BEFORE releasing
	// finishRelease (which resets streamingBuf on turn completion).
	waitCondition(t, 5*time.Second, func() bool {
		st2, _ := mgr2.GetSessionLiveState(ctx, "agy", sid2, env.projDir, false)
		return st2 != nil && strings.Contains(liveStateMarkdown(st2), "b0-") && strings.Contains(liveStateMarkdown(st2), "b39-")
	}, "sid2 live burst chunks b0-..b39- in live state")

	// Now complete sid2 cleanly.
	if err := os.WriteFile(finishRelease, []byte("finish"), 0o600); err != nil {
		t.Fatalf("write finishRelease: %v", err)
	}
	waitCondition(t, 5*time.Second, func() bool {
		finMu.Lock()
		ok := finished[sid2]
		finMu.Unlock()
		return ok
	}, "sid2 completion after hold window")
}

func TestBrokerReplaySkipsAlreadyAnsweredServerRequests(t *testing.T) {
	t.Run("acp", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		decisionLog := filepath.Join(env.projDir, "acp-decision.json")
		permSentMarker := filepath.Join(env.projDir, "acp-perm-sent.flag")

		// Dial broker directly with ManualAck=true so the server-initiated request
		// remains in the ring buffer (unacked) even after we answer it on stdin.
		stdoutCh := make(chan string, 64)
		client1, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{
			ManualAck: true,
			OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
				stdoutCh <- string(line)
			},
		})
		if err != nil {
			t.Fatalf("broker.Dial: %v", err)
		}

		procID := broker.ProcID("agy", "")
		if _, err := client1.EnsureProc(ctx, broker.EnsureProcRequest{
			ProcID:    procID,
			AgentType: "agy",
		}); err != nil {
			t.Fatalf("EnsureProc: %v", err)
		}

		// Initialize + create session.
		if err := client1.SendStdin(procID, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}`)); err != nil {
			t.Fatalf("SendStdin initialize: %v", err)
		}
		waitStdoutContains(t, stdoutCh, `"protocolVersion":1`, 5*time.Second)
		if err := client1.SetInitResult(procID, json.RawMessage(`{"protocolVersion":1}`)); err != nil {
			t.Fatalf("SetInitResult: %v", err)
		}
		if err := client1.SendStdin(procID, []byte(`{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp"}}`)); err != nil {
			t.Fatalf("SendStdin session/new: %v", err)
		}
		waitStdoutContains(t, stdoutCh, `"acp-broker-sess-1"`, 5*time.Second)
		if err := client1.UpsertSession(procID, "acp-broker-sess-1", json.RawMessage(`{"session_id":"acp-broker-sess-1","project_path":"/tmp","active_turn":true,"turn_id":"t-1","prompt_rpc_id":3,"config":{"runtime_active":true}}`)); err != nil {
			t.Fatalf("UpsertSession: %v", err)
		}

		// Trigger permission request, wait for it, then answer it WITHOUT acking ring frames.
		promptLine := fmt.Sprintf(`{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"acp-broker-sess-1","prompt":[{"type":"text","text":"perm:|%s|%s"}]}}`, decisionLog, permSentMarker)
		if err := client1.SendStdin(procID, []byte(promptLine)); err != nil {
			t.Fatalf("SendStdin session/prompt: %v", err)
		}
		waitFileExists(t, permSentMarker, 5*time.Second)
		waitStdoutContains(t, stdoutCh, `"acp-perm-1"`, 5*time.Second)

		// Answer acp-perm-1 on stdin so broker removes it from pendingByKey while leaving it in res.Frames.
		if err := client1.SendStdin(procID, []byte(`{"jsonrpc":"2.0","id":"acp-perm-1","result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}`)); err != nil {
			t.Fatalf("SendStdin permission response: %v", err)
		}
		waitFileExists(t, decisionLog, 5*time.Second)
		waitStdoutContains(t, stdoutCh, `"end_turn"`, 5*time.Second)

		// Sanity check: broker Replay still contains the answered request in Frames,
		// while PendingServerRequests is empty.
		preReplay, err := client1.Replay(ctx, procID, 0)
		if err != nil {
			t.Fatalf("pre-check Replay: %v", err)
		}
		if len(preReplay.PendingServerRequests) != 0 {
			t.Fatalf("expected 0 pending server requests after answer, got %d", len(preReplay.PendingServerRequests))
		}
		foundInFrames := false
		for _, f := range preReplay.Frames {
			if strings.Contains(string(f.Line), `"acp-perm-1"`) {
				foundInFrames = true
				break
			}
		}
		if !foundInFrames {
			t.Fatalf("expected answered acp-perm-1 frame to still be in unacked res.Frames")
		}
		_ = client1.Close()

		// Attach mgr2 and replay: must NOT emit a ghost approval!
		var interactionCount atomic.Int32
		turnDone := make(chan struct{}, 2)
		mgr2 := env.newManager(ManagerCallbacks{
			OnInteractionRequested: func(_ context.Context, ev protocol.InteractionRequestedEvent) {
				interactionCount.Add(1)
				t.Errorf("unexpected ghost ACP interaction re-emitted: %+v", ev)
			},
			OnTurnFinished: func(_ context.Context, _, sessionID string, _ error) {
				if sessionID == "acp-broker-sess-1" {
					turnDone <- struct{}{}
				}
			},
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}
		mgr2.ReplayBuffered(ctx)

		select {
		case <-turnDone:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for replayed ACP turn completion")
		}
		time.Sleep(100 * time.Millisecond)
		if got := interactionCount.Load(); got != 0 {
			t.Fatalf("expected 0 ghost ACP approvals, got %d", got)
		}
	})

	t.Run("codex", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		decisionLog := filepath.Join(env.projDir, "codex-decision.json")
		stdoutCh := make(chan string, 64)
		client1, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{
			ManualAck: true,
			OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
				stdoutCh <- string(line)
			},
		})
		if err != nil {
			t.Fatalf("broker.Dial: %v", err)
		}

		procID := broker.ProcID("codex", "")
		if _, err := client1.EnsureProc(ctx, broker.EnsureProcRequest{
			ProcID:    procID,
			AgentType: "codex",
		}); err != nil {
			t.Fatalf("EnsureProc: %v", err)
		}
		if err := client1.SendStdin(procID, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)); err != nil {
			t.Fatalf("SendStdin initialize: %v", err)
		}
		waitStdoutContains(t, stdoutCh, `"codex-broker-helper/1.0"`, 5*time.Second)
		if err := client1.SetInitResult(procID, json.RawMessage(`{"userAgent":"codex-broker-helper/1.0"}`)); err != nil {
			t.Fatalf("SetInitResult: %v", err)
		}
		if err := client1.SendStdin(procID, []byte(`{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{}}`)); err != nil {
			t.Fatalf("SendStdin thread/start: %v", err)
		}
		waitStdoutContains(t, stdoutCh, `"codex-broker-thread-1"`, 5*time.Second)
		if err := client1.UpsertSession(procID, "codex-broker-thread-1", json.RawMessage(`{"thread_id":"codex-broker-thread-1","project_path":"/tmp","active_turn":true,"turn_active":true,"active_turn_id":"codex-turn-1","config":{"runtime_active":true}}`)); err != nil {
			t.Fatalf("UpsertSession: %v", err)
		}

		turnLine := fmt.Sprintf(`{"jsonrpc":"2.0","id":3,"method":"turn/start","params":{"threadId":"codex-broker-thread-1","input":[{"type":"text","text":"approve:%s"}]}}`, decisionLog)
		if err := client1.SendStdin(procID, []byte(turnLine)); err != nil {
			t.Fatalf("SendStdin turn/start: %v", err)
		}
		waitStdoutContains(t, stdoutCh, `"codex-approval-1"`, 5*time.Second)

		// Answer approval on stdin without acking ring frames.
		if err := client1.SendStdin(procID, []byte(`{"jsonrpc":"2.0","id":"codex-approval-1","result":{"decision":"accept"}}`)); err != nil {
			t.Fatalf("SendStdin approval response: %v", err)
		}
		waitFileExists(t, decisionLog, 5*time.Second)
		waitStdoutContains(t, stdoutCh, `"turn/completed"`, 5*time.Second)
		_ = client1.Close()

		var interactionCount atomic.Int32
		turnDone := make(chan struct{}, 2)
		mgr2 := env.newManager(ManagerCallbacks{
			OnInteractionRequested: func(_ context.Context, ev protocol.InteractionRequestedEvent) {
				interactionCount.Add(1)
				t.Errorf("unexpected ghost Codex interaction re-emitted: %+v", ev)
			},
			OnTurnFinished: func(_ context.Context, _, sessionID string, _ error) {
				if sessionID == "codex-broker-thread-1" {
					turnDone <- struct{}{}
				}
			},
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}
		mgr2.ReplayBuffered(ctx)

		select {
		case <-turnDone:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for replayed Codex turn completion")
		}
		time.Sleep(100 * time.Millisecond)
		if got := interactionCount.Load(); got != 0 {
			t.Fatalf("expected 0 ghost Codex approvals, got %d", got)
		}
	})
}

func TestBrokerHoldWindowUnblocksPostAttachRPCs(t *testing.T) {
	t.Run("acp_close_session_during_hold_unblocks_and_preserves_unreplayed_frames", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		release1 := filepath.Join(env.projDir, "acp-hold-rel1.flag")
		done1 := filepath.Join(env.projDir, "acp-hold-done1.flag")

		mgr1 := env.newManager(ManagerCallbacks{})
		sid1, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession sid1: %v", rpcErr)
		}
		sid2, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession sid2: %v", rpcErr)
		}
		if rpcErr := mgr1.SendPrompt(ctx, "agy", sid1, env.projDir, PromptInput{
			Text: "wait:" + release1 + "|" + done1,
		}, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("SendPrompt sid1: %v", rpcErr)
		}
		waitCondition(t, 5*time.Second, func() bool {
			st, _ := mgr1.GetSessionLiveState(ctx, "agy", sid1, env.projDir, false)
			return st != nil && strings.Contains(liveStateMarkdown(st), "part1-")
		}, "sid1 part1-")

		mgr1.Detach()

		// Complete sid1 while disconnected so its buffered frames sit in the broker.
		if err := os.WriteFile(release1, []byte("go"), 0o600); err != nil {
			t.Fatalf("write release1: %v", err)
		}
		waitFileExists(t, done1, 5*time.Second)

		turnDone := make(chan string, 4)
		var streamMu sync.Mutex
		streamed := make(map[string]string)
		mgr2 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if md := liveEventMarkdown(ev); md != "" {
					streamMu.Lock()
					streamed[ev.SessionID] = md
					streamMu.Unlock()
				}
			},
			OnTurnFinished: func(_ context.Context, _, sessionID string, _ error) {
				turnDone <- sessionID
			},
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}

		// During the hold window (BEFORE ReplayBuffered), CloseSession(sid2) runs a
		// synchronous session/close RPC. It must complete fast instead of hanging 5s.
		start := time.Now()
		closeCtx, closeCancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		mgr2.CloseSession(closeCtx, "agy", sid2)
		closeCancel()
		if elapsed := time.Since(start); elapsed >= 1500*time.Millisecond {
			t.Fatalf("CloseSession during hold window took %v, expected immediate unblock", elapsed)
		}

		// Sleep past ackFlushInterval to verify bypassing did not advance broker Ack either.
		time.Sleep(100 * time.Millisecond)

		// Now replay buffered frames for surviving sid1.
		mgr2.ReplayBuffered(ctx)

		select {
		case gotSID := <-turnDone:
			if gotSID != sid1 {
				t.Fatalf("expected sid1 turn completion, got %q", gotSID)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for sid1 replayed turn completion after hold-window CloseSession")
		}
		streamMu.Lock()
		got := streamed[sid1]
		streamMu.Unlock()
		if !strings.Contains(got, "part2") {
			t.Fatalf("expected sid1 part2 preserved after hold-window CloseSession, got %q", got)
		}
	})

	t.Run("codex_cancel_and_close_during_hold_unblock_without_5s_hang", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		release1 := filepath.Join(env.projDir, "codex-hold-rel1.flag")
		release2 := filepath.Join(env.projDir, "codex-hold-rel2.flag")
		done2 := filepath.Join(env.projDir, "codex-hold-done2.flag")

		mgr1 := env.newManager(ManagerCallbacks{})
		tid1, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession tid1: %v", rpcErr)
		}
		tid2, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession tid2: %v", rpcErr)
		}
		if rpcErr := mgr1.SendPrompt(ctx, "codex", tid1, env.projDir, PromptInput{
			Text: "wait:" + release1 + "|",
		}, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("SendPrompt tid1: %v", rpcErr)
		}
		if rpcErr := mgr1.SendPrompt(ctx, "codex", tid2, env.projDir, PromptInput{
			Text: "wait:" + release2 + "|" + done2,
		}, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("SendPrompt tid2: %v", rpcErr)
		}
		waitCondition(t, 5*time.Second, func() bool {
			st1, _ := mgr1.GetSessionLiveState(ctx, "codex", tid1, env.projDir, false)
			st2, _ := mgr1.GetSessionLiveState(ctx, "codex", tid2, env.projDir, false)
			return st1 != nil && strings.Contains(liveStateMarkdown(st1), "codex-wait-part1-") &&
				st2 != nil && strings.Contains(liveStateMarkdown(st2), "codex-wait-part1-")
		}, "codex tid1 and tid2 part1")

		mgr1.Detach()

		// Complete tid2 while disconnected so its buffered frames wait in the broker.
		if err := os.WriteFile(release2, []byte("go"), 0o600); err != nil {
			t.Fatalf("write release2: %v", err)
		}
		waitFileExists(t, done2, 5*time.Second)

		turnDone := make(chan string, 4)
		var streamMu sync.Mutex
		streamed := make(map[string]string)
		mgr2 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if md := liveEventMarkdown(ev); md != "" {
					streamMu.Lock()
					streamed[ev.SessionID] = md
					streamMu.Unlock()
				}
			},
			OnTurnFinished: func(_ context.Context, _, sessionID string, _ error) {
				turnDone <- sessionID
			},
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}

		// During the hold window (BEFORE ReplayBuffered), simulate rehydrateSurvivingRuns
		// calling CancelTurn (turn/interrupt) + CloseSession (thread/unsubscribe) on tid1.
		start := time.Now()
		opCtx, opCancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		if rpcErr := mgr2.CancelTurn(opCtx, "codex", tid1); rpcErr != nil {
			opCancel()
			t.Fatalf("CancelTurn during hold window failed: %v", rpcErr)
		}
		mgr2.CloseSession(opCtx, "codex", tid1)
		opCancel()
		if elapsed := time.Since(start); elapsed >= 1500*time.Millisecond {
			t.Fatalf("Codex CancelTurn+CloseSession during hold window took %v, expected immediate unblock", elapsed)
		}

		// Unblock tid1 goroutine in helper for clean exit, sleep past ackFlushInterval.
		_ = os.WriteFile(release1, []byte("go"), 0o600)
		time.Sleep(100 * time.Millisecond)

		mgr2.ReplayBuffered(ctx)

		select {
		case gotTID := <-turnDone:
			if gotTID != tid2 {
				t.Fatalf("expected tid2 turn completion, got %q", gotTID)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for tid2 replayed turn completion after hold-window CancelTurn+CloseSession")
		}
		streamMu.Lock()
		got := streamed[tid2]
		streamMu.Unlock()
		if !strings.Contains(got, "codex-wait-part2") {
			t.Fatalf("expected tid2 codex-wait-part2 preserved after hold-window RPCs, got %q", got)
		}
	})
}

type blockingAttachDriver struct {
	agentType string
	entered   chan struct{}
	release   chan struct{}
	sessions  []ReattachedSession
	detached  atomic.Bool
}

func (b *blockingAttachDriver) AgentType() string               { return b.agentType }
func (b *blockingAttachDriver) Available(config.CLIPolicy) bool { return true }
func (b *blockingAttachDriver) SetCallbacks(DriverCallbacks)    {}
func (b *blockingAttachDriver) ListCatalog(context.Context, config.CLIPolicy, string) (*protocol.CLICatalog, error) {
	return nil, nil
}
func (b *blockingAttachDriver) OpenSession(context.Context, OpenSessionRequest) (*ActiveSessionSnapshot, error) {
	return nil, fmt.Errorf("not implemented")
}
func (b *blockingAttachDriver) UpdateConfig(context.Context, string, ConfigPatch, config.CLIPolicy) (*protocol.SessionConfigState, error) {
	return nil, fmt.Errorf("not implemented")
}
func (b *blockingAttachDriver) SendPrompt(context.Context, string, PromptInput, *ConfigPatch, config.CLIPolicy) error {
	return fmt.Errorf("not implemented")
}
func (b *blockingAttachDriver) RespondInteraction(context.Context, string, InteractionResponse) error {
	return fmt.Errorf("not implemented")
}
func (b *blockingAttachDriver) CancelTurn(context.Context, string) error        { return nil }
func (b *blockingAttachDriver) CloseSession(context.Context, string) error      { return nil }
func (b *blockingAttachDriver) EvictIdleProcess(context.Context, time.Duration) {}
func (b *blockingAttachDriver) Shutdown(context.Context) error                  { return nil }
func (b *blockingAttachDriver) SetBrokerProvider(func(context.Context) (*broker.Client, error), func(string, brokerProcConn), func(string, brokerProcConn)) {
}
func (b *blockingAttachDriver) AttachFromBroker(_ *broker.Client, _ []broker.ProcSnapshot, _ []broker.ExitedTombstone) []ReattachedSession {
	close(b.entered)
	<-b.release
	return b.sessions
}
func (b *blockingAttachDriver) ReplayFromBroker(context.Context, *broker.Client) error { return nil }
func (b *blockingAttachDriver) Detach()                                                { b.detached.Store(true) }

func TestBrokerAttachExistingPublishesClientAtomicallyAndGuardsStopping(t *testing.T) {
	t.Run("ensureBrokerClient_waits_until_brokerDialHolding_cleared", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		drv := &blockingAttachDriver{
			agentType: "agy",
			entered:   make(chan struct{}),
			release:   make(chan struct{}),
		}
		mgr := NewManager(env.cfg, nil, []Driver{drv}, ManagerCallbacks{})
		mgr.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})
		defer mgr.Shutdown(context.Background())

		attachDone := make(chan error, 1)
		go func() {
			attachDone <- mgr.AttachExisting(ctx)
		}()

		select {
		case <-drv.entered:
		case <-time.After(5 * time.Second):
			t.Fatalf("AttachFromBroker not entered")
		}

		// While AttachFromBroker is running, m.brokerDialHolding is true and m.brokerClient
		// MUST still be nil so concurrent ensureBrokerClient callers block on brokerDialMu.
		ensureDone := make(chan struct {
			client *broker.Client
			err    error
		}, 1)
		go func() {
			c, err := mgr.ensureBrokerClient(ctx)
			ensureDone <- struct {
				client *broker.Client
				err    error
			}{client: c, err: err}
		}()

		select {
		case res := <-ensureDone:
			t.Fatalf("ensureBrokerClient returned prematurely during AttachExisting (client=%v err=%v)", res.client != nil, res.err)
		case <-time.After(120 * time.Millisecond):
		}

		// Release AttachFromBroker: both AttachExisting and ensureBrokerClient should now succeed
		// with brokerDialHolding == false.
		close(drv.release)

		if err := <-attachDone; err != nil {
			t.Fatalf("AttachExisting: %v", err)
		}
		res := <-ensureDone
		if res.err != nil || res.client == nil {
			t.Fatalf("ensureBrokerClient failed after attach: client=%v err=%v", res.client, res.err)
		}
		mgr.brokerMu.Lock()
		stillHolding := mgr.brokerDialHolding
		mgr.brokerMu.Unlock()
		if stillHolding {
			t.Fatalf("expected brokerDialHolding == false once brokerClient is published")
		}
	})

	t.Run("detach_during_AttachExisting_blocks_session_insert_and_closes_client", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		drv := &blockingAttachDriver{
			agentType: "agy",
			entered:   make(chan struct{}),
			release:   make(chan struct{}),
			sessions: []ReattachedSession{
				{SessionID: "sess-raced", ProjectPath: env.projDir},
			},
		}
		mgr := NewManager(env.cfg, nil, []Driver{drv}, ManagerCallbacks{})
		mgr.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})

		attachDone := make(chan error, 1)
		go func() {
			attachDone <- mgr.AttachExisting(ctx)
		}()
		<-drv.entered

		// Detach races with in-flight AttachExisting.
		mgr.Detach()
		close(drv.release)

		if err := <-attachDone; err == nil {
			t.Fatalf("expected AttachExisting to fail when racing with Detach")
		}
		if mgr.HasLiveSession("agy", "sess-raced") {
			t.Fatalf("expected m.sessions insert to be guarded against m.stopping")
		}
		mgr.brokerMu.Lock()
		client := mgr.brokerClient
		holding := mgr.brokerDialHolding
		mgr.brokerMu.Unlock()
		if client != nil || holding {
			t.Fatalf("expected brokerClient==nil and brokerDialHolding==false after aborted attach, got client=%v holding=%v", client != nil, holding)
		}
	})

	t.Run("broker_disconnect_after_register_before_session_insert_leaves_no_zombies", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		mgr1 := env.newManager(ManagerCallbacks{})
		sid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession: %v", rpcErr)
		}
		mgr1.Detach()

		acpDrv := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  env.acpBin,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		var mgr2 *Manager
		hookDrv := &hookAttachDriver{
			Driver:                 acpDrv,
			BrokerAttachableDriver: acpDrv,
			afterAttach: func() {
				mgr2.brokerMu.Lock()
				genBefore := mgr2.brokerClientGen
				mgr2.brokerMu.Unlock()

				// Disconnect broker AFTER AttachFromBroker registered conn in m.brokerConns
				// and BEFORE AttachExisting inserts m.sessions[key].
				env.cancelSrv()
				select {
				case <-env.srvDone:
				case <-time.After(5 * time.Second):
					t.Errorf("broker server did not shut down")
					return
				}
				waitCondition(t, 5*time.Second, func() bool {
					mgr2.brokerMu.Lock()
					changed := mgr2.brokerClientGen != genBefore
					mgr2.brokerMu.Unlock()
					return changed
				}, "OnDisconnected to invalidate brokerClientGen")
			},
		}
		mgr2 = NewManager(env.cfg, nil, []Driver{hookDrv}, ManagerCallbacks{})
		mgr2.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err == nil {
			t.Fatalf("expected AttachExisting to fail after mid-attach broker disconnect")
		}
		if mgr2.HasLiveSession("agy", sid) {
			t.Fatalf("expected zero zombie m.sessions for %s after mid-attach disconnect", sid)
		}
		waitCondition(t, 5*time.Second, func() bool {
			acpDrv.mu.Lock()
			connsLen := len(acpDrv.conns)
			sessLen := len(acpDrv.sessions)
			acpDrv.mu.Unlock()
			return connsLen == 0 && sessLen == 0
		}, "ACPDriver conns and sessions cleaned up after mid-attach disconnect")

		mgr2.mu.Lock()
		mgrSessLen := len(mgr2.sessions)
		mgr2.mu.Unlock()
		mgr2.brokerMu.Lock()
		bClient := mgr2.brokerClient
		bConnsLen := len(mgr2.brokerConns)
		bHolding := mgr2.brokerDialHolding
		mgr2.brokerMu.Unlock()
		if mgrSessLen != 0 || bClient != nil || bConnsLen != 0 || bHolding {
			t.Fatalf("unexpected residual manager state: sessions=%d client=%v brokerConns=%d holding=%v",
				mgrSessLen, bClient != nil, bConnsLen, bHolding)
		}
	})

	t.Run("broker_disconnect_before_register_triggers_remote_exit_on_orphan_conns", func(t *testing.T) {
		for _, target := range []string{"acp", "codex"} {
			t.Run(target, func(t *testing.T) {
				env := startBrokerTestEnv(t)
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()

				mgr1 := env.newManager(ManagerCallbacks{})
				var agentType, sessID string
				if target == "acp" {
					agentType = "agy"
					release := filepath.Join(env.projDir, "orphan-release.flag")
					done := filepath.Join(env.projDir, "orphan-done.flag")
					sid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
					if rpcErr != nil {
						t.Fatalf("OpenNewEmptySession agy: %v", rpcErr)
					}
					if rpcErr := mgr1.SendPrompt(ctx, "agy", sid, env.projDir, PromptInput{
						Text: "wait:" + release + "|" + done,
					}, ConfigPatch{}); rpcErr != nil {
						t.Fatalf("SendPrompt agy: %v", rpcErr)
					}
					waitCondition(t, 5*time.Second, func() bool {
						st, _ := mgr1.GetSessionLiveState(ctx, "agy", sid, env.projDir, false)
						return st != nil && strings.Contains(liveStateMarkdown(st), "part1-")
					}, "agy part1- before detach")
					sessID = sid
				} else {
					agentType = "codex"
					tid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
					if rpcErr != nil {
						t.Fatalf("OpenNewEmptySession codex: %v", rpcErr)
					}
					sessID = tid
				}
				mgr1.Detach()

				var acpDrv *ACPDriver
				var codexDrv *CodexDriver
				var baseDrv Driver
				var badDrv BrokerAttachableDriver
				if target == "acp" {
					acpDrv = NewACPDriver(ACPDriverOptions{
						AgentType:      "agy",
						DefaultBinary:  env.acpBin,
						InitTimeout:    5 * time.Second,
						RequestTimeout: 5 * time.Second,
					})
					baseDrv, badDrv = acpDrv, acpDrv
				} else {
					codexDrv = NewCodexDriver(CodexDriverOptions{
						DefaultBinary:  env.codexBin,
						InitTimeout:    5 * time.Second,
						RequestTimeout: 5 * time.Second,
					})
					baseDrv, badDrv = codexDrv, codexDrv
				}

				var mgr2 *Manager
				hook := &hookAttachDriver{
					Driver:                 baseDrv,
					BrokerAttachableDriver: badDrv,
					beforeAttach: func() {
						mgr2.brokerMu.Lock()
						genBefore := mgr2.brokerClientGen
						mgr2.brokerMu.Unlock()

						// Disconnect BEFORE AttachFromBroker registers conn in m.brokerConns so
						// OnDisconnected misses it and AttachExisting catches it in orphanConns.
						env.cancelSrv()
						select {
						case <-env.srvDone:
						case <-time.After(5 * time.Second):
							t.Errorf("broker server did not shut down")
							return
						}
						waitCondition(t, 5*time.Second, func() bool {
							mgr2.brokerMu.Lock()
							changed := mgr2.brokerClientGen != genBefore
							mgr2.brokerMu.Unlock()
							return changed
						}, "OnDisconnected to run before registerFn")
					},
				}
				mgr2 = NewManager(env.cfg, nil, []Driver{hook}, ManagerCallbacks{})
				mgr2.SetBrokerConfig(broker.SpawnOptions{
					ConfigDir:  env.cfgDir,
					SocketPath: env.sockPath,
					LockPath:   env.lockPath,
				})
				defer mgr2.Shutdown(context.Background())

				if err := mgr2.AttachExisting(ctx); err == nil {
					t.Fatalf("expected AttachExisting to fail when broker disconnected before registerFn")
				}
				if mgr2.HasLiveSession(agentType, sessID) {
					t.Fatalf("expected zero zombie m.sessions for %s/%s after orphanConn TriggerRemoteExit", agentType, sessID)
				}

				if acpDrv != nil {
					acpDrv.mu.Lock()
					acpConns, acpSess, acpPend := len(acpDrv.conns), len(acpDrv.sessions), len(acpDrv.pending)
					acpDrv.mu.Unlock()
					if acpConns != 0 || acpSess != 0 || acpPend != 0 {
						t.Fatalf("expected ACPDriver clean after orphanConn TriggerRemoteExit, got conns=%d sessions=%d pending=%d",
							acpConns, acpSess, acpPend)
					}
				}
				if codexDrv != nil {
					codexDrv.mu.Lock()
					codexConnNil := codexDrv.conn == nil
					codexThreads, codexPend := len(codexDrv.threads), len(codexDrv.pending)
					codexDrv.mu.Unlock()
					if !codexConnNil || codexThreads != 0 || codexPend != 0 {
						t.Fatalf("expected CodexDriver clean after orphanConn TriggerRemoteExit, got connNil=%v threads=%d pending=%d",
							codexConnNil, codexThreads, codexPend)
					}
				}

				mgr2.mu.Lock()
				mgrSessLen := len(mgr2.sessions)
				mgr2.mu.Unlock()
				mgr2.brokerMu.Lock()
				bClient := mgr2.brokerClient
				bConnsLen := len(mgr2.brokerConns)
				bHolding := mgr2.brokerDialHolding
				mgr2.brokerMu.Unlock()
				if mgrSessLen != 0 || bClient != nil || bConnsLen != 0 || bHolding {
					t.Fatalf("unexpected residual manager state: sessions=%d client=%v brokerConns=%d holding=%v",
						mgrSessLen, bClient != nil, bConnsLen, bHolding)
				}
			})
		}
	})

	t.Run("broker_disconnect_after_first_driver_rolls_back_inserted_sessions", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		mgr1 := env.newManager(ManagerCallbacks{})
		sid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession agy: %v", rpcErr)
		}
		tid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession codex: %v", rpcErr)
		}
		mgr1.Detach()

		acpDrv := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  env.acpBin,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		codexDrv := NewCodexDriver(CodexDriverOptions{
			DefaultBinary:  env.codexBin,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})

		var mgr2 *Manager
		var callCount atomic.Int32
		disconnectOnSecond := func() {
			if callCount.Add(1) != 2 {
				return
			}
			// At this point driver #1 has already attached AND inserted its session into m.sessions.
			mgr2.brokerMu.Lock()
			genBefore := mgr2.brokerClientGen
			mgr2.brokerMu.Unlock()

			env.cancelSrv()
			select {
			case <-env.srvDone:
			case <-time.After(5 * time.Second):
				t.Errorf("broker server did not shut down")
				return
			}
			waitCondition(t, 5*time.Second, func() bool {
				mgr2.brokerMu.Lock()
				changed := mgr2.brokerClientGen != genBefore
				mgr2.brokerMu.Unlock()
				return changed
			}, "OnDisconnected during second driver attach")
		}

		acpHook := &hookAttachDriver{Driver: acpDrv, BrokerAttachableDriver: acpDrv, beforeAttach: disconnectOnSecond}
		codexHook := &hookAttachDriver{Driver: codexDrv, BrokerAttachableDriver: codexDrv, beforeAttach: disconnectOnSecond}
		mgr2 = NewManager(env.cfg, nil, []Driver{acpHook, codexHook}, ManagerCallbacks{})
		mgr2.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err == nil {
			t.Fatalf("expected AttachExisting to fail when broker disconnected during second driver")
		}
		if mgr2.HasLiveSession("agy", sid) || mgr2.HasLiveSession("codex", tid) {
			t.Fatalf("expected rolled-back m.sessions after mid-attach disconnect (agy=%v codex=%v)",
				mgr2.HasLiveSession("agy", sid), mgr2.HasLiveSession("codex", tid))
		}
		waitCondition(t, 5*time.Second, func() bool {
			acpDrv.mu.Lock()
			acpEmpty := len(acpDrv.conns) == 0 && len(acpDrv.sessions) == 0
			acpDrv.mu.Unlock()
			codexDrv.mu.Lock()
			codexEmpty := codexDrv.conn == nil && len(codexDrv.threads) == 0
			codexDrv.mu.Unlock()
			return acpEmpty && codexEmpty
		}, "both drivers cleaned up after mid-attach disconnect")
	})
}
