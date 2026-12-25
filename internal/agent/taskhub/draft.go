package taskhub

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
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

type draftTurnResult struct {
	err error
}

type draftSessionState struct {
	doneCh              chan draftTurnResult
	handledInteractions map[string]struct{}
	autoDenyCount       int
	aborted             bool
}

type taskHubDraftJobRecord struct {
	job        protocol.TaskHubDraftJob
	cancel     context.CancelFunc
	sessionKey runtime.SessionKey
}

func buildTaskHubInternalRoots(globalDir string) []string {
	globalDir = strings.TrimSpace(globalDir)
	if globalDir == "" {
		return nil
	}
	cleanGlobal := filepath.Clean(globalDir)
	roots := []string{filepath.Join(cleanGlobal, "taskhub", "_drafts")}
	if eval, err := filepath.EvalSymlinks(cleanGlobal); err == nil {
		resolved := filepath.Clean(eval)
		if resolved != cleanGlobal {
			roots = append(roots, filepath.Join(resolved, "taskhub", "_drafts"))
		}
	}
	return roots
}

func isPathWithin(root, target string) bool {
	if root == "" || target == "" {
		return false
	}
	cleanRoot := filepath.Clean(root)
	cleanTarget := filepath.Clean(target)
	if cleanTarget == cleanRoot {
		return true
	}
	prefix := cleanRoot
	if !strings.HasSuffix(prefix, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(cleanTarget, prefix)
}

// IsInternalPath reports whether projectPath lies inside Hydra's internal TaskHub
// draft scratch directory (<GlobalDir>/taskhub/_drafts).
func (m *Manager) IsInternalPath(projectPath string) bool {
	if m == nil || strings.TrimSpace(projectPath) == "" {
		return false
	}
	roots := m.internalRoots
	if len(roots) == 0 && m.opts.GlobalDir != "" {
		roots = buildTaskHubInternalRoots(m.opts.GlobalDir)
	}
	if len(roots) == 0 {
		return false
	}
	cleanTarget := filepath.Clean(projectPath)
	for _, root := range roots {
		if isPathWithin(root, cleanTarget) {
			return true
		}
	}
	if eval, err := filepath.EvalSymlinks(cleanTarget); err == nil {
		resolved := filepath.Clean(eval)
		if resolved != cleanTarget {
			for _, root := range roots {
				if isPathWithin(root, resolved) {
					return true
				}
			}
		}
	}
	return false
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
	if m.cfg != nil && len(m.cfg.EnabledCLIs) > 0 {
		for _, pref := range []string{"agy", "codex"} {
			for _, c := range m.cfg.EnabledCLIs {
				if strings.TrimSpace(c) == pref {
					return pref
				}
			}
		}
		for _, c := range m.cfg.EnabledCLIs {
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
	if m.cfg != nil && len(m.cfg.EnabledCLIs) > 0 {
		allowed := false
		for _, c := range m.cfg.EnabledCLIs {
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
		MachineID:   m.cfg.MachineID,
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
		MachineID: m.cfg.MachineID,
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
		MachineID: m.cfg.MachineID,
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
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task hub is shutting down"}
	}
	if m.isReadOnly() {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only mode"}
	}
	rec, ok := m.draftJobs[jobID]
	if !ok {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("draft job %q not found", jobID)}
	}
	if rec.job.Status == protocol.TaskHubDraftStatusQueued || rec.job.Status == protocol.TaskHubDraftStatusRunning || rec.job.Phase == protocol.TaskHubDraftPhaseApplying {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: fmt.Sprintf("draft job %q is currently active (%s)", jobID, rec.job.Status)}
	}
	if rec.job.AppliedAt > 0 {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "draft already applied"}
	}
	if m.draftActiveCount+len(m.draftQueue) >= maxConcurrentDraftJobs+maxQueuedDraftJobs {
		m.mu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrSessionBusy,
			Message: fmt.Sprintf("draft queue is full (max %d active + %d queued)", maxConcurrentDraftJobs, maxQueuedDraftJobs),
		}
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
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task hub is shutting down"}
	}
	if m.isReadOnly() {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only mode"}
	}
	rec, ok = m.draftJobs[jobID]
	if !ok {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("draft job %q not found", jobID)}
	}
	if rec.job.Status == protocol.TaskHubDraftStatusQueued || rec.job.Status == protocol.TaskHubDraftStatusRunning || rec.job.Phase == protocol.TaskHubDraftPhaseApplying {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: fmt.Sprintf("draft job %q is currently active (%s)", jobID, rec.job.Status)}
	}
	if rec.job.AppliedAt > 0 {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "draft already applied"}
	}
	if m.draftActiveCount+len(m.draftQueue) >= maxConcurrentDraftJobs+maxQueuedDraftJobs {
		m.mu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrSessionBusy,
			Message: fmt.Sprintf("draft queue is full (max %d active + %d queued)", maxConcurrentDraftJobs, maxQueuedDraftJobs),
		}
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

func (m *Manager) ensureDraftScratchDir() (string, error) {
	if strings.TrimSpace(m.opts.GlobalDir) == "" {
		return "", fmt.Errorf("global dir is not configured")
	}
	if err := os.MkdirAll(m.opts.GlobalDir, 0o700); err != nil {
		return "", fmt.Errorf("create global dir: %w", err)
	}
	resolvedGlobal, err := filepath.EvalSymlinks(m.opts.GlobalDir)
	if err != nil {
		return "", fmt.Errorf("resolve global dir: %w", err)
	}
	cur := filepath.Clean(resolvedGlobal)
	for _, part := range []string{"taskhub", "_drafts"} {
		cur = filepath.Join(cur, part)
		if info, lErr := os.Lstat(cur); lErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return "", fmt.Errorf("symlink not permitted in draft scratch dir %q", cur)
			}
			if !info.IsDir() {
				return "", fmt.Errorf("expected directory at draft scratch path %q", cur)
			}
		} else if os.IsNotExist(lErr) {
			if mkErr := os.Mkdir(cur, 0o700); mkErr != nil {
				if !os.IsExist(mkErr) {
					return "", fmt.Errorf("create draft scratch dir %q: %w", cur, mkErr)
				}
				info2, lErr2 := os.Lstat(cur)
				if lErr2 != nil {
					return "", fmt.Errorf("stat draft scratch dir %q: %w", cur, lErr2)
				}
				if info2.Mode()&os.ModeSymlink != 0 {
					return "", fmt.Errorf("symlink not permitted in draft scratch dir %q", cur)
				}
				if !info2.IsDir() {
					return "", fmt.Errorf("expected directory at draft scratch path %q", cur)
				}
			}
		} else {
			return "", fmt.Errorf("stat draft scratch dir %q: %w", cur, lErr)
		}
	}
	return cur, nil
}

func (m *Manager) beginPendingDraftCreate() {
	m.mu.Lock()
	m.pendingDraftCreates++
	m.mu.Unlock()
}

func (m *Manager) endPendingDraftCreate() {
	m.mu.Lock()
	m.endPendingDraftCreateLocked()
	m.mu.Unlock()
}

func (m *Manager) endPendingDraftCreateLocked() {
	if m.pendingDraftCreates > 0 {
		m.pendingDraftCreates--
	}
	if m.pendingDraftCreates == 0 {
		clear(m.earlyDraftTurnFinish)
		clear(m.earlyDraftInteract)
		clear(m.earlyDraftPermDec)
	}
}

func (m *Manager) executeHeadlessDraftSession(ctx context.Context, jobID string, attempt int, req protocol.StartTaskHubDraftRequest) (string, error) {
	draftDir, err := m.ensureDraftScratchDir()
	if err != nil {
		return "", err
	}
	promptText, err := m.buildTaskHubDraftPrompt(req)
	if err != nil {
		return "", err
	}

	perm := protocol.PermissionModeReadOnly
	patch := runtime.ConfigPatch{
		PermissionMode:   &perm,
		ToolApprovalMode: runtime.ToolApprovalDeny,
		UseBotBroker:     true,
	}
	if req.Model != "" {
		model := req.Model
		patch.Model = &model
	}
	if req.Effort != "" {
		effort := req.Effort
		patch.Effort = &effort
	}

	if !m.updateDraftJobPhase(jobID, attempt, protocol.TaskHubDraftPhaseGenerating, "Generating structured blueprint") {
		return "", context.Canceled
	}

	m.beginPendingDraftCreate()
	creatingDraft := true
	defer func() {
		if creatingDraft {
			m.endPendingDraftCreate()
		}
	}()

	sessionID, _, rpcErr := m.rt.CreateSession(ctx, req.CLI, draftDir, runtime.PromptInput{Text: promptText}, patch)
	if rpcErr != nil {
		return "", fmt.Errorf("start draft session: %s", rpcErr.Message)
	}

	key := runtime.SessionKey{AgentType: req.CLI, SessionID: sessionID}
	doneCh := make(chan draftTurnResult, 1)
	var earlyItems []protocol.PendingInteraction
	var earlyPermDecs []runtime.PermissionDecision

	m.mu.Lock()
	m.knownDraftSessions[key] = struct{}{}
	if rec, ok := m.draftJobs[jobID]; ok && rec.job.Attempt == attempt {
		rec.sessionKey = key
	}
	if earlyErr, ok := m.earlyDraftTurnFinish[key]; ok {
		delete(m.earlyDraftTurnFinish, key)
		delete(m.earlyDraftInteract, key)
		delete(m.earlyDraftPermDec, key)
		doneCh <- draftTurnResult{err: earlyErr}
	} else {
		m.draftSessions[key] = &draftSessionState{
			doneCh:              doneCh,
			handledInteractions: make(map[string]struct{}),
		}
		if items, ok := m.earlyDraftInteract[key]; ok {
			earlyItems = append([]protocol.PendingInteraction(nil), items...)
			delete(m.earlyDraftInteract, key)
		}
		if decs, ok := m.earlyDraftPermDec[key]; ok {
			earlyPermDecs = append([]runtime.PermissionDecision(nil), decs...)
			delete(m.earlyDraftPermDec, key)
		}
	}
	creatingDraft = false
	m.endPendingDraftCreateLocked()
	m.mu.Unlock()

	if m.store != nil {
		_ = m.store.RecordDraftSession(context.Background(), req.CLI, sessionID)
	}

	for _, dec := range earlyPermDecs {
		m.handleDraftPermissionDecision(key, dec)
	}
	for _, item := range earlyItems {
		m.dispatchDraftInteraction(key, item)
	}
	if lister, ok := m.rt.(PendingInteractionLister); ok && lister != nil {
		for _, item := range lister.PendingInteractions(req.CLI, sessionID) {
			m.dispatchDraftInteraction(key, item)
		}
	}

	defer func() {
		m.mu.Lock()
		delete(m.draftSessions, key)
		delete(m.earlyDraftInteract, key)
		delete(m.earlyDraftPermDec, key)
		m.mu.Unlock()
		m.rt.CloseSession(context.Background(), req.CLI, sessionID)
	}()

	select {
	case res := <-doneCh:
		if res.err != nil {
			return "", fmt.Errorf("draft turn failed: %w", res.err)
		}
	case <-ctx.Done():
		_ = m.rt.CancelTurn(context.Background(), req.CLI, sessionID)
		return "", ctx.Err()
	}

	rawText := ""
	if reader, ok := m.rt.(DraftOutputReader); ok && reader != nil {
		rawText = strings.TrimSpace(reader.LastCompletedMarkdown(req.CLI, sessionID))
		if rawText == "" {
			live, liveErr := reader.GetSessionLiveState(ctx, req.CLI, sessionID, draftDir, false)
			if liveErr != nil {
				return "", fmt.Errorf("read draft output: %s", liveErr.Message)
			}
			rawText = extractDraftLiveStateText(live)
		}
	}
	if strings.TrimSpace(rawText) == "" {
		return "", fmt.Errorf("AI draft returned empty output")
	}
	return rawText, nil
}

func extractDraftLiveStateText(live *protocol.SessionLiveState) string {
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

// --- Headless PR #185 Draft Interaction & Circuit-Breaker Guards ---

func (m *Manager) dispatchDraftInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	m.wg.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.wg.Done()
		m.handleDraftInteraction(key, item)
	}()
}

func (m *Manager) recordDraftAudit(status, detail string) {
	if m.guard != nil {
		m.guard.RecordAudit("taskhub_draft_interaction", status, detail)
	}
}

func (m *Manager) abortDraftSession(key runtime.SessionKey, doneCh chan draftTurnResult, err error) {
	select {
	case doneCh <- draftTurnResult{err: err}:
	default:
	}
	if m.rt != nil {
		_ = m.rt.CancelTurn(context.Background(), key.AgentType, key.SessionID)
	}
}

func (m *Manager) handleDraftInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	interactionID := strings.TrimSpace(item.InteractionID)
	m.mu.Lock()
	ds, ok := m.draftSessions[key]
	if !ok || ds == nil || ds.aborted {
		m.mu.Unlock()
		return
	}
	if interactionID != "" {
		if _, seen := ds.handledInteractions[interactionID]; seen {
			m.mu.Unlock()
			return
		}
		ds.handledInteractions[interactionID] = struct{}{}
	}
	rejectOpt := pickDraftRejectOption(key.AgentType, item)
	if rejectOpt == "" {
		ds.aborted = true
		delete(m.draftSessions, key)
		doneCh := ds.doneCh
		m.mu.Unlock()
		reason := "no_reject_option"
		if strings.EqualFold(strings.TrimSpace(item.Kind), "question") {
			reason = "interactive_question"
		}
		m.recordDraftAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s kind=%s title=%q reason=%s", key.AgentType, key.SessionID, interactionID, item.Kind, strings.TrimSpace(item.Title), reason))
		m.abortDraftSession(key, doneCh, fmt.Errorf("headless draft aborted: runtime requested non-deniable %s (%q)", reason, strings.TrimSpace(item.Title)))
		return
	}
	ds.autoDenyCount++
	denyCount := ds.autoDenyCount
	if denyCount > maxDraftAutoDenies {
		ds.aborted = true
		delete(m.draftSessions, key)
		doneCh := ds.doneCh
		m.mu.Unlock()
		m.recordDraftAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s title=%q reason=auto_deny_limit count=%d", key.AgentType, key.SessionID, interactionID, strings.TrimSpace(item.Title), denyCount))
		m.abortDraftSession(key, doneCh, fmt.Errorf("headless draft aborted: model repeatedly attempted restricted tool calls (%d auto-denied)", denyCount))
		return
	}
	doneCh := ds.doneCh
	m.mu.Unlock()

	m.recordDraftAudit("auto_denied", fmt.Sprintf("agent=%s session=%s interaction=%s option=%s title=%q reason=headless_non_interactive count=%d", key.AgentType, key.SessionID, interactionID, rejectOpt, strings.TrimSpace(item.Title), denyCount))

	respCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rpcErr := m.rt.RespondInteraction(respCtx, key.AgentType, key.SessionID, runtime.InteractionResponse{
		InteractionID: interactionID,
		Decision:      rejectOpt,
	})
	if rpcErr != nil && rpcErr.Code != protocol.ErrNotFound {
		m.mu.Lock()
		shouldAbort := false
		if cur, still := m.draftSessions[key]; still && cur == ds && !cur.aborted {
			cur.aborted = true
			delete(m.draftSessions, key)
			shouldAbort = true
		}
		m.mu.Unlock()
		if shouldAbort {
			m.recordDraftAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s option=%s reason=respond_failed err=%q", key.AgentType, key.SessionID, interactionID, rejectOpt, rpcErr.Message))
			m.abortDraftSession(key, doneCh, fmt.Errorf("headless draft aborted: failed to auto-deny tool approval (%s): %s", rpcErr.Code, rpcErr.Message))
		}
	}
}

func (m *Manager) handleDraftPermissionDecision(key runtime.SessionKey, dec runtime.PermissionDecision) {
	m.mu.Lock()
	ds, isDraft := m.draftSessions[key]
	if !isDraft || ds == nil || ds.aborted {
		m.mu.Unlock()
		return
	}
	var abortErr error
	var auditDetail string
	var auditAutoDenied string
	switch {
	case dec.Verdict == "auto_denied" && dec.Reason == "headless_non_interactive":
		ds.autoDenyCount++
		if ds.autoDenyCount > maxDraftAutoDenies {
			ds.aborted = true
			delete(m.draftSessions, key)
			abortErr = fmt.Errorf("headless draft aborted: model repeatedly attempted restricted tool calls (%d auto-denied)", ds.autoDenyCount)
			auditDetail = fmt.Sprintf("agent=%s session=%s tool=%q reason=auto_deny_limit count=%d", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), ds.autoDenyCount)
		} else {
			auditAutoDenied = fmt.Sprintf("agent=%s session=%s tool=%q option=%s reason=headless_non_interactive count=%d", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), dec.OptionID, ds.autoDenyCount)
		}
	case dec.Verdict == "cancelled" && (dec.Reason == "headless_no_reject_option" || dec.Reason == "headless_interactive_question"):
		ds.aborted = true
		delete(m.draftSessions, key)
		abortErr = fmt.Errorf("headless draft aborted: runtime requested non-deniable interaction (%s: %q)", dec.Reason, strings.TrimSpace(dec.ToolTitle))
		auditDetail = fmt.Sprintf("agent=%s session=%s tool=%q reason=%s", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), dec.Reason)
	}
	doneCh := ds.doneCh
	shuttingDown := m.shuttingDown
	if abortErr != nil && !shuttingDown {
		m.wg.Add(1)
	}
	m.mu.Unlock()

	if auditAutoDenied != "" {
		m.recordDraftAudit("auto_denied", auditAutoDenied)
	}
	if abortErr == nil {
		return
	}
	m.recordDraftAudit("aborted", auditDetail)
	if shuttingDown {
		select {
		case doneCh <- draftTurnResult{err: abortErr}:
		default:
		}
		return
	}
	go func() {
		defer m.wg.Done()
		m.abortDraftSession(key, doneCh, abortErr)
	}()
}

func pickDraftRejectOption(agentType string, item protocol.PendingInteraction) string {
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

// --- Prompt Construction & JSON Parsing ---

func (m *Manager) buildTaskHubDraftPrompt(req protocol.StartTaskHubDraftRequest) (string, error) {
	reg, err := m.loadRegistryForScope(req.ScopeRoot)
	if err != nil {
		return "", fmt.Errorf("load scope registry: %w", err)
	}
	scopeLabel := "Global"
	if req.ScopeRoot != "" {
		scopeLabel = filepath.Base(req.ScopeRoot)
	}
	schema := BotSchema()

	type promptTypeInfo struct {
		Name        string                   `json:"name"`
		Description string                   `json:"description,omitempty"`
		Fields      map[string]TaskFieldSpec `json:"fields,omitempty"`
	}
	typeNames := make([]string, 0, len(reg.TaskTypes))
	for name := range reg.TaskTypes {
		typeNames = append(typeNames, name)
	}
	sort.Strings(typeNames)
	existingTypes := make([]promptTypeInfo, 0, len(typeNames))
	for _, name := range typeNames {
		ts := reg.TaskTypes[name]
		existingTypes = append(existingTypes, promptTypeInfo{
			Name:        ts.Name,
			Description: ts.Description,
			Fields:      ts.Fields,
		})
	}

	type promptBotInfo struct {
		ID      string   `json:"id"`
		Name    string   `json:"name"`
		Accepts []string `json:"accepts"`
		Emits   []string `json:"emits,omitempty"`
	}
	botIDs := make([]string, 0, len(reg.Bots))
	for id := range reg.Bots {
		botIDs = append(botIDs, id)
	}
	sort.Strings(botIDs)
	existingBots := make([]promptBotInfo, 0, len(botIDs))
	for _, id := range botIDs {
		b := reg.Bots[id]
		existingBots = append(existingBots, promptBotInfo{
			ID:      b.ID,
			Name:    b.Name,
			Accepts: b.Accepts,
			Emits:   b.Emits,
		})
	}

	type cliPolicyHint struct {
		CLI             string   `json:"cli"`
		AllowFullAccess bool     `json:"allow_full_access"`
		AllowedModels   []string `json:"allowed_models,omitempty"`
	}
	var cliHints []cliPolicyHint
	if m.cfg != nil {
		for _, c := range m.cfg.EnabledCLIs {
			c = strings.TrimSpace(c)
			if c == "" {
				continue
			}
			pol := m.cfg.CLIPolicies[c]
			cliHints = append(cliHints, cliPolicyHint{
				CLI:             c,
				AllowFullAccess: pol.AllowFullAccess,
				AllowedModels:   pol.AllowedModels,
			})
		}
	}

	wsModes := make([]string, 0, len(schema.WorkspaceModes))
	for _, entry := range schema.WorkspaceModes {
		if req.ScopeRoot != "" && !reg.IsGitRepo && entry.RequiresGit {
			continue
		}
		wsModes = append(wsModes, entry.Name)
	}
	permModes := make([]string, 0, len(schema.CLIPermissions))
	for _, entry := range schema.CLIPermissions {
		permModes = append(permModes, entry.Name)
	}

	contextObj := map[string]any{
		"mode":                req.Mode,
		"scope_name":          scopeLabel,
		"is_global_scope":     req.ScopeRoot == "",
		"is_git_repo":         reg.IsGitRepo,
		"default_cli":         req.CLI,
		"default_model":       req.Model,
		"default_effort":      req.Effort,
		"available_clis":      cliHints,
		"allowed_workspace":   wsModes,
		"allowed_permissions": permModes,
		"existing_task_types": existingTypes,
		"existing_bots":       existingBots,
	}
	ctxJSON, _ := json.MarshalIndent(contextObj, "", "  ")

	var modeInstructions string
	switch req.Mode {
	case protocol.TaskHubDraftModeTask:
		modeInstructions = `Mode "task" rules:
- Output either "task" (single task) OR "task_group" (multi-task DAG), NEVER both.
- Do NOT include "bots" or "task_types" (omit them or leave empty).
- Every task "type" MUST exist in existing_task_types (and must NEVER be "finish").
- Provide all required fields for each task type.
- For "task_group", assign unique "ref_id" slugs to tasks and use "depends_on" to form an acyclic DAG.`
	case protocol.TaskHubDraftModeBot:
		modeInstructions = `Mode "bot" rules:
- Output exactly 1 bot in "bots" and any new custom "task_types" it needs (up to 16).
- Do NOT include "task" or "task_group".
- Never redefine "finish" or "general.task", and never conflict with existing_bots IDs or alter existing_task_types definitions.
- Include thorough, practical markdown in "soul_md".`
	case protocol.TaskHubDraftModeWorkflow:
		modeInstructions = `Mode "workflow" rules:
- Output 1 to 8 bots in "bots" connected via accepts -> emits, plus any new "task_types" (up to 16).
- Optionally include a kickoff "task" OR "task_group" (mutually exclusive) to launch the workflow.
- If any bots form an emits -> accepts cycle, EVERY bot in the cycle MUST set budget.max_hops > 0.
- Never redefine "finish" or "general.task", and never conflict with existing_bots IDs or alter existing_task_types definitions.`
	}

	gitConstraint := ""
	if req.ScopeRoot != "" && !reg.IsGitRepo {
		gitConstraint = "\n- Target scope is NOT a Git repository: NEVER use workspace.mode = \"worktree\", \"inherit_worktree\", or \"branch_worktree\"."
	}

	return fmt.Sprintf(`You are drafting a Hydra Task Hub %q blueprint from the Owner's description.
IMPORTANT EXECUTION CONSTRAINTS (headless non-interactive mode):
- This is a pure text JSON generation step. Do NOT call any tools, do NOT execute any shell commands, do NOT read or list local files or directories, and do NOT ask interactive questions.
- Return ONLY a single valid JSON object matching the schema below (no surrounding prose outside JSON).%s
- For any CLI with allow_full_access=false, NEVER set permissions.cli_permission="full-access" or privileged agent_mode.
- Limits: bots <= %d, task_types <= %d, task_group.tasks <= %d, gates per bot <= %d (timeout_sec in [0, %d]), triggers per bot <= %d.

%s

Sanitized scope metadata:
%s

Expected JSON schema:
{
  "summary": "Concise human-readable summary of this blueprint",
  "task_types": [
    {
      "name": "domain.action",
      "description": "What this task type represents",
      "fields": {
        "field_name": { "type": "string|number|boolean|enum|path|string[]", "required": true, "default": "...", "values": ["..."], "description": "..." }
      }
    }
  ],
  "bots": [
    {
      "id": "lowercase-slug",
      "name": "Display Name",
      "description": "One-sentence role summary",
      "accepts": ["domain.action"],
      "emits": ["finish"],
      "runtime": { "cli": %q, "model": %q, "effort": %q, "timeout_sec": 1800 },
      "workspace": { "mode": "readonly|none|worktree|inherit_worktree|branch_worktree|direct" },
      "permissions": { "cli_permission": "read-only|default|workspace-write|full-access", "emit_tasks": true, "notify_owner": true, "approval_on_start": false, "approval_on_complete": false },
      "gates": [{ "name": "tests", "cmd": "go test ./...", "timeout_sec": 300 }],
      "triggers": [{ "id": "daily", "schedule": "0 9 * * 1-5", "task_type": "domain.action", "title": "Daily check" }],
      "budget": { "max_concurrency": 1, "max_retries": 1, "retry_strategy": "resume", "max_hops": 4 },
      "soul_md": "# Bot Name\n\nDetailed operational instructions...",
      "memory_md": "# Bot Memory\n\nInitial notes..."
    }
  ],
  "task": {
    "type": "general.task",
    "title": "Task title",
    "target_bot_id": "",
    "fields": {},
    "body_md": "Detailed markdown instructions"
  },
  "task_group": {
    "title": "Group title",
    "description": "Group description",
    "context": {},
    "bot_limits": {},
    "tasks": [
      { "ref_id": "step-1", "type": "general.task", "title": "First step", "fields": {}, "body_md": "...", "depends_on": [], "depends_mode": "task" }
    ]
  }
}

Owner request:
%s`,
		req.Mode,
		gitConstraint,
		maxDraftBots, maxDraftTaskTypes, maxDraftGroupTasks, maxDraftBotGates, maxDraftGateTimeoutSec, maxDraftBotTriggers,
		modeInstructions,
		string(ctxJSON),
		req.CLI, req.Model, req.Effort,
		req.Prompt,
	), nil
}

func stripOuterMarkdownFence(s string) (string, bool) {
	trimmed := strings.TrimSpace(s)
	if !strings.HasPrefix(trimmed, "```") {
		return "", false
	}
	nl := strings.IndexByte(trimmed, '\n')
	if nl < 0 {
		return "", false
	}
	rest := trimmed[nl+1:]
	endIdx := strings.LastIndex(rest, "```")
	if endIdx < 0 {
		return "", false
	}
	// Only treat as outer fence if nothing non-whitespace follows the closing fence.
	if strings.TrimSpace(rest[endIdx+3:]) != "" {
		return "", false
	}
	return strings.TrimSpace(rest[:endIdx]), true
}

func parseTaskHubDraftOutput(raw, mode, defaultCLI, defaultModel, defaultEffort string) (*protocol.TaskHubDraftPreview, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("AI draft returned empty output")
	}

	var preview protocol.TaskHubDraftPreview
	var lastErr error
	candidates := []string{trimmed}
	if inner, ok := stripOuterMarkdownFence(trimmed); ok && inner != "" {
		candidates = append(candidates, inner)
	}
	if start := strings.Index(trimmed, "{"); start >= 0 {
		if end := strings.LastIndex(trimmed, "}"); end > start {
			span := strings.TrimSpace(trimmed[start : end+1])
			if span != "" && span != trimmed {
				candidates = append(candidates, span)
			}
		}
	}

	parsed := false
	for _, cand := range candidates {
		if err := json.Unmarshal([]byte(cand), &preview); err == nil {
			parsed = true
			break
		} else {
			lastErr = err
		}
	}
	if !parsed {
		return nil, fmt.Errorf("parse AI draft JSON: %w", lastErr)
	}
	preview.Summary = strings.TrimSpace(preview.Summary)
	if preview.Summary == "" {
		preview.Summary = fmt.Sprintf("AI-drafted %s blueprint", mode)
	}

	for i := range preview.TaskTypes {
		preview.TaskTypes[i].Name = strings.TrimSpace(preview.TaskTypes[i].Name)
		preview.TaskTypes[i].Description = strings.TrimSpace(preview.TaskTypes[i].Description)
	}
	for i := range preview.Bots {
		b := &preview.Bots[i]
		b.ID = strings.ToLower(strings.TrimSpace(b.ID))
		b.Name = strings.TrimSpace(b.Name)
		if b.Name == "" {
			b.Name = b.ID
		}
		b.Description = strings.TrimSpace(b.Description)
		for j := range b.Accepts {
			b.Accepts[j] = strings.TrimSpace(b.Accepts[j])
		}
		for j := range b.Emits {
			b.Emits[j] = strings.TrimSpace(b.Emits[j])
		}
		b.Runtime.CLI = strings.TrimSpace(b.Runtime.CLI)
		b.Runtime.Model = strings.TrimSpace(b.Runtime.Model)
		b.Runtime.Effort = strings.TrimSpace(b.Runtime.Effort)
		b.Runtime.AgentMode = strings.TrimSpace(b.Runtime.AgentMode)
		if b.Runtime.CLI == "" {
			b.Runtime.CLI = defaultCLI
			if b.Runtime.Model == "" {
				b.Runtime.Model = defaultModel
			}
			if b.Runtime.Effort == "" {
				b.Runtime.Effort = defaultEffort
			}
		}
		b.Workspace.Mode = strings.TrimSpace(b.Workspace.Mode)
		if b.Workspace.Mode == "" {
			b.Workspace.Mode = WorkspaceReadOnly
		}
		b.Permissions.CLIPermission = strings.TrimSpace(b.Permissions.CLIPermission)
		if b.Permissions.CLIPermission == "" {
			b.Permissions.CLIPermission = CLIPermDefault
		}
		b.SoulMD = strings.TrimSpace(b.SoulMD)
		b.MemoryMD = strings.TrimSpace(b.MemoryMD)
	}
	if preview.Task != nil {
		normalizeDraftTaskItem(preview.Task)
	}
	if preview.TaskGroup != nil {
		preview.TaskGroup.Title = strings.TrimSpace(preview.TaskGroup.Title)
		preview.TaskGroup.Description = strings.TrimSpace(preview.TaskGroup.Description)
		for i := range preview.TaskGroup.Tasks {
			normalizeDraftTaskItem(&preview.TaskGroup.Tasks[i])
		}
	}
	return &preview, nil
}

func normalizeDraftTaskItem(item *protocol.DraftTaskItemSpec) {
	item.RefID = strings.TrimSpace(item.RefID)
	item.Type = strings.TrimSpace(item.Type)
	item.Title = strings.TrimSpace(item.Title)
	item.TargetBotID = strings.TrimSpace(item.TargetBotID)
	item.DependsMode = strings.TrimSpace(item.DependsMode)
	for i := range item.DependsOn {
		item.DependsOn[i] = strings.TrimSpace(item.DependsOn[i])
	}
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
		MachineID: m.cfg.MachineID,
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
