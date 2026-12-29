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

type hookAttachDriver struct {
	Driver
	BrokerAttachableDriver
	beforeAttach func()
	afterAttach  func()
}

func (h *hookAttachDriver) AttachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	if h.beforeAttach != nil {
		h.beforeAttach()
	}
	res := h.BrokerAttachableDriver.AttachFromBroker(client, procs, tombstones)
	if h.afterAttach != nil {
		h.afterAttach()
	}
	return res
}

func TestBrokerReplayFromBrokerDetachDoesNotAckUndispatchedFrames(t *testing.T) {
	t.Run("acp", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		release := filepath.Join(env.projDir, "acp-replay-detach-release.flag")
		done := filepath.Join(env.projDir, "acp-replay-detach-done.flag")

		mgr1 := env.newManager(ManagerCallbacks{})
		sid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession: %v", rpcErr)
		}
		if rpcErr := mgr1.SendPrompt(ctx, "agy", sid, env.projDir, PromptInput{
			Text: "wait:" + release + "|" + done,
		}, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("SendPrompt: %v", rpcErr)
		}
		waitCondition(t, 5*time.Second, func() bool {
			st, _ := mgr1.GetSessionLiveState(ctx, "agy", sid, env.projDir, false)
			return st != nil && strings.Contains(liveStateMarkdown(st), "part1-")
		}, "acp part1- before detach")

		mgr1.Detach()

		// Complete turn while disconnected so part2 + critical session/prompt response sit in broker buffer.
		if err := os.WriteFile(release, []byte("go"), 0o600); err != nil {
			t.Fatalf("write release: %v", err)
		}
		waitFileExists(t, done, 5*time.Second)

		// mgr2 attaches, then simulates rapid second restart calling acpDrv.Detach() mid-ReplayFromBroker
		// BEFORE mgr2.brokerClient.Close() closes the UDS socket.
		acpDrv2 := NewACPDriver(ACPDriverOptions{
			AgentType:      "agy",
			DefaultBinary:  env.acpBin,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		mgr2 := NewManager(env.cfg, nil, []Driver{acpDrv2}, ManagerCallbacks{})
		mgr2.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})
		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}

		var detachTriggered atomic.Bool
		acpDrv2.mu.Lock()
		origDelta := acpDrv2.cb.OnContentDelta
		acpDrv2.cb.OnContentDelta = func(key SessionKey, turnID, segmentID, delta string) {
			if strings.Contains(delta, "part2") && detachTriggered.CompareAndSwap(false, true) {
				// Detach driver & conn while mgr2.brokerClient is STILL OPEN!
				// ReplayFromBroker must stop iterating and must NOT send client.Ack.
				acpDrv2.Detach()
				return
			}
			if origDelta != nil {
				origDelta(key, turnID, segmentID, delta)
			}
		}
		acpDrv2.mu.Unlock()

		mgr2.ReplayBuffered(ctx)
		if !detachTriggered.Load() {
			t.Fatalf("expected part2 replay callback to trigger mid-replay Detach")
		}
		mgr2.Detach()

		// mgr3 attaches and replays: both part2 and critical session/prompt completion MUST survive un-acked!
		turnDone := make(chan string, 2)
		var streamMu sync.Mutex
		var streamed strings.Builder
		mgr3 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if md := liveEventMarkdown(ev); ev.SessionID == sid && md != "" {
					streamMu.Lock()
					streamed.WriteString(md)
					streamMu.Unlock()
				}
			},
			OnTurnFinished: func(_ context.Context, agentType, sessionID string, err error) {
				if err != nil {
					t.Errorf("unexpected turn error on mgr3 %s/%s: %v", agentType, sessionID, err)
				}
				if agentType == "agy" {
					turnDone <- sessionID
				}
			},
		})
		defer mgr3.Shutdown(context.Background())

		if err := mgr3.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr3.AttachExisting: %v", err)
		}
		mgr3.ReplayBuffered(ctx)

		select {
		case gotSID := <-turnDone:
			if gotSID != sid {
				t.Fatalf("expected turn completion for %s, got %s", sid, gotSID)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for un-acked ACP turn completion on mgr3 (frames were erroneously acked on detach!)")
		}
		streamMu.Lock()
		gotStream := streamed.String()
		streamMu.Unlock()
		if !strings.Contains(gotStream, "part2") {
			t.Fatalf("expected buffered part2 chunk to survive mid-replay detach, got %q", gotStream)
		}
	})

	t.Run("codex", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		release := filepath.Join(env.projDir, "codex-replay-detach-release.flag")
		done := filepath.Join(env.projDir, "codex-replay-detach-done.flag")

		mgr1 := env.newManager(ManagerCallbacks{})
		tid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession: %v", rpcErr)
		}
		if rpcErr := mgr1.SendPrompt(ctx, "codex", tid, env.projDir, PromptInput{
			Text: "wait:" + release + "|" + done,
		}, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("SendPrompt: %v", rpcErr)
		}
		waitCondition(t, 5*time.Second, func() bool {
			st, _ := mgr1.GetSessionLiveState(ctx, "codex", tid, env.projDir, false)
			return st != nil && strings.Contains(liveStateMarkdown(st), "codex-wait-part1-")
		}, "codex-wait-part1- before detach")

		mgr1.Detach()

		if err := os.WriteFile(release, []byte("go"), 0o600); err != nil {
			t.Fatalf("write release: %v", err)
		}
		waitFileExists(t, done, 5*time.Second)

		codexDrv2 := NewCodexDriver(CodexDriverOptions{
			DefaultBinary:  env.codexBin,
			InitTimeout:    5 * time.Second,
			RequestTimeout: 5 * time.Second,
		})
		mgr2 := NewManager(env.cfg, nil, []Driver{codexDrv2}, ManagerCallbacks{})
		mgr2.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  env.cfgDir,
			SocketPath: env.sockPath,
			LockPath:   env.lockPath,
		})
		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}

		var detachTriggered atomic.Bool
		codexDrv2.mu.Lock()
		origDelta := codexDrv2.cb.OnContentDelta
		codexDrv2.cb.OnContentDelta = func(key SessionKey, turnID, segmentID, delta string) {
			if strings.Contains(delta, "codex-wait-part2") && detachTriggered.CompareAndSwap(false, true) {
				// Detach driver & conn while mgr2.brokerClient is STILL OPEN!
				codexDrv2.Detach()
				return
			}
			if origDelta != nil {
				origDelta(key, turnID, segmentID, delta)
			}
		}
		codexDrv2.mu.Unlock()

		mgr2.ReplayBuffered(ctx)
		if !detachTriggered.Load() {
			t.Fatalf("expected codex-wait-part2 replay callback to trigger mid-replay Detach")
		}
		mgr2.Detach()

		turnDone := make(chan string, 2)
		var streamMu sync.Mutex
		var streamed strings.Builder
		mgr3 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if md := liveEventMarkdown(ev); ev.SessionID == tid && md != "" {
					streamMu.Lock()
					streamed.WriteString(md)
					streamMu.Unlock()
				}
			},
			OnTurnFinished: func(_ context.Context, agentType, sessionID string, err error) {
				if err != nil {
					t.Errorf("unexpected turn error on mgr3 %s/%s: %v", agentType, sessionID, err)
				}
				if agentType == "codex" {
					turnDone <- sessionID
				}
			},
		})
		defer mgr3.Shutdown(context.Background())

		if err := mgr3.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr3.AttachExisting: %v", err)
		}
		mgr3.ReplayBuffered(ctx)

		select {
		case gotTID := <-turnDone:
			if gotTID != tid {
				t.Fatalf("expected turn completion for %s, got %s", tid, gotTID)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for un-acked Codex turn completion on mgr3 (frames were erroneously acked on detach!)")
		}
		streamMu.Lock()
		gotStream := streamed.String()
		streamMu.Unlock()
		if !strings.Contains(gotStream, "codex-wait-part2") {
			t.Fatalf("expected buffered codex-wait-part2 chunk to survive mid-replay detach, got %q", gotStream)
		}
	})

	t.Run("jsonrpcConn_InjectIncomingLineWithSeq_returns_false_on_detach_and_done", func(t *testing.T) {
		notif := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{}}`)
		resp := []byte(`{"jsonrpc":"2.0","id":7,"result":{}}`)
		srvReq := []byte(`{"jsonrpc":"2.0","id":9,"method":"session/request_permission","params":{}}`)

		// 1. Detach racing inside OnNotification causes InjectIncomingLineWithSeq to return false.
		var conn1 *jsonrpcConn
		conn1 = newBrokerJSONRPCConn(context.Background(), &broker.Client{}, "agy:", "", 0, rpcHandlers{
			OnNotification: func(string, json.RawMessage) {
				conn1.Detach()
			},
		})
		if conn1.InjectIncomingLineWithSeq(1, notif) {
			t.Fatalf("expected InjectIncomingLineWithSeq to return false when Detach fires during OnNotification")
		}
		if conn1.InjectIncomingLineWithSeq(2, notif) {
			t.Fatalf("expected InjectIncomingLineWithSeq to return false when already detached")
		}
		if conn1.InjectIncomingLineWithSeq(3, resp) {
			t.Fatalf("expected InjectIncomingLineWithSeq to return false for response when detached")
		}
		if conn1.InjectIncomingLineWithSeq(4, srvReq) {
			t.Fatalf("expected InjectIncomingLineWithSeq to return false for server request when detached")
		}

		// 2. Exited conn (<-done closed via TriggerRemoteExit) returns false.
		conn2 := newBrokerJSONRPCConn(context.Background(), &broker.Client{}, "agy:", "", 0, rpcHandlers{})
		conn2.TriggerRemoteExit(fmt.Errorf("disconnected"))
		if conn2.InjectIncomingLineWithSeq(1, notif) {
			t.Fatalf("expected InjectIncomingLineWithSeq to return false after TriggerRemoteExit")
		}
	})
}

func TestCodexDriverDetachSerializesWithSendPrompt(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	mgr := env.newManager(ManagerCallbacks{})
	tid, _, rpcErr := mgr.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("OpenNewEmptySession: %v", rpcErr)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_ = mgr.SendPrompt(ctx, "codex", tid, env.projDir, PromptInput{Text: "hello-race"}, ConfigPatch{})
	}()
	go func() {
		defer wg.Done()
		time.Sleep(2 * time.Millisecond)
		mgr.Detach()
	}()
	wg.Wait()

	// Ensure broker itself is still healthy and clean up.
	if err := mgr.KillAll(ctx); err != nil {
		t.Fatalf("KillAll after race: %v", err)
	}
}

func TestBrokerLifecycleAndPolishRegressions(t *testing.T) {
	t.Run("skip_uninitialized_empty_procs_in_AttachFromBroker", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		// Spawn empty, uninitialized agy and codex procs on the broker (no SetInitResult, no Sessions).
		c1, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{})
		if err != nil {
			t.Fatalf("broker.Dial: %v", err)
		}
		if _, err := c1.EnsureProc(ctx, broker.EnsureProcRequest{AgentType: "agy"}); err != nil {
			t.Fatalf("EnsureProc agy: %v", err)
		}
		if _, err := c1.EnsureProc(ctx, broker.EnsureProcRequest{AgentType: "codex"}); err != nil {
			t.Fatalf("EnsureProc codex: %v", err)
		}
		_ = c1.Close()

		mgr := env.newManager(ManagerCallbacks{})
		defer mgr.Shutdown(context.Background())

		if err := mgr.AttachExisting(ctx); err != nil {
			t.Fatalf("AttachExisting: %v", err)
		}
		mgr.brokerMu.Lock()
		attachedCount := len(mgr.brokerConns)
		mgr.brokerMu.Unlock()
		if attachedCount != 0 {
			t.Fatalf("expected uninitialized empty procs to be skipped by AttachFromBroker, got %d attached conns", attachedCount)
		}

		// Opening real sessions afterwards must run initialize and succeed.
		acpSID, _, rpcErr := mgr.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{})
		if rpcErr != nil || acpSID == "" {
			t.Fatalf("OpenNewEmptySession agy after skipping uninitialized proc: sid=%q err=%v", acpSID, rpcErr)
		}
		codexTID, _, rpcErr := mgr.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil || codexTID == "" {
			t.Fatalf("OpenNewEmptySession codex after skipping uninitialized proc: tid=%q err=%v", codexTID, rpcErr)
		}
	})

	t.Run("detach_closes_non_broker_local_child_processes", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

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
		// Deliberately do NOT call SetBrokerConfig -> drivers spawn direct local children.
		mgr := NewManager(env.cfg, nil, []Driver{acpDrv, codexDrv}, ManagerCallbacks{})

		if _, _, rpcErr := mgr.OpenNewEmptySession(ctx, "agy", env.projDir, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("OpenNewEmptySession local agy: %v", rpcErr)
		}
		if _, _, rpcErr := mgr.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{}); rpcErr != nil {
			t.Fatalf("OpenNewEmptySession local codex: %v", rpcErr)
		}

		acpPID := readPIDFile(t, env.acpPID)
		codexPID := readPIDFile(t, env.codexPID)
		if !processAlive(acpPID) || !processAlive(codexPID) {
			t.Fatalf("expected local child processes alive before Detach (acp=%d codex=%d)", acpPID, codexPID)
		}

		mgr.Detach()

		waitCondition(t, 5*time.Second, func() bool {
			return !processAlive(acpPID) && !processAlive(codexPID)
		}, "local non-broker child processes terminated on Detach")
	})

	t.Run("acquireConnForDir_and_ensureConn_reject_when_detached_before_ctx_cancel", func(t *testing.T) {
		acpDrv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "nonexistent"})
		acpDrv.mu.Lock()
		acpDrv.detached = true
		acpDrv.mu.Unlock()
		if _, _, err := acpDrv.acquireConnForDir(context.Background(), config.CLIPolicy{}, "", false); err == nil || !strings.Contains(err.Error(), "detached") {
			t.Fatalf("expected ACP acquireConnForDir detached error, got %v", err)
		}

		codexDrv := NewCodexDriver(CodexDriverOptions{DefaultBinary: "nonexistent"})
		codexDrv.mu.Lock()
		codexDrv.detached = true
		codexDrv.mu.Unlock()
		if _, err := codexDrv.ensureConn(context.Background(), config.CLIPolicy{}); err == nil || !strings.Contains(err.Error(), "detached") {
			t.Fatalf("expected Codex ensureConn detached error, got %v", err)
		}
	})

	t.Run("acp_cancels_turnCancel_on_handleConnExit_and_Shutdown", func(t *testing.T) {
		acpDrv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "nonexistent"})
		conn1 := newBrokerJSONRPCConn(context.Background(), &broker.Client{}, "agy:", "", 0, rpcHandlers{})
		turnCtx1, turnCancel1 := context.WithCancel(context.Background())
		acpDrv.mu.Lock()
		acpDrv.conns[acpConnKey{}] = &acpConnEntry{conn: conn1}
		acpDrv.sessions["s1"] = &acpSessionMeta{sessionID: "s1", conn: conn1, turnCancel: turnCancel1}
		acpDrv.mu.Unlock()

		acpDrv.handleConnExit(conn1, fmt.Errorf("boom"))
		select {
		case <-turnCtx1.Done():
		default:
			t.Fatalf("expected handleConnExit to cancel meta.turnCancel")
		}

		conn2 := newBrokerJSONRPCConn(context.Background(), &broker.Client{}, "agy:", "", 0, rpcHandlers{})
		conn2.Detach()
		turnCtx2, turnCancel2 := context.WithCancel(context.Background())
		acpDrv.mu.Lock()
		acpDrv.conns[acpConnKey{}] = &acpConnEntry{conn: conn2}
		acpDrv.sessions["s2"] = &acpSessionMeta{sessionID: "s2", conn: conn2, turnCancel: turnCancel2}
		acpDrv.mu.Unlock()

		_ = acpDrv.Shutdown(context.Background())
		select {
		case <-turnCtx2.Done():
		default:
			t.Fatalf("expected Shutdown to cancel meta.turnCancel")
		}
	})

	t.Run("jsonrpcConn_noteSeq_returns_CAS_result", func(t *testing.T) {
		conn := newBrokerJSONRPCConn(context.Background(), &broker.Client{}, "agy:", "", 5, rpcHandlers{})
		if conn.InitialIDFloor() != 5 {
			t.Fatalf("InitialIDFloor() = %d, want 5", conn.InitialIDFloor())
		}
		if !conn.noteSeq(0) {
			t.Fatalf("noteSeq(0) = false, want true")
		}
		var winners atomic.Int32
		var wg sync.WaitGroup
		for i := 0; i < 16; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if conn.noteSeq(42) {
					winners.Add(1)
				}
			}()
		}
		wg.Wait()
		if winners.Load() != 1 {
			t.Fatalf("expected exactly 1 CAS winner for seq 42, got %d", winners.Load())
		}
		if conn.noteSeq(42) || conn.noteSeq(41) {
			t.Fatalf("expected stale/duplicate noteSeq to return false")
		}
		if !conn.noteSeq(43) {
			t.Fatalf("expected advancing noteSeq(43) to return true")
		}
	})
}

func TestACPPendingElicitationSurvivesRestart(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	req1Ch := make(chan protocol.PendingInteraction, 2)
	resolvedOnDetachCh := make(chan protocol.InteractionResolvedEvent, 2)
	mgr1 := env.newManager(ManagerCallbacks{
		OnInteractionResolved: func(_ context.Context, ev protocol.InteractionResolvedEvent) {
			resolvedOnDetachCh <- ev
		},
	})
	mgr1.AddInteractionRequestedListener(func(_ SessionKey, item protocol.PendingInteraction) {
		req1Ch <- item
	})

	decisionLog := filepath.Join(env.cfgDir, "acp-elicit-decision.json")
	sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{Text: "elicit:" + decisionLog}, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession: %v", rpcErr)
	}

	var firstItem protocol.PendingInteraction
	select {
	case firstItem = <-req1Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for elicitation request on mgr1")
	}
	if firstItem.Kind != "question" || len(firstItem.Questions) != 1 {
		t.Fatalf("unexpected elicitation item: %+v", firstItem)
	}

	// Detach WITHOUT answering the pending elicitation request.
	// Must NOT cancel CLI stdin and must NOT emit spurious OnInteractionResolved.
	mgr1.Detach()
	if _, err := os.Stat(decisionLog); err == nil {
		t.Fatalf("Detach() must not send an elicitation cancel response to CLI stdin")
	}
	select {
	case ev := <-resolvedOnDetachCh:
		t.Fatalf("Detach() emitted unexpected OnInteractionResolved: %+v", ev)
	case <-time.After(100 * time.Millisecond):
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

	var replayed protocol.PendingInteraction
	select {
	case replayed = <-req2Ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for replayed ACP elicitation request on mgr2")
	}
	if replayed.Kind != "question" || len(replayed.Questions) != 1 {
		t.Fatalf("unexpected replayed elicitation item: %+v", replayed)
	}

	if rpcErr := mgr2.RespondInteraction(ctx, "agy", sid, InteractionResponse{
		InteractionID: replayed.InteractionID,
		Answers: map[string][]string{
			replayed.Questions[0].ID: {"staging"},
		},
	}); rpcErr != nil {
		t.Fatalf("mgr2.RespondInteraction: %v", rpcErr)
	}

	select {
	case err := <-turnDoneCh:
		if err != nil {
			t.Fatalf("ACP turn failed after answering replayed elicitation: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for ACP turn completion after elicitation response")
	}
}

func TestBrokerRingOverflowTriggersReplayDegraded(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	part1Seen := make(chan struct{}, 1)
	mgr1 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if strings.Contains(liveEventMarkdown(ev), "part1-") {
				select {
				case part1Seen <- struct{}{}:
				default:
				}
			}
		},
	})

	releaseFlood := filepath.Join(env.cfgDir, "overflow-release-flood")
	floodDone := filepath.Join(env.cfgDir, "overflow-flood-done")
	finishTurn := filepath.Join(env.cfgDir, "overflow-finish")
	sid, _, rpcErr := mgr1.CreateSession(ctx, "agy", env.projDir, PromptInput{
		Text: "overflow:" + releaseFlood + "|" + floodDone + "|" + finishTurn,
	}, ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession: %v", rpcErr)
	}

	select {
	case <-part1Seen:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for part1- on mgr1")
	}

	mgr1.Detach()

	// Flood >1000 frames (>512 KiB) while disconnected to force broker ring eviction (DroppedFrames > 0).
	if err := os.WriteFile(releaseFlood, []byte("go"), 0o600); err != nil {
		t.Fatalf("write releaseFlood: %v", err)
	}
	waitFileExists(t, floodDone, 10*time.Second)
	time.Sleep(100 * time.Millisecond)

	var degMu sync.Mutex
	var sawDegradedEvent bool
	var degReason string
	var scanCalls atomic.Int32
	mgr2 := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if ev.StreamDegraded {
				degMu.Lock()
				sawDegradedEvent = true
				degReason = ev.StreamDegradedReason
				degMu.Unlock()
			}
		},
		ScanSessionNow: func(_ context.Context, agentType, sessionID string) {
			if agentType == "agy" && sessionID == sid {
				scanCalls.Add(1)
			}
		},
	})
	defer mgr2.Shutdown(context.Background())

	if err := mgr2.AttachExisting(ctx); err != nil {
		t.Fatalf("mgr2.AttachExisting: %v", err)
	}
	mgr2.ReplayBuffered(ctx)

	live, rpcErr := mgr2.GetSessionLiveState(ctx, "agy", sid, env.projDir, false)
	if rpcErr != nil {
		t.Fatalf("mgr2.GetSessionLiveState: %v", rpcErr)
	}
	if !live.StreamDegraded {
		t.Fatalf("expected SessionLiveState.StreamDegraded == true after ring overflow, got %+v", live)
	}
	degMu.Lock()
	gotDegEv := sawDegradedEvent
	gotReason := degReason
	degMu.Unlock()
	if !gotDegEv || strings.TrimSpace(gotReason) == "" {
		t.Fatalf("expected OnLiveUpdate with StreamDegraded=true and non-empty reason, got saw=%v reason=%q", gotDegEv, gotReason)
	}
	if scanCalls.Load() == 0 {
		t.Fatalf("expected ScanSessionNow to be triggered on replay degradation")
	}

	// Cleanly release the turn so Shutdown finishes promptly.
	_ = os.WriteFile(finishTurn, []byte("done"), 0o600)
}

func TestCodexMidTurnStartRestartRecovery(t *testing.T) {
	t.Run("success_recovers_turn_id", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		mgr1 := env.newManager(ManagerCallbacks{})
		tid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession(codex): %v", rpcErr)
		}

		releaseFile := filepath.Join(env.cfgDir, "codex-delay-ok-release")
		startedMarker := filepath.Join(env.cfgDir, "codex-delay-ok-started")
		promptErrCh := make(chan *protocol.RPCError, 1)
		go func() {
			promptErrCh <- mgr1.SendPrompt(ctx, "codex", tid, env.projDir, PromptInput{
				Text: "delay-start-ok:" + releaseFile + "|" + startedMarker,
			}, ConfigPatch{})
		}()

		waitFileExists(t, startedMarker, 5*time.Second)

		// Detach while turn/start RPC is still in flight (before response or turn/started).
		mgr1.Detach()
		<-promptErrCh

		// Release turn/start response while disconnected.
		if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
			t.Fatalf("write releaseFile: %v", err)
		}
		time.Sleep(80 * time.Millisecond)

		var deltaMu sync.Mutex
		var sawDelta bool
		mgr2 := env.newManager(ManagerCallbacks{
			OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
				if strings.Contains(liveEventMarkdown(ev), "delayed-turn-ok") {
					deltaMu.Lock()
					sawDelta = true
					deltaMu.Unlock()
				}
			},
		})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}
		turnDoneCh := make(chan error, 2)
		mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
			if key.AgentType == "codex" && key.SessionID == tid {
				turnDoneCh <- err
			}
		})

		mgr2.ReplayBuffered(ctx)

		select {
		case err := <-turnDoneCh:
			if err != nil {
				t.Fatalf("expected delayed turn/start to succeed cleanly, got error: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for delayed Codex turn completion")
		}
		if mgr2.IsSessionBusy("codex", tid) {
			t.Fatalf("expected Codex session %s to be idle after completion", tid)
		}
		deltaMu.Lock()
		gotDelta := sawDelta
		deltaMu.Unlock()
		if !gotDelta {
			t.Fatalf("expected mgr2 to receive delayed-turn-ok delta")
		}
	})

	t.Run("jsonrpc_error_finishes_with_error", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		mgr1 := env.newManager(ManagerCallbacks{})
		tid, _, rpcErr := mgr1.OpenNewEmptySession(ctx, "codex", env.projDir, ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("OpenNewEmptySession(codex): %v", rpcErr)
		}

		releaseFile := filepath.Join(env.cfgDir, "codex-delay-err-release")
		startedMarker := filepath.Join(env.cfgDir, "codex-delay-err-started")
		promptErrCh := make(chan *protocol.RPCError, 1)
		go func() {
			promptErrCh <- mgr1.SendPrompt(ctx, "codex", tid, env.projDir, PromptInput{
				Text: "delay-start-err:" + releaseFile + "|" + startedMarker,
			}, ConfigPatch{})
		}()

		waitFileExists(t, startedMarker, 5*time.Second)

		// Detach while turn/start RPC is still in flight.
		mgr1.Detach()
		<-promptErrCh

		// Release turn/start JSON-RPC error response while disconnected.
		if err := os.WriteFile(releaseFile, []byte("go"), 0o600); err != nil {
			t.Fatalf("write releaseFile: %v", err)
		}
		time.Sleep(80 * time.Millisecond)

		mgr2 := env.newManager(ManagerCallbacks{})
		defer mgr2.Shutdown(context.Background())

		if err := mgr2.AttachExisting(ctx); err != nil {
			t.Fatalf("mgr2.AttachExisting: %v", err)
		}
		if !mgr2.IsSessionBusy("codex", tid) {
			t.Fatalf("expected reattached Codex thread %s to be busy before replaying error", tid)
		}

		turnDoneCh := make(chan error, 2)
		mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
			if key.AgentType == "codex" && key.SessionID == tid {
				turnDoneCh <- err
			}
		})

		mgr2.ReplayBuffered(ctx)

		select {
		case err := <-turnDoneCh:
			if err == nil || !strings.Contains(err.Error(), "rate limit exceeded") {
				t.Fatalf("expected turn/start JSON-RPC error 'rate limit exceeded', got %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for reattached Codex turn/start error recovery (session wedged in running)")
		}

		if mgr2.IsSessionBusy("codex", tid) {
			t.Fatalf("expected Codex session %s not to remain wedged in running after turn/start error", tid)
		}
		live, rpcErr := mgr2.GetSessionLiveState(ctx, "codex", tid, env.projDir, false)
		if rpcErr != nil {
			t.Fatalf("mgr2.GetSessionLiveState: %v", rpcErr)
		}
		if live.Status != "error" || live.LastOutcome == nil || live.LastOutcome.State != "error" {
			t.Fatalf("expected error status and TurnOutcome{State:error}, got status=%q outcome=%+v", live.Status, live.LastOutcome)
		}
	})
}

func TestDeterministicInteractionIDAcrossRestartDualBroker(t *testing.T) {
	for _, tc := range []struct {
		name         string
		agentType    string
		useBotBroker bool
	}{
		{name: "acp_primary", agentType: "agy", useBotBroker: false},
		{name: "acp_bot", agentType: "agy", useBotBroker: true},
		{name: "codex_primary", agentType: "codex", useBotBroker: false},
		{name: "codex_bot", agentType: "codex", useBotBroker: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := startBrokerTestEnv(t)
			if tc.useBotBroker {
				startTestBotBroker(t, env)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()

			req1Ch := make(chan protocol.PendingInteraction, 2)
			mgr1 := env.newManager(ManagerCallbacks{})
			mgr1.AddInteractionRequestedListener(func(_ SessionKey, item protocol.PendingInteraction) {
				req1Ch <- item
			})

			decisionLog := filepath.Join(env.cfgDir, "det-decision-"+tc.name+".json")
			promptText := "perm:|" + decisionLog
			decision := "allow-once"
			if tc.agentType == "codex" {
				promptText = "approve:" + decisionLog
				decision = "accept"
			}
			sid, _, rpcErr := mgr1.CreateSession(ctx, tc.agentType, env.projDir, PromptInput{Text: promptText}, ConfigPatch{
				UseBotBroker: tc.useBotBroker,
			})
			if rpcErr != nil {
				t.Fatalf("CreateSession(%s): %v", tc.agentType, rpcErr)
			}

			var item1 protocol.PendingInteraction
			select {
			case item1 = <-req1Ch:
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for pending interaction on mgr1")
			}
			if !strings.HasPrefix(item1.InteractionID, "int-") {
				t.Fatalf("expected deterministic int- prefix, got %q", item1.InteractionID)
			}

			mgr1.Detach()

			mgr2 := env.newManager(ManagerCallbacks{})
			defer mgr2.Shutdown(context.Background())

			if err := mgr2.AttachExisting(ctx); err != nil {
				t.Fatalf("mgr2.AttachExisting: %v", err)
			}

			turnDoneCh := make(chan error, 2)
			mgr2.AddTurnFinishedListener(func(key SessionKey, err error) {
				if key.AgentType == tc.agentType && key.SessionID == sid {
					turnDoneCh <- err
				}
			})

			mgr2.ReplayBuffered(ctx)

			// Immediately after ReplayBuffered returns (no sleep/polling), the pending interaction
			// must already be synchronously registered with the exact same deterministic interaction_id.
			live, rpcErr := mgr2.GetSessionLiveState(ctx, tc.agentType, sid, env.projDir, false)
			if rpcErr != nil {
				t.Fatalf("mgr2.GetSessionLiveState: %v", rpcErr)
			}
			if len(live.PendingInteractions) != 1 {
				t.Fatalf("expected 1 synchronously registered pending interaction immediately after ReplayBuffered, got %d", len(live.PendingInteractions))
			}
			if live.PendingInteractions[0].InteractionID != item1.InteractionID {
				t.Fatalf("interaction_id changed across restart: before=%q after=%q", item1.InteractionID, live.PendingInteractions[0].InteractionID)
			}

			if rpcErr := mgr2.RespondInteraction(ctx, tc.agentType, sid, InteractionResponse{
				InteractionID: item1.InteractionID,
				Decision:      decision,
			}); rpcErr != nil {
				t.Fatalf("mgr2.RespondInteraction: %v", rpcErr)
			}

			select {
			case err := <-turnDoneCh:
				if err != nil {
					t.Fatalf("turn finished with error after deterministic interaction response: %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for turn completion after responding to replayed interaction")
			}
		})
	}
}

func TestDetachDrainsInFlightStdoutBeforeSnapshotSync(t *testing.T) {
	env := startBrokerTestEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Ensure a real broker process via a direct broker client so we can inspect persisted metadata.
	bc, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{})
	if err != nil {
		t.Fatalf("broker.Dial: %v", err)
	}
	defer bc.Close()

	// Create a manager with an OnLiveUpdate hook that blocks while frame 2 is being dispatched,
	// so Detach() races directly with the in-flight OnStdout dispatch.
	inFlightStarted := make(chan struct{})
	releaseInFlight := make(chan struct{})
	var blockedOnce sync.Once

	mgr := env.newManager(ManagerCallbacks{
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if strings.Contains(liveEventMarkdown(ev), "INFLIGHT-DELTA") {
				blockedOnce.Do(func() {
					close(inFlightStarted)
					<-releaseInFlight
				})
			}
		},
	})
	mgr.streamThrottle = time.Nanosecond // emit immediately on every delta

	// Wire a broker-backed Codex connection into mgr + its CodexDriver.
	drv := mgr.drivers["codex"].(*CodexDriver)
	mgr.brokerMu.Lock()
	mgr.brokerClient = bc
	mgr.brokerClientGen = 1
	mgr.brokerMu.Unlock()

	procSnap, err := bc.EnsureProc(ctx, broker.EnsureProcRequest{
		AgentType: "codex",
	})
	if err != nil {
		t.Fatalf("EnsureProc: %v", err)
	}

	conn := newBrokerJSONRPCConn(ctx, bc, procSnap.ProcID, "", 0, rpcHandlers{
		OnNotification: drv.handleNotification,
	})
	drv.mu.Lock()
	drv.conn = conn
	drv.threads["th-detach-race"] = &codexThreadMeta{
		threadID:     "th-detach-race",
		projectPath:  env.projDir,
		turnActive:   true,
		activeTurnID: "turn-1",
	}
	drv.mu.Unlock()

	key := SessionKey{AgentType: "codex", SessionID: "th-detach-race"}
	mgr.mu.Lock()
	mgr.sessions[key] = &managedSession{
		key:         key,
		projectPath: env.projDir,
		status:      "running",
		pending:     make(map[string]protocol.PendingInteraction),
		activeTurn: &activeTurnState{
			turnID: "turn-1",
		},
	}
	mgr.mu.Unlock()

	mgr.brokerMu.Lock()
	mgr.brokerConns[procSnap.ProcID] = conn
	mgr.brokerMu.Unlock()

	handlers := mgr.brokerClientHandlers(1)
	deltaLine := []byte(`{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"th-detach-race","turnId":"turn-1","itemId":"item-1","delta":"INFLIGHT-DELTA"}}`)

	// Kick off an in-flight OnStdout dispatch on another goroutine.
	stdoutDone := make(chan struct{})
	go func() {
		defer close(stdoutDone)
		handlers.OnStdout(procSnap.ProcID, 7, deltaLine, false)
	}()

	select {
	case <-inFlightStarted:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for in-flight OnStdout dispatch to reach OnLiveUpdate")
	}

	// Start Detach() while OnStdout(seq=7) is still mid-dispatch.
	detachDone := make(chan struct{})
	go func() {
		defer close(detachDone)
		mgr.Detach()
	}()

	// Detach MUST NOT finish before the in-flight OnStdout dispatch completes.
	select {
	case <-detachDone:
		t.Fatalf("Detach() completed while OnStdout(seq=7) was still in-flight")
	case <-time.After(80 * time.Millisecond):
	}

	// Unblock OnStdout(seq=7) and wait for both OnStdout and Detach to finish.
	close(releaseInFlight)
	select {
	case <-stdoutDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for OnStdout to finish")
	}
	select {
	case <-detachDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for Detach() to finish")
	}

	// Inspect the broker's persisted session metadata via a fresh Status query.
	st, err := broker.QueryStatus(ctx, broker.DefaultSocketPath(env.cfgDir))
	if err != nil {
		t.Fatalf("QueryStatus: %v", err)
	}
	var persisted *codexPersistedThread
	for _, p := range st.Procs {
		if p.ProcID != procSnap.ProcID {
			continue
		}
		if raw, ok := p.Sessions["th-detach-race"]; ok {
			var pt codexPersistedThread
			if err := json.Unmarshal(raw, &pt); err != nil {
				t.Fatalf("unmarshal persisted thread: %v", err)
			}
			persisted = &pt
		}
	}
	if persisted == nil || persisted.ActiveTurnSnapshot == nil {
		t.Fatalf("expected persisted ActiveTurnSnapshot after Detach, got %+v", persisted)
	}
	if persisted.ActiveTurnSnapshot.LastAckedBrokerSeq != 7 {
		t.Fatalf("expected LastAckedBrokerSeq=7, got %d", persisted.ActiveTurnSnapshot.LastAckedBrokerSeq)
	}
	gotMD := joinLiveSegmentsMarkdown(persisted.ActiveTurnSnapshot.Segments)
	if gotMD != "INFLIGHT-DELTA" {
		t.Fatalf("expected persisted snapshot to contain INFLIGHT-DELTA matching seq=7, got %q", gotMD)
	}
}

func TestMultiSessionSharedBrokerReplayDeduplicatesAlreadySnapshottedDeltas(t *testing.T) {
	t.Run("codex_shared_proc", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		// Use a tiny fake script that emits 5 scripted Codex delta frames across thread A and thread B.
		script := filepath.Join(env.cfgDir, "codex-multi-replay.sh")
		scriptBody := `#!/bin/sh
echo '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"th-A","turnId":"turn-A","itemId":"iA","delta":"A1-"}}'
echo '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"th-B","turnId":"turn-B","itemId":"iB","delta":"B1-"}}'
echo '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"th-B","turnId":"turn-B","itemId":"iB","delta":"B2-"}}'
echo '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"th-B","turnId":"turn-B","itemId":"iB","delta":"B3"}}'
echo '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"th-A","turnId":"turn-A","itemId":"iA","delta":"A2"}}'
sleep 30
`
		if err := os.WriteFile(script, []byte(scriptBody), 0o700); err != nil {
			t.Fatalf("write script: %v", err)
		}

		// Update broker config to allow this script as codex binary.
		env.cfg.CLIPolicies["codex"] = config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true, BinaryPath: script}
		if err := config.Save(filepath.Join(env.cfgDir, "config.yaml"), env.cfg); err != nil {
			t.Fatalf("config.Save: %v", err)
		}

		// Dial broker, spawn the process, wait until all 5 frames are buffered, and seed metadata:
		//   th-A has LastAckedBrokerSeq=0 (no snapshot yet -> forces proc cursor.afterSeq=0)
		//   th-B has LastAckedBrokerSeq=3 with snapshot already containing "B1-B2-"
		bc, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{ManualAck: true})
		if err != nil {
			t.Fatalf("broker.Dial: %v", err)
		}
		procSnap, err := bc.EnsureProc(ctx, broker.EnsureProcRequest{
			AgentType: "codex",
		})
		if err != nil {
			t.Fatalf("EnsureProc: %v", err)
		}

		// Wait until broker has buffered all 5 stdout lines from the script.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			st, stErr := bc.Status(ctx)
			if stErr == nil && st != nil {
				found := false
				for _, p := range st.Procs {
					if p.ProcID == procSnap.ProcID && p.BufferEndSeq >= 5 {
						found = true
						break
					}
				}
				if found {
					break
				}
			}
			time.Sleep(20 * time.Millisecond)
		}

		metaA, _ := json.Marshal(codexPersistedThread{
			ThreadID:     "th-A",
			ProjectPath:  env.projDir,
			TurnActive:   true,
			ActiveTurnID: "turn-A",
		})
		metaB, _ := json.Marshal(codexPersistedThread{
			ThreadID:     "th-B",
			ProjectPath:  env.projDir,
			TurnActive:   true,
			ActiveTurnID: "turn-B",
			ActiveTurnSnapshot: &ActiveTurnSnapshot{
				LiveRevision: 4,
				TurnID:       "turn-B",
				Segments: []protocol.LiveSegment{
					{SegmentID: "iB", Status: "streaming", Markdown: "B1-B2-"},
				},
				LastAckedBrokerSeq: 3,
			},
		})
		_ = bc.UpsertSession(procSnap.ProcID, "th-A", metaA)
		_ = bc.UpsertSession(procSnap.ProcID, "th-B", metaB)
		_, _ = bc.Status(ctx) // barrier
		_ = bc.Close()

		// Attach + Replay with a fresh Manager.
		mgr := env.newManager(ManagerCallbacks{})
		defer mgr.Shutdown(context.Background())

		if err := mgr.AttachExisting(ctx); err != nil {
			t.Fatalf("AttachExisting: %v", err)
		}
		mgr.ReplayBuffered(ctx)

		liveA, rpcErr := mgr.GetSessionLiveState(ctx, "codex", "th-A", env.projDir, false)
		if rpcErr != nil {
			t.Fatalf("GetSessionLiveState(th-A): %v", rpcErr)
		}
		if liveStateMarkdown(liveA) != "A1-A2" {
			t.Fatalf("expected th-A to receive full replayed text 'A1-A2', got %q", liveStateMarkdown(liveA))
		}

		liveB, rpcErr := mgr.GetSessionLiveState(ctx, "codex", "th-B", env.projDir, false)
		if rpcErr != nil {
			t.Fatalf("GetSessionLiveState(th-B): %v", rpcErr)
		}
		if liveStateMarkdown(liveB) != "B1-B2-B3" {
			t.Fatalf("expected th-B to deduplicate already-snapshotted seq<=3 and apply seq=4 ('B1-B2-B3'), got %q", liveStateMarkdown(liveB))
		}
	})

	t.Run("acp_shared_proc", func(t *testing.T) {
		env := startBrokerTestEnv(t)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		script := filepath.Join(env.cfgDir, "acp-multi-replay.sh")
		scriptBody := `#!/bin/sh
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-A","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"A1-"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-B","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"B1-"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-B","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"B2-"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-B","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"B3"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-A","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"A2"}}}}'
sleep 30
`
		if err := os.WriteFile(script, []byte(scriptBody), 0o700); err != nil {
			t.Fatalf("write script: %v", err)
		}

		env.cfg.CLIPolicies["agy"] = config.CLIPolicy{DefaultPermission: "default", AllowFullAccess: true, BinaryPath: script}
		if err := config.Save(filepath.Join(env.cfgDir, "config.yaml"), env.cfg); err != nil {
			t.Fatalf("config.Save: %v", err)
		}

		bc, _, err := broker.Dial(ctx, env.sockPath, broker.ClientHandlers{ManualAck: true})
		if err != nil {
			t.Fatalf("broker.Dial: %v", err)
		}
		procSnap, err := bc.EnsureProc(ctx, broker.EnsureProcRequest{
			AgentType: "agy",
		})
		if err != nil {
			t.Fatalf("EnsureProc: %v", err)
		}

		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			st, stErr := bc.Status(ctx)
			if stErr == nil && st != nil {
				found := false
				for _, p := range st.Procs {
					if p.ProcID == procSnap.ProcID && p.BufferEndSeq >= 5 {
						found = true
						break
					}
				}
				if found {
					break
				}
			}
			time.Sleep(20 * time.Millisecond)
		}

		metaA, _ := json.Marshal(acpPersistedSession{
			SessionID:   "s-A",
			ProjectPath: env.projDir,
			ActiveTurn:  true,
			TurnID:      "turn-A",
		})
		metaB, _ := json.Marshal(acpPersistedSession{
			SessionID:   "s-B",
			ProjectPath: env.projDir,
			ActiveTurn:  true,
			TurnID:      "turn-B",
			ActiveTurnSnapshot: &ActiveTurnSnapshot{
				LiveRevision: 4,
				TurnID:       "turn-B",
				Segments: []protocol.LiveSegment{
					{SegmentID: "seg-1", Status: "streaming", Markdown: "B1-B2-"},
				},
				LastAckedBrokerSeq: 3,
			},
		})
		_ = bc.UpsertSession(procSnap.ProcID, "s-A", metaA)
		_ = bc.UpsertSession(procSnap.ProcID, "s-B", metaB)
		_, _ = bc.Status(ctx)
		_ = bc.Close()

		mgr := env.newManager(ManagerCallbacks{})
		defer mgr.Shutdown(context.Background())

		if err := mgr.AttachExisting(ctx); err != nil {
			t.Fatalf("AttachExisting: %v", err)
		}
		mgr.ReplayBuffered(ctx)

		liveA, rpcErr := mgr.GetSessionLiveState(ctx, "agy", "s-A", env.projDir, false)
		if rpcErr != nil {
			t.Fatalf("GetSessionLiveState(s-A): %v", rpcErr)
		}
		if liveStateMarkdown(liveA) != "A1-A2" {
			t.Fatalf("expected s-A to receive full replayed text 'A1-A2', got %q", liveStateMarkdown(liveA))
		}

		liveB, rpcErr := mgr.GetSessionLiveState(ctx, "agy", "s-B", env.projDir, false)
		if rpcErr != nil {
			t.Fatalf("GetSessionLiveState(s-B): %v", rpcErr)
		}
		if liveStateMarkdown(liveB) != "B1-B2-B3" {
			t.Fatalf("expected s-B to deduplicate already-snapshotted seq<=3 and apply seq=4 ('B1-B2-B3'), got %q", liveStateMarkdown(liveB))
		}
	})
}
