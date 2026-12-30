package taskhub

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func normalizeDependsMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", DependsModeTask:
		return DependsModeTask, nil
	case DependsModeChain:
		return DependsModeChain, nil
	default:
		return "", fmt.Errorf("invalid depends_mode %q (expected task | chain)", raw)
	}
}

func inheritGroupContextFields(typeSpec TaskTypeSpec, inputFields, groupCtx map[string]any) map[string]any {
	merged := make(map[string]any, len(inputFields)+len(typeSpec.Fields))
	for k, v := range inputFields {
		merged[k] = v
	}
	if len(groupCtx) == 0 || len(typeSpec.Fields) == 0 {
		return merged
	}
	for fieldName := range typeSpec.Fields {
		val, exists := merged[fieldName]
		if exists && val != nil && val != "" {
			continue
		}
		if ctxVal, ok := groupCtx[fieldName]; ok && ctxVal != nil && ctxVal != "" {
			merged[fieldName] = ctxVal
		}
	}
	return merged
}

// CreateTask validates task type, fields, permission intersection, queue limits, and enqueues a Task.
func (m *Manager) CreateTask(ctx context.Context, req protocol.CreateTaskRequest, createdBy string) (*Task, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	taskType := strings.TrimSpace(req.Type)
	title := strings.TrimSpace(req.Title)
	if taskType == "" || title == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "type and title are required"}
	}
	if taskType == DefaultTaskTypeFinish {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: `task type "finish" is reserved for Bot-to-Human terminal handoff and cannot be enqueued directly`}
	}

	canonProj, _, err := CanonicalProjectRoot(req.ProjectRoot)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}
	if canonProj != "" {
		if !m.isPathAllowed(canonProj) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "project_root outside allowed_roots"}
		}
		m.RegisterProject(canonProj)
	}

	taskGroupID := strings.TrimSpace(req.TaskGroupID)
	if taskGroupID != "" {
		unlockGroup := m.lockTaskGroup(taskGroupID)
		defer unlockGroup()
	}
	var taskGroup *TaskGroup
	if taskGroupID != "" {
		tg, gErr := m.store.GetTaskGroup(ctx, taskGroupID)
		if gErr != nil {
			return nil, mapStoreErr(gErr)
		}
		if tg.Status == TaskGroupStatusArchived {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("task group %q is archived", tg.ID)}
		}
		if tg.ProjectRoot != canonProj {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("task project_root %q does not match task group %q project_root %q", canonProj, tg.ID, tg.ProjectRoot)}
		}
		taskGroup = tg
	}

	reg, bot, _, err := m.resolveBotForTask(ctx, canonProj, taskType, req.TargetBotID)
	if err != nil {
		return nil, err
	}
	typeSpec, ok := reg.TaskTypes[taskType]
	if !ok {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("unknown task type %q", taskType)}
	}
	inputFields := req.Fields
	if taskGroup != nil {
		inputFields = inheritGroupContextFields(typeSpec, req.Fields, taskGroup.Context)
	}
	fields, err := ValidateTaskFields(typeSpec, inputFields)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}

	initialStatus := TaskStatusReady
	groupID := ""
	notifyOwner := true
	if createdBy == "local-cli" && bot == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("no trusted bot configured to accept task type %q", taskType)}
	}
	if bot != nil {
		// Unprivileged local CLI callers may only enqueue tasks targeting already-trusted, valid bots.
		if createdBy == "local-cli" {
			trustStatus, enabled := m.trustStateForBot(ctx, *bot)
			if trustStatus != TrustStatusTrusted || !enabled {
				return nil, &protocol.RPCError{Code: protocol.ErrUnauthorized, Message: fmt.Sprintf("bot %q is not trusted/enabled; activate trust first", bot.ID)}
			}
		}
		eff, err := ResolveEffectivePolicy(m.currentConfig(), *bot, req.PermissionGrant, req.RuntimeOverride)
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		notifyOwner = eff.NotifyOwner
		if bot.Budget.MaxQueued > 0 {
			queued, _ := m.store.CountQueuedForType(ctx, canonProj, taskType)
			if queued >= bot.Budget.MaxQueued {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("queue limit (%d) reached for bot %q", bot.Budget.MaxQueued, bot.ID)}
			}
		}
		if eff.ApprovalOnStart {
			initialStatus = TaskStatusPendingApproval
		}
		// Prevent prompt-injected bots from escalating via unauthenticated control.sock POST /v1/tasks:
		// local-cli tasks targeting write-capable bots require Owner Ed25519 sign-off before execution.
		// Even when attached to an already-active or paused Task Group, this check remains enforced.
		if createdBy == "local-cli" && bot.EffectiveKind() != BotKindHuman &&
			(eff.WorkspaceMode == WorkspaceWorktree || eff.WorkspaceMode == WorkspaceBranchWorktree || eff.WorkspaceMode == WorkspaceDirect || eff.CLIPermission != CLIPermDefault) {
			initialStatus = TaskStatusPendingApproval
		}
		groupID = reg.BotGroup[bot.ID]
	}

	// Tasks added to a draft Task Group are staged until SubmitTaskGroup / ApproveTaskGroup
	// so Owner sign-off happens once at the group level instead of N per-task asks.
	if taskGroup != nil && taskGroup.Status == TaskGroupStatusDraft {
		initialStatus = TaskStatusStaged
	}

	dependsMode, err := normalizeDependsMode(req.DependsMode)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}

	task, err := m.store.CreateTask(ctx, Task{
		Type:            taskType,
		Title:           title,
		ProjectRoot:     canonProj,
		GroupID:         groupID,
		TaskGroupID:     taskGroupID,
		TargetBotID:     strings.TrimSpace(req.TargetBotID),
		Status:          initialStatus,
		Fields:          fields,
		BodyMD:          req.BodyMD,
		PermissionGrant: req.PermissionGrant,
		RuntimeOverride: req.RuntimeOverride,
		DependsOn:       req.DependsOn,
		DependsMode:     dependsMode,
		CreatedBy:       createdBy,
	})
	if err != nil {
		return nil, mapStoreErr(err)
	}

	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  task.ID,
		Kind:    "lifecycle",
		Summary: fmt.Sprintf("Task created (%s) by %s", task.Type, task.CreatedBy),
	})

	if initialStatus == TaskStatusPendingApproval {
		ask, _ := m.store.CreateAsk(ctx, TaskAsk{
			TaskID:  task.ID,
			Kind:    AskKindApprovalStart,
			Prompt:  fmt.Sprintf("Approve starting task %q (%s)?", task.Title, task.Type),
			Options: []string{"Approve", "Cancel"},
			Context: map[string]any{"type": task.Type, "project_root": task.ProjectRoot},
		})
		if ask != nil {
			m.emitAskOpened(*task, *ask, notifyOwner)
		}
	}

	m.emitTaskUpdated(*task)
	if initialStatus == TaskStatusReady {
		m.triggerSchedule()
	}
	return task, nil
}

func (m *Manager) CancelTask(ctx context.Context, taskID, reason string) (*Task, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	task, cancelled, err := m.store.CancelTaskIfNonTerminal(ctx, taskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}
	if !cancelled {
		// Task was already terminal (completed/failed/cancelled); never overwrite it.
		return task, nil
	}
	if task.ActiveRunID != "" {
		m.abortActiveRun(ctx, task.ActiveRunID, RunStatusCancelled, reason)
	} else {
		if task.ActiveSessionID != "" && task.AssignedCLI != "" && m.rt != nil {
			// Close any warm session retained for auto-resume while the task sat queued in ready.
			m.rt.CloseSession(ctx, task.AssignedCLI, task.ActiveSessionID)
		}
		m.releaseLatestBranchWorktreeIfClean(ctx, task.ID)
	}
	_ = m.store.CancelStagedChildren(ctx, task.ID)
	_ = m.store.ExpireOpenAsksForTask(ctx, task.ID)
	summary := "Task cancelled"
	if strings.TrimSpace(reason) != "" {
		summary += ": " + strings.TrimSpace(reason)
	}
	_, _ = m.store.AppendEvent(ctx, TaskEvent{TaskID: task.ID, Kind: "lifecycle", Summary: summary})
	m.notifyChainDependentsBlocked(ctx, *task, "cancelled")
	updated, _ := m.store.GetTask(ctx, task.ID)
	if updated != nil {
		m.emitTaskUpdated(*updated)
	}
	if task.ActiveRunID != "" {
		m.triggerSchedule()
	}
	return updated, nil
}

func (m *Manager) RetryTask(ctx context.Context, taskID string) (*Task, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	task, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}
	if task.Status == TaskStatusRunning || task.Status == TaskStatusGateChecking {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task is currently running"}
	}
	if task.ActiveRunID != "" {
		m.abortActiveRun(ctx, task.ActiveRunID, RunStatusCancelled, "superseded by manual retry")
	} else {
		if task.ActiveSessionID != "" && task.AssignedCLI != "" && m.rt != nil {
			m.rt.CloseSession(ctx, task.AssignedCLI, task.ActiveSessionID)
		}
		m.releaseLatestBranchWorktreeIfClean(ctx, task.ID)
	}
	_ = m.store.CancelStagedChildren(ctx, task.ID)
	_ = m.store.ExpireOpenAsksForTask(ctx, task.ID)
	if _, err := m.store.QueueTaskForRetry(ctx, task.ID, "", RetryStrategyFresh); err != nil {
		return nil, err
	}
	_, _ = m.store.AppendEvent(ctx, TaskEvent{TaskID: task.ID, Kind: "lifecycle", Summary: "Task queued for manual clean retry"})
	updated, _ := m.store.GetTask(ctx, task.ID)
	if updated != nil {
		m.emitTaskUpdated(*updated)
	}
	m.triggerSchedule()
	return updated, nil
}

// ResumeTask queues an interrupted/failed/cancelled/paused task for scheduled in-place resume
// inside the prior native runtime session and worktree/workspace, enforcing bot max_concurrency
// uniformly through the scheduler.
func (m *Manager) ResumeTask(ctx context.Context, taskID, note string) (*Task, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	if m.rt == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "native runtime is unavailable"}
	}

	m.mu.Lock()
	if m.resumingTasks[taskID] {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task resume is already in progress"}
	}
	m.resumingTasks[taskID] = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		delete(m.resumingTasks, taskID)
		m.mu.Unlock()
	}()

	task, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}
	if task.Type == DefaultTaskTypeFinish {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: `terminal "finish" tasks cannot be resumed`}
	}
	if task.Status == TaskStatusRunning || task.Status == TaskStatusGateChecking {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task is currently running"}
	}
	if task.Status == TaskStatusReady {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task is already queued"}
	}

	runs, err := m.store.ListRuns(ctx, task.ID)
	if err != nil {
		return nil, err
	}
	var prevRun *TaskRun
	for i := len(runs) - 1; i >= 0; i-- {
		if strings.TrimSpace(runs[i].SessionID) != "" && strings.TrimSpace(runs[i].AgentType) != "" {
			cp := runs[i]
			prevRun = &cp
			break
		}
	}
	if prevRun == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "no prior bot session found for this task; use Retry instead"}
	}

	botID := strings.TrimSpace(prevRun.BotID)
	if botID == "" {
		botID = strings.TrimSpace(task.AssignedBotID)
	}
	if botID == "" {
		botID = strings.TrimSpace(task.TargetBotID)
	}
	_, bot, _, err := m.resolveBotForTask(ctx, task.ProjectRoot, task.Type, botID)
	if err != nil {
		return nil, err
	}
	if bot == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("bot %q is no longer configured", botID)}
	}
	trustStatus, enabled := m.trustStateForBot(ctx, *bot)
	if trustStatus != TrustStatusTrusted || !enabled {
		return nil, &protocol.RPCError{Code: protocol.ErrUnauthorized, Message: fmt.Sprintf("bot %q is not trusted/enabled; activate trust before resuming", bot.ID)}
	}
	eff, err := ResolveEffectivePolicy(m.currentConfig(), *bot, task.PermissionGrant, task.RuntimeOverride)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}
	if eff.CLI != prevRun.AgentType {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("bot CLI changed from %q to %q; use Retry instead of Resume", prevRun.AgentType, eff.CLI),
		}
	}

	switch eff.WorkspaceMode {
	case WorkspaceWorktree, WorkspaceBranchWorktree:
		if strings.TrimSpace(prevRun.WorktreePath) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "previous run had no worktree; use Retry instead"}
		}
		if err := m.validateResumableWorktree(prevRun.WorktreePath); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		if busy, bErr := m.isWorktreeBusy(ctx, prevRun.WorktreePath, task.ActiveRunID); bErr != nil || busy {
			return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "worktree is currently in use by another active run"}
		}
	case WorkspaceInheritWorktree:
		if strings.TrimSpace(prevRun.WorktreePath) == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "previous run had no worktree; use Retry instead"}
		}
		if err := m.validateResumableWorktree(prevRun.WorktreePath); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}
		if busy, bErr := m.isWorktreeBusy(ctx, prevRun.WorktreePath, task.ActiveRunID); bErr != nil || busy {
			return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "parent worktree is currently in use by another active run"}
		}
	case WorkspaceReadOnly, WorkspaceDirect:
		if task.ProjectRoot != "" && !m.isPathAllowed(task.ProjectRoot) {
			return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "project_root outside allowed_roots"}
		}
	}

	if task.ActiveRunID != "" {
		// Expire open asks first and re-check status so we do not abort a run just woken by ResolveAsk.
		_ = m.store.ExpireOpenAsksForTask(ctx, task.ID)
		cur, curErr := m.store.GetTask(ctx, task.ID)
		if curErr != nil {
			return nil, mapStoreErr(curErr)
		}
		if cur.Status == TaskStatusRunning || cur.Status == TaskStatusGateChecking || cur.Status == TaskStatusReady {
			return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task is currently running or already queued"}
		}
		if cur.ActiveRunID != "" {
			m.abortActiveRun(ctx, cur.ActiveRunID, RunStatusCancelled, "superseded by resume")
		}
	}

	updatedTask, err := m.store.QueueTaskForResume(ctx, task.ID, bot.ID, note)
	if err != nil {
		if errors.Is(err, ErrConflict) {
			return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "task is currently running or already queued"}
		}
		return nil, mapStoreErr(err)
	}

	detail := map[string]any{
		"session_id": prevRun.SessionID,
		"bot_id":     bot.ID,
	}
	if trimmedNote := strings.TrimSpace(note); trimmedNote != "" {
		detail["note"] = truncateUTF8(trimmedNote, 600)
	}
	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  updatedTask.ID,
		Kind:    "lifecycle",
		Summary: fmt.Sprintf("Queued for in-place resume (session %s)", prevRun.SessionID),
		Detail:  detail,
	})
	m.emitTaskUpdated(*updatedTask)
	m.triggerSchedule()
	return updatedTask, nil
}

// ResolveAsk processes an Owner's signed resolution on a Needs You Ask.
func (m *Manager) ResolveAsk(ctx context.Context, req protocol.ResolveTaskAskRequest, resolvedBy string) (*Task, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	unlockAsk := m.lockAsk(req.AskID)
	defer unlockAsk()

	existingAsk, err := m.store.GetAsk(ctx, req.AskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}
	if existingAsk.Kind == AskKindRuntimeInteraction {
		return m.resolveRuntimeInteractionAskLocked(ctx, existingAsk, req, resolvedBy)
	}
	if existingAsk.Kind == AskKindHumanForm {
		return m.resolveHumanFormAskLocked(ctx, existingAsk, req, resolvedBy)
	}

	ask, err := m.store.ResolveAsk(ctx, req.AskID, resolvedBy, map[string]any{
		"decision": req.Decision,
		"note":     req.Note,
	})
	if err != nil {
		return nil, mapStoreErr(err)
	}
	task, err := m.store.GetTask(ctx, ask.TaskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}

	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  task.ID,
		RunID:   ask.RunID,
		Kind:    "ask",
		Summary: fmt.Sprintf("Owner resolved %s: %s", ask.Kind, req.Decision),
		Detail:  map[string]any{"decision": req.Decision, "note": req.Note},
	})

	reloadCtx := ctx

	switch ask.Kind {
	case AskKindApprovalStart:
		if req.Decision == "approve" {
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusReady)
			m.triggerSchedule()
		} else {
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusCancelled)
			m.notifyChainDependentsBlocked(ctx, *task, "cancelled")
		}
	case AskKindApprovalComplete:
		if req.Decision == "approve" {
			summary, _ := ask.Context["summary"].(string)
			delivs := map[string]string{}
			if rawD, ok := ask.Context["deliverables"].(map[string]any); ok {
				for k, v := range rawD {
					if s, ok := v.(string); ok {
						delivs[k] = s
					}
				}
			}
			m.finalizeTaskCompleted(ctx, task.ID, ask.RunID, TaskStatusNeedsYou, summary, delivs)
		} else if req.Decision == "cancel" {
			_ = m.store.CancelStagedChildren(ctx, task.ID)
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusCancelled)
			m.notifyChainDependentsBlocked(ctx, *task, "cancelled")
		} else {
			_ = m.store.CancelStagedChildren(ctx, task.ID)
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusReady)
			m.triggerSchedule()
		}
	case AskKindBotQuestion:
		if reason, _ := ask.Context["reason"].(string); reason == "remote_fetch_failed" {
			if req.Decision == "approve" || req.Decision == "retry" || req.Decision == "reject" {
				_ = m.store.CancelStagedChildren(ctx, task.ID)
				_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusReady)
				m.triggerSchedule()
				break
			}
			return m.CancelTask(ctx, task.ID, req.Note)
		}
		if req.Decision == "cancel" {
			return m.CancelTask(ctx, task.ID, req.Note)
		}
		_, isHop := ask.Context["hop_limit"]
		if isHop && req.Decision == "approve" {
			if _, incErr := m.store.IncrementTaskExtraHops(ctx, task.ID, hopLimitGrantIncrement); incErr != nil {
				return nil, mapStoreErr(incErr)
			}
		}
		m.mu.Lock()
		rc := m.runsByID[ask.RunID]
		var sessID, cli, workDir, tokenFile string
		newMaxHops := 0
		persistHopBump := false
		if rc != nil && (rc.State == runStateActive || (rc.State == runStateCompleting && task.Status == TaskStatusNeedsYou)) {
			if rc.State == runStateCompleting {
				if rc.GateCancel != nil {
					rc.GateCancel()
				}
				rc.State = runStateActive
				rc.CompleteSeq++
				rc.GateCancel = nil
			}
			if isHop && req.Decision == "approve" {
				// If this question was a hop-limit escalation, grant extra hops.
				rc.MaxHops += hopLimitGrantIncrement
				newMaxHops = rc.MaxHops
				persistHopBump = true
			}
			sessID = rc.SessionID
			cli = rc.CLI
			workDir = rc.WorkDir
			tokenFile = rc.TokenFile
		}
		m.mu.Unlock()
		if persistHopBump {
			m.persistRunCheckpointForContext(ctx, rc)
		}

		remainingOpen, remErr := m.store.CountOpenAsksForTask(ctx, task.ID)
		if remErr != nil {
			return nil, mapStoreErr(remErr)
		}
		if remainingOpen > 0 {
			break
		}

		if sessID != "" && m.rt != nil {
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusRunning)
			var replyText string
			if isHop && req.Decision == "approve" {
				noteSuffix := ""
				if trimmedNote := strings.TrimSpace(req.Note); trimmedNote != "" {
					noteSuffix = "\nOwner note: " + trimmedNote
				}
				replyText = fmt.Sprintf("Owner approved +%d extra hops (effective max_hops=%d).%s\nPlease re-run your `%s task emit ...` command and then finalize with `%s task complete --summary \"...\"`.",
					hopLimitGrantIncrement, newMaxHops, noteSuffix, m.runCLIPrefix(tokenFile), m.runCLIPrefix(tokenFile))
			} else {
				replyText = fmt.Sprintf("Owner replied to your ask (%s): decision=%s\n%s\nPlease continue and finalize with `%s task complete --summary \"...\"`.",
					ask.Prompt, req.Decision, req.Note, m.runCLIPrefix(tokenFile))
			}
			if sendErr := m.rt.SendPrompt(ctx, cli, sessID, workDir, runtime.PromptInput{Text: replyText}, runtime.ConfigPatch{UseBotBroker: true}); sendErr != nil {
				cleanupCtx := context.WithoutCancel(ctx)
				m.revokeRun(ask.RunID, true)
				m.releaseBranchWorktreeIfClean(cleanupCtx, task.ID, ask.RunID)
				_ = m.store.FinishRun(cleanupCtx, ask.RunID, RunStatusInterrupted, fmt.Sprintf("failed to resume session after ask resolution: %s", sendErr.Message))
				_ = m.store.CancelStagedChildren(cleanupCtx, task.ID)
				_ = m.store.UpdateTaskStatus(cleanupCtx, task.ID, TaskStatusReady)
				m.triggerSchedule()
				reloadCtx = cleanupCtx
			}
		} else {
			cleanupCtx := context.WithoutCancel(ctx)
			if ask.RunID != "" {
				if _, _, existed, _ := m.revokeRunInternal(ask.RunID, true, false); existed {
					m.releaseBranchWorktreeIfClean(cleanupCtx, task.ID, ask.RunID)
					_ = m.store.FinishRun(cleanupCtx, ask.RunID, RunStatusInterrupted, "session unavailable after ask resolution; requeueing task")
				}
			}
			_ = m.store.CancelStagedChildren(cleanupCtx, task.ID)
			_ = m.store.UpdateTaskStatus(cleanupCtx, task.ID, TaskStatusReady)
			m.triggerSchedule()
			reloadCtx = cleanupCtx
		}
	case AskKindGateExhausted:
		if req.Decision == "approve" || req.Decision == "retry" {
			_ = m.store.CancelStagedChildren(ctx, task.ID)
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusReady)
			m.triggerSchedule()
		} else {
			_ = m.store.CancelStagedChildren(ctx, task.ID)
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusCancelled)
			m.notifyChainDependentsBlocked(ctx, *task, "cancelled")
		}
	case AskKindHumanFinish:
		if req.Decision == "approve" || req.Decision == "acknowledge" {
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusCompleted)
		} else {
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusCancelled)
			m.notifyChainDependentsBlocked(ctx, *task, "cancelled")
		}
		if updatedFinish, getErr := m.store.GetTask(ctx, task.ID); getErr == nil {
			m.emitTaskUpdated(*updatedFinish)
			m.checkRootChainCompletion(ctx, updatedFinish.RootID)
		}
		m.triggerSchedule()
	default:
		if req.Decision == "approve" {
			_ = m.store.UpdateTaskStatus(ctx, task.ID, TaskStatusReady)
			m.triggerSchedule()
		}
	}

	updated, _ := m.store.GetTask(reloadCtx, task.ID)
	if updated != nil {
		m.emitTaskUpdated(*updated)
	}
	return updated, nil
}
