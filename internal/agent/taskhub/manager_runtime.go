package taskhub

import (
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Runtime Event Listeners, Background Idle Handoff & Bot Interaction Bridge ---

// OnAdapterBackgroundIdle wakes any deferred premature-idle reminder waiter for (agentType, sessionID)
// when watcher observes that an out-of-band background runner (e.g. agy) has settled out of RUNNING.
func (m *Manager) OnAdapterBackgroundIdle(agentType, sessionID string) {
	if m == nil {
		return
	}
	key := runtime.SessionKey{AgentType: strings.TrimSpace(agentType), SessionID: strings.TrimSpace(sessionID)}
	m.mu.Lock()
	ch := m.bgIdleWaiters[key]
	m.mu.Unlock()
	if ch != nil {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (m *Manager) onRuntimePermissionDecision(key runtime.SessionKey, dec runtime.PermissionDecision) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	rc := m.runsBySession[key]
	if rc == nil || rc.State != runStateActive {
		m.mu.Unlock()
		if m.draftRunner != nil {
			m.draftRunner.OnPermissionDecision(key, dec)
		}
		return
	}
	taskID := rc.TaskID
	runID := rc.RunID
	m.mu.Unlock()

	title := strings.TrimSpace(dec.ToolTitle)
	if title == "" {
		title = strings.TrimSpace(dec.ToolKind)
	}
	if title == "" {
		title = "tool permission"
	}
	summary := fmt.Sprintf("Permission %s: %s", dec.Verdict, truncateUTF8(title, 120))
	if dec.Reason != "" {
		summary += fmt.Sprintf(" (%s)", dec.Reason)
	}
	ev, err := m.store.AppendEvent(m.baseCtx, TaskEvent{
		TaskID:  taskID,
		RunID:   runID,
		Kind:    "permission.decision",
		Summary: summary,
		Detail: map[string]any{
			"tool_title": dec.ToolTitle,
			"tool_kind":  dec.ToolKind,
			"verdict":    dec.Verdict,
			"option_id":  dec.OptionID,
			"reason":     dec.Reason,
		},
	})
	if err == nil && ev != nil {
		m.emitEvent(protocol.EventTaskEventAppended, ev)
	}
}

func (m *Manager) onRuntimeTurnFinished(key runtime.SessionKey, turnErr error) {
	if m.draftRunner != nil && m.draftRunner.OnTurnFinished(key, turnErr) {
		return
	}
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	if ds := m.drainingSessions[key]; ds != nil {
		delete(m.drainingSessions, key)
		m.mu.Unlock()
		ds.signal()
		return
	}
	rc := m.runsBySession[key]
	if rc == nil || rc.State != runStateActive {
		m.mu.Unlock()
		return
	}
	taskID := rc.TaskID
	runID := rc.RunID
	botID := rc.BotID
	attempt := rc.Attempt
	cli := rc.CLI
	sessID := rc.SessionID
	workDir := rc.WorkDir
	tokenFile := rc.TokenFile
	m.wg.Add(1)
	m.mu.Unlock()
	defer m.wg.Done()

	if m.isReadOnly() || m.isShuttingDown() {
		return
	}
	task, err := m.store.GetTask(m.baseCtx, taskID)
	if err != nil || task.Status != TaskStatusRunning {
		return
	}
	if turnErr != nil {
		if m.isShuttingDown() {
			return
		}
		_, bot, _, _ := m.resolveBotForTask(m.baseCtx, task.ProjectRoot, task.Type, botID)
		var bSpec BotSpec
		if bot != nil {
			bSpec = *bot
		}
		errMsg := "runtime turn error: " + turnErr.Error()
		// Keep the runtime session warm when auto-retry will attempt an in-place resume via the scheduler.
		m.failRunAndMaybeRetryWithStatus(m.baseCtx, *task, TaskRun{ID: runID, TaskID: taskID, BotID: botID, Attempt: attempt}, bSpec, RunStatusInterrupted, false, errMsg)
		return
	}

	// Inspect structured TurnOutcome when available: abnormal outcomes (error/interrupted/truncated)
	// fail/retry immediately with the structured reason instead of sending a premature-idle Reminder.
	isWakeupTurn := false
	if m.rt != nil {
		if ol, ok := m.rt.(interface {
			LastTurnOutcome(agentType, sessionID string) (protocol.TurnOutcome, bool)
		}); ok {
			if outcome, hasOutcome := ol.LastTurnOutcome(key.AgentType, key.SessionID); hasOutcome {
				isWakeupTurn = strings.HasPrefix(outcome.TurnID, "wakeup-")
				switch outcome.State {
				case "error", "interrupted", "truncated":
					if m.isShuttingDown() {
						return
					}
					_, bot, _, _ := m.resolveBotForTask(m.baseCtx, task.ProjectRoot, task.Type, botID)
					var bSpec BotSpec
					if bot != nil {
						bSpec = *bot
					}
					reason := strings.TrimSpace(outcome.Error)
					if reason == "" {
						reason = strings.TrimSpace(outcome.StopReason)
					}
					if reason == "" {
						reason = fmt.Sprintf("runtime turn ended with state %q", outcome.State)
					}
					m.failRunAndMaybeRetryWithStatus(m.baseCtx, *task, TaskRun{ID: runID, TaskID: taskID, BotID: botID, Attempt: attempt}, bSpec, RunStatusInterrupted, false, "runtime turn "+outcome.State+": "+reason)
					return
				case "cancelled":
					return
				}
			}
		}
	}

	// For CLIs with out-of-band background execution (e.g. agy background commands/subagents),
	// defer the premature-idle Reminder until the adapter leaves its background RUNNING state.
	if m.opts.CheckAdapterStillRunning != nil && m.opts.CheckAdapterStillRunning(key.AgentType, key.SessionID) {
		m.deferPrematureIdleReminderForBackground(key, rc, taskID, runID, botID, attempt, cli, sessID, workDir, tokenFile)
		return
	}

	m.handleNormalTurnEndedWithoutFinalize(key, rc, task, runID, botID, attempt, cli, sessID, workDir, tokenFile, false, 0, isWakeupTurn)
}

func (m *Manager) deferPrematureIdleReminderForBackground(
	key runtime.SessionKey,
	rc *RunTokenContext,
	taskID, runID, botID string,
	attempt int,
	cli, sessID, workDir, tokenFile string,
) {
	var initialTurnSeq uint64
	var turnSeqProvider interface {
		TurnFinishedSeq(agentType, sessionID string) uint64
	}
	if m.rt != nil {
		if tp, ok := m.rt.(interface {
			TurnFinishedSeq(agentType, sessionID string) uint64
		}); ok {
			turnSeqProvider = tp
			initialTurnSeq = tp.TurnFinishedSeq(key.AgentType, key.SessionID)
		}
	}

	m.mu.Lock()
	if m.shuttingDown || m.runsBySession[key] != rc || rc.State != runStateActive {
		m.mu.Unlock()
		return
	}
	if prevCh := m.bgIdleWaiters[key]; prevCh != nil {
		select {
		case prevCh <- struct{}{}:
		default:
		}
	}
	rc.BackgroundWaiting = true
	rc.BackgroundWaitGen++
	waitGen := rc.BackgroundWaitGen
	wakeCh := make(chan struct{}, 1)
	m.bgIdleWaiters[key] = wakeCh
	pollInterval := m.opts.BackgroundPollInterval
	waitCap := m.opts.BackgroundWaitCap
	m.wg.Add(1)
	m.mu.Unlock()

	go func() {
		defer m.wg.Done()
		defer func() {
			m.mu.Lock()
			if rc.BackgroundWaitGen == waitGen {
				rc.BackgroundWaiting = false
				if m.bgIdleWaiters[key] == wakeCh {
					delete(m.bgIdleWaiters, key)
				}
			}
			m.mu.Unlock()
		}()

		ticker := time.NewTicker(pollInterval)
		defer ticker.Stop()
		capTimer := time.NewTimer(waitCap)
		defer capTimer.Stop()

		for {
			capReached := false
			select {
			case <-m.baseCtx.Done():
				return
			case <-capTimer.C:
				capReached = true
			case <-wakeCh:
			case <-ticker.C:
			}

			if m.isReadOnly() || m.isShuttingDown() {
				return
			}
			m.mu.Lock()
			stillActive := !m.shuttingDown && m.runsBySession[key] == rc && rc.State == runStateActive && rc.BackgroundWaitGen == waitGen
			m.mu.Unlock()
			if !stillActive {
				return
			}
			// If the runtime session is still busy (e.g. an active agy reactive-wakeup
			// turn that FinishBackgroundWakeup has not yet settled), never invoke
			// handleNormalTurnEndedWithoutFinalize: keep waiting while !capReached, or
			// yield on capReached so the active turn's onRuntimeTurnFinished (bounded by
			// the run's execution timeout watchdog) owns the idle transition cleanly.
			rtBusy := false
			if m.rt != nil {
				if bl, ok := m.rt.(interface {
					IsSessionBusy(agentType, sessionID string) bool
				}); ok {
					rtBusy = bl.IsSessionBusy(key.AgentType, key.SessionID)
				}
			}
			// Check TurnFinishedSeq AFTER IsSessionBusy so that if runtime.Manager's
			// handleTurnFinished transitioned IsSessionBusy -> false right before our
			// check, we are guaranteed to observe the incremented turnFinishedSeq and
			// yield to that turn's onRuntimeTurnFinished callback.
			if turnSeqProvider != nil && turnSeqProvider.TurnFinishedSeq(key.AgentType, key.SessionID) > initialTurnSeq {
				return
			}
			if rtBusy {
				if capReached {
					return
				}
				continue
			}
			if !capReached && m.opts.CheckAdapterStillRunning != nil && m.opts.CheckAdapterStillRunning(key.AgentType, key.SessionID) {
				continue
			}

			task, err := m.store.GetTask(m.baseCtx, taskID)
			if err != nil || task == nil || task.Status != TaskStatusRunning {
				return
			}
			m.handleNormalTurnEndedWithoutFinalize(key, rc, task, runID, botID, attempt, cli, sessID, workDir, tokenFile, true, waitGen, false)
			return
		}
	}()
}

func (m *Manager) handleNormalTurnEndedWithoutFinalize(
	key runtime.SessionKey,
	rc *RunTokenContext,
	task *Task,
	runID, botID string,
	attempt int,
	cli, sessID, workDir, tokenFile string,
	fromBgWaiter bool,
	expectedWaitGen uint64,
	isWakeupTurn bool,
) {
	m.mu.Lock()
	if m.shuttingDown || m.runsBySession[key] != rc || rc.State != runStateActive {
		m.mu.Unlock()
		return
	}
	if fromBgWaiter && rc.BackgroundWaitGen != expectedWaitGen {
		// Already disarmed by an intervening onRuntimeTurnFinished (e.g. FinishBackgroundWakeup).
		m.mu.Unlock()
		return
	}
	// Disarm any active background waiter so FinishBackgroundWakeup and OnAdapterBackgroundIdle
	// cannot both invoke handleNormalTurnEndedWithoutFinalize for the same idle transition.
	if rc.BackgroundWaiting {
		rc.BackgroundWaitGen++
		rc.BackgroundWaiting = false
		if ch := m.bgIdleWaiters[key]; ch != nil {
			delete(m.bgIdleWaiters, key)
			select {
			case ch <- struct{}{}:
			default:
			}
		}
	}
	if rc.ReminderInFlight && isWakeupTurn {
		// A reminder SendPrompt goroutine is already in flight; do not treat an
		// overlapping synthetic reactive-wakeup settlement (FinishBackgroundWakeup)
		// as the Bot ignoring the reminder. Record that the wakeup turn ended during
		// flight so the goroutine can retry immediately if SendPrompt bounces with ErrSessionBusy.
		rc.ReminderRetryPending = true
		m.mu.Unlock()
		return
	}
	if !rc.ReminderSent && m.rt != nil && sessID != "" {
		rc.ReminderSent = true
		rc.ReminderInFlight = true
		rc.ReminderRetryPending = false
		m.wg.Add(1)
		m.mu.Unlock()
		m.persistRunCheckpointForContext(m.baseCtx, rc)
		prefix := m.runCLIPrefix(tokenFile)
		reminder := fmt.Sprintf("Reminder: your turn ended without finalizing the task. Please run `%s task complete --summary \"...\"` or `%s task ask --prompt \"...\"`.", prefix, prefix)
		taskID := task.ID
		go func() {
			defer m.wg.Done()
			clearInFlight := func(revertReminderSent bool) {
				m.mu.Lock()
				if m.runsBySession[key] == rc {
					rc.ReminderInFlight = false
					rc.ReminderRetryPending = false
					if revertReminderSent && !m.shuttingDown && rc.State == runStateActive {
						rc.ReminderSent = false
					}
				}
				m.mu.Unlock()
			}
			for sendAttempt := 0; sendAttempt < 2; sendAttempt++ {
				if m.isReadOnly() || m.isShuttingDown() {
					shuttingDown := m.isShuttingDown()
					clearInFlight(!shuttingDown)
					if !shuttingDown {
						m.persistRunCheckpointForContext(m.baseCtx, rc)
					}
					return
				}
				rpcErr := m.rt.SendPrompt(m.baseCtx, cli, sessID, workDir, runtime.PromptInput{Text: reminder}, runtime.ConfigPatch{UseBotBroker: true})
				if rpcErr == nil {
					clearInFlight(false)
					return
				}
				if rpcErr.Code == protocol.ErrSessionBusy {
					// Another turn (e.g. reactive wakeup) was active when SendPrompt ran.
					// If that turn already finished while SendPrompt was in flight
					// (ReminderRetryPending == true), retry SendPrompt once now; otherwise
					// clear ReminderSent so that turn's onRuntimeTurnFinished delivers it.
					retryNow := false
					m.mu.Lock()
					if m.runsBySession[key] == rc {
						if rc.ReminderRetryPending && sendAttempt == 0 && !m.shuttingDown && rc.State == runStateActive {
							rc.ReminderRetryPending = false
							retryNow = true
						} else {
							rc.ReminderInFlight = false
							rc.ReminderRetryPending = false
							if !m.shuttingDown && rc.State == runStateActive {
								rc.ReminderSent = false
							}
						}
					}
					m.mu.Unlock()
					if retryNow {
						continue
					}
					m.persistRunCheckpointForContext(m.baseCtx, rc)
					return
				}
				clearInFlight(false)
				if m.isShuttingDown() {
					return
				}
				curTask, tErr := m.store.GetTask(m.baseCtx, taskID)
				if tErr != nil || curTask == nil || curTask.Status != TaskStatusRunning {
					return
				}
				_, bot, _, _ := m.resolveBotForTask(m.baseCtx, curTask.ProjectRoot, curTask.Type, botID)
				var bSpec BotSpec
				if bot != nil {
					bSpec = *bot
				}
				errMsg := fmt.Sprintf("failed to send reminder prompt: %s", rpcErr.Message)
				m.failRunAndMaybeRetryWithStatus(m.baseCtx, *curTask, TaskRun{ID: runID, TaskID: curTask.ID, BotID: botID, Attempt: attempt}, bSpec, RunStatusInterrupted, false, errMsg)
				return
			}
		}()
		return
	}
	m.mu.Unlock()

	if m.isShuttingDown() {
		return
	}
	_, bot, _, _ := m.resolveBotForTask(m.baseCtx, task.ProjectRoot, task.Type, botID)
	var bSpec BotSpec
	if bot != nil {
		bSpec = *bot
	}
	_, cliDisplay := m.resolveCLIBinary()
	m.failRunAndMaybeRetry(m.baseCtx, *task, TaskRun{ID: runID, TaskID: task.ID, BotID: botID, Attempt: attempt}, bSpec, fmt.Sprintf("bot exited without calling %s task complete", cliDisplay))
}
