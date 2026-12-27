package watcher

import (
	"context"
	"fmt"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// OnNativeTurnFinished handles post-turn auto-dispatch, Insert (Stop & Send) settlement,
// and error-pause transitions for native runtime sessions.
func (m *Manager) OnNativeTurnFinished(ctx context.Context, agentType, sessionID string, turnErr error) {
	if m.isStopping() {
		return
	}
	key := m.runs.Key(agentType, sessionID)

	m.mu.Lock()
	if m.lastNativeTurnEndedAt == nil {
		m.lastNativeTurnEndedAt = make(map[string]int64)
	}
	m.lastNativeTurnEndedAt[key] = m.now().Unix()
	m.mu.Unlock()

	bgRunning := m.IsAdapterBackgroundRunning(agentType, sessionID)

	var nextItem *queuedPrompt
	var gen uint64
	var pausedNow bool
	var pauseReason string

	m.queueMu.Lock()
	q := m.promptQueues[key]
	if q == nil {
		m.queueMu.Unlock()
		return
	}
	if q.draining {
		q.turnFinishedWhileDraining = true
		q.turnErrWhileDraining = turnErr
		m.queueMu.Unlock()
		return
	}
	if len(q.items) == 0 {
		q.paused = false
		q.pauseReason = ""
		q.interruptTargetID = ""
		delete(m.promptQueues, key)
		m.queueMu.Unlock()
		return
	}

	if q.interruptTargetID != "" {
		targetID := q.interruptTargetID
		q.interruptTargetID = ""
		idx := -1
		for i, item := range q.items {
			if item.QueueID == targetID {
				idx = i
				break
			}
		}
		if idx >= 0 {
			nextItem = q.items[idx]
			q.items = append(q.items[:idx], q.items[idx+1:]...)
			q.paused = false
			q.pauseReason = ""
			q.waitingBackgroundIdle = false
			for _, item := range q.items {
				item.State = "queued"
			}
			q.draining = true
			q.turnFinishedWhileDraining = false
			q.turnErrWhileDraining = nil
			gen = q.generation
			m.queueMu.Unlock()

			m.emitQueueUpdated(ctx, agentType, sessionID)
			m.NotifySessionStateChanged(ctx, agentType, sessionID)
			m.launchQueuedDispatch(nextItem, gen)
			return
		}
	}

	if q.paused {
		m.queueMu.Unlock()
		return
	}

	if turnErr != nil {
		pauseReason = sanitizeQueuePauseReason(turnErr.Error(), "Previous turn failed")
		q.paused = true
		q.pauseReason = pauseReason
		q.waitingBackgroundIdle = false
		for _, item := range q.items {
			item.State = "paused"
		}
		pausedNow = true
		m.queueMu.Unlock()
	} else if bgRunning {
		q.waitingBackgroundIdle = true
		m.queueMu.Unlock()
		// Re-check after unlocking to close the TOCTOU window where onAdapterBackgroundIdle
		// settled between IsAdapterBackgroundRunning() and m.queueMu.Lock().
		if !m.IsAdapterBackgroundRunning(agentType, sessionID) && !m.isStopping() {
			shouldDispatch := false
			m.queueMu.Lock()
			if qCur := m.promptQueues[key]; qCur != nil && qCur.waitingBackgroundIdle {
				qCur.waitingBackgroundIdle = false
				if !qCur.paused && !qCur.draining && len(qCur.items) > 0 {
					shouldDispatch = true
				}
			}
			m.queueMu.Unlock()
			if shouldDispatch {
				if rt := m.runtimeMgr(); rt == nil || !rt.IsSessionBusy(agentType, sessionID) {
					m.tryStartFIFOOrTargetDispatch(agentType, sessionID, "")
				}
			}
		}
		return
	} else {
		q.waitingBackgroundIdle = false
		nextItem = q.items[0]
		q.items = q.items[1:]
		q.draining = true
		q.turnFinishedWhileDraining = false
		q.turnErrWhileDraining = nil
		gen = q.generation
		m.queueMu.Unlock()
	}

	if pausedNow {
		m.recordAudit("prompt_queue_paused", "ok", fmt.Sprintf("agent=%s session=%s reason=%s", agentType, sessionID, pauseReason))
		m.emitQueueUpdated(ctx, agentType, sessionID)
		m.NotifySessionStateChanged(ctx, agentType, sessionID)
		return
	}
	if nextItem != nil {
		m.emitQueueUpdated(ctx, agentType, sessionID)
		m.NotifySessionStateChanged(ctx, agentType, sessionID)
		m.launchQueuedDispatch(nextItem, gen)
	}
}

// tryStartFIFOOrTargetDispatch atomically claims either the specified interruptTargetID
// (when requiredTargetID != "") or the FIFO head (when requiredTargetID == "") and
// launches async dispatch if the queue is not draining and not paused.
func (m *Manager) tryStartFIFOOrTargetDispatch(agentType, sessionID, requiredTargetID string) bool {
	if m.isStopping() {
		return false
	}
	key := m.runs.Key(agentType, sessionID)

	var nextItem *queuedPrompt
	var gen uint64

	if requiredTargetID == "" {
		for attempt := 0; attempt < 2; attempt++ {
			if !m.IsAdapterBackgroundRunning(agentType, sessionID) {
				break
			}
			m.queueMu.Lock()
			setWaiting := false
			if q := m.promptQueues[key]; q != nil && !q.paused && !q.draining && len(q.items) > 0 {
				q.waitingBackgroundIdle = true
				setWaiting = true
			}
			m.queueMu.Unlock()
			if !setWaiting {
				return false
			}
			// Re-check after unlocking to close the TOCTOU window where onAdapterBackgroundIdle
			// settled between IsAdapterBackgroundRunning() and m.queueMu.Lock().
			if m.IsAdapterBackgroundRunning(agentType, sessionID) || m.isStopping() {
				return false
			}
			m.queueMu.Lock()
			cleared := false
			if q := m.promptQueues[key]; q != nil && q.waitingBackgroundIdle {
				q.waitingBackgroundIdle = false
				cleared = true
			}
			m.queueMu.Unlock()
			if !cleared {
				return false
			}
			if rt := m.runtimeMgr(); rt != nil && rt.IsSessionBusy(agentType, sessionID) {
				return false
			}
		}
	}

	m.queueMu.Lock()
	q := m.promptQueues[key]
	if q == nil || q.draining || len(q.items) == 0 {
		m.queueMu.Unlock()
		return false
	}
	if requiredTargetID != "" {
		if q.interruptTargetID != requiredTargetID {
			m.queueMu.Unlock()
			return false
		}
		idx := -1
		for i, item := range q.items {
			if item.QueueID == requiredTargetID {
				idx = i
				break
			}
		}
		if idx < 0 {
			q.interruptTargetID = ""
			m.queueMu.Unlock()
			return false
		}
		nextItem = q.items[idx]
		q.items = append(q.items[:idx], q.items[idx+1:]...)
		q.interruptTargetID = ""
		q.waitingBackgroundIdle = false
		q.paused = false
		q.pauseReason = ""
		for _, item := range q.items {
			item.State = "queued"
		}
	} else {
		if q.paused || q.interruptTargetID != "" || q.waitingBackgroundIdle {
			m.queueMu.Unlock()
			return false
		}
		nextItem = q.items[0]
		q.items = q.items[1:]
	}
	q.draining = true
	q.turnFinishedWhileDraining = false
	q.turnErrWhileDraining = nil
	gen = q.generation
	m.queueMu.Unlock()

	m.emitQueueUpdated(m.baseCtx, agentType, sessionID)
	m.NotifySessionStateChanged(m.baseCtx, agentType, sessionID)
	m.launchQueuedDispatch(nextItem, gen)
	return true
}

func (m *Manager) launchQueuedDispatch(item *queuedPrompt, gen uint64) {
	m.lifeMu.Lock()
	if m.stopping || m.baseCtx == nil || m.baseCtx.Err() != nil {
		m.lifeMu.Unlock()
		m.finishQueuedDispatchDropped(item, gen)
		return
	}
	dispatchCtx := m.baseCtx
	m.bgWG.Add(1)
	m.lifeMu.Unlock()

	go func() {
		defer m.bgWG.Done()
		m.runQueuedPromptDispatch(dispatchCtx, item, gen)
	}()
}

func (m *Manager) finishQueuedDispatchDropped(item *queuedPrompt, gen uint64) {
	key := m.runs.Key(item.AgentType, item.SessionID)
	m.queueMu.Lock()
	m.subtractQueuedImageBytesLocked(item.ImageBytes)
	if q := m.promptQueues[key]; q != nil {
		q.draining = false
		q.turnFinishedWhileDraining = false
		q.turnErrWhileDraining = nil
		if len(q.items) == 0 {
			q.paused = false
			q.pauseReason = ""
			q.interruptTargetID = ""
			delete(m.promptQueues, key)
		}
	}
	m.queueMu.Unlock()
}

func (m *Manager) runQueuedPromptDispatch(ctx context.Context, item *queuedPrompt, gen uint64) {
	if m.isStopping() || ctx.Err() != nil {
		m.finishQueuedDispatchDropped(item, gen)
		return
	}
	key := m.runs.Key(item.AgentType, item.SessionID)

	restoreAsPaused := func(reason string, auditCode protocol.ErrorCode) {
		cleanReason := sanitizeQueuePauseReason(reason, "Auto-send paused")
		if auditCode != "" {
			m.recordAudit("auto_dispatch_prompt", "failed", fmt.Sprintf("agent=%s session=%s queue_id=%s code=%s err=%s",
				item.AgentType, item.SessionID, item.QueueID, auditCode, cleanReason))
		}
		stopping := m.isStopping()
		restored := false
		m.queueMu.Lock()
		q := m.promptQueues[key]
		if stopping || ctx.Err() != nil || q == nil || q.generation != gen {
			m.subtractQueuedImageBytesLocked(item.ImageBytes)
			if q != nil {
				q.draining = false
				q.turnFinishedWhileDraining = false
				q.turnErrWhileDraining = nil
				if len(q.items) == 0 {
					q.paused = false
					q.pauseReason = ""
					q.interruptTargetID = ""
					delete(m.promptQueues, key)
				}
			}
			m.queueMu.Unlock()
			return
		}
		item.State = "paused"
		if !q.paused || q.pauseReason == "" {
			q.pauseReason = cleanReason
		}
		q.paused = true
		q.interruptTargetID = ""
		q.draining = false
		q.turnFinishedWhileDraining = false
		q.turnErrWhileDraining = nil
		for _, existing := range q.items {
			existing.State = "paused"
		}
		q.items = append([]*queuedPrompt{item}, q.items...)
		restored = true
		m.queueMu.Unlock()

		if restored {
			m.emitQueueUpdated(ctx, item.AgentType, item.SessionID)
			m.NotifySessionStateChanged(ctx, item.AgentType, item.SessionID)
		}
	}

	// 1. Re-verify session presence, eligibility, and rewind state.
	cs, st, rpcErr := m.lookupSessionForAction(item.AgentType, item.SessionID)
	if rpcErr != nil {
		restoreAsPaused(rpcErr.Message, rpcErr.Code)
		return
	}
	if st != nil && st.PendingRewindBeforeSeq > 0 {
		restoreAsPaused("session has a pending rewind", protocol.ErrSessionBusy)
		return
	}
	if !m.isPromptQueueEligible(item.AgentType, cs, st) {
		restoreAsPaused("session is no longer eligible for native auto-dispatch", protocol.ErrBadRequest)
		return
	}

	// 2. Re-verify local ControlGuard security policy (readonly, CLI/path, model, full-access, agent_mode).
	if policyErr := m.validateQueuedPromptPolicy(item.AgentType, cs.rec.ProjectPath, item.Patch); policyErr != nil {
		restoreAsPaused(policyErr.Message, policyErr.Code)
		return
	}

	// 3. Re-check session idle.
	if busyErr := m.checkSessionIdle(item.AgentType, item.SessionID, cs); busyErr != nil {
		restoreAsPaused(busyErr.Message, busyErr.Code)
		return
	}

	// 4. Re-resolve @file attachments fresh from disk (re-running full symlink + secret + size checks)
	// and combine with the stored validated image payloads.
	input := runtime.PromptInput{
		Text:   item.Text,
		Images: cloneResolvedImages(item.Images),
	}
	if len(item.FileRefs) > 0 {
		fileInput, fileErr := m.resolvePromptInput(cs.rec.ProjectPath, "", item.FileRefs)
		if fileErr != nil {
			restoreAsPaused(fileErr.Message, fileErr.Code)
			return
		}
		input.Files = fileInput.Files
	}
	if !input.HasContent() {
		restoreAsPaused("prompt text or attachments required", protocol.ErrBadRequest)
		return
	}

	// 5. Final pre-send check: abort dispatch cleanly if stopping, cleared (rewind/prune),
	// paused concurrently (e.g. plain Stop or machine readonly switch), or read-only mode is active.
	if m.isStopping() || ctx.Err() != nil {
		m.finishQueuedDispatchDropped(item, gen)
		return
	}
	m.queueMu.Lock()
	q := m.promptQueues[key]
	if q == nil || q.generation != gen {
		m.queueMu.Unlock()
		m.finishQueuedDispatchDropped(item, gen)
		return
	}
	if q.paused {
		existingReason := q.pauseReason
		m.queueMu.Unlock()
		restoreAsPaused(existingReason, "")
		return
	}
	// Discard any stale OnNativeTurnFinished from a prior turn before starting the new turn.
	q.turnFinishedWhileDraining = false
	q.turnErrWhileDraining = nil
	m.queueMu.Unlock()

	if checker := m.policyChecker(); (checker != nil && checker.Mode() == config.ModeReadOnly) || (checker == nil && m.currentConfig() != nil && m.currentConfig().Mode == config.ModeReadOnly) {
		restoreAsPaused("machine is in read-only kill-switch mode", protocol.ErrMachineReadOnly)
		return
	}

	// 6. Execute the native send path.
	if sendErr := m.executeNativeSend(ctx, item.AgentType, item.SessionID, cs, st, item.Text, input, cloneConfigPatch(item.Patch), item.MarkRemoteOrigin); sendErr != nil {
		restoreAsPaused(sendErr.Message, sendErr.Code)
		return
	}

	// 7. Dispatch succeeded: release image byte accounting, clear draining, and handle any fast turn completion.
	m.recordAudit("auto_dispatch_prompt", "ok", fmt.Sprintf("agent=%s session=%s queue_id=%s images=%d files=%d",
		item.AgentType, item.SessionID, item.QueueID, len(input.Images), len(input.Files)))

	var pendingFinish bool
	var pendingErr error
	m.queueMu.Lock()
	m.subtractQueuedImageBytesLocked(item.ImageBytes)
	if curQ := m.promptQueues[key]; curQ != nil {
		curQ.draining = false
		pendingFinish = curQ.turnFinishedWhileDraining
		pendingErr = curQ.turnErrWhileDraining
		curQ.turnFinishedWhileDraining = false
		curQ.turnErrWhileDraining = nil
		if len(curQ.items) == 0 {
			curQ.paused = false
			curQ.pauseReason = ""
			curQ.interruptTargetID = ""
			delete(m.promptQueues, key)
		}
	}
	m.queueMu.Unlock()

	m.emitQueueUpdated(ctx, item.AgentType, item.SessionID)
	m.NotifySessionStateChanged(ctx, item.AgentType, item.SessionID)

	if pendingFinish && !m.isStopping() {
		rt := m.runtimeMgr()
		if rt == nil || !rt.IsSessionBusy(item.AgentType, item.SessionID) {
			m.OnNativeTurnFinished(ctx, item.AgentType, item.SessionID, pendingErr)
		}
	}
}
