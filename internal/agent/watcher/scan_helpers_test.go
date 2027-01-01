package watcher

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
)

func TestBindLocalTmuxPanesExclusiveAndTakeoverExclusion(t *testing.T) {
	tmp := t.TempDir()
	allowedProj := filepath.Join(tmp, "allowed-proj")
	forbiddenProj := filepath.Join(tmp, "forbidden-proj")
	for _, d := range []string{allowedProj, forbiddenProj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	ad := &stubRewindAdapter{name: "codex"}
	m := NewManager(&config.Config{
		EnabledCLIs:  []string{"codex"},
		AllowedRoots: []string{allowedProj},
	}, nil, nil, []adapters.AgentAdapter{ad}, nil)

	prepared := []preparedDiscoveredRecord{
		{
			key: "codex:s-bound",
			rec: adapters.SessionRecord{AgentType: "codex", SessionID: "s-bound", ProjectPath: allowedProj, UpdatedAt: 100},
		},
		{
			key:                  "codex:s-taken-exact",
			rec:                  adapters.SessionRecord{AgentType: "codex", SessionID: "s-taken-exact", ProjectPath: allowedProj, UpdatedAt: 500},
			nativeTakeoverPaneID: "%10",
		},
		{
			key:                  "codex:s-taken-star",
			rec:                  adapters.SessionRecord{AgentType: "codex", SessionID: "s-taken-star", ProjectPath: allowedProj, UpdatedAt: 600},
			nativeTakeoverPaneID: "*",
		},
		{
			key:             "codex:s-remote",
			rec:             adapters.SessionRecord{AgentType: "codex", SessionID: "s-remote", ProjectPath: allowedProj, UpdatedAt: 700},
			createdRemotely: true,
		},
		{
			key:                "codex:s-auto",
			rec:                adapters.SessionRecord{AgentType: "codex", SessionID: "s-auto", ProjectPath: allowedProj, UpdatedAt: 800},
			effectiveAutomated: true,
		},
		{
			key: "codex:s-appdata",
			rec: adapters.SessionRecord{AgentType: "codex", SessionID: "s-appdata", ProjectPath: allowedProj, AppDataDir: "/tmp/isolated", UpdatedAt: 900},
		},
		{
			key: "codex:s-older",
			rec: adapters.SessionRecord{AgentType: "codex", SessionID: "s-older", ProjectPath: allowedProj, UpdatedAt: 200},
		},
		{
			key: "codex:s-newest",
			rec: adapters.SessionRecord{AgentType: "codex", SessionID: "s-newest", ProjectPath: allowedProj, UpdatedAt: 300},
		},
	}

	panes := []tmux.PaneInfo{
		// Explicit bound pane matches s-bound.
		{PaneID: "%1", CurrentCommand: "codex", CurrentPath: allowedProj, BoundSessionID: "s-bound"},
		// Explicit bound pane for taken-over session must NOT re-bind to %10.
		{PaneID: "%10", CurrentCommand: "codex", CurrentPath: allowedProj, BoundSessionID: "s-taken-exact"},
		// Unbound pane %2 in allowedProj can bind s-taken-exact (only %10 was taken over), skipping s-taken-star/remote/auto/appdata.
		{PaneID: "%2", CurrentCommand: "codex", CurrentPath: allowedProj},
		// Second unbound pane %3 in allowedProj should exclusively pick s-newest.
		{PaneID: "%3", CurrentCommand: "codex", CurrentPath: allowedProj},
		// Unbound pane in forbiddenProj must be ignored.
		{PaneID: "%4", CurrentCommand: "codex", CurrentPath: forbiddenProj},
		// Unbound pane running wrong command must be ignored.
		{PaneID: "%5", CurrentCommand: "agy", CurrentPath: allowedProj},
	}

	got := m.bindLocalTmuxPanes(ad, panes, prepared)

	if p := got["codex:s-bound"]; p == nil || p.PaneID != "%1" {
		t.Fatalf("expected codex:s-bound -> %%1, got %+v", p)
	}
	if p := got["codex:s-taken-exact"]; p == nil || p.PaneID != "%2" {
		t.Fatalf("expected codex:s-taken-exact to skip %%10 and bind %%2, got %+v", p)
	}
	if p := got["codex:s-newest"]; p == nil || p.PaneID != "%3" {
		t.Fatalf("expected codex:s-newest -> %%3, got %+v", p)
	}
	for _, excluded := range []string{"codex:s-taken-star", "codex:s-remote", "codex:s-auto", "codex:s-appdata", "codex:s-older"} {
		if p := got[excluded]; p != nil {
			t.Fatalf("expected %s not to bind any pane, got %+v", excluded, p)
		}
	}
	if len(got) != 3 {
		t.Fatalf("expected exactly 3 bound sessions, got %d (%+v)", len(got), got)
	}
}

func TestPrepareAdapterRecordsFilteringDedupeAndStatusReconciliation(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	allowedProj := filepath.Join(tmp, "allowed")
	forbiddenProj := filepath.Join(tmp, "forbidden")
	for _, d := range []string{allowedProj, forbiddenProj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	st, err := store.Open(filepath.Join(tmp, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Seed dismissed error and everRemote for s-bot.
	if _, _, err := st.SyncSessionBaselineOrUpdate("codex", "s-err", 1, "hi", 1, true, 1); err != nil {
		t.Fatal(err)
	}
	if err := st.DismissError("codex", "s-err", 200); err != nil {
		t.Fatal(err)
	}
	if err := st.MarkRemoteOrigin("codex", "s-bot", true); err != nil {
		t.Fatal(err)
	}

	m := NewManager(&config.Config{
		EnabledCLIs:  []string{"codex"},
		AllowedRoots: []string{allowedProj},
	}, st, nil, nil, nil)
	m.SetBotSessionLookup(func(agentType, sessionID string) bool {
		return agentType == "codex" && sessionID == "s-bot"
	})

	// Seed staleRunning suppression for s-stale.
	m.mu.Lock()
	m.staleRunning["codex:s-stale"] = staleRunningSuppression{untilUnix: 500, status: "idle"}
	m.mu.Unlock()

	recs := []adapters.SessionRecord{
		// Disallowed path must be filtered out.
		{AgentType: "codex", SessionID: "s-forbidden", ProjectPath: forbiddenProj, Status: "idle", UpdatedAt: 100},
		// Duplicate s-dup: non-automated newer record should win.
		{AgentType: "codex", SessionID: "s-dup", ProjectPath: allowedProj, Status: "idle", UpdatedAt: 100, IsAutomated: true, FilePath: "/tmp/old.jsonl"},
		{AgentType: "codex", SessionID: "s-dup", ProjectPath: allowedProj, Status: "idle", UpdatedAt: 150, IsAutomated: false, FilePath: "/tmp/new.jsonl"},
		// Dismissed error should be cleared to idle.
		{AgentType: "codex", SessionID: "s-err", ProjectPath: allowedProj, Status: "error", LastError: "boom", LastErrorAt: 150, UpdatedAt: 150},
		// Stale running suppressed while UpdatedAt <= untilUnix.
		{AgentType: "codex", SessionID: "s-stale", ProjectPath: allowedProj, Status: "running", UpdatedAt: 400},
		// Bot session must remain effectiveAutomated even with EverRemote=true.
		{AgentType: "codex", SessionID: "s-bot", ProjectPath: allowedProj, Status: "idle", UpdatedAt: 100},
	}

	seen := make(map[string]struct{})
	prepared, ok := m.prepareAdapterRecords(ctx, recs, false, seen)
	if !ok {
		t.Fatalf("expected prepareAdapterRecords ok=true")
	}
	if len(prepared) != 4 {
		t.Fatalf("expected 4 prepared records, got %d", len(prepared))
	}
	if _, hasForbidden := seen["codex:s-forbidden"]; hasForbidden {
		t.Fatalf("disallowed session should not be recorded in seen")
	}

	byKey := make(map[string]preparedDiscoveredRecord, len(prepared))
	for _, p := range prepared {
		byKey[p.key] = p
	}

	if got := byKey["codex:s-dup"]; got.rec.FilePath != "/tmp/new.jsonl" || got.effectiveAutomated {
		t.Fatalf("expected dedupe to prefer non-automated newer record, got %+v", got)
	}
	if got := byKey["codex:s-err"]; got.rec.Status != "idle" || got.rec.LastError != "" || got.rec.LastErrorAt != 0 {
		t.Fatalf("expected dismissed error to clear to idle, got %+v", got.rec)
	}
	if got := byKey["codex:s-stale"]; got.rec.Status != "idle" {
		t.Fatalf("expected staleRunning suppression to force idle, got status=%q", got.rec.Status)
	}
	if got := byKey["codex:s-bot"]; !got.isBot || !got.effectiveAutomated {
		t.Fatalf("expected bot session to stay isBot=true and effectiveAutomated=true, got %+v", got)
	}

	// Cancelled context should abort early and return ok=false.
	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if got, ok := m.prepareAdapterRecords(cancelCtx, recs, false, make(map[string]struct{})); ok || got != nil {
		t.Fatalf("expected cancelled context to return (nil, false), got (%+v, %v)", got, ok)
	}
}

func TestPruneMissingSessionsPreservesUnsucceededAdaptersAndSeen(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1_700_000_000, 0)
	m := NewManager(&config.Config{EnabledCLIs: []string{"codex", "agy"}}, nil, nil, nil, nil)
	m.nowFunc = func() time.Time { return now }

	m.mu.Lock()
	m.sessions["codex:gone"] = cachedSession{rec: adapters.SessionRecord{AgentType: "codex", SessionID: "gone"}}
	m.staleRunning["codex:gone"] = staleRunningSuppression{untilUnix: 100, status: "idle"}
	m.nativeErrors["codex:gone"] = nativeSessionError{message: "err"}
	m.childAutomated["codex:gone"] = true
	m.pendingUserMsgs["codex:gone"] = []pendingUserMessage{{id: "u1"}}
	m.lastNativeTurnEndedAt["codex:gone"] = 100

	m.sessions["codex:kept"] = cachedSession{rec: adapters.SessionRecord{AgentType: "codex", SessionID: "kept"}}
	m.sessions["agy:failed-adapter"] = cachedSession{rec: adapters.SessionRecord{AgentType: "agy", SessionID: "failed-adapter"}}
	m.mu.Unlock()

	m.registerPendingCreate(&pendingCreate{
		agentType: "codex",
		pendingID: "p-expired",
		exitedAt:  now.Add(-pendingCreateExitGrace - time.Second),
	})
	m.registerPendingCreate(&pendingCreate{
		agentType: "codex",
		pendingID: "p-active",
	})

	succeeded := map[string]bool{"codex": true}
	seen := map[string]struct{}{"codex:kept": {}}
	m.pruneMissingSessions(ctx, succeeded, seen)

	m.mu.RLock()
	defer m.mu.RUnlock()
	if _, exists := m.sessions["codex:gone"]; exists {
		t.Fatalf("expected codex:gone to be pruned")
	}
	if _, exists := m.staleRunning["codex:gone"]; exists {
		t.Fatalf("expected staleRunning for codex:gone to be pruned")
	}
	if _, exists := m.nativeErrors["codex:gone"]; exists {
		t.Fatalf("expected nativeErrors for codex:gone to be pruned")
	}
	if _, exists := m.childAutomated["codex:gone"]; exists {
		t.Fatalf("expected childAutomated for codex:gone to be pruned")
	}
	if _, exists := m.pendingUserMsgs["codex:gone"]; exists {
		t.Fatalf("expected pendingUserMsgs for codex:gone to be pruned")
	}
	if _, exists := m.lastNativeTurnEndedAt["codex:gone"]; exists {
		t.Fatalf("expected lastNativeTurnEndedAt for codex:gone to be pruned")
	}
	if _, exists := m.sessions["codex:kept"]; !exists {
		t.Fatalf("expected seen session codex:kept to be preserved")
	}
	if _, exists := m.sessions["agy:failed-adapter"]; !exists {
		t.Fatalf("expected session from non-succeeded adapter agy to be preserved")
	}

	m.pendingMu.Lock()
	pendingCount := len(m.pendingCreates)
	remainingID := ""
	if pendingCount == 1 {
		remainingID = m.pendingCreates[0].pendingID
	}
	m.pendingMu.Unlock()
	if pendingCount != 1 || remainingID != "p-active" {
		t.Fatalf("expected only p-active pending create to remain, got count=%d id=%q", pendingCount, remainingID)
	}
}

type stubDirtyClassifyAdapter struct {
	stubRewindAdapter
	watchRoots []string
	extraFiles []string
}

func (a *stubDirtyClassifyAdapter) WatchRoots() []string      { return a.watchRoots }
func (a *stubDirtyClassifyAdapter) ExtraWatchFiles() []string { return a.extraFiles }

func TestClassifyDirtyPathsRouting(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	agyRoot := filepath.Join(tmp, "agy-brain")
	codexRoot := filepath.Join(tmp, "codex-sessions")
	extraDB := filepath.Join(tmp, "summary", "conversation_summaries.db")

	agyAdapter := &stubDirtyClassifyAdapter{
		stubRewindAdapter: stubRewindAdapter{name: "agy"},
		watchRoots:        []string{agyRoot},
		extraFiles:        []string{extraDB},
	}
	codexAdapter := &stubDirtyClassifyAdapter{
		stubRewindAdapter: stubRewindAdapter{name: "codex"},
		watchRoots:        []string{codexRoot},
	}

	m := NewManager(&config.Config{EnabledCLIs: []string{"agy", "codex"}}, nil, nil, []adapters.AgentAdapter{agyAdapter, codexAdapter}, nil)

	knownCodexFile := filepath.Join(codexRoot, "s1", "transcript.jsonl")
	knownAgyFile := filepath.Join(agyRoot, "a1", "transcript.jsonl")
	m.mu.Lock()
	m.sessions["codex:s1"] = cachedSession{
		rec: adapters.SessionRecord{AgentType: "codex", SessionID: "s1", FilePath: knownCodexFile},
	}
	m.sessions["agy:a1"] = cachedSession{
		rec: adapters.SessionRecord{AgentType: "agy", SessionID: "a1", FilePath: knownAgyFile},
	}
	m.mu.Unlock()

	dirty := []string{
		knownCodexFile,
		filepath.Join(agyRoot, "a1", "transcript_full.jsonl"),
		extraDB + "-wal",
		filepath.Join(codexRoot, "new-session", "transcript.jsonl"),
		filepath.Join(tmp, "unrelated", "file.txt"),
	}

	targeted, discoverAdapters, ok := m.classifyDirtyPaths(ctx, dirty)
	if !ok {
		t.Fatalf("expected classifyDirtyPaths ok=true")
	}
	if _, hit := targeted[filepath.Clean(knownCodexFile)]; !hit {
		t.Fatalf("expected direct cached codex transcript to be targeted, got %+v", targeted)
	}
	if _, hit := targeted[filepath.Clean(knownAgyFile)]; !hit {
		t.Fatalf("expected sibling transcript_full.jsonl to target cached agy transcript, got %+v", targeted)
	}
	if len(targeted) != 2 {
		t.Fatalf("expected 2 targeted files, got %d", len(targeted))
	}
	if _, ok := discoverAdapters["agy"]; !ok {
		t.Fatalf("expected extra DB WAL write to trigger agy scoped discover")
	}
	if _, ok := discoverAdapters["codex"]; !ok {
		t.Fatalf("expected unknown file under codex WatchRoots to trigger codex scoped discover")
	}

	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, ok := m.classifyDirtyPaths(cancelCtx, dirty); ok {
		t.Fatalf("expected cancelled context to return ok=false")
	}
}

func TestMergeTargetedSessionMetadataPreservesOverlays(t *testing.T) {
	rec := &adapters.SessionRecord{
		AgentType: "agy",
		Status:    "idle",
		Title:     "disk-title",
		UpdatedAt: 100,
	}
	prev := cachedSession{
		rawAdapterStatus: "running",
		rec: adapters.SessionRecord{
			AgentType:      "agy",
			SessionID:      "s1",
			ProjectPath:    "/work/proj",
			Title:          "summary-db-title",
			AppDataDir:     "/isolated/app",
			ExternalSource: "orca",
			IsAutomated:    true,
			UpdatedAt:      250,
		},
	}

	mergeTargetedSessionMetadata(rec, prev)

	if rec.SessionID != "s1" || rec.ProjectPath != "/work/proj" {
		t.Fatalf("expected SessionID and ProjectPath preserved, got %+v", rec)
	}
	if rec.Title != "summary-db-title" {
		t.Fatalf("expected background-run-state adapter title to be preserved, got %q", rec.Title)
	}
	if rec.AppDataDir != "/isolated/app" || rec.ExternalSource != "orca" || !rec.IsAutomated {
		t.Fatalf("expected external metadata and automation flag preserved, got %+v", rec)
	}
	if rec.Status != "running" {
		t.Fatalf("expected agy running status preserved over idle transcript status, got %q", rec.Status)
	}
	if rec.UpdatedAt != 250 {
		t.Fatalf("expected monotonic UpdatedAt=250, got %d", rec.UpdatedAt)
	}
}

func TestResolvePreparedSessionStatusOverlayAndFallback(t *testing.T) {
	m := NewManager(&config.Config{EnabledCLIs: []string{"codex"}}, nil, nil, nil, nil)
	key := "codex:s1"

	// 1. Overlay running clears errors, effectiveAutomated, staleRunning, and nativeErrors.
	m.mu.Lock()
	m.staleRunning[key] = staleRunningSuppression{untilUnix: 999, status: "idle"}
	m.nativeErrors[key] = nativeSessionError{message: "old err"}
	m.mu.Unlock()
	rec := adapters.SessionRecord{AgentType: "codex", SessionID: "s1", Status: "error", LastError: "old", LastErrorAt: 10}
	hasLiveErr, effAuto := m.resolvePreparedSessionStatus(
		key, &rec, "error", 10,
		runtime.SessionOverlay{Status: "running"}, true, false, true,
	)
	if hasLiveErr || effAuto || rec.Status != "running" || rec.LastError != "" {
		t.Fatalf("overlay running mismatch: hasLiveErr=%v effAuto=%v rec=%+v", hasLiveErr, effAuto, rec)
	}

	// 2. Overlay error surfaces live error metadata.
	rec = adapters.SessionRecord{AgentType: "codex", SessionID: "s1", Status: "idle"}
	hasLiveErr, _ = m.resolvePreparedSessionStatus(
		key, &rec, "idle", 20,
		runtime.SessionOverlay{Status: "error", LastError: "boom", LastErrorAt: 30}, true, false, false,
	)
	if !hasLiveErr || rec.Status != "error" || rec.LastError != "boom" || rec.LastErrorAt != 30 {
		t.Fatalf("overlay error mismatch: hasLiveErr=%v rec=%+v", hasLiveErr, rec)
	}

	// 3. No overlay + no running honors staleRunning while UpdatedAt <= untilUnix and expires it once newer.
	m.mu.Lock()
	m.staleRunning[key] = staleRunningSuppression{untilUnix: 100, status: "idle"}
	m.mu.Unlock()
	rec = adapters.SessionRecord{AgentType: "codex", SessionID: "s1", Status: "running", UpdatedAt: 90}
	m.resolvePreparedSessionStatus(key, &rec, "running", 90, runtime.SessionOverlay{}, false, false, false)
	if rec.Status != "idle" {
		t.Fatalf("expected staleRunning to suppress running to idle, got %q", rec.Status)
	}
	rec = adapters.SessionRecord{AgentType: "codex", SessionID: "s1", Status: "running", UpdatedAt: 150}
	m.resolvePreparedSessionStatus(key, &rec, "running", 150, runtime.SessionOverlay{}, false, false, false)
	if rec.Status != "running" {
		t.Fatalf("expected newer UpdatedAt to expire staleRunning, got %q", rec.Status)
	}
	m.mu.RLock()
	_, stillSuppressed := m.staleRunning[key]
	m.mu.RUnlock()
	if stillSuppressed {
		t.Fatalf("expected expired staleRunning entry to be deleted")
	}
}
