package runtime

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) handleTurnFinished(key SessionKey, outcome protocol.TurnOutcome) {
	now := m.now()
	nowUnix := now.Unix()
	if outcome.OccurredAt == 0 {
		outcome.OccurredAt = nowUnix
	}

	var existed, stopping, ignored bool
	var wasCancelling bool
	var cancelGen uint64
	var turnRef *activeTurnState
	var turnBaseSeq int64
	var clonedSegs []protocol.LiveSegment
	var hasFlushEv bool
	var flushEv protocol.SessionLiveUpdateEvent
	var scanSessionNow func(ctx context.Context, agentType, sessionID string)

	m.mu.Lock()
	stopping = m.stopping
	scanSessionNow = m.callbacks.ScanSessionNow
	if ms, ok := m.sessions[key]; ok && !stopping {
		existed = true
		if outcome.TurnID != "" && ms.activeTurn != nil && ms.activeTurn.turnID != "" && ms.activeTurn.turnID != outcome.TurnID {
			ignored = true
		} else if !ms.cancelling && ms.activeTurn == nil && ms.status != "running" && ms.status != "waiting_input" {
			ignored = true
		} else {
			ms.stopTimersLocked()
			wasCancelling = ms.cancelling
			cancelGen = ms.cancelGen
			turnRef = ms.activeTurn
			if ms.activeTurn != nil {
				ms.activeTurn.sealAllSegments(nowUnix)
				turnBaseSeq = ms.activeTurn.turnBaseSeq
				clonedSegs = ms.activeTurn.cloneSegments()
				if outcome.TurnID == "" {
					outcome.TurnID = ms.activeTurn.turnID
				}
				if outcome.State == "" && outcome.Error == "" && ms.activeTurn.truncated {
					outcome.State = "truncated"
				} else if outcome.State == "completed" && ms.activeTurn.truncated {
					outcome.State = "truncated"
				}
			}
			if ms.streamDirty && !wasCancelling && len(clonedSegs) > 0 {
				ms.bumpRevision()
				flushEv = m.buildLiveUpdateEventLocked(ms, false, nil)
				hasFlushEv = true
			}
			ms.streamDirty = false
		}
	}
	m.mu.Unlock()

	if !existed || stopping || ignored {
		return
	}
	if hasFlushEv && m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, flushEv)
	}

	if wasCancelling {
		outcome.State = "cancelled"
		if outcome.StopReason == "" {
			outcome.StopReason = "cancelled"
		}
		outcome.Error = ""
	} else {
		if outcome.State == "" {
			if outcome.Error != "" {
				outcome.State = "error"
			} else {
				outcome.State = "completed"
			}
		}
		if outcome.Error != "" {
			outcome.Error = protocol.SanitizeErrorSummary(outcome.Error)
		}
	}

	// Targeted single-session rescan before releasing activeTurn ownership so disk
	// transcript state is up-to-date and we can detect unpersisted partial output.
	if scanSessionNow != nil {
		scanCtx, cancel := context.WithTimeout(m.baseCtx, time.Second)
		scanSessionNow(scanCtx, key.AgentType, key.SessionID)
		cancel()
	}

	keepUnpersisted := false
	if isAbnormalOutcomeState(outcome.State) && len(clonedSegs) > 0 {
		latestAssistantSeq, _ := m.lookupSessionSeqWatermark(key)
		if latestAssistantSeq <= turnBaseSeq {
			keepUnpersisted = true
		}
	}

	bgStillRunning := !wasCancelling &&
		outcome.State != "cancelled" &&
		outcome.State != "error" &&
		outcome.State != "interrupted" &&
		!strings.HasPrefix(outcome.TurnID, "wakeup-") &&
		clidesc.HasBackgroundRunState(key.AgentType) &&
		m.checkAdapterStillRunning(key)

	var clearedIDs []string
	var resetEv protocol.SessionLiveUpdateEvent
	var rev uint64
	var finalStatus string
	var turnErr error

	m.mu.Lock()
	stopping = m.stopping
	ms, ok := m.sessions[key]
	if !ok || stopping {
		m.mu.Unlock()
		return
	}
	// If a brand-new turn started or another finish/cancel raced while ScanSessionNow was running, do not clobber it.
	if ms.activeTurn != turnRef {
		m.mu.Unlock()
		return
	}
	if wasCancelling && (!ms.cancelling || ms.cancelGen != cancelGen) {
		m.mu.Unlock()
		return
	}
	if !wasCancelling && turnRef == nil && ms.status != "running" && ms.status != "waiting_input" {
		m.mu.Unlock()
		return
	}
	ms.stopTimersLocked()
	ms.streamDirty = false
	ms.activeTurn = nil
	ms.hasExecutedTurn = true
	ms.turnFinishedSeq++
	ms.cancelling = false
	ms.backgroundRunning = bgStillRunning
	ocCopy := outcome
	ms.lastOutcome = &ocCopy
	if len(clonedSegs) > 0 {
		ms.lastCompletedMarkdown = strings.TrimSpace(joinLiveSegmentsMarkdown(clonedSegs))
	} else {
		ms.lastCompletedMarkdown = ""
	}
	if keepUnpersisted {
		ms.unpersistedPartialSegments = clonedSegs
	} else {
		ms.unpersistedPartialSegments = nil
	}

	var liveAct *protocol.LiveActivity
	if !wasCancelling && (outcome.State == "error" || outcome.State == "interrupted") {
		errMsg := outcome.Error
		if errMsg == "" {
			errMsg = "Agent turn failed"
		}
		ms.status = "error"
		ms.backgroundRunning = false
		ms.lastError = errMsg
		ms.lastErrorAt = nowUnix
		act := protocol.LiveActivity{Phase: "error", Label: errMsg, UpdatedAt: nowUnix}
		ms.activity = &act
		cp := act
		liveAct = &cp
		turnErr = errors.New(errMsg)
	} else {
		ms.status = "idle"
		ms.lastError = ""
		ms.lastErrorAt = 0
		ms.activity = nil
		if !bgStillRunning {
			liveAct = &protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: nowUnix}
		}
	}
	clearedIDs = append(clearedIDs, ms.pendingOrder...)
	ms.pendingOrder = nil
	ms.pending = make(map[string]protocol.PendingInteraction)
	ms.resolving = make(map[string]bool)
	ms.lastActiveAt = now
	rev = ms.bumpRevision()
	finalStatus = ms.liveEventStatusLocked()
	resetEv = m.buildLiveUpdateEventLocked(ms, true, &ocCopy)
	resetEv.Activity = liveAct
	m.mu.Unlock()

	for _, id := range clearedIDs {
		if m.callbacks.OnInteractionResolved != nil {
			m.callbacks.OnInteractionResolved(m.baseCtx, protocol.InteractionResolvedEvent{
				MachineID:     m.cfg.MachineID,
				AgentType:     key.AgentType,
				SessionID:     key.SessionID,
				InteractionID: id,
				LiveRevision:  rev,
				Status:        finalStatus,
			})
		}
		m.notifyInteractionResolvedListeners(key, id)
	}
	if m.callbacks.OnLiveUpdate != nil {
		m.callbacks.OnLiveUpdate(m.baseCtx, resetEv)
	}
	if m.callbacks.OnTurnFinished != nil {
		m.callbacks.OnTurnFinished(m.baseCtx, key.AgentType, key.SessionID, turnErr)
	}
	if m.callbacks.OnSessionUpdated != nil {
		m.callbacks.OnSessionUpdated(m.baseCtx, key.AgentType, key.SessionID)
	}

	m.listenersMu.RLock()
	turnListeners := make([]func(SessionKey, error), len(m.turnFinishedListeners))
	copy(turnListeners, m.turnFinishedListeners)
	m.listenersMu.RUnlock()
	for _, fn := range turnListeners {
		fn(key, turnErr)
	}

	if bgStillRunning && !m.checkAdapterStillRunning(key) {
		m.FinishBackgroundWakeup(key.AgentType, key.SessionID)
	}
}

func (m *Manager) handleProcessExited(agentType string, sessionIDs []string, err error) {
	type cleared struct {
		key        SessionKey
		wasActive  bool
		pendingIDs []string
		rev        uint64
		turnID     string
	}
	var affected []cleared

	m.mu.Lock()
	stopping := m.stopping
	targetSet := make(map[string]bool, len(sessionIDs))
	for _, sid := range sessionIDs {
		targetSet[sid] = true
	}
	for key, ms := range m.sessions {
		if key.AgentType != agentType {
			continue
		}
		if len(targetSet) > 0 && !targetSet[key.SessionID] {
			continue
		}
		ms.stopTimersLocked()
		wasActive := ms.status == "running" || ms.status == "waiting_input" || len(ms.pending) > 0
		var tid string
		if ms.activeTurn != nil {
			tid = ms.activeTurn.turnID
		}
		rev := ms.bumpRevision()
		affected = append(affected, cleared{
			key:        key,
			wasActive:  wasActive,
			pendingIDs: append([]string(nil), ms.pendingOrder...),
			rev:        rev,
			turnID:     tid,
		})
		delete(m.sessions, key)
	}
	m.mu.Unlock()

	if stopping {
		return
	}
	nowUnix := m.now().Unix()
	exitErr := err
	if exitErr == nil {
		exitErr = fmt.Errorf("%s runtime process exited unexpectedly", agentType)
	}
	sanitizedExit := protocol.SanitizeErrorSummary(exitErr.Error())
	if sanitizedExit == "" {
		sanitizedExit = fmt.Sprintf("%s runtime process exited unexpectedly", agentType)
	}
	for _, a := range affected {
		status := "idle"
		var oc *protocol.TurnOutcome
		if a.wasActive {
			status = "error"
			oc = &protocol.TurnOutcome{
				TurnID:     a.turnID,
				State:      "interrupted",
				Error:      sanitizedExit,
				OccurredAt: nowUnix,
			}
		}
		for _, id := range a.pendingIDs {
			if m.callbacks.OnInteractionResolved != nil {
				m.callbacks.OnInteractionResolved(m.baseCtx, protocol.InteractionResolvedEvent{
					MachineID:     m.cfg.MachineID,
					AgentType:     a.key.AgentType,
					SessionID:     a.key.SessionID,
					InteractionID: id,
					LiveRevision:  a.rev,
					Status:        status,
				})
			}
			m.notifyInteractionResolvedListeners(a.key, id)
		}
		if m.callbacks.OnLiveUpdate != nil {
			act := &protocol.LiveActivity{Phase: "idle", Label: "", UpdatedAt: nowUnix}
			if a.wasActive {
				act = &protocol.LiveActivity{Phase: "error", Label: sanitizedExit, UpdatedAt: nowUnix}
			}
			m.callbacks.OnLiveUpdate(m.baseCtx, protocol.SessionLiveUpdateEvent{
				MachineID:    m.cfg.MachineID,
				AgentType:    a.key.AgentType,
				SessionID:    a.key.SessionID,
				Activity:     act,
				ResetStream:  true,
				LiveRevision: a.rev,
				Status:       status,
				Outcome:      oc,
			})
		}
		if a.wasActive && m.callbacks.OnTurnFinished != nil {
			m.callbacks.OnTurnFinished(m.baseCtx, a.key.AgentType, a.key.SessionID, exitErr)
		}
		if m.callbacks.OnSessionUpdated != nil {
			m.callbacks.OnSessionUpdated(m.baseCtx, a.key.AgentType, a.key.SessionID)
		}
	}
	if err != nil && m.callbacks.Audit != nil {
		m.callbacks.Audit("runtime_process_exit", "error", fmt.Sprintf("agent=%s err=%v", agentType, err))
	}
}
