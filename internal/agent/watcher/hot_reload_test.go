package watcher

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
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
	_ = os.MkdirAll(rootA, 0o755)
	_ = os.MkdirAll(rootB, 0o755)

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
			{AgentType: "codex", SessionID: "s-bot", ProjectPath: rootA},
		},
	}
	aAgy := &hotReloadStubAdapter{name: "agy"}

	mgr := NewManager(cfg, nil, nil, []adapters.AgentAdapter{aCodex, aAgy}, nil)
	mgr.SetBotSessionLookup(func(agentType, sessionID string) bool {
		return agentType == "codex" && sessionID == "s-bot"
	})
	defer mgr.Stop()

	// Seed a cached session in rootA and a bot session (which must be preserved when rootA is removed).
	mgr.mu.Lock()
	mgr.sessions["codex:s-user"] = cachedSession{
		rec:   adapters.SessionRecord{AgentType: "codex", SessionID: "s-user", ProjectPath: rootA},
		isBot: false,
	}
	mgr.sessions["codex:s-bot"] = cachedSession{
		rec:   adapters.SessionRecord{AgentType: "codex", SessionID: "s-bot", ProjectPath: rootA},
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
