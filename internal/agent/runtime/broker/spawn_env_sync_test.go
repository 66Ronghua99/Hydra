package broker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
)

func writeFakeExecutableScript(t *testing.T, dir, name, versionTag, modelID string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	scriptPath := filepath.Join(dir, name)
	// Pure POSIX sh JSON-RPC line responder; reads stdin lines and responds to
	// initialize, echo, and model/list with version, model, pid, PATH, and HTTP_PROXY.
	script := fmt.Sprintf(`#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"version":"%s","pid":%%d,"path":"%%s","http_proxy":"%%s","https_proxy":"%%s","bin":"%s"}}\n' "$$" "$PATH" "$HTTP_PROXY" "$HTTPS_PROXY"
      ;;
    *'"method":"model/list"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"data":[{"id":"%s","model":"%s","displayName":"%s","isDefault":true}]}}\n'
      ;;
    *'"method":"echo"'*)
      printf '{"jsonrpc":"2.0","id":3,"result":{"ok":true,"version":"%s","pid":%%d}}\n' "$$"
      ;;
  esac
done
`, versionTag, scriptPath, modelID, modelID, modelID, versionTag)
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatalf("write script %s: %v", scriptPath, err)
	}
	return scriptPath
}

func TestLookPathInEnvPriorityAndSecurity(t *testing.T) {
	root := makeShortTempDir(t)
	dirNew := filepath.Join(root, "new")
	dirOld := filepath.Join(root, "old")
	dirNonExec := filepath.Join(root, "nonexec")
	dirSubDir := filepath.Join(root, "isdir")
	for _, d := range []string{dirNew, dirOld, dirNonExec, filepath.Join(dirSubDir, "codex")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	newCodex := writeFakeExecutableScript(t, dirNew, "codex", "v2", "gpt-5.4-new")
	oldCodex := writeFakeExecutableScript(t, dirOld, "codex", "v1", "gpt-4o-old")
	if err := os.WriteFile(filepath.Join(dirNonExec, "codex"), []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatalf("write non-exec codex: %v", err)
	}

	origPath := os.Getenv("PATH")
	sep := string(os.PathListSeparator)

	// Precedence: dirNew before dirOld hits dirNew/codex.
	got, err := lookPathInEnv("codex", dirNew+sep+dirOld)
	if err != nil {
		t.Fatalf("lookPathInEnv(dirNew:dirOld): %v", err)
	}
	if got != newCodex {
		t.Fatalf("lookPathInEnv(dirNew:dirOld) = %q, want %q", got, newCodex)
	}

	// Reversed order hits dirOld/codex.
	got, err = lookPathInEnv("codex", dirOld+sep+dirNew)
	if err != nil {
		t.Fatalf("lookPathInEnv(dirOld:dirNew): %v", err)
	}
	if got != oldCodex {
		t.Fatalf("lookPathInEnv(dirOld:dirNew) = %q, want %q", got, oldCodex)
	}

	// Skips non-executable files, directories, empty segments, and relative dirs ("." / "./new").
	pathWithTraps := sep + "." + sep + "./new" + sep + dirNonExec + sep + dirSubDir + sep + dirOld + sep
	got, err = lookPathInEnv("codex", pathWithTraps)
	if err != nil {
		t.Fatalf("lookPathInEnv with traps failed: %v", err)
	}
	if got != oldCodex {
		t.Fatalf("lookPathInEnv with traps = %q, want %q", got, oldCodex)
	}

	// Relative directory alone must never match (exec.ErrDot posture), even if CWD contains executable.
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	if err := os.Chdir(dirNew); err != nil {
		t.Fatalf("chdir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })
	if got, err := lookPathInEnv("codex", "."+sep+""+sep+"./"); err == nil {
		t.Fatalf("expected relative/empty PATH segments to be skipped, got %q", got)
	}

	// Explicit absolute executable succeeds; non-executable or directory fails.
	if got, err := lookPathInEnv(newCodex, ""); err != nil || got != newCodex {
		t.Fatalf("lookPathInEnv explicit abs = (%q, %v), want (%q, nil)", got, err, newCodex)
	}
	if _, err := lookPathInEnv(filepath.Join(dirNonExec, "codex"), ""); err == nil {
		t.Fatalf("expected non-executable explicit path to fail")
	}
	if _, err := lookPathInEnv(filepath.Join(dirSubDir, "codex"), ""); err == nil {
		t.Fatalf("expected directory explicit path to fail")
	}

	// Invalid names fail closed.
	for _, bad := range []string{"", ".", "..", "codex\x00", "codex\n", "codex\r"} {
		if _, err := lookPathInEnv(bad, dirNew); err == nil {
			t.Fatalf("expected bad binary %q to fail", bad)
		}
	}

	// Must never mutate process global PATH.
	if os.Getenv("PATH") != origPath {
		t.Fatalf("lookPathInEnv mutated process PATH")
	}
}

func TestSyncableSpawnEnvSecurityValidation(t *testing.T) {
	// Client-side collector extracts strictly allowlisted keys and drops disallowed/blank PATH.
	collected := collectSyncableSpawnEnv([]string{
		"PATH=/usr/local/bin:/usr/bin",
		"LD_PRELOAD=/tmp/evil.so",
		"DYLD_INSERT_LIBRARIES=/tmp/evil.dylib",
		"BASH_ENV=/tmp/evil.sh",
		"ENV=/tmp/evil.sh",
		"NODE_OPTIONS=--require=/tmp/evil.js",
		"HTTP_PROXY=http://127.0.0.1:8080",
		"HTTPS_PROXY=http://127.0.0.1:8443",
		"NO_PROXY=localhost",
		"SECRET_API_KEY=sk-1234",
		"PATH=   ",
		"http_proxy=bad\nvalue",
	})
	wantCollected := map[string]string{
		"PATH":        "/usr/local/bin:/usr/bin",
		"HTTP_PROXY":  "http://127.0.0.1:8080",
		"HTTPS_PROXY": "http://127.0.0.1:8443",
		"NO_PROXY":    "localhost",
	}
	if len(collected) != len(wantCollected) {
		t.Fatalf("collectSyncableSpawnEnv returned %v, want %d entries", collected, len(wantCollected))
	}
	for k, wantV := range wantCollected {
		if gotV := envValue(collected, k); gotV != wantV {
			t.Fatalf("collected[%q] = %q, want %q", k, gotV, wantV)
		}
	}

	// Server-side validator fails closed on disallowed keys, control chars, malformed, and size limits.
	badInputs := [][]string{
		{"LD_PRELOAD=/tmp/evil.so"},
		{"DYLD_INSERT_LIBRARIES=/tmp/evil.dylib"},
		{"BASH_ENV=/tmp/evil.sh"},
		{"ENV=/tmp/evil.sh"},
		{"NODE_OPTIONS=--inspect"},
		{"HYDRA_SOCK=/tmp/hijack.sock"},
		{"PATH=/usr/bin\x00/evil"},
		{"PATH=/usr/bin\n/evil"},
		{"PATH=/usr/bin\r/evil"},
		{"HTTP_PROXY=http://a\nb"},
		{"NO_EQUALS_SIGN"},
		{"=emptykey"},
		{"PATH=" + strings.Repeat("a", maxSyncableSpawnEnvEntryBytes)},
	}
	for i, bad := range badInputs {
		if got, err := validateSyncableSpawnEnv(bad); err == nil {
			t.Fatalf("case %d (%v) unexpectedly accepted: %v", i, bad, got)
		}
	}

	// Exceeding max entries fails closed.
	tooMany := make([]string, maxSyncableSpawnEnvEntries+1)
	for i := range tooMany {
		tooMany[i] = "NO_PROXY=localhost"
	}
	if _, err := validateSyncableSpawnEnv(tooMany); err == nil {
		t.Fatalf("expected >%d spawn_env entries to be rejected", maxSyncableSpawnEnvEntries)
	}

	// Blank PATH entries are skipped without error so they never clobber valid PATH.
	got, err := validateSyncableSpawnEnv([]string{"PATH=", "PATH=   ", "HTTP_PROXY=http://127.0.0.1:7890"})
	if err != nil {
		t.Fatalf("validateSyncableSpawnEnv with blank PATH failed: %v", err)
	}
	if envValue(got, "PATH") != "" {
		t.Fatalf("expected blank PATH to be omitted from validated slice, got %v", got)
	}
	if envValue(got, "HTTP_PROXY") != "http://127.0.0.1:7890" {
		t.Fatalf("expected HTTP_PROXY preserved, got %v", got)
	}
}

func TestBrokerSpawnEnvRejectionsBlankPathAndReadOnlyProtection(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}
	dirValid := filepath.Join(root, "bin-valid")
	validCodex := writeFakeExecutableScript(t, dirValid, "codex", "v-valid", "model-valid")

	cfg := &config.Config{
		EnabledCLIs: []string{"codex"},
		CLIPolicies: map[string]config.CLIPolicy{
			"codex": {},
		},
	}
	if err := config.Save(filepath.Join(cfgDir, "config.yaml"), cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}

	srv, sockPath, _, stopSrv := startTestServer(t, Options{ConfigDir: cfgDir})
	defer func() { _ = stopSrv() }()

	// Connect legitimate controller with valid PATH.
	validPath := dirValid + string(os.PathListSeparator) + "/usr/bin:/bin"
	client, welcome, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{"PATH=" + validPath, "HTTP_PROXY=http://127.0.0.1:8080"},
	})
	if err != nil {
		t.Fatalf("Dial valid: %v", err)
	}
	defer func() { _ = client.Close() }()
	if !welcome.HasCapability(CapabilitySyncSpawnEnv) || !client.HasCapability(CapabilitySyncSpawnEnv) {
		t.Fatalf("expected CapabilitySyncSpawnEnv advertised, got %v", welcome.Capabilities)
	}

	// Disallowed hello.SpawnEnv must be rejected and MUST NOT displace active controller or alter overrides.
	if badClient, _, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{"LD_PRELOAD=/tmp/evil.so"},
	}); err == nil {
		_ = badClient.Close()
		t.Fatalf("expected hello with LD_PRELOAD to be rejected")
	}

	// Disallowed UpdateSpawnEnv must fail closed and leave valid PATH untouched.
	for _, bad := range [][]string{
		{"LD_PRELOAD=/tmp/evil.so"},
		{"DYLD_INSERT_LIBRARIES=/tmp/evil.dylib"},
		{"NODE_OPTIONS=--require=/tmp/evil.js"},
		{"PATH=/tmp/x\n/evil"},
		{"PATH=/tmp/x\x00/evil"},
	} {
		if err := client.UpdateSpawnEnv(context.Background(), bad); err == nil {
			t.Fatalf("expected UpdateSpawnEnv(%v) to fail closed", bad)
		}
	}

	// Blank PATH update must NOT overwrite the valid PATH.
	if err := client.UpdateSpawnEnv(context.Background(), []string{"PATH=", "HTTP_PROXY=http://127.0.0.1:9090"}); err != nil {
		t.Fatalf("UpdateSpawnEnv with blank PATH returned error: %v", err)
	}
	if err := client.UpdateSpawnEnv(context.Background(), []string{"PATH=   "}); err != nil {
		t.Fatalf("UpdateSpawnEnv with whitespace PATH returned error: %v", err)
	}

	// ReadOnly QueryStatus must never touch spawnEnvOverrides.
	if _, err := QueryStatus(context.Background(), sockPath); err != nil {
		t.Fatalf("QueryStatus: %v", err)
	}

	// Even a rogue raw ReadOnly hello frame smuggling SpawnEnv MUST NOT mutate spawnEnvOverrides.
	rawConn, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatalf("dial raw unix: %v", err)
	}
	rogueHello, _ := json.Marshal(helloPayload{
		ProtocolVersion: ProtocolVersion,
		ClientPID:       os.Getpid(),
		ReadOnly:        true,
		SpawnEnv:        []string{"PATH=/nonexistent/hijack"},
	})
	if err := writeWireFrame(rawConn, wireMessage{Type: msgTypeHello, ReqID: 1, Payload: rogueHello}); err != nil {
		_ = rawConn.Close()
		t.Fatalf("write rogue readonly hello: %v", err)
	}
	if resp, err := readWireFrame(rawConn); err != nil || resp.Error != "" {
		_ = rawConn.Close()
		t.Fatalf("read rogue readonly resp: err=%v respErr=%q", err, resp.Error)
	}
	_ = rawConn.Close()

	// Broker still holds validPath and resolves codex to validCodex!
	srv.mu.Lock()
	gotPath := envValue(srv.spawnEnvOverrides, "PATH")
	srv.mu.Unlock()
	if gotPath != validPath {
		t.Fatalf("broker spawnEnvOverrides PATH = %q, want %q", gotPath, validPath)
	}

	snap, err := client.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "codex"})
	if err != nil {
		t.Fatalf("EnsureProc codex after rejections: %v", err)
	}
	if snap.Binary != validCodex {
		t.Fatalf("snap.Binary = %q, want %q", snap.Binary, validCodex)
	}
}

func TestBrokerDynamicSpawnEnvSyncPreservesLiveProcAndSpawnsNewBinary(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}
	oldDir := filepath.Join(root, "bin-old")
	newDir := filepath.Join(root, "bin-new")
	oldAgy := writeFakeExecutableScript(t, oldDir, "agy", "agy-v1", "agy-model-1")
	_ = writeFakeExecutableScript(t, oldDir, "codex", "codex-v1", "gpt-4o-old")
	newCodex := writeFakeExecutableScript(t, newDir, "codex", "codex-v2", "gpt-5.4-new")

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

	// Start broker under oldDir PATH (simulating an already-running broker from before PATH upgrade).
	sysPath := "/usr/bin:/bin"
	if cur := os.Getenv("PATH"); cur != "" {
		sysPath = cur
	}
	sep := string(os.PathListSeparator)
	initialBrokerPath := oldDir + sep + sysPath
	t.Setenv("PATH", initialBrokerPath)

	_, sockPath, _, stopSrv := startTestServer(t, Options{ConfigDir: cfgDir})
	defer func() { _ = stopSrv() }()

	// Client 1 starts a live agy process under oldDir.
	c1Out := make(chan []byte, 16)
	c1, _, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{"PATH=" + initialBrokerPath},
		OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
			c1Out <- append([]byte(nil), line...)
		},
	})
	if err != nil {
		t.Fatalf("Dial c1: %v", err)
	}

	agySnap, err := c1.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "agy"})
	if err != nil {
		t.Fatalf("EnsureProc agy: %v", err)
	}
	if agySnap.Binary != oldAgy {
		t.Fatalf("agySnap.Binary = %q, want %q", agySnap.Binary, oldAgy)
	}
	agyPID := agySnap.PID
	if err := c1.SendStdin(agySnap.ProcID, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)); err != nil {
		t.Fatalf("c1 SendStdin agy init: %v", err)
	}
	select {
	case line := <-c1Out:
		if !strings.Contains(string(line), `"version":"agy-v1"`) {
			t.Fatalf("unexpected agy init line: %s", string(line))
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for agy init")
	}

	// Detach Client 1 (simulates agent-server restart; live agy proc must stay running).
	_ = c1.Close()

	// Client 2 reconnects with upgraded PATH (newDir before oldDir) via hello.SpawnEnv,
	// without touching process global os.Setenv.
	upgradedPath := newDir + sep + oldDir + sep + sysPath
	c2AgyOut := make(chan []byte, 16)
	c2CodexOut := make(chan []byte, 16)
	c2, welcome2, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{
			"PATH=" + upgradedPath,
			"HTTP_PROXY=http://127.0.0.1:9999",
		},
		OnStdout: func(procID string, _ uint64, line []byte, _ bool) {
			cp := append([]byte(nil), line...)
			if procID == "agy:" {
				c2AgyOut <- cp
			} else if procID == "codex:" {
				c2CodexOut <- cp
			}
		},
	})
	if err != nil {
		t.Fatalf("Dial c2: %v", err)
	}
	defer func() { _ = c2.Close() }()

	// 1. Live agy proc survived with identical PID and uninterrupted stdin/stdout.
	if len(welcome2.Procs) != 1 || welcome2.Procs[0].ProcID != "agy:" || welcome2.Procs[0].PID != agyPID {
		t.Fatalf("expected live agy proc (pid=%d) preserved in welcome2, got %+v", agyPID, welcome2.Procs)
	}
	if err := c2.SendStdin("agy:", []byte(`{"jsonrpc":"2.0","id":3,"method":"echo"}`)); err != nil {
		t.Fatalf("c2 SendStdin agy echo: %v", err)
	}
	select {
	case line := <-c2AgyOut:
		if !strings.Contains(string(line), fmt.Sprintf(`"pid":%d`, agyPID)) {
			t.Fatalf("agy echo returned unexpected pid: %s", string(line))
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for live agy echo after reconnect")
	}

	// 2. Newly spawned codex proc resolves to newDir/codex with upgraded PATH & models!
	codexSnap, err := c2.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "codex"})
	if err != nil {
		t.Fatalf("EnsureProc codex on c2: %v", err)
	}
	if codexSnap.Binary != newCodex {
		t.Fatalf("codexSnap.Binary = %q, want %q", codexSnap.Binary, newCodex)
	}

	if err := c2.SendStdin("codex:", []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)); err != nil {
		t.Fatalf("c2 SendStdin codex init: %v", err)
	}
	select {
	case line := <-c2CodexOut:
		var env struct {
			Result struct {
				Version   string `json:"version"`
				Path      string `json:"path"`
				HTTPProxy string `json:"http_proxy"`
				Bin       string `json:"bin"`
			} `json:"result"`
		}
		if err := json.Unmarshal(line, &env); err != nil {
			t.Fatalf("unmarshal codex init %q: %v", string(line), err)
		}
		if env.Result.Version != "codex-v2" {
			t.Fatalf("codex version = %q, want codex-v2", env.Result.Version)
		}
		if env.Result.Bin != newCodex {
			t.Fatalf("codex bin = %q, want %q", env.Result.Bin, newCodex)
		}
		if env.Result.Path != upgradedPath {
			t.Fatalf("codex child PATH = %q, want %q", env.Result.Path, upgradedPath)
		}
		if env.Result.HTTPProxy != "http://127.0.0.1:9999" {
			t.Fatalf("codex child HTTP_PROXY = %q, want http://127.0.0.1:9999", env.Result.HTTPProxy)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for codex init")
	}

	if err := c2.SendStdin("codex:", []byte(`{"jsonrpc":"2.0","id":2,"method":"model/list"}`)); err != nil {
		t.Fatalf("c2 SendStdin codex model/list: %v", err)
	}
	select {
	case line := <-c2CodexOut:
		if !strings.Contains(string(line), `"gpt-5.4-new"`) {
			t.Fatalf("expected new codex model list containing gpt-5.4-new, got %s", string(line))
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for codex model/list")
	}

	// 3. Broker process's own global PATH was never mutated via os.Setenv.
	if got := os.Getenv("PATH"); got != initialBrokerPath {
		t.Fatalf("broker process global PATH was mutated: got %q, want %q", got, initialBrokerPath)
	}
}

func TestBrokerConcurrentUpdateSpawnEnvEnsureProcAndQueryStatusRace(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}
	dirA := filepath.Join(root, "bin-a")
	dirB := filepath.Join(root, "bin-b")
	binA := writeFakeExecutableScript(t, dirA, "codex", "va", "model-a")
	binB := writeFakeExecutableScript(t, dirB, "codex", "vb", "model-b")

	cfg := &config.Config{
		EnabledCLIs: []string{"codex"},
		CLIPolicies: map[string]config.CLIPolicy{"codex": {}},
	}
	if err := config.Save(filepath.Join(cfgDir, "config.yaml"), cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}

	_, sockPath, _, stopSrv := startTestServer(t, Options{ConfigDir: cfgDir})
	defer func() { _ = stopSrv() }()

	sep := string(os.PathListSeparator)
	pathA := dirA + sep + "/usr/bin:/bin"
	pathB := dirB + sep + "/usr/bin:/bin"

	client, _, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{"PATH=" + pathA},
	})
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.Close() }()

	var wg sync.WaitGroup
	errCh := make(chan error, 64)

	// Concurrent UpdateSpawnEnv writers.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			p := pathA
			if i%2 == 1 {
				p = pathB
			}
			if err := client.UpdateSpawnEnv(context.Background(), []string{
				"PATH=" + p,
				fmt.Sprintf("NO_PROXY=host-%d", i),
			}); err != nil {
				errCh <- fmt.Errorf("UpdateSpawnEnv %d: %w", i, err)
				return
			}
		}
	}()

	// Concurrent EnsureProc + KillProc workers.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 6; i++ {
			snap, err := client.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "codex"})
			if err != nil {
				errCh <- fmt.Errorf("EnsureProc %d: %w", i, err)
				return
			}
			if snap.Binary != binA && snap.Binary != binB {
				errCh <- fmt.Errorf("unexpected snap.Binary %q", snap.Binary)
				return
			}
			if err := client.KillProc(context.Background(), snap.ProcID); err != nil {
				errCh <- fmt.Errorf("KillProc %d: %w", i, err)
				return
			}
		}
	}()

	// Concurrent read-only QueryStatus probes.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 15; i++ {
			if _, err := QueryStatus(context.Background(), sockPath); err != nil {
				errCh <- fmt.Errorf("QueryStatus %d: %w", i, err)
				return
			}
		}
	}()

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func TestLegacyBrokerWithoutSyncSpawnEnvCapabilityCompat(t *testing.T) {
	root := makeShortTempDir(t)
	sockPath := filepath.Join(root, "legacy-env.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer func() {
		_ = ln.Close()
		_ = os.Remove(sockPath)
	}()

	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		msg, err := readWireFrame(conn)
		if err != nil || msg.Type != msgTypeHello {
			return
		}
		// Legacy broker decodes only known fields (silently ignores unknown spawn_env).
		var legacyHello struct {
			ProtocolVersion int `json:"protocol_version"`
			ClientPID       int `json:"client_pid"`
		}
		if err := json.Unmarshal(msg.Payload, &legacyHello); err != nil {
			return
		}
		welcomeRaw, _ := json.Marshal(WelcomePayload{
			ProtocolVersion: ProtocolVersion,
			BrokerPID:       os.Getpid(),
			StartedAt:       time.Now().Unix(),
			BinaryVersion:   "v0.2.0",
			BinaryCommit:    "old1234",
			Capabilities:    []string{CapabilityAgySSHConnectionEnv},
			Procs:           []ProcSnapshot{},
		})
		_ = writeWireFrame(conn, wireMessage{
			Type:    msgTypeResp,
			ReqID:   msg.ReqID,
			Payload: welcomeRaw,
		})
		// Keep connection open until client closes.
		_, _ = readWireFrame(conn)
	}()

	client, welcome, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{"PATH=/usr/local/bin:/usr/bin"},
	})
	if err != nil {
		t.Fatalf("Dial legacy broker failed: %v", err)
	}
	defer func() {
		_ = client.Close()
		<-serverDone
	}()

	if welcome.HasCapability(CapabilitySyncSpawnEnv) || client.HasCapability(CapabilitySyncSpawnEnv) {
		t.Fatalf("legacy broker must not report %q", CapabilitySyncSpawnEnv)
	}
	err = client.UpdateSpawnEnv(context.Background(), []string{"PATH=/new/bin"})
	if !errors.Is(err, ErrUnsupportedCapability) {
		t.Fatalf("UpdateSpawnEnv on legacy broker = %v, want ErrUnsupportedCapability", err)
	}
}

func TestBrokerDynamicSpawnEnvClearsStartupProxyAndPreservesPath(t *testing.T) {
	root := makeShortTempDir(t)
	cfgDir := filepath.Join(root, "cfg")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatalf("mkdir cfg: %v", err)
	}
	dirNew := filepath.Join(root, "bin-new")
	newCodex := writeFakeExecutableScript(t, dirNew, "codex", "codex-v2", "gpt-5.4-new")

	cfg := &config.Config{
		EnabledCLIs: []string{"codex"},
		CLIPolicies: map[string]config.CLIPolicy{"codex": {}},
	}
	if err := config.Save(filepath.Join(cfgDir, "config.yaml"), cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}

	// Preset broker startup os.Environ() with residual proxy vars (as if broker
	// was launched by an older agent-server that had proxies configured).
	const startupHTTPSProxy = "http://127.0.0.1:19999"
	const startupHTTPProxy = "http://127.0.0.1:18888"
	t.Setenv("HTTPS_PROXY", startupHTTPSProxy)
	t.Setenv("HTTP_PROXY", startupHTTPProxy)

	sysPath := "/usr/bin:/bin"
	if cur := os.Getenv("PATH"); cur != "" {
		sysPath = cur
	}
	wantPath := dirNew + string(os.PathListSeparator) + sysPath

	_, sockPath, _, stopSrv := startTestServer(t, Options{ConfigDir: cfgDir})
	defer func() { _ = stopSrv() }()

	queryChildEnv := func(c *Client, outCh <-chan []byte) (pathVal, httpProxy, httpsProxy, binVal string) {
		t.Helper()
		snap, err := c.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "codex"})
		if err != nil {
			t.Fatalf("EnsureProc codex: %v", err)
		}
		if err := c.SendStdin(snap.ProcID, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`)); err != nil {
			t.Fatalf("SendStdin initialize: %v", err)
		}
		select {
		case line := <-outCh:
			var env struct {
				Result struct {
					Path       string `json:"path"`
					HTTPProxy  string `json:"http_proxy"`
					HTTPSProxy string `json:"https_proxy"`
					Bin        string `json:"bin"`
				} `json:"result"`
			}
			if err := json.Unmarshal(line, &env); err != nil {
				t.Fatalf("unmarshal initialize %q: %v", string(line), err)
			}
			return env.Result.Path, env.Result.HTTPProxy, env.Result.HTTPSProxy, env.Result.Bin
		case <-time.After(10 * time.Second):
			t.Fatalf("timed out waiting for codex initialize")
			return "", "", "", ""
		}
	}

	// (a) Modern controller connects with only PATH (all proxies cleared) ->
	// startup HTTPS_PROXY / HTTP_PROXY in broker's os.Environ() must be stripped,
	// while PATH is updated to wantPath and broker's own os.Getenv remains untouched.
	out1 := make(chan []byte, 8)
	c1, _, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{"PATH=" + wantPath},
		OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
			out1 <- append([]byte(nil), line...)
		},
	})
	if err != nil {
		t.Fatalf("Dial c1: %v", err)
	}
	gotPath, gotHTTP, gotHTTPS, gotBin := queryChildEnv(c1, out1)
	if gotBin != newCodex || gotPath != wantPath {
		t.Fatalf("case (a): bin=%q path=%q, want bin=%q path=%q", gotBin, gotPath, newCodex, wantPath)
	}
	if gotHTTPS != "" || gotHTTP != "" {
		t.Fatalf("case (a): expected startup proxies cleared in child env, got HTTP_PROXY=%q HTTPS_PROXY=%q", gotHTTP, gotHTTPS)
	}
	if os.Getenv("HTTPS_PROXY") != startupHTTPSProxy || os.Getenv("HTTP_PROXY") != startupHTTPProxy {
		t.Fatalf("broker process global proxy env was mutated")
	}
	if err := c1.KillProc(context.Background(), "codex:"); err != nil {
		t.Fatalf("KillProc c1: %v", err)
	}

	// (b) Sync a proxy, then call UpdateSpawnEnv(ctx, nil) -> synced proxy is
	// cleared while previously synced valid PATH is preserved.
	if err := c1.UpdateSpawnEnv(context.Background(), []string{
		"PATH=" + wantPath,
		"HTTPS_PROXY=http://127.0.0.1:17777",
	}); err != nil {
		t.Fatalf("UpdateSpawnEnv set proxy: %v", err)
	}
	if err := c1.UpdateSpawnEnv(context.Background(), nil); err != nil {
		t.Fatalf("UpdateSpawnEnv(nil): %v", err)
	}
	gotPath, gotHTTP, gotHTTPS, gotBin = queryChildEnv(c1, out1)
	if gotBin != newCodex || gotPath != wantPath {
		t.Fatalf("case (b): bin=%q path=%q, want bin=%q path=%q", gotBin, gotPath, newCodex, wantPath)
	}
	if gotHTTPS != "" || gotHTTP != "" {
		t.Fatalf("case (b): expected UpdateSpawnEnv(nil) to clear proxies, got HTTP_PROXY=%q HTTPS_PROXY=%q", gotHTTP, gotHTTPS)
	}
	if err := c1.KillProc(context.Background(), "codex:"); err != nil {
		t.Fatalf("KillProc c1 (b): %v", err)
	}

	// (c) Set proxy again, then reconnect modern controller with empty hello.SpawnEnv ([]string{}) ->
	// clears previously synced proxies while preserving valid PATH.
	if err := c1.UpdateSpawnEnv(context.Background(), []string{
		"PATH=" + wantPath,
		"HTTPS_PROXY=http://127.0.0.1:16666",
	}); err != nil {
		t.Fatalf("UpdateSpawnEnv set proxy before c2: %v", err)
	}
	_ = c1.Close()

	out2 := make(chan []byte, 8)
	c2, _, err := Dial(context.Background(), sockPath, ClientHandlers{
		SpawnEnv: []string{},
		OnStdout: func(_ string, _ uint64, line []byte, _ bool) {
			out2 <- append([]byte(nil), line...)
		},
	})
	if err != nil {
		t.Fatalf("Dial c2 empty SpawnEnv: %v", err)
	}
	defer func() { _ = c2.Close() }()

	gotPath, gotHTTP, gotHTTPS, gotBin = queryChildEnv(c2, out2)
	if gotBin != newCodex || gotPath != wantPath {
		t.Fatalf("case (c): bin=%q path=%q, want bin=%q path=%q", gotBin, gotPath, newCodex, wantPath)
	}
	if gotHTTPS != "" || gotHTTP != "" {
		t.Fatalf("case (c): expected empty hello.SpawnEnv to clear synced & startup proxies, got HTTP_PROXY=%q HTTPS_PROXY=%q", gotHTTP, gotHTTPS)
	}
}
