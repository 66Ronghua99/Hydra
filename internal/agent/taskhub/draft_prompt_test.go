package taskhub

import (
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestStripOuterMarkdownFence(t *testing.T) {
	tests := []struct {
		name      string
		input     string
		wantInner string
		wantOK    bool
	}{
		{
			name:      "plain json without fence",
			input:     `{"summary":"hello"}`,
			wantInner: "",
			wantOK:    false,
		},
		{
			name:      "json language fence",
			input:     "```json\n{\"summary\":\"hello\"}\n```",
			wantInner: `{"summary":"hello"}`,
			wantOK:    true,
		},
		{
			name:      "untagged fence with surrounding whitespace",
			input:     "  \n```\n{\"summary\":\"hello\"}\n```\n  ",
			wantInner: `{"summary":"hello"}`,
			wantOK:    true,
		},
		{
			name:      "trailing text after closing fence rejected",
			input:     "```json\n{\"summary\":\"hello\"}\n```\nHope this helps!",
			wantInner: "",
			wantOK:    false,
		},
		{
			name:      "single line without newline rejected",
			input:     "```json {}```",
			wantInner: "",
			wantOK:    false,
		},
		{
			name:      "unclosed fence rejected",
			input:     "```json\n{\"summary\":\"hello\"}",
			wantInner: "",
			wantOK:    false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := stripOuterMarkdownFence(tc.input)
			if ok != tc.wantOK {
				t.Fatalf("stripOuterMarkdownFence() ok = %v, want %v (inner=%q)", ok, tc.wantOK, got)
			}
			if got != tc.wantInner {
				t.Fatalf("stripOuterMarkdownFence() inner = %q, want %q", got, tc.wantInner)
			}
		})
	}
}

func TestParseTaskHubDraftOutput(t *testing.T) {
	t.Run("empty input returns error", func(t *testing.T) {
		if _, err := parseTaskHubDraftOutput("   \n\t ", protocol.TaskHubDraftModeTask, "codex", "gpt-5", "medium"); err == nil {
			t.Fatal("expected error for empty draft output")
		}
	})

	t.Run("invalid json returns error", func(t *testing.T) {
		if _, err := parseTaskHubDraftOutput("not json at all", protocol.TaskHubDraftModeTask, "codex", "gpt-5", "medium"); err == nil {
			t.Fatal("expected error for invalid JSON")
		}
	})

	t.Run("fenced json normalizes bots task types and defaults", func(t *testing.T) {
		raw := "```json\n" + `{
			"summary": "   ",
			"task_types": [
				{ "name": "  qa.check ", "description": "  Run checks  " }
			],
			"bots": [
				{
					"id": "  QA-Bot ",
					"name": "   ",
					"description": "  Checks code ",
					"accepts": [" qa.check "],
					"emits": [" finish "],
					"runtime": { "cli": "  " },
					"workspace": { "mode": " " },
					"permissions": { "cli_permission": " " },
					"soul_md": "  # QA Soul  ",
					"memory_md": "  # QA Memory  "
				},
				{
					"id": "custom-bot",
					"name": "Custom Bot",
					"runtime": { "cli": " agy ", "model": " custom-model ", "effort": " high ", "agent_mode": " fast " },
					"workspace": { "mode": " worktree " },
					"permissions": { "cli_permission": " workspace-write " }
				}
			]
		}` + "\n```"

		preview, err := parseTaskHubDraftOutput(raw, protocol.TaskHubDraftModeWorkflow, "codex", "gpt-5", "medium")
		if err != nil {
			t.Fatalf("parseTaskHubDraftOutput() error = %v", err)
		}
		if preview.Summary != "AI-drafted workflow blueprint" {
			t.Fatalf("Summary = %q, want fallback summary", preview.Summary)
		}
		if len(preview.TaskTypes) != 1 || preview.TaskTypes[0].Name != "qa.check" || preview.TaskTypes[0].Description != "Run checks" {
			t.Fatalf("unexpected task_types normalization: %+v", preview.TaskTypes)
		}
		if len(preview.Bots) != 2 {
			t.Fatalf("len(Bots) = %d, want 2", len(preview.Bots))
		}
		b0 := preview.Bots[0]
		if b0.ID != "qa-bot" || b0.Name != "qa-bot" || b0.Description != "Checks code" {
			t.Fatalf("unexpected bot[0] identity: %+v", b0)
		}
		if b0.Accepts[0] != "qa.check" || b0.Emits[0] != "finish" {
			t.Fatalf("unexpected bot[0] accepts/emits: %+v / %+v", b0.Accepts, b0.Emits)
		}
		if b0.Runtime.CLI != "codex" || b0.Runtime.Model != "gpt-5" || b0.Runtime.Effort != "medium" {
			t.Fatalf("expected bot[0] to inherit default runtime, got %+v", b0.Runtime)
		}
		if b0.Workspace.Mode != WorkspaceReadOnly || b0.Permissions.CLIPermission != CLIPermDefault {
			t.Fatalf("expected bot[0] default workspace/permission, got %q / %q", b0.Workspace.Mode, b0.Permissions.CLIPermission)
		}
		if b0.SoulMD != "# QA Soul" || b0.MemoryMD != "# QA Memory" {
			t.Fatalf("unexpected bot[0] markdown trimming: %q / %q", b0.SoulMD, b0.MemoryMD)
		}

		b1 := preview.Bots[1]
		if b1.Runtime.CLI != "agy" || b1.Runtime.Model != "custom-model" || b1.Runtime.Effort != "high" || b1.Runtime.AgentMode != "fast" {
			t.Fatalf("expected bot[1] explicit runtime preserved and trimmed, got %+v", b1.Runtime)
		}
		if b1.Workspace.Mode != "worktree" || b1.Permissions.CLIPermission != "workspace-write" {
			t.Fatalf("expected bot[1] explicit workspace/permission preserved, got %q / %q", b1.Workspace.Mode, b1.Permissions.CLIPermission)
		}
	})

	t.Run("prose-wrapped json extracts outer braces and normalizes task_group", func(t *testing.T) {
		raw := `Here is your blueprint:
		{
			"summary": "  Group plan  ",
			"task_group": {
				"title": "  Release prep  ",
				"description": "  Steps  ",
				"tasks": [
					{
						"ref_id": " step-1 ",
						"type": " general.task ",
						"title": "  First  ",
						"target_bot_id": " dev-bot ",
						"depends_on": [" init ", " prep "],
						"depends_mode": " task "
					}
				]
			}
		}
		Done!`

		preview, err := parseTaskHubDraftOutput(raw, protocol.TaskHubDraftModeTask, "codex", "", "")
		if err != nil {
			t.Fatalf("parseTaskHubDraftOutput() error = %v", err)
		}
		if preview.Summary != "Group plan" {
			t.Fatalf("Summary = %q, want %q", preview.Summary, "Group plan")
		}
		if preview.TaskGroup == nil || preview.TaskGroup.Title != "Release prep" || preview.TaskGroup.Description != "Steps" {
			t.Fatalf("unexpected TaskGroup: %+v", preview.TaskGroup)
		}
		if len(preview.TaskGroup.Tasks) != 1 {
			t.Fatalf("len(Tasks) = %d, want 1", len(preview.TaskGroup.Tasks))
		}
		item := preview.TaskGroup.Tasks[0]
		if item.RefID != "step-1" || item.Type != "general.task" || item.Title != "First" || item.TargetBotID != "dev-bot" || item.DependsMode != "task" {
			t.Fatalf("unexpected normalized task item: %+v", item)
		}
		if strings.Join(item.DependsOn, ",") != "init,prep" {
			t.Fatalf("DependsOn = %v, want [init prep]", item.DependsOn)
		}
	})
}

func TestNormalizeDraftTaskItem(t *testing.T) {
	item := &protocol.DraftTaskItemSpec{
		RefID:       "  ref-a  ",
		Type:        "  dev.code ",
		Title:       "  Build feature  ",
		TargetBotID: "  dev-bot ",
		DependsOn:   []string{"  dep-1 ", "\tdep-2\n"},
		DependsMode: "  all ",
	}
	normalizeDraftTaskItem(item)
	if item.RefID != "ref-a" || item.Type != "dev.code" || item.Title != "Build feature" || item.TargetBotID != "dev-bot" || item.DependsMode != "all" {
		t.Fatalf("unexpected normalized fields: %+v", item)
	}
	if len(item.DependsOn) != 2 || item.DependsOn[0] != "dep-1" || item.DependsOn[1] != "dep-2" {
		t.Fatalf("unexpected DependsOn: %v", item.DependsOn)
	}
}
