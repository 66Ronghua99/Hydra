package taskhub

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Scheduler & Execution ---

func (m *Manager) scheduleOnce(ctx context.Context) {
	if m.isReadOnly() || m.isShuttingDown() || ctx.Err() != nil {
		return
	}
	// Fast short-circuit: if zero non-archived ready tasks exist anywhere in tasks.db
	// (single covering index lookup on idx_tasks_claim), skip YAML registry loading
	// and all per-bot ClaimNextReady transactions.
	readyScopes, err := m.store.ListReadyProjectRoots(ctx)
	if err == nil && len(readyScopes) == 0 {
		return
	}
	var scopes []string
	if err == nil {
		scopes = make([]string, 0, len(readyScopes))
		for _, sc := range readyScopes {
			if sc == "" || m.isPathAllowed(sc) {
				scopes = append(scopes, sc)
			}
		}
		if len(scopes) == 0 {
			return
		}
	} else {
		scopes = m.collectScopes(ctx)
	}

	// Load global registry once so global bots can also serve project scopes lacking a local acceptor.
	globalReg, _ := m.loadRegistryForScope("")
	var globalRep ValidationReport
	if globalReg != nil {
		globalRep = ValidateRegistry(globalReg, m.currentConfig())
	}

	for _, sc := range scopes {
		reg, err := m.loadRegistryForScope(sc)
		if err != nil {
			continue
		}
		rep := ValidateRegistry(reg, m.currentConfig())
		localAccepts := make(map[string]bool)
		for _, b := range reg.Bots {
			for _, a := range b.Accepts {
				localAccepts[a] = true
			}
		}

		// 1. Schedule scope-local bots.
		m.scheduleRegistryForScope(ctx, sc, sc == "", reg, rep, nil)

		// 2. For project scopes, let trusted global bots claim task types not accepted by any local project bot.
		if sc != "" && globalReg != nil && len(globalReg.Bots) > 0 {
			m.scheduleRegistryForScope(ctx, sc, true, globalReg, globalRep, localAccepts)
		}
	}
}

func (m *Manager) scheduleRegistryForScope(
	ctx context.Context,
	taskScope string,
	isGlobalBot bool,
	reg *ScopeRegistry,
	rep ValidationReport,
	excludeTypes map[string]bool,
) {
	botIDs := make([]string, 0, len(reg.Bots))
	for id := range reg.Bots {
		botIDs = append(botIDs, id)
	}
	sort.Strings(botIDs)

	for _, id := range botIDs {
		bot := reg.Bots[id]
		if rep.BotErrs[id] != "" {
			continue
		}
		if bot.EffectiveKind() == BotKindAgent && m.rt == nil {
			continue
		}
		trustStatus, enabled := m.trustStateForBot(ctx, bot)
		if trustStatus != TrustStatusTrusted {
			if trustStatus == TrustStatusModified {
				m.notifyModifiedBot(ctx, bot)
			}
			continue
		}
		if !enabled {
			continue
		}

		accepts := bot.Accepts
		if len(excludeTypes) > 0 {
			filtered := make([]string, 0, len(bot.Accepts))
			for _, a := range bot.Accepts {
				if !excludeTypes[a] {
					filtered = append(filtered, a)
				}
			}
			accepts = filtered
		}
		if len(accepts) == 0 {
			continue
		}

		var recentRuns int
		if bot.Budget.RateLimitPerHr > 0 {
			since := m.nowFunc().Add(-1 * time.Hour).Unix()
			recentRuns, _ = m.store.CountBotTasksSince(ctx, bot.ID, bot.ScopeRoot, since)
		}

		for {
			if bot.Budget.RateLimitPerHr > 0 && recentRuns >= bot.Budget.RateLimitPerHr {
				break
			}
			task, run, err := m.store.ClaimNextReady(
				ctx,
				taskScope,
				isGlobalBot,
				bot,
				reg.BotGroup[bot.ID],
				accepts,
			)
			if err != nil {
				var lockErr *TaskLockResolutionError
				if errors.As(err, &lockErr) && lockErr.TaskID != "" {
					// Only fail the task when this bot is the sole consumer or explicitly targeted,
					// preventing silent infinite scheduler spin without breaking multi-bot scopes.
					otherConsumer := false
					if lockErr.TargetBotID == "" && !excludeTypes[lockErr.TaskType] {
						for otherID, otherBot := range reg.Bots {
							if otherID == bot.ID || rep.BotErrs[otherID] != "" {
								continue
							}
							otherTrust, otherEnabled := m.trustStateForBot(ctx, otherBot)
							if otherTrust != TrustStatusTrusted || !otherEnabled {
								continue
							}
							for _, a := range otherBot.Accepts {
								if a == lockErr.TaskType {
									otherConsumer = true
									break
								}
							}
							if otherConsumer {
								break
							}
						}
					}
					if !otherConsumer {
						if updated, uErr := m.store.UpdateTaskResultIfStatus(ctx, lockErr.TaskID, TaskStatusReady, TaskStatusFailed, lockErr.Error(), nil); uErr == nil && updated {
							_, _ = m.store.AppendEvent(ctx, TaskEvent{
								TaskID:  lockErr.TaskID,
								Kind:    "error",
								Summary: "Failed to resolve resource locks",
								Detail: map[string]any{
									"bot_id": bot.ID,
									"error":  lockErr.Error(),
								},
							})
							m.emitEvent(protocol.EventTaskUpdated, map[string]any{
								"task_id":      lockErr.TaskID,
								"project_root": taskScope,
								"status":       TaskStatusFailed,
							})
						}
					}
				}
				break
			}
			if task == nil || run == nil {
				break
			}
			recentRuns++
			m.wg.Add(1)
			go func(t Task, r TaskRun, b BotSpec, registry *ScopeRegistry) {
				defer m.wg.Done()
				m.launchRun(m.baseCtx, t, r, b, registry)
			}(*task, *run, bot, reg)
		}
	}
}

func (m *Manager) notifyModifiedBot(ctx context.Context, bot BotSpec) {
	key := bot.ScopeRoot + "|" + bot.ID
	m.mu.Lock()
	if m.untrustedAlert[key] == bot.ConfigHash {
		m.mu.Unlock()
		return
	}
	m.untrustedAlert[key] = bot.ConfigHash
	m.mu.Unlock()

	m.emitEvent(protocol.EventBotRegistryUpdated, map[string]any{
		"scope_root":   bot.ScopeRoot,
		"bot_id":       bot.ID,
		"trust_status": TrustStatusModified,
	})
}

func shellQuoteArg(s string) string {
	return orch.ShellQuoteArg(s)
}

func (m *Manager) cliFallbackSearchDirs() []string {
	if m.opts.CLISearchDirs != nil {
		return m.opts.CLISearchDirs
	}
	if m.opts.LookPath != nil {
		return nil
	}
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"))
	}
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		exeDir := filepath.Dir(exe)
		if len(dirs) == 0 || dirs[0] != exeDir {
			dirs = append(dirs, exeDir)
		}
	}
	return dirs
}

func (m *Manager) lookupCLIBinary(name string) (string, bool) {
	lookFn := m.opts.LookPath
	if lookFn == nil {
		lookFn = exec.LookPath
	}
	if p, err := lookFn(name); err == nil && strings.TrimSpace(p) != "" {
		return name, true
	}
	for _, dir := range m.cliFallbackSearchDirs() {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		if abs, err := filepath.Abs(candidate); err == nil {
			candidate = abs
		} else {
			candidate = filepath.Clean(candidate)
		}
		if strings.ContainsAny(candidate, "\n\r\x00") {
			continue
		}
		if procutil.IsRunnableBinary(candidate) {
			return shellQuoteArg(candidate), true
		}
	}
	return "", false
}

// resolveCLIBinary returns both the runnable CLI command (bare name when found in PATH,
// or a shell-quoted absolute path when found in ~/.local/bin or alongside agent-server)
// and the short display name ("hydra") for prose/error messages.
func (m *Manager) resolveCLIBinary() (runnable string, display string) {
	if cmd, ok := m.lookupCLIBinary("hydra"); ok {
		return cmd, "hydra"
	}
	return "hydra", "hydra"
}

func (m *Manager) runCLIPrefix(tokenFile string) string {
	cmd, _ := m.resolveCLIBinary()
	return m.runCLIPrefixFor(cmd, tokenFile)
}

func (m *Manager) runCLIPrefixFor(cmd, tokenFile string) string {
	sock := m.opts.RunSockPath
	if sock == "" {
		sock = m.opts.SockPath
	}
	sockFlag := ""
	if sock != "" {
		sockFlag = fmt.Sprintf(" --sock %q", sock)
	}
	return fmt.Sprintf("%s%s --token-file %q", cmd, sockFlag, tokenFile)
}

func (m *Manager) writeRunTokenFile(runID, token string) (string, error) {
	dir := m.opts.TokenDir
	if dir == "" {
		tmpDir, err := os.MkdirTemp("", "hydra-tokens-*")
		if err != nil {
			return "", err
		}
		dir = tmpDir
	}
	return orch.WriteTokenFile(dir, sanitizeSlug(runID)+".tok", []byte(token+"\n"))
}

// cleanupStaleTokenFilesExcept removes leftover *.tok files in TokenDir except
// those basenames explicitly preserved for rehydrated live Bot runs.
func (m *Manager) cleanupStaleTokenFilesExcept(keepFiles map[string]bool) {
	orch.CleanupStaleTokenFiles(m.opts.TokenDir, func(name string) bool {
		return !strings.HasSuffix(name, ".tok") || keepFiles[name]
	})
}

func mintRunToken() string {
	var b [24]byte
	_, _ = rand.Read(b[:])
	return "rtk_" + hex.EncodeToString(b[:])
}

func (m *Manager) launchRun(ctx context.Context, task Task, run TaskRun, bot BotSpec, reg *ScopeRegistry) {
	eff, err := ResolveEffectivePolicy(m.currentConfig(), bot, task.PermissionGrant, task.RuntimeOverride)
	if err != nil {
		m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("policy error: %v", err))
		return
	}

	if bot.EffectiveKind() == BotKindHuman {
		m.launchHumanRun(ctx, task, run, bot, eff)
		return
	}

	token := mintRunToken()
	tokenFile, err := m.writeRunTokenFile(run.ID, token)
	if err != nil {
		m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("mint run token file: %v", err))
		return
	}

	allowedEmits := make(map[string]bool, len(bot.Emits))
	for _, e := range bot.Emits {
		allowedEmits[e] = true
	}
	baseMaxHops := bot.Budget.MaxHops
	if baseMaxHops <= 0 {
		baseMaxHops = defaultMaxHops
	}
	extraHops := task.ExtraHops
	if extraHops < 0 {
		extraHops = 0
	}
	maxHops := baseMaxHops + extraHops

	var (
		runCtx        context.Context
		cancelTimeout context.CancelFunc
		deadlineUnix  int64
	)
	if eff.TimeoutSec > 0 {
		startedAt := run.StartedAt
		if startedAt <= 0 {
			startedAt = m.nowFunc().Unix()
		}
		deadlineUnix = startedAt + int64(eff.TimeoutSec)
		runCtx, cancelTimeout = context.WithTimeout(ctx, time.Duration(eff.TimeoutSec)*time.Second)
	} else {
		runCtx, cancelTimeout = context.WithCancel(ctx)
	}
	rc := &RunTokenContext{
		Token:              token,
		TokenFile:          tokenFile,
		RunID:              run.ID,
		TaskID:             task.ID,
		BotID:              bot.ID,
		ScopeRoot:          bot.ScopeRoot,
		RootID:             task.RootID,
		HopCount:           task.HopCount,
		MaxHops:            maxHops,
		CanEmit:            eff.EmitTasks,
		AllowedEmits:       allowedEmits,
		AllowZeroEmit:      bot.EffectiveKind() == BotKindScript && bot.Script != nil && bot.Script.SilentIfNoEmit,
		CanNotify:          eff.NotifyOwner,
		WorkspaceMode:      eff.WorkspaceMode,
		ProjectRoot:        task.ProjectRoot,
		CLI:                eff.CLI,
		State:              runStateActive,
		GateCommands:       append([]CommandGateSpec(nil), bot.Gates.Commands...),
		ApprovalOnComplete: eff.ApprovalOnComplete,
		MaxRetries:         bot.Budget.MaxRetries,
		Attempt:            run.Attempt,
		DeadlineUnix:       deadlineUnix,
		CancelTimeout:      cancelTimeout,
	}

	// Register run BEFORE provisioning worktree so CancelTask/ModeReadOnly can always find & abort it.
	m.mu.Lock()
	m.tokens[token] = rc
	m.runsByID[run.ID] = rc
	m.mu.Unlock()

	patch := buildRuntimeConfigPatch(eff)

	allowLocalFallback := m.hasApprovedLocalFallback(ctx, task.ID, run.Attempt)
	if allowLocalFallback {
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    "lifecycle",
			Summary: fmt.Sprintf("Owner approved one-shot local branch fallback for attempt %d after remote fetch failure", run.Attempt),
			Detail:  map[string]any{"local_fallback": true, "attempt": run.Attempt},
		})
	}
	var resolvedBase ResolvedBase

	wantResume := bot.EffectiveKind() == BotKindAgent && !allowLocalFallback && run.Attempt > 1 &&
		task.NextAttemptMode != RetryStrategyFresh &&
		(task.NextAttemptMode == RetryStrategyResume || bot.Budget.EffectiveRetryStrategy() == RetryStrategyResume)
	if wantResume {
		if m.tryLaunchResumeInPlace(ctx, runCtx, task, run, bot, reg, eff, rc, patch) {
			return
		}
	}

	workDir := ""
	branchName := ""
	wtPath := ""
	wtInherited := false
	ephemeralDir := ""

	switch eff.WorkspaceMode {
	case WorkspaceWorktree:
		if task.ProjectRoot == "" {
			m.failRunAndMaybeRetry(ctx, task, run, bot, "worktree mode requires a git project_root")
			return
		}
		baseBranch := m.resolveBaseBranch(ctx, task)
		wtSlug := task.ID
		if run.Attempt > 1 {
			wtSlug = fmt.Sprintf("%s-a%d", task.ID, run.Attempt)
		}
		wtPath, branchName, err = m.wt.Provision(runCtx, task.ProjectRoot, bot.ID, wtSlug, baseBranch, bot.Workspace.SharedPaths,
			WithAllowLocalFallback(allowLocalFallback), WithResolvedBase(&resolvedBase))
		if err != nil {
			var fetchErr *ErrRemoteFetchFailed
			if errors.As(err, &fetchErr) {
				m.handleRemoteFetchFailed(ctx, task, run, bot, eff, fetchErr)
				return
			}
			m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("worktree provision failed: %v", err))
			return
		}
		_ = m.tryReserveWorktree(runCtx, wtPath, run.ID)
		workDir = wtPath
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    "lifecycle",
			Summary: fmt.Sprintf("Worktree provisioned on branch %s", branchName),
			Detail: map[string]any{
				"worktree_path": wtPath,
				"branch":        branchName,
				"base_ref":      resolvedBase.Ref,
				"base_commit":   resolvedBase.Commit,
			},
		})
	case WorkspaceBranchWorktree:
		if task.ProjectRoot == "" || !isValidGitWorktree(runCtx, task.ProjectRoot) {
			m.failRunAndMaybeRetry(ctx, task, run, bot, "branch_worktree mode requires a git project_root")
			return
		}
		var groupCtx map[string]any
		if task.TaskGroupID != "" {
			if tg, gErr := m.store.GetTaskGroup(ctx, task.TaskGroupID); gErr == nil && tg != nil {
				groupCtx = tg.Context
			}
		}
		targetBranch, createFrom := ResolveTargetBranch(bot, task, groupCtx)
		if targetBranch == "" {
			m.failRunAndMaybeRetry(ctx, task, run, bot, "branch_worktree mode could not resolve target branch from task fields or task group context")
			return
		}
		wtSlug := task.ID
		if run.Attempt > 1 {
			wtSlug = fmt.Sprintf("%s-a%d", task.ID, run.Attempt)
		}
		wtPath, branchName, err = m.wt.ProvisionBranch(runCtx, task.ProjectRoot, wtSlug, targetBranch, createFrom, bot.Workspace.SharedPaths,
			WithAllowLocalFallback(allowLocalFallback), WithResolvedBase(&resolvedBase))
		if err != nil {
			var checkedOutErr *ErrBranchCheckedOut
			if errors.As(err, &checkedOutErr) {
				m.handleBranchCheckedOut(ctx, task, run, bot, eff, checkedOutErr)
				return
			}
			var fetchErr *ErrRemoteFetchFailed
			if errors.As(err, &fetchErr) {
				m.handleRemoteFetchFailed(ctx, task, run, bot, eff, fetchErr)
				return
			}
			m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("branch_worktree provision failed: %v", err))
			return
		}
		_ = m.tryReserveWorktree(runCtx, wtPath, run.ID)
		workDir = wtPath
		// Persist worktree_path immediately so a racing abortActiveRun can release it before FinishRun.
		_ = m.store.UpdateRunDetails(ctx, run.ID, eff.CLI, "", wtPath, branchName, wtInherited)
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    "lifecycle",
			Summary: fmt.Sprintf("Branch worktree provisioned on %s", branchName),
			Detail: map[string]any{
				"worktree_path": wtPath,
				"branch":        branchName,
				"mode":          WorkspaceBranchWorktree,
				"base_ref":      resolvedBase.Ref,
				"base_commit":   resolvedBase.Commit,
			},
		})
	case WorkspaceInheritWorktree:
		if task.ProjectRoot == "" {
			m.failRunAndMaybeRetry(ctx, task, run, bot, "inherit_worktree mode requires a git project_root")
			return
		}
		var fallbackReason string
		wtPath, branchName, wtInherited, fallbackReason, err = m.resolveInheritedWorktree(runCtx, task, run, bot, allowLocalFallback, &resolvedBase)
		if err != nil {
			var fetchErr *ErrRemoteFetchFailed
			if errors.As(err, &fetchErr) {
				m.handleRemoteFetchFailed(ctx, task, run, bot, eff, fetchErr)
				return
			}
			m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("inherit_worktree provision failed: %v", err))
			return
		}
		workDir = wtPath
		if wtInherited {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: fmt.Sprintf("Attached to parent worktree (branch %s)", branchName),
				Detail: map[string]any{
					"worktree_path": wtPath,
					"branch":        branchName,
					"inherited":     true,
					"base_ref":      resolvedBase.Ref,
					"base_commit":   resolvedBase.Commit,
				},
			})
		} else {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  task.ID,
				RunID:   run.ID,
				Kind:    "lifecycle",
				Summary: fmt.Sprintf("Parent worktree unavailable (%s); provisioned detached fallback worktree at %s", fallbackReason, branchName),
				Detail: map[string]any{
					"worktree_path":   wtPath,
					"branch":          branchName,
					"inherited":       false,
					"fallback_reason": fallbackReason,
					"base_ref":        resolvedBase.Ref,
					"base_commit":     resolvedBase.Commit,
				},
			})
		}
	case WorkspaceNone:
		// Never expose ~/.hydra as workspace; use an isolated empty ephemeral sandbox directory.
		ephemeralDir, err = os.MkdirTemp("", "hydra-ws-*")
		if err != nil {
			m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("create ephemeral workspace: %v", err))
			return
		}
		_ = os.Chmod(ephemeralDir, 0o700)
		workDir = ephemeralDir
	case WorkspaceReadOnly, WorkspaceDirect:
		if task.ProjectRoot != "" {
			if !m.isPathAllowed(task.ProjectRoot) {
				m.failRunAndMaybeRetry(ctx, task, run, bot, "project_root outside allowed_roots")
				return
			}
			workDir = task.ProjectRoot
		} else {
			ephemeralDir, err = os.MkdirTemp("", "hydra-ws-*")
			if err != nil {
				m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("create ephemeral workspace: %v", err))
				return
			}
			_ = os.Chmod(ephemeralDir, 0o700)
			workDir = ephemeralDir
		}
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
		rc.BaseRef = resolvedBase.Ref
		rc.BaseCommit = resolvedBase.Commit
	}
	m.mu.Unlock()

	if !stillActive || m.isReadOnly() {
		if wtPath != "" {
			m.releaseWorktree(wtPath, run.ID)
			if eff.WorkspaceMode == WorkspaceBranchWorktree {
				m.releaseBranchWorktreeIfClean(context.WithoutCancel(m.baseCtx), task.ID, run.ID)
			}
		}
		if ephemeralDir != "" {
			_ = os.RemoveAll(ephemeralDir)
		}
		m.revokeRun(run.ID, true)
		return
	}

	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  task.ID,
		RunID:   run.ID,
		Kind:    "lifecycle",
		Summary: fmt.Sprintf("Claimed by %s (%s, attempt %d)", bot.ID, eff.CLI, run.Attempt),
	})

	if wtPath != "" || branchName != "" {
		_ = m.store.UpdateRunDetails(ctx, run.ID, eff.CLI, "", wtPath, branchName, wtInherited)
	}

	if bot.EffectiveKind() == BotKindScript {
		m.launchScriptRun(ctx, runCtx, task, run, bot, eff, rc, wtPath, branchName, wtInherited)
		return
	}

	preamble := m.buildBotPreamble(task, run, bot, reg, rc)

	sessionID, _, rpcErr := m.rt.CreateSession(runCtx, eff.CLI, workDir, runtime.PromptInput{Text: preamble}, patch)
	if rpcErr != nil {
		if m.isShuttingDown() {
			return
		}
		m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("runtime CreateSession failed: %s", rpcErr.Message))
		return
	}

	sKey := runtime.SessionKey{AgentType: eff.CLI, SessionID: sessionID}
	m.mu.Lock()
	if m.runsByID[run.ID] != rc || rc.State == runStateClosed {
		m.mu.Unlock()
		// Run was cancelled or completed while CreateSession was in flight: close orphan session immediately.
		m.rt.CloseSession(context.WithoutCancel(m.baseCtx), eff.CLI, sessionID)
		return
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

	// Use a non-cancelled context so a concurrent DetachShutdown never drops the
	// session binding / checkpoint for an already-created live broker session.
	persistCtx := context.WithoutCancel(ctx)
	_ = m.store.UpdateRunDetails(persistCtx, run.ID, eff.CLI, sessionID, wtPath, branchName, wtInherited)
	m.persistRunCheckpointForContext(persistCtx, rc)
	_ = m.store.UpdateTaskRunBinding(persistCtx, task.ID, run.ID, sessionID, branchName, eff.CLI)

	if detaching {
		return
	}
	if updated, err := m.store.GetTask(ctx, task.ID); err == nil {
		m.emitTaskUpdated(*updated)
	}

	m.reconcilePendingRuntimeInteractions(sKey)
	m.startRunTimeoutWatchdog(runCtx, task, run, bot, rc, eff.TimeoutSec)
}

func buildRuntimeConfigPatch(eff EffectivePolicy) runtime.ConfigPatch {
	return orch.BuildRuntimeConfigPatch(orch.RuntimePatchInput{
		CLI:           eff.CLI,
		CLIPermission: eff.CLIPermission,
		Model:         eff.Model,
		Effort:        eff.Effort,
		AgentMode:     eff.AgentMode,
	})
}
