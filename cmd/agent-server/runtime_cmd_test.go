package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
)

func TestDualBrokerRuntimeStatusAndKillAll(t *testing.T) {
	t.Setenv("HYDRA_RUNTIME_BROKER_ROLE", "")
	t.Setenv("HYDRA_RUNTIME_BROKER_SOCK", "")
	t.Setenv("HYDRA_RUNTIME_BROKER_LOCK", "")

	// Keep temp path short for macOS 104-byte Unix socket limit.
	baseDir, err := os.MkdirTemp("/tmp", "hdual-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(baseDir) })

	type brokerHandle struct {
		done chan struct{}
		err  error
	}
	startBroker := func(botMode bool) *brokerHandle {
		srv, err := broker.NewServer(broker.Options{
			ConfigDir:   baseDir,
			BotMode:     botMode,
			IdleExitTTL: 30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewServer(bot=%v): %v", botMode, err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		h := &brokerHandle{done: make(chan struct{})}
		go func() {
			defer close(h.done)
			h.err = srv.Serve(ctx)
		}()
		t.Cleanup(func() {
			cancel()
			select {
			case <-h.done:
			case <-time.After(5 * time.Second):
			}
		})

		sockPath := broker.DefaultSocketPath(baseDir)
		if botMode {
			sockPath = broker.DefaultBotSocketPath(baseDir)
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := broker.QueryStatus(context.Background(), sockPath); err == nil {
				return h
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for broker socket %s", sockPath)
		return h
	}

	humanBroker := startBroker(false)
	botBroker := startBroker(true)

	// 1. Text status reports both human and bot brokers.
	var textBuf bytes.Buffer
	if err := execRuntimeStatus(context.Background(), []string{"--config-dir", baseDir}, &textBuf); err != nil {
		t.Fatalf("execRuntimeStatus text: %v", err)
	}
	textOut := textBuf.String()
	if !strings.Contains(textOut, "runtime-broker: running") || !strings.Contains(textOut, "runtime-broker (bot): running") {
		t.Fatalf("expected both human and bot brokers in status output:\n%s", textOut)
	}

	// 2. JSON status preserves top-level BrokerStatus compatibility and exposes bot_broker.
	var jsonBuf bytes.Buffer
	if err := execRuntimeStatus(context.Background(), []string{"--config-dir", baseDir, "--json"}, &jsonBuf); err != nil {
		t.Fatalf("execRuntimeStatus --json: %v", err)
	}
	var combined struct {
		Running   bool `json:"running"`
		BrokerPID int  `json:"broker_pid"`
		BotBroker struct {
			Running   bool `json:"running"`
			BrokerPID int  `json:"broker_pid"`
		} `json:"bot_broker"`
	}
	if err := json.Unmarshal(jsonBuf.Bytes(), &combined); err != nil {
		t.Fatalf("unmarshal dual status JSON: %v\n%s", err, jsonBuf.String())
	}
	if !combined.Running || combined.BrokerPID <= 0 || !combined.BotBroker.Running || combined.BotBroker.BrokerPID <= 0 {
		t.Fatalf("expected both human & bot brokers running in JSON: %+v", combined)
	}

	// 3. runtime kill-all terminates BOTH human and bot brokers over UDS.
	var killBuf bytes.Buffer
	if err := execRuntimeKillAll(context.Background(), []string{"--config-dir", baseDir}, &killBuf); err != nil {
		t.Fatalf("execRuntimeKillAll: %v", err)
	}
	killOut := killBuf.String()
	if !strings.Contains(killOut, "runtime-broker: terminated") || !strings.Contains(killOut, "runtime-broker (bot): terminated") {
		t.Fatalf("expected both brokers terminated in kill-all output:\n%s", killOut)
	}

	for name, h := range map[string]*brokerHandle{"human": humanBroker, "bot": botBroker} {
		select {
		case <-h.done:
			if h.err != nil {
				t.Fatalf("%s broker returned error after kill-all: %v", name, h.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for %s broker exit", name)
		}
	}

	// 4. Subsequent status confirms both are down.
	textBuf.Reset()
	if err := execRuntimeStatus(context.Background(), []string{"--config-dir", baseDir}, &textBuf); err != nil {
		t.Fatalf("execRuntimeStatus after kill-all: %v", err)
	}
	if !strings.Contains(textBuf.String(), "runtime-broker: not running") || !strings.Contains(textBuf.String(), "runtime-broker (bot): not running") {
		t.Fatalf("expected both brokers not running after kill-all:\n%s", textBuf.String())
	}

	// Verify sockets cleaned up.
	for _, p := range []string{broker.DefaultSocketPath(baseDir), broker.DefaultBotSocketPath(baseDir)} {
		if _, err := os.Stat(filepath.Clean(p)); err == nil {
			t.Fatalf("expected broker socket %s removed after shutdown", p)
		}
	}
}
