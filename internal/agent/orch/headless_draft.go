package orch

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	MaxDraftAutoDenies   = 5
	MaxRetainedDraftJobs = 20
)

// DraftRuntime is the narrow runtime subset required to execute headless
// single-shot AI draft sessions with tool auto-deny circuit breakers.
type DraftRuntime interface {
	CreateSession(ctx context.Context, agentType, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError)
	CancelTurn(ctx context.Context, agentType, sessionID string) *protocol.RPCError
	CloseSession(ctx context.Context, agentType, sessionID string)
	RespondInteraction(ctx context.Context, agentType, sessionID string, resp runtime.InteractionResponse) *protocol.RPCError
}

// DraftOutputReader is optionally implemented by DraftRuntime to read completed
// draft markdown output (*runtime.Manager implements both).
type DraftOutputReader interface {
	LastCompletedMarkdown(agentType, sessionID string) string
	GetSessionLiveState(ctx context.Context, agentType, sessionID, projectPath string, openIfInactive bool) (*protocol.SessionLiveState, *protocol.RPCError)
}

// DraftInteractionLister is optionally implemented by DraftRuntime to inspect
// already-open interactions immediately after CreateSession returns.
type DraftInteractionLister interface {
	PendingInteractions(agentType, sessionID string) []protocol.PendingInteraction
}

var (
	_ DraftRuntime           = (*runtime.Manager)(nil)
	_ DraftOutputReader      = (*runtime.Manager)(nil)
	_ DraftInteractionLister = (*runtime.Manager)(nil)
)

// EarlyEventBuffer buffers early runtime callbacks that fire while a
// CreateSession RPC is still in flight (before the caller receives sessionID).
type EarlyEventBuffer[K comparable] struct {
	mu           sync.Mutex
	pending      int
	turnFinished map[K]error
	interactions map[K][]protocol.PendingInteraction
	permDecs     map[K][]runtime.PermissionDecision
}

// NewEarlyEventBuffer creates an initialized EarlyEventBuffer.
func NewEarlyEventBuffer[K comparable]() *EarlyEventBuffer[K] {
	return &EarlyEventBuffer[K]{
		turnFinished: make(map[K]error),
		interactions: make(map[K][]protocol.PendingInteraction),
		permDecs:     make(map[K][]runtime.PermissionDecision),
	}
}

func (b *EarlyEventBuffer[K]) BeginCreate() {
	b.mu.Lock()
	b.pending++
	b.mu.Unlock()
}

func (b *EarlyEventBuffer[K]) EndCreate() {
	b.mu.Lock()
	b.endCreateLocked()
	b.mu.Unlock()
}

func (b *EarlyEventBuffer[K]) endCreateLocked() {
	if b.pending > 0 {
		b.pending--
	}
	if b.pending == 0 {
		clear(b.turnFinished)
		clear(b.interactions)
		clear(b.permDecs)
	}
}

func (b *EarlyEventBuffer[K]) RecordTurnFinishedIfPending(key K, err error) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.pending <= 0 {
		return false
	}
	b.turnFinished[key] = err
	return true
}

func (b *EarlyEventBuffer[K]) RecordInteractionIfPending(key K, item protocol.PendingInteraction) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.pending <= 0 {
		return false
	}
	b.interactions[key] = append(b.interactions[key], item)
	return true
}

func (b *EarlyEventBuffer[K]) RecordPermissionDecisionIfPending(key K, dec runtime.PermissionDecision) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.pending <= 0 {
		return false
	}
	b.permDecs[key] = append(b.permDecs[key], dec)
	return true
}

// DraftTurnResult carries the terminal error (or nil) of a headless draft turn.
type DraftTurnResult struct {
	Err error
}

type draftSessionEntry struct {
	doneCh              chan DraftTurnResult
	handledInteractions map[string]struct{}
	autoDenyCount       int
	aborted             bool
}

// HeadlessDraftRunner coordinates headless read-only single-shot AI draft turns
// with early-event buffering, automatic tool-approval rejection, and a PR #185
// PermissionDecision + PendingInteraction circuit breaker (MaxDraftAutoDenies).
type HeadlessDraftRunner struct {
	rt          DraftRuntime
	auditAction string
	auditFn     func(action, status, detail string)
	maxDenies   int

	mu           sync.Mutex
	shuttingDown bool
	sessions     map[runtime.SessionKey]*draftSessionEntry
	known        map[runtime.SessionKey]struct{}
	early        *EarlyEventBuffer[runtime.SessionKey]
	wg           sync.WaitGroup
}

// HeadlessDraftOptions configures a HeadlessDraftRunner.
type HeadlessDraftOptions struct {
	Runtime     DraftRuntime
	AuditAction string
	AuditFn     func(action, status, detail string)
	MaxDenies   int
}

// NewHeadlessDraftRunner constructs a HeadlessDraftRunner.
func NewHeadlessDraftRunner(opts HeadlessDraftOptions) *HeadlessDraftRunner {
	maxDenies := opts.MaxDenies
	if maxDenies <= 0 {
		maxDenies = MaxDraftAutoDenies
	}
	action := strings.TrimSpace(opts.AuditAction)
	if action == "" {
		action = "headless_draft_interaction"
	}
	return &HeadlessDraftRunner{
		rt:          opts.Runtime,
		auditAction: action,
		auditFn:     opts.AuditFn,
		maxDenies:   maxDenies,
		sessions:    make(map[runtime.SessionKey]*draftSessionEntry),
		known:       make(map[runtime.SessionKey]struct{}),
		early:       NewEarlyEventBuffer[runtime.SessionKey](),
	}
}

// SetRuntime updates the DraftRuntime (e.g. in tests).
func (r *HeadlessDraftRunner) SetRuntime(rt DraftRuntime) {
	r.mu.Lock()
	r.rt = rt
	r.mu.Unlock()
}

// Shutdown marks the runner as stopping and waits for in-flight interaction handlers.
func (r *HeadlessDraftRunner) Shutdown() {
	r.mu.Lock()
	r.shuttingDown = true
	for k, ds := range r.sessions {
		if ds != nil && !ds.aborted {
			ds.aborted = true
			select {
			case ds.doneCh <- DraftTurnResult{Err: context.Canceled}:
			default:
			}
		}
		delete(r.sessions, k)
	}
	r.mu.Unlock()
	r.wg.Wait()
}

// IsKnownSession reports whether key was created as a headless draft session by this runner.
func (r *HeadlessDraftRunner) IsKnownSession(key runtime.SessionKey) bool {
	r.mu.Lock()
	_, ok := r.known[key]
	if !ok {
		_, ok = r.sessions[key]
	}
	r.mu.Unlock()
	return ok
}

// MarkKnownSession records a restored/historical draft session key.
func (r *HeadlessDraftRunner) MarkKnownSession(key runtime.SessionKey) {
	if strings.TrimSpace(key.AgentType) == "" || strings.TrimSpace(key.SessionID) == "" {
		return
	}
	r.mu.Lock()
	r.known[key] = struct{}{}
	r.mu.Unlock()
}

// RunInput configures one headless single-shot draft execution.
type RunDraftInput struct {
	CLI        string
	Model      string
	Effort     string
	WorkDir    string
	PromptText string
	OnCreated  func(key runtime.SessionKey)
}

// Run executes a single read-only ToolApprovalDeny draft session and returns its raw text output.
func (r *HeadlessDraftRunner) Run(ctx context.Context, in RunDraftInput) (string, error) {
	r.mu.Lock()
	rt := r.rt
	r.mu.Unlock()
	if rt == nil {
		return "", fmt.Errorf("runtime manager is not configured")
	}

	perm := protocol.PermissionModeReadOnly
	patch := runtime.ConfigPatch{
		PermissionMode:   &perm,
		ToolApprovalMode: runtime.ToolApprovalDeny,
		UseBotBroker:     true,
	}
	if model := strings.TrimSpace(in.Model); model != "" {
		patch.Model = &model
	}
	if effort := in.Effort; effort != "" {
		patch.Effort = &effort
	}

	r.early.BeginCreate()
	creating := true
	defer func() {
		if creating {
			r.early.EndCreate()
		}
	}()

	sessionID, _, rpcErr := rt.CreateSession(ctx, in.CLI, in.WorkDir, runtime.PromptInput{Text: in.PromptText}, patch)
	if rpcErr != nil {
		return "", fmt.Errorf("start draft session: %s", rpcErr.Message)
	}

	key := runtime.SessionKey{AgentType: in.CLI, SessionID: sessionID}
	doneCh := make(chan DraftTurnResult, 1)
	var earlyItems []protocol.PendingInteraction
	var earlyPermDecs []runtime.PermissionDecision

	r.mu.Lock()
	if r.shuttingDown {
		r.early.mu.Lock()
		creating = false
		r.early.endCreateLocked()
		r.early.mu.Unlock()
		r.mu.Unlock()
		rt.CloseSession(context.Background(), in.CLI, sessionID)
		return "", context.Canceled
	}
	r.known[key] = struct{}{}
	r.early.mu.Lock()
	if earlyErr, ok := r.early.turnFinished[key]; ok {
		delete(r.early.turnFinished, key)
		delete(r.early.interactions, key)
		delete(r.early.permDecs, key)
		doneCh <- DraftTurnResult{Err: earlyErr}
	} else {
		r.sessions[key] = &draftSessionEntry{
			doneCh:              doneCh,
			handledInteractions: make(map[string]struct{}),
		}
		if items, ok := r.early.interactions[key]; ok {
			earlyItems = append([]protocol.PendingInteraction(nil), items...)
			delete(r.early.interactions, key)
		}
		if decs, ok := r.early.permDecs[key]; ok {
			earlyPermDecs = append([]runtime.PermissionDecision(nil), decs...)
			delete(r.early.permDecs, key)
		}
	}
	creating = false
	r.early.endCreateLocked()
	r.early.mu.Unlock()
	r.mu.Unlock()

	if in.OnCreated != nil {
		in.OnCreated(key)
	}

	for _, dec := range earlyPermDecs {
		r.OnPermissionDecision(key, dec)
	}
	for _, item := range earlyItems {
		r.dispatchInteraction(key, item)
	}
	if lister, ok := rt.(DraftInteractionLister); ok && lister != nil {
		for _, item := range lister.PendingInteractions(in.CLI, sessionID) {
			r.dispatchInteraction(key, item)
		}
	}

	defer func() {
		r.mu.Lock()
		delete(r.sessions, key)
		r.mu.Unlock()
		r.early.mu.Lock()
		delete(r.early.interactions, key)
		delete(r.early.permDecs, key)
		r.early.mu.Unlock()
		rt.CloseSession(context.Background(), in.CLI, sessionID)
	}()

	select {
	case res := <-doneCh:
		if res.Err != nil {
			return "", fmt.Errorf("draft turn failed: %w", res.Err)
		}
	case <-ctx.Done():
		_ = rt.CancelTurn(context.Background(), in.CLI, sessionID)
		return "", ctx.Err()
	}

	rawText := ""
	if reader, ok := rt.(DraftOutputReader); ok && reader != nil {
		rawText = strings.TrimSpace(reader.LastCompletedMarkdown(in.CLI, sessionID))
		if rawText == "" {
			live, liveErr := reader.GetSessionLiveState(ctx, in.CLI, sessionID, in.WorkDir, false)
			if liveErr != nil {
				return "", fmt.Errorf("read draft output: %s", liveErr.Message)
			}
			rawText = ExtractLiveStateText(live)
		}
	}
	return rawText, nil
}

// OnTurnFinished routes a runtime turn-finished event to an active draft session or early buffer.
// Returns true if handled as a known/active draft session.
func (r *HeadlessDraftRunner) OnTurnFinished(key runtime.SessionKey, turnErr error) bool {
	r.mu.Lock()
	ds, ok := r.sessions[key]
	if ok && ds != nil {
		delete(r.sessions, key)
		r.mu.Unlock()
		select {
		case ds.doneCh <- DraftTurnResult{Err: turnErr}:
		default:
		}
		return true
	}
	r.early.RecordTurnFinishedIfPending(key, turnErr)
	r.mu.Unlock()
	return false
}

// OnInteractionRequested routes an interaction request to an active draft session or early buffer.
// Returns true if handled as an active draft session.
func (r *HeadlessDraftRunner) OnInteractionRequested(key runtime.SessionKey, item protocol.PendingInteraction) bool {
	r.mu.Lock()
	ds, ok := r.sessions[key]
	if ok && ds != nil {
		r.mu.Unlock()
		r.dispatchInteraction(key, item)
		return true
	}
	r.early.RecordInteractionIfPending(key, item)
	r.mu.Unlock()
	return false
}

// OnPermissionDecision routes a driver PermissionDecision to an active draft session's
// PR #185 auto-deny circuit breaker or early buffer. Returns true if handled.
func (r *HeadlessDraftRunner) OnPermissionDecision(key runtime.SessionKey, dec runtime.PermissionDecision) bool {
	r.mu.Lock()
	ds, isDraft := r.sessions[key]
	if !isDraft || ds == nil || ds.aborted {
		if !isDraft {
			r.early.RecordPermissionDecisionIfPending(key, dec)
		}
		r.mu.Unlock()
		return isDraft
	}
	var abortErr error
	var auditDetail string
	var auditAutoDenied string
	switch {
	case dec.Verdict == "auto_denied" && dec.Reason == "headless_non_interactive":
		ds.autoDenyCount++
		if ds.autoDenyCount > r.maxDenies {
			ds.aborted = true
			delete(r.sessions, key)
			abortErr = fmt.Errorf("headless draft aborted: model repeatedly attempted restricted tool calls (%d auto-denied)", ds.autoDenyCount)
			auditDetail = fmt.Sprintf("agent=%s session=%s tool=%q reason=auto_deny_limit count=%d", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), ds.autoDenyCount)
		} else {
			auditAutoDenied = fmt.Sprintf("agent=%s session=%s tool=%q option=%s reason=headless_non_interactive count=%d", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), dec.OptionID, ds.autoDenyCount)
		}
	case dec.Verdict == "cancelled" && (dec.Reason == "headless_no_reject_option" || dec.Reason == "headless_interactive_question"):
		ds.aborted = true
		delete(r.sessions, key)
		abortErr = fmt.Errorf("headless draft aborted: runtime requested non-deniable interaction (%s: %q)", dec.Reason, strings.TrimSpace(dec.ToolTitle))
		auditDetail = fmt.Sprintf("agent=%s session=%s tool=%q reason=%s", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), dec.Reason)
	}
	doneCh := ds.doneCh
	shuttingDown := r.shuttingDown
	if abortErr != nil && !shuttingDown {
		r.wg.Add(1)
	}
	r.mu.Unlock()

	if auditAutoDenied != "" {
		r.recordAudit("auto_denied", auditAutoDenied)
	}
	if abortErr == nil {
		return true
	}
	r.recordAudit("aborted", auditDetail)
	if shuttingDown {
		select {
		case doneCh <- DraftTurnResult{Err: abortErr}:
		default:
		}
		return true
	}
	go func() {
		defer r.wg.Done()
		r.abortDraft(key, doneCh, abortErr)
	}()
	return true
}

func (r *HeadlessDraftRunner) recordAudit(status, detail string) {
	if r.auditFn != nil {
		r.auditFn(r.auditAction, status, detail)
	}
}

func (r *HeadlessDraftRunner) abortDraft(key runtime.SessionKey, doneCh chan DraftTurnResult, err error) {
	select {
	case doneCh <- DraftTurnResult{Err: err}:
	default:
	}
	r.mu.Lock()
	rt := r.rt
	r.mu.Unlock()
	if rt != nil {
		_ = rt.CancelTurn(context.Background(), key.AgentType, key.SessionID)
	}
}

func (r *HeadlessDraftRunner) dispatchInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	r.mu.Lock()
	if r.shuttingDown {
		r.mu.Unlock()
		return
	}
	r.wg.Add(1)
	r.mu.Unlock()
	go func() {
		defer r.wg.Done()
		r.handleInteraction(key, item)
	}()
}

func (r *HeadlessDraftRunner) handleInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	interactionID := strings.TrimSpace(item.InteractionID)
	r.mu.Lock()
	ds, ok := r.sessions[key]
	if !ok || ds == nil || ds.aborted {
		r.mu.Unlock()
		return
	}
	if interactionID != "" {
		if _, seen := ds.handledInteractions[interactionID]; seen {
			r.mu.Unlock()
			return
		}
		ds.handledInteractions[interactionID] = struct{}{}
	}
	rejectOpt := PickDraftRejectOption(key.AgentType, item)
	if rejectOpt == "" {
		ds.aborted = true
		delete(r.sessions, key)
		doneCh := ds.doneCh
		r.mu.Unlock()
		reason := "no_reject_option"
		if strings.EqualFold(strings.TrimSpace(item.Kind), "question") {
			reason = "interactive_question"
		}
		r.recordAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s kind=%s title=%q reason=%s", key.AgentType, key.SessionID, interactionID, item.Kind, strings.TrimSpace(item.Title), reason))
		r.abortDraft(key, doneCh, fmt.Errorf("headless draft aborted: runtime requested non-deniable %s (%q)", reason, strings.TrimSpace(item.Title)))
		return
	}
	ds.autoDenyCount++
	denyCount := ds.autoDenyCount
	if denyCount > r.maxDenies {
		ds.aborted = true
		delete(r.sessions, key)
		doneCh := ds.doneCh
		r.mu.Unlock()
		r.recordAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s title=%q reason=auto_deny_limit count=%d", key.AgentType, key.SessionID, interactionID, strings.TrimSpace(item.Title), denyCount))
		r.abortDraft(key, doneCh, fmt.Errorf("headless draft aborted: model repeatedly attempted restricted tool calls (%d auto-denied)", denyCount))
		return
	}
	doneCh := ds.doneCh
	rt := r.rt
	r.mu.Unlock()

	r.recordAudit("auto_denied", fmt.Sprintf("agent=%s session=%s interaction=%s option=%s title=%q reason=headless_non_interactive count=%d", key.AgentType, key.SessionID, interactionID, rejectOpt, strings.TrimSpace(item.Title), denyCount))

	respCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rpcErr := rt.RespondInteraction(respCtx, key.AgentType, key.SessionID, runtime.InteractionResponse{
		InteractionID: interactionID,
		Decision:      rejectOpt,
	})
	if rpcErr != nil && rpcErr.Code != protocol.ErrNotFound {
		r.mu.Lock()
		shouldAbort := false
		if cur, still := r.sessions[key]; still && cur == ds && !cur.aborted {
			cur.aborted = true
			delete(r.sessions, key)
			shouldAbort = true
		}
		r.mu.Unlock()
		if shouldAbort {
			r.recordAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s option=%s reason=respond_failed err=%q", key.AgentType, key.SessionID, interactionID, rejectOpt, rpcErr.Message))
			r.abortDraft(key, doneCh, fmt.Errorf("headless draft aborted: failed to auto-deny tool approval (%s): %s", rpcErr.Code, rpcErr.Message))
		}
	}
}

// ExtractLiveStateText joins non-empty live segments or falls back to StreamingMarkdown.
func ExtractLiveStateText(live *protocol.SessionLiveState) string {
	if live == nil {
		return ""
	}
	var parts []string
	for _, seg := range live.LiveSegments {
		if t := strings.TrimSpace(seg.Markdown); t != "" {
			parts = append(parts, t)
		}
	}
	if len(parts) > 0 {
		return strings.TrimSpace(strings.Join(parts, "\n\n"))
	}
	return strings.TrimSpace(live.StreamingMarkdown)
}

// PickDraftRejectOption selects the best reject/deny option ID for an approval interaction,
// returning "" for interactive questions or approvals without a reject option.
func PickDraftRejectOption(agentType string, item protocol.PendingInteraction) string {
	if strings.EqualFold(strings.TrimSpace(item.Kind), "question") {
		return ""
	}
	fallback := ""
	for _, opt := range item.Options {
		scope := strings.ToLower(strings.TrimSpace(opt.Scope))
		if scope == "" {
			scope = clidesc.ClassifyOptionScope(agentType, opt.ID, "")
		}
		if scope != clidesc.OptionScopeReject {
			continue
		}
		normID := strings.ToLower(strings.TrimSpace(opt.ID))
		if normID == "reject_once" || normID == "decline" || normID == "deny" || normID == "reject" {
			return opt.ID
		}
		if fallback == "" {
			fallback = opt.ID
		}
	}
	return fallback
}

// RetainedJobEntry describes a retained draft job for oldest-first eviction.
type RetainedJobEntry struct {
	ID        string
	Running   bool
	UpdatedAt int64
}

// SelectPrunedJobIDs returns the oldest non-running job IDs to delete so total
// count drops to <= maxRetained.
func SelectPrunedJobIDs(entries []RetainedJobEntry, maxRetained int) []string {
	if maxRetained <= 0 || len(entries) <= maxRetained {
		return nil
	}
	var nonRunning []RetainedJobEntry
	for _, e := range entries {
		if !e.Running {
			nonRunning = append(nonRunning, e)
		}
	}
	sort.Slice(nonRunning, func(i, j int) bool {
		if nonRunning[i].UpdatedAt != nonRunning[j].UpdatedAt {
			return nonRunning[i].UpdatedAt < nonRunning[j].UpdatedAt
		}
		return nonRunning[i].ID < nonRunning[j].ID
	})
	excess := len(entries) - maxRetained
	if excess > len(nonRunning) {
		excess = len(nonRunning)
	}
	out := make([]string, 0, excess)
	for i := 0; i < excess; i++ {
		out = append(out, nonRunning[i].ID)
	}
	return out
}
