package taskhub

import (
	"path/filepath"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestIsPathWithin(t *testing.T) {
	root := filepath.Join(string(filepath.Separator), "tmp", "hydra", "_drafts")
	tests := []struct {
		name   string
		root   string
		target string
		want   bool
	}{
		{
			name:   "empty root",
			root:   "",
			target: root,
			want:   false,
		},
		{
			name:   "empty target",
			root:   root,
			target: "",
			want:   false,
		},
		{
			name:   "exact root match",
			root:   root,
			target: root,
			want:   true,
		},
		{
			name:   "direct child",
			root:   root,
			target: filepath.Join(root, "job-1"),
			want:   true,
		},
		{
			name:   "nested child",
			root:   root,
			target: filepath.Join(root, "a", "b", "c"),
			want:   true,
		},
		{
			name:   "sibling prefix collision rejected",
			root:   root,
			target: root + "-other",
			want:   false,
		},
		{
			name:   "parent traversal rejected",
			root:   root,
			target: filepath.Join(root, "..", "outside"),
			want:   false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := orch.IsPathWithin(tc.root, tc.target); got != tc.want {
				t.Fatalf("isPathWithin(%q, %q) = %v, want %v", tc.root, tc.target, got, tc.want)
			}
		})
	}
}

func TestExtractDraftLiveStateText(t *testing.T) {
	if got := orch.ExtractLiveStateText(nil); got != "" {
		t.Fatalf("nil live state = %q, want empty", got)
	}

	live := &protocol.SessionLiveState{
		LiveSegments: []protocol.LiveSegment{
			{Markdown: "  first part  "},
			{Markdown: "   "},
			{Markdown: "second part\n"},
		},
		StreamingMarkdown: "fallback should not be used",
	}
	if got := orch.ExtractLiveStateText(live); got != "first part\n\nsecond part" {
		t.Fatalf("LiveSegments extraction = %q, want %q", got, "first part\n\nsecond part")
	}

	fallbackLive := &protocol.SessionLiveState{
		LiveSegments:      []protocol.LiveSegment{{Markdown: "  "}},
		StreamingMarkdown: "  streamed json  ",
	}
	if got := orch.ExtractLiveStateText(fallbackLive); got != "streamed json" {
		t.Fatalf("StreamingMarkdown fallback = %q, want %q", got, "streamed json")
	}
}

func TestPickDraftRejectOption(t *testing.T) {
	t.Run("interactive question never returns reject option", func(t *testing.T) {
		item := protocol.PendingInteraction{
			Kind: "question",
			Options: []protocol.InteractionOption{
				{ID: "reject_once", Scope: "reject"},
			},
		}
		if got := orch.PickDraftRejectOption("codex", item); got != "" {
			t.Fatalf("question orch.PickDraftRejectOption() = %q, want empty", got)
		}
	})

	t.Run("prefers exact reject_once over other reject-scoped options", func(t *testing.T) {
		item := protocol.PendingInteraction{
			Kind: "permission",
			Options: []protocol.InteractionOption{
				{ID: "allow_once", Scope: "allow"},
				{ID: "reject_always", Scope: "reject"},
				{ID: "reject_once", Scope: "reject"},
			},
		}
		if got := orch.PickDraftRejectOption("agy", item); got != "reject_once" {
			t.Fatalf("orch.PickDraftRejectOption() = %q, want %q", got, "reject_once")
		}
	})

	t.Run("falls back to non-preferred reject-scoped option", func(t *testing.T) {
		item := protocol.PendingInteraction{
			Kind: "permission",
			Options: []protocol.InteractionOption{
				{ID: "allow_once", Scope: "allow"},
				{ID: "reject_always", Scope: "reject"},
			},
		}
		if got := orch.PickDraftRejectOption("agy", item); got != "reject_always" {
			t.Fatalf("orch.PickDraftRejectOption() = %q, want %q", got, "reject_always")
		}
	})

	t.Run("classifies scope via clidesc when option scope is empty", func(t *testing.T) {
		item := protocol.PendingInteraction{
			Kind: "permission",
			Options: []protocol.InteractionOption{
				{ID: "accept"},
				{ID: "decline"},
			},
		}
		if got := orch.PickDraftRejectOption("codex", item); got != "decline" {
			t.Fatalf("orch.PickDraftRejectOption() = %q, want %q", got, "decline")
		}
	})

	t.Run("returns empty when only allow options exist", func(t *testing.T) {
		item := protocol.PendingInteraction{
			Kind: "permission",
			Options: []protocol.InteractionOption{
				{ID: "allow_once", Scope: "allow"},
			},
		}
		if got := orch.PickDraftRejectOption("agy", item); got != "" {
			t.Fatalf("orch.PickDraftRejectOption() = %q, want empty", got)
		}
	})
}
