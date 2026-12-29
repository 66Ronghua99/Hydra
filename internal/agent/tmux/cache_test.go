package tmux

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBridgeCacheTTL_FreshBypass_AndSkipPSWithoutAgentPanes(t *testing.T) {
	fakeBinDir := t.TempDir()
	modeFile := filepath.Join(fakeBinDir, "mode")
	if err := os.WriteFile(modeFile, []byte("shell-only"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Fake tmux binary isolated strictly inside fakeBinDir; NEVER touches host tmux server.
	fakeTmux := filepath.Join(fakeBinDir, "tmux")
	tmuxScript := `#!/bin/sh
mode="$(cat "` + modeFile + `")"
if [ "$1" = "list-panes" ]; then
  if [ "$mode" = "no-server" ]; then
    exit 1
  elif [ "$mode" = "agent-pane" ]; then
    printf '%%2\tdev\tagy\t/tmp/proj\t1\t4242\n'
  else
    printf '%%1\tdev\tzsh\t/tmp/proj\t1\t1001\n'
  fi
  exit 0
fi
if [ "$1" = "list-clients" ]; then
  printf 'dev\t1700000000\n'
  exit 0
fi
exit 0
`
	if err := os.WriteFile(fakeTmux, []byte(tmuxScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", fakeBinDir+":"+os.Getenv("PATH"))

	now := time.Unix(1700000000, 0)
	b := NewBridge()
	b.nowFunc = func() time.Time { return now }
	b.SetAgentBinaries([]string{"agy", "codex"})

	ctx := context.Background()

	// 1. Shell-only pane: executes tmux once, skips `ps` completely (psExecCount == 0).
	panes, err := b.ListPanes(ctx)
	if err != nil || len(panes) != 1 || panes[0].CurrentCommand != "zsh" {
		t.Fatalf("unexpected panes: err=%v panes=%+v", err, panes)
	}
	if b.listPanesExecCount.Load() != 1 || b.psExecCount.Load() != 0 {
		t.Fatalf("expected 1 tmux exec and 0 ps execs for non-agent pane, got tmux=%d ps=%d", b.listPanesExecCount.Load(), b.psExecCount.Load())
	}

	// 2. Repeated calls within 3s TTL hit cache (0 additional forks).
	now = now.Add(2 * time.Second)
	for i := 0; i < 5; i++ {
		if _, err := b.ListPanes(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if b.listPanesExecCount.Load() != 1 || b.psExecCount.Load() != 0 {
		t.Fatalf("expected cache hits within TTL, got tmux=%d ps=%d", b.listPanesExecCount.Load(), b.psExecCount.Load())
	}

	// 3. ListPanesFresh bypasses cache immediately ([W2-3]) and forks ps only when matching agent pane appears.
	if err := os.WriteFile(modeFile, []byte("agent-pane"), 0o644); err != nil {
		t.Fatal(err)
	}
	fresh, err := b.ListPanesFresh(ctx)
	if err != nil || len(fresh) != 1 || fresh[0].CurrentCommand != "agy" {
		t.Fatalf("expected ListPanesFresh to observe agent-pane immediately, err=%v panes=%+v", err, fresh)
	}
	if b.listPanesExecCount.Load() != 2 || b.psExecCount.Load() != 1 {
		t.Fatalf("expected ListPanesFresh to run tmux (2) and ps (1), got tmux=%d ps=%d", b.listPanesExecCount.Load(), b.psExecCount.Load())
	}

	// 4. Negative backoff (8s) when no tmux server is running.
	if err := os.WriteFile(modeFile, []byte("no-server"), 0o644); err != nil {
		t.Fatal(err)
	}
	now = now.Add(4 * time.Second) // past 3s active TTL
	none, err := b.ListPanes(ctx)
	if err != nil || len(none) != 0 {
		t.Fatalf("expected nil panes when no server, err=%v panes=%+v", err, none)
	}
	if b.listPanesExecCount.Load() != 3 {
		t.Fatalf("expected tmux exec count=3 after TTL expiry, got %d", b.listPanesExecCount.Load())
	}
	// Still cached at +6s (within 8s negative backoff).
	now = now.Add(6 * time.Second)
	_, _ = b.ListPanes(ctx)
	if b.listPanesExecCount.Load() != 3 {
		t.Fatalf("expected negative backoff cache hit at +6s, got tmux=%d", b.listPanesExecCount.Load())
	}
	// Expires after 8s negative backoff.
	now = now.Add(3 * time.Second)
	_, _ = b.ListPanes(ctx)
	if b.listPanesExecCount.Load() != 4 {
		t.Fatalf("expected refresh after 8s negative backoff, got tmux=%d", b.listPanesExecCount.Load())
	}
}
