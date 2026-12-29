package watcher

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/codex"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/omp"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

type countingFreshTmux struct {
	panes           []tmux.PaneInfo
	listCalls       atomic.Int64
	freshCalls      atomic.Int64
	invalidateCalls atomic.Int64
	sendCalls       atomic.Int64
}

func (c *countingFreshTmux) Available() bool { return true }
func (c *countingFreshTmux) ListPanes(_ context.Context) ([]tmux.PaneInfo, error) {
	c.listCalls.Add(1)
	return append([]tmux.PaneInfo(nil), c.panes...), nil
}
func (c *countingFreshTmux) ListPanesFresh(_ context.Context) ([]tmux.PaneInfo, error) {
	c.freshCalls.Add(1)
	return append([]tmux.PaneInfo(nil), c.panes...), nil
}
func (c *countingFreshTmux) InvalidateCache() {
	c.invalidateCalls.Add(1)
}
func (c *countingFreshTmux) SendPrompt(_ context.Context, _, _ string) error {
	c.sendCalls.Add(1)
	return nil
}
func (c *countingFreshTmux) SendQuickKey(_ context.Context, _, _ string) error { return nil }
func (c *countingFreshTmux) CaptureTail(_ context.Context, _ string, _ int) (string, error) {
	return "", nil
}

func BenchmarkWatcherDirtyRefreshSingleFile(b *testing.B) {
	base := b.TempDir()
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "demo")
	codexRoot := filepath.Join(base, "codex")
	ompRoot := filepath.Join(base, "omp")
	for _, d := range []string{projPath, codexRoot, ompRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			b.Fatal(err)
		}
	}

	var activeCodexFile string
	for i := 0; i < 100; i++ {
		fp := filepath.Join(codexRoot, fmt.Sprintf("rollout-%04d.jsonl", i))
		var sb strings.Builder
		fmt.Fprintf(&sb, `{"type":"session_meta","timestamp":"2026-12-20T10:00:00Z","payload":{"id":"th-%04d","cwd":%q}}`+"\n", i, projPath)
		for j := 0; j < 20; j++ {
			fmt.Fprintf(&sb, `{"type":"response_item","timestamp":"2026-12-20T10:00:01Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Reply %d"}]}}`+"\n", j)
		}
		if err := os.WriteFile(fp, []byte(sb.String()), 0o644); err != nil {
			b.Fatal(err)
		}
		if i == 0 {
			activeCodexFile = fp
		}
	}
	for i := 0; i < 50; i++ {
		fp := filepath.Join(ompRoot, fmt.Sprintf("omp-%04d.jsonl", i))
		body := fmt.Sprintf(`{"type":"session","id":"omp-%04d","cwd":%q,"timestamp":"2026-12-20T10:00:00Z"}`+"\n"+
			`{"type":"message","timestamp":"2026-12-20T10:00:01Z","message":{"role":"assistant","stopReason":"end_turn","content":[{"type":"text","text":"OMP reply"}]}}`+"\n", i, projPath)
		if err := os.WriteFile(fp, []byte(body), 0o644); err != nil {
			b.Fatal(err)
		}
	}

	st, err := store.Open(filepath.Join(base, "state.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()

	tb := &countingFreshTmux{}
	cfg := &config.Config{
		MachineID:    "m-bench",
		AllowedRoots: []string{allowedRoot},
		EnabledCLIs:  []string{"codex", "omp"},
	}
	mgr := NewManager(cfg, st, tb, []adapters.AgentAdapter{
		codex.New(codexRoot, "codex"),
		omp.New(ompRoot, "omp"),
	}, nil)

	ctx := context.Background()
	mgr.InitBaseline(ctx)
	listBefore := tb.listCalls.Load()

	f, err := os.OpenFile(activeCodexFile, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()
	deltaLine := `{"type":"response_item","timestamp":"2026-12-20T10:05:00Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Dirty delta"}]}}` + "\n"

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := f.WriteString(deltaLine); err != nil {
			b.Fatal(err)
		}
		mgr.scanDirty(ctx, []string{activeCodexFile})
	}
	b.StopTimer()
	if tb.listCalls.Load() != listBefore {
		b.Fatalf("expected 0 tmux ListPanes calls during single-file dirty refresh, got +%d", tb.listCalls.Load()-listBefore)
	}
}

func TestWatcherDirtyRefreshAndWriteRPCBypassTmuxCache(t *testing.T) {
	base := t.TempDir()
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "repo")
	codexRoot := filepath.Join(base, "codex")
	ompRoot := filepath.Join(base, "omp")
	for _, d := range []string{projPath, codexRoot, ompRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	codexFile := filepath.Join(codexRoot, "s1.jsonl")
	initCodex := strings.Join([]string{
		fmt.Sprintf(`{"type":"session_meta","timestamp":"2026-12-20T10:00:00Z","payload":{"id":"th-1","cwd":%q}}`, projPath),
		`{"type":"response_item","timestamp":"2026-12-20T10:00:01Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Hi"}]}}`,
		`{"type":"response_item","timestamp":"2026-12-20T10:00:02Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(codexFile, []byte(initCodex), 0o644); err != nil {
		t.Fatal(err)
	}

	ompFile := filepath.Join(ompRoot, "o1.jsonl")
	initOMP := fmt.Sprintf(`{"type":"session","id":"omp-1","cwd":%q,"timestamp":"2026-12-20T10:00:00Z"}`+"\n"+
		`{"type":"message","timestamp":"2026-12-20T10:00:01Z","message":{"role":"assistant","stopReason":"end_turn","content":[{"type":"text","text":"OMP ok"}]}}`+"\n", projPath)
	if err := os.WriteFile(ompFile, []byte(initOMP), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(base, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	tb := &countingFreshTmux{
		panes: []tmux.PaneInfo{{
			PaneID:         "%7",
			CurrentCommand: "codex",
			CurrentPath:    projPath,
			Attached:       true,
			BoundSessionID: "th-1",
		}},
	}
	cfg := &config.Config{
		MachineID:    "m-dirty",
		AllowedRoots: []string{allowedRoot},
		EnabledCLIs:  []string{"codex", "omp"},
	}
	mgr := NewManager(cfg, st, tb, []adapters.AgentAdapter{
		codex.New(codexRoot, "codex"),
		omp.New(ompRoot, "omp"),
	}, nil)

	ctx := context.Background()
	mgr.InitBaseline(ctx)
	listAfterBaseline := tb.listCalls.Load()

	// 1. Single-file dirty refresh updates th-1 WITHOUT calling tmux.ListPanes.
	f, err := os.OpenFile(codexFile, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"response_item","timestamp":"2026-12-20T10:05:00Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Fresh dirty answer"}]}}` + "\n")
	_ = f.Close()

	mgr.scanDirty(ctx, []string{codexFile})
	if tb.listCalls.Load() != listAfterBaseline {
		t.Fatalf("expected single-file dirty refresh to make 0 tmux ListPanes calls, got +%d", tb.listCalls.Load()-listAfterBaseline)
	}
	mgr.mu.RLock()
	cs := mgr.sessions["codex:th-1"]
	mgr.mu.RUnlock()
	if cs.rec.LatestAssistantMarkdown != "Fresh dirty answer" || cs.rec.LatestAssistantSeq != 3 {
		t.Fatalf("expected dirty refresh to update latest assistant content, got %+v", cs.rec)
	}

	// 2. [W2-3] SendPrompt on local_tmux session MUST invalidate cache and call ListPanesFresh!
	freshBefore := tb.freshCalls.Load()
	invBefore := tb.invalidateCalls.Load()
	if _, rpcErr := mgr.SendPrompt(ctx, "codex", "th-1", "follow up", nil, runtime.ConfigPatch{}); rpcErr != nil {
		t.Fatalf("SendPrompt(local_tmux): %+v", rpcErr)
	}
	if tb.invalidateCalls.Load() <= invBefore || tb.freshCalls.Load() <= freshBefore {
		t.Fatalf("expected SendPrompt to invalidate cache (%d->%d) and call ListPanesFresh (%d->%d)",
			invBefore, tb.invalidateCalls.Load(), freshBefore, tb.freshCalls.Load())
	}

	// 3. [W2-3] ScanSessionNow & TriggerScan invalidate tmux cache.
	invBefore = tb.invalidateCalls.Load()
	mgr.ScanSessionNow(ctx, "codex", "th-1")
	if tb.invalidateCalls.Load() <= invBefore {
		t.Fatalf("expected ScanSessionNow to invalidate tmux cache")
	}
	invBefore = tb.invalidateCalls.Load()
	mgr.TriggerScan(ctx)
	if tb.invalidateCalls.Load() <= invBefore {
		t.Fatalf("expected TriggerScan to invalidate tmux cache")
	}
}

func TestWatcherDirtyRefreshRejectsSymlinkReplacementAndPrunesSession(t *testing.T) {
	base := t.TempDir()
	allowedRoot := filepath.Join(base, "workspace")
	projPath := filepath.Join(allowedRoot, "repo")
	codexRoot := filepath.Join(base, "codex")
	ompRoot := filepath.Join(base, "omp")
	outsideDir := filepath.Join(base, "outside")
	for _, d := range []string{projPath, codexRoot, ompRoot, outsideDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	codexFile := filepath.Join(codexRoot, "s1.jsonl")
	initCodex := strings.Join([]string{
		fmt.Sprintf(`{"type":"session_meta","timestamp":"2026-12-20T10:00:00Z","payload":{"id":"th-1","cwd":%q}}`, projPath),
		`{"type":"response_item","timestamp":"2026-12-20T10:00:01Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Original safe reply"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(codexFile, []byte(initCodex), 0o644); err != nil {
		t.Fatal(err)
	}

	secretFile := filepath.Join(outsideDir, "secret.jsonl")
	secretContent := strings.Join([]string{
		fmt.Sprintf(`{"type":"session_meta","timestamp":"2026-12-20T10:05:00Z","payload":{"id":"th-1","cwd":%q}}`, projPath),
		`{"type":"response_item","timestamp":"2026-12-20T10:05:01Z","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"SECRET_OUTSIDE_FILE_CONTENT"}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(secretFile, []byte(secretContent), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(base, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	codexAdp := codex.New(codexRoot, "codex")
	ompAdp := omp.New(ompRoot, "omp")
	cfg := &config.Config{
		MachineID:    "m-symlink",
		AllowedRoots: []string{allowedRoot},
		EnabledCLIs:  []string{"codex", "omp"},
	}
	mgr := NewManager(cfg, st, &countingFreshTmux{}, []adapters.AgentAdapter{codexAdp, ompAdp}, nil)

	ctx := context.Background()
	mgr.InitBaseline(ctx)
	mgr.mu.RLock()
	if _, exists := mgr.sessions["codex:th-1"]; !exists {
		mgr.mu.RUnlock()
		t.Fatalf("expected baseline session codex:th-1 to exist")
	}
	mgr.mu.RUnlock()

	// Replace cached transcript file at runtime with a symlink pointing outside WatchRoots.
	if err := os.Remove(codexFile); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, codexFile); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}

	// Direct ParseSessionMetadata must fail closed on symlink escape too.
	if _, perr := codexAdp.ParseSessionMetadata(codexFile); perr == nil {
		t.Fatalf("expected codex ParseSessionMetadata to reject symlink escape")
	}

	// Trigger targeted dirty refresh on the replaced path.
	mgr.scanDirty(ctx, []string{codexFile})

	mgr.mu.RLock()
	cs, stillExists := mgr.sessions["codex:th-1"]
	mgr.mu.RUnlock()
	if stillExists {
		if strings.Contains(cs.rec.LatestAssistantMarkdown, "SECRET_OUTSIDE_FILE_CONTENT") {
			t.Fatalf("security failure: external symlink content leaked into watcher session")
		}
		t.Fatalf("expected symlink-replaced session codex:th-1 to be pruned from watcher, still present: %+v", cs.rec)
	}

	// Also verify OMP adapter rejects external symlink in ParseSessionMetadata.
	ompLink := filepath.Join(ompRoot, "escape.jsonl")
	if err := os.Symlink(secretFile, ompLink); err != nil {
		t.Fatal(err)
	}
	if _, perr := ompAdp.ParseSessionMetadata(ompLink); perr == nil {
		t.Fatalf("expected omp ParseSessionMetadata to reject symlink escape")
	}
}
