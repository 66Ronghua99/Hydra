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

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- Scheduler & Execution ---

func (m *Manager) scheduleOnce(ctx context.Context) {
	if m.isReadOnly() || m.isShuttingDown() || ctx.Err() != nil || m.rt == nil {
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
	if s == "" {
		return "''"
	}
	safe := true
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '/' || c == '.' || c == '_' || c == '-' || c == '+' || c == ':' || c == '@' {
			continue
		}
		safe = false
		break
	}
	if safe {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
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
// and the short display name ("hydra" or legacy "actrl") for prose/error messages.
func (m *Manager) resolveCLIBinary() (runnable string, display string) {
	if cmd, ok := m.lookupCLIBinary("hydra"); ok {
		return cmd, "hydra"
	}
	if cmd, ok := m.lookupCLIBinary("actrl"); ok {
		return cmd, "actrl"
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
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	_ = os.Chmod(dir, 0o700)
	relName := sanitizeSlug(runID) + ".tok"
	if _, err := writeFileNoSymlink(dir, relName, []byte(token+"\n"), true); err != nil {
		return "", err
	}
	return filepath.Join(dir, relName), nil
}

// cleanupStaleTokenFiles removes any leftover *.tok files in TokenDir left behind by a prior crash/SIGKILL.
func (m *Manager) cleanupStaleTokenFiles() {
	m.cleanupStaleTokenFilesExcept(nil)
}

// cleanupStaleTokenFilesExcept removes leftover *.tok files in TokenDir except
// those basenames explicitly preserved for rehydrated live Bot runs.
func (m *Manager) cleanupStaleTokenFilesExcept(keepFiles map[string]bool) {
	dir := strings.TrimSpace(m.opts.TokenDir)
	if dir == "" {
		return
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".tok") {
			continue
		}
		if keepFiles[entry.Name()] {
			continue
		}
		full := filepath.Join(dir, entry.Name())
		if fi, statErr := os.Lstat(full); statErr == nil && fi.Mode().IsRegular() {
			_ = os.Remove(full)
		}
	}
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

	wantResume := !allowLocalFallback && run.Attempt > 1 &&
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
		// Never expose ~/.hydra (or ~/.actrl) as workspace; use an isolated empty ephemeral sandbox directory.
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
	patch := runtime.ConfigPatch{
		UseBotBroker: true,
	}
	switch eff.CLIPermission {
	case CLIPermReadOnly:
		v := CLIPermReadOnly
		patch.PermissionMode = &v
		patch.AutoApproveTools = false
		patch.ToolApprovalMode = runtime.ToolApprovalNone
	case CLIPermFullAccess:
		v := CLIPermFullAccess
		patch.PermissionMode = &v
		patch.AutoApproveTools = true
		patch.ToolApprovalMode = runtime.ToolApprovalAll
	case CLIPermWorkspaceWrite:
		v := CLIPermWorkspaceWrite
		patch.PermissionMode = &v
		patch.AutoApproveTools = true
		patch.ToolApprovalMode = runtime.ToolApprovalAll
	default:
		v := CLIPermDefault
		patch.PermissionMode = &v
	}
	if eff.Model != "" {
		v := eff.Model
		patch.Model = &v
	}
	if eff.Effort != "" {
		v := eff.Effort
		patch.Effort = &v
	}
	if eff.AgentMode != "" {
		if eff.CLIPermission != CLIPermReadOnly || !clidesc.IsPrivilegedAgentMode(eff.CLI, eff.AgentMode) {
			v := eff.AgentMode
			patch.AgentMode = &v
		}
	}
	return patch
}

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
