package main

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestParseCoworkerTurnStallHardSecEnv(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int
	}{
		{"empty defaults to 3600", "", coworker.DefaultTurnStallHardSec},
		{"whitespace defaults to 3600", "   ", coworker.DefaultTurnStallHardSec},
		{"valid 1800", "1800", 1800},
		{"min boundary 60", "60", 60},
		{"max boundary 3600", "3600", 3600},
		{"below min 30 clamped to 60", "30", 60},
		{"above max 7200 capped to 3600", "7200", 3600},
		{"int64 overflow string falls back safely to 3600", "999999999999999999999999999999", 3600},
		{"huge valid int above duration limit capped before multiply", "9223372036854775807", 3600},
		{"zero falls back to 3600", "0", 3600},
		{"negative falls back to 3600", "-120", 3600},
		{"non-numeric falls back to 3600", "abc", 3600},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseCoworkerTurnStallHardSecEnv(tc.raw); got != tc.want {
				t.Fatalf("parseCoworkerTurnStallHardSecEnv(%q) = %d, want %d", tc.raw, got, tc.want)
			}
		})
	}
}

type earlyEventMockDriver struct {
	cb         runtime.DriverCallbacks
	onSendHook func(sessionID string)
	nextID     atomic.Int64
}

func (d *earlyEventMockDriver) AgentType() string                   { return "codex" }
func (d *earlyEventMockDriver) Available(_ config.CLIPolicy) bool   { return true }
func (d *earlyEventMockDriver) SetCallbacks(cb runtime.DriverCallbacks) { d.cb = cb }
func (d *earlyEventMockDriver) ListCatalog(_ context.Context, _ config.CLIPolicy, _ string) (*protocol.CLICatalog, error) {
	return &protocol.CLICatalog{AgentType: "codex"}, nil
}
func (d *earlyEventMockDriver) OpenSession(_ context.Context, req runtime.OpenSessionRequest) (*runtime.ActiveSessionSnapshot, error) {
	id := req.SessionID
	if id == "" {
		id = "early-sess-" + string(rune('a'+d.nextID.Add(1)))
	}
	return &runtime.ActiveSessionSnapshot{
		SessionID: id,
		Config:    protocol.SessionConfigState{RuntimeActive: true},
	}, nil
}
func (d *earlyEventMockDriver) UpdateConfig(_ context.Context, _ string, _ runtime.ConfigPatch, _ config.CLIPolicy) (*protocol.SessionConfigState, error) {
	return &protocol.SessionConfigState{RuntimeActive: true}, nil
}
func (d *earlyEventMockDriver) SendPrompt(_ context.Context, sessionID string, _ runtime.PromptInput, _ *runtime.ConfigPatch, _ config.CLIPolicy) error {
	if d.onSendHook != nil {
		d.onSendHook(sessionID)
	}
	return nil
}
func (d *earlyEventMockDriver) RespondInteraction(_ context.Context, _ string, _ runtime.InteractionResponse) error {
	return nil
}
func (d *earlyEventMockDriver) CancelTurn(_ context.Context, _ string) error   { return nil }
func (d *earlyEventMockDriver) CloseSession(_ context.Context, _ string) error { return nil }
func (d *earlyEventMockDriver) EvictIdleProcess(_ context.Context, _ time.Duration) {
}
func (d *earlyEventMockDriver) Shutdown(_ context.Context) error { return nil }

func TestClassifyCoworkerInternalSessionEarlyCreateWindow(t *testing.T) {
	tmp := t.TempDir()
	globalDir := filepath.Join(tmp, ".hydra")
	projectDir := filepath.Join(tmp, "my-repo")
	globalCWDir := filepath.Join(globalDir, "coworkers", "alpha")
	localCWDir := filepath.Join(projectDir, ".hydra", "coworkers", "beta")
	workroomScratchDir := filepath.Join(globalDir, "workrooms", "rm-1", "scratch")
	workroomWorktreeDir := filepath.Join(globalDir, "workroom-worktrees", "rm-1", "m1")
	for _, d := range []string{globalCWDir, localCWDir, workroomScratchDir, workroomWorktreeDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	st, err := coworker.OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	roster := coworker.NewRoster(globalDir, st, nil)
	cwMgr, err := coworker.NewManager(coworker.ManagerConfig{
		MachineID: "m-main-test",
		GlobalDir: globalDir,
		Store:     st,
		Roster:    roster,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(cwMgr.Shutdown)

	var (
		rtMgr                 *runtime.Manager
		mainInteractionsEmit  atomic.Int32
		mainLiveUpdatesEmit   atomic.Int32
		checkedDuringSend     atomic.Bool
	)
	drv := &earlyEventMockDriver{}
	cfg := &config.Config{
		MachineID:    "m-main-test",
		Mode:         config.ModeControl,
		EnabledCLIs:  []string{"codex"},
		AllowedRoots: []string{tmp},
	}
	rtMgr = runtime.NewManager(cfg, nil, []runtime.Driver{drv}, runtime.ManagerCallbacks{
		OnInteractionRequested: func(_ context.Context, ev protocol.InteractionRequestedEvent) {
			if _, suppress := classifyCoworkerInternalSession(cwMgr, rtMgr, ev.AgentType, ev.SessionID); suppress {
				return
			}
			mainInteractionsEmit.Add(1)
		},
		OnLiveUpdate: func(_ context.Context, ev protocol.SessionLiveUpdateEvent) {
			if isSetup, suppress := classifyCoworkerInternalSession(cwMgr, rtMgr, ev.AgentType, ev.SessionID); suppress {
				if isSetup {
					cwMgr.OnRuntimeLiveUpdate(ev)
				}
				return
			}
			mainLiveUpdatesEmit.Add(1)
		},
	})
	t.Cleanup(func() { rtMgr.Shutdown(context.Background()) })

	// Simulate an early interaction & live update fired synchronously inside SendPrompt
	// BEFORE CreateSession returns (so cwMgr.IsSetupSession is still false!).
	drv.onSendHook = func(sessionID string) {
		checkedDuringSend.Store(true)
		if gotPath := rtMgr.SessionProjectPath("codex", sessionID); gotPath == "" {
			t.Errorf("SessionProjectPath empty during SendPrompt window for %s", sessionID)
		}
		key := runtime.SessionKey{AgentType: "codex", SessionID: sessionID}
		if drv.cb.OnInteractionRequested != nil {
			drv.cb.OnInteractionRequested(key, protocol.PendingInteraction{
				InteractionID: "early-int-1",
				AgentType:     "codex",
				SessionID:     sessionID,
				Kind:          "approval",
				Title:         "Early approval",
			})
		}
		if drv.cb.OnContentDelta != nil {
			drv.cb.OnContentDelta(key, "turn-1", "seg-1", "early stream chunk")
		}
	}

	// 1. Global coworker dir AND project-local coworker dir must BOTH suppress main events
	//    even though setupBySessionKey has NOT been registered yet.
	for _, internalDir := range []string{globalCWDir, localCWDir} {
		checkedDuringSend.Store(false)
		sid, _, rpcErr := rtMgr.CreateSession(context.Background(), "codex", internalDir, runtime.PromptInput{Text: "hi"}, runtime.ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("CreateSession(%s): %+v", internalDir, rpcErr)
		}
		if !checkedDuringSend.Load() {
			t.Fatalf("expected onSendHook to execute during CreateSession(%s)", internalDir)
		}
		if got := rtMgr.SessionProjectPath("codex", sid); got != internalDir {
			t.Fatalf("SessionProjectPath(%s) = %q, want %q", sid, got, internalDir)
		}
		if isSetup, suppress := classifyCoworkerInternalSession(cwMgr, rtMgr, "codex", sid); isSetup || !suppress {
			t.Fatalf("expected (isSetup=false, suppress=true) for internal dir %q, got (%v, %v)", internalDir, isSetup, suppress)
		}
	}
	if gotI, gotL := mainInteractionsEmit.Load(), mainLiveUpdatesEmit.Load(); gotI != 0 || gotL != 0 {
		t.Fatalf("expected 0 main-channel events leaked for coworker config dirs, got interactions=%d liveUpdates=%d", gotI, gotL)
	}

	// 2. Workroom scratch & worktree sessions MUST NOT be suppressed so embedded
	//    WorkroomMemberView keeps receiving live updates and interaction approvals.
	for _, memberDir := range []string{workroomScratchDir, workroomWorktreeDir} {
		beforeI := mainInteractionsEmit.Load()
		beforeL := mainLiveUpdatesEmit.Load()
		sidMember, _, rpcErr := rtMgr.CreateSession(context.Background(), "codex", memberDir, runtime.PromptInput{Text: "workroom turn"}, runtime.ConfigPatch{})
		if rpcErr != nil {
			t.Fatalf("CreateSession(%s): %+v", memberDir, rpcErr)
		}
		if isSetup, suppress := classifyCoworkerInternalSession(cwMgr, rtMgr, "codex", sidMember); isSetup || suppress {
			t.Fatalf("expected Workroom member dir %q NOT to be suppressed, got (%v, %v)", memberDir, isSetup, suppress)
		}
		if mainInteractionsEmit.Load() <= beforeI || mainLiveUpdatesEmit.Load() <= beforeL {
			t.Fatalf("expected Workroom member dir %q to emit both interaction & live_update events", memberDir)
		}
	}

	// 3. Normal user project session must NOT be suppressed.
	beforeI := mainInteractionsEmit.Load()
	beforeL := mainLiveUpdatesEmit.Load()
	sidUser, _, rpcErr := rtMgr.CreateSession(context.Background(), "codex", projectDir, runtime.PromptInput{Text: "hello"}, runtime.ConfigPatch{})
	if rpcErr != nil {
		t.Fatalf("CreateSession(projectDir): %+v", rpcErr)
	}
	if isSetup, suppress := classifyCoworkerInternalSession(cwMgr, rtMgr, "codex", sidUser); isSetup || suppress {
		t.Fatalf("expected normal project session NOT to be suppressed, got (%v, %v)", isSetup, suppress)
	}
	if mainInteractionsEmit.Load() <= beforeI || mainLiveUpdatesEmit.Load() <= beforeL {
		t.Fatalf("expected normal project session events to reach main channel")
	}
}
