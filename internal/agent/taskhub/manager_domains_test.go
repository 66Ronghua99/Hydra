package taskhub

import (
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestTruncateRunes(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		in       string
		maxRunes int
		want     string
	}{
		{name: "empty", in: "", maxRunes: 10, want: ""},
		{name: "whitespace_only", in: "  \t\n ", maxRunes: 10, want: ""},
		{name: "non_positive_limit", in: "hello", maxRunes: 0, want: ""},
		{name: "negative_limit", in: "hello", maxRunes: -3, want: ""},
		{name: "shorter_than_limit", in: "  hello  ", maxRunes: 10, want: "hello"},
		{name: "exact_limit", in: "hello", maxRunes: 5, want: "hello"},
		{name: "ascii_truncated", in: "  abcdef  ", maxRunes: 3, want: "abc"},
		{name: "utf8_multibyte_truncated", in: "  你好世界abc  ", maxRunes: 3, want: "你好世"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := truncateRunes(tc.in, tc.maxRunes); got != tc.want {
				t.Fatalf("truncateRunes(%q, %d) = %q, want %q", tc.in, tc.maxRunes, got, tc.want)
			}
		})
	}
}

func TestScopeFilterKind(t *testing.T) {
	t.Parallel()

	if got := scopeFilterKind(""); got != "global" {
		t.Fatalf("scopeFilterKind(\"\") = %q, want %q", got, "global")
	}
	if got := scopeFilterKind("/tmp/repo"); got != "project" {
		t.Fatalf("scopeFilterKind(\"/tmp/repo\") = %q, want %q", got, "project")
	}
}

func TestMatchBotInRegistry(t *testing.T) {
	t.Parallel()

	if got := matchBotInRegistry(nil, "dev.code", ""); got != nil {
		t.Fatalf("expected nil for nil registry, got %+v", got)
	}

	reg := &ScopeRegistry{
		Bots: map[string]BotSpec{
			"zeta-bot": {
				ID:      "zeta-bot",
				Accepts: []string{"dev.code", "code.review"},
			},
			"alpha-bot": {
				ID:      "alpha-bot",
				Accepts: []string{"dev.code"},
			},
			"review-only": {
				ID:      "review-only",
				Accepts: []string{"code.review"},
			},
		},
	}

	// Deterministic lexicographical match when targetBotID is empty.
	got := matchBotInRegistry(reg, "dev.code", "")
	if got == nil || got.ID != "alpha-bot" {
		t.Fatalf("expected alpha-bot for dev.code, got %+v", got)
	}
	// Mutating the returned copy must not mutate the registry entry.
	got.ID = "mutated"
	if reg.Bots["alpha-bot"].ID != "alpha-bot" {
		t.Fatalf("registry BotSpec was mutated through returned pointer")
	}

	// Explicit targetBotID selects that bot when it accepts the taskType.
	got = matchBotInRegistry(reg, "dev.code", "zeta-bot")
	if got == nil || got.ID != "zeta-bot" {
		t.Fatalf("expected zeta-bot for targeted dev.code, got %+v", got)
	}

	// Explicit targetBotID that does not accept the taskType returns nil.
	if got := matchBotInRegistry(reg, "dev.code", "review-only"); got != nil {
		t.Fatalf("expected nil when target bot does not accept taskType, got %+v", got)
	}

	// Explicit targetBotID that does not exist returns nil.
	if got := matchBotInRegistry(reg, "dev.code", "missing-bot"); got != nil {
		t.Fatalf("expected nil for unknown target bot, got %+v", got)
	}

	// Unknown taskType returns nil.
	if got := matchBotInRegistry(reg, "unknown.type", ""); got != nil {
		t.Fatalf("expected nil for unknown taskType, got %+v", got)
	}
}

func TestComputeTaskGroupCounts(t *testing.T) {
	t.Parallel()

	if got := computeTaskGroupCounts(nil); got != (protocol.TaskGroupCounts{}) {
		t.Fatalf("expected zero counts for nil tasks, got %+v", got)
	}

	tasks := []Task{
		{Status: TaskStatusStaged},
		{Status: TaskStatusPendingApproval},
		{Status: TaskStatusReady},
		{Status: TaskStatusReady},
		{Status: TaskStatusRunning},
		{Status: TaskStatusGateChecking},
		{Status: TaskStatusNeedsYou},
		{Status: TaskStatusCompleted},
		{Status: TaskStatusFailed},
		{Status: TaskStatusCancelled},
	}
	got := computeTaskGroupCounts(tasks)
	want := protocol.TaskGroupCounts{
		Total:           10,
		Staged:          1,
		PendingApproval: 1,
		Ready:           2,
		Running:         1,
		GateChecking:    1,
		NeedsYou:        1,
		Completed:       1,
		Failed:          1,
		Cancelled:       1,
	}
	if got != want {
		t.Fatalf("computeTaskGroupCounts() = %+v, want %+v", got, want)
	}
}

func TestDeriveTaskGroupStatus(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name   string
		status string
		counts protocol.TaskGroupCounts
		want   string
	}{
		{
			name:   "non_active_passthrough_draft",
			status: TaskGroupStatusDraft,
			counts: protocol.TaskGroupCounts{Total: 1, NeedsYou: 1},
			want:   TaskGroupStatusDraft,
		},
		{
			name:   "non_active_passthrough_paused",
			status: TaskGroupStatusPaused,
			counts: protocol.TaskGroupCounts{Total: 1, Running: 1},
			want:   TaskGroupStatusPaused,
		},
		{
			name:   "active_empty",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{},
			want:   TaskGroupStatusActive,
		},
		{
			name:   "needs_you_highest_priority",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 3, NeedsYou: 1, Running: 1, Failed: 1},
			want:   TaskStatusNeedsYou,
		},
		{
			name:   "pending_approval_maps_to_needs_you",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 2, PendingApproval: 1, Ready: 1},
			want:   TaskStatusNeedsYou,
		},
		{
			name:   "gate_checking_maps_to_running",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 2, GateChecking: 1, Ready: 1},
			want:   TaskStatusRunning,
		},
		{
			name:   "staged_maps_to_ready",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 2, Staged: 1, Failed: 1},
			want:   TaskStatusReady,
		},
		{
			name:   "failed_over_completed",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 2, Failed: 1, Completed: 1},
			want:   TaskStatusFailed,
		},
		{
			name:   "completed_over_cancelled",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 2, Completed: 1, Cancelled: 1},
			want:   TaskStatusCompleted,
		},
		{
			name:   "all_cancelled",
			status: TaskGroupStatusActive,
			counts: protocol.TaskGroupCounts{Total: 2, Cancelled: 2},
			want:   TaskStatusCancelled,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := deriveTaskGroupStatus(tc.status, tc.counts); got != tc.want {
				t.Fatalf("deriveTaskGroupStatus(%q, %+v) = %q, want %q", tc.status, tc.counts, got, tc.want)
			}
		})
	}
}

func TestFirstNonEmptyStr(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		vals []string
		want string
	}{
		{name: "no_args", vals: nil, want: ""},
		{name: "all_blank", vals: []string{"", "   ", "\t\n"}, want: ""},
		{name: "first_trimmed", vals: []string{"  opt-1  ", "opt-2"}, want: "opt-1"},
		{name: "skips_blanks", vals: []string{"", " \t ", "  approve ", "fallback"}, want: "approve"},
		{name: "last_non_empty", vals: []string{"", "   ", "answered"}, want: "answered"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := firstNonEmptyStr(tc.vals...); got != tc.want {
				t.Fatalf("firstNonEmptyStr(%q) = %q, want %q", tc.vals, got, tc.want)
			}
		})
	}
}

func TestToProtocolTaskSummary(t *testing.T) {
	t.Parallel()

	globalTask := Task{
		ID:     "tsk-global",
		RootID: "tsk-global",
		Type:   "ops.audit",
		Title:  "Global Audit",
		Status: TaskStatusReady,
	}
	gotGlobal := toProtocolTaskSummary(globalTask)
	if gotGlobal.ProjectName != "Global" {
		t.Fatalf("global ProjectName = %q, want %q", gotGlobal.ProjectName, "Global")
	}
	if gotGlobal.ProjectRoot != "" || gotGlobal.ID != "tsk-global" || gotGlobal.Status != TaskStatusReady {
		t.Fatalf("unexpected global summary: %+v", gotGlobal)
	}

	projTask := Task{
		ID:              "tsk-2",
		RootID:          "tsk-1",
		ParentID:        "tsk-1",
		HopCount:        2,
		Type:            "dev.code",
		Title:           "Implement refactor",
		ProjectRoot:     "/tmp/workspace/hydra-repo",
		GroupID:         "grp-legacy",
		TaskGroupID:     "tg-1",
		TargetBotID:     "dev-bot",
		AssignedBotID:   "dev-bot",
		AssignedCLI:     "agy",
		Status:          TaskStatusRunning,
		ActiveRunID:     "run-1",
		ActiveSessionID: "sess-1",
		BranchName:      "hydra/dev-bot/tsk-2",
		ResultSummary:   "in progress",
		Deliverables:    map[string]string{"branch": "hydra/dev-bot/tsk-2"},
		DependsOn:       []string{"tsk-0"},
		DependsMode:     "all",
		CreatedBy:       "owner",
		Archived:        true,
		CreatedAt:       1000,
		UpdatedAt:       2000,
		RuntimeOverride: &protocol.TaskRuntimeOverride{Model: "o3", Effort: "high"},
	}
	gotProj := toProtocolTaskSummary(projTask)
	if gotProj.ProjectName != "hydra-repo" {
		t.Fatalf("project ProjectName = %q, want %q", gotProj.ProjectName, "hydra-repo")
	}
	if gotProj.ID != projTask.ID ||
		gotProj.RootID != projTask.RootID ||
		gotProj.ParentID != projTask.ParentID ||
		gotProj.HopCount != projTask.HopCount ||
		gotProj.Type != projTask.Type ||
		gotProj.Title != projTask.Title ||
		gotProj.ProjectRoot != projTask.ProjectRoot ||
		gotProj.GroupID != projTask.GroupID ||
		gotProj.TaskGroupID != projTask.TaskGroupID ||
		gotProj.TargetBotID != projTask.TargetBotID ||
		gotProj.AssignedBotID != projTask.AssignedBotID ||
		gotProj.AssignedCLI != projTask.AssignedCLI ||
		gotProj.Status != projTask.Status ||
		gotProj.ActiveRunID != projTask.ActiveRunID ||
		gotProj.ActiveSessionID != projTask.ActiveSessionID ||
		gotProj.BranchName != projTask.BranchName ||
		gotProj.ResultSummary != projTask.ResultSummary ||
		!reflect.DeepEqual(gotProj.Deliverables, projTask.Deliverables) ||
		!reflect.DeepEqual(gotProj.DependsOn, projTask.DependsOn) ||
		gotProj.DependsMode != projTask.DependsMode ||
		gotProj.CreatedBy != projTask.CreatedBy ||
		gotProj.Archived != projTask.Archived ||
		gotProj.CreatedAt != projTask.CreatedAt ||
		gotProj.UpdatedAt != projTask.UpdatedAt ||
		gotProj.RuntimeOverride != projTask.RuntimeOverride {
		t.Fatalf("toProtocolTaskSummary mismatch:\n got=%+v\nwant=%+v", gotProj, projTask)
	}
}

func TestToProtocolAsk(t *testing.T) {
	t.Parallel()

	t.Run("no_context", func(t *testing.T) {
		ask := TaskAsk{
			ID:      "ask-1",
			TaskID:  "tsk-1",
			RunID:   "run-1",
			Kind:    "question",
			Prompt:  "Proceed?",
			Options: []string{"Yes", "No"},
			Status:  AskStatusOpen,
		}
		got := toProtocolAsk(ask)
		if got.ID != ask.ID || got.TaskID != ask.TaskID || got.Prompt != ask.Prompt || got.Interaction != nil {
			t.Fatalf("unexpected ask without context: %+v", got)
		}
	})

	t.Run("value_pending_interaction", func(t *testing.T) {
		pi := protocol.PendingInteraction{
			InteractionID: "int-val",
			Kind:          "approval",
			Title:         "Run command",
		}
		got := toProtocolAsk(TaskAsk{
			ID:      "ask-val",
			Context: map[string]any{"interaction": pi},
		})
		if got.Interaction == nil || got.Interaction.InteractionID != "int-val" || got.Interaction.Kind != "approval" || got.Interaction.Title != "Run command" {
			t.Fatalf("unexpected value interaction: %+v", got.Interaction)
		}
	})

	t.Run("empty_value_pending_interaction_ignored", func(t *testing.T) {
		got := toProtocolAsk(TaskAsk{
			ID:      "ask-empty-val",
			Context: map[string]any{"interaction": protocol.PendingInteraction{}},
		})
		if got.Interaction != nil {
			t.Fatalf("expected nil interaction for empty struct value, got %+v", got.Interaction)
		}
	})

	t.Run("pointer_pending_interaction_copied", func(t *testing.T) {
		pi := &protocol.PendingInteraction{
			InteractionID: "int-ptr",
			Kind:          "question",
			Title:         "Choose option",
		}
		got := toProtocolAsk(TaskAsk{
			ID:      "ask-ptr",
			Context: map[string]any{"interaction": pi},
		})
		if got.Interaction == nil || got.Interaction.InteractionID != "int-ptr" || got.Interaction.Kind != "question" {
			t.Fatalf("unexpected pointer interaction: %+v", got.Interaction)
		}
		if got.Interaction == pi {
			t.Fatalf("expected defensive copy of *PendingInteraction")
		}
		pi.Title = "mutated"
		if got.Interaction.Title != "Choose option" {
			t.Fatalf("mutating source pointer affected converted interaction: %+v", got.Interaction)
		}
	})

	t.Run("nil_pointer_pending_interaction", func(t *testing.T) {
		var nilPI *protocol.PendingInteraction
		got := toProtocolAsk(TaskAsk{
			ID:      "ask-nil-ptr",
			Context: map[string]any{"interaction": nilPI},
		})
		if got.Interaction != nil {
			t.Fatalf("expected nil interaction for typed nil pointer, got %+v", got.Interaction)
		}
	})

	t.Run("map_json_hydrated_pending_interaction", func(t *testing.T) {
		got := toProtocolAsk(TaskAsk{
			ID: "ask-map",
			Context: map[string]any{
				"interaction": map[string]any{
					"interaction_id": "int-map",
					"kind":           "approval",
					"title":          "Approve write",
					"summary":        "Edit file",
				},
			},
		})
		if got.Interaction == nil {
			t.Fatalf("expected hydrated interaction from map, got nil")
		}
		if got.Interaction.InteractionID != "int-map" || got.Interaction.Kind != "approval" || got.Interaction.Title != "Approve write" || got.Interaction.Summary != "Edit file" {
			t.Fatalf("unexpected map-hydrated interaction: %+v", got.Interaction)
		}
	})

	t.Run("empty_or_unmarshalable_interaction_ignored", func(t *testing.T) {
		gotEmpty := toProtocolAsk(TaskAsk{
			ID:      "ask-empty-map",
			Context: map[string]any{"interaction": map[string]any{"title": "no id or kind"}},
		})
		if gotEmpty.Interaction != nil {
			t.Fatalf("expected nil interaction when both interaction_id and kind are empty, got %+v", gotEmpty.Interaction)
		}

		gotInvalid := toProtocolAsk(TaskAsk{
			ID:      "ask-bad",
			Context: map[string]any{"interaction": make(chan int)},
		})
		if gotInvalid.Interaction != nil {
			t.Fatalf("expected nil interaction for unmarshalable value, got %+v", gotInvalid.Interaction)
		}
	})
}

func TestMapStoreErr(t *testing.T) {
	t.Parallel()

	t.Run("not_found", func(t *testing.T) {
		err := mapStoreErr(fmt.Errorf("wrap: %w", ErrNotFound))
		var rpcErr *protocol.RPCError
		if !errors.As(err, &rpcErr) || rpcErr.Code != protocol.ErrNotFound {
			t.Fatalf("expected ErrNotFound RPCError, got %T %v", err, err)
		}
	})

	t.Run("group_busy", func(t *testing.T) {
		err := mapStoreErr(ErrGroupBusy)
		var rpcErr *protocol.RPCError
		if !errors.As(err, &rpcErr) || rpcErr.Code != protocol.ErrSessionBusy {
			t.Fatalf("expected ErrSessionBusy RPCError, got %T %v", err, err)
		}
	})

	t.Run("conflict", func(t *testing.T) {
		wrapped := fmt.Errorf("duplicate key: %w", ErrConflict)
		err := mapStoreErr(wrapped)
		var rpcErr *protocol.RPCError
		if !errors.As(err, &rpcErr) || rpcErr.Code != protocol.ErrBadRequest || rpcErr.Message != wrapped.Error() {
			t.Fatalf("expected ErrBadRequest RPCError with conflict message, got %T %+v", err, err)
		}
	})

	t.Run("passthrough_and_nil", func(t *testing.T) {
		if got := mapStoreErr(nil); got != nil {
			t.Fatalf("mapStoreErr(nil) = %v, want nil", got)
		}
		sentinel := errors.New("boom")
		if got := mapStoreErr(sentinel); !errors.Is(got, sentinel) {
			t.Fatalf("mapStoreErr(sentinel) = %v, want sentinel", got)
		}
	})
}

func TestIsNotFoundErr(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		err  error
		want bool
	}{
		{name: "nil", err: nil, want: false},
		{name: "store_not_found", err: ErrNotFound, want: true},
		{name: "wrapped_store_not_found", err: fmt.Errorf("lookup: %w", ErrNotFound), want: true},
		{name: "rpc_not_found", err: &protocol.RPCError{Code: protocol.ErrNotFound, Message: "missing"}, want: true},
		{name: "wrapped_rpc_not_found", err: fmt.Errorf("rpc: %w", &protocol.RPCError{Code: protocol.ErrNotFound}), want: true},
		{name: "rpc_other_code", err: &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "bad"}, want: false},
		{name: "other_error", err: errors.New("other"), want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isNotFoundErr(tc.err); got != tc.want {
				t.Fatalf("isNotFoundErr(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

func TestNormalizeDependsMode(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		raw     string
		want    string
		wantErr bool
	}{
		{name: "empty_defaults_to_task", raw: "", want: DependsModeTask},
		{name: "whitespace_defaults_to_task", raw: " \t\n ", want: DependsModeTask},
		{name: "task_exact", raw: "task", want: DependsModeTask},
		{name: "task_mixed_case_trimmed", raw: "  TaSk ", want: DependsModeTask},
		{name: "chain_exact", raw: "chain", want: DependsModeChain},
		{name: "chain_uppercase_trimmed", raw: "  CHAIN\t", want: DependsModeChain},
		{name: "invalid_mode", raw: "parallel", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := normalizeDependsMode(tc.raw)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("normalizeDependsMode(%q) error = nil, want error", tc.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("normalizeDependsMode(%q) unexpected error: %v", tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("normalizeDependsMode(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestInheritGroupContextFields(t *testing.T) {
	t.Parallel()

	spec := TaskTypeSpec{
		Fields: map[string]TaskFieldSpec{
			"base_branch":   {Type: "string"},
			"target_branch": {Type: "string"},
			"auto_open_pr":  {Type: "boolean"},
		},
	}

	t.Run("inherits_missing_nil_and_empty_schema_fields_only", func(t *testing.T) {
		input := map[string]any{
			"base_branch":   "feat/custom",
			"target_branch": "",
			"auto_open_pr":  nil,
			"extra_input":   "keep",
		}
		groupCtx := map[string]any{
			"base_branch":   "dev",
			"target_branch": "feat/group",
			"auto_open_pr":  true,
			"undeclared":    "ignored",
		}

		got := inheritGroupContextFields(spec, input, groupCtx)
		want := map[string]any{
			"base_branch":   "feat/custom",
			"target_branch": "feat/group",
			"auto_open_pr":  true,
			"extra_input":   "keep",
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("inheritGroupContextFields() = %#v, want %#v", got, want)
		}
		// Must not mutate input map in place.
		if input["target_branch"] != "" || input["auto_open_pr"] != nil {
			t.Fatalf("input map was mutated: %#v", input)
		}
	})

	t.Run("skips_nil_or_empty_group_context_values", func(t *testing.T) {
		input := map[string]any{}
		groupCtx := map[string]any{
			"base_branch":   "",
			"target_branch": nil,
		}
		got := inheritGroupContextFields(spec, input, groupCtx)
		if len(got) != 0 {
			t.Fatalf("expected empty merged map, got %#v", got)
		}
	})

	t.Run("empty_group_ctx_or_schema_returns_copy", func(t *testing.T) {
		input := map[string]any{"base_branch": "dev"}
		got := inheritGroupContextFields(TaskTypeSpec{}, input, map[string]any{"target_branch": "feat/x"})
		if !reflect.DeepEqual(got, input) {
			t.Fatalf("got %#v, want %#v", got, input)
		}
		got["base_branch"] = "mutated"
		if input["base_branch"] != "dev" {
			t.Fatalf("input map was mutated")
		}
	})
}

func TestShellQuoteArg(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "empty", in: "", want: "''"},
		{name: "safe_path", in: "/usr/local/bin/hydra_1.2-rc+0:a@b", want: "/usr/local/bin/hydra_1.2-rc+0:a@b"},
		{name: "contains_space", in: "/path/with space/hydra", want: "'/path/with space/hydra'"},
		{name: "contains_single_quote", in: "it's/a/path", want: `'it'\''s/a/path'`},
		{name: "contains_shell_metachars", in: "$HOME;rm -rf /", want: "'$HOME;rm -rf /'"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := shellQuoteArg(tc.in); got != tc.want {
				t.Fatalf("shellQuoteArg(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestBuildRuntimeConfigPatch(t *testing.T) {
	t.Parallel()

	t.Run("full_access_with_optional_overrides", func(t *testing.T) {
		got := buildRuntimeConfigPatch(EffectivePolicy{
			CLIPermission: CLIPermFullAccess,
			Model:         "gpt-5",
			Effort:        "high",
			AgentMode:     "architect",
		})
		if !got.UseBotBroker {
			t.Fatalf("expected UseBotBroker=true")
		}
		if got.PermissionMode == nil || *got.PermissionMode != "full-access" {
			t.Fatalf("PermissionMode = %v, want full-access", got.PermissionMode)
		}
		if !got.AutoApproveTools || got.ToolApprovalMode != runtime.ToolApprovalAll {
			t.Fatalf("unexpected tool approval config: auto=%v mode=%q", got.AutoApproveTools, got.ToolApprovalMode)
		}
		if got.Model == nil || *got.Model != "gpt-5" {
			t.Fatalf("Model = %v, want gpt-5", got.Model)
		}
		if got.Effort == nil || *got.Effort != "high" {
			t.Fatalf("Effort = %v, want high", got.Effort)
		}
		if got.AgentMode == nil || *got.AgentMode != "architect" {
			t.Fatalf("AgentMode = %v, want architect", got.AgentMode)
		}
	})

	t.Run("workspace_write_sets_workspace_write_permission_with_auto_approve", func(t *testing.T) {
		got := buildRuntimeConfigPatch(EffectivePolicy{
			CLIPermission: CLIPermWorkspaceWrite,
		})
		if got.PermissionMode == nil || *got.PermissionMode != CLIPermWorkspaceWrite {
			t.Fatalf("PermissionMode = %v, want %q", got.PermissionMode, CLIPermWorkspaceWrite)
		}
		if !got.AutoApproveTools || got.ToolApprovalMode != runtime.ToolApprovalAll {
			t.Fatalf("expected AutoApproveTools=true and ToolApprovalAll, got auto=%v mode=%q", got.AutoApproveTools, got.ToolApprovalMode)
		}
		if got.Model != nil || got.Effort != nil || got.AgentMode != nil {
			t.Fatalf("expected nil optional fields, got model=%v effort=%v agentMode=%v", got.Model, got.Effort, got.AgentMode)
		}
	})

	t.Run("read_only_permission_does_not_auto_approve_and_strips_privileged_agent_mode", func(t *testing.T) {
		got := buildRuntimeConfigPatch(EffectivePolicy{
			CLI:           "agy",
			CLIPermission: CLIPermReadOnly,
			AgentMode:     "auto",
		})
		if got.PermissionMode == nil || *got.PermissionMode != CLIPermReadOnly {
			t.Fatalf("PermissionMode = %v, want %q", got.PermissionMode, CLIPermReadOnly)
		}
		if got.AutoApproveTools || got.ToolApprovalMode != "" {
			t.Fatalf("expected no auto-approve for read-only, got auto=%v mode=%q", got.AutoApproveTools, got.ToolApprovalMode)
		}
		if got.AgentMode != nil {
			t.Fatalf("expected privileged agent_mode stripped for read-only, got %q", *got.AgentMode)
		}
	})

	t.Run("default_permission_does_not_auto_approve", func(t *testing.T) {
		got := buildRuntimeConfigPatch(EffectivePolicy{
			CLIPermission: CLIPermDefault,
		})
		if got.PermissionMode == nil || *got.PermissionMode != CLIPermDefault {
			t.Fatalf("PermissionMode = %v, want %q", got.PermissionMode, CLIPermDefault)
		}
		if got.AutoApproveTools || got.ToolApprovalMode != "" {
			t.Fatalf("expected no auto-approve for default, got auto=%v mode=%q", got.AutoApproveTools, got.ToolApprovalMode)
		}
	})
}

func TestTruncatePreambleText(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		in       string
		maxBytes int
		suffix   string
		want     string
	}{
		{name: "within_limit_unchanged", in: "hello", maxBytes: 5, suffix: "...", want: "hello"},
		{name: "shorter_than_limit_unchanged", in: "hi", maxBytes: 10, suffix: "...", want: "hi"},
		{name: "ascii_truncated_with_suffix", in: "abcdefgh", maxBytes: 4, suffix: " [truncated]", want: "abcd [truncated]"},
		{name: "utf8_boundary_preserved", in: "你好世界", maxBytes: 7, suffix: "...", want: "你好..."},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := truncatePreambleText(tc.in, tc.maxBytes, tc.suffix); got != tc.want {
				t.Fatalf("truncatePreambleText(%q, %d, %q) = %q, want %q", tc.in, tc.maxBytes, tc.suffix, got, tc.want)
			}
		})
	}
}

func TestAskContextInt(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name   string
		in     any
		want   int
		wantOK bool
	}{
		{name: "int", in: int(3), want: 3, wantOK: true},
		{name: "int64", in: int64(42), want: 42, wantOK: true},
		{name: "float64", in: float64(7), want: 7, wantOK: true},
		{name: "string_rejected", in: "5", want: 0, wantOK: false},
		{name: "nil_rejected", in: nil, want: 0, wantOK: false},
		{name: "bool_rejected", in: true, want: 0, wantOK: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := askContextInt(tc.in)
			if ok != tc.wantOK || got != tc.want {
				t.Fatalf("askContextInt(%#v) = (%d, %v), want (%d, %v)", tc.in, got, ok, tc.want, tc.wantOK)
			}
		})
	}
}
