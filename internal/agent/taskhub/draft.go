package taskhub

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxConcurrentDraftJobs         = 2
	maxQueuedDraftJobs             = 4
	maxRetainedDraftJobs           = 20
	maxDraftAutoDenies             = 5
	maxDraftPromptBytes            = 16 * 1024
	minDraftTimeoutSec             = 30
	maxDraftTimeoutSec             = 600
	defaultTaskBotDraftTimeoutSec  = 180
	defaultWorkflowDraftTimeoutSec = 300

	maxDraftBots           = 8
	maxDraftTaskTypes      = 16
	maxDraftGroupTasks     = 20
	maxDraftBotGates       = 8
	maxDraftBotTriggers    = 4
	maxDraftGateTimeoutSec = 600
	maxDraftTaskBodyBytes  = 128 * 1024
)

type taskHubDraftJobRecord struct {
	job        protocol.TaskHubDraftJob
	cancel     context.CancelFunc
	sessionKey runtime.SessionKey
}

// OnModeChange reacts immediately to machine control-mode changes ("readonly" vs "control").
// Entering readonly immediately cancels all queued and in-flight AI draft jobs.
func (m *Manager) OnModeChange(mode string) {
	if m == nil {
		return
	}
	if strings.EqualFold(strings.TrimSpace(mode), config.ModeReadOnly) {
		m.cancelAllActiveDrafts("machine switched to read-only mode")
		return
	}
	m.triggerSchedule()
}

func newTaskHubDraftJobID() (string, error) {
	var raw [6]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate draft job id: %w", err)
	}
	return "thdraft-" + hex.EncodeToString(raw[:]), nil
}

func isValidDraftMode(mode string) bool {
	switch mode {
	case protocol.TaskHubDraftModeTask, protocol.TaskHubDraftModeBot, protocol.TaskHubDraftModeWorkflow:
		return true
	default:
		return false
	}
}

func clampDraftTimeoutSec(mode string, requested int) int {
	if requested <= 0 {
		if mode == protocol.TaskHubDraftModeWorkflow {
			return defaultWorkflowDraftTimeoutSec
		}
		return defaultTaskBotDraftTimeoutSec
	}
	if requested < minDraftTimeoutSec {
		return minDraftTimeoutSec
	}
	if requested > maxDraftTimeoutSec {
		return maxDraftTimeoutSec
	}
	return requested
}

func (m *Manager) draftDuration(timeoutSec int) time.Duration {
	if m.testDraftTimeoutFunc != nil {
		return m.testDraftTimeoutFunc(timeoutSec)
	}
	return time.Duration(timeoutSec) * time.Second
}

func (m *Manager) pickDraftCLI(requested string) string {
	cli := strings.TrimSpace(requested)
	if cli != "" {
		return cli
	}
	if m.currentConfig() != nil && len(m.currentConfig().EnabledCLIs) > 0 {
		for _, pref := range []string{"agy", "codex"} {
			for _, c := range m.currentConfig().EnabledCLIs {
				if strings.TrimSpace(c) == pref {
					return pref
				}
			}
		}
		for _, c := range m.currentConfig().EnabledCLIs {
			if t := strings.TrimSpace(c); t != "" {
				return t
			}
		}
	}
	return "codex"
}

func (m *Manager) validateDraftRuntime(cli, model, effort string) *protocol.RPCError {
	cli = strings.TrimSpace(cli)
	model = strings.TrimSpace(model)
	if cli == "" {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cli is required"}
	}
	if rpcErr := guard.ValidateEffort(effort); rpcErr != nil {
		return rpcErr
	}
	if m.guard != nil {
		if rpcErr := m.guard.ValidateCLIAndPath(cli, ""); rpcErr != nil {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: rpcErr.Message}
		}
		if rpcErr := m.guard.ValidateModel(cli, model); rpcErr != nil {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: rpcErr.Message}
		}
		return nil
	}
	if m.currentConfig() != nil && len(m.currentConfig().EnabledCLIs) > 0 {
		allowed := false
		for _, c := range m.currentConfig().EnabledCLIs {
			if strings.TrimSpace(c) == cli {
				allowed = true
				break
			}
		}
		if !allowed {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cli not in enabled_clis: " + cli}
		}
	}
	return nil
}

func (m *Manager) validateDraftScope(rawScope string) (string, string, error) {
	canon, _, err := CanonicalProjectRoot(rawScope)
	if err != nil {
		return "", "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}
	if canon != "" {
		if !m.isPathAllowed(canon) {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "scope_root outside allowed_roots"}
		}
		if _, err := resolveProjectBotConfigRelDir(canon); err != nil {
			return "", "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: err.Error()}
		}
		return canon, filepath.Base(canon), nil
	}
	return "", "Global", nil
}

// StartTaskHubDraft validates inputs, enqueues a new asynchronous AI draft job,
// and immediately returns the queued TaskHubDraftJob without blocking on model execution.
func (m *Manager) StartTaskHubDraft(_ context.Context, req protocol.StartTaskHubDraftRequest) (*protocol.StartTaskHubDraftResponse, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	if m.rt == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "runtime manager is not configured"}
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if !isValidDraftMode(mode) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("invalid mode %q (expected task | bot | workflow)", req.Mode)}
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "prompt is required"}
	}
	if len(prompt) > maxDraftPromptBytes {
		return nil, &protocol.RPCError{Code: protocol.ErrPayloadTooLarge, Message: fmt.Sprintf("prompt exceeds %d byte limit", maxDraftPromptBytes)}
	}
	canonScope, projectName, err := m.validateDraftScope(req.ScopeRoot)
	if err != nil {
		return nil, err
	}
	cli := m.pickDraftCLI(req.CLI)
	model := strings.TrimSpace(req.Model)
	effort := req.Effort
	if rpcErr := m.validateDraftRuntime(cli, model, effort); rpcErr != nil {
		return nil, rpcErr
	}
	timeoutSec := clampDraftTimeoutSec(mode, req.TimeoutSec)

	jobID, err := newTaskHubDraftJobID()
	if err != nil {
		return nil, err
	}
	now := m.nowFunc().Unix()
	job := protocol.TaskHubDraftJob{
		JobID:       jobID,
		MachineID:   m.currentConfig().MachineID,
		Mode:        mode,
		ScopeRoot:   canonScope,
		ProjectName: projectName,
		Status:      protocol.TaskHubDraftStatusQueued,
		Phase:       protocol.TaskHubDraftPhaseQueued,
		Prompt:      prompt,
		CLI:         cli,
		Model:       model,
		Effort:      effort,
		TimeoutSec:  timeoutSec,
		Attempt:     1,
		CreatedAt:   now,
		UpdatedAt:   now,
	}

	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task hub is shutting down"}
	}
	if m.isReadOnly() {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only mode"}
	}
	if m.draftActiveCount+len(m.draftQueue) >= maxConcurrentDraftJobs+maxQueuedDraftJobs {
		m.mu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrSessionBusy,
			Message: fmt.Sprintf("draft queue is full (max %d active + %d queued)", maxConcurrentDraftJobs, maxQueuedDraftJobs),
		}
	}
	m.draftJobs[jobID] = &taskHubDraftJobRecord{job: job}
	m.draftQueue = append(m.draftQueue, jobID)
	m.pruneDraftJobsLocked()
	queuedSnap := cloneTaskHubDraftJob(job, false)
	dispatched := m.dispatchQueuedDraftsLocked()
	m.mu.Unlock()

	m.emitDraftJobEvent(queuedSnap, false)
	for _, dj := range dispatched {
		m.emitDraftJobEvent(dj, false)
	}
	return &protocol.StartTaskHubDraftResponse{
		OK:  true,
		Job: queuedSnap,
	}, nil
}

// ListTaskHubDrafts returns retained TaskHub draft jobs sorted by CreatedAt desc, JobID desc.
func (m *Manager) ListTaskHubDrafts(_ context.Context, req protocol.ListTaskHubDraftsRequest) (*protocol.ListTaskHubDraftsResponse, error) {
	filterScope := req.FilterScope || strings.TrimSpace(req.ScopeRoot) != ""
	var canonFilter string
	if filterScope {
		c, _, err := m.validateDraftScope(req.ScopeRoot)
		if err != nil {
			return nil, err
		}
		canonFilter = c
	}

	m.mu.Lock()
	jobs := make([]protocol.TaskHubDraftJob, 0, len(m.draftJobs))
	for _, rec := range m.draftJobs {
		if filterScope && rec.job.ScopeRoot != canonFilter {
			continue
		}
		jobs = append(jobs, cloneTaskHubDraftJob(rec.job, req.IncludePreview))
	}
	m.mu.Unlock()

	sort.Slice(jobs, func(i, j int) bool {
		if jobs[i].CreatedAt != jobs[j].CreatedAt {
			return jobs[i].CreatedAt > jobs[j].CreatedAt
		}
		return jobs[i].JobID > jobs[j].JobID
	})
	return &protocol.ListTaskHubDraftsResponse{
		MachineID: m.currentConfig().MachineID,
		Jobs:      jobs,
	}, nil
}

// GetTaskHubDraft returns a single TaskHub draft job including its full Preview, Validation, and ApplyResult.
func (m *Manager) GetTaskHubDraft(_ context.Context, jobID string) (*protocol.GetTaskHubDraftResponse, error) {
	jobID = strings.TrimSpace(jobID)
	if jobID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "job_id is required"}
	}
	m.mu.Lock()
	rec, ok := m.draftJobs[jobID]
	if !ok {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("draft job %q not found", jobID)}
	}
	full := cloneTaskHubDraftJob(rec.job, true)
	m.mu.Unlock()
	return &protocol.GetTaskHubDraftResponse{
		MachineID: m.currentConfig().MachineID,
		Job:       full,
	}, nil
}

// CancelTaskHubDraft cancels a queued or running TaskHub AI draft job.
func (m *Manager) CancelTaskHubDraft(_ context.Context, jobID string) (*protocol.CancelTaskHubDraftResponse, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	jobID = strings.TrimSpace(jobID)
	if jobID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "job_id is required"}
	}

	now := m.nowFunc().Unix()
	var (
		cancelFn context.CancelFunc
		sessKey  runtime.SessionKey
		snap     protocol.TaskHubDraftJob
		changed  bool
	)

	m.mu.Lock()
	rec, ok := m.draftJobs[jobID]
	if !ok {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("draft job %q not found", jobID)}
	}
	switch rec.job.Status {
	case protocol.TaskHubDraftStatusQueued:
		m.removeFromDraftQueueLocked(jobID)
		rec.job.Status = protocol.TaskHubDraftStatusCancelled
		rec.job.Phase = protocol.TaskHubDraftPhaseCancelled
		rec.job.ProgressMessage = "Cancelled by owner"
		rec.job.CompletedAt = now
		rec.job.UpdatedAt = now
		snap = cloneTaskHubDraftJob(rec.job, false)
		changed = true
	case protocol.TaskHubDraftStatusRunning:
		cancelFn = rec.cancel
		rec.cancel = nil
		sessKey = rec.sessionKey
		rec.job.Status = protocol.TaskHubDraftStatusCancelled
		rec.job.Phase = protocol.TaskHubDraftPhaseCancelled
		rec.job.ProgressMessage = "Cancelled by owner"
		rec.job.CompletedAt = now
		rec.job.UpdatedAt = now
		snap = cloneTaskHubDraftJob(rec.job, false)
		changed = true
	case protocol.TaskHubDraftStatusCancelled:
		snap = cloneTaskHubDraftJob(rec.job, false)
	default:
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("draft job %q is in status %q and cannot be cancelled", jobID, rec.job.Status)}
	}
	m.mu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	if sessKey.SessionID != "" && m.rt != nil {
		_ = m.rt.CancelTurn(context.Background(), sessKey.AgentType, sessKey.SessionID)
	}
	if changed {
		m.emitDraftJobEvent(snap, false)
	}
	return &protocol.CancelTaskHubDraftResponse{
		OK:  true,
		Job: snap,
	}, nil
}

// checkDraftRetryEligibleLocked verifies that jobID exists and is eligible to be re-enqueued.
// Caller must hold m.mu.
func (m *Manager) checkDraftRetryEligibleLocked(jobID string) (*taskHubDraftJobRecord, *protocol.RPCError) {
	if m.shuttingDown {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task hub is shutting down"}
	}
	if m.isReadOnly() {
		return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only mode"}
	}
	rec, ok := m.draftJobs[jobID]
	if !ok {
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("draft job %q not found", jobID)}
	}
	if rec.job.Status == protocol.TaskHubDraftStatusQueued || rec.job.Status == protocol.TaskHubDraftStatusRunning || rec.job.Phase == protocol.TaskHubDraftPhaseApplying {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: fmt.Sprintf("draft job %q is currently active (%s)", jobID, rec.job.Status)}
	}
	if rec.job.AppliedAt > 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "draft already applied"}
	}
	if m.draftActiveCount+len(m.draftQueue) >= maxConcurrentDraftJobs+maxQueuedDraftJobs {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrSessionBusy,
			Message: fmt.Sprintf("draft queue is full (max %d active + %d queued)", maxConcurrentDraftJobs, maxQueuedDraftJobs),
		}
	}
	return rec, nil
}

// RetryTaskHubDraft re-enqueues a failed, cancelled, or unapplied completed draft job
// with optional prompt, runtime, or timeout overrides.
func (m *Manager) RetryTaskHubDraft(_ context.Context, req protocol.RetryTaskHubDraftRequest) (*protocol.RetryTaskHubDraftResponse, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	if m.rt == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "runtime manager is not configured"}
	}
	jobID := strings.TrimSpace(req.JobID)
	if jobID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "job_id is required"}
	}
	if req.Prompt != "" {
		trimmedPrompt := strings.TrimSpace(req.Prompt)
		if trimmedPrompt == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "prompt must not be blank"}
		}
		if len(trimmedPrompt) > maxDraftPromptBytes {
			return nil, &protocol.RPCError{Code: protocol.ErrPayloadTooLarge, Message: fmt.Sprintf("prompt exceeds %d byte limit", maxDraftPromptBytes)}
		}
	}

	now := m.nowFunc().Unix()
	m.mu.Lock()
	rec, rpcErr := m.checkDraftRetryEligibleLocked(jobID)
	if rpcErr != nil {
		m.mu.Unlock()
		return nil, rpcErr
	}

	nextPrompt := rec.job.Prompt
	if strings.TrimSpace(req.Prompt) != "" {
		nextPrompt = strings.TrimSpace(req.Prompt)
	}
	nextCLI := rec.job.CLI
	if strings.TrimSpace(req.CLI) != "" {
		nextCLI = strings.TrimSpace(req.CLI)
	}
	nextModel := rec.job.Model
	if req.Model != nil {
		nextModel = strings.TrimSpace(*req.Model)
	}
	nextEffort := rec.job.Effort
	if req.Effort != nil {
		nextEffort = *req.Effort
	}
	nextTimeout := rec.job.TimeoutSec
	if req.TimeoutSec > 0 {
		nextTimeout = clampDraftTimeoutSec(rec.job.Mode, req.TimeoutSec)
	}
	scopeRoot := rec.job.ScopeRoot
	m.mu.Unlock()

	if _, _, err := m.validateDraftScope(scopeRoot); err != nil {
		return nil, err
	}
	if rpcErr := m.validateDraftRuntime(nextCLI, nextModel, nextEffort); rpcErr != nil {
		return nil, rpcErr
	}

	m.mu.Lock()
	rec, rpcErr = m.checkDraftRetryEligibleLocked(jobID)
	if rpcErr != nil {
		m.mu.Unlock()
		return nil, rpcErr
	}

	rec.job.Attempt++
	rec.job.Prompt = nextPrompt
	rec.job.CLI = nextCLI
	rec.job.Model = nextModel
	rec.job.Effort = nextEffort
	rec.job.TimeoutSec = nextTimeout
	rec.job.Status = protocol.TaskHubDraftStatusQueued
	rec.job.Phase = protocol.TaskHubDraftPhaseQueued
	rec.job.ProgressMessage = ""
	rec.job.Error = ""
	rec.job.Summary = ""
	rec.job.ValidationValid = nil
	rec.job.ErrorCount = 0
	rec.job.WarningCount = 0
	rec.job.BotCount = 0
	rec.job.TaskTypeCount = 0
	rec.job.TaskCount = 0
	rec.job.Preview = nil
	rec.job.Validation = nil
	rec.job.ApplyResult = nil
	rec.job.StartedAt = 0
	rec.job.CompletedAt = 0
	rec.job.UpdatedAt = now
	rec.sessionKey = runtime.SessionKey{}
	rec.cancel = nil

	m.draftQueue = append(m.draftQueue, jobID)
	queuedSnap := cloneTaskHubDraftJob(rec.job, false)
	dispatched := m.dispatchQueuedDraftsLocked()
	m.mu.Unlock()

	m.emitDraftJobEvent(queuedSnap, false)
	for _, dj := range dispatched {
		m.emitDraftJobEvent(dj, false)
	}
	return &protocol.RetryTaskHubDraftResponse{
		OK:  true,
		Job: queuedSnap,
	}, nil
}

// DismissTaskHubDraft removes a non-active draft job from memory and broadcasts removed=true.
func (m *Manager) DismissTaskHubDraft(_ context.Context, jobID string) (*protocol.DismissTaskHubDraftResponse, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	jobID = strings.TrimSpace(jobID)
	if jobID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "job_id is required"}
	}
	m.mu.Lock()
	rec, ok := m.draftJobs[jobID]
	if !ok {
		m.mu.Unlock()
		return &protocol.DismissTaskHubDraftResponse{OK: true}, nil
	}
	if rec.job.Status == protocol.TaskHubDraftStatusQueued || rec.job.Status == protocol.TaskHubDraftStatusRunning || rec.job.Phase == protocol.TaskHubDraftPhaseApplying {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "cancel active draft before dismissing"}
	}
	removed := cloneTaskHubDraftJob(rec.job, false)
	delete(m.draftJobs, jobID)
	m.mu.Unlock()

	m.emitDraftJobEvent(removed, true)
	return &protocol.DismissTaskHubDraftResponse{OK: true}, nil
}

func (m *Manager) removeFromDraftQueueLocked(jobID string) {
	for i, id := range m.draftQueue {
		if id == jobID {
			m.draftQueue = append(m.draftQueue[:i], m.draftQueue[i+1:]...)
			return
		}
	}
}

// dispatchQueuedDraftsLocked pops queued jobs up to maxConcurrentDraftJobs and starts their workers.
// Caller must hold m.mu.
func (m *Manager) dispatchQueuedDraftsLocked() []protocol.TaskHubDraftJob {
	if m.shuttingDown || m.isReadOnly() {
		return nil
	}
	var started []protocol.TaskHubDraftJob
	for m.draftActiveCount < maxConcurrentDraftJobs && len(m.draftQueue) > 0 {
		jobID := m.draftQueue[0]
		m.draftQueue = m.draftQueue[1:]
		rec, ok := m.draftJobs[jobID]
		if !ok || rec.job.Status != protocol.TaskHubDraftStatusQueued {
			continue
		}
		now := m.nowFunc().Unix()
		jobCtx, jobCancel := context.WithTimeout(m.baseCtx, m.draftDuration(rec.job.TimeoutSec))
		rec.cancel = jobCancel
		rec.job.Status = protocol.TaskHubDraftStatusRunning
		rec.job.Phase = protocol.TaskHubDraftPhaseInitializing
		rec.job.ProgressMessage = "Preparing isolated draft session"
		rec.job.StartedAt = now
		rec.job.UpdatedAt = now

		attempt := rec.job.Attempt
		reqSnap := protocol.StartTaskHubDraftRequest{
			Mode:       rec.job.Mode,
			ScopeRoot:  rec.job.ScopeRoot,
			Prompt:     rec.job.Prompt,
			CLI:        rec.job.CLI,
			Model:      rec.job.Model,
			Effort:     rec.job.Effort,
			TimeoutSec: rec.job.TimeoutSec,
		}
		m.draftActiveCount++
		m.wg.Add(1)
		started = append(started, cloneTaskHubDraftJob(rec.job, false))
		go m.runTaskHubDraftJob(jobCtx, jobID, attempt, reqSnap)
	}
	return started
}

func (m *Manager) cancelAllActiveDrafts(reason string) {
	now := m.nowFunc().Unix()
	var (
		cancels  []context.CancelFunc
		sessions []runtime.SessionKey
		events   []protocol.TaskHubDraftJob
	)
	m.mu.Lock()
	m.draftQueue = nil
	for _, rec := range m.draftJobs {
		if rec.job.Status != protocol.TaskHubDraftStatusQueued && rec.job.Status != protocol.TaskHubDraftStatusRunning {
			continue
		}
		if rec.cancel != nil {
			cancels = append(cancels, rec.cancel)
			rec.cancel = nil
		}
		if rec.sessionKey.SessionID != "" {
			sessions = append(sessions, rec.sessionKey)
		}
		rec.job.Status = protocol.TaskHubDraftStatusCancelled
		rec.job.Phase = protocol.TaskHubDraftPhaseCancelled
		rec.job.ProgressMessage = reason
		rec.job.Error = reason
		rec.job.CompletedAt = now
		rec.job.UpdatedAt = now
		events = append(events, cloneTaskHubDraftJob(rec.job, false))
	}
	m.mu.Unlock()

	for _, fn := range cancels {
		fn()
	}
	if m.rt != nil {
		for _, sk := range sessions {
			_ = m.rt.CancelTurn(context.Background(), sk.AgentType, sk.SessionID)
		}
	}
	for _, ev := range events {
		m.emitDraftJobEvent(ev, false)
	}
}

func (m *Manager) pruneDraftJobsLocked() {
	if len(m.draftJobs) <= maxRetainedDraftJobs {
		return
	}
	type candidate struct {
		id        string
		priority  int // lower = evict first
		updatedAt int64
	}
	var cands []candidate
	for id, rec := range m.draftJobs {
		if rec.job.Status == protocol.TaskHubDraftStatusQueued || rec.job.Status == protocol.TaskHubDraftStatusRunning || rec.job.Phase == protocol.TaskHubDraftPhaseApplying {
			continue
		}
		prio := 1
		if rec.job.AppliedAt > 0 || rec.job.Status == protocol.TaskHubDraftStatusCancelled || rec.job.Status == protocol.TaskHubDraftStatusFailed {
			prio = 0
		}
		cands = append(cands, candidate{id: id, priority: prio, updatedAt: rec.job.UpdatedAt})
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].priority != cands[j].priority {
			return cands[i].priority < cands[j].priority
		}
		if cands[i].updatedAt != cands[j].updatedAt {
			return cands[i].updatedAt < cands[j].updatedAt
		}
		return cands[i].id < cands[j].id
	})
	for _, c := range cands {
		if len(m.draftJobs) <= maxRetainedDraftJobs {
			break
		}
		delete(m.draftJobs, c.id)
	}
}

func (m *Manager) runTaskHubDraftJob(ctx context.Context, jobID string, attempt int, req protocol.StartTaskHubDraftRequest) {
	defer func() {
		m.mu.Lock()
		if m.draftActiveCount > 0 {
			m.draftActiveCount--
		}
		dispatched := m.dispatchQueuedDraftsLocked()
		m.mu.Unlock()
		for _, dj := range dispatched {
			m.emitDraftJobEvent(dj, false)
		}
		m.wg.Done()
	}()

	rawText, execErr := m.executeHeadlessDraftSession(ctx, jobID, attempt, req)
	if execErr != nil {
		m.finishDraftJobError(ctx, jobID, attempt, execErr)
		return
	}

	if !m.updateDraftJobPhase(jobID, attempt, protocol.TaskHubDraftPhaseValidating, "Parsing and validating generated blueprint") {
		return
	}

	preview, parseErr := parseTaskHubDraftOutput(rawText, req.Mode, req.CLI, req.Model, req.Effort)
	if parseErr != nil {
		m.finishDraftJobError(ctx, jobID, attempt, parseErr)
		return
	}

	val, valErr := m.validateDraftPreview(req.ScopeRoot, req.Mode, preview)
	if valErr != nil {
		m.finishDraftJobError(ctx, jobID, attempt, valErr)
		return
	}

	now := m.nowFunc().Unix()
	var completedSnap protocol.TaskHubDraftJob
	var shouldEmit bool

	m.mu.Lock()
	if rec, ok := m.draftJobs[jobID]; ok && rec.job.Attempt == attempt && rec.job.Status == protocol.TaskHubDraftStatusRunning {
		if rec.cancel != nil {
			rec.cancel()
			rec.cancel = nil
		}
		rec.sessionKey = runtime.SessionKey{}
		rec.job.Status = protocol.TaskHubDraftStatusCompleted
		rec.job.Phase = protocol.TaskHubDraftPhaseReady
		rec.job.ProgressMessage = ""
		rec.job.Error = ""
		rec.job.CompletedAt = now
		rec.job.UpdatedAt = now
		rec.job.Preview = preview
		rec.job.Validation = val
		populateDraftSummaryMetadata(&rec.job, preview, val)
		completedSnap = cloneTaskHubDraftJob(rec.job, false)
		shouldEmit = true
	}
	m.mu.Unlock()

	if shouldEmit {
		m.emitDraftJobEvent(completedSnap, false)
	}
}

func (m *Manager) finishDraftJobError(ctx context.Context, jobID string, attempt int, err error) {
	wasCancelled := errors.Is(ctx.Err(), context.Canceled)
	wasTimeout := errors.Is(ctx.Err(), context.DeadlineExceeded)
	now := m.nowFunc().Unix()

	var snap protocol.TaskHubDraftJob
	var shouldEmit bool

	m.mu.Lock()
	if rec, ok := m.draftJobs[jobID]; ok && rec.job.Attempt == attempt {
		if rec.cancel != nil {
			rec.cancel()
			rec.cancel = nil
		}
		rec.sessionKey = runtime.SessionKey{}
		if rec.job.Status == protocol.TaskHubDraftStatusRunning {
			if wasCancelled {
				rec.job.Status = protocol.TaskHubDraftStatusCancelled
				rec.job.Phase = protocol.TaskHubDraftPhaseCancelled
				if rec.job.ProgressMessage == "" {
					rec.job.ProgressMessage = "Cancelled"
				}
			} else {
				rec.job.Status = protocol.TaskHubDraftStatusFailed
				rec.job.Phase = protocol.TaskHubDraftPhaseFailed
				if wasTimeout {
					rec.job.Error = fmt.Sprintf("draft generation timed out after %ds", rec.job.TimeoutSec)
				} else {
					rec.job.Error = err.Error()
				}
			}
			rec.job.CompletedAt = now
			rec.job.UpdatedAt = now
			snap = cloneTaskHubDraftJob(rec.job, false)
			shouldEmit = true
		}
	}
	m.mu.Unlock()

	if shouldEmit {
		m.emitDraftJobEvent(snap, false)
	}
}

func (m *Manager) updateDraftJobPhase(jobID string, attempt int, phase, msg string) bool {
	now := m.nowFunc().Unix()
	var snap protocol.TaskHubDraftJob
	m.mu.Lock()
	rec, ok := m.draftJobs[jobID]
	if !ok || rec.job.Attempt != attempt || rec.job.Status != protocol.TaskHubDraftStatusRunning {
		m.mu.Unlock()
		return false
	}
	rec.job.Phase = phase
	rec.job.ProgressMessage = msg
	rec.job.UpdatedAt = now
	snap = cloneTaskHubDraftJob(rec.job, false)
	m.mu.Unlock()

	m.emitDraftJobEvent(snap, false)
	return true
}

func populateDraftSummaryMetadata(job *protocol.TaskHubDraftJob, preview *protocol.TaskHubDraftPreview, val *protocol.TaskHubDraftValidation) {
	if preview != nil {
		job.Summary = preview.Summary
		job.BotCount = len(preview.Bots)
		job.TaskTypeCount = len(preview.TaskTypes)
		if preview.TaskGroup != nil {
			job.TaskCount = len(preview.TaskGroup.Tasks)
		} else if preview.Task != nil {
			job.TaskCount = 1
		} else {
			job.TaskCount = 0
		}
	}
	if val != nil {
		valid := val.Valid
		job.ValidationValid = &valid
		job.ErrorCount = len(val.Errors)
		job.WarningCount = len(val.Warnings)
	}
}

func (m *Manager) emitDraftJobEvent(job protocol.TaskHubDraftJob, removed bool) {
	light := cloneTaskHubDraftJob(job, false)
	m.emitEvent(protocol.EventTaskHubDraftJobUpdated, protocol.TaskHubDraftJobEvent{
		MachineID: m.currentConfig().MachineID,
		Job:       light,
		Removed:   removed,
	})
}

// cloneTaskHubDraftJob returns an isolated copy of job. When includeFull is false,
// large Preview and Validation payloads are omitted to keep list/event frames lightweight.
func cloneTaskHubDraftJob(job protocol.TaskHubDraftJob, includeFull bool) protocol.TaskHubDraftJob {
	cp := job
	if job.ValidationValid != nil {
		v := *job.ValidationValid
		cp.ValidationValid = &v
	}
	if job.ApplyResult != nil {
		ar := *job.ApplyResult
		ar.WrittenTaskTypes = append([]string(nil), job.ApplyResult.WrittenTaskTypes...)
		ar.CreatedBotIDs = append([]string(nil), job.ApplyResult.CreatedBotIDs...)
		ar.TrustedBotIDs = append([]string(nil), job.ApplyResult.TrustedBotIDs...)
		ar.CreatedTaskIDs = append([]string(nil), job.ApplyResult.CreatedTaskIDs...)
		cp.ApplyResult = &ar
	}
	if !includeFull {
		cp.Preview = nil
		cp.Validation = nil
		return cp
	}
	if job.Preview != nil {
		if b, err := json.Marshal(job.Preview); err == nil {
			var p protocol.TaskHubDraftPreview
			if json.Unmarshal(b, &p) == nil {
				cp.Preview = &p
			}
		}
	}
	if job.Validation != nil {
		if b, err := json.Marshal(job.Validation); err == nil {
			var v protocol.TaskHubDraftValidation
			if json.Unmarshal(b, &v) == nil {
				cp.Validation = &v
			}
		}
	}
	return cp
}
