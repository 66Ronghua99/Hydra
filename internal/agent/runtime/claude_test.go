package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func writeFakeClaudeScript(t *testing.T, dir, body string) string {
	t.Helper()
	p := filepath.Join(dir, "claude")
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write fake claude: %v", err)
	}
	return p
}

func TestClaudeDriverStreamJSONApprovalResumeCircuitBreakerCancelAndRecycle(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("unix shell fake claude test")
	}

	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}

	argsRecordFile := filepath.Join(tmp, "claude-args.log")
	envRecordFile := filepath.Join(tmp, "claude-env.log")

	// Fake bidirectional stream-json claude binary supporting:
	// - "approve": emits system/init, thinking delta (must NOT leak to text), control_request(can_use_tool), waits for control_response, streams text_delta, emits result
	// - "deny5": fires 5 consecutive can_use_tool requests to test headless 5-deny circuit breaker
	// - "slow": waits for interrupt control_request and returns cancelled result
	// - default: streams simple text_delta and result
	fakeBin := writeFakeClaudeScript(t, tmp, `
printf '%s\n' "$*" >> "`+argsRecordFile+`"
printf 'BASE=%s TOKEN=%s\n' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" >> "`+envRecordFile+`"
echo '{"type":"system","subtype":"init","session_id":"fake-sid","model":"claude-sonnet-4-6","slash_commands":["/help","/compact"]}'
while IFS= read -r line; do
  case "$line" in
    *"TRIGGER_APPROVE"*)
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"thinking"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden-thought"}}}'
      echo '{"type":"control_request","request_id":"req-tool-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo hi"}}}'
      IFS= read -r resp
      case "$resp" in
        *'"behavior":"allow"'*)
          echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
          echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Approved "}}}'
          echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"result!"}}}'
          echo '{"type":"stream_event","event":{"type":"content_block_stop"}}'
          echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","usage":{"input_tokens":120}}'
          ;;
        *)
          echo '{"type":"result","subtype":"error","is_error":true,"result":"denied by user"}'
          ;;
      esac
      ;;
    *"TRIGGER_DENY5"*)
      for i in 1 2 3 4 5 6; do
        echo "{\"type\":\"control_request\",\"request_id\":\"req-d-$i\",\"request\":{\"subtype\":\"can_use_tool\",\"tool_name\":\"Bash\",\"input\":{\"command\":\"rm -rf /tmp/x\"}}}"
        IFS= read -r _ || exit 1
      done
      ;;
    *"TRIGGER_SLOW"*)
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Working..."}}}'
      while IFS= read -r ctrl; do
        case "$ctrl" in
          *'"subtype":"interrupt"'*)
            echo '{"type":"result","subtype":"error","is_error":true,"result":"interrupted"}'
            break
            ;;
        esac
      done
      ;;
    *)
      echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Echo OK"}}}'
      echo '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'
      ;;
  esac
done
`)

	var envMu sync.Mutex
	currentProfileEnv := []string{
		"ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic",
		"ANTHROPIC_AUTH_TOKEN=sk-mm-profile-1111",
	}

	drv := NewClaudeDriver(ClaudeDriverOptions{
		DefaultBinary: fakeBin,
		CancelGrace:   2 * time.Second,
		EnvProvider: func() []string {
			envMu.Lock()
			defer envMu.Unlock()
			return append([]string(nil), currentProfileEnv...)
		},
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	var (
		cbMu         sync.Mutex
		deltas       = make(map[string]string)
		interactions = make(chan protocol.PendingInteraction, 8)
		finished     = make(chan protocol.TurnOutcome, 8)
		telemetryIn  int
	)
	drv.SetCallbacks(DriverCallbacks{
		OnContentDelta: func(key SessionKey, _ string, _ string, delta string) {
			cbMu.Lock()
			deltas[key.SessionID] += delta
			cbMu.Unlock()
		},
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			interactions <- item
		},
		OnTurnFinished: func(_ SessionKey, outcome protocol.TurnOutcome) {
			finished <- outcome
		},
		OnContextTelemetry: func(_ SessionKey, ev ContextTelemetry) {
			cbMu.Lock()
			telemetryIn = ev.InputTokens
			cbMu.Unlock()
		},
	})

	// 1. Fail-closed permission gate: full-access rejected when AllowFullAccess=false.
	fullMode := protocol.PermissionModeFullAccess
	_, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:   "claude",
		ProjectPath: projDir,
		CreateNew:   true,
		Patch:       ConfigPatch{PermissionMode: &fullMode},
		Policy:      config.CLIPolicy{AllowFullAccess: false, BinaryPath: fakeBin},
	})
	var rpcErr *protocol.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN when AllowFullAccess=false, got %v", err)
	}

	// 2. Open new session, send TRIGGER_APPROVE, approve interaction, verify streaming delta + no thinking leak.
	policy := config.CLIPolicy{AllowFullAccess: true, BinaryPath: fakeBin, DefaultPermission: protocol.PermissionModeDefault}
	snap, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:   "claude",
		ProjectPath: projDir,
		CreateNew:   true,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession failed: %v", err)
	}
	if err := drv.SendPrompt(context.Background(), snap.SessionID, PromptInput{Text: "TRIGGER_APPROVE"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt(TRIGGER_APPROVE) failed: %v", err)
	}

	select {
	case item := <-interactions:
		if item.Kind != "approval" || item.Title != "Bash" {
			t.Fatalf("unexpected interaction: %+v", item)
		}
		if err := drv.RespondInteraction(context.Background(), snap.SessionID, InteractionResponse{
			InteractionID: item.InteractionID,
			Decision:      "allow_once",
		}); err != nil {
			t.Fatalf("RespondInteraction failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for can_use_tool interaction")
	}

	select {
	case out := <-finished:
		if out.State != "completed" {
			t.Fatalf("expected completed outcome, got %+v", out)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for turn finish")
	}

	cbMu.Lock()
	gotDelta := deltas[snap.SessionID]
	gotTel := telemetryIn
	cbMu.Unlock()
	if gotDelta != "Approved result!" {
		t.Fatalf("streamed delta = %q, want %q", gotDelta, "Approved result!")
	}
	if strings.Contains(gotDelta, "hidden-thought") {
		t.Fatalf("thinking leaked into streamed delta: %q", gotDelta)
	}
	if gotTel != 120 {
		t.Fatalf("telemetry InputTokens = %d, want 120", gotTel)
	}

	// 3. Switch provider profile env and RecycleIdle -> idle process closes; next prompt respawns with --resume and new env!
	envMu.Lock()
	currentProfileEnv = []string{
		"ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic",
		"ANTHROPIC_AUTH_TOKEN=sk-ds-profile-2222",
	}
	envMu.Unlock()

	recycled, activeTurns := drv.RecycleIdle(context.Background())
	if !recycled || activeTurns != 0 {
		t.Fatalf("RecycleIdle = (%v, %d), want (true, 0)", recycled, activeTurns)
	}
	if err := drv.SendPrompt(context.Background(), snap.SessionID, PromptInput{Text: "HELLO_AFTER_SWITCH"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt after RecycleIdle failed: %v", err)
	}
	select {
	case out := <-finished:
		if out.State != "completed" {
			t.Fatalf("expected completed after switch, got %+v", out)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for post-switch turn")
	}
	rawArgs, _ := os.ReadFile(argsRecordFile)
	if !strings.Contains(string(rawArgs), "--resume="+snap.SessionID) {
		t.Fatalf("expected --resume=%s on respawn after RecycleIdle, args:\n%s", snap.SessionID, string(rawArgs))
	}
	rawEnv, _ := os.ReadFile(envRecordFile)
	if !strings.Contains(string(rawEnv), "BASE=https://api.deepseek.com/anthropic TOKEN=sk-ds-profile-2222") {
		t.Fatalf("expected new provider env after RecycleIdle, env log:\n%s", string(rawEnv))
	}

	// 4. CancelTurn sends interrupt control_request and settles cleanly without interrupting RecycleIdle test.
	if err := drv.SendPrompt(context.Background(), snap.SessionID, PromptInput{Text: "TRIGGER_SLOW"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt(TRIGGER_SLOW) failed: %v", err)
	}
	// While active turn is running, RecycleIdle must NOT kill the active turn!
	time.Sleep(100 * time.Millisecond)
	_, activeDuringSlow := drv.RecycleIdle(context.Background())
	if activeDuringSlow != 1 {
		t.Fatalf("expected activeTurns=1 during active turn, got %d", activeDuringSlow)
	}
	if err := drv.CancelTurn(context.Background(), snap.SessionID); err != nil {
		t.Fatalf("CancelTurn failed: %v", err)
	}
	select {
	case out := <-finished:
		if out.State != "cancelled" {
			t.Fatalf("expected cancelled outcome after CancelTurn, got %+v", out)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for cancelled turn finish")
	}

	// 5. Headless ToolApprovalDeny triggers 5-deny fail-fast circuit breaker.
	headlessSnap, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:   "claude",
		ProjectPath: projDir,
		CreateNew:   true,
		Patch:       ConfigPatch{ToolApprovalMode: ToolApprovalDeny},
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession headless failed: %v", err)
	}
	if err := drv.SendPrompt(context.Background(), headlessSnap.SessionID, PromptInput{Text: "TRIGGER_DENY5"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt(TRIGGER_DENY5) failed: %v", err)
	}
	select {
	case out := <-finished:
		if out.State != "error" || !strings.Contains(out.Error, "circuit breaker") {
			t.Fatalf("expected circuit breaker error outcome, got %+v", out)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for headless 5-deny circuit breaker")
	}

	// 6. AskUserQuestion classification produces Kind="question" with parsed questions.
	qInput := json.RawMessage(`{"questions":[{"question":"Which DB?","header":"Storage","options":[{"label":"SQLite","description":"Local"}]}]}`)
	qItem := buildClaudePendingInteraction("int-q", "s-1", "AskUserQuestion", isClaudeQuestionTool("AskUserQuestion", qInput), qInput)
	if qItem.Kind != "question" || len(qItem.Questions) != 1 || qItem.Questions[0].Prompt != "Which DB?" {
		t.Fatalf("unexpected AskUserQuestion interaction: %+v", qItem)
	}
}

func TestClaudeDriverHostEnvIsolationWhenThirdPartyProfileActive(t *testing.T) {
	// Pure unit verification of buildClaudeChildEnv (runs on all OSes including Windows).
	hostEnv := []string{
		"PATH=/usr/bin",
		"ANTHROPIC_API_KEY=sk-host-official-secret",
		"ANTHROPIC_BASE_URL=https://stale.host.example",
		"ANTHROPIC_MODEL=claude-old-host",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=0",
	}
	thirdPartyExtra := []string{
		"ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic",
		"ANTHROPIC_AUTH_TOKEN=sk-mm-profile-token-9999",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
	}
	childThirdParty := buildClaudeChildEnv(hostEnv, thirdPartyExtra)
	for _, kv := range childThirdParty {
		if strings.HasPrefix(strings.ToUpper(kv), "ANTHROPIC_API_KEY=") {
			t.Fatalf("host ANTHROPIC_API_KEY leaked into third-party profile child env: %v", childThirdParty)
		}
		if strings.HasPrefix(strings.ToUpper(kv), "ANTHROPIC_MODEL=") {
			t.Fatalf("stale host ANTHROPIC_MODEL leaked into third-party profile child env: %v", childThirdParty)
		}
	}
	// Official profile (no ANTHROPIC_BASE_URL in extra) preserves host ANTHROPIC_API_KEY.
	childOfficial := buildClaudeChildEnv([]string{"PATH=/usr/bin", "ANTHROPIC_API_KEY=sk-host-official-secret"}, nil)
	foundHostKey := false
	for _, kv := range childOfficial {
		if kv == "ANTHROPIC_API_KEY=sk-host-official-secret" {
			foundHostKey = true
		}
	}
	if !foundHostKey {
		t.Fatalf("official profile must preserve host ANTHROPIC_API_KEY, got %v", childOfficial)
	}

	if goruntime.GOOS == "windows" {
		return
	}

	// End-to-end spawn verification with t.Setenv("ANTHROPIC_API_KEY", ...).
	t.Setenv("ANTHROPIC_API_KEY", "sk-host-official-secret")
	t.Setenv("ANTHROPIC_MODEL", "claude-host-leaked-model")

	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	envDumpFile := filepath.Join(tmp, "child-env.txt")
	fakeBin := writeFakeClaudeScript(t, tmp, `
env > "`+envDumpFile+`"
while IFS= read -r _; do
  echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
done
`)

	drv := NewClaudeDriver(ClaudeDriverOptions{
		DefaultBinary: fakeBin,
		EnvProvider: func() []string {
			return append([]string(nil), thirdPartyExtra...)
		},
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	done := make(chan protocol.TurnOutcome, 1)
	drv.SetCallbacks(DriverCallbacks{
		OnTurnFinished: func(_ SessionKey, o protocol.TurnOutcome) { done <- o },
	})

	policy := config.CLIPolicy{BinaryPath: fakeBin}
	snap, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:   "claude",
		ProjectPath: projDir,
		CreateNew:   true,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}
	if err := drv.SendPrompt(context.Background(), snap.SessionID, PromptInput{Text: "hi"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt: %v", err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for turn")
	}

	dumpedBytes, err := os.ReadFile(envDumpFile)
	if err != nil {
		t.Fatalf("read child env dump: %v", err)
	}
	dumped := string(dumpedBytes)
	if strings.Contains(dumped, "ANTHROPIC_API_KEY=") || strings.Contains(dumped, "sk-host-official-secret") {
		t.Fatalf("host ANTHROPIC_API_KEY leaked into spawned child process:\n%s", dumped)
	}
	if strings.Contains(dumped, "claude-host-leaked-model") {
		t.Fatalf("host ANTHROPIC_MODEL leaked into spawned child process:\n%s", dumped)
	}
	if !strings.Contains(dumped, "ANTHROPIC_BASE_URL=https://api.minimaxi.com/anthropic") ||
		!strings.Contains(dumped, "ANTHROPIC_AUTH_TOKEN=sk-mm-profile-token-9999") {
		t.Fatalf("expected active profile env vars in child process:\n%s", dumped)
	}
}

func TestClaudeDriverConcurrencySendPromptBusyAndRespondVsCloseNoPanic(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("unix shell fake claude concurrency test")
	}

	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	spawnCountFile := filepath.Join(tmp, "spawns.log")
	fakeBin := writeFakeClaudeScript(t, tmp, `
echo "spawn" >> "`+spawnCountFile+`"
while IFS= read -r _; do
  echo '{"type":"control_request","request_id":"req-race-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo 1"}}}'
  IFS= read -r _ || exit 0
  echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
done
`)

	drv := NewClaudeDriver(ClaudeDriverOptions{
		DefaultBinary: fakeBin,
		CancelGrace:   200 * time.Millisecond,
	})
	defer func() { _ = drv.Shutdown(context.Background()) }()

	interactions := make(chan protocol.PendingInteraction, 8)
	drv.SetCallbacks(DriverCallbacks{
		OnInteractionRequested: func(_ SessionKey, item protocol.PendingInteraction) {
			interactions <- item
		},
	})

	policy := config.CLIPolicy{BinaryPath: fakeBin}
	snap, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:   "claude",
		ProjectPath: projDir,
		CreateNew:   true,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession: %v", err)
	}

	// 1. Concurrent SendPrompt calls on the same session: exactly one succeeds, the other gets ERR_SESSION_BUSY, and only 1 process spawns.
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = drv.SendPrompt(context.Background(), snap.SessionID, PromptInput{Text: "race-prompt"}, nil, policy)
		}()
	}
	wg.Wait()

	okCount := 0
	busyCount := 0
	for _, e := range errs {
		if e == nil {
			okCount++
			continue
		}
		var rpcErr *protocol.RPCError
		if errors.As(e, &rpcErr) && rpcErr.Code == protocol.ErrSessionBusy {
			busyCount++
		} else {
			t.Fatalf("unexpected concurrent SendPrompt error: %v", e)
		}
	}
	if okCount != 1 || busyCount != 1 {
		t.Fatalf("expected 1 ok and 1 ERR_SESSION_BUSY, got ok=%d busy=%d errs=%v", okCount, busyCount, errs)
	}

	// 2. Concurrent RespondInteraction vs CloseSession must NEVER panic (no send on closed channel).
	var item protocol.PendingInteraction
	select {
	case item = <-interactions:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for interaction")
	}

	var closeWG sync.WaitGroup
	closeWG.Add(2)
	go func() {
		defer closeWG.Done()
		_ = drv.RespondInteraction(context.Background(), snap.SessionID, InteractionResponse{
			InteractionID: item.InteractionID,
			Decision:      "allow_once",
		})
	}()
	go func() {
		defer closeWG.Done()
		_ = drv.CloseSession(context.Background(), snap.SessionID)
	}()
	closeWG.Wait()

	// Verify only 1 process was ever spawned.
	spawnData, _ := os.ReadFile(spawnCountFile)
	if lines := strings.Fields(string(spawnData)); len(lines) != 1 {
		t.Fatalf("expected exactly 1 spawned process, got %d (%q)", len(lines), string(spawnData))
	}

	// 3. CancelTurn with an already-cancelled ctx exits waitLoop promptly without spinning.
	snap2, err := drv.OpenSession(context.Background(), OpenSessionRequest{
		AgentType:   "claude",
		ProjectPath: projDir,
		CreateNew:   true,
		Policy:      policy,
	})
	if err != nil {
		t.Fatalf("OpenSession 2: %v", err)
	}
	if err := drv.SendPrompt(context.Background(), snap2.SessionID, PromptInput{Text: "cancel-ctx"}, nil, policy); err != nil {
		t.Fatalf("SendPrompt 2: %v", err)
	}
	select {
	case <-interactions:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for interaction 2")
	}
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	_ = drv.CancelTurn(canceledCtx, snap2.SessionID)
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("CancelTurn with cancelled ctx took too long (%v); waitLoop may have spun", elapsed)
	}
}
