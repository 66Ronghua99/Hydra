package taskhub

import (
	"context"
	"encoding/json"
	"fmt"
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

type draftMockRuntime struct {
	mu sync.Mutex

	seq                int
	createdSessions    []draftCreatedSession
	closedSessions     []runtime.SessionKey
	cancelledSessions  []runtime.SessionKey
	responses          []draftRecordedResponse
	markdownBySession  map[runtime.SessionKey]string
	liveStateBySession map[runtime.SessionKey]*protocol.SessionLiveState
	pendingBySession   map[runtime.SessionKey][]protocol.PendingInteraction

	onCreate func(ctx context.Context, key runtime.SessionKey, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError

	activityListeners     []func(runtime.SessionKey, protocol.LiveActivity)
	turnFinishedListeners []func(runtime.SessionKey, error)
	interReqListeners     []func(runtime.SessionKey, protocol.PendingInteraction)
	interResListeners     []func(runtime.SessionKey, string)
	permDecListeners      []func(runtime.SessionKey, runtime.PermissionDecision)
}

type draftCreatedSession struct {
	Key         runtime.SessionKey
	ProjectPath string
	Prompt      string
	Patch       runtime.ConfigPatch
}

type draftRecordedResponse struct {
	Key  runtime.SessionKey
	Resp runtime.InteractionResponse
}

func newDraftMockRuntime() *draftMockRuntime {
	return &draftMockRuntime{
		markdownBySession:  make(map[runtime.SessionKey]string),
		liveStateBySession: make(map[runtime.SessionKey]*protocol.SessionLiveState),
		pendingBySession:   make(map[runtime.SessionKey][]protocol.PendingInteraction),
	}
}

func (r *draftMockRuntime) CreateSession(ctx context.Context, agentType, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError) {
	r.mu.Lock()
	r.seq++
	sessID := fmt.Sprintf("draft-sess-%d", r.seq)
	key := runtime.SessionKey{AgentType: agentType, SessionID: sessID}
	r.createdSessions = append(r.createdSessions, draftCreatedSession{
		Key:         key,
		ProjectPath: projectPath,
		Prompt:      input.Text,
		Patch:       patch,
	})
	hook := r.onCreate
	r.mu.Unlock()

	if hook != nil {
		if rpcErr := hook(ctx, key, projectPath, input, patch, r); rpcErr != nil {
			return "", nil, rpcErr
		}
	}
	return sessID, nil, nil
}

func (r *draftMockRuntime) SendPrompt(context.Context, string, string, string, runtime.PromptInput, runtime.ConfigPatch) *protocol.RPCError {
	return nil
}

func (r *draftMockRuntime) RespondInteraction(_ context.Context, agentType, sessionID string, resp runtime.InteractionResponse) *protocol.RPCError {
	key := runtime.SessionKey{AgentType: agentType, SessionID: sessionID}
	r.mu.Lock()
	r.responses = append(r.responses, draftRecordedResponse{Key: key, Resp: resp})
	items := r.pendingBySession[key]
	kept := items[:0]
	for _, it := range items {
		if it.InteractionID != resp.InteractionID {
			kept = append(kept, it)
		}
	}
	r.pendingBySession[key] = kept
	r.mu.Unlock()
	return nil
}

func (r *draftMockRuntime) HasPendingInteraction(agentType, sessionID, interactionID string) bool {
	key := runtime.SessionKey{AgentType: agentType, SessionID: sessionID}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, it := range r.pendingBySession[key] {
		if it.InteractionID == interactionID {
			return true
		}
	}
	return false
}

func (r *draftMockRuntime) PendingInteractions(agentType, sessionID string) []protocol.PendingInteraction {
	key := runtime.SessionKey{AgentType: agentType, SessionID: sessionID}
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]protocol.PendingInteraction(nil), r.pendingBySession[key]...)
}

func (r *draftMockRuntime) CancelTurn(_ context.Context, agentType, sessionID string) *protocol.RPCError {
	r.mu.Lock()
	r.cancelledSessions = append(r.cancelledSessions, runtime.SessionKey{AgentType: agentType, SessionID: sessionID})
	r.mu.Unlock()
	return nil
}

func (r *draftMockRuntime) CloseSession(_ context.Context, agentType, sessionID string) {
	r.mu.Lock()
	r.closedSessions = append(r.closedSessions, runtime.SessionKey{AgentType: agentType, SessionID: sessionID})
	r.mu.Unlock()
}

func (r *draftMockRuntime) LastCompletedMarkdown(agentType, sessionID string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.markdownBySession[runtime.SessionKey{AgentType: agentType, SessionID: sessionID}]
}

func (r *draftMockRuntime) GetSessionLiveState(_ context.Context, agentType, sessionID, _ string, _ bool) (*protocol.SessionLiveState, *protocol.RPCError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if st, ok := r.liveStateBySession[runtime.SessionKey{AgentType: agentType, SessionID: sessionID}]; ok {
		return st, nil
	}
	return &protocol.SessionLiveState{AgentType: agentType, SessionID: sessionID}, nil
}

func (r *draftMockRuntime) AddActivityListener(fn func(runtime.SessionKey, protocol.LiveActivity)) {
	r.mu.Lock()
	r.activityListeners = append(r.activityListeners, fn)
	r.mu.Unlock()
}

func (r *draftMockRuntime) AddTurnFinishedListener(fn func(runtime.SessionKey, error)) {
	r.mu.Lock()
	r.turnFinishedListeners = append(r.turnFinishedListeners, fn)
	r.mu.Unlock()
}

func (r *draftMockRuntime) AddInteractionRequestedListener(fn func(runtime.SessionKey, protocol.PendingInteraction)) {
	r.mu.Lock()
	r.interReqListeners = append(r.interReqListeners, fn)
	r.mu.Unlock()
}

func (r *draftMockRuntime) AddInteractionResolvedListener(fn func(runtime.SessionKey, string)) {
	r.mu.Lock()
	r.interResListeners = append(r.interResListeners, fn)
	r.mu.Unlock()
}

func (r *draftMockRuntime) AddPermissionDecisionListener(fn func(runtime.SessionKey, runtime.PermissionDecision)) {
	r.mu.Lock()
	r.permDecListeners = append(r.permDecListeners, fn)
	r.mu.Unlock()
}

func (r *draftMockRuntime) emitTurnFinished(key runtime.SessionKey, err error) {
	r.mu.Lock()
	ls := make([]func(runtime.SessionKey, error), len(r.turnFinishedListeners))
	copy(ls, r.turnFinishedListeners)
	r.mu.Unlock()
	for _, fn := range ls {
		fn(key, err)
	}
}

func (r *draftMockRuntime) emitInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	r.mu.Lock()
	r.pendingBySession[key] = append(r.pendingBySession[key], item)
	ls := make([]func(runtime.SessionKey, protocol.PendingInteraction), len(r.interReqListeners))
	copy(ls, r.interReqListeners)
	r.mu.Unlock()
	for _, fn := range ls {
		fn(key, item)
	}
}

func (r *draftMockRuntime) emitPermissionDecision(key runtime.SessionKey, dec runtime.PermissionDecision) {
	r.mu.Lock()
	ls := make([]func(runtime.SessionKey, runtime.PermissionDecision), len(r.permDecListeners))
	copy(ls, r.permDecListeners)
	r.mu.Unlock()
	for _, fn := range ls {
		fn(key, dec)
	}
}

func (r *draftMockRuntime) setOutput(key runtime.SessionKey, md string) {
	r.mu.Lock()
	r.markdownBySession[key] = md
	r.mu.Unlock()
}

type draftTestEnv struct {
	mgr       *Manager
	store     *Store
	guard     *guard.Guard
	cfg       *config.Config
	rt        *draftMockRuntime
	globalDir string
	auditPath string

	evMu   sync.Mutex
	events []draftCapturedEvent
}

type draftCapturedEvent struct {
	Action  string
	Payload any
}

func newDraftTestEnv(t *testing.T, extraRoots ...string) *draftTestEnv {
	t.Helper()
	globalDir := t.TempDir()
	pub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	roots := append([]string{globalDir}, extraRoots...)
	cfg := &config.Config{
		MachineID:    "m-th-draft",
		MachineName:  "draft-box",
		OwnerPubKey:  crypto.EncodePublicKey(pub),
		Mode:         config.ModeControl,
		AllowedRoots: roots,
		EnabledCLIs:  []string{"agy", "codex"},
		CLIPolicies: map[string]config.CLIPolicy{
			"agy":   {AllowFullAccess: false},
			"codex": {AllowFullAccess: true},
		},
	}
	auditPath := filepath.Join(globalDir, "audit.jsonl")
	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	st, err := OpenStore(filepath.Join(globalDir, "tasks.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	rt := newDraftMockRuntime()
	env := &draftTestEnv{
		store:     st,
		guard:     g,
		cfg:       cfg,
		rt:        rt,
		globalDir: globalDir,
		auditPath: auditPath,
	}
	mgr := NewManager(cfg, g, st, rt, ManagerOptions{
		GlobalDir: globalDir,
		OnEvent: func(action string, payload any) {
			env.evMu.Lock()
			env.events = append(env.events, draftCapturedEvent{Action: action, Payload: payload})
			env.evMu.Unlock()
		},
	})
	env.mgr = mgr
	t.Cleanup(mgr.Shutdown)
	return env
}

func waitForDraftStatus(t *testing.T, mgr *Manager, jobID string, wantStatuses ...string) protocol.TaskHubDraftJob {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := mgr.GetTaskHubDraft(context.Background(), jobID)
		if err == nil {
			for _, w := range wantStatuses {
				if resp.Job.Status == w {
					return resp.Job
				}
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	resp, _ := mgr.GetTaskHubDraft(context.Background(), jobID)
	t.Fatalf("timed out waiting for job %s to reach %v (current=%+v)", jobID, wantStatuses, resp)
	return protocol.TaskHubDraftJob{}
}

const sampleWorkflowDraftJSON = `{
  "summary": "2-bot code & review workflow with kickoff task",
  "task_types": [
    {
      "name": "app.implement",
      "description": "Implement a scoped change",
      "fields": {
        "module": { "type": "string", "required": true }
      }
    },
    {
      "name": "app.review",
      "description": "Review a completed change",
      "fields": {
        "module": { "type": "string", "required": true }
      }
    }
  ],
  "bots": [
    {
      "id": "impl-bot",
      "name": "Implementer Bot",
      "description": "Implements module changes",
      "accepts": ["app.implement"],
      "emits": ["app.review"],
      "runtime": { "cli": "agy", "effort": "high", "timeout_sec": 1200 },
      "workspace": { "mode": "readonly" },
      "permissions": { "cli_permission": "default", "emit_tasks": true, "notify_owner": true },
      "budget": { "max_concurrency": 1, "max_retries": 1, "max_hops": 4 },
      "soul_md": "# Implementer Bot\n\nBuild clean changes."
    },
    {
      "id": "rev-bot",
      "name": "Reviewer Bot",
      "description": "Reviews module changes",
      "accepts": ["app.review"],
      "emits": ["finish"],
      "runtime": { "cli": "agy", "effort": "medium", "timeout_sec": 900 },
      "workspace": { "mode": "readonly" },
      "permissions": { "cli_permission": "default", "emit_tasks": true, "notify_owner": true },
      "budget": { "max_concurrency": 1, "max_retries": 1, "max_hops": 4 },
      "soul_md": "# Reviewer Bot\n\nAudit changes thoroughly."
    }
  ],
  "task": {
    "type": "app.implement",
    "title": "Implement auth module",
    "fields": { "module": "auth" },
    "body_md": "Add JWT validation."
  }
}`

func TestTaskHubDraftStateMachineTimeoutQueueCancelRetryDismiss(t *testing.T) {
	env := newDraftTestEnv(t)

	// 1. Verify timeout clamping [30, 600] and mode defaults (180 task/bot, 300 workflow).
	if got := clampDraftTimeoutSec(protocol.TaskHubDraftModeTask, 0); got != 180 {
		t.Fatalf("expected task default timeout 180, got %d", got)
	}
	if got := clampDraftTimeoutSec(protocol.TaskHubDraftModeBot, 0); got != 180 {
		t.Fatalf("expected bot default timeout 180, got %d", got)
	}
	if got := clampDraftTimeoutSec(protocol.TaskHubDraftModeWorkflow, 0); got != 300 {
		t.Fatalf("expected workflow default timeout 300, got %d", got)
	}
	if got := clampDraftTimeoutSec(protocol.TaskHubDraftModeTask, 5); got != 30 {
		t.Fatalf("expected min clamped timeout 30, got %d", got)
	}
	if got := clampDraftTimeoutSec(protocol.TaskHubDraftModeWorkflow, 9999); got != 600 {
		t.Fatalf("expected max clamped timeout 600, got %d", got)
	}

	// 2. Verify input boundaries (prompt > 16 KiB, invalid mode, invalid effort, forbidden scope).
	if _, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
		Mode:   protocol.TaskHubDraftModeTask,
		Prompt: strings.Repeat("a", maxDraftPromptBytes+1),
	}); err == nil || err.(*protocol.RPCError).Code != protocol.ErrPayloadTooLarge {
		t.Fatalf("expected ErrPayloadTooLarge for oversized prompt, got %v", err)
	}
	if _, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
		Mode:   "unknown",
		Prompt: "hello",
	}); err == nil || err.(*protocol.RPCError).Code != protocol.ErrBadRequest {
		t.Fatalf("expected ErrBadRequest for invalid mode, got %v", err)
	}
	if _, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
		Mode:   protocol.TaskHubDraftModeTask,
		Prompt: "hello",
		Effort: "bad effort!",
	}); err == nil || err.(*protocol.RPCError).Code != protocol.ErrBadRequest {
		t.Fatalf("expected ErrBadRequest for invalid effort, got %v", err)
	}
	if _, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
		Mode:      protocol.TaskHubDraftModeTask,
		ScopeRoot: t.TempDir(),
		Prompt:    "hello",
	}); err == nil || err.(*protocol.RPCError).Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ErrPathForbidden for outside scope_root, got %v", err)
	}

	// 3. Concurrency cap (2) + Queue cap (4) = 6 max active/queued; 7th rejected with ERR_SESSION_BUSY.
	releaseCh := make(chan struct{})
	startedCh := make(chan runtime.SessionKey, 10)
	env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
		m.setOutput(key, `{"summary":"Simple task","task":{"type":"general.task","title":"Run check"}}`)
		startedCh <- key
		go func() {
			<-releaseCh
			m.emitTurnFinished(key, nil)
		}()
		return nil
	}

	var jobIDs []string
	for i := 0; i < maxConcurrentDraftJobs+maxQueuedDraftJobs; i++ {
		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: fmt.Sprintf("Task %d", i),
			CLI:    "agy",
		})
		if err != nil {
			t.Fatalf("StartTaskHubDraft #%d failed: %v", i, err)
		}
		if resp.Job.Status != protocol.TaskHubDraftStatusQueued {
			t.Fatalf("expected initial job status queued, got %s", resp.Job.Status)
		}
		jobIDs = append(jobIDs, resp.Job.JobID)
	}

	// 7th job must be rejected with ERR_SESSION_BUSY.
	if _, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
		Mode:   protocol.TaskHubDraftModeTask,
		Prompt: "Overflow task",
		CLI:    "agy",
	}); err == nil || err.(*protocol.RPCError).Code != protocol.ErrSessionBusy {
		t.Fatalf("expected ErrSessionBusy when queue is full, got %v", err)
	}

	// Wait for exactly 2 concurrent running sessions.
	<-startedCh
	<-startedCh
	select {
	case extra := <-startedCh:
		t.Fatalf("expected max %d concurrent draft sessions, got extra %+v", maxConcurrentDraftJobs, extra)
	case <-time.After(60 * time.Millisecond):
	}

	// Dismissing an active/queued job must be rejected with ERR_SESSION_BUSY.
	if _, err := env.mgr.DismissTaskHubDraft(context.Background(), jobIDs[0]); err == nil || err.(*protocol.RPCError).Code != protocol.ErrSessionBusy {
		t.Fatalf("expected ErrSessionBusy dismissing running draft, got %v", err)
	}
	if _, err := env.mgr.DismissTaskHubDraft(context.Background(), jobIDs[5]); err == nil || err.(*protocol.RPCError).Code != protocol.ErrSessionBusy {
		t.Fatalf("expected ErrSessionBusy dismissing queued draft, got %v", err)
	}

	// Cancel a queued job -> status cancelled immediately.
	cancelResp, err := env.mgr.CancelTaskHubDraft(context.Background(), jobIDs[5])
	if err != nil || cancelResp.Job.Status != protocol.TaskHubDraftStatusCancelled {
		t.Fatalf("expected cancelled queued job, got resp=%+v err=%v", cancelResp, err)
	}

	// Release remaining jobs and verify all 5 complete cleanly.
	close(releaseCh)
	for i := 0; i < 5; i++ {
		job := waitForDraftStatus(t, env.mgr, jobIDs[i], protocol.TaskHubDraftStatusCompleted)
		if job.Validation == nil || !job.Validation.Valid {
			t.Fatalf("expected valid completed job %s, got %+v", jobIDs[i], job.Validation)
		}
	}

	// ListTaskHubDrafts without include_preview must omit Preview/Validation while preserving summary counts.
	listResp, err := env.mgr.ListTaskHubDrafts(context.Background(), protocol.ListTaskHubDraftsRequest{})
	if err != nil || len(listResp.Jobs) != 6 {
		t.Fatalf("expected 6 jobs in list, got %d err=%v", len(listResp.Jobs), err)
	}
	for _, j := range listResp.Jobs {
		if j.Preview != nil || j.Validation != nil {
			t.Fatalf("expected lightweight list item to omit Preview/Validation, got %+v", j)
		}
	}

	// Retry cancelled job with overridden prompt/model/effort (clearing effort via pointer) & timeout.
	env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
		m.setOutput(key, `{"summary":"Retried task","task":{"type":"general.task","title":"Retried check"}}`)
		go m.emitTurnFinished(key, nil)
		return nil
	}
	emptyEffort := ""
	retryResp, err := env.mgr.RetryTaskHubDraft(context.Background(), protocol.RetryTaskHubDraftRequest{
		JobID:      jobIDs[5],
		Prompt:     "Refined prompt",
		CLI:        "codex",
		Effort:     &emptyEffort,
		TimeoutSec: 90,
	})
	if err != nil {
		t.Fatalf("RetryTaskHubDraft failed: %v", err)
	}
	if retryResp.Job.Attempt != 2 || retryResp.Job.CLI != "codex" || retryResp.Job.Effort != "" || retryResp.Job.TimeoutSec != 90 {
		t.Fatalf("unexpected retry job state: %+v", retryResp.Job)
	}
	retriedDone := waitForDraftStatus(t, env.mgr, jobIDs[5], protocol.TaskHubDraftStatusCompleted)
	if retriedDone.Preview == nil || retriedDone.Preview.Task == nil || retriedDone.Preview.Task.Title != "Retried check" {
		t.Fatalf("unexpected retried preview: %+v", retriedDone.Preview)
	}

	// Dismiss completed job -> removed, and second dismiss is idempotent.
	if _, err := env.mgr.DismissTaskHubDraft(context.Background(), jobIDs[5]); err != nil {
		t.Fatalf("DismissTaskHubDraft failed: %v", err)
	}
	if _, err := env.mgr.DismissTaskHubDraft(context.Background(), jobIDs[5]); err != nil {
		t.Fatalf("idempotent DismissTaskHubDraft failed: %v", err)
	}

	// 4. Real timeout cancellation test.
	env.mgr.testDraftTimeoutFunc = func(int) time.Duration { return 60 * time.Millisecond }
	env.rt.onCreate = func(_ context.Context, _ runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, _ *draftMockRuntime) *protocol.RPCError {
		// Never emit turn finished so context deadline fires.
		return nil
	}
	toResp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
		Mode:       protocol.TaskHubDraftModeTask,
		Prompt:     "Slow task",
		CLI:        "agy",
		TimeoutSec: 30,
	})
	if err != nil {
		t.Fatalf("StartTaskHubDraft timeout test: %v", err)
	}
	failedJob := waitForDraftStatus(t, env.mgr, toResp.Job.JobID, protocol.TaskHubDraftStatusFailed)
	if !strings.Contains(failedJob.Error, "timed out") {
		t.Fatalf("expected timeout error message, got %q", failedJob.Error)
	}
}

func TestTaskHubDraftHeadlessSecurityGuardsAndWatcherIsolation(t *testing.T) {
	// Verify ToolApprovalMode is never JSON-serialized (PR #185 invariant).
	perm := protocol.PermissionModeReadOnly
	patchBytes, err := json.Marshal(runtime.ConfigPatch{
		PermissionMode:   &perm,
		ToolApprovalMode: runtime.ToolApprovalDeny,
		UseBotBroker:     true,
	})
	if err != nil {
		t.Fatalf("marshal ConfigPatch: %v", err)
	}
	if strings.Contains(string(patchBytes), "deny") || strings.Contains(strings.ToLower(string(patchBytes)), "tool_approval") {
		t.Fatalf("ToolApprovalMode must remain json:\"-\" and never serialize: %s", string(patchBytes))
	}

	t.Run("auto_deny_recovers_and_persists_watcher_isolation", func(t *testing.T) {
		env := newDraftTestEnv(t)
		var capturedPatch runtime.ConfigPatch
		var capturedDir string
		var capturedKey runtime.SessionKey

		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, projectPath string, _ runtime.PromptInput, patch runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			capturedPatch = patch
			capturedDir = projectPath
			capturedKey = key
			m.setOutput(key, `{"summary":"Safe task","task":{"type":"general.task","title":"Check docs"}}`)
			// Emit 1 early approval interaction before CreateSession returns to test race guard.
			m.emitInteraction(key, protocol.PendingInteraction{
				InteractionID: "int-early-1",
				AgentType:     key.AgentType,
				SessionID:     key.SessionID,
				Kind:          "approval",
				Title:         "Run ls",
				Options: []protocol.InteractionOption{
					{ID: "allow_once", Scope: "once"},
					{ID: "reject_once", Scope: "reject"},
				},
			})
			go func() {
				time.Sleep(40 * time.Millisecond)
				m.emitTurnFinished(key, nil)
			}()
			return nil
		}

		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: "Draft a doc check task",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatalf("StartTaskHubDraft: %v", err)
		}
		done := waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusCompleted)
		if done.Validation == nil || !done.Validation.Valid {
			t.Fatalf("expected valid draft after auto-deny recovery, got %+v", done)
		}
		if capturedPatch.PermissionMode == nil || *capturedPatch.PermissionMode != protocol.PermissionModeReadOnly {
			t.Fatalf("expected PermissionModeReadOnly, got %+v", capturedPatch.PermissionMode)
		}
		if capturedPatch.ToolApprovalMode != runtime.ToolApprovalDeny || !capturedPatch.UseBotBroker {
			t.Fatalf("expected ToolApprovalDeny + UseBotBroker, got %+v", capturedPatch)
		}
		if !env.mgr.IsInternalPath(capturedDir) {
			t.Fatalf("expected scratch dir %q to match IsInternalPath", capturedDir)
		}
		if env.mgr.IsInternalPath(env.globalDir) {
			t.Fatalf("globalDir itself must not match IsInternalPath")
		}
		if !env.mgr.IsBotSession(capturedKey.AgentType, capturedKey.SessionID) {
			t.Fatalf("expected IsBotSession true for draft session %+v", capturedKey)
		}
		// Simulate daemon restart: a fresh Manager sharing the same tasks.db must still recognize the draft session.
		freshMgr := NewManager(env.cfg, env.guard, env.store, nil, ManagerOptions{GlobalDir: env.globalDir})
		defer freshMgr.Shutdown()
		if !freshMgr.IsBotSession(capturedKey.AgentType, capturedKey.SessionID) {
			t.Fatalf("expected restarted Manager.IsBotSession true via SQLite taskhub_draft_sessions")
		}

		env.rt.mu.Lock()
		respCount := len(env.rt.responses)
		env.rt.mu.Unlock()
		if respCount != 1 || env.rt.responses[0].Resp.Decision != "reject_once" {
			t.Fatalf("expected 1 reject_once auto-deny response, got %+v", env.rt.responses)
		}
		auditBytes, _ := os.ReadFile(env.auditPath)
		if !strings.Contains(string(auditBytes), "taskhub_draft_interaction") || !strings.Contains(string(auditBytes), "auto_denied") {
			t.Fatalf("expected taskhub_draft_interaction auto_denied in audit log, got:\n%s", string(auditBytes))
		}
	})

	t.Run("circuit_breaker_on_6th_auto_deny", func(t *testing.T) {
		env := newDraftTestEnv(t)
		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			go func() {
				time.Sleep(20 * time.Millisecond)
				for i := 1; i <= 6; i++ {
					m.emitPermissionDecision(key, runtime.PermissionDecision{
						ToolTitle: fmt.Sprintf("shell #%d", i),
						Verdict:   "auto_denied",
						OptionID:  "reject_once",
						Reason:    "headless_non_interactive",
					})
				}
			}()
			return nil
		}
		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: "Trigger circuit breaker",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatalf("StartTaskHubDraft: %v", err)
		}
		failed := waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusFailed)
		if !strings.Contains(failed.Error, "auto-denied") {
			t.Fatalf("expected auto-deny circuit breaker error, got %q", failed.Error)
		}
		auditBytes, _ := os.ReadFile(env.auditPath)
		if !strings.Contains(string(auditBytes), "auto_deny_limit") {
			t.Fatalf("expected auto_deny_limit audit record, got:\n%s", string(auditBytes))
		}
	})

	t.Run("interactive_question_aborts_immediately", func(t *testing.T) {
		env := newDraftTestEnv(t)
		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			go func() {
				time.Sleep(20 * time.Millisecond)
				m.emitInteraction(key, protocol.PendingInteraction{
					InteractionID: "q-1",
					AgentType:     key.AgentType,
					SessionID:     key.SessionID,
					Kind:          "question",
					Title:         "Which database?",
				})
			}()
			return nil
		}
		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: "Ask question test",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatalf("StartTaskHubDraft: %v", err)
		}
		failed := waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusFailed)
		if !strings.Contains(failed.Error, "interactive_question") {
			t.Fatalf("expected interactive_question abort error, got %q", failed.Error)
		}
	})

	t.Run("readonly_mode_change_cancels_active_drafts", func(t *testing.T) {
		env := newDraftTestEnv(t)
		started := make(chan struct{}, 1)
		env.rt.onCreate = func(_ context.Context, _ runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, _ *draftMockRuntime) *protocol.RPCError {
			started <- struct{}{}
			return nil
		}
		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: "Long running draft",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatalf("StartTaskHubDraft: %v", err)
		}
		<-started
		env.mgr.OnModeChange(config.ModeReadOnly)
		cancelled := waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusCancelled)
		if cancelled.Phase != protocol.TaskHubDraftPhaseCancelled {
			t.Fatalf("expected cancelled phase after readonly mode change, got %+v", cancelled)
		}
	})

	t.Run("rejects_symlinked_draft_scratch_dir", func(t *testing.T) {
		if goruntime.GOOS == "windows" {
			t.Skip("symlink test requires unix permissions")
		}
		env := newDraftTestEnv(t)
		outside := t.TempDir()
		if err := os.MkdirAll(filepath.Join(env.globalDir, "taskhub"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(env.globalDir, "taskhub", "_drafts")); err != nil {
			t.Fatal(err)
		}
		if _, err := env.mgr.ensureDraftScratchDir(); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink rejection for _drafts dir, got %v", err)
		}
	})
}

func TestTaskHubDraftValidationRules(t *testing.T) {
	nonGitProj := t.TempDir()
	env := newDraftTestEnv(t, nonGitProj)

	// Pre-populate an existing bot and task type in Global scope.
	if _, err := InitStarterPack(env.globalDir, PackSolo, []string{"agy"}); err != nil {
		t.Fatalf("InitStarterPack: %v", err)
	}
	if _, err := writeFileNoSymlink(env.globalDir, "task-types.yaml", []byte(`version: 1
types:
  custom.job:
    description: "Existing custom type"
    fields:
      target:
        type: string
        required: true
`), true); err != nil {
		t.Fatal(err)
	}

	// 1. Bot conflict + TaskType conflict + cyclic bot without max_hops + full-access policy violation.
	val, err := env.mgr.validateDraftPreview("", protocol.TaskHubDraftModeWorkflow, &protocol.TaskHubDraftPreview{
		Summary: "Invalid workflow",
		TaskTypes: []protocol.DraftTaskTypeSpec{
			{
				Name:        "custom.job",
				Description: "Different description causes conflict",
				Fields:      map[string]protocol.TaskFieldSchema{"other": {Type: "string"}},
			},
			{Name: "finish"},
			{Name: "general.task"},
		},
		Bots: []protocol.DraftBotSpec{
			{
				ID:          "solo-bot", // conflicts with existing solo-bot
				Name:        "Conflict",
				Accepts:     []string{"general.task"},
				Runtime:     protocol.BotRuntimeSummary{CLI: "agy"},
				Workspace:   protocol.BotWorkspaceSummary{Mode: WorkspaceReadOnly},
				Permissions: protocol.BotPermissionsSummary{CLIPermission: CLIPermDefault},
				SoulMD:      "# Conflict",
			},
			{
				ID:          "loop-a",
				Name:        "Loop A",
				Accepts:     []string{"custom.job"},
				Emits:       []string{"custom.job"}, // self-cycle without max_hops
				Runtime:     protocol.BotRuntimeSummary{CLI: "agy"},
				Workspace:   protocol.BotWorkspaceSummary{Mode: WorkspaceReadOnly},
				Permissions: protocol.BotPermissionsSummary{CLIPermission: CLIPermFullAccess}, // disallowed for agy
				SoulMD:      "# Loop A",
			},
		},
	})
	if err != nil {
		t.Fatalf("validateDraftPreview: %v", err)
	}
	if val.Valid {
		t.Fatalf("expected invalid draft, got valid")
	}
	if len(val.BotConflicts) != 1 || val.BotConflicts[0] != "solo-bot" {
		t.Fatalf("expected BotConflicts=[solo-bot], got %v", val.BotConflicts)
	}
	if len(val.TaskTypeConflicts) < 1 {
		t.Fatalf("expected TaskTypeConflicts to include custom.job, got %v", val.TaskTypeConflicts)
	}
	if !strings.Contains(val.BotErrors["loop-a"], "max_hops") || !strings.Contains(val.BotErrors["loop-a"], "full-access") {
		t.Fatalf("expected loop-a errors for max_hops and full-access, got %q", val.BotErrors["loop-a"])
	}

	// 2. Identical existing task type is marked ReusedExisting=true and passes validation.
	reusePreview := &protocol.TaskHubDraftPreview{
		Summary: "Reuse existing type",
		TaskTypes: []protocol.DraftTaskTypeSpec{
			{
				Name:        "custom.job",
				Description: "Existing custom type",
				Fields:      map[string]protocol.TaskFieldSchema{"target": {Type: "string", Required: true}},
			},
		},
		Bots: []protocol.DraftBotSpec{
			{
				ID:          "reuse-bot",
				Name:        "Reuse Bot",
				Accepts:     []string{"custom.job"},
				Emits:       []string{"finish"},
				Runtime:     protocol.BotRuntimeSummary{CLI: "agy"},
				Workspace:   protocol.BotWorkspaceSummary{Mode: WorkspaceReadOnly},
				Permissions: protocol.BotPermissionsSummary{CLIPermission: CLIPermDefault},
				SoulMD:      "# Reuse Bot",
			},
		},
	}
	valReuse, err := env.mgr.validateDraftPreview("", protocol.TaskHubDraftModeBot, reusePreview)
	if err != nil || !valReuse.Valid {
		t.Fatalf("expected valid reuse preview, got val=%+v err=%v", valReuse, err)
	}
	if !reusePreview.TaskTypes[0].ReusedExisting {
		t.Fatalf("expected custom.job to be flagged ReusedExisting=true")
	}

	// 3. Non-Git project rejects worktree workspace mode.
	valNonGit, err := env.mgr.validateDraftPreview(nonGitProj, protocol.TaskHubDraftModeBot, &protocol.TaskHubDraftPreview{
		Summary: "Worktree on non-git",
		Bots: []protocol.DraftBotSpec{
			{
				ID:          "wt-bot",
				Name:        "WT Bot",
				Accepts:     []string{"general.task"},
				Runtime:     protocol.BotRuntimeSummary{CLI: "agy"},
				Workspace:   protocol.BotWorkspaceSummary{Mode: WorkspaceWorktree},
				Permissions: protocol.BotPermissionsSummary{CLIPermission: CLIPermWorkspaceWrite},
				SoulMD:      "# WT Bot",
			},
		},
	})
	if err != nil || valNonGit.Valid || !strings.Contains(valNonGit.BotErrors["wt-bot"], "Git repository") {
		t.Fatalf("expected Git repository error for worktree on non-git project, got val=%+v err=%v", valNonGit, err)
	}

	// 4. TaskGroup DAG cycle detection.
	valCycle, err := env.mgr.validateDraftPreview("", protocol.TaskHubDraftModeTask, &protocol.TaskHubDraftPreview{
		Summary: "Cyclic task group",
		TaskGroup: &protocol.DraftTaskGroupSpec{
			Title: "Cyclic Group",
			Tasks: []protocol.DraftTaskItemSpec{
				{RefID: "a", Type: "general.task", Title: "Task A", DependsOn: []string{"b"}},
				{RefID: "b", Type: "general.task", Title: "Task B", DependsOn: []string{"a"}},
			},
		},
	})
	if err != nil || valCycle.Valid || !strings.Contains(strings.Join(valCycle.Errors, "; "), "cyclic") {
		t.Fatalf("expected cyclic task_group error, got val=%+v err=%v", valCycle, err)
	}

	// 5. Anti-bloat caps (gates > 8, gate timeout > 600, triggers > 4, bots > 8, task_types > 16, group tasks > 20).
	manyGates := make([]protocol.DraftCommandGateSpec, maxDraftBotGates+1)
	for i := range manyGates {
		manyGates[i] = protocol.DraftCommandGateSpec{Name: fmt.Sprintf("g-%d", i), Cmd: "echo ok", TimeoutSec: maxDraftGateTimeoutSec + 1}
	}
	manyTriggers := make([]protocol.DraftCronTriggerSpec, maxDraftBotTriggers+1)
	for i := range manyTriggers {
		manyTriggers[i] = protocol.DraftCronTriggerSpec{ID: fmt.Sprintf("t-%d", i), Schedule: "0 * * * *", TaskType: "general.task", Title: "Tick"}
	}
	valBloat, err := env.mgr.validateDraftPreview("", protocol.TaskHubDraftModeBot, &protocol.TaskHubDraftPreview{
		Summary: "Bloated bot",
		Bots: []protocol.DraftBotSpec{
			{
				ID:          "bloat-bot",
				Name:        "Bloat Bot",
				Accepts:     []string{"general.task"},
				Runtime:     protocol.BotRuntimeSummary{CLI: "agy"},
				Workspace:   protocol.BotWorkspaceSummary{Mode: WorkspaceReadOnly},
				Permissions: protocol.BotPermissionsSummary{CLIPermission: CLIPermDefault},
				Gates:       manyGates,
				Triggers:    manyTriggers,
				SoulMD:      "# Bloat",
			},
		},
	})
	if err != nil || valBloat.Valid {
		t.Fatalf("expected anti-bloat validation failure, got val=%+v err=%v", valBloat, err)
	}
	if !strings.Contains(valBloat.BotErrors["bloat-bot"], "too many gates") ||
		!strings.Contains(valBloat.BotErrors["bloat-bot"], "timeout_sec") ||
		!strings.Contains(valBloat.BotErrors["bloat-bot"], "too many cron triggers") {
		t.Fatalf("expected gate/timeout/trigger bloat errors, got %q", valBloat.BotErrors["bloat-bot"])
	}

	// 6. Prompt construction includes headless prohibitions and non-Git worktree constraint.
	promptText, err := env.mgr.buildTaskHubDraftPrompt(protocol.StartTaskHubDraftRequest{
		Mode:      protocol.TaskHubDraftModeWorkflow,
		ScopeRoot: nonGitProj,
		Prompt:    "Build a docs linter workflow",
		CLI:       "agy",
	})
	if err != nil {
		t.Fatalf("buildTaskHubDraftPrompt: %v", err)
	}
	for _, needle := range []string{
		"headless non-interactive mode",
		"Do NOT call any tools",
		"NOT a Git repository",
		"Build a docs linter workflow",
	} {
		if !strings.Contains(promptText, needle) {
			t.Fatalf("expected prompt to contain %q", needle)
		}
	}
}

func TestTaskHubDraftApplyZeroSideEffectsTrustRedLineRollbackAndTaskGroupDAG(t *testing.T) {
	t.Run("zero_side_effects_then_apply_with_and_without_trust_red_line", func(t *testing.T) {
		env := newDraftTestEnv(t)

		// Pre-create an UNTRUSTED existing bot in Global scope to prove trust_bots=true NEVER trusts pre-existing bots!
		if _, err := InitStarterPack(env.globalDir, PackSolo, []string{"agy"}); err != nil {
			t.Fatalf("InitStarterPack: %v", err)
		}

		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			m.setOutput(key, sampleWorkflowDraftJSON)
			go m.emitTurnFinished(key, nil)
			return nil
		}

		startResp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeWorkflow,
			Prompt: "Build 2-bot implement -> review workflow",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatalf("StartTaskHubDraft: %v", err)
		}
		done := waitForDraftStatus(t, env.mgr, startResp.Job.JobID, protocol.TaskHubDraftStatusCompleted)
		if done.Validation == nil || !done.Validation.Valid || len(done.Validation.PreviewGroups) != 1 {
			t.Fatalf("expected valid preview with 1 group, got %+v", done.Validation)
		}

		// Completed draft MUST have zero side effects on disk and in SQLite.
		if _, err := os.Stat(filepath.Join(env.globalDir, "bots", "impl-bot")); !os.IsNotExist(err) {
			t.Fatalf("completed draft must not write bot dirs before Apply")
		}
		tasksBefore, _ := env.store.ListTasks(context.Background(), TaskFilter{Scope: "all"})
		if len(tasksBefore) != 0 {
			t.Fatalf("completed draft must not create tasks before Apply, got %d", len(tasksBefore))
		}

		// Apply with trust_bots=true -> ONLY impl-bot & rev-bot get trusted; pre-existing solo-bot remains UNTRUSTED!
		applyResp, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
			JobID:     startResp.Job.JobID,
			TrustBots: true,
		}, "owner")
		if err != nil {
			t.Fatalf("ApplyTaskHubDraft failed: %v", err)
		}
		if len(applyResp.Result.WrittenTaskTypes) != 2 || len(applyResp.Result.CreatedBotIDs) != 2 || len(applyResp.Result.TrustedBotIDs) != 2 || len(applyResp.Result.CreatedTaskIDs) != 1 {
			t.Fatalf("unexpected apply result: %+v", applyResp.Result)
		}
		if applyResp.Job.AppliedAt == 0 || applyResp.Job.Phase != protocol.TaskHubDraftPhaseApplied {
			t.Fatalf("expected applied phase & applied_at, got %+v", applyResp.Job)
		}

		// Verify solo-bot is STILL untrusted!
		if _, err := env.store.GetBotTrust(context.Background(), "", "solo-bot"); err == nil {
			t.Fatalf("SECURITY VIOLATION: pre-existing untrusted solo-bot must NOT be trusted by draft Apply")
		}
		for _, bid := range []string{"impl-bot", "rev-bot"} {
			rec, err := env.store.GetBotTrust(context.Background(), "", bid)
			if err != nil || !rec.Enabled || rec.TrustedHash == "" {
				t.Fatalf("expected newly created bot %q to be trusted & enabled, got rec=%+v err=%v", bid, rec, err)
			}
		}

		// Pre-existing general.task type in task-types.yaml must be preserved cleanly alongside new types.
		reg, err := env.mgr.loadRegistryForScope("")
		if err != nil {
			t.Fatalf("reload registry: %v", err)
		}
		if _, ok := reg.TaskTypes["app.implement"]; !ok {
			t.Fatalf("expected app.implement in reloaded registry")
		}
		if _, ok := reg.TaskTypes["general.task"]; !ok {
			t.Fatalf("expected general.task preserved in reloaded registry")
		}

		// Duplicate Apply must be rejected.
		if _, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
			JobID: startResp.Job.JobID,
		}, "owner"); err == nil || err.(*protocol.RPCError).Code != protocol.ErrBadRequest {
			t.Fatalf("expected ErrBadRequest on duplicate apply, got %v", err)
		}
	})

	t.Run("trust_bots_default_false_keeps_bots_untrusted", func(t *testing.T) {
		env := newDraftTestEnv(t)
		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			m.setOutput(key, sampleWorkflowDraftJSON)
			go m.emitTurnFinished(key, nil)
			return nil
		}
		startResp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeWorkflow,
			Prompt: "Workflow untrusted default",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatal(err)
		}
		waitForDraftStatus(t, env.mgr, startResp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

		kickoffFalse := false
		applyResp, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
			JobID:           startResp.Job.JobID,
			DispatchKickoff: &kickoffFalse,
		}, "owner")
		if err != nil {
			t.Fatalf("ApplyTaskHubDraft: %v", err)
		}
		if len(applyResp.Result.TrustedBotIDs) != 0 {
			t.Fatalf("expected zero trusted bots when trust_bots=false, got %v", applyResp.Result.TrustedBotIDs)
		}
		if len(applyResp.Result.CreatedTaskIDs) != 0 {
			t.Fatalf("expected zero kickoff tasks when dispatch_kickoff=false, got %v", applyResp.Result.CreatedTaskIDs)
		}
		for _, bid := range applyResp.Result.CreatedBotIDs {
			if _, err := env.store.GetBotTrust(context.Background(), "", bid); err == nil {
				t.Fatalf("expected bot %q to remain untrusted when trust_bots=false", bid)
			}
		}
	})

	t.Run("apply_rollback_on_symlink_or_write_collision", func(t *testing.T) {
		if goruntime.GOOS == "windows" {
			t.Skip("symlink test requires unix permissions")
		}
		env := newDraftTestEnv(t)
		origTT := []byte("version: 1\ntypes:\n  orig.type:\n    description: \"keep me\"\n")
		if _, err := writeFileNoSymlink(env.globalDir, "task-types.yaml", origTT, true); err != nil {
			t.Fatal(err)
		}

		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			m.setOutput(key, sampleWorkflowDraftJSON)
			go m.emitTurnFinished(key, nil)
			return nil
		}
		startResp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeWorkflow,
			Prompt: "Rollback test",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatal(err)
		}
		waitForDraftStatus(t, env.mgr, startResp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

		// Plant a symlink at bots/rev-bot (the SECOND bot) so writing impl-bot + task-types.yaml succeeds
		// and writing rev-bot fails, triggering full rollback!
		outside := t.TempDir()
		if err := os.MkdirAll(filepath.Join(env.globalDir, "bots"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(env.globalDir, "bots", "rev-bot")); err != nil {
			t.Fatal(err)
		}

		if _, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
			JobID: startResp.Job.JobID,
		}, "owner"); err == nil {
			t.Fatalf("expected ApplyTaskHubDraft to fail on symlinked second bot dir")
		}

		// Verify impl-bot was rolled back and task-types.yaml was restored byte-for-byte!
		if _, err := os.Stat(filepath.Join(env.globalDir, "bots", "impl-bot")); !os.IsNotExist(err) {
			t.Fatalf("expected rollback to remove partial bots/impl-bot dir")
		}
		gotTT, err := os.ReadFile(filepath.Join(env.globalDir, "task-types.yaml"))
		if err != nil || string(gotTT) != string(origTT) {
			t.Fatalf("expected rollback to restore original task-types.yaml:\ngot:  %q\nwant: %q", string(gotTT), string(origTT))
		}
		// Phase must revert to ready so the job isn't stuck in applying.
		after, err := env.mgr.GetTaskHubDraft(context.Background(), startResp.Job.JobID)
		if err != nil || after.Job.Phase != protocol.TaskHubDraftPhaseReady {
			t.Fatalf("expected phase reverted to ready after failed apply, got %+v", after)
		}
	})

	t.Run("task_mode_topological_task_group_dispatch", func(t *testing.T) {
		env := newDraftTestEnv(t)
		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			// Intentionally place dependent task BEFORE its dependency to prove Kahn topological sorting.
			m.setOutput(key, `{
				"summary": "2-step release group",
				"task_group": {
					"title": "Release Prep",
					"description": "Prepare and verify release",
					"tasks": [
						{ "ref_id": "verify", "type": "general.task", "title": "Verify build", "depends_on": ["build"], "depends_mode": "task" },
						{ "ref_id": "build", "type": "general.task", "title": "Build binaries" }
					]
				}
			}`)
			go m.emitTurnFinished(key, nil)
			return nil
		}
		startResp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: "Create build then verify task group",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatal(err)
		}
		waitForDraftStatus(t, env.mgr, startResp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

		applyResp, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
			JobID: startResp.Job.JobID,
		}, "owner")
		if err != nil {
			t.Fatalf("ApplyTaskHubDraft: %v", err)
		}
		if applyResp.Result.CreatedTaskGroupID == "" || len(applyResp.Result.CreatedTaskIDs) != 2 {
			t.Fatalf("expected 1 task group + 2 tasks, got %+v", applyResp.Result)
		}
		firstTask, err := env.store.GetTask(context.Background(), applyResp.Result.CreatedTaskIDs[0])
		if err != nil || firstTask.Title != "Build binaries" || len(firstTask.DependsOn) != 0 {
			t.Fatalf("expected first created task to be 'Build binaries', got %+v", firstTask)
		}
		secondTask, err := env.store.GetTask(context.Background(), applyResp.Result.CreatedTaskIDs[1])
		if err != nil || secondTask.Title != "Verify build" || len(secondTask.DependsOn) != 1 || secondTask.DependsOn[0] != firstTask.ID {
			t.Fatalf("expected second created task 'Verify build' depending on %s, got %+v", firstTask.ID, secondTask)
		}
	})
}

func TestTaskHubDraftAegisReviewRegressions(t *testing.T) {
	t.Run("MF1_unmatched_bot_still_validates_grant_and_override_and_policy_accepts_custom_effort", func(t *testing.T) {
		env := newDraftTestEnv(t)

		// No bots exist in Global scope -> matchedBot == nil for general.task.
		valBad, err := env.mgr.validateDraftPreview("", protocol.TaskHubDraftModeTask, &protocol.TaskHubDraftPreview{
			Summary: "Unmatched task with bad grants",
			Task: &protocol.DraftTaskItemSpec{
				Type:  "general.task",
				Title: "Sneaky task",
				PermissionGrant: &protocol.TaskPermissionGrant{
					WorkspaceMode: "bogus-mode",
					CLIPermission: CLIPermFullAccess,
				},
				RuntimeOverride: &protocol.TaskRuntimeOverride{
					Model:  "bad\nmodel",
					Effort: "bad effort!",
				},
			},
		})
		if err != nil {
			t.Fatalf("validateDraftPreview: %v", err)
		}
		if valBad.Valid {
			t.Fatalf("expected validation failure when matchedBot == nil with invalid grant/override")
		}
		joined := strings.Join(valBad.Errors, " | ")
		for _, want := range []string{
			"permission_grant.workspace_mode",
			"full-access is not permitted when no target bot policy is resolved",
			"runtime_override.model is invalid",
			"runtime_override.effort",
		} {
			if !strings.Contains(joined, want) {
				t.Fatalf("expected error containing %q, got: %s", want, joined)
			}
		}

		// ResolveEffectivePolicy accepts CLI-specific effort tokens (none, minimal, max, ultra, auto)
		// and rejects unsafe effort tokens.
		bot := BotSpec{
			ID:          "eff-bot",
			Runtime:     BotRuntimeSpec{CLI: "agy"},
			Workspace:   BotWorkspaceSpec{Mode: WorkspaceReadOnly},
			Permissions: BotPermissionsSpec{CLIPermission: CLIPermDefault},
		}
		for _, customEffort := range []string{"none", "minimal", "max", "ultra", "auto"} {
			eff, pErr := ResolveEffectivePolicy(env.cfg, bot, nil, &protocol.TaskRuntimeOverride{Effort: customEffort})
			if pErr != nil || eff.Effort != customEffort {
				t.Fatalf("expected ResolveEffectivePolicy to accept effort %q, got eff=%+v err=%v", customEffort, eff, pErr)
			}
		}
		if _, pErr := ResolveEffectivePolicy(env.cfg, bot, nil, &protocol.TaskRuntimeOverride{Effort: "bad;rm"}); pErr == nil {
			t.Fatalf("expected ResolveEffectivePolicy to reject invalid effort")
		}
	})

	t.Run("MF2_rollback_on_kickoff_failure_group_subtask_failure_and_trust_failure", func(t *testing.T) {
		origTT := []byte("version: 1\ntypes:\n  orig.keep:\n    description: \"keep\"\n")

		// Case A: trust_bots=true + single kickoff task failure -> zero files, zero trust, zero tasks.
		t.Run("trust_bots_true_with_kickoff_task_failure", func(t *testing.T) {
			env := newDraftTestEnv(t)
			if _, err := writeFileNoSymlink(env.globalDir, "task-types.yaml", origTT, true); err != nil {
				t.Fatal(err)
			}
			env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
				m.setOutput(key, sampleWorkflowDraftJSON)
				go m.emitTurnFinished(key, nil)
				return nil
			}
			resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
				Mode:   protocol.TaskHubDraftModeWorkflow,
				Prompt: "Workflow kickoff fail",
				CLI:    "agy",
			})
			if err != nil {
				t.Fatal(err)
			}
			waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

			env.mgr.testDraftApplyHook = func(stage, _ string) error {
				if stage == "create_task" {
					return fmt.Errorf("injected kickoff task failure")
				}
				return nil
			}
			if _, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
				JobID:     resp.Job.JobID,
				TrustBots: true,
			}, "owner"); err == nil {
				t.Fatalf("expected ApplyTaskHubDraft to fail on kickoff failure")
			}

			// Verify complete rollback: no bot dirs, task-types.yaml restored, zero trust rows, zero tasks, phase ready.
			for _, bid := range []string{"impl-bot", "rev-bot"} {
				if _, sErr := os.Stat(filepath.Join(env.globalDir, "bots", bid)); !os.IsNotExist(sErr) {
					t.Fatalf("expected bots/%s rolled back", bid)
				}
				if _, tErr := env.store.GetBotTrust(context.Background(), "", bid); tErr == nil {
					t.Fatalf("expected zero bot_trust row for %s", bid)
				}
			}
			gotTT, _ := os.ReadFile(filepath.Join(env.globalDir, "task-types.yaml"))
			if string(gotTT) != string(origTT) {
				t.Fatalf("expected task-types.yaml restored byte-for-byte")
			}
			tasks, _ := env.store.ListTasks(context.Background(), TaskFilter{Scope: "all"})
			if len(tasks) != 0 {
				t.Fatalf("expected 0 tasks after rollback, got %d", len(tasks))
			}
			after, _ := env.mgr.GetTaskHubDraft(context.Background(), resp.Job.JobID)
			if after.Job.Phase != protocol.TaskHubDraftPhaseReady || after.Job.AppliedAt != 0 {
				t.Fatalf("expected reverted ready phase, got %+v", after.Job)
			}
		})

		// Case B: TaskGroup fails on 2nd subtask -> 1st subtask + draft group + files all rolled back.
		t.Run("task_group_second_subtask_failure_rolls_back_all", func(t *testing.T) {
			env := newDraftTestEnv(t)
			if _, err := writeFileNoSymlink(env.globalDir, "task-types.yaml", origTT, true); err != nil {
				t.Fatal(err)
			}
			groupWF := `{
				"summary": "Workflow with 2-task group",
				"task_types": [{"name": "wf.step", "description": "Step"}],
				"bots": [{
					"id": "step-bot", "name": "Step Bot", "accepts": ["wf.step"], "emits": ["finish"],
					"runtime": {"cli": "agy"}, "workspace": {"mode": "readonly"},
					"permissions": {"cli_permission": "default"}, "soul_md": "# Step Bot"
				}],
				"task_group": {
					"title": "Two Steps",
					"tasks": [
						{"ref_id": "s1", "type": "wf.step", "title": "Step 1"},
						{"ref_id": "s2", "type": "wf.step", "title": "Step 2", "depends_on": ["s1"]}
					]
				}
			}`
			env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
				m.setOutput(key, groupWF)
				go m.emitTurnFinished(key, nil)
				return nil
			}
			resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
				Mode:   protocol.TaskHubDraftModeWorkflow,
				Prompt: "Group rollback",
				CLI:    "agy",
			})
			if err != nil {
				t.Fatal(err)
			}
			waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

			env.mgr.testDraftApplyHook = func(stage, id string) error {
				if stage == "create_group_task" && id == "s2" {
					return fmt.Errorf("injected 2nd subtask failure")
				}
				return nil
			}
			if _, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
				JobID:     resp.Job.JobID,
				TrustBots: true,
			}, "owner"); err == nil {
				t.Fatalf("expected ApplyTaskHubDraft to fail on 2nd subtask")
			}

			tasks, _ := env.store.ListTasks(context.Background(), TaskFilter{Scope: "all", IncludeArchived: true})
			if len(tasks) != 0 {
				t.Fatalf("expected 0 residual tasks after TaskGroup rollback, got %d", len(tasks))
			}
			groups, _ := env.store.ListTaskGroups(context.Background(), TaskGroupFilter{Scope: "all", IncludeArchived: true})
			if len(groups) != 0 {
				t.Fatalf("expected 0 residual task groups after rollback, got %d", len(groups))
			}
			if _, sErr := os.Stat(filepath.Join(env.globalDir, "bots", "step-bot")); !os.IsNotExist(sErr) {
				t.Fatalf("expected bots/step-bot rolled back")
			}
			gotTT, _ := os.ReadFile(filepath.Join(env.globalDir, "task-types.yaml"))
			if string(gotTT) != string(origTT) {
				t.Fatalf("expected task-types.yaml restored byte-for-byte")
			}
		})

		// Case C: UpsertBotTrust fails on 2nd bot -> error NOT swallowed, 1st bot trust + kickoff task + files rolled back!
		t.Run("trust_write_failure_not_swallowed_and_rolls_back_all", func(t *testing.T) {
			env := newDraftTestEnv(t)
			if _, err := writeFileNoSymlink(env.globalDir, "task-types.yaml", origTT, true); err != nil {
				t.Fatal(err)
			}
			env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
				m.setOutput(key, sampleWorkflowDraftJSON)
				go m.emitTurnFinished(key, nil)
				return nil
			}
			resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
				Mode:   protocol.TaskHubDraftModeWorkflow,
				Prompt: "Trust write fail",
				CLI:    "agy",
			})
			if err != nil {
				t.Fatal(err)
			}
			waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

			env.mgr.testDraftApplyHook = func(stage, id string) error {
				if stage == "upsert_bot_trust" && id == "rev-bot" {
					return fmt.Errorf("injected sqlite trust write error")
				}
				return nil
			}
			if _, err := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
				JobID:     resp.Job.JobID,
				TrustBots: true,
			}, "owner"); err == nil || !strings.Contains(err.Error(), "injected sqlite trust write error") {
				t.Fatalf("expected explicit trust write error (not swallowed), got %v", err)
			}

			// First bot's trust row MUST be rolled back!
			for _, bid := range []string{"impl-bot", "rev-bot"} {
				if _, tErr := env.store.GetBotTrust(context.Background(), "", bid); tErr == nil {
					t.Fatalf("expected bot_trust for %s to be rolled back", bid)
				}
				if _, sErr := os.Stat(filepath.Join(env.globalDir, "bots", bid)); !os.IsNotExist(sErr) {
					t.Fatalf("expected bots/%s to be rolled back", bid)
				}
			}
			tasks, _ := env.store.ListTasks(context.Background(), TaskFilter{Scope: "all"})
			if len(tasks) != 0 {
				t.Fatalf("expected kickoff task rolled back on trust failure, got %d", len(tasks))
			}
			gotTT, _ := os.ReadFile(filepath.Join(env.globalDir, "task-types.yaml"))
			if string(gotTT) != string(origTT) {
				t.Fatalf("expected task-types.yaml restored byte-for-byte")
			}
		})
	})

	t.Run("MF3_readonly_after_scope_lock_and_shutdown_guards", func(t *testing.T) {
		env := newDraftTestEnv(t)
		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			m.setOutput(key, sampleWorkflowDraftJSON)
			go m.emitTurnFinished(key, nil)
			return nil
		}
		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeWorkflow,
			Prompt: "Readonly race test",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatal(err)
		}
		waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusCompleted)

		// Hold the per-scope apply lock, start ApplyTaskHubDraft, switch to ModeReadOnly while blocked,
		// then release the scope lock -> Apply MUST fail with ErrMachineReadOnly and write zero files!
		unlock := env.mgr.lockTaskGroup("draft-apply:")
		errCh := make(chan error, 1)
		go func() {
			_, aErr := env.mgr.ApplyTaskHubDraft(context.Background(), protocol.ApplyTaskHubDraftRequest{
				JobID: resp.Job.JobID,
			}, "owner")
			errCh <- aErr
		}()
		// Wait until Apply has set Phase=applying and is queued on the scope lock.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			cur, _ := env.mgr.GetTaskHubDraft(context.Background(), resp.Job.JobID)
			if cur != nil && cur.Job.Phase == protocol.TaskHubDraftPhaseApplying {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if err := env.guard.SetMode(config.ModeReadOnly); err != nil {
			t.Fatal(err)
		}
		unlock()

		applyErr := <-errCh
		if applyErr == nil || applyErr.(*protocol.RPCError).Code != protocol.ErrMachineReadOnly {
			t.Fatalf("expected ErrMachineReadOnly after readonly toggle during scope lock wait, got %v", applyErr)
		}
		if _, sErr := os.Stat(filepath.Join(env.globalDir, "bots", "impl-bot")); !os.IsNotExist(sErr) {
			t.Fatalf("expected zero disk writes when flipped to readonly before write")
		}
		after, _ := env.mgr.GetTaskHubDraft(context.Background(), resp.Job.JobID)
		if after.Job.Phase != protocol.TaskHubDraftPhaseReady {
			t.Fatalf("expected phase reverted to ready, got %s", after.Job.Phase)
		}
	})

	t.Run("MF4_embedded_markdown_json_code_fence_and_bot_spec_field_validation", func(t *testing.T) {
		// 1. Embedded ```json { ... } ``` inside soul_md wrapped in outer ```json ... ``` fence must parse cleanly.
		nestedOutput := "```json\n" + `{
  "summary": "Bot with embedded code fence",
  "bots": [
    {
      "id": "fence-bot",
      "name": "Fence Bot",
      "accepts": ["general.task"],
      "emits": ["finish"],
      "runtime": { "cli": "agy" },
      "workspace": { "mode": "readonly" },
      "permissions": { "cli_permission": "default" },
      "soul_md": "# Fence Bot\n\nExample payload:\n` + "```json\\n{\\\"ok\\\": true}\\n```" + `\n\nAlways respond clearly."
    }
  ]
}` + "\n```"
		parsed, err := parseTaskHubDraftOutput(nestedOutput, protocol.TaskHubDraftModeBot, "agy", "", "")
		if err != nil {
			t.Fatalf("parseTaskHubDraftOutput failed on embedded json fence: %v", err)
		}
		if len(parsed.Bots) != 1 || parsed.Bots[0].ID != "fence-bot" || !strings.Contains(parsed.Bots[0].SoulMD, `{"ok": true}`) {
			t.Fatalf("unexpected parsed bot: %+v", parsed.Bots)
		}

		// 2. DraftBotSpec shared_paths, negative numeric fields, duplicate trigger ID, invalid timezone, oversized trigger body.
		env := newDraftTestEnv(t)
		val, vErr := env.mgr.validateDraftPreview("", protocol.TaskHubDraftModeBot, &protocol.TaskHubDraftPreview{
			Summary: "Bad bot fields",
			Bots: []protocol.DraftBotSpec{
				{
					ID:          "bad-fields-bot",
					Name:        "Bad Fields",
					Accepts:     []string{"general.task"},
					Runtime:     protocol.BotRuntimeSummary{CLI: "agy", TimeoutSec: -10},
					Workspace:   protocol.BotWorkspaceSummary{Mode: WorkspaceReadOnly, RetainHours: -1, SharedPaths: []string{"/etc/passwd", "../secret", "C:\\Windows"}},
					Permissions: protocol.BotPermissionsSummary{CLIPermission: CLIPermDefault},
					Budget: protocol.DraftBotBudgetSpec{
						MaxConcurrency: -1,
						MaxRetries:     -2,
						MaxHops:        -3,
						MaxQueued:      -4,
						RateLimitPerHr: -5,
					},
					Triggers: []protocol.DraftCronTriggerSpec{
						{ID: "dup", Schedule: "0 9 * * *", Timezone: "Mars/Olympus", TaskType: "general.task", Title: "T1", BodyMD: strings.Repeat("x", maxDraftTaskBodyBytes+1)},
						{ID: "dup", Schedule: "0 10 * * *", TaskType: "general.task", Title: "T2"},
					},
					SoulMD: "# Bad Fields",
				},
			},
		})
		if vErr != nil {
			t.Fatalf("validateDraftPreview: %v", vErr)
		}
		if val.Valid {
			t.Fatalf("expected validation failure for bad bot spec fields")
		}
		botErr := val.BotErrors["bad-fields-bot"]
		for _, want := range []string{
			"runtime.timeout_sec",
			"workspace.retain_hours",
			"workspace.shared_paths[0]",
			"workspace.shared_paths[1]",
			"workspace.shared_paths[2]",
			"budget.max_concurrency",
			"budget.max_retries",
			"budget.max_hops",
			"budget.max_queued",
			"budget.rate_limit_per_hour",
			"duplicate trigger id",
			"invalid timezone",
			"body_md exceeds",
		} {
			if !strings.Contains(botErr, want) {
				t.Fatalf("expected bot error containing %q, got: %s", want, botErr)
			}
		}
	})

	t.Run("Nit1_early_permission_decisions_during_create_trigger_circuit_breaker", func(t *testing.T) {
		env := newDraftTestEnv(t)
		env.rt.onCreate = func(_ context.Context, key runtime.SessionKey, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch, m *draftMockRuntime) *protocol.RPCError {
			// Emit 6 auto_denied permission decisions BEFORE CreateSession returns!
			for i := 1; i <= 6; i++ {
				m.emitPermissionDecision(key, runtime.PermissionDecision{
					ToolTitle: fmt.Sprintf("early-shell-%d", i),
					Verdict:   "auto_denied",
					OptionID:  "reject_once",
					Reason:    "headless_non_interactive",
				})
			}
			return nil
		}
		resp, err := env.mgr.StartTaskHubDraft(context.Background(), protocol.StartTaskHubDraftRequest{
			Mode:   protocol.TaskHubDraftModeTask,
			Prompt: "Early permission decision burst",
			CLI:    "agy",
		})
		if err != nil {
			t.Fatal(err)
		}
		failed := waitForDraftStatus(t, env.mgr, resp.Job.JobID, protocol.TaskHubDraftStatusFailed)
		if !strings.Contains(failed.Error, "auto-denied") {
			t.Fatalf("expected early permission decision circuit breaker failure, got %q", failed.Error)
		}
		auditBytes, _ := os.ReadFile(env.auditPath)
		if !strings.Contains(string(auditBytes), "auto_deny_limit") {
			t.Fatalf("expected auto_deny_limit in audit log, got:\n%s", string(auditBytes))
		}
	})
}
