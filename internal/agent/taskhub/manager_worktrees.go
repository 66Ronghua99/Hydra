package taskhub

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func (m *Manager) validateResumableWorktree(wtPath string) error {
	cleanWT := filepath.Clean(strings.TrimSpace(wtPath))
	if cleanWT == "" || !filepath.IsAbs(cleanWT) {
		return errors.New("previous worktree path is invalid; use Retry instead")
	}
	info, err := os.Lstat(cleanWT)
	if err != nil {
		return errors.New("previous worktree no longer exists on disk; use Retry to provision a fresh worktree")
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("previous worktree path is not a regular directory; use Retry instead")
	}
	if strings.TrimSpace(m.opts.WorktreeDir) != "" {
		baseReal, errB := filepath.EvalSymlinks(m.opts.WorktreeDir)
		wtReal, errW := filepath.EvalSymlinks(cleanWT)
		if errB != nil || errW != nil {
			return errors.New("previous worktree path cannot be resolved safely; use Retry instead")
		}
		baseReal = filepath.Clean(baseReal)
		wtReal = filepath.Clean(wtReal)
		if wtReal != baseReal && !strings.HasPrefix(wtReal, baseReal+string(filepath.Separator)) {
			return errors.New("previous worktree is outside managed worktree directory; use Retry instead")
		}
	}
	return nil
}

func captureReadOnlyBaseline(ctx context.Context, workspaceMode, workDir string) (verify bool, head, status string) {
	if (workspaceMode != WorkspaceReadOnly && workspaceMode != WorkspaceInheritWorktree) || strings.TrimSpace(workDir) == "" {
		return false, "", ""
	}
	if !isValidGitWorktree(ctx, workDir) {
		return false, "", ""
	}
	headOut, hErr := exec.CommandContext(ctx, "git", "-C", workDir, "rev-parse", "HEAD").Output()
	stOut, sErr := exec.CommandContext(ctx, "git", "-C", workDir, "status", "--porcelain=v1").Output()
	if hErr != nil || sErr != nil {
		return false, "", ""
	}
	return true, strings.TrimSpace(string(headOut)), string(stOut)
}

func gitRefMatchesWorktree(ctx context.Context, repoRoot, wtDir, wantBranch string) bool {
	wantBranch = strings.TrimSpace(wantBranch)
	if wantBranch == "" {
		return true
	}
	if err := validateGitRef(wantBranch); err != nil {
		return false
	}
	curBranchOut, err := exec.CommandContext(ctx, "git", "-C", wtDir, "rev-parse", "--abbrev-ref", "HEAD").Output()
	if err == nil && strings.TrimSpace(string(curBranchOut)) == wantBranch {
		return true
	}
	wtHead, err1 := exec.CommandContext(ctx, "git", "-C", wtDir, "rev-parse", "HEAD").Output()
	wantHead, err2 := exec.CommandContext(ctx, "git", "-C", repoRoot, "rev-parse", wantBranch).Output()
	return err1 == nil && err2 == nil && strings.TrimSpace(string(wtHead)) != "" && strings.TrimSpace(string(wtHead)) == strings.TrimSpace(string(wantHead))
}

func (m *Manager) resolveBaseBranch(ctx context.Context, task Task) string {
	if b, ok := task.Fields["base_branch"].(string); ok && strings.TrimSpace(b) != "" {
		return strings.TrimSpace(b)
	}
	if task.TaskGroupID != "" {
		if tg, gErr := m.store.GetTaskGroup(ctx, task.TaskGroupID); gErr == nil && tg != nil {
			if b, ok := tg.Context["base_branch"].(string); ok && strings.TrimSpace(b) != "" {
				return strings.TrimSpace(b)
			}
		}
	}
	return "HEAD"
}

func (m *Manager) resolveInheritedWorktree(ctx context.Context, task Task, run TaskRun, bot BotSpec, allowLocalFallback bool, base *ResolvedBase) (wtPath, branchName string, inherited bool, fallbackReason string, err error) {
	wantBranch := ""
	if b, ok := task.Fields["branch"].(string); ok {
		wantBranch = strings.TrimSpace(b)
	}
	if task.ParentID == "" {
		fallbackReason = "no parent task"
	} else {
		parentRuns, pErr := m.store.ListRuns(ctx, task.ParentID)
		if pErr != nil || len(parentRuns) == 0 {
			fallbackReason = "parent task has no runs"
		} else {
			var parentWT, parentBranch string
			for i := len(parentRuns) - 1; i >= 0; i-- {
				if strings.TrimSpace(parentRuns[i].WorktreePath) != "" {
					parentWT = parentRuns[i].WorktreePath
					parentBranch = parentRuns[i].BranchName
					break
				}
			}
			switch {
			case parentWT == "":
				fallbackReason = "parent task had no worktree"
			case m.validateResumableWorktree(parentWT) != nil || !isValidGitWorktree(ctx, parentWT):
				fallbackReason = "parent worktree missing or invalid on disk"
			case wantBranch != "" && !gitRefMatchesWorktree(ctx, task.ProjectRoot, parentWT, wantBranch):
				fallbackReason = fmt.Sprintf("parent worktree HEAD does not match branch %q", wantBranch)
			default:
				if !m.tryReserveWorktree(ctx, parentWT, run.ID) {
					fallbackReason = "parent worktree is actively reserved by another run"
				} else {
					resolvedBranch := parentBranch
					if wantBranch != "" {
						resolvedBranch = wantBranch
					}
					if base != nil {
						base.Ref, base.Commit = m.parentWorktreeBase(ctx, task.ParentID, parentWT)
						if base.Ref == "" && wantBranch == "" {
							if bb := m.resolveBaseBranch(ctx, task); bb != "HEAD" {
								base.Ref = "origin/" + bb
							}
						}
					}
					return parentWT, resolvedBranch, true, "", nil
				}
			}
		}
	}

	targetRef := wantBranch
	if targetRef == "" {
		targetRef = m.resolveBaseBranch(ctx, task)
	}
	wtSlug := task.ID
	if run.Attempt > 1 {
		wtSlug = fmt.Sprintf("%s-a%d", task.ID, run.Attempt)
	}
	wtDir, provErr := m.wt.ProvisionDetached(ctx, task.ProjectRoot, wtSlug, targetRef, bot.Workspace.SharedPaths,
		WithAllowLocalFallback(allowLocalFallback), WithResolvedBase(base))
	if provErr != nil {
		return "", "", false, fallbackReason, provErr
	}
	_ = m.tryReserveWorktree(ctx, wtDir, run.ID)
	return wtDir, targetRef, false, fallbackReason, nil
}

func (m *Manager) parentWorktreeBase(ctx context.Context, parentID, parentWT string) (string, string) {
	if events, err := m.store.ListEvents(ctx, parentID, 200); err == nil {
		for i := len(events) - 1; i >= 0; i-- {
			ev := events[i]
			if ev.Kind != "lifecycle" || ev.Detail == nil {
				continue
			}
			if ref, ok := ev.Detail["base_ref"].(string); ok && ref != "" {
				commit, _ := ev.Detail["base_commit"].(string)
				return ref, commit
			}
		}
	}
	commit, _ := revParseCommit(ctx, parentWT, "HEAD")
	return "", commit
}

func normalizeWorktreeKey(wtPath string) string {
	canon := filepath.Clean(strings.TrimSpace(wtPath))
	if canon == "" {
		return ""
	}
	if abs, err := filepath.Abs(canon); err == nil {
		canon = filepath.Clean(abs)
	}
	if eval, err := filepath.EvalSymlinks(canon); err == nil {
		canon = filepath.Clean(eval)
	}
	return canon
}

// isWorktreeBusy checks both in-memory reservations and persisted active runs (fail-closed on DB error).
func (m *Manager) isWorktreeBusy(ctx context.Context, wtPath, ignoreRunID string) (bool, error) {
	key := normalizeWorktreeKey(wtPath)
	if key == "" {
		return false, nil
	}
	m.mu.Lock()
	holder := m.activeWorktrees[key]
	m.mu.Unlock()
	if holder != "" && holder != ignoreRunID {
		return true, nil
	}
	return m.store.HasActiveRunUsingWorktree(ctx, wtPath, ignoreRunID)
}

// tryReserveWorktree atomically reserves wtPath for runID after verifying no other active run holds it.
func (m *Manager) tryReserveWorktree(ctx context.Context, wtPath, runID string) bool {
	key := normalizeWorktreeKey(wtPath)
	if key == "" || runID == "" {
		return false
	}
	m.mu.Lock()
	if holder := m.activeWorktrees[key]; holder != "" && holder != runID {
		m.mu.Unlock()
		return false
	}
	// Optimistically reserve before releasing lock so concurrent callers cannot slip through TOCTOU.
	m.activeWorktrees[key] = runID
	m.mu.Unlock()

	busy, err := m.store.HasActiveRunUsingWorktree(ctx, wtPath, runID)
	if err != nil || busy {
		m.releaseWorktree(wtPath, runID)
		return false
	}
	return true
}

func (m *Manager) releaseWorktree(wtPath, runID string) {
	key := normalizeWorktreeKey(wtPath)
	if key == "" {
		return
	}
	m.mu.Lock()
	if m.activeWorktrees[key] == runID {
		delete(m.activeWorktrees, key)
	}
	m.mu.Unlock()
}

func isValidGitWorktree(ctx context.Context, dir string) bool {
	cmd := exec.CommandContext(ctx, "git", "-C", dir, "rev-parse", "--is-inside-work-tree")
	out, err := cmd.Output()
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func (m *Manager) handleBranchCheckedOut(ctx context.Context, task Task, run TaskRun, bot BotSpec, eff EffectivePolicy, checkedOutErr *ErrBranchCheckedOut) {
	m.revokeRun(run.ID, true)
	_ = m.store.FinishRun(ctx, run.ID, RunStatusFailed, checkedOutErr.Error())
	_ = m.store.CancelStagedChildren(ctx, task.ID)

	conflictPath := strings.TrimSpace(checkedOutErr.Path)
	prompt := fmt.Sprintf("Branch %q is already checked out at %q and cannot be checked out for task %q. Switch or release that worktree, then retry or cancel.", checkedOutErr.Branch, conflictPath, task.Title)
	if conflictPath == "" {
		prompt = fmt.Sprintf("Branch %q is already checked out in another worktree and cannot be checked out for task %q. Release that worktree, then retry or cancel.", checkedOutErr.Branch, task.Title)
	}
	ok, _ := m.store.UpdateTaskStatusIfNotCancelled(ctx, task.ID, TaskStatusNeedsYou, "")
	if ok {
		ask, _ := m.store.CreateAsk(ctx, TaskAsk{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    AskKindBotQuestion,
			Prompt:  prompt,
			Options: []string{"Retry", "Cancel"},
			Context: map[string]any{
				"reason":           "branch_checked_out",
				"branch":           checkedOutErr.Branch,
				"checked_out_path": conflictPath,
				"bot_id":           bot.ID,
			},
		})
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    "ask",
			Summary: fmt.Sprintf("Needs You: branch %q is already checked out at %q", checkedOutErr.Branch, conflictPath),
			Detail:  map[string]any{"branch": checkedOutErr.Branch, "checked_out_path": conflictPath},
		})
		if updated, err := m.store.GetTask(ctx, task.ID); err == nil && updated != nil {
			m.emitTaskUpdated(*updated)
			if ask != nil {
				m.emitAskOpened(*updated, *ask, eff.NotifyOwner)
			}
		}
	}
	m.triggerSchedule()
}

func (m *Manager) hasApprovedLocalFallback(ctx context.Context, taskID string, attempt int) bool {
	if attempt <= 1 {
		return false
	}
	asks, err := m.store.ListAsksByTask(ctx, taskID)
	if err != nil {
		return false
	}
	for _, ask := range asks {
		if ask.Kind != AskKindBotQuestion || ask.Status != AskStatusResolved {
			continue
		}
		if reason, _ := ask.Context["reason"].(string); reason != "remote_fetch_failed" {
			continue
		}
		if askAttempt, ok := askContextInt(ask.Context["attempt"]); !ok || askAttempt != attempt-1 {
			continue
		}
		if decision, _ := ask.Resolution["decision"].(string); decision == "approve" {
			return true
		}
	}
	return false
}

func askContextInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case float64:
		return int(n), true
	default:
		return 0, false
	}
}

func (m *Manager) handleRemoteFetchFailed(ctx context.Context, task Task, run TaskRun, bot BotSpec, eff EffectivePolicy, fetchErr *ErrRemoteFetchFailed) {
	m.revokeRun(run.ID, true)
	_ = m.store.FinishRun(ctx, run.ID, RunStatusFailed, fetchErr.Error())
	_ = m.store.CancelStagedChildren(ctx, task.ID)

	prompt := fmt.Sprintf("Remote fetch failed for %s ref %q while provisioning worktree for task %q:\n%v\n\nChoose Retry Remote to fetch again, Use Local Branch to proceed once from the local branch, or Cancel.",
		fetchErr.Remote, fetchErr.Ref, task.Title, fetchErr.Err)
	ok, _ := m.store.UpdateTaskStatusIfNotCancelled(ctx, task.ID, TaskStatusNeedsYou, "")
	if ok {
		ask, _ := m.store.CreateAsk(ctx, TaskAsk{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    AskKindBotQuestion,
			Prompt:  prompt,
			Options: []string{"Retry Remote", "Use Local Branch", "Cancel"},
			Context: map[string]any{
				"reason":  "remote_fetch_failed",
				"remote":  fetchErr.Remote,
				"ref":     fetchErr.Ref,
				"bot_id":  bot.ID,
				"attempt": run.Attempt,
			},
		})
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   run.ID,
			Kind:    "ask",
			Summary: fmt.Sprintf("Needs You: remote fetch failed for %s ref %q", fetchErr.Remote, fetchErr.Ref),
			Detail:  map[string]any{"remote": fetchErr.Remote, "ref": fetchErr.Ref, "error": fetchErr.Err.Error()},
		})
		if updated, err := m.store.GetTask(ctx, task.ID); err == nil && updated != nil {
			m.emitTaskUpdated(*updated)
			if ask != nil {
				m.emitAskOpened(*updated, *ask, eff.NotifyOwner)
			}
		}
	}
	m.triggerSchedule()
}

func (m *Manager) releaseLatestBranchWorktreeIfClean(ctx context.Context, taskID string) {
	if m.wt == nil || strings.TrimSpace(taskID) == "" {
		return
	}
	runs, err := m.store.ListRuns(ctx, taskID)
	if err != nil || len(runs) == 0 {
		return
	}
	for i := len(runs) - 1; i >= 0; i-- {
		if strings.TrimSpace(runs[i].WorktreePath) != "" {
			m.releaseBranchWorktreeIfClean(ctx, taskID, runs[i].ID)
			return
		}
	}
}

func (m *Manager) releaseBranchWorktreeIfClean(ctx context.Context, taskID, runID string) {
	if m.wt == nil || strings.TrimSpace(runID) == "" {
		return
	}
	run, err := m.store.GetRun(ctx, runID)
	if err != nil || run == nil || strings.TrimSpace(run.WorktreePath) == "" {
		return
	}
	if strings.TrimSpace(taskID) == "" {
		taskID = run.TaskID
	}
	if _, statErr := os.Stat(run.WorktreePath); os.IsNotExist(statErr) {
		return
	}
	task, err := m.store.GetTask(ctx, taskID)
	if err != nil || task == nil {
		return
	}
	_, bot, _, bErr := m.resolveBotForTask(ctx, task.ProjectRoot, task.Type, run.BotID)
	if bErr != nil || bot == nil {
		return
	}
	wsMode := bot.Workspace.Mode
	if eff, eErr := ResolveEffectivePolicy(m.currentConfig(), *bot, task.PermissionGrant, task.RuntimeOverride); eErr == nil {
		wsMode = eff.WorkspaceMode
	}
	if wsMode != WorkspaceBranchWorktree {
		return
	}

	key := normalizeWorktreeKey(run.WorktreePath)
	if key != "" {
		m.mu.Lock()
		if holder := m.activeWorktrees[key]; holder != "" && holder != runID {
			m.mu.Unlock()
			return
		}
		if m.releasingWorktrees[key] {
			m.mu.Unlock()
			return
		}
		m.releasingWorktrees[key] = true
		m.mu.Unlock()
		defer func() {
			m.mu.Lock()
			delete(m.releasingWorktrees, key)
			m.mu.Unlock()
		}()
	}
	if _, statErr := os.Stat(run.WorktreePath); os.IsNotExist(statErr) {
		return
	}

	clean, cleanErr := m.wt.IsWorktreeClean(ctx, run.WorktreePath)
	if cleanErr == nil && clean {
		m.releaseWorktree(run.WorktreePath, runID)
		if cErr := m.wt.Cleanup(ctx, task.ProjectRoot, run.WorktreePath); cErr != nil {
			_, _ = m.store.AppendEvent(ctx, TaskEvent{
				TaskID:  taskID,
				RunID:   runID,
				Kind:    "lifecycle",
				Summary: fmt.Sprintf("Warning: failed to release clean branch worktree (%s): %v", run.BranchName, cErr),
				Detail:  map[string]any{"worktree_path": run.WorktreePath, "branch": run.BranchName},
			})
			return
		}
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  taskID,
			RunID:   runID,
			Kind:    "lifecycle",
			Summary: fmt.Sprintf("Released clean branch worktree for %s", run.BranchName),
			Detail:  map[string]any{"worktree_path": run.WorktreePath, "branch": run.BranchName},
		})
		return
	}

	reason := "uncommitted changes or untracked files"
	if cleanErr != nil {
		reason = cleanErr.Error()
	}
	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  taskID,
		RunID:   runID,
		Kind:    "lifecycle",
		Summary: fmt.Sprintf("Warning: retained dirty branch worktree for %s (%s)", run.BranchName, truncateUTF8(reason, 200)),
		Detail:  map[string]any{"worktree_path": run.WorktreePath, "branch": run.BranchName, "dirty": true},
	})
}
