package taskhub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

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
		if orch.IsPathWithin(root, cleanTarget) {
			return true
		}
	}
	if eval, err := filepath.EvalSymlinks(cleanTarget); err == nil {
		resolved := filepath.Clean(eval)
		if resolved != cleanTarget {
			for _, root := range roots {
				if orch.IsPathWithin(root, resolved) {
					return true
				}
			}
		}
	}
	return false
}

func (m *Manager) ensureDraftScratchDir() (string, error) {
	return orch.EnsureSubdirNoSymlink(m.opts.GlobalDir, "taskhub", "_drafts")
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
	if !m.updateDraftJobPhase(jobID, attempt, protocol.TaskHubDraftPhaseGenerating, "Generating structured blueprint") {
		return "", context.Canceled
	}

	rawText, err := m.draftRunner.Run(ctx, orch.RunDraftInput{
		CLI:        req.CLI,
		Model:      req.Model,
		Effort:     req.Effort,
		WorkDir:    draftDir,
		PromptText: promptText,
		OnCreated: func(key runtime.SessionKey) {
			m.mu.Lock()
			if rec, ok := m.draftJobs[jobID]; ok && rec.job.Attempt == attempt {
				rec.sessionKey = key
			}
			m.mu.Unlock()
			if m.store != nil {
				_ = m.store.RecordDraftSession(context.Background(), key.AgentType, key.SessionID)
			}
		},
	})
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(rawText) == "" {
		return "", fmt.Errorf("AI draft returned empty output")
	}
	return rawText, nil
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

// topologicalOrderDraftTasks computes a deterministic topological ordering of intra-group tasks
// using Kahn's algorithm. Returns an error if a cycle exists among local ref_id dependencies.
func topologicalOrderDraftTasks(tasks []protocol.DraftTaskItemSpec) ([]int, error) {
	n := len(tasks)
	if n == 0 {
		return nil, nil
	}
	refToIdx := make(map[string]int, n)
	for i, t := range tasks {
		if t.RefID != "" {
			if _, exists := refToIdx[t.RefID]; !exists {
				refToIdx[t.RefID] = i
			}
		}
	}
	adj := make([][]int, n)
	inDegree := make([]int, n)
	for i, t := range tasks {
		seenDep := make(map[int]bool)
		for _, dep := range t.DependsOn {
			depIdx, ok := refToIdx[dep]
			if !ok {
				continue
			}
			if depIdx == i {
				return nil, fmt.Errorf("task_group contains self-dependency on ref_id %q", dep)
			}
			if !seenDep[depIdx] {
				seenDep[depIdx] = true
				adj[depIdx] = append(adj[depIdx], i)
				inDegree[i]++
			}
		}
	}

	var queue []int
	for i := 0; i < n; i++ {
		if inDegree[i] == 0 {
			queue = append(queue, i)
		}
	}
	order := make([]int, 0, n)
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		order = append(order, cur)
		for _, nxt := range adj[cur] {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
		sort.Ints(queue)
	}
	if len(order) != n {
		return nil, fmt.Errorf("task_group contains cyclic depends_on dependencies")
	}
	return order, nil
}
