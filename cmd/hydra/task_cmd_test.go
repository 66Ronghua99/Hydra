package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseKVFields(t *testing.T) {
	got := parseKVFields([]string{
		"kind=refactor",
		"auto_open_pr=true",
		"dry_run=false",
		`acceptance=["a","b"]`,
		`meta={"retries":2,"strict":true}`,
		"malformed_json=[not-json",
		"trimmed = value with spaces ",
		"no_equals_ignored",
		"=empty_key_ignored",
	})

	want := map[string]any{
		"kind":           "refactor",
		"auto_open_pr":   true,
		"dry_run":        false,
		"acceptance":     []any{"a", "b"},
		"meta":           map[string]any{"retries": float64(2), "strict": true},
		"malformed_json": "[not-json",
		"trimmed":        "value with spaces",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseKVFields() = %#v, want %#v", got, want)
	}
}

func TestParseKVStrings(t *testing.T) {
	got := parseKVStrings([]string{
		"branch=hydra/dev-bot/tsk-1",
		" pr_url = https://example.com/pr/1 ",
		"ignored_without_eq",
		"=empty_key",
		"empty_val=",
	})
	want := map[string]string{
		"branch":    "hydra/dev-bot/tsk-1",
		"pr_url":    "https://example.com/pr/1",
		"empty_val": "",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseKVStrings() = %#v, want %#v", got, want)
	}
}

func TestParseKVLimits(t *testing.T) {
	t.Run("empty returns nil map", func(t *testing.T) {
		got, err := parseKVLimits(nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got != nil {
			t.Fatalf("got %#v, want nil", got)
		}
	})

	t.Run("valid limits", func(t *testing.T) {
		got, err := parseKVLimits([]string{"dev-bot=2", " review-bot = 0 "})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		want := map[string]int{"dev-bot": 2, "review-bot": 0}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %#v", got, want)
		}
	})

	t.Run("invalid limits", func(t *testing.T) {
		cases := []string{
			"missing_equals",
			"=1",
			"   =1",
			"dev-bot=-1",
			"dev-bot=abc",
		}
		for _, tc := range cases {
			if _, err := parseKVLimits([]string{tc}); err == nil {
				t.Errorf("parseKVLimits(%q) succeeded, expected error", tc)
			}
		}
	})
}

func TestRunTaskCmdValidationAndUnknownSubcommands(t *testing.T) {
	c := &cliClient{}

	t.Run("depends-on and depends-on-chain are mutually exclusive", func(t *testing.T) {
		err := runTaskCmd(c, "create", []string{
			"--type", "dev.code",
			"--title", "test",
			"--depends-on", "tsk-1",
			"--depends-on-chain", "tsk-2",
		})
		if err == nil || !strings.Contains(err.Error(), "--depends-on and --depends-on-chain cannot be combined") {
			t.Fatalf("expected mutual exclusion error, got: %v", err)
		}
	})

	t.Run("depends-on-chain rejects non-chain depends-mode", func(t *testing.T) {
		err := runTaskCmd(c, "create", []string{
			"--type", "dev.code",
			"--title", "test",
			"--depends-on-chain", "tsk-2",
			"--depends-mode", "task",
		})
		if err == nil || !strings.Contains(err.Error(), "--depends-on-chain cannot be combined with --depends-mode=task") {
			t.Fatalf("expected depends-mode conflict error, got: %v", err)
		}
	})

	t.Run("unknown subcommands", func(t *testing.T) {
		if err := runTaskCmd(c, "bogus", nil); err == nil || !strings.Contains(err.Error(), `unknown task subcommand "bogus"`) {
			t.Fatalf("expected unknown task subcommand error, got: %v", err)
		}
		if err := runTaskGroupCmd(c, "bogus", nil); err == nil || !strings.Contains(err.Error(), `unknown task-group subcommand "bogus"`) {
			t.Fatalf("expected unknown task-group subcommand error, got: %v", err)
		}
		if err := runTaskTypeCmd(c, "bogus", nil); err == nil || !strings.Contains(err.Error(), `unknown task-type subcommand "bogus"`) {
			t.Fatalf("expected unknown task-type subcommand error, got: %v", err)
		}
		if err := runWorktreeCmd(c, "bogus", nil); err == nil || !strings.Contains(err.Error(), `unknown worktree subcommand "bogus"`) {
			t.Fatalf("expected unknown worktree subcommand error, got: %v", err)
		}
	})
}

func TestPrivilegedLocalSocketMutationRefusals(t *testing.T) {
	c := &cliClient{}

	for _, sub := range []string{"cancel", "retry", "resume", "archive"} {
		err := runTaskCmd(c, sub, nil)
		if err == nil || !strings.Contains(err.Error(), "privileged Owner mutation") || !strings.Contains(err.Error(), "Ed25519") {
			t.Errorf("task %s: expected privileged mutation refusal, got: %v", sub, err)
		}
	}

	for _, sub := range []string{"approve", "update", "cancel", "archive"} {
		err := runTaskGroupCmd(c, sub, nil)
		if err == nil || !strings.Contains(err.Error(), "privileged Owner mutation") || !strings.Contains(err.Error(), "Ed25519") {
			t.Errorf("task-group %s: expected privileged mutation refusal, got: %v", sub, err)
		}
	}

	err := runWorktreeCmd(c, "cleanup", nil)
	if err == nil || !strings.Contains(err.Error(), "privileged Owner mutation") || !strings.Contains(err.Error(), "Ed25519") {
		t.Errorf("worktree cleanup: expected privileged mutation refusal, got: %v", err)
	}
}
