package taskhub

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) notifyChainDependentsBlocked(ctx context.Context, task Task, terminalReason string) {
	if task.RootID == "" || task.Superseded {
		return
	}
	deps, err := m.store.ListReadyChainDependentsByRoot(ctx, task.RootID)
	if err != nil || len(deps) == 0 {
		return
	}
	for _, depTask := range deps {
		ev, evErr := m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  depTask.ID,
			Kind:    "lifecycle",
			Summary: fmt.Sprintf("Blocked: upstream chain task %s (%s) ended %s; retry upstream or cancel this task", task.ID, task.Type, terminalReason),
			Detail:  map[string]any{"blocking_task_id": task.ID, "blocking_root_id": task.RootID, "reason": terminalReason},
		})
		if evErr == nil && ev != nil {
			m.emitEvent(protocol.EventTaskEventAppended, ev)
		}
	}
}

func (m *Manager) startRunTimeoutWatchdog(runCtx context.Context, task Task, run TaskRun, bot BotSpec, rc *RunTokenContext, timeoutSec int) {
	m.mu.Lock()
	if m.shuttingDown || m.runsByID[run.ID] != rc || rc.State != runStateActive {
		m.mu.Unlock()
		return
	}
	rc.WatchdogTask = task
	rc.WatchdogRun = run
	rc.WatchdogBot = bot
	if timeoutSec > 0 && rc.TimeoutSec == 0 {
		rc.TimeoutSec = timeoutSec
	}
	if rc.WatchdogGen > 0 {
		m.mu.Unlock()
		return
	}
	rc.WatchdogGen++
	gen := rc.WatchdogGen
	m.wg.Add(1)
	m.mu.Unlock()
	m.spawnWatchdogGoroutine(runCtx, task, run, bot, rc, timeoutSec, gen)
}

func (m *Manager) spawnWatchdogGoroutine(runCtx context.Context, task Task, run TaskRun, bot BotSpec, rc *RunTokenContext, timeoutSec int, gen uint64) {
	go func() {
		defer m.wg.Done()
		<-runCtx.Done()
		if !errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return
		}
		m.mu.Lock()
		active := !m.shuttingDown && m.runsByID[run.ID] == rc && rc.State != runStateClosed && rc.WatchdogGen == gen
		m.mu.Unlock()
		if !active {
			return
		}
		cli, sessID, existed, ok := m.revokeRunInternal(run.ID, false, true)
		if !ok || !existed {
			return
		}
		commitCtx := context.WithoutCancel(m.baseCtx)
		if sessID != "" && m.rt != nil {
			_ = m.rt.CancelTurn(commitCtx, cli, sessID)
			m.rt.CloseSession(commitCtx, cli, sessID)
		}
		m.releaseBranchWorktreeIfClean(commitCtx, task.ID, run.ID)
		_ = m.store.FinishRun(commitCtx, run.ID, RunStatusInterrupted, "run timed out")
		m.finalizeFailedRun(commitCtx, task, run, bot, RunStatusInterrupted, false, fmt.Sprintf("run exceeded timeout (%ds)", timeoutSec))
	}()
}

// pauseRunTimeoutWatchdog suspends the short execution deadline while a Bot run is
// paused in TaskStatusNeedsYou waiting for human interaction approval/input,
// replacing it with the generous HumanWaitTimeout bound (default 24h).
func (m *Manager) pauseRunTimeoutWatchdog(rc *RunTokenContext) {
	if rc == nil {
		return
	}
	m.mu.Lock()
	if m.shuttingDown || m.runsByID[rc.RunID] != rc || rc.State != runStateActive || rc.WatchdogPaused {
		m.mu.Unlock()
		return
	}
	var rem time.Duration
	if rc.DeadlineUnix > 0 {
		rem = time.Duration(rc.DeadlineUnix-m.nowFunc().Unix()) * time.Second
		if rem <= 0 {
			rem = 30 * time.Second
		}
	} else if rc.TimeoutSec > 0 {
		rem = time.Duration(rc.TimeoutSec) * time.Second
	}
	oldCancel := rc.CancelTimeout
	rc.WatchdogPaused = true
	rc.WatchdogRemaining = rem
	rc.WatchdogGen++
	gen := rc.WatchdogGen
	waitTimeout := m.opts.HumanWaitTimeout
	if waitTimeout <= 0 {
		waitTimeout = defaultHumanWaitTimeout
	}
	waitCtx, waitCancel := context.WithTimeout(m.baseCtx, waitTimeout)
	rc.CancelTimeout = waitCancel
	task := rc.WatchdogTask
	run := rc.WatchdogRun
	bot := rc.WatchdogBot
	hasMeta := run.ID != ""
	if hasMeta {
		m.wg.Add(1)
	}
	m.mu.Unlock()

	if oldCancel != nil {
		oldCancel()
	}
	if hasMeta {
		m.spawnWatchdogGoroutine(waitCtx, task, run, bot, rc, int(waitTimeout.Seconds()), gen)
	}
}

// resumeRunTimeoutWatchdog restores the saved execution timeout after a human
// interaction is resolved and the Bot run returns to TaskStatusRunning.
func (m *Manager) resumeRunTimeoutWatchdog(rc *RunTokenContext) {
	if rc == nil {
		return
	}
	m.mu.Lock()
	if m.shuttingDown || m.runsByID[rc.RunID] != rc || rc.State != runStateActive || !rc.WatchdogPaused {
		m.mu.Unlock()
		return
	}
	oldCancel := rc.CancelTimeout
	rem := rc.WatchdogRemaining
	rc.WatchdogPaused = false
	rc.WatchdogRemaining = 0
	rc.WatchdogGen++
	gen := rc.WatchdogGen
	task := rc.WatchdogTask
	run := rc.WatchdogRun
	bot := rc.WatchdogBot
	timeoutSec := rc.TimeoutSec
	var runCtx context.Context
	var spawn bool
	if rem > 0 && run.ID != "" {
		rc.DeadlineUnix = m.nowFunc().Add(rem).Unix()
		var newCancel context.CancelFunc
		runCtx, newCancel = context.WithTimeout(m.baseCtx, rem)
		rc.CancelTimeout = newCancel
		if timeoutSec <= 0 {
			timeoutSec = int(rem.Seconds())
		}
		m.wg.Add(1)
		spawn = true
	} else {
		rc.CancelTimeout = nil
	}
	m.mu.Unlock()

	if oldCancel != nil {
		oldCancel()
	}
	if spawn {
		m.spawnWatchdogGoroutine(runCtx, task, run, bot, rc, timeoutSec, gen)
	}
}

func (m *Manager) finalizeTaskCompleted(ctx context.Context, taskID, runID, expectedStatus, summary string, deliverables map[string]string) {
	silentCompletion := false
	allowZeroEmit := false
	m.mu.Lock()
	if rc := m.runsByID[runID]; rc != nil {
		silentCompletion = rc.SilentCompletion
		allowZeroEmit = rc.AllowZeroEmit
	}
	m.mu.Unlock()

	m.revokeRunGraceful(runID)
	ok, err := m.store.UpdateTaskResultIfStatus(ctx, taskID, expectedStatus, TaskStatusCompleted, summary, deliverables)
	if err != nil || !ok {
		// Task was concurrently cancelled or transitioned elsewhere; do not overwrite or promote children.
		return
	}
	// Release clean branch_worktree BEFORE FinishRun frees the git-branch lock so the next queued run
	// on the same branch never races with worktree removal.
	m.releaseBranchWorktreeIfClean(ctx, taskID, runID)
	_ = m.store.FinishRun(ctx, runID, RunStatusCompleted, "")
	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  taskID,
		RunID:   runID,
		Kind:    "lifecycle",
		Summary: "Task completed: " + truncateUTF8(summary, 240),
	})

	// Precompute child start-approval flags OUTSIDE SQLite write transaction (no git subprocess inside tx!).
	stagedChildren, _ := m.store.ListStagedChildren(ctx, taskID)
	if allowZeroEmit && len(stagedChildren) == 0 {
		silentCompletion = true
	}
	statusMap := make(map[string]string, len(stagedChildren))
	notifyMap := make(map[string]bool, len(stagedChildren))
	finishSummaryMap := make(map[string]string)
	for _, child := range stagedChildren {
		if child.Type == DefaultTaskTypeFinish {
			finishSummary := ""
			if s, ok := child.Fields["summary"].(string); ok && strings.TrimSpace(s) != "" {
				finishSummary = strings.TrimSpace(s)
			} else if strings.TrimSpace(child.BodyMD) != "" {
				finishSummary = strings.TrimSpace(child.BodyMD)
			} else {
				finishSummary = child.Title
			}
			delivs := map[string]string{}
			if arts, ok := child.Fields["artifacts"].([]any); ok && len(arts) > 0 {
				var lines []string
				for _, a := range arts {
					if s, ok := a.(string); ok && strings.TrimSpace(s) != "" {
						lines = append(lines, strings.TrimSpace(s))
					}
				}
				if len(lines) > 0 {
					delivs["artifacts"] = strings.Join(lines, "\n")
				}
			} else if arts, ok := child.Fields["artifacts"].([]string); ok && len(arts) > 0 {
				delivs["artifacts"] = strings.Join(arts, "\n")
			}
			// Populate assigned_bot_id="human" and summary BEFORE promoting status so readers never see partial state.
			_ = m.store.UpdateTaskHumanDelivery(ctx, child.ID, HumanConsumerID, finishSummary, delivs)
			finishSummaryMap[child.ID] = finishSummary
			requiresAck, _ := child.Fields["requires_ack"].(bool)
			if requiresAck {
				statusMap[child.ID] = TaskStatusNeedsYou
			} else {
				statusMap[child.ID] = TaskStatusCompleted
			}
			notifyMap[child.ID] = true
			continue
		}
		nextSt := TaskStatusReady
		notify := true
		if _, bot, _, err := m.resolveBotForTask(ctx, child.ProjectRoot, child.Type, child.TargetBotID); err == nil && bot != nil {
			if eff, err := ResolveEffectivePolicy(m.currentConfig(), *bot, child.PermissionGrant, child.RuntimeOverride); err == nil {
				notify = eff.NotifyOwner
				if eff.ApprovalOnStart {
					nextSt = TaskStatusPendingApproval
				}
			}
		}
		statusMap[child.ID] = nextSt
		notifyMap[child.ID] = notify
	}

	promoted, _ := m.store.PromoteStagedChildren(ctx, taskID, statusMap)
	for _, ch := range promoted {
		if ch.Type == DefaultTaskTypeFinish {
			finishSummary := finishSummaryMap[ch.ID]
			if finishSummary == "" {
				finishSummary = ch.ResultSummary
			}
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  ch.ID,
				Kind:    "lifecycle",
				Summary: "Delivered final handoff to Human: " + truncateUTF8(finishSummary, 200),
			})
			m.emitTaskUpdated(ch)
			if ch.Status == TaskStatusNeedsYou {
				ask, _ := m.store.CreateAsk(ctx, TaskAsk{
					TaskID:  ch.ID,
					Kind:    AskKindHumanFinish,
					Prompt:  fmt.Sprintf("Final handoff ready for Human: %s", ch.Title),
					Options: []string{"Acknowledge", "Close"},
					Context: map[string]any{"summary": finishSummary},
				})
				if ask != nil {
					m.emitAskOpened(ch, *ask, true)
				}
			}
			continue
		}
		m.emitTaskUpdated(ch)
		if ch.Status == TaskStatusPendingApproval {
			ask, _ := m.store.CreateAsk(ctx, TaskAsk{
				TaskID:  ch.ID,
				Kind:    AskKindApprovalStart,
				Prompt:  fmt.Sprintf("Approve starting downstream task %q (%s)?", ch.Title, ch.Type),
				Options: []string{"Approve", "Cancel"},
			})
			if ask != nil {
				m.emitAskOpened(ch, *ask, notifyMap[ch.ID])
			}
		}
	}

	if updated, err := m.store.GetTask(ctx, taskID); err == nil {
		m.emitTaskUpdated(*updated)
		m.checkRootChainCompletionWithOptions(ctx, updated.RootID, silentCompletion)
	}
	m.triggerSchedule()
}

func (m *Manager) checkRootChainCompletion(ctx context.Context, rootID string) {
	m.checkRootChainCompletionWithOptions(ctx, rootID, false)
}

func (m *Manager) checkRootChainCompletionWithOptions(ctx context.Context, rootID string, forceSilent bool) {
	chain, err := m.store.ListTasksByRoot(ctx, rootID)
	if err != nil || len(chain) == 0 {
		return
	}
	anyFailed := false
	for _, t := range chain {
		if !IsTerminalTaskStatus(t.Status) {
			return
		}
		if t.Status == TaskStatusFailed {
			anyFailed = true
		}
	}
	root := chain[0]
	status := TaskStatusCompleted
	if anyFailed {
		status = TaskStatusFailed
	}

	notify := true
	if forceSilent {
		notify = false
	} else if _, bot, _, err := m.resolveBotForTask(ctx, root.ProjectRoot, root.Type, root.AssignedBotID); err == nil && bot != nil {
		notify = bot.Permissions.Actions.NotifyOwner
	}

	projName := ""
	if root.ProjectRoot != "" {
		projName = filepath.Base(root.ProjectRoot)
	}
	m.emitEvent(protocol.EventTaskChainCompleted, protocol.TaskChainCompletedEvent{
		MachineID:   m.currentConfig().MachineID,
		MachineName: m.currentConfig().MachineName,
		ProjectName: projName,
		RootID:      rootID,
		Title:       root.Title,
		Status:      status,
		TaskCount:   len(chain),
		Notify:      notify,
	})
}

func (m *Manager) failRunAndMaybeRetry(ctx context.Context, task Task, run TaskRun, bot BotSpec, reason string) {
	m.failRunAndMaybeRetryWithStatus(ctx, task, run, bot, RunStatusFailed, true, reason)
}

func (m *Manager) failRunAndMaybeRetryWithStatus(ctx context.Context, task Task, run TaskRun, bot BotSpec, runStatus string, closeSession bool, reason string) {
	willRetry := run.Attempt <= bot.Budget.MaxRetries
	if !willRetry || bot.Budget.EffectiveRetryStrategy() == RetryStrategyFresh {
		closeSession = true
	}
	if _, _, _, ok := m.revokeRunInternal(run.ID, closeSession, true); !ok {
		return
	}
	m.finalizeFailedRun(context.WithoutCancel(ctx), task, run, bot, runStatus, closeSession, reason)
}

func (m *Manager) finalizeFailedRun(ctx context.Context, task Task, run TaskRun, bot BotSpec, runStatus string, releaseCleanBranchWT bool, reason string) {
	willRetry := run.Attempt <= bot.Budget.MaxRetries
	if releaseCleanBranchWT {
		// Release clean branch_worktree BEFORE FinishRun frees the git-branch lock on any
		// non-resumable failure (CreateSession error, retry_strategy=fresh, exhausted retries, etc.).
		if curRun, rErr := m.store.GetRun(ctx, run.ID); rErr == nil && curRun != nil && curRun.Status == RunStatusRunning {
			m.releaseBranchWorktreeIfClean(ctx, task.ID, run.ID)
		}
	}
	_ = m.store.FinishRun(ctx, run.ID, runStatus, reason)
	_ = m.store.CancelStagedChildren(ctx, task.ID)
	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  task.ID,
		RunID:   run.ID,
		Kind:    "error",
		Summary: truncateUTF8(reason, 300),
	})

	if willRetry {
		ok, _ := m.store.UpdateTaskStatusIfNotCancelled(ctx, task.ID, TaskStatusReady, "")
		if ok {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: fmt.Sprintf("Auto-retrying task (attempt %d/%d, strategy=%s)", run.Attempt+1, bot.Budget.MaxRetries+1, bot.Budget.EffectiveRetryStrategy()),
			})
			m.triggerSchedule()
		}
	} else {
		if ok, _ := m.store.UpdateTaskStatusIfNotCancelled(ctx, task.ID, TaskStatusFailed, ""); ok {
			m.notifyChainDependentsBlocked(ctx, task, "failed")
		}
		m.triggerSchedule()
	}
	if updated, err := m.store.GetTask(ctx, task.ID); err == nil {
		m.emitTaskUpdated(*updated)
	}
}

func (m *Manager) abortActiveRun(ctx context.Context, runID, runStatus, reason string) {
	cli, sessID, existed, _ := m.revokeRunInternal(runID, false, false)
	if existed && sessID != "" && m.rt != nil {
		_ = m.rt.CancelTurn(ctx, cli, sessID)
		m.rt.CloseSession(ctx, cli, sessID)
	}
	// Use a non-cancelled context so a mid-RPC caller cancellation cannot leak a clean
	// branch_worktree or leave task_runs stuck in running state.
	cleanupCtx := context.WithoutCancel(ctx)
	// Release clean branch_worktree BEFORE FinishRun frees the git-branch lock.
	m.releaseBranchWorktreeIfClean(cleanupCtx, "", runID)
	_ = m.store.FinishRun(cleanupCtx, runID, runStatus, reason)
}

func (m *Manager) revokeRun(runID string, closeSession bool) {
	_, _, _, _ = m.revokeRunInternal(runID, closeSession, false)
}

func (m *Manager) revokeRunInternal(runID string, closeSession bool, skipIfShuttingDown bool) (string, string, bool, bool) {
	m.mu.Lock()
	if skipIfShuttingDown && m.shuttingDown {
		m.mu.Unlock()
		return "", "", false, false
	}
	rc := m.runsByID[runID]
	var cli, sessID, tokFile, ephDir, wtDir string
	existed := rc != nil
	if rc != nil {
		rc.State = runStateClosed
		delete(m.runsByID, runID)
		delete(m.tokens, rc.Token)
		if rc.SessionID != "" {
			delete(m.runsBySession, runtime.SessionKey{AgentType: rc.CLI, SessionID: rc.SessionID})
			cli = rc.CLI
			sessID = rc.SessionID
		}
		tokFile = rc.TokenFile
		ephDir = rc.EphemeralDir
		wtDir = rc.WorkDir
		if rc.CancelTimeout != nil {
			rc.CancelTimeout()
		}
		if rc.GateCancel != nil {
			rc.GateCancel()
		}
	}
	m.mu.Unlock()

	if wtDir != "" {
		m.releaseWorktree(wtDir, runID)
	}

	if tokFile != "" {
		_ = os.Remove(tokFile)
	}
	if ephDir != "" {
		_ = os.RemoveAll(ephDir)
	}
	if closeSession && sessID != "" && m.rt != nil {
		m.rt.CloseSession(context.WithoutCancel(m.baseCtx), cli, sessID)
	}
	return cli, sessID, existed, true
}

func (m *Manager) finishDrainingSession(ctx context.Context, key runtime.SessionKey, ds *drainingSession, cancelTurn bool) {
	ds.closeOnce.Do(func() {
		if m.rt != nil && key.SessionID != "" {
			if cancelTurn {
				_ = m.rt.CancelTurn(ctx, key.AgentType, key.SessionID)
			}
			m.rt.CloseSession(ctx, key.AgentType, key.SessionID)
		}
		if ds.ephDir != "" {
			_ = os.RemoveAll(ds.ephDir)
		}
	})
}

// revokeRunGraceful immediately revokes the run token, frees the Bot concurrency slot,
// and removes the token file, while allowing the CLI runtime session a short drain window
// to finish writing its final Markdown reply before calling CloseSession.
func (m *Manager) revokeRunGraceful(runID string) {
	m.mu.Lock()
	rc := m.runsByID[runID]
	var cli, sessID, tokFile, ephDir, wtDir string
	if rc != nil {
		rc.State = runStateClosed
		delete(m.runsByID, runID)
		delete(m.tokens, rc.Token)
		if rc.SessionID != "" {
			delete(m.runsBySession, runtime.SessionKey{AgentType: rc.CLI, SessionID: rc.SessionID})
			cli = rc.CLI
			sessID = rc.SessionID
		}
		tokFile = rc.TokenFile
		ephDir = rc.EphemeralDir
		wtDir = rc.WorkDir
		if rc.CancelTimeout != nil {
			rc.CancelTimeout()
		}
		if rc.GateCancel != nil {
			rc.GateCancel()
		}
	}
	m.mu.Unlock()

	if wtDir != "" {
		m.releaseWorktree(wtDir, runID)
	}

	if tokFile != "" {
		_ = os.Remove(tokFile)
	}
	if sessID == "" || m.rt == nil || m.opts.SessionDrainTimeout < 0 || m.isReadOnly() {
		if sessID != "" && m.rt != nil {
			m.rt.CloseSession(context.WithoutCancel(m.baseCtx), cli, sessID)
		}
		if ephDir != "" {
			_ = os.RemoveAll(ephDir)
		}
		return
	}

	key := runtime.SessionKey{AgentType: cli, SessionID: sessID}
	ds := &drainingSession{doneCh: make(chan struct{}), ephDir: ephDir}
	m.mu.Lock()
	if m.shuttingDown || m.baseCtx.Err() != nil || m.isReadOnly() {
		m.mu.Unlock()
		m.finishDrainingSession(context.Background(), key, ds, false)
		return
	}
	if prev := m.drainingSessions[key]; prev != nil {
		prev.signal()
	}
	m.drainingSessions[key] = ds
	m.wg.Add(1)
	m.mu.Unlock()

	go func() {
		defer m.wg.Done()
		timer := time.NewTimer(m.opts.SessionDrainTimeout)
		defer timer.Stop()
		select {
		case <-ds.doneCh:
		case <-timer.C:
		case <-m.baseCtx.Done():
		}
		m.mu.Lock()
		if m.drainingSessions[key] == ds {
			delete(m.drainingSessions, key)
		}
		reclaimed := m.runsBySession[key] != nil
		m.mu.Unlock()
		if !reclaimed {
			m.finishDrainingSession(context.Background(), key, ds, false)
		} else if ds.ephDir != "" {
			ds.closeOnce.Do(func() {
				_ = os.RemoveAll(ds.ephDir)
			})
		}
	}()
}
