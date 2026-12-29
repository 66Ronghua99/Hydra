package coworker

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const validDraftJSON = `{
	"id": "ops-reviewer",
	"name": "Ops Reviewer",
	"title": "Release Safety Reviewer",
	"avatar": "OR",
	"color": "#0ea5e9",
	"description": "Reviews deployment plans and security regressions.",
	"cli_permission": "read-only",
	"skills": ["code-review"],
	"soul_md": "# Ops Reviewer\n\nFocus on release safety."
}`

func newDraftTestManager(t *testing.T, rt RuntimeBridge) (*Manager, string) {
	t.Helper()
	tmp := t.TempDir()
	st, err := OpenStore(filepath.Join(tmp, "coworker.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	roster := NewRoster(tmp, st, nil)
	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	auditPath := filepath.Join(tmp, "audit.log")
	g, err := guard.New(&config.Config{
		MachineID:    "m-draft-test",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		Mode:         config.ModeControl,
		EnabledCLIs:  []string{"agy", "codex"},
		AllowedRoots: []string{tmp},
	}, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	mgr, err := NewManager(ManagerConfig{
		MachineID: "m-draft-test",
		GlobalDir: tmp,
		Store:     st,
		Roster:    roster,
		Runtime:   rt,
		Guard:     g,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)
	return mgr, auditPath
}

func TestBuildAIDraftPromptForbidsToolsAndShell(t *testing.T) {
	prompt := buildAIDraftPrompt("Create a backend reviewer")
	required := []string{
		"Hydra AI Coworker blueprint",
		"headless non-interactive mode",
		"Do NOT call any tools",
		"do NOT execute any shell commands",
		"do NOT read or list local files or directories",
		"do NOT ask interactive questions",
		"ONLY a single valid JSON object",
		"Create a backend reviewer",
	}
	for _, needle := range required {
		if !strings.Contains(prompt, needle) {
			t.Fatalf("buildAIDraftPrompt missing %q in:\n%s", needle, prompt)
		}
	}
}

func TestAIDraftCoworkerHeadlessAutoDenyRecoversFast(t *testing.T) {
	for _, tc := range []struct {
		name           string
		emitInsideInit bool
	}{
		{name: "mid_turn_interaction", emitInsideInit: false},
		{name: "early_interaction_during_create", emitInsideInit: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt := newMockRuntimeBridge()
			mgr, auditPath := newDraftTestManager(t, rt)

			approvalItem := func(key runtime.SessionKey) protocol.PendingInteraction {
				return protocol.PendingInteraction{
					InteractionID: "int-ls-1",
					AgentType:     key.AgentType,
					SessionID:     key.SessionID,
					Kind:          "approval",
					Title:         "Run ls -la",
					Options: []protocol.InteractionOption{
						{ID: "allow_once", Label: "Allow once", Scope: "once"},
						{ID: "reject_always", Label: "Reject always", Scope: "reject"},
						{ID: "reject_once", Label: "Reject once", Scope: "reject"},
					},
				}
			}

			// When auto-deny arrives, the simulated model recovers and outputs valid draft JSON.
			rt.onRespondInteraction = func(key runtime.SessionKey, resp runtime.InteractionResponse) *protocol.RPCError {
				if resp.Decision != "reject_once" {
					t.Errorf("expected auto-deny decision=reject_once, got %q", resp.Decision)
				}
				rt.mu.Lock()
				rt.assistantText[key] = validDraftJSON
				rt.mu.Unlock()
				go rt.EmitTurnFinished(key, nil)
				return nil
			}

			rt.onCreateSession = func(key runtime.SessionKey) {
				item := approvalItem(key)
				rt.mu.Lock()
				rt.pendingInteractions[key] = []protocol.PendingInteraction{item}
				rt.mu.Unlock()
				if tc.emitInsideInit {
					// Emit synchronously before CreateSession returns (tests earlyInteractions drain).
					rt.EmitInteractionRequested(key, item)
				} else {
					go func() {
						time.Sleep(15 * time.Millisecond)
						rt.EmitInteractionRequested(key, item)
					}()
				}
			}

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			start := time.Now()
			detail, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{
				Prompt: "Create an ops reviewer",
				CLI:    "agy",
			})
			if err != nil {
				t.Fatalf("AIDraftCoworker failed: %v", err)
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Fatalf("AIDraftCoworker took too long (%v), expected immediate auto-deny recovery", elapsed)
			}
			if detail.Summary.ID != "ops-reviewer" {
				t.Fatalf("unexpected draft detail: %+v", detail.Summary)
			}

			// Verify CreateSession received read-only + ToolApprovalDeny (never AutoApproveTools).
			rt.mu.Lock()
			calls := append([]recordedPromptCall(nil), rt.calls...)
			rt.mu.Unlock()
			if len(calls) != 1 {
				t.Fatalf("expected 1 CreateSession call, got %d", len(calls))
			}
			if calls[0].Patch.PermissionMode == nil || *calls[0].Patch.PermissionMode != protocol.PermissionModeReadOnly {
				t.Fatalf("expected PermissionMode=read-only, got %+v", calls[0].Patch.PermissionMode)
			}
			if calls[0].Patch.AutoApproveTools || calls[0].Patch.ToolApprovalMode != runtime.ToolApprovalDeny {
				t.Fatalf("expected AutoApproveTools=false and ToolApprovalMode=%q, got auto=%v mode=%q",
					runtime.ToolApprovalDeny, calls[0].Patch.AutoApproveTools, calls[0].Patch.ToolApprovalMode)
			}

			// Verify exactly one reject_once response was sent (deduplicated across early + pending drains).
			rt.mu.Lock()
			resps := append([]runtime.InteractionResponse(nil), rt.interactionResponses...)
			rt.mu.Unlock()
			if len(resps) != 1 || resps[0].Decision != "reject_once" {
				t.Fatalf("expected 1 reject_once response, got %+v", resps)
			}

			// Verify local audit log captured the auto-deny event.
			auditBytes, err := os.ReadFile(auditPath)
			if err != nil {
				t.Fatalf("read audit log: %v", err)
			}
			auditText := string(auditBytes)
			if !strings.Contains(auditText, `"action":"coworker_draft_interaction"`) || !strings.Contains(auditText, `"status":"auto_denied"`) {
				t.Fatalf("expected coworker_draft_interaction auto_denied in audit log, got:\n%s", auditText)
			}
		})
	}
}

func TestAIDraftCoworkerFailsFastOnNonDeniableOrLoopingInteractions(t *testing.T) {
	t.Run("no_reject_option", func(t *testing.T) {
		rt := newMockRuntimeBridge()
		mgr, auditPath := newDraftTestManager(t, rt)

		var cancelled int
		var cancelMu sync.Mutex
		rt.onCancelTurn = func(key runtime.SessionKey) {
			cancelMu.Lock()
			cancelled++
			cancelMu.Unlock()
		}
		rt.onCreateSession = func(key runtime.SessionKey) {
			go func() {
				time.Sleep(15 * time.Millisecond)
				rt.EmitInteractionRequested(key, protocol.PendingInteraction{
					InteractionID: "int-no-reject",
					AgentType:     key.AgentType,
					SessionID:     key.SessionID,
					Kind:          "approval",
					Title:         "Dangerous command",
					Options: []protocol.InteractionOption{
						{ID: "allow_once", Label: "Allow once", Scope: "once"},
						{ID: "allow_always", Label: "Allow always", Scope: "session"},
					},
				})
			}()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{Prompt: "Create reviewer", CLI: "agy"})
		if err == nil {
			t.Fatalf("expected fail-fast error when approval has no reject option")
		}
		if strings.Contains(err.Error(), "context deadline exceeded") {
			t.Fatalf("must fail fast instead of hanging to deadline, got: %v", err)
		}
		if !strings.Contains(err.Error(), "no_reject_option") {
			t.Fatalf("expected actionable no_reject_option error, got: %v", err)
		}
		waitUntil(t, 1*time.Second, "CancelTurn invoked on fail-fast abort", func() bool {
			cancelMu.Lock()
			defer cancelMu.Unlock()
			return cancelled >= 1
		})
		auditBytes, _ := os.ReadFile(auditPath)
		if !strings.Contains(string(auditBytes), `"status":"aborted"`) {
			t.Fatalf("expected aborted audit record, got:\n%s", string(auditBytes))
		}
	})

	t.Run("interactive_question", func(t *testing.T) {
		rt := newMockRuntimeBridge()
		mgr, _ := newDraftTestManager(t, rt)

		rt.onCreateSession = func(key runtime.SessionKey) {
			go func() {
				time.Sleep(15 * time.Millisecond)
				rt.EmitInteractionRequested(key, protocol.PendingInteraction{
					InteractionID: "int-q1",
					AgentType:     key.AgentType,
					SessionID:     key.SessionID,
					Kind:          "question",
					Title:         "Clarify role",
					Options: []protocol.InteractionOption{
						{ID: "reject_once", Label: "Cancel", Scope: "reject"},
					},
				})
			}()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{Prompt: "Create reviewer", CLI: "agy"})
		if err == nil || !strings.Contains(err.Error(), "interactive_question") {
			t.Fatalf("expected actionable interactive_question abort, got: %v", err)
		}
	})

	t.Run("respond_interaction_failure", func(t *testing.T) {
		rt := newMockRuntimeBridge()
		mgr, _ := newDraftTestManager(t, rt)

		rt.onRespondInteraction = func(key runtime.SessionKey, resp runtime.InteractionResponse) *protocol.RPCError {
			return &protocol.RPCError{Code: protocol.ErrInternal, Message: "broken pipe"}
		}
		rt.onCreateSession = func(key runtime.SessionKey) {
			go func() {
				time.Sleep(15 * time.Millisecond)
				rt.EmitInteractionRequested(key, protocol.PendingInteraction{
					InteractionID: "int-err",
					AgentType:     key.AgentType,
					SessionID:     key.SessionID,
					Kind:          "approval",
					Title:         "Run cmd",
					Options:       []protocol.InteractionOption{{ID: "reject_once", Label: "Reject", Scope: "reject"}},
				})
			}()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{Prompt: "Create reviewer", CLI: "agy"})
		if err == nil || !strings.Contains(err.Error(), "failed to auto-deny") {
			t.Fatalf("expected actionable respond_failed error, got: %v", err)
		}
	})

	t.Run("auto_deny_loop_circuit_breaker", func(t *testing.T) {
		rt := newMockRuntimeBridge()
		mgr, _ := newDraftTestManager(t, rt)

		rt.onCreateSession = func(key runtime.SessionKey) {
			go func() {
				time.Sleep(15 * time.Millisecond)
				for i := 1; i <= maxDraftAutoDenies+2; i++ {
					rt.EmitPermissionDecision(key, runtime.PermissionDecision{
						ToolTitle: "ls",
						ToolKind:  "execute",
						Verdict:   "auto_denied",
						OptionID:  "reject_once",
						Reason:    "headless_non_interactive",
					})
				}
			}()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{Prompt: "Create reviewer", CLI: "agy"})
		if err == nil || !strings.Contains(err.Error(), "repeatedly attempted restricted tool calls") {
			t.Fatalf("expected auto-deny loop circuit-breaker error, got: %v", err)
		}
	})

	t.Run("driver_cancelled_no_reject_option_aborts_immediately", func(t *testing.T) {
		rt := newMockRuntimeBridge()
		mgr, _ := newDraftTestManager(t, rt)

		rt.onCreateSession = func(key runtime.SessionKey) {
			go func() {
				time.Sleep(15 * time.Millisecond)
				rt.EmitPermissionDecision(key, runtime.PermissionDecision{
					ToolTitle: "bash",
					ToolKind:  "execute",
					Verdict:   "cancelled",
					Reason:    "headless_no_reject_option",
				})
			}()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{Prompt: "Create reviewer", CLI: "agy"})
		if err == nil || !strings.Contains(err.Error(), "headless_no_reject_option") {
			t.Fatalf("expected headless_no_reject_option fail-fast error, got: %v", err)
		}
	})
}

func TestAIDraftCoworkerEndToEndWithACPDriver(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell fake ACP CLI script test runs on Unix")
	}

	tmp := t.TempDir()
	decisionLog := filepath.Join(tmp, "acp-perm-outcome.log")
	fakeCLI := filepath.Join(tmp, "fake-agy.sh")
	script := `#!/bin/sh
if [ "$1" != "acp" ]; then
  exit 0
fi
OUT_LOG="$FAKE_ACP_DECISION_LOG"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"draft-acp-1"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      prompt_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      # Trigger a tool permission escalation mid-draft (reproduces Issue #180).
      printf '{"jsonrpc":"2.0","id":9001,"method":"session/request_permission","params":{"sessionId":"draft-acp-1","toolCall":{"toolCallId":"tc-1","title":"List workspace","kind":"execute","rawInput":{"command":"ls -la"}},"options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"reject_once","name":"Reject once","kind":"reject_once"}]}}\n'
      # Wait for the permission response from ACPDriver.
      IFS= read -r perm_resp
      printf '%s\n' "$perm_resp" >> "$OUT_LOG"
      # After receiving reject_once, output valid coworker blueprint JSON and finish turn.
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"draft-acp-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"{\"id\":\"ops-reviewer\",\"name\":\"Ops Reviewer\",\"title\":\"Release Safety Reviewer\",\"avatar\":\"OR\",\"color\":\"#0ea5e9\",\"description\":\"Reviews deployment plans.\",\"cli_permission\":\"read-only\",\"skills\":[\"code-review\"],\"soul_md\":\"# Ops Reviewer\\n\\nStay safe.\"}"}}}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id"
      ;;
    *'"id":'*'"method":'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      if [ -n "$id" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      fi
      ;;
  esac
done
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake ACP CLI: %v", err)
	}

	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	cfg := &config.Config{
		MachineID:    "m-e2e-draft",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		Mode:         config.ModeControl,
		EnabledCLIs:  []string{"agy"},
		AllowedRoots: []string{tmp},
		CLIPolicies: map[string]config.CLIPolicy{
			"agy": {
				DefaultPermission: protocol.PermissionModeDefault,
				AllowFullAccess:   false,
			},
		},
	}

	var (
		auditMu           sync.Mutex
		auditEntries      []string
		ownerInteractions []protocol.InteractionRequestedEvent
	)
	acpDrv := runtime.NewACPDriver(runtime.ACPDriverOptions{
		AgentType:      "agy",
		DefaultBinary:  fakeCLI,
		ExtraEnv:       []string{"FAKE_ACP_DECISION_LOG=" + decisionLog},
		InitTimeout:    5 * time.Second,
		RequestTimeout: 5 * time.Second,
	})
	rtMgr := runtime.NewManager(cfg, nil, []runtime.Driver{acpDrv}, runtime.ManagerCallbacks{
		OnInteractionRequested: func(_ context.Context, ev protocol.InteractionRequestedEvent) {
			auditMu.Lock()
			ownerInteractions = append(ownerInteractions, ev)
			auditMu.Unlock()
		},
		Audit: func(action, status, detail string) {
			auditMu.Lock()
			auditEntries = append(auditEntries, action+"|"+status+"|"+detail)
			auditMu.Unlock()
		},
	})
	defer rtMgr.Shutdown(context.Background())

	mgr, _ := newDraftTestManager(t, rtMgr)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	start := time.Now()
	detail, err := mgr.AIDraftCoworker(ctx, protocol.AIDraftCoworkerRequest{
		Prompt: "Create an ops reviewer",
		CLI:    "agy",
	})
	if err != nil {
		t.Fatalf("AIDraftCoworker E2E failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("AIDraftCoworker E2E took too long: %v", elapsed)
	}
	if detail.Summary.ID != "ops-reviewer" || detail.Summary.Name != "Ops Reviewer" {
		t.Fatalf("unexpected draft result: %+v", detail.Summary)
	}

	// Verify the fake ACP CLI received reject_once (not allow_once, not timeout).
	rawResp, err := os.ReadFile(decisionLog)
	if err != nil {
		t.Fatalf("read decision log: %v", err)
	}
	var parsedResp struct {
		Result struct {
			Outcome struct {
				Outcome  string `json:"outcome"`
				OptionID string `json:"optionId"`
			} `json:"outcome"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rawResp, &parsedResp); err != nil {
		t.Fatalf("parse fake CLI response %q: %v", string(rawResp), err)
	}
	if parsedResp.Result.Outcome.Outcome != "selected" || parsedResp.Result.Outcome.OptionID != "reject_once" {
		t.Fatalf("expected CLI to receive selected/reject_once, got %s", string(rawResp))
	}

	// Verify Owner never got a spurious interaction notification and runtime audited auto_denied.
	auditMu.Lock()
	defer auditMu.Unlock()
	if len(ownerInteractions) != 0 {
		t.Fatalf("draft session must NOT notify Owner with pending interactions, got %+v", ownerInteractions)
	}
	foundAudit := false
	for _, entry := range auditEntries {
		if strings.Contains(entry, "runtime_permission_decision|auto_denied|") && strings.Contains(entry, `reason="headless_non_interactive"`) {
			foundAudit = true
			break
		}
	}
	if !foundAudit {
		t.Fatalf("expected runtime_permission_decision auto_denied audit entry, got %v", auditEntries)
	}
}
