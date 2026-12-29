package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
)

func writeFakePathCLI(t *testing.T, dir, name, versionTag, modelID string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	scriptPath := filepath.Join(dir, name)
	script := fmt.Sprintf(`#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -z "$id" ] && id=1
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"protocolVersion":1,"userAgent":"%s","pid":%%d,"bin":"%s"}}\n' "$id" "$$"
      ;;
    *'"method":"model/list"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"data":[{"id":"%s","model":"%s","displayName":"%s","isDefault":true,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}]}}\n' "$id"
      ;;
    *'"method":"skills/list"'*)
      printf '{"jsonrpc":"2.0","id":%%s,"result":{"data":[]}}\n' "$id"
      ;;
  esac
done
`, versionTag, scriptPath, modelID, modelID, modelID)
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake CLI %s: %v", scriptPath, err)
	}
	return scriptPath
}

// TestAttachExistingRetiresIdleChangedBinaryProcAndPreservesActiveSession verifies
// that when agent-server restarts with a new PATH and attaches to a live broker:
//  1. A process with live sessions (agy:) stays 100% alive with identical PID;
//  2. An idle zero-session proc (codex:) whose resolved binary changed in the new
//     PATH is cleanly retired during AttachExisting;
//  3. The next ListCatalog("codex") spawns the new binary from the updated PATH
//     and returns the new version's model list.
func TestAttachExistingRetiresIdleChangedBinaryProcAndPreservesActiveSession(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("runtime-broker UDS tests are Unix-only")
	}
	root, err := os.MkdirTemp("/tmp", "hb-env-")
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })

	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}
	oldDir := filepath.Join(root, "bin-old")
	newDir := filepath.Join(root, "bin-new")
	oldAgy := writeFakePathCLI(t, oldDir, "agy", "agy-v1", "agy-old")
	oldCodex := writeFakePathCLI(t, oldDir, "codex", "codex-v1", "gpt-4o-old")
	newCodex := writeFakePathCLI(t, newDir, "codex", "codex-v2", "gpt-5.4-new")

	cfg := &config.Config{
		EnabledCLIs: []string{"agy", "codex"},
		CLIPolicies: map[string]config.CLIPolicy{
			"agy":   {},
			"codex": {},
		},
	}
	if err := config.Save(filepath.Join(cfgDir, "config.yaml"), cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}

	sep := string(os.PathListSeparator)
	sysPath := "/usr/bin:/bin"
	if cur := os.Getenv("PATH"); cur != "" {
		sysPath = cur
	}
	oldPath := oldDir + sep + sysPath
	newPath := newDir + sep + oldDir + sep + sysPath

	// Start real broker under oldPath.
	t.Setenv("PATH", oldPath)
	sockPath := filepath.Join(root, "b.sock")
	lockPath := filepath.Join(root, "b.lock")
	botSockPath := filepath.Join(root, "bot-absent.sock")

	srv, err := broker.NewServer(broker.Options{
		ConfigDir:   cfgDir,
		SocketPath:  sockPath,
		LockPath:    lockPath,
		IdleExitTTL: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	srvDone := make(chan error, 1)
	go func() { srvDone <- srv.Serve(srvCtx) }()
	t.Cleanup(func() {
		srvCancel()
		select {
		case <-srvDone:
		case <-time.After(5 * time.Second):
		}
	})

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := broker.QueryStatus(context.Background(), sockPath); err == nil {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Pre-populate broker with:
	// - agy: holding a live session (must survive untouched)
	// - codex: initialized but zero sessions (idle old binary, must be retired on PATH upgrade)
	c1, _, err := broker.Dial(context.Background(), sockPath, broker.ClientHandlers{
		SpawnEnv: []string{"PATH=" + oldPath},
	})
	if err != nil {
		t.Fatalf("Dial c1: %v", err)
	}
	agySnap, err := c1.EnsureProc(context.Background(), broker.EnsureProcRequest{AgentType: "agy"})
	if err != nil {
		t.Fatalf("EnsureProc agy: %v", err)
	}
	if agySnap.Binary != oldAgy {
		t.Fatalf("agySnap.Binary = %q, want %q", agySnap.Binary, oldAgy)
	}
	if err := c1.SetInitResult(agySnap.ProcID, json.RawMessage(`{"protocolVersion":1}`)); err != nil {
		t.Fatalf("SetInitResult agy: %v", err)
	}
	if err := c1.UpsertSession(agySnap.ProcID, "sess-active-1", json.RawMessage(`{"session_id":"sess-active-1","project_path":"/tmp","active_turn":true}`)); err != nil {
		t.Fatalf("UpsertSession agy: %v", err)
	}

	codexOldSnap, err := c1.EnsureProc(context.Background(), broker.EnsureProcRequest{AgentType: "codex"})
	if err != nil {
		t.Fatalf("EnsureProc codex: %v", err)
	}
	if codexOldSnap.Binary != oldCodex {
		t.Fatalf("codexOldSnap.Binary = %q, want %q", codexOldSnap.Binary, oldCodex)
	}
	if err := c1.SetInitResult(codexOldSnap.ProcID, json.RawMessage(`{"userAgent":"codex-v1"}`)); err != nil {
		t.Fatalf("SetInitResult codex: %v", err)
	}
	_ = c1.Close()

	// Simulate restarted agent-server with upgraded systemd PATH.
	t.Setenv("PATH", newPath)

	agyDrv := NewACPDriver(ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy"})
	codexDrv := NewCodexDriver(CodexDriverOptions{})
	mgr := NewManager(cfg, nil, []Driver{agyDrv, codexDrv}, ManagerCallbacks{})
	mgr.SetBrokerConfig(broker.SpawnOptions{ConfigDir: cfgDir, SocketPath: sockPath, LockPath: lockPath})
	mgr.SetBotBrokerConfig(broker.SpawnOptions{ConfigDir: cfgDir, SocketPath: botSockPath, BotMode: true})
	t.Cleanup(func() {
		mgr.Detach()
	})

	if err := mgr.AttachExisting(context.Background()); err != nil {
		t.Fatalf("AttachExisting: %v", err)
	}

	// Verify broker status immediately after AttachExisting:
	// - agy: still alive with exact same PID
	// - idle old codex: retired
	st, err := broker.QueryStatus(context.Background(), sockPath)
	if err != nil {
		t.Fatalf("QueryStatus after AttachExisting: %v", err)
	}
	if len(st.Procs) != 1 || st.Procs[0].ProcID != "agy:" || st.Procs[0].PID != agySnap.PID {
		t.Fatalf("expected only active agy (pid=%d) after AttachExisting, got %+v", agySnap.PID, st.Procs)
	}

	// Calling ListCatalog("codex") spawns newDir/codex and returns gpt-5.4-new!
	cat, rpcErr := mgr.ListCatalog(context.Background(), "codex", root)
	if rpcErr != nil {
		t.Fatalf("ListCatalog codex: %+v", rpcErr)
	}
	if len(cat.Models) != 1 || cat.Models[0].ID != "gpt-5.4-new" {
		t.Fatalf("expected new codex model gpt-5.4-new, got %+v", cat.Models)
	}

	stAfter, err := broker.QueryStatus(context.Background(), sockPath)
	if err != nil {
		t.Fatalf("QueryStatus after ListCatalog: %v", err)
	}
	var foundNewCodex, foundLiveAgy bool
	for _, p := range stAfter.Procs {
		if p.ProcID == "agy:" && p.PID == agySnap.PID {
			foundLiveAgy = true
		}
		if p.ProcID == "codex:" && p.Binary == newCodex && p.PID != codexOldSnap.PID {
			foundNewCodex = true
		}
	}
	if !foundLiveAgy {
		t.Fatalf("expected active agy (pid=%d) to remain alive, procs=%+v", agySnap.PID, stAfter.Procs)
	}
	if !foundNewCodex {
		t.Fatalf("expected codex to spawn from new binary %q, procs=%+v", newCodex, stAfter.Procs)
	}
}
