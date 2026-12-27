package watcher

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
)

type hotReloadStubAdapter struct {
	adapters.AgentAdapter
	name    string
	records []adapters.SessionRecord
}

func (a *hotReloadStubAdapter) Name() string       { return a.name }
func (a *hotReloadStubAdapter) BinaryName() string { return a.name }
func (a *hotReloadStubAdapter) WatchRoots() []string {
	return nil
}
func (a *hotReloadStubAdapter) Discover(context.Context, []string) ([]adapters.SessionRecord, error) {
	return a.records, nil
}

func TestWatcherUpdateConfigHotReloadRaceFree(t *testing.T) {
	tmp := t.TempDir()
	rootA := filepath.Join(tmp, "rootA")
	rootB := filepath.Join(tmp, "rootB")
	wtDir := filepath.Join(tmp, "worktrees")
	botWorkDir := filepath.Join(wtDir, "bot-1")
	_ = os.MkdirAll(rootA, 0o755)
	_ = os.MkdirAll(rootB, 0o755)
	_ = os.MkdirAll(botWorkDir, 0o755)

	st, err := store.Open(filepath.Join(tmp, "state.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	cfg := &config.Config{
		MachineID:    "m-watch-1",
		MachineName:  "OldWatch",
		Mode:         config.ModeControl,
		AllowedRoots: []string{rootA},
		EnabledCLIs:  []string{"codex"},
		CLIPolicies: map[string]config.CLIPolicy{
			"codex": {DefaultPermission: "default", AllowFullAccess: true},
			"agy":   {DefaultPermission: "default", AllowFullAccess: true},
		},
	}
	aCodex := &hotReloadStubAdapter{
		name: "codex",
		records: []adapters.SessionRecord{
			{AgentType: "codex", SessionID: "s-bot", ProjectPath: botWorkDir},
		},
	}
	aAgy := &hotReloadStubAdapter{name: "agy"}

	mgr := NewManager(cfg, st, nil, []adapters.AgentAdapter{aCodex, aAgy}, nil)
	mgr.SetBotSessionResolver(wtDir, func(agentType, sessionID string) (string, string, bool) {
		if agentType == "codex" && sessionID == "s-bot" {
			return botWorkDir, rootB, true
		}
		return "", "", false
	})
	defer mgr.Stop()

	// Seed a cached session in rootA and a bot session (which must be preserved when rootA is removed).
	mgr.mu.Lock()
	mgr.sessions["codex:s-user"] = cachedSession{
		rec:   adapters.SessionRecord{AgentType: "codex", SessionID: "s-user", ProjectPath: rootA},
		isBot: false,
	}
	mgr.sessions["codex:s-bot"] = cachedSession{
		rec:   adapters.SessionRecord{AgentType: "codex", SessionID: "s-bot", ProjectPath: botWorkDir},
		isBot: true,
	}
	mgr.mu.Unlock()

	if _, ok := mgr.enabledAdapters()["agy"]; ok {
		t.Fatalf("expected agy disabled initially")
	}

	// Concurrent readers under -race while UpdateConfig hot-swaps allowed_roots, enabled_clis, and machine_name.
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					_ = mgr.currentConfig().MachineName
					_ = mgr.enabledAdapters()
				}
			}
		}()
	}

	next := config.Clone(cfg)
	next.MachineName = "NewWatch"
	next.AllowedRoots = []string{rootB}
	next.EnabledCLIs = []string{"codex", "agy"}
	mgr.UpdateConfig(next)

	close(stop)
	wg.Wait()

	// Run a synchronous TriggerScan so we deterministically verify state after rescan completes.
	mgr.TriggerScan(context.Background())

	if mgr.currentConfig().MachineName != "NewWatch" {
		t.Fatalf("expected MachineName=NewWatch, got %q", mgr.currentConfig().MachineName)
	}
	if _, ok := mgr.enabledAdapters()["agy"]; !ok {
		t.Fatalf("expected agy enabled after UpdateConfig")
	}

	mgr.mu.Lock()
	_, userStillCached := mgr.sessions["codex:s-user"]
	_, botStillCached := mgr.sessions["codex:s-bot"]
	mgr.mu.Unlock()

	if userStillCached {
		t.Fatalf("expected user session under removed rootA to be purged")
	}
	if !botStillCached {
		t.Fatalf("expected bot session to be preserved across root change")
	}
}
