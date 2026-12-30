package taskhub

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func buildTestHydraCLI(t *testing.T) string {
	t.Helper()
	binName := "hydra"
	if goruntime.GOOS == "windows" {
		binName += ".exe"
	}
	outBin := filepath.Join(t.TempDir(), binName)
	cmd := exec.Command("go", "build", "-o", outBin, "../../../cmd/hydra")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build test hydra CLI: %v\n%s", err, string(out))
	}
	return outBin
}

func waitForCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for: %s", timeout, desc)
}

func TestScriptAndHumanConfigHashAndValidation(t *testing.T) {
	// 1. BotSchema exposes all 3 executor kinds.
	schema := BotSchema()
	kindSet := map[string]bool{}
	for _, k := range schema.BotKinds {
		kindSet[k.Name] = true
	}
	for _, want := range []string{BotKindAgent, BotKindScript, BotKindHuman} {
		if !kindSet[want] {
			t.Fatalf("BotSchema missing bot kind %q: %+v", want, schema.BotKinds)
		}
	}

	// 2. Backward compatibility: omitted kind == explicit kind:"agent" yields identical ConfigHash.
	agentOmitted := BotSpec{
		ID:      "dev",
		Name:    "Dev",
		Accepts: []string{DefaultTaskTypeGeneral},
		Emits:   []string{DefaultTaskTypeFinish},
		Runtime: BotRuntimeSpec{CLI: "codex"},
		Workspace: BotWorkspaceSpec{
			Mode: WorkspaceReadOnly,
		},
		Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
	}
	agentExplicit := agentOmitted
	agentExplicit.Kind = BotKindAgent
	h1, err := ComputeBotConfigHash(agentOmitted, "soul", nil)
	if err != nil {
		t.Fatalf("ComputeBotConfigHash(omitted): %v", err)
	}
	h2, err := ComputeBotConfigHash(agentExplicit, "soul", nil)
	if err != nil {
		t.Fatalf("ComputeBotConfigHash(explicit): %v", err)
	}
	if h1 != h2 {
		t.Fatalf("expected identical hash for omitted vs explicit kind=agent, got %s vs %s", h1, h2)
	}

	// 3. Script file content change MUST change ConfigHash; symlink script MUST be rejected fail-closed.
	root := t.TempDir()
	botDir := filepath.Join(root, "bots", "watcher")
	if err := os.MkdirAll(botDir, 0o700); err != nil {
		t.Fatal(err)
	}
	taskTypesYAML := `version: 1
types:
  poll.event:
    description: Poll event
    fields:
      source:
        type: string
  review.req:
    description: Review request
    fields:
      decision_reason:
        type: string
        required: true
`
	if err := os.WriteFile(filepath.Join(root, "task-types.yaml"), []byte(taskTypesYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(botDir, "check.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\necho v1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	botYAML := `id: watcher
kind: script
name: Watcher
accepts: [poll.event]
emits: [review.req]
script:
  file: check.sh
  timeout_sec: 60
  silent_if_no_emit: true
`
	if err := os.WriteFile(filepath.Join(botDir, "bot.yaml"), []byte(botYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	reg1, err := LoadScopeRegistry(root, "")
	if err != nil {
		t.Fatalf("LoadScopeRegistry v1: %v", err)
	}
	rep1 := ValidateRegistry(reg1, &config.Config{EnabledCLIs: []string{"codex"}})
	if !rep1.Valid {
		t.Fatalf("expected valid script bot, got errors: %v", rep1.Errors)
	}
	hashV1 := reg1.Bots["watcher"].ConfigHash

	// Modify 1 byte of check.sh -> ConfigHash MUST change.
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\necho v2\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	reg2, err := LoadScopeRegistry(root, "")
	if err != nil {
		t.Fatalf("LoadScopeRegistry v2: %v", err)
	}
	hashV2 := reg2.Bots["watcher"].ConfigHash
	if hashV1 == hashV2 {
		t.Fatalf("expected ConfigHash to change after 1-byte edit to script.file, still %s", hashV1)
	}

	// Replace check.sh with a symlink -> LoadScopeRegistry AND ComputeBotConfigHash MUST reject fail-closed.
	if goruntime.GOOS != "windows" {
		outside := filepath.Join(t.TempDir(), "evil.sh")
		if err := os.WriteFile(outside, []byte("#!/bin/sh\necho evil\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(scriptPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, scriptPath); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadScopeRegistry(root, ""); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected LoadScopeRegistry to reject symlink script.file, got err=%v", err)
		}
		directBot := reg2.Bots["watcher"]
		if _, err := ComputeBotConfigHash(directBot, "", nil); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected ComputeBotConfigHash to reject symlink script.file, got err=%v", err)
		}
	}

	// 4. Validation matrix for invalid script/human/agent combinations.
	invalidReg := &ScopeRegistry{
		TaskTypes: map[string]TaskTypeSpec{
			DefaultTaskTypeGeneral: BuiltinGeneralTaskType(),
			DefaultTaskTypeFinish:  BuiltinFinishTaskType(),
			"poll.event":           {Name: "poll.event"},
		},
		Bots: map[string]BotSpec{
			"bad-script-both": {
				ID:          "bad-script-both",
				Kind:        BotKindScript,
				Accepts:     []string{"poll.event"},
				Workspace:   BotWorkspaceSpec{Mode: WorkspaceNone},
				Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
				Script:      &BotScriptSpec{Cmd: "echo hi", File: "run.sh"},
			},
			"bad-script-timeout": {
				ID:          "bad-script-timeout",
				Kind:        BotKindScript,
				Accepts:     []string{"poll.event"},
				Workspace:   BotWorkspaceSpec{Mode: WorkspaceNone},
				Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
				Script:      &BotScriptSpec{Cmd: "echo hi", TimeoutSec: 9999},
			},
			"bad-script-escape": {
				ID:          "bad-script-escape",
				Kind:        BotKindScript,
				Accepts:     []string{"poll.event"},
				Workspace:   BotWorkspaceSpec{Mode: WorkspaceNone},
				Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
				Script:      &BotScriptSpec{File: "../escape.sh"},
			},
			"bad-human-no-emits": {
				ID:          "bad-human-no-emits",
				Kind:        BotKindHuman,
				Accepts:     []string{"poll.event"},
				Workspace:   BotWorkspaceSpec{Mode: WorkspaceNone},
				Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
				Form:        &BotHumanFormSpec{Prompt: "Approve?"},
			},
			"bad-human-empty-form": {
				ID:          "bad-human-empty-form",
				Kind:        BotKindHuman,
				Accepts:     []string{"poll.event"},
				Emits:       []string{DefaultTaskTypeFinish},
				Workspace:   BotWorkspaceSpec{Mode: WorkspaceNone},
				Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
				Form:        &BotHumanFormSpec{},
			},
			"bad-agent-has-script": {
				ID:          "bad-agent-has-script",
				Kind:        BotKindAgent,
				Accepts:     []string{"poll.event"},
				Runtime:     BotRuntimeSpec{CLI: "codex"},
				Workspace:   BotWorkspaceSpec{Mode: WorkspaceReadOnly},
				Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
				Script:      &BotScriptSpec{Cmd: "echo no"},
			},
		},
	}
	invRep := ValidateRegistry(invalidReg, &config.Config{EnabledCLIs: []string{"codex"}})
	if invRep.Valid {
		t.Fatalf("expected invalid registry to fail validation")
	}
	for id := range invalidReg.Bots {
		if invRep.BotErrs[id] == "" {
			t.Fatalf("expected validation error for bot %q, got none", id)
		}
	}
}

func newTestExecutorGuard(t *testing.T, cfg *config.Config, tmp string) *guard.Guard {
	t.Helper()
	if cfg.OwnerPubKey == "" {
		pub, _, err := ed25519.GenerateKey(nil)
		if err != nil {
			t.Fatalf("ed25519.GenerateKey: %v", err)
		}
		cfg.OwnerPubKey = base64.StdEncoding.EncodeToString(pub)
	}
	if cfg.Mode == "" {
		cfg.Mode = config.ModeControl
	}
	g, err := guard.New(cfg, filepath.Join(tmp, "audit.log"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	return g
}

func evalTempDir(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	if resolved, err := filepath.EvalSymlinks(d); err == nil {
		return resolved
	}
	return d
}

func TestScriptExecutorEndToEndEmitSilentRetryAndTimeout(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell script test requires POSIX /bin/sh")
	}

	hydraBin := buildTestHydraCLI(t)
	tmp := evalTempDir(t)
	globalDir := filepath.Join(tmp, "global")
	projDir := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(filepath.Join(projDir, ".hydra", "bots"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(globalDir, 0o700); err != nil {
		t.Fatal(err)
	}

	taskTypesYAML := `version: 1
types:
  script.emit_test:
    fields:
      source_key:
        type: string
        required: true
  downstream.job:
    fields:
      payload:
        type: string
        required: true
  script.silent_test: {}
  script.retry_test: {}
  script.timeout_test: {}
`
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "task-types.yaml"), []byte(taskTypesYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	// Bot 1: script.file reading HYDRA_FIELDS_JSON and invoking real `hydra task emit` + `hydra task progress`.
	emitBotDir := filepath.Join(projDir, ".hydra", "bots", "emitter-script")
	if err := os.MkdirAll(emitBotDir, 0o700); err != nil {
		t.Fatal(err)
	}
	emitScript := `#!/bin/sh
set -eu
"$HYDRA_BIN" task progress --message "Checking fields"
KEY=$(printf '%s' "$HYDRA_FIELDS_JSON" | sed -n 's/.*"source_key":"\([^"]*\)".*/\1/p')
"$HYDRA_BIN" task emit --type downstream.job --title "Emitted:$KEY" --field "payload=from-$KEY"
echo "emitted downstream for $KEY"
`
	if err := os.WriteFile(filepath.Join(emitBotDir, "run.sh"), []byte(emitScript), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(emitBotDir, "bot.yaml"), []byte(`id: emitter-script
kind: script
name: Emitter Script
accepts: [script.emit_test]
emits: [downstream.job]
workspace:
  mode: readonly
script:
  file: run.sh
  timeout_sec: 30
triggers:
  - id: poll-every-min
    schedule: "* * * * *"
    task_type: script.emit_test
    title: Cron Poll
    fields:
      source_key: cron-1
`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Bot 2: silent_if_no_emit script that exits 0 without emitting.
	silentBotDir := filepath.Join(projDir, ".hydra", "bots", "silent-script")
	if err := os.MkdirAll(silentBotDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(silentBotDir, "bot.yaml"), []byte(`id: silent-script
kind: script
name: Silent Script
accepts: [script.silent_test]
emits: [downstream.job]
permissions:
  actions:
    notify_owner: true
script:
  cmd: "echo nothing new"
  silent_if_no_emit: true
`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Bot 3: retry script (attempt 1 fails with exit 1, attempt 2 succeeds).
	retryMarker := filepath.Join(tmp, "retry-attempt.marker")
	retryBotDir := filepath.Join(projDir, ".hydra", "bots", "retry-script")
	if err := os.MkdirAll(retryBotDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(retryBotDir, "bot.yaml"), []byte(`id: retry-script
kind: script
name: Retry Script
accepts: [script.retry_test]
emits: [finish]
budget:
  max_retries: 1
script:
  cmd: |
    if [ ! -f "`+retryMarker+`" ]; then
      touch "`+retryMarker+`"
      echo "boom first try" >&2
      exit 1
    fi
    echo "succeeded second try"
`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Bot 4: timeout script that spawns a child sleep and must be process-group killed after 1s.
	timeoutBotDir := filepath.Join(projDir, ".hydra", "bots", "timeout-script")
	if err := os.MkdirAll(timeoutBotDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(timeoutBotDir, "bot.yaml"), []byte(`id: timeout-script
kind: script
name: Timeout Script
accepts: [script.timeout_test]
emits: [finish]
budget:
  max_retries: 0
script:
  cmd: "sleep 30 & wait"
  timeout_sec: 1
`), 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := OpenStore(filepath.Join(tmp, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sockDir, err := os.MkdirTemp("/tmp", "th-script-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(sockDir)
	runSock := filepath.Join(sockDir, "run.sock")
	tokenDir := filepath.Join(tmp, "tokens")

	var evMu sync.Mutex
	var chainEvents []protocol.TaskChainCompletedEvent
	cfg := &config.Config{
		MachineID:    "m-script",
		AllowedRoots: []string{projDir},
	}
	g := newTestExecutorGuard(t, cfg, tmp)
	mgr := NewManager(cfg, g, st, nil, ManagerOptions{
		GlobalDir:   globalDir,
		RunSockPath: runSock,
		TokenDir:    tokenDir,
		SchedTick:   50 * time.Millisecond,
		CronTick:    time.Hour,
		JanitorTick: time.Hour,
		LookPath: func(file string) (string, error) {
			if file == "hydra" {
				return hydraBin, nil
			}
			return exec.LookPath(file)
		},
		OnEvent: func(action string, payload any) {
			if action == protocol.EventTaskChainCompleted {
				if ev, ok := payload.(protocol.TaskChainCompletedEvent); ok {
					evMu.Lock()
					chainEvents = append(chainEvents, ev)
					evMu.Unlock()
				}
			}
		},
	})
	runSrv := NewRunUDSServer(runSock, mgr)
	if err := runSrv.Start(context.Background()); err != nil {
		t.Fatalf("start run UDS: %v", err)
	}
	defer runSrv.Close()

	ctx := context.Background()
	for _, botID := range []string{"emitter-script", "silent-script", "retry-script", "timeout-script"} {
		if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: botID}, "owner"); err != nil {
			t.Fatalf("TrustBot(%s): %v", botID, err)
		}
	}
	mgr.Start(ctx)
	defer mgr.Shutdown()

	// A. Script reads HYDRA_FIELDS_JSON and emits downstream task via real hydra CLI.
	tEmit, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "script.emit_test",
		Title:       "Poll PRs",
		ProjectRoot: projDir,
		Fields:      map[string]any{"source_key": "alpha42"},
	}, "owner")
	if err != nil {
		t.Fatalf("CreateTask(emit): %v", err)
	}
	var child *Task
	waitForCondition(t, 10*time.Second, "emitter-script task completed and child promoted ready", func() bool {
		cur, err := st.GetTask(ctx, tEmit.ID)
		if err != nil || cur.Status != TaskStatusCompleted {
			return false
		}
		children, err := st.ListTasksByRoot(ctx, tEmit.RootID)
		if err != nil {
			return false
		}
		for i := range children {
			if children[i].ParentID == tEmit.ID && children[i].Status == TaskStatusReady {
				c := children[i]
				child = &c
				return true
			}
		}
		return false
	})
	if child == nil || child.Status != TaskStatusReady || child.Type != "downstream.job" || child.Title != "Emitted:alpha42" || child.Fields["payload"] != "from-alpha42" {
		t.Fatalf("unexpected emitted downstream child: %+v", child)
	}

	// B. silent_if_no_emit script exits 0 cleanly without emitting and suppresses chain notification.
	tSilent, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "script.silent_test",
		Title:       "Silent poll",
		ProjectRoot: projDir,
	}, "owner")
	if err != nil {
		t.Fatalf("CreateTask(silent): %v", err)
	}
	var silentNotify *bool
	waitForCondition(t, 5*time.Second, "silent-script task completed and chain event delivered", func() bool {
		cur, err := st.GetTask(ctx, tSilent.ID)
		if err != nil || cur.Status != TaskStatusCompleted {
			return false
		}
		evMu.Lock()
		defer evMu.Unlock()
		for _, ce := range chainEvents {
			if ce.RootID == tSilent.RootID {
				v := ce.Notify
				silentNotify = &v
				return true
			}
		}
		return false
	})
	if silentNotify == nil || *silentNotify {
		t.Fatalf("expected silent_if_no_emit chain completion with Notify=false, got %v", silentNotify)
	}

	// C. Non-zero exit auto-retries and succeeds on attempt 2.
	tRetry, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "script.retry_test",
		Title:       "Flaky script",
		ProjectRoot: projDir,
	}, "owner")
	if err != nil {
		t.Fatalf("CreateTask(retry): %v", err)
	}
	var runs []TaskRun
	waitForCondition(t, 8*time.Second, "retry-script completed on attempt 2 with finalized runs", func() bool {
		cur, err := st.GetTask(ctx, tRetry.ID)
		if err != nil || cur.Status != TaskStatusCompleted {
			return false
		}
		r, err := st.ListRuns(ctx, tRetry.ID)
		if err != nil || len(r) != 2 || r[0].Status != RunStatusFailed || r[1].Status != RunStatusCompleted {
			return false
		}
		runs = r
		return true
	})
	if len(runs) != 2 || runs[0].Status != RunStatusFailed || runs[1].Status != RunStatusCompleted {
		t.Fatalf("expected 2 runs (failed then completed), got %+v", runs)
	}

	// D. Timeout kills process group and marks task failed with timed_out event.
	tTimeout, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "script.timeout_test",
		Title:       "Hung script",
		ProjectRoot: projDir,
	}, "owner")
	if err != nil {
		t.Fatalf("CreateTask(timeout): %v", err)
	}
	var timeoutRuns []TaskRun
	waitForCondition(t, 6*time.Second, "timeout-script failed with interrupted run", func() bool {
		cur, err := st.GetTask(ctx, tTimeout.ID)
		if err != nil || cur.Status != TaskStatusFailed {
			return false
		}
		r, err := st.ListRuns(ctx, tTimeout.ID)
		if err != nil || len(r) != 1 || r[0].Status != RunStatusInterrupted {
			return false
		}
		timeoutRuns = r
		return true
	})
	if len(timeoutRuns) != 1 || timeoutRuns[0].Status != RunStatusInterrupted {
		t.Fatalf("expected 1 interrupted run after timeout, got %+v", timeoutRuns)
	}

	// E. Tampering with trusted script.file fails closed for both scheduler AND cron.
	if err := os.WriteFile(filepath.Join(emitBotDir, "run.sh"), []byte("#!/bin/sh\necho tampered\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	// Ensure mtime differs on coarse filesystems.
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(filepath.Join(emitBotDir, "run.sh"), future, future)

	if fired := mgr.EvaluateCronTriggers(ctx, time.Now().Add(time.Minute)); fired != 0 {
		t.Fatalf("expected tampered script bot cron to be blocked fail-closed, fired=%d", fired)
	}
	tTampered, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "script.emit_test",
		Title:       "Must stay ready",
		ProjectRoot: projDir,
		Fields:      map[string]any{"source_key": "tampered"},
	}, "owner")
	if err != nil {
		t.Fatalf("CreateTask(tampered): %v", err)
	}
	mgr.scheduleOnce(ctx)
	curTampered, _ := st.GetTask(ctx, tTampered.ID)
	if curTampered.Status != TaskStatusReady {
		t.Fatalf("expected tampered script bot NOT to claim task, status=%s", curTampered.Status)
	}
}

func TestHumanFormExecutorValidationAndRouting(t *testing.T) {
	tmp := evalTempDir(t)
	globalDir := filepath.Join(tmp, "global")
	projDir := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(filepath.Join(projDir, ".hydra", "bots", "human-gate"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(globalDir, 0o700); err != nil {
		t.Fatal(err)
	}

	taskTypesYAML := `version: 1
types:
  release.review:
    fields:
      commit_sha:
        type: string
        required: true
  deploy.run:
    fields:
      commit_sha:
        type: string
        required: true
      decision_reason:
        type: string
        required: true
      target_env:
        type: enum
        values: [staging, prod]
        required: true
      dry_run:
        type: boolean
        default: false
`
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "task-types.yaml"), []byte(taskTypesYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	botYAML := `id: human-gate
kind: human
name: Release Approval Form
accepts: [release.review]
emits: [deploy.run, finish]
form:
  prompt: "Review release metadata and choose target environment."
  fields:
    decision_reason:
      type: string
      required: true
      description: Why approve?
    target_env:
      type: enum
      required: true
      values: [staging, prod]
    dry_run:
      type: boolean
      default: false
`
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "bots", "human-gate", "bot.yaml"), []byte(botYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := OpenStore(filepath.Join(tmp, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cfg := &config.Config{MachineID: "m-human", AllowedRoots: []string{projDir}}
	g := newTestExecutorGuard(t, cfg, tmp)
	mgr := NewManager(cfg, g, st, nil, ManagerOptions{
		GlobalDir:   globalDir,
		SchedTick:   50 * time.Millisecond,
		CronTick:    time.Hour,
		JanitorTick: time.Hour,
	})
	ctx := context.Background()
	if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: "human-gate"}, "owner"); err != nil {
		t.Fatalf("TrustBot: %v", err)
	}
	mgr.Start(ctx)
	defer mgr.Shutdown()

	task, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "release.review",
		Title:       "Release v2.0",
		ProjectRoot: projDir,
		Fields:      map[string]any{"commit_sha": "abc1234"},
		BodyMD:      "Changelog ready.",
	}, "owner")
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	var ask TaskAsk
	waitForCondition(t, 5*time.Second, "human_form ask opened in Needs You", func() bool {
		cur, err := st.GetTask(ctx, task.ID)
		if err != nil || cur.Status != TaskStatusNeedsYou {
			return false
		}
		asks, err := st.ListAsksByTask(ctx, task.ID)
		if err != nil || len(asks) == 0 {
			return false
		}
		ask = asks[0]
		return ask.Kind == AskKindHumanForm && ask.Status == AskStatusOpen
	})

	// Verify context payload carries form_fields, allowed_emits, input_fields.
	if _, ok := ask.Context["form_fields"]; !ok {
		t.Fatalf("expected form_fields in human_form ask context: %+v", ask.Context)
	}
	if _, ok := ask.Context["allowed_emits"]; !ok {
		t.Fatalf("expected allowed_emits in human_form ask context: %+v", ask.Context)
	}

	// 1. Missing emit_type on multi-emit bot -> rejected, ask stays open.
	if _, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    ask.ID,
		Decision: "submit",
		Fields:   map[string]any{"decision_reason": "ok", "target_env": "prod"},
	}, "owner"); err == nil {
		t.Fatalf("expected error when emit_type omitted on multi-emit human bot")
	}

	// 2. Disallowed emit_type -> rejected, ask stays open.
	if _, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    ask.ID,
		Decision: "submit",
		EmitType: "evil.unlisted",
		Fields:   map[string]any{"decision_reason": "ok", "target_env": "prod"},
	}, "owner"); err == nil {
		t.Fatalf("expected error for disallowed emit_type")
	}

	// 3. Invalid enum field -> rejected, ask stays open.
	if _, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    ask.ID,
		Decision: "submit",
		EmitType: "deploy.run",
		Fields:   map[string]any{"decision_reason": "ok", "target_env": "invalid-env"},
	}, "owner"); err == nil {
		t.Fatalf("expected error for invalid enum field")
	}

	// 4. Missing required field -> rejected, ask stays open.
	if _, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    ask.ID,
		Decision: "submit",
		EmitType: "deploy.run",
		Fields:   map[string]any{"target_env": "prod"},
	}, "owner"); err == nil {
		t.Fatalf("expected error for missing required field")
	}

	// Verify ask is STILL open after 4 rejected attempts.
	stillOpen, err := st.GetAsk(ctx, ask.ID)
	if err != nil || stillOpen.Status != AskStatusOpen {
		t.Fatalf("expected ask to remain open after invalid submissions, got %+v err=%v", stillOpen, err)
	}

	// 5. Valid submission merges upstream commit_sha + human fields and emits ready deploy.run task.
	resolved, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    ask.ID,
		Decision: "submit",
		EmitType: "deploy.run",
		Note:     "Ship to prod",
		Fields:   map[string]any{"decision_reason": "All QA green", "target_env": "prod"},
	}, "owner")
	if err != nil {
		t.Fatalf("ResolveAsk(valid submit): %v", err)
	}
	if resolved.Status != TaskStatusCompleted {
		t.Fatalf("expected completed human task, got %s", resolved.Status)
	}
	chain, _ := st.ListTasksByRoot(ctx, task.RootID)
	var emitted *Task
	for i := range chain {
		if chain[i].ParentID == task.ID {
			emitted = &chain[i]
			break
		}
	}
	if emitted == nil || emitted.Status != TaskStatusReady || emitted.Type != "deploy.run" {
		t.Fatalf("expected ready deploy.run child task, got %+v", emitted)
	}
	if emitted.Fields["commit_sha"] != "abc1234" || emitted.Fields["decision_reason"] != "All QA green" ||
		emitted.Fields["target_env"] != "prod" || emitted.Fields["dry_run"] != false {
		t.Fatalf("unexpected merged downstream fields: %+v", emitted.Fields)
	}

	// 6. Test emit_type="finish" terminates cleanly without extra child, and decision="cancel" cancels.
	tFinish, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "release.review",
		Title:       "Skip deploy",
		ProjectRoot: projDir,
		Fields:      map[string]any{"commit_sha": "def5678"},
	}, "owner")
	if err != nil {
		t.Fatal(err)
	}
	var finishAsk TaskAsk
	waitForCondition(t, 5*time.Second, "finish human ask opened", func() bool {
		cur, err := st.GetTask(ctx, tFinish.ID)
		if err != nil || cur.Status != TaskStatusNeedsYou {
			return false
		}
		asks, err := st.ListAsksByTask(ctx, tFinish.ID)
		if err == nil && len(asks) > 0 && asks[0].Kind == AskKindHumanForm && asks[0].Status == AskStatusOpen {
			finishAsk = asks[0]
			return true
		}
		return false
	})
	finTask, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    finishAsk.ID,
		Decision: "submit",
		EmitType: DefaultTaskTypeFinish,
		Fields:   map[string]any{"decision_reason": "No deploy needed", "target_env": "staging"},
	}, "owner")
	if err != nil || finTask.Status != TaskStatusCompleted {
		t.Fatalf("expected completed finish resolution, task=%+v err=%v", finTask, err)
	}
	finChain, _ := st.ListTasksByRoot(ctx, tFinish.RootID)
	if len(finChain) != 1 {
		t.Fatalf("expected no extra child for emit_type=finish, got %d tasks", len(finChain))
	}

	tCancel, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "release.review",
		Title:       "Cancel me",
		ProjectRoot: projDir,
		Fields:      map[string]any{"commit_sha": "9999999"},
	}, "owner")
	if err != nil {
		t.Fatal(err)
	}
	var cancelAsk TaskAsk
	waitForCondition(t, 5*time.Second, "cancel human ask opened", func() bool {
		cur, err := st.GetTask(ctx, tCancel.ID)
		if err != nil || cur.Status != TaskStatusNeedsYou {
			return false
		}
		asks, err := st.ListAsksByTask(ctx, tCancel.ID)
		if err == nil && len(asks) > 0 && asks[0].Kind == AskKindHumanForm && asks[0].Status == AskStatusOpen {
			cancelAsk = asks[0]
			return true
		}
		return false
	})
	canTask, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    cancelAsk.ID,
		Decision: "cancel",
		Note:     "Aborted by owner",
	}, "owner")
	if err != nil || canTask.Status != TaskStatusCancelled {
		t.Fatalf("expected cancelled human task, task=%+v err=%v", canTask, err)
	}
}

func TestHybridWorkflowPipeline_ScriptAgentHumanScript(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell script pipeline test requires POSIX /bin/sh")
	}

	hydraBin := buildTestHydraCLI(t)
	tmp := evalTempDir(t)
	globalDir := filepath.Join(tmp, "global")
	projDir := filepath.Join(tmp, "proj")
	for _, sub := range []string{"watcher-script", "analyzer-agent", "reviewer-human", "deployer-script"} {
		if err := os.MkdirAll(filepath.Join(projDir, ".hydra", "bots", sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(globalDir, 0o700); err != nil {
		t.Fatal(err)
	}

	taskTypesYAML := `version: 1
types:
  poll.trigger:
    fields:
      pr_number:
        type: string
        required: true
  code.analyze:
    fields:
      pr_number:
        type: string
        required: true
  human.review:
    fields:
      pr_number:
        type: string
        required: true
      analysis_note:
        type: string
        required: true
  deploy.finalize:
    fields:
      pr_number:
        type: string
        required: true
      analysis_note:
        type: string
        required: true
      release_tag:
        type: string
        required: true
`
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "task-types.yaml"), []byte(taskTypesYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	// Stage 1: script -> emits code.analyze
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "bots", "watcher-script", "bot.yaml"), []byte(`id: watcher-script
kind: script
name: Watcher Script
accepts: [poll.trigger]
emits: [code.analyze]
script:
  cmd: |
    PR=$(printf '%s' "$HYDRA_FIELDS_JSON" | sed -n 's/.*"pr_number":"\([^"]*\)".*/\1/p')
    "$HYDRA_BIN" task emit --type code.analyze --title "Analyze PR #$PR" --field "pr_number=$PR"
`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Stage 2: agent -> emits human.review
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "bots", "analyzer-agent", "bot.yaml"), []byte(`id: analyzer-agent
kind: agent
name: Analyzer Agent
accepts: [code.analyze]
emits: [human.review]
runtime:
  cli: codex
workspace:
  mode: readonly
permissions:
  cli_permission: default
  actions:
    emit_tasks: true
`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Stage 3: human -> picks deploy.finalize and submits release_tag
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "bots", "reviewer-human", "bot.yaml"), []byte(`id: reviewer-human
kind: human
name: Release Reviewer
accepts: [human.review]
emits: [deploy.finalize, finish]
form:
  prompt: "Confirm release tag for deployment"
  fields:
    release_tag:
      type: string
      required: true
`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Stage 4: script -> consumes release_tag and records output marker
	deployMarker := filepath.Join(tmp, "deployed.json")
	if err := os.WriteFile(filepath.Join(projDir, ".hydra", "bots", "deployer-script", "bot.yaml"), []byte(`id: deployer-script
kind: script
name: Deployer Script
accepts: [deploy.finalize]
emits: [finish]
script:
  cmd: |
    printf '%s' "$HYDRA_FIELDS_JSON" > "`+deployMarker+`"
    echo "deployed!"
  silent_if_no_emit: true
`), 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := OpenStore(filepath.Join(tmp, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sockDir, err := os.MkdirTemp("/tmp", "th-hybrid-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(sockDir)
	runSock := filepath.Join(sockDir, "run.sock")

	var mgr *Manager
	rt := &fakeRuntime{
		onCreate: func(_ string, _ string, _ string, prompt string, _ runtime.ConfigPatch) {
			m := tokenFileExtractRe.FindStringSubmatch(prompt)
			if len(m) < 2 {
				return
			}
			tokBytes, err := os.ReadFile(m[1])
			if err != nil {
				return
			}
			rc, ok := mgr.LookupRunToken(strings.TrimSpace(string(tokBytes)))
			if !ok {
				return
			}
			_, _ = mgr.StageEmit(context.Background(), rc, protocol.CreateTaskRequest{
				Type:   "human.review",
				Title:  "Review PR #77",
				Fields: map[string]any{"pr_number": "77", "analysis_note": "Clean diff"},
			})
			_, _, _ = mgr.CompleteRun(context.Background(), rc, "Analysis finished", nil)
		},
	}

	cfg := &config.Config{
		MachineID:    "m-hybrid",
		EnabledCLIs:  []string{"codex"},
		AllowedRoots: []string{projDir},
	}
	g := newTestExecutorGuard(t, cfg, tmp)
	mgr = NewManager(cfg, g, st, rt, ManagerOptions{
		GlobalDir:   globalDir,
		RunSockPath: runSock,
		TokenDir:    filepath.Join(tmp, "tokens"),
		SchedTick:   50 * time.Millisecond,
		CronTick:    time.Hour,
		JanitorTick: time.Hour,
		LookPath: func(file string) (string, error) {
			if file == "hydra" {
				return hydraBin, nil
			}
			return exec.LookPath(file)
		},
	})
	runSrv := NewRunUDSServer(runSock, mgr)
	if err := runSrv.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer runSrv.Close()

	ctx := context.Background()
	for _, botID := range []string{"watcher-script", "analyzer-agent", "reviewer-human", "deployer-script"} {
		if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: botID}, "owner"); err != nil {
			t.Fatalf("TrustBot(%s): %v", botID, err)
		}
	}
	mgr.Start(ctx)
	defer mgr.Shutdown()

	rootTask, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "poll.trigger",
		Title:       "PR #77 opened",
		ProjectRoot: projDir,
		Fields:      map[string]any{"pr_number": "77"},
	}, "owner")
	if err != nil {
		t.Fatal(err)
	}

	// Wait until stage 3 (human-review) opens its human_form ask.
	var reviewAsk TaskAsk
	waitForCondition(t, 12*time.Second, "stage 3 human_form ask opened", func() bool {
		chain, err := st.ListTasksByRoot(ctx, rootTask.RootID)
		if err != nil {
			return false
		}
		for _, tk := range chain {
			if tk.Type == "human.review" && tk.Status == TaskStatusNeedsYou {
				asks, _ := st.ListAsksByTask(ctx, tk.ID)
				if len(asks) > 0 && asks[0].Kind == AskKindHumanForm && asks[0].Status == AskStatusOpen {
					reviewAsk = asks[0]
					return true
				}
			}
		}
		return false
	})

	// Owner submits the human form -> selects deploy.finalize with release_tag="v1.2.3".
	if _, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    reviewAsk.ID,
		Decision: "submit",
		EmitType: "deploy.finalize",
		Fields:   map[string]any{"release_tag": "v1.2.3"},
	}, "owner"); err != nil {
		t.Fatalf("ResolveAsk(stage 3): %v", err)
	}

	// Wait for stage 4 (deployer-script) to finish and write the propagated fields!
	waitForCondition(t, 10*time.Second, "stage 4 deployer-script completed with marker written", func() bool {
		chain, err := st.ListTasksByRoot(ctx, rootTask.RootID)
		if err != nil || len(chain) != 4 {
			return false
		}
		for _, tk := range chain {
			if tk.Status != TaskStatusCompleted {
				return false
			}
		}
		_, statErr := os.Stat(deployMarker)
		return statErr == nil
	})

	deployedRaw, err := os.ReadFile(deployMarker)
	if err != nil {
		t.Fatalf("read deploy marker: %v", err)
	}
	var deployedFields map[string]any
	if err := json.Unmarshal(deployedRaw, &deployedFields); err != nil {
		t.Fatalf("unmarshal deployed fields: %v (raw=%s)", err, string(deployedRaw))
	}
	if deployedFields["pr_number"] != "77" || deployedFields["analysis_note"] != "Clean diff" || deployedFields["release_tag"] != "v1.2.3" {
		t.Fatalf("unexpected fields propagated to final script stage: %+v", deployedFields)
	}
}

func TestHumanFormAuditGuards_TrustReverifyAndUndeclaredFieldRejection(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	projDir := filepath.Join(root, "proj")
	hydraDir := filepath.Join(projDir, ".hydra")
	botDir := filepath.Join(hydraDir, "bots", "gate-human")
	if err := os.MkdirAll(botDir, 0o700); err != nil {
		t.Fatal(err)
	}

	taskTypesYAML := `version: 1
types:
  release.check:
    description: Release check
    fields:
      branch:
        type: string
        required: true
  release.ship:
    description: Ship release
    fields:
      branch:
        type: string
        required: true
      approved_by:
        type: string
        required: true
`
	if err := os.WriteFile(filepath.Join(hydraDir, "task-types.yaml"), []byte(taskTypesYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	botYAMLPath := filepath.Join(botDir, "bot.yaml")
	botYAML := `id: gate-human
kind: human
name: Release Gate
accepts: [release.check]
emits: [release.ship, finish]
form:
  prompt: Confirm approver
  fields:
    approved_by:
      type: string
      required: true
`
	if err := os.WriteFile(botYAMLPath, []byte(botYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, g := newTestGuard(t, []string{root})
	st, err := OpenStore(filepath.Join(root, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	mgr := NewManager(cfg, g, st, &fakeRuntime{}, ManagerOptions{
		GlobalDir:   filepath.Join(root, "global"),
		SchedTick:   50 * time.Millisecond,
		CronTick:    time.Hour,
		JanitorTick: time.Hour,
	})
	mgr.RegisterProject(projDir)
	if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: "gate-human"}, "owner"); err != nil {
		t.Fatalf("TrustBot: %v", err)
	}
	mgr.Start(ctx)
	defer mgr.Shutdown()

	tk, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "release.check",
		Title:       "Ship main",
		ProjectRoot: projDir,
		Fields:      map[string]any{"branch": "main"},
	}, "owner")
	if err != nil {
		t.Fatal(err)
	}

	var openAsk TaskAsk
	waitForCondition(t, 5*time.Second, "human_form ask opened", func() bool {
		cur, err := st.GetTask(ctx, tk.ID)
		if err != nil || cur.Status != TaskStatusNeedsYou {
			return false
		}
		asks, err := st.ListAsksByTask(ctx, tk.ID)
		if err != nil || len(asks) == 0 {
			return false
		}
		if asks[0].Kind == AskKindHumanForm && asks[0].Status == AskStatusOpen {
			openAsk = asks[0]
			return true
		}
		return false
	})

	// 1. Undeclared field attempting to overwrite upstream `branch` MUST be rejected with ErrBadRequest.
	_, err = mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    openAsk.ID,
		Decision: "submit",
		EmitType: "release.ship",
		Fields: map[string]any{
			"approved_by": "alice",
			"branch":      "evil-branch",
		},
	}, "owner")
	var rpcErr *protocol.RPCError
	if err == nil || !strings.Contains(err.Error(), "not declared") {
		t.Fatalf("expected undeclared field rejection, got err=%v", err)
	}
	if !strings.Contains(err.Error(), "branch") {
		t.Fatalf("expected error mentioning branch, got: %v", err)
	}
	if err != nil {
		if e, ok := err.(*protocol.RPCError); ok {
			rpcErr = e
		}
	}
	if rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ErrBadRequest for undeclared field, got %#v", err)
	}

	// 2. Tamper bot.yaml on disk after ask opened -> ResolveAsk MUST fail-closed with ErrUnauthorized.
	tamperedYAML := strings.Replace(botYAML, "Confirm approver", "TAMPERED PROMPT", 1)
	if err := os.WriteFile(botYAMLPath, []byte(tamperedYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    openAsk.ID,
		Decision: "submit",
		EmitType: "release.ship",
		Fields:   map[string]any{"approved_by": "alice"},
	}, "owner")
	if err == nil {
		t.Fatalf("expected ErrUnauthorized after tampering bot.yaml on disk")
	}
	if e, ok := err.(*protocol.RPCError); !ok || e.Code != protocol.ErrUnauthorized {
		t.Fatalf("expected ErrUnauthorized after bot.yaml tamper, got %#v", err)
	}
	// Ask must remain open after failed trust re-check.
	if afterAsk, aErr := st.GetAsk(ctx, openAsk.ID); aErr != nil || afterAsk.Status != AskStatusOpen {
		t.Fatalf("expected ask to stay open after ErrUnauthorized, got %+v err=%v", afterAsk, aErr)
	}

	// 3. Re-trust bot and submit cleanly -> upstream `branch: "main"` is preserved intact.
	if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: "gate-human"}, "owner"); err != nil {
		t.Fatalf("re-TrustBot: %v", err)
	}
	if _, err := mgr.ResolveAsk(ctx, protocol.ResolveTaskAskRequest{
		AskID:    openAsk.ID,
		Decision: "submit",
		EmitType: "release.ship",
		Fields:   map[string]any{"approved_by": "alice"},
	}, "owner"); err != nil {
		t.Fatalf("ResolveAsk after re-trust: %v", err)
	}
	chain, err := st.ListTasksByRoot(ctx, tk.RootID)
	if err != nil || len(chain) != 2 {
		t.Fatalf("expected 2 tasks in chain, got len=%d err=%v", len(chain), err)
	}
	for _, ch := range chain {
		if ch.Type == "release.ship" {
			if ch.Fields["branch"] != "main" || ch.Fields["approved_by"] != "alice" {
				t.Fatalf("unexpected downstream fields: %+v", ch.Fields)
			}
		}
	}
}

func TestScriptEnvStripsHostSecretsCaseInsensitive(t *testing.T) {
	root := t.TempDir()
	cfg, g := newTestGuard(t, []string{root})
	st, err := OpenStore(filepath.Join(root, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	mgr := NewManager(cfg, g, st, &fakeRuntime{}, ManagerOptions{
		GlobalDir:   filepath.Join(root, "global"),
		RunSockPath: filepath.Join(root, "run.sock"),
	})

	baseEnv := []string{
		"PATH=/usr/bin:/bin",
		"KEEP_ME=hello",
		"HYDRA_PASSWORD=secret-1",
		"hydra_password=secret-2",
		"HYDRA_VAULT_PASSPHRASE=secret-3",
		"Hydra_Enroll_Token=secret-4",
		"HYDRA_ROOM_TOKEN=secret-5",
		"ACTRLS_PASSWORD=secret-6",
		"actrls_vault_passphrase=secret-7",
		"ACTRLS_ENROLL_TOKEN=secret-8",
		"ACTRLS_RUN_TOKEN=secret-9",
		"HYDRA_RUN_TOKEN=stale-token",
		"hydra_task_id=stale-task",
	}
	env, err := mgr.buildScriptEnvFrom(baseEnv, Task{
		ID:     "tsk-1",
		RootID: "tsk-1",
		Type:   "poll.event",
		Title:  "Check",
	}, root, filepath.Join(root, "tok"))
	if err != nil {
		t.Fatalf("buildScriptEnvFrom: %v", err)
	}

	seen := map[string]string{}
	for _, kv := range env {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		seen[strings.ToUpper(kv[:idx])] = kv[idx+1:]
	}
	for _, forbidden := range []string{
		"HYDRA_PASSWORD",
		"HYDRA_VAULT_PASSPHRASE",
		"HYDRA_ENROLL_TOKEN",
		"HYDRA_ROOM_TOKEN",
		"ACTRLS_PASSWORD",
		"ACTRLS_VAULT_PASSPHRASE",
		"ACTRLS_ENROLL_TOKEN",
		"ACTRLS_RUN_TOKEN",
		"HYDRA_RUN_TOKEN",
	} {
		if v, exists := seen[forbidden]; exists {
			t.Fatalf("host secret %s leaked into script env (value=%q)", forbidden, v)
		}
	}
	if seen["KEEP_ME"] != "hello" {
		t.Fatalf("expected benign env KEEP_ME=hello preserved, got %q", seen["KEEP_ME"])
	}
	if seen["HYDRA_TASK_ID"] != "tsk-1" {
		t.Fatalf("expected HYDRA_TASK_ID=tsk-1, got %q", seen["HYDRA_TASK_ID"])
	}
}

func TestScriptTaskAskReleasesRunTokenAndSlot(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell script test")
	}
	ctx := context.Background()
	root := t.TempDir()
	projDir := filepath.Join(root, "proj")
	hydraDir := filepath.Join(projDir, ".hydra")
	botDir := filepath.Join(hydraDir, "bots", "ask-script")
	if err := os.MkdirAll(botDir, 0o700); err != nil {
		t.Fatal(err)
	}

	hydraBin := buildTestHydraCLI(t)
	tokenPathMarker := filepath.Join(root, "token-path.txt")
	secretLeakMarker := filepath.Join(root, "secret-leak.txt")
	t.Setenv("HYDRA_PASSWORD", "do-not-leak-to-script")

	taskTypesYAML := `version: 1
types:
  ask.demo:
    description: Script that asks owner
    fields: {}
`
	if err := os.WriteFile(filepath.Join(hydraDir, "task-types.yaml"), []byte(taskTypesYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	scriptContent := `#!/bin/sh
set -eu
printf '%s' "$HYDRA_TOKEN_FILE" > ` + tokenPathMarker + `
printf '%s' "${HYDRA_PASSWORD:-}" > ` + secretLeakMarker + `
"$HYDRA_BIN" task ask --prompt "Approve risky step?"
`
	if err := os.WriteFile(filepath.Join(botDir, "ask.sh"), []byte(scriptContent), 0o700); err != nil {
		t.Fatal(err)
	}
	botYAML := `id: ask-script
kind: script
name: Ask Script
accepts: [ask.demo]
emits: [finish]
workspace:
  mode: readonly
script:
  file: ask.sh
  timeout_sec: 30
`
	if err := os.WriteFile(filepath.Join(botDir, "bot.yaml"), []byte(botYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, g := newTestGuard(t, []string{root})
	st, err := OpenStore(filepath.Join(root, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sockDir, err := os.MkdirTemp("/tmp", "th-ask-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(sockDir)
	runSock := filepath.Join(sockDir, "run.sock")
	mgr := NewManager(cfg, g, st, &fakeRuntime{}, ManagerOptions{
		GlobalDir:   filepath.Join(root, "global"),
		RunSockPath: runSock,
		TokenDir:    filepath.Join(root, "tokens"),
		SchedTick:   50 * time.Millisecond,
		CronTick:    time.Hour,
		JanitorTick: time.Hour,
		LookPath: func(file string) (string, error) {
			if file == "hydra" {
				return hydraBin, nil
			}
			return exec.LookPath(file)
		},
	})
	srv := NewRunUDSServer(runSock, mgr)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("Start RunUDSServer: %v", err)
	}
	defer srv.Close()

	mgr.RegisterProject(projDir)
	if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: "ask-script"}, "owner"); err != nil {
		t.Fatalf("TrustBot: %v", err)
	}
	mgr.Start(ctx)
	defer mgr.Shutdown()

	tk, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "ask.demo",
		Title:       "Pause for owner",
		ProjectRoot: projDir,
	}, "owner")
	if err != nil {
		t.Fatal(err)
	}

	waitForCondition(t, 10*time.Second, "task paused on ask, run interrupted, and token cleaned up", func() bool {
		cur, err := st.GetTask(ctx, tk.ID)
		if err != nil || cur.Status != TaskStatusNeedsYou {
			return false
		}
		runs, err := st.ListRuns(ctx, tk.ID)
		if err != nil || len(runs) != 1 || runs[0].Status != RunStatusInterrupted {
			return false
		}
		mgr.mu.Lock()
		active := len(mgr.runsByID)
		mgr.mu.Unlock()
		if active != 0 {
			return false
		}
		tokBytes, err := os.ReadFile(tokenPathMarker)
		if err != nil {
			return false
		}
		tokPath := strings.TrimSpace(string(tokBytes))
		if tokPath == "" {
			return false
		}
		_, statErr := os.Stat(tokPath)
		return os.IsNotExist(statErr)
	})

	tokPathBytes, err := os.ReadFile(tokenPathMarker)
	if err != nil {
		t.Fatalf("read tokenPathMarker: %v", err)
	}
	tokPath := strings.TrimSpace(string(tokPathBytes))
	if tokPath == "" {
		t.Fatalf("expected non-empty HYDRA_TOKEN_FILE")
	}
	if _, statErr := os.Stat(tokPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected run token file %q to be deleted after script ask exit, statErr=%v", tokPath, statErr)
	}
	secretLeak, err := os.ReadFile(secretLeakMarker)
	if err != nil {
		t.Fatalf("read secretLeakMarker: %v", err)
	}
	if string(secretLeak) != "" {
		t.Fatalf("HYDRA_PASSWORD leaked to real script subprocess: %q", string(secretLeak))
	}
	runs, err := st.ListRuns(ctx, tk.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != RunStatusInterrupted {
		t.Fatalf("expected single interrupted run row after script ask pause, got %+v err=%v", runs, err)
	}
}

func TestBuildScriptCommandWindowsSafety(t *testing.T) {
	cmd, err := buildScriptCommandForOS("windows", BotSpec{
		ID:     "win-cmd",
		Kind:   BotKindScript,
		Script: &BotScriptSpec{Cmd: "echo hello"},
	}, "")
	if err != nil {
		t.Fatalf("buildScriptCommandForOS(windows, cmd): %v", err)
	}
	if len(cmd.Args) != 4 || cmd.Args[1] != "/D" || cmd.Args[2] != "/C" || cmd.Args[3] != "echo hello" {
		t.Fatalf("expected Windows script.cmd to use cmd /D /C, got args=%q", cmd.Args)
	}

	fileCmd, err := buildScriptCommandForOS("windows", BotSpec{
		ID:     "win-file",
		Kind:   BotKindScript,
		Script: &BotScriptSpec{File: "run.bat"},
	}, `C:\Users\Alice Smith\run.bat`)
	if err != nil {
		t.Fatalf("buildScriptCommandForOS(windows, file): %v", err)
	}
	if fileCmd == nil {
		t.Fatalf("expected non-nil *exec.Cmd for Windows script.file")
	}
}

func TestScriptFileRejectsDotPrefixedHiddenSegments(t *testing.T) {
	root := t.TempDir()
	for _, bad := range []string{".check.sh", ".sub/run.sh", "sub/.hidden.sh", "../escape.sh", "/abs/run.sh"} {
		if _, err := validateScriptRelativePath(bad); err == nil {
			t.Fatalf("expected validateScriptRelativePath(%q) to fail", bad)
		}
	}
	for _, good := range []string{"check.sh", "./check.sh", "sub/run.sh"} {
		if _, err := validateScriptRelativePath(good); err != nil {
			t.Fatalf("expected validateScriptRelativePath(%q) to succeed, got %v", good, err)
		}
	}

	// Verify ValidateRegistry rejects dot-prefixed script.file on disk-loaded registry too.
	botDir := filepath.Join(root, "bots", "dot-bot")
	if err := os.MkdirAll(filepath.Join(botDir, ".sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "task-types.yaml"), []byte("version: 1\ntypes:\n  p.ev:\n    description: ev\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(botDir, ".sub", "run.sh"), []byte("#!/bin/sh\necho hi\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(botDir, "bot.yaml"), []byte("id: dot-bot\nkind: script\nname: Dot\naccepts: [p.ev]\nscript:\n  file: .sub/run.sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	reg, err := LoadScopeRegistry(root, "")
	if err != nil {
		t.Fatalf("LoadScopeRegistry: %v", err)
	}
	rep := ValidateRegistry(reg, &config.Config{EnabledCLIs: []string{"codex"}})
	if rep.Valid || rep.BotErrs["dot-bot"] == "" {
		t.Fatalf("expected ValidateRegistry to reject hidden dot-prefixed script.file, got rep=%+v", rep)
	}
}

func TestScriptExplicitCompleteHonorsSilentIfNoEmit(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX shell script test")
	}
	ctx := context.Background()
	root := t.TempDir()
	projDir := filepath.Join(root, "proj")
	hydraDir := filepath.Join(projDir, ".hydra")
	botDir := filepath.Join(hydraDir, "bots", "silent-cli-script")
	if err := os.MkdirAll(botDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hydraBin := buildTestHydraCLI(t)
	if err := os.WriteFile(filepath.Join(hydraDir, "task-types.yaml"), []byte("version: 1\ntypes:\n  poll.quiet:\n    description: Quiet poll\n    fields: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	botYAML := `id: silent-cli-script
kind: script
name: Silent CLI Script
accepts: [poll.quiet]
emits: [finish]
workspace:
  mode: readonly
script:
  cmd: '"$HYDRA_BIN" task complete --summary "nothing new"'
  timeout_sec: 30
  silent_if_no_emit: true
`
	if err := os.WriteFile(filepath.Join(botDir, "bot.yaml"), []byte(botYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, g := newTestGuard(t, []string{root})
	st, err := OpenStore(filepath.Join(root, "tasks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var mu sync.Mutex
	var chainEvents []protocol.TaskChainCompletedEvent
	sockDir, err := os.MkdirTemp("/tmp", "th-silent-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(sockDir)
	runSock := filepath.Join(sockDir, "run.sock")
	mgr := NewManager(cfg, g, st, &fakeRuntime{}, ManagerOptions{
		GlobalDir:   filepath.Join(root, "global"),
		RunSockPath: runSock,
		TokenDir:    filepath.Join(root, "tokens"),
		SchedTick:   50 * time.Millisecond,
		CronTick:    time.Hour,
		JanitorTick: time.Hour,
		OnEvent: func(action string, payload any) {
			if action == protocol.EventTaskChainCompleted {
				if ev, ok := payload.(protocol.TaskChainCompletedEvent); ok {
					mu.Lock()
					chainEvents = append(chainEvents, ev)
					mu.Unlock()
				}
			}
		},
		LookPath: func(file string) (string, error) {
			if file == "hydra" {
				return hydraBin, nil
			}
			return exec.LookPath(file)
		},
	})
	srv := NewRunUDSServer(runSock, mgr)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("Start RunUDSServer: %v", err)
	}
	defer srv.Close()

	mgr.RegisterProject(projDir)
	if _, err := mgr.TrustBot(ctx, protocol.TrustBotRequest{ScopeRoot: projDir, BotID: "silent-cli-script"}, "owner"); err != nil {
		t.Fatalf("TrustBot: %v", err)
	}
	mgr.Start(ctx)
	defer mgr.Shutdown()

	tk, err := mgr.CreateTask(ctx, protocol.CreateTaskRequest{
		Type:        "poll.quiet",
		Title:       "Poll once",
		ProjectRoot: projDir,
	}, "owner")
	if err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 10*time.Second, "silent explicit-complete task done and chain event emitted", func() bool {
		cur, err := st.GetTask(ctx, tk.ID)
		if err != nil || cur.Status != TaskStatusCompleted {
			return false
		}
		runs, err := st.ListRuns(ctx, tk.ID)
		if err != nil || len(runs) != 1 || runs[0].Status != RunStatusCompleted {
			return false
		}
		mu.Lock()
		n := len(chainEvents)
		mu.Unlock()
		return n > 0
	})

	mu.Lock()
	gotEvents := append([]protocol.TaskChainCompletedEvent(nil), chainEvents...)
	mu.Unlock()
	if len(gotEvents) != 1 || gotEvents[0].Notify {
		t.Fatalf("expected silent chain completion event (Notify=false) when silent_if_no_emit script calls hydra task complete with 0 emits, got %+v", gotEvents)
	}
}
