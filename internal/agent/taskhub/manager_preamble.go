package taskhub

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

func (m *Manager) buildResumePrompt(task Task, run, prevRun TaskRun, rc *RunTokenContext, note string) string {
	var b strings.Builder
	b.WriteString("Your previous attempt was interrupted and is now being RESUMED IN-PLACE in the same session and workspace.\n\n")
	fmt.Fprintf(&b, "- Task ID: `%s` (Attempt: %d)\n", task.ID, run.Attempt)
	fmt.Fprintf(&b, "- Working Directory: `%s`\n", rc.WorkDir)
	if rc.BranchName != "" {
		fmt.Fprintf(&b, "- Existing Branch: `%s`\n", rc.BranchName)
	}
	if strings.TrimSpace(prevRun.ErrorMsg) != "" {
		fmt.Fprintf(&b, "- Previous Interruption: %s\n", truncateUTF8(strings.TrimSpace(prevRun.ErrorMsg), 600))
	}
	if strings.TrimSpace(note) != "" {
		fmt.Fprintf(&b, "- Resume Note: %s\n", truncateUTF8(strings.TrimSpace(note), 600))
	}
	b.WriteString("\nInstructions:\n")
	b.WriteString("1. Inspect existing files / git status in the workspace first so you build on already completed work instead of redoing it.\n")
	b.WriteString("2. Any previously staged downstream emits were cleared on interruption; re-emit downstream tasks if still needed.\n")
	prefix := m.runCLIPrefix(rc.TokenFile)
	fmt.Fprintf(&b, "3. Use this refreshed run CLI prefix (your previous run token expired):\n   - Progress: `%s task progress --message \"...\"`\n", prefix)
	if rc.CanEmit {
		fmt.Fprintf(&b, "   - Emit: `%s task emit --type <type> --title \"...\"`\n", prefix)
	}
	fmt.Fprintf(&b, "   - Ask Human: `%s task ask --prompt \"...\"`\n", prefix)
	fmt.Fprintf(&b, "   - Complete (required): `%s task complete --summary \"...\"`\n", prefix)
	return b.String()
}

func (m *Manager) buildBotPreamble(task Task, run TaskRun, bot BotSpec, reg *ScopeRegistry, rc *RunTokenContext) string {
	var b strings.Builder
	b.WriteString("You are operating as an autonomous Hydra Bot.\n\n")
	if strings.TrimSpace(bot.SoulMD) != "" {
		b.WriteString("## Bot Role & Instructions (SOUL.md)\n")
		b.WriteString(strings.TrimSpace(bot.SoulMD))
		b.WriteString("\n\n")
	}
	b.WriteString("## Task Assignment\n")
	fmt.Fprintf(&b, "- Task ID: `%s` (Root: `%s`, Hop: %d, Attempt: %d)\n", task.ID, task.RootID, task.HopCount, run.Attempt)
	fmt.Fprintf(&b, "- Type: `%s`\n", task.Type)
	fmt.Fprintf(&b, "- Title: %s\n", task.Title)
	if task.ProjectRoot != "" {
		fmt.Fprintf(&b, "- Project Root: `%s`\n", task.ProjectRoot)
	}
	if rc.WorkDir != "" {
		fmt.Fprintf(&b, "- Working Directory: `%s`\n", rc.WorkDir)
	}
	if rc.BranchName != "" {
		switch {
		case rc.WorktreeInherited:
			fmt.Fprintf(&b, "- Inherited Read-Only Worktree Branch: `%s` (inspect/test only; do NOT modify files or switch branches)\n", rc.BranchName)
		case rc.WorkspaceMode == WorkspaceBranchWorktree:
			fmt.Fprintf(&b, "- Target Branch Worktree: `%s` (shared target branch; commit or clean working tree before completing)\n", rc.BranchName)
		default:
			fmt.Fprintf(&b, "- Isolated Branch: `%s`\n", rc.BranchName)
		}
	}
	if rc.BaseRef != "" {
		if rc.BaseCommit != "" {
			fmt.Fprintf(&b, "- Base Ref: `%s` (`%.12s`)\n", rc.BaseRef, rc.BaseCommit)
		} else {
			fmt.Fprintf(&b, "- Base Ref: `%s`\n", rc.BaseRef)
		}
	}
	if task.TaskGroupID != "" {
		if m.store != nil {
			if tg, gErr := m.store.GetTaskGroup(context.Background(), task.TaskGroupID); gErr == nil && tg != nil {
				fmt.Fprintf(&b, "- Task Group: %s (`%s`)\n", tg.Title, tg.ID)
				if desc := strings.TrimSpace(tg.Description); desc != "" {
					fmt.Fprintf(&b, "- Task Group Description: %s\n", truncatePreambleText(desc, maxTaskGroupDescBytes, "... (truncated)"))
				}
				if len(tg.Context) > 0 {
					keys := make([]string, 0, len(tg.Context))
					for k := range tg.Context {
						keys = append(keys, k)
					}
					sort.Strings(keys)
					parts := make([]string, 0, len(keys))
					for _, k := range keys {
						vb, _ := json.Marshal(tg.Context[k])
						parts = append(parts, fmt.Sprintf("%s=%s", k, truncateUTF8(string(vb), 120)))
					}
					fmt.Fprintf(&b, "- Task Group Context: %s\n", strings.Join(parts, ", "))
				}
			} else {
				fmt.Fprintf(&b, "- Task Group ID: `%s`\n", task.TaskGroupID)
			}
		} else {
			fmt.Fprintf(&b, "- Task Group ID: `%s`\n", task.TaskGroupID)
		}
	}
	if bot.MemoryPath != "" {
		fmt.Fprintf(&b, "- Persistent Memory File: `%s`\n", bot.MemoryPath)
	}
	if len(task.Fields) > 0 {
		fb, _ := json.MarshalIndent(task.Fields, "", "  ")
		b.WriteString("- Structured Fields:\n```json\n")
		b.Write(fb)
		b.WriteString("\n```\n")
	}
	if strings.TrimSpace(task.BodyMD) != "" {
		b.WriteString("\n### Task Specification\n")
		b.WriteString(task.BodyMD)
		b.WriteString("\n")
	}

	if run.Attempt > 1 && m.store != nil {
		if evs, err := m.store.ListEvents(context.Background(), task.ID, 50); err == nil {
			var failNotes []string
			for _, ev := range evs {
				if ev.Kind == "gate" || ev.Kind == "error" || ev.Kind == "ask" {
					failNotes = append(failNotes, fmt.Sprintf("- [%s] %s", ev.Kind, ev.Summary))
				}
			}
			if len(failNotes) > 0 {
				b.WriteString("\n### Prior Attempt Feedback\n")
				b.WriteString(strings.Join(failNotes, "\n"))
				b.WriteString("\n")
			}
		}
	}

	m.appendProvenanceContext(&b, task)

	b.WriteString("\n## Hydra Task Control CLI (Mandatory Protocol)\n")
	cliCmd, cliDisplay := m.resolveCLIBinary()
	prefix := m.runCLIPrefixFor(cliCmd, rc.TokenFile)
	fmt.Fprintf(&b, "- Report milestone: `%s task progress --message \"...\"`\n", prefix)
	if rc.CanEmit && len(bot.Emits) > 0 {
		fmt.Fprintf(&b, "- Stage downstream task (allowed types: %s): `%s task emit --type <type> --title \"...\" [--field k=v] [--body \"...\"]`\n",
			strings.Join(bot.Emits, ", "), prefix)
		if reg != nil {
			for _, et := range bot.Emits {
				if spec, ok := reg.TaskTypes[et]; ok && len(spec.Fields) > 0 {
					var fnames []string
					for fn, fs := range spec.Fields {
						reqMark := ""
						if fs.Required {
							reqMark = " (required)"
						}
						fnames = append(fnames, fmt.Sprintf("%s:%s%s", fn, fs.Type, reqMark))
					}
					sort.Strings(fnames)
					fmt.Fprintf(&b, "  - `%s` fields: %s\n", et, strings.Join(fnames, ", "))
				}
			}
		}
	}
	fmt.Fprintf(&b, "- Ask Owner / escalate blocker: `%s task ask --prompt \"...\" --option \"Approve\" --option \"Reject\"`\n", prefix)
	fmt.Fprintf(&b, "- Never call built-in interactive question tools (`ask_question`, `ask_user_question`, `requestUserInput`); always use `%s task ask` and stop the turn when Owner input is needed.\n", cliDisplay)
	fmt.Fprintf(&b, "- Complete task (REQUIRED when done): `%s task complete --summary \"...\" [--deliverable key=val]`\n", prefix)
	return b.String()
}

const (
	maxTaskGroupDescBytes = 1000
	maxOriginBodyBytes    = 4000
)

func truncatePreambleText(s string, maxBytes int, suffix string) string {
	if len(s) <= maxBytes {
		return s
	}
	return truncateUTF8(s, maxBytes) + suffix
}

func (m *Manager) appendProvenanceContext(b *strings.Builder, task Task) {
	if m.store == nil {
		return
	}
	isChildTask := task.ParentID != "" || (task.RootID != "" && task.RootID != task.ID)
	if !isChildTask {
		return
	}

	ctx := context.Background()
	var sec strings.Builder

	if task.RootID != "" && task.RootID != task.ID {
		if origin, err := m.store.GetTask(ctx, task.RootID); err == nil && origin != nil {
			sec.WriteString("\n#### Origin Task\n")
			fmt.Fprintf(&sec, "- ID: `%s`\n", origin.ID)
			fmt.Fprintf(&sec, "- Type: `%s`\n", origin.Type)
			fmt.Fprintf(&sec, "- Title: %s\n", origin.Title)
			if origin.CreatedBy != "" {
				fmt.Fprintf(&sec, "- Created By: `%s`\n", origin.CreatedBy)
			}
			if len(origin.Fields) > 0 {
				if fb, err := json.MarshalIndent(origin.Fields, "", "  "); err == nil {
					sec.WriteString("- Structured Fields:\n```json\n")
					sec.Write(fb)
					sec.WriteString("\n```\n")
				}
			}
			if body := strings.TrimSpace(origin.BodyMD); body != "" {
				sec.WriteString("- Specification:\n")
				sec.WriteString(truncatePreambleText(body, maxOriginBodyBytes, "\n... (truncated)"))
				sec.WriteString("\n")
			}
		}
	}

	if task.ParentID != "" {
		var parentLines []string
		if task.ParentID != task.RootID {
			if parent, err := m.store.GetTask(ctx, task.ParentID); err == nil && parent != nil {
				parentLines = append(parentLines, fmt.Sprintf("- Direct Parent Task: `%s` (`%s`) — %s", parent.ID, parent.Type, parent.Title))
			}
		}
		if runs, err := m.store.ListRuns(ctx, task.ParentID); err == nil && len(runs) > 0 {
			latestRun := runs[len(runs)-1]
			if latestRun.BotID != "" {
				parentLines = append(parentLines, fmt.Sprintf("- Direct Parent Bot: `%s`", latestRun.BotID))
			}
			if latestRun.BranchName != "" {
				parentLines = append(parentLines, fmt.Sprintf("- Direct Parent Run Branch: `%s`", latestRun.BranchName))
			}
		}
		if gateEv, err := m.store.GetLatestEventByKind(ctx, task.ParentID, "gate"); err == nil && gateEv != nil {
			if summary := strings.TrimSpace(gateEv.Summary); summary != "" {
				parentLines = append(parentLines, fmt.Sprintf("- Direct Parent Latest Gate: %s", summary))
			}
		}
		if len(parentLines) > 0 {
			sec.WriteString("\n#### Direct Parent Context\n")
			sec.WriteString(strings.Join(parentLines, "\n"))
			sec.WriteString("\n")
		}
	}

	if sec.Len() == 0 {
		return
	}

	b.WriteString("\n### System-Verified Reference Context (Read-Only, from tasks.db)\n")
	b.WriteString("The metadata below is recorded directly by Hydra from `tasks.db` and cannot be modified by upstream bots. Use it to cross-check upstream claims, original acceptance criteria, and parent run branch/gate state.\n")
	b.WriteString(sec.String())
}
