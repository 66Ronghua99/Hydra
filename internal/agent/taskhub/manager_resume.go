package taskhub

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
)

// tryLaunchResumeInPlace attempts to continue a retried run inside the previous attempt's
// worktree and native runtime session (Level 1). If the existing worktree is intact but the
// prior session cannot be reopened, it falls back to starting a fresh session inside the SAME
// worktree so half-finished edits are preserved (Level 2). Returns false only when the caller
// should proceed with a clean fresh worktree / session provision in this same attempt.
func (m *Manager) tryLaunchResumeInPlace(
	ctx context.Context,
	runCtx context.Context,
	task Task,
	run TaskRun,
	bot BotSpec,
	reg *ScopeRegistry,
	eff EffectivePolicy,
	rc *RunTokenContext,
	patch runtime.ConfigPatch,
) bool {
	runs, err := m.store.ListRuns(ctx, task.ID)
	if err != nil {
		return false
	}
	var prevRun *TaskRun
	for i := len(runs) - 1; i >= 0; i-- {
		if runs[i].ID == run.ID {
			continue
		}
		if strings.TrimSpace(runs[i].WorktreePath) != "" || strings.TrimSpace(runs[i].SessionID) != "" {
			cp := runs[i]
			prevRun = &cp
			break
		}
	}
	if prevRun == nil {
		return false
	}

	workDir := ""
	wtPath := ""
	branchName := prevRun.BranchName
	ephemeralDir := ""
	worktreeValid := false
	wtInherited := prevRun.WorktreeInherited

	switch eff.WorkspaceMode {
	case WorkspaceWorktree, WorkspaceBranchWorktree:
		if strings.TrimSpace(prevRun.WorktreePath) == "" ||
			m.validateResumableWorktree(prevRun.WorktreePath) != nil ||
			!isValidGitWorktree(runCtx, prevRun.WorktreePath) {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: "Prior worktree unavailable or invalid; falling back to fresh worktree",
			})
			return false
		}
		if !m.tryReserveWorktree(runCtx, prevRun.WorktreePath, run.ID) {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: "Prior worktree actively in use by another run; falling back to fresh worktree",
			})
			return false
		}
		wtPath = prevRun.WorktreePath
		workDir = wtPath
		worktreeValid = true
		wtInherited = false
	case WorkspaceInheritWorktree:
		if strings.TrimSpace(prevRun.WorktreePath) == "" ||
			m.validateResumableWorktree(prevRun.WorktreePath) != nil ||
			!isValidGitWorktree(runCtx, prevRun.WorktreePath) {
			return false
		}
		if !m.tryReserveWorktree(runCtx, prevRun.WorktreePath, run.ID) {
			return false
		}
		wtPath = prevRun.WorktreePath
		workDir = wtPath
		worktreeValid = true
	case WorkspaceNone:
		ephemeralDir, err = os.MkdirTemp("", "hydra-ws-*")
		if err != nil {
			return false
		}
		_ = os.Chmod(ephemeralDir, 0o700)
		workDir = ephemeralDir
	case WorkspaceReadOnly, WorkspaceDirect:
		if task.ProjectRoot != "" {
			if !m.isPathAllowed(task.ProjectRoot) {
				return false
			}
			workDir = task.ProjectRoot
		} else {
			ephemeralDir, err = os.MkdirTemp("", "hydra-ws-*")
			if err != nil {
				return false
			}
			_ = os.Chmod(ephemeralDir, 0o700)
			workDir = ephemeralDir
		}
	default:
		return false
	}

	verifyClean, baseHEAD, baseStatus := captureReadOnlyBaseline(runCtx, eff.WorkspaceMode, workDir)
	m.mu.Lock()
	stillActive := m.runsByID[run.ID] == rc && rc.State == runStateActive
	if stillActive {
		rc.WorkDir = workDir
		rc.BranchName = branchName
		rc.WorktreeInherited = wtInherited
		rc.VerifyCleanTree = verifyClean
		rc.BaselineGitHEAD = baseHEAD
		rc.BaselineGitStatus = baseStatus
		rc.EphemeralDir = ephemeralDir
	}
	m.mu.Unlock()
	if !stillActive || m.isReadOnly() {
		if wtPath != "" {
			m.releaseWorktree(wtPath, run.ID)
		}
		if ephemeralDir != "" {
			_ = os.RemoveAll(ephemeralDir)
		}
		m.revokeRun(run.ID, true)
		return true
	}

	// Level 1: Reuse existing session + existing workspace.
	manualResume := task.NextAttemptMode == RetryStrategyResume
	resumeNote := strings.TrimSpace(task.ResumeNote)
	if strings.TrimSpace(prevRun.SessionID) != "" && prevRun.AgentType == eff.CLI {
		sKey := runtime.SessionKey{AgentType: eff.CLI, SessionID: prevRun.SessionID}
		m.mu.Lock()
		if m.runsByID[run.ID] != rc || rc.State == runStateClosed {
			m.mu.Unlock()
			return true
		}
		var reclaimedDS *drainingSession
		if ds := m.drainingSessions[sKey]; ds != nil {
			delete(m.drainingSessions, sKey)
			reclaimedDS = ds
		}
		rc.SessionID = prevRun.SessionID
		rc.WatchdogTask = task
		rc.WatchdogRun = run
		rc.WatchdogBot = bot
		if eff.TimeoutSec > 0 && rc.TimeoutSec == 0 {
			rc.TimeoutSec = eff.TimeoutSec
		}
		m.runsBySession[sKey] = rc
		m.mu.Unlock()

		if reclaimedDS != nil {
			var oldEph string
			reclaimedDS.closeOnce.Do(func() {
				oldEph = reclaimedDS.ephDir
			})
			reclaimedDS.signal()
			if oldEph != "" {
				_ = os.RemoveAll(oldEph)
			}
		}

		promptNote := resumeNote
		if promptNote == "" && !manualResume {
			promptNote = "Automatic in-place resume after previous attempt ended"
		}
		resumePrompt := m.buildResumePrompt(task, run, *prevRun, rc, promptNote)
		if rpcErr := m.rt.SendPrompt(runCtx, eff.CLI, prevRun.SessionID, workDir, runtime.PromptInput{Text: resumePrompt}, patch); rpcErr == nil {
			m.mu.Lock()
			detaching := m.shuttingDown
			m.mu.Unlock()
			persistCtx := context.WithoutCancel(ctx)
			_ = m.store.UpdateRunDetails(persistCtx, run.ID, eff.CLI, prevRun.SessionID, wtPath, branchName, wtInherited)
			m.persistRunCheckpointForContext(persistCtx, rc)
			_ = m.store.UpdateTaskRunBinding(persistCtx, task.ID, run.ID, prevRun.SessionID, branchName, eff.CLI)
			evSummary := fmt.Sprintf("Auto-resumed in-place (attempt %d, session %s)", run.Attempt, prevRun.SessionID)
			if manualResume {
				evSummary = fmt.Sprintf("Resumed in-place (attempt %d, session %s)", run.Attempt, prevRun.SessionID)
			}
			_, _ = m.store.AppendEvent(persistCtx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: evSummary,
				Detail:  map[string]any{"worktree_path": wtPath, "branch": branchName, "session_id": prevRun.SessionID},
			})
			if detaching {
				return true
			}
			if updated, getErr := m.store.GetTask(ctx, task.ID); getErr == nil {
				m.emitTaskUpdated(*updated)
			}
			m.startRunTimeoutWatchdog(runCtx, task, run, bot, rc, eff.TimeoutSec)
			return true
		} else {
			m.mu.Lock()
			if m.runsBySession[sKey] == rc {
				delete(m.runsBySession, sKey)
			}
			if rc.SessionID == prevRun.SessionID {
				rc.SessionID = ""
			}
			m.mu.Unlock()
			if reclaimedDS != nil && m.rt != nil {
				m.rt.CloseSession(context.WithoutCancel(m.baseCtx), eff.CLI, prevRun.SessionID)
			}
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: "In-place session resume failed (" + truncateUTF8(rpcErr.Message, 180) + "); falling back",
			})
		}
	}

	// Level 2: Existing worktree is valid, so preserve its edits with a fresh native session.
	if worktreeValid && wtPath != "" {
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    "lifecycle",
			Summary: fmt.Sprintf("Claimed by %s (%s, attempt %d, reusing existing worktree %s)", bot.ID, eff.CLI, run.Attempt, branchName),
		})
		preamble := m.buildBotPreamble(task, run, bot, reg, rc) +
			"\n## Existing Worktree Continuation\n" +
			"You are continuing inside the existing worktree from the prior attempt (the previous CLI session could not be resumed).\n" +
			"Inspect `git status` and `git diff` first so you build directly on the existing edits instead of redoing work.\n"
		if resumeNote != "" {
			preamble += fmt.Sprintf("- Resume Note: %s\n", truncateUTF8(resumeNote, 600))
		}
		if wtPath != "" || branchName != "" {
			_ = m.store.UpdateRunDetails(ctx, run.ID, eff.CLI, "", wtPath, branchName, wtInherited)
		}
		sessionID, _, rpcErr := m.rt.CreateSession(runCtx, eff.CLI, workDir, runtime.PromptInput{Text: preamble}, patch)
		if rpcErr != nil {
			if m.isShuttingDown() {
				return true
			}
			m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("runtime CreateSession failed: %s", rpcErr.Message))
			return true
		}
		sKey := runtime.SessionKey{AgentType: eff.CLI, SessionID: sessionID}
		m.mu.Lock()
		if m.runsByID[run.ID] != rc || rc.State == runStateClosed {
			m.mu.Unlock()
			m.rt.CloseSession(context.WithoutCancel(m.baseCtx), eff.CLI, sessionID)
			return true
		}
		rc.SessionID = sessionID
		rc.WatchdogTask = task
		rc.WatchdogRun = run
		rc.WatchdogBot = bot
		if eff.TimeoutSec > 0 && rc.TimeoutSec == 0 {
			rc.TimeoutSec = eff.TimeoutSec
		}
		m.runsBySession[sKey] = rc
		detaching := m.shuttingDown
		m.mu.Unlock()

		persistCtx := context.WithoutCancel(ctx)
		_ = m.store.UpdateRunDetails(persistCtx, run.ID, eff.CLI, sessionID, wtPath, branchName, wtInherited)
		m.persistRunCheckpointForContext(persistCtx, rc)
		_ = m.store.UpdateTaskRunBinding(persistCtx, task.ID, run.ID, sessionID, branchName, eff.CLI)
		if detaching {
			return true
		}
		if updated, getErr := m.store.GetTask(ctx, task.ID); getErr == nil {
			m.emitTaskUpdated(*updated)
		}
		m.reconcilePendingRuntimeInteractions(sKey)
		m.startRunTimeoutWatchdog(runCtx, task, run, bot, rc, eff.TimeoutSec)
		return true
	}

	// Non-worktree mode where session resume failed: reset ephemeral dir and fall back to fresh CreateSession.
	if ephemeralDir != "" {
		m.mu.Lock()
		if rc.EphemeralDir == ephemeralDir {
			rc.EphemeralDir = ""
		}
		m.mu.Unlock()
		_ = os.RemoveAll(ephemeralDir)
	}
	return false
}
