package taskhub

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) resolveRuntimeInteractionAskLocked(
	ctx context.Context,
	ask *TaskAsk,
	req protocol.ResolveTaskAskRequest,
	resolvedBy string,
) (*Task, error) {
	// Idempotent handling when already resolved/expired (e.g. concurrent double-submit
	// or already answered directly in SessionChatView).
	if ask.Status != AskStatusOpen {
		task, err := m.store.GetTask(ctx, ask.TaskID)
		if err != nil {
			return nil, mapStoreErr(err)
		}
		return task, nil
	}

	interactionID, _ := ask.Context["interaction_id"].(string)
	agentType, _ := ask.Context["agent_type"].(string)
	sessionID, _ := ask.Context["session_id"].(string)
	interactionID = strings.TrimSpace(interactionID)
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)

	resp := runtime.InteractionResponse{
		InteractionID: interactionID,
		Answers:       req.Answers,
		CustomTexts:   req.CustomTexts,
	}
	optID := strings.TrimSpace(req.OptionID)
	dec := strings.TrimSpace(req.Decision)
	decLower := strings.ToLower(dec)
	switch {
	case optID != "":
		resp.Decision = optID
	case decLower == "cancel" || decLower == "cancelled" || decLower == "canceled" ||
		decLower == "decline" || decLower == "declined" || decLower == "reject" || decLower == "rejected":
		resp.Decision = dec
	case decLower == "submit_answers" || len(req.Answers) > 0 || len(req.CustomTexts) > 0:
		resp.Decision = ""
	default:
		resp.Decision = dec
	}

	m.mu.Lock()
	m.resolvingRuntimeAsks[ask.ID] = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		delete(m.resolvingRuntimeAsks, ask.ID)
		m.mu.Unlock()
	}()

	alreadyGone := false
	if m.rt != nil && interactionID != "" && agentType != "" && sessionID != "" {
		if rpcErr := m.rt.RespondInteraction(ctx, agentType, sessionID, resp); rpcErr != nil {
			if rpcErr.Code == protocol.ErrNotFound {
				alreadyGone = true
			} else {
				// Transient runtime error: keep ask open so Owner can retry.
				return nil, rpcErr
			}
		}
	} else {
		alreadyGone = true
	}

	m.mu.Lock()
	rc := m.runsByID[ask.RunID]
	runActive := rc != nil && rc.State == runStateActive
	m.mu.Unlock()

	if alreadyGone && !runActive {
		_ = m.store.ExpireAsk(ctx, ask.ID)
	} else {
		resMap := map[string]any{
			"decision": dec,
		}
		if req.Note != "" {
			resMap["note"] = req.Note
		}
		if optID != "" {
			resMap["option_id"] = optID
		}
		if len(req.Answers) > 0 {
			resMap["answers"] = req.Answers
		}
		if len(req.CustomTexts) > 0 {
			resMap["custom_texts"] = req.CustomTexts
		}
		if alreadyGone {
			resMap["already_resolved"] = true
		}
		if _, err := m.store.ResolveAsk(ctx, ask.ID, resolvedBy, resMap); err != nil && !errors.Is(err, ErrNotFound) {
			return nil, mapStoreErr(err)
		}
	}

	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  ask.TaskID,
		RunID:   ask.RunID,
		Kind:    "ask",
		Summary: fmt.Sprintf("Owner resolved %s: %s", ask.Kind, firstNonEmptyStr(optID, dec, "answered")),
		Detail: map[string]any{
			"interaction_id": interactionID,
			"decision":       dec,
			"option_id":      optID,
		},
	})

	if runActive {
		if !m.hasOtherOpenAsks(ctx, ask.TaskID, ask.ID) {
			m.resumeRunTimeoutWatchdog(rc)
			if curTask, tErr := m.store.GetTask(ctx, ask.TaskID); tErr == nil && curTask != nil && curTask.Status == TaskStatusNeedsYou {
				_ = m.store.UpdateTaskStatus(ctx, ask.TaskID, TaskStatusRunning)
			}
		}
	} else if alreadyGone {
		if !m.hasOtherOpenAsks(ctx, ask.TaskID, ask.ID) {
			if curTask, tErr := m.store.GetTask(ctx, ask.TaskID); tErr == nil && curTask != nil && curTask.Status == TaskStatusNeedsYou {
				m.failOrphanedNeedsYouTask(ctx, *curTask, "runtime interaction expired after Bot run ended")
			}
		}
	}

	updated, err := m.store.GetTask(ctx, ask.TaskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}
	if updated != nil {
		m.emitTaskUpdated(*updated)
	}
	return updated, nil
}

func (m *Manager) hasOtherOpenAsks(ctx context.Context, taskID, excludeAskID string) bool {
	asks, err := m.store.ListAsksByTask(ctx, taskID)
	if err != nil {
		return false
	}
	for _, a := range asks {
		if a.Status == AskStatusOpen && a.ID != excludeAskID {
			return true
		}
	}
	return false
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// --- Runtime Listeners ---

func (m *Manager) onRuntimeActivity(key runtime.SessionKey, act protocol.LiveActivity) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	rc := m.runsBySession[key]
	if rc == nil || rc.State != runStateActive {
		m.mu.Unlock()
		return
	}
	label := strings.TrimSpace(act.Label)
	if label == "" || act.Phase == "idle" || act.Phase == "thinking" {
		m.mu.Unlock()
		return
	}
	dedupKey := act.Phase + "|" + label
	if rc.LastActivityKey == dedupKey {
		m.mu.Unlock()
		return
	}
	rc.LastActivityKey = dedupKey
	taskID := rc.TaskID
	runID := rc.RunID
	m.mu.Unlock()

	kind := "tool"
	lower := strings.ToLower(act.Phase + " " + label)
	if strings.Contains(lower, "command") || strings.Contains(lower, "bash") || strings.Contains(lower, "shell") {
		kind = "command"
	} else if strings.Contains(lower, "edit") || strings.Contains(lower, "write") || strings.Contains(lower, "file") {
		kind = "file"
	}
	ev, err := m.store.AppendEvent(m.baseCtx, TaskEvent{
		TaskID:  taskID,
		RunID:   runID,
		Kind:    kind,
		Summary: label,
		Detail:  map[string]any{"phase": act.Phase},
	})
	if err == nil && ev != nil {
		m.emitEvent(protocol.EventTaskEventAppended, ev)
	}
}

func (m *Manager) reconcilePendingRuntimeInteractions(key runtime.SessionKey) {
	lister, ok := m.rt.(PendingInteractionLister)
	if !ok || lister == nil {
		return
	}
	for _, item := range lister.PendingInteractions(key.AgentType, key.SessionID) {
		m.onRuntimeInteractionRequested(key, item)
	}
}

func (m *Manager) onRuntimeInteractionRequested(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	rc := m.runsBySession[key]
	if rc == nil || rc.State != runStateActive {
		m.mu.Unlock()
		if m.draftRunner != nil {
			m.draftRunner.OnInteractionRequested(key, item)
		}
		return
	}
	taskID := rc.TaskID
	runID := rc.RunID
	m.wg.Add(1)
	m.mu.Unlock()
	defer m.wg.Done()

	interactionID := strings.TrimSpace(item.InteractionID)
	if interactionID != "" {
		unlockInt := m.lockAsk("interaction:" + taskID + ":" + interactionID)
		defer unlockInt()
		// Re-check runtime state inside the per-interaction lock: if the interaction was
		// already answered/cancelled concurrently (e.g. via SessionChatView or CancelTurn),
		// do not create an orphaned open ask or pause the watchdog.
		if m.rt != nil && !m.rt.HasPendingInteraction(key.AgentType, key.SessionID, interactionID) {
			return
		}
		// Idempotent dedup: if an open runtime_interaction ask with the same deterministic
		// interaction_id already exists (e.g. broker hot-reload replay), skip duplicate creation.
		if existing, err := m.store.ListAsksByTask(m.baseCtx, taskID); err == nil {
			for _, a := range existing {
				if a.Status == AskStatusOpen && a.Kind == AskKindRuntimeInteraction {
					if cid, _ := a.Context["interaction_id"].(string); strings.TrimSpace(cid) == interactionID {
						return
					}
				}
			}
		}
	}

	prompt := firstNonEmptyStr(item.Title, item.Summary, "Agent requires input")
	ask, askErr := m.store.CreateAsk(m.baseCtx, TaskAsk{
		TaskID: taskID,
		RunID:  runID,
		Kind:   AskKindRuntimeInteraction,
		Prompt: prompt,
		Context: map[string]any{
			"interaction_id": interactionID,
			"agent_type":     key.AgentType,
			"session_id":     key.SessionID,
			"interaction":    item,
		},
	})
	if askErr != nil {
		return
	}

	if curTask, tErr := m.store.GetTask(m.baseCtx, taskID); tErr == nil && curTask != nil && curTask.Status == TaskStatusRunning {
		_ = m.store.UpdateTaskStatus(m.baseCtx, taskID, TaskStatusNeedsYou)
	}
	m.pauseRunTimeoutWatchdog(rc)

	title := strings.TrimSpace(item.Title)
	if title == "" {
		title = "CLI permission approval"
	}
	summary := "Waiting for session approval: " + title
	if item.Kind == "question" {
		summary = "Waiting for session input: " + title
	}
	ev, err := m.store.AppendEvent(m.baseCtx, TaskEvent{
		TaskID:  taskID,
		RunID:   runID,
		Kind:    "ask",
		Summary: summary,
		Detail: map[string]any{
			"ask_id":         ask.ID,
			"interaction_id": interactionID,
			"kind":           item.Kind,
			"title":          title,
		},
	})
	if err == nil && ev != nil {
		m.emitEvent(protocol.EventTaskEventAppended, ev)
	}

	if updated, uErr := m.store.GetTask(m.baseCtx, taskID); uErr == nil && updated != nil {
		m.emitAskOpened(*updated, *ask, true)
		m.emitTaskUpdated(*updated)
	}
}

func (m *Manager) onRuntimeInteractionResolved(key runtime.SessionKey, interactionID string) {
	interactionID = strings.TrimSpace(interactionID)
	if interactionID == "" {
		return
	}
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	rc := m.runsBySession[key]
	if rc == nil || rc.State != runStateActive {
		m.mu.Unlock()
		return
	}
	taskID := rc.TaskID
	runID := rc.RunID
	m.wg.Add(1)
	m.mu.Unlock()
	defer m.wg.Done()

	// Serialize with any concurrent onRuntimeInteractionRequested for the same
	// (taskID, interactionID) before reading open asks, then release before taking
	// any per-ask lock to prevent lock-order cycles with ResolveAsk.
	unlockInt := m.lockAsk("interaction:" + taskID + ":" + interactionID)
	asks, err := m.store.ListAsksByTask(m.baseCtx, taskID)
	unlockInt()
	if err != nil {
		return
	}
	resolvedAny := false
	for _, a := range asks {
		if a.Status != AskStatusOpen || a.Kind != AskKindRuntimeInteraction {
			continue
		}
		cid, _ := a.Context["interaction_id"].(string)
		if strings.TrimSpace(cid) != interactionID {
			continue
		}
		m.mu.Lock()
		inFlight := m.resolvingRuntimeAsks[a.ID]
		m.mu.Unlock()
		if inFlight {
			continue
		}
		unlock := m.lockAsk(a.ID)
		m.mu.Lock()
		inFlight = m.resolvingRuntimeAsks[a.ID]
		m.mu.Unlock()
		if inFlight {
			unlock()
			continue
		}
		_, rErr := m.store.ResolveAsk(m.baseCtx, a.ID, "session_chat", map[string]any{
			"decision":       "resolved_in_session_chat",
			"interaction_id": interactionID,
		})
		unlock()
		if rErr == nil {
			resolvedAny = true
			ev, evErr := m.store.AppendEvent(m.baseCtx, TaskEvent{
				TaskID:  taskID,
				RunID:   runID,
				Kind:    "ask",
				Summary: "Runtime interaction resolved in session chat",
				Detail: map[string]any{
					"ask_id":         a.ID,
					"interaction_id": interactionID,
				},
			})
			if evErr == nil && ev != nil {
				m.emitEvent(protocol.EventTaskEventAppended, ev)
			}
		}
	}
	if !resolvedAny {
		return
	}
	if !m.hasOtherOpenAsks(m.baseCtx, taskID, "") {
		m.resumeRunTimeoutWatchdog(rc)
		if curTask, tErr := m.store.GetTask(m.baseCtx, taskID); tErr == nil && curTask != nil && curTask.Status == TaskStatusNeedsYou {
			_ = m.store.UpdateTaskStatus(m.baseCtx, taskID, TaskStatusRunning)
		}
	}
	if updated, uErr := m.store.GetTask(m.baseCtx, taskID); uErr == nil && updated != nil {
		m.emitTaskUpdated(*updated)
	}
}

// ReconcilePendingRuntimeAsks expires any open runtime_interaction asks whose
// underlying runtime interaction no longer exists after startup rehydration and
// broker replay.
func (m *Manager) ReconcilePendingRuntimeAsks(ctx context.Context) {
	if m == nil || m.store == nil {
		return
	}
	if ctx == nil {
		ctx = m.baseCtx
	}
	openAsks, err := m.store.ListOpenAsks(ctx, "")
	if err != nil || len(openAsks) == 0 {
		return
	}
	affectedTasks := make(map[string]bool)
	for _, a := range openAsks {
		if a.Kind != AskKindRuntimeInteraction {
			continue
		}
		interactionID, _ := a.Context["interaction_id"].(string)
		agentType, _ := a.Context["agent_type"].(string)
		sessionID, _ := a.Context["session_id"].(string)
		stillPending := m.rt != nil &&
			strings.TrimSpace(interactionID) != "" &&
			strings.TrimSpace(agentType) != "" &&
			strings.TrimSpace(sessionID) != "" &&
			m.rt.HasPendingInteraction(agentType, sessionID, interactionID)
		if stillPending {
			continue
		}
		if err := m.store.ExpireAsk(ctx, a.ID); err == nil {
			affectedTasks[a.TaskID] = true
		}
	}
	for taskID := range affectedTasks {
		task, tErr := m.store.GetTask(ctx, taskID)
		if tErr != nil || task == nil {
			continue
		}
		if task.Status == TaskStatusNeedsYou && !m.hasOtherOpenAsks(ctx, taskID, "") {
			m.mu.Lock()
			rc := m.runsByID[task.ActiveRunID]
			active := rc != nil && rc.State == runStateActive
			m.mu.Unlock()
			if active {
				m.resumeRunTimeoutWatchdog(rc)
				_ = m.store.UpdateTaskStatus(ctx, taskID, TaskStatusRunning)
			} else {
				m.failOrphanedNeedsYouTask(ctx, *task, "runtime interaction expired after Bot run ended")
			}
		}
		if updated, uErr := m.store.GetTask(ctx, taskID); uErr == nil && updated != nil {
			m.emitTaskUpdated(*updated)
		}
	}
}

func (m *Manager) failOrphanedNeedsYouTask(ctx context.Context, task Task, reason string) {
	if task.ActiveRunID != "" {
		_ = m.store.FinishRun(ctx, task.ActiveRunID, RunStatusInterrupted, reason)
	}
	changed, err := m.store.FailOrphanedNeedsYouTask(ctx, task.ID, reason)
	if err != nil || !changed {
		return
	}
	_ = m.store.CancelStagedChildren(ctx, task.ID)
	ev, evErr := m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  task.ID,
		RunID:   task.ActiveRunID,
		Kind:    "lifecycle",
		Summary: reason,
	})
	if evErr == nil && ev != nil {
		m.emitEvent(protocol.EventTaskEventAppended, ev)
	}
	m.notifyChainDependentsBlocked(ctx, task, "failed")
	m.triggerSchedule()
}
