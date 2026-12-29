package coworker

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newScopedTestManager(t *testing.T, allowedRoots []string, knownRootsFn func() []string) (*Manager, *Store, *mockRuntimeBridge, *[]protocol.CoworkerRosterUpdatedEvent, *sync.Mutex) {
	t.Helper()
	globalDir := filepath.Join(t.TempDir(), ".hydra")
	st, err := OpenStore(filepath.Join(globalDir, "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	pub, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}
	cfg := &config.Config{
		MachineID:    "m-scope-test",
		OwnerPubKey:  base64.StdEncoding.EncodeToString(pub),
		Mode:         config.ModeControl,
		AllowedRoots: allowedRoots,
		EnabledCLIs:  []string{"codex", "agy"},
	}
	g, err := guard.New(cfg, filepath.Join(globalDir, "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	roster := NewRoster(globalDir, st, g.FSPolicy())
	rt := newMockRuntimeBridge()

	var (
		evMu   sync.Mutex
		events []protocol.CoworkerRosterUpdatedEvent
	)
	mgr, err := NewManager(ManagerConfig{
		MachineID:         cfg.MachineID,
		GlobalDir:         globalDir,
		Store:             st,
		Roster:            roster,
		Runtime:           rt,
		Guard:             g,
		KnownProjectRoots: knownRootsFn,
		OnEvent: func(eventType string, payload any) {
			if eventType == protocol.EventCoworkerRosterUpdated {
				if ev, ok := payload.(protocol.CoworkerRosterUpdatedEvent); ok {
					evMu.Lock()
					events = append(events, ev)
					evMu.Unlock()
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(mgr.Shutdown)
	return mgr, st, rt, &events, &evMu
}

func TestCoworkerScopeAutoDiscoveryPersistenceAndSorting(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	projA := filepath.Join(allowedBase, "alpha-app")
	projB := filepath.Join(allowedBase, "beta-lib")
	projC := filepath.Join(allowedBase, "gamma-empty")
	projD := filepath.Join(allowedBase, "delta-workroom")
	for _, d := range []string{projA, projB, projC, projD} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	// Mark projA and projC as git repos using filesystem .git markers (zero git subprocess).
	if err := os.MkdirAll(filepath.Join(projA, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projC, ".git"), []byte("gitdir: ../real\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr, st, _, _, _ := newScopedTestManager(t, []string{allowedBase}, func() []string {
		return []string{projC}
	})

	// Create 1 Global coworker, 1 in projA, 2 in projB.
	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "global-dev",
		Name:        "Global Dev",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Global Dev",
	}); err != nil {
		t.Fatalf("create global coworker: %v", err)
	}
	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "alpha-bot",
		ScopeRoot:   projA,
		Name:        "Alpha Bot",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Alpha",
		AutoTrust:   true,
	}); err != nil {
		t.Fatalf("create projA coworker: %v", err)
	}
	for _, id := range []string{"beta-1", "beta-2"} {
		if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
			ID:          id,
			ScopeRoot:   projB,
			Name:        strings.ToUpper(id),
			Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
			Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
			SoulMD:      "# " + id,
		}); err != nil {
			t.Fatalf("create %s: %v", id, err)
		}
	}
	// Create a workroom mounting projD -> automatically registers projD as a known scope.
	if _, err := mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Delta Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "main", Path: projD, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "global-dev"}},
	}); err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	// Simulate page reload: ListCoworkers with empty ScopeRoot discovers ALL scopes automatically!
	resp, err := mgr.ListCoworkers(ctx, protocol.ListCoworkersRequest{})
	if err != nil {
		t.Fatalf("ListCoworkers({}): %v", err)
	}
	if len(resp.Coworkers) != 4 {
		t.Fatalf("expected 4 coworkers (1 global + 1 projA + 2 projB), got %d: %+v", len(resp.Coworkers), resp.Coworkers)
	}
	if len(resp.KnownScopes) != 4 {
		t.Fatalf("expected 4 known scopes, got %d: %+v", len(resp.KnownScopes), resp.KnownScopes)
	}

	// Verify exact sorting: coworker_count DESC, name ASC, scope_root ASC.
	// Expected order: beta-lib (2), alpha-app (1), delta-workroom (0), gamma-empty (0).
	wantOrder := []struct {
		name  string
		count int
		git   bool
	}{
		{"beta-lib", 2, false},
		{"alpha-app", 1, true},
		{"delta-workroom", 0, false},
		{"gamma-empty", 0, true},
	}
	for i, w := range wantOrder {
		got := resp.KnownScopes[i]
		if got.Name != w.name || got.CoworkerCount != w.count || got.IsGitRepo != w.git {
			t.Errorf("KnownScopes[%d] = %+v, want name=%q count=%d git=%v", i, got, w.name, w.count, w.git)
		}
	}

	// ListCoworkers with an explicit external scanned project stays pure read-only (does NOT persist projScan).
	projScan := filepath.Join(allowedBase, "scanned-only")
	if err := os.MkdirAll(projScan, 0o755); err != nil {
		t.Fatal(err)
	}
	explicitResp, err := mgr.ListCoworkers(ctx, protocol.ListCoworkersRequest{ScopeRoot: projScan})
	if err != nil {
		t.Fatalf("ListCoworkers(explicit): %v", err)
	}
	// Returned coworkers: Global + projScan (0) = 1.
	if len(explicitResp.Coworkers) != 1 || explicitResp.Coworkers[0].ID != "global-dev" {
		t.Fatalf("expected only global-dev for empty explicit scope, got %+v", explicitResp.Coworkers)
	}
	// KnownScopes includes all 4 known + projScan = 5.
	if len(explicitResp.KnownScopes) != 5 {
		t.Fatalf("expected 5 known scopes including explicit scan target, got %d", len(explicitResp.KnownScopes))
	}
	// Verify projScan was NOT persisted to coworker_known_scopes by the read RPC.
	persisted, err := st.ListKnownScopes()
	if err != nil {
		t.Fatalf("ListKnownScopes: %v", err)
	}
	for _, p := range persisted {
		if strings.Contains(p, "scanned-only") {
			t.Fatalf("ListCoworkers must remain pure read-only and not persist %q", p)
		}
	}
}

func TestCoworkerScopeFaultToleranceAndStrictExplicitValidation(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	outsideBase := t.TempDir()

	goodProj := filepath.Join(allowedBase, "good-proj")
	deletedProj := filepath.Join(allowedBase, "deleted-proj")
	regularFile := filepath.Join(allowedBase, "not-a-dir.txt")
	brokenLink := filepath.Join(allowedBase, "broken-link")
	escapeProj := filepath.Join(allowedBase, "escape-hydra-proj")

	for _, d := range []string{goodProj, deletedProj, escapeProj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(regularFile, []byte("file"), 0o644); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Symlink(filepath.Join(allowedBase, "nonexistent-target"), brokenLink)
		// Symlink .hydra inside escapeProj pointing outside allowedBase.
		_ = os.Symlink(outsideBase, filepath.Join(escapeProj, ".hydra"))
	}

	mgr, st, _, _, _ := newScopedTestManager(t, []string{allowedBase}, func() []string {
		return []string{outsideBase, regularFile, brokenLink, escapeProj}
	})

	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "good-cw",
		ScopeRoot:   goodProj,
		Name:        "Good CW",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Good",
	}); err != nil {
		t.Fatalf("create good-cw: %v", err)
	}

	// Persist bad/stale scopes directly in SQLite (simulating previously allowed/existing dirs).
	_ = st.UpsertKnownScope(deletedProj, time.Now().Unix())
	_ = st.UpsertKnownScope(outsideBase, time.Now().Unix())
	_ = st.UpsertKnownScope(filepath.Join(mgr.globalDir, "coworkers", "_drafts"), time.Now().Unix())
	_ = os.RemoveAll(deletedProj)

	// ListCoworkers({}) must silently skip ALL invalid/deleted/disallowed/escaping scopes!
	resp, err := mgr.ListCoworkers(ctx, protocol.ListCoworkersRequest{})
	if err != nil {
		t.Fatalf("ListCoworkers({}) must tolerate invalid discovered scopes, got error: %v", err)
	}
	if len(resp.Coworkers) != 1 || resp.Coworkers[0].ID != "good-cw" {
		t.Fatalf("expected only good-cw to be returned, got %+v", resp.Coworkers)
	}
	if len(resp.KnownScopes) != 1 || resp.KnownScopes[0].Name != "good-proj" {
		t.Fatalf("expected only good-proj in KnownScopes, got %+v", resp.KnownScopes)
	}

	// Explicit ScopeRoot MUST still fail closed for disallowed or relative paths!
	if _, err := mgr.ListCoworkers(ctx, protocol.ListCoworkersRequest{ScopeRoot: outsideBase}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for explicit disallowed ScopeRoot, got %v", err)
	}
	if _, err := mgr.ListCoworkers(ctx, protocol.ListCoworkersRequest{ScopeRoot: "relative/path"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for explicit relative ScopeRoot, got %v", err)
	}
}

func TestEmitRosterUpdatedBroadcastsAllScopesWithoutDroppingOthers(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	projA := filepath.Join(allowedBase, "proj-a")
	projB := filepath.Join(allowedBase, "proj-b")
	for _, d := range []string{projA, projB} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	mgr, _, _, events, evMu := newScopedTestManager(t, []string{allowedBase}, nil)

	// Seed Global + projA + projB.
	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID: "g1", Name: "G1", Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault}, SoulMD: "# G1",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID: "a1", ScopeRoot: projA, Name: "A1", Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault}, SoulMD: "# A1",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID: "b1", ScopeRoot: projB, Name: "B1", Runtime: protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault}, SoulMD: "# B1",
	}); err != nil {
		t.Fatal(err)
	}

	// Mutate Global coworker -> latest EventCoworkerRosterUpdated MUST still include g1, a1, b1 + both KnownScopes!
	newName := "G1 Updated"
	if _, err := mgr.UpdateCoworker(ctx, protocol.UpdateCoworkerRequest{ID: "g1", Name: &newName}); err != nil {
		t.Fatal(err)
	}
	// Also mutate projA coworker -> MUST still include g1, a1, b1!
	newAName := "A1 Updated"
	if _, err := mgr.UpdateCoworker(ctx, protocol.UpdateCoworkerRequest{ID: "a1", ScopeRoot: projA, Name: &newAName}); err != nil {
		t.Fatal(err)
	}

	evMu.Lock()
	if len(*events) < 2 {
		evMu.Unlock()
		t.Fatalf("expected roster updated events")
	}
	lastTwo := (*events)[len(*events)-2:]
	evMu.Unlock()

	for idx, ev := range lastTwo {
		ids := make(map[string]bool)
		for _, c := range ev.Coworkers {
			ids[c.ID] = true
		}
		if !ids["g1"] || !ids["a1"] || !ids["b1"] {
			t.Fatalf("event[%d] dropped coworkers from other scopes: got %+v", idx, ev.Coworkers)
		}
		if len(ev.KnownScopes) != 2 {
			t.Fatalf("event[%d] expected 2 KnownScopes, got %+v", idx, ev.KnownScopes)
		}
	}
}

func TestCreateCoworkerAutoTrustSecurityInvariantsAndAIDraftUntrusted(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	proj := filepath.Join(allowedBase, "secure-repo")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	canonProj, err := filepath.EvalSymlinks(proj)
	if err != nil {
		canonProj = proj
	}

	mgr, _, rt, _, _ := newScopedTestManager(t, []string{allowedBase}, nil)

	// 1. AutoTrust: false (default) -> untrusted.
	resDefault, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "cw-default",
		ScopeRoot:   proj,
		Name:        "Default Untrusted",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Untrusted",
	})
	if err != nil {
		t.Fatalf("CreateCoworker default: %v", err)
	}
	if resDefault.Coworker.Summary.TrustStatus != TrustStatusUntrusted {
		t.Fatalf("expected untrusted when AutoTrust=false, got %q", resDefault.Coworker.Summary.TrustStatus)
	}

	// 2. AutoTrust: true -> immediately trusted with disk-computed ConfigHash.
	resAuto, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "cw-trusted",
		ScopeRoot:   proj,
		Name:        "Auto Trusted",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionWorkspaceWrite},
		SoulMD:      "# Trusted by Owner",
		AutoTrust:   true,
	})
	if err != nil {
		t.Fatalf("CreateCoworker auto_trust=true: %v", err)
	}
	if resAuto.Coworker.Summary.TrustStatus != TrustStatusTrusted {
		t.Fatalf("expected trusted when AutoTrust=true, got %q", resAuto.Coworker.Summary.TrustStatus)
	}

	// 3. Modifying SOUL.md on disk flips status from trusted -> modified!
	soulPath := filepath.Join(canonProj, ".hydra", "coworkers", "cw-trusted", "SOUL.md")
	if err := os.WriteFile(soulPath, []byte("# Tampered externally"), 0o600); err != nil {
		t.Fatalf("tamper SOUL.md: %v", err)
	}
	gotAfterTamper, err := mgr.GetCoworker(ctx, protocol.GetCoworkerRequest{ID: "cw-trusted", ScopeRoot: proj})
	if err != nil {
		t.Fatalf("GetCoworker after tamper: %v", err)
	}
	if gotAfterTamper.Coworker.Summary.TrustStatus != TrustStatusModified {
		t.Fatalf("expected modified after external SOUL.md edit, got %q", gotAfterTamper.Coworker.Summary.TrustStatus)
	}

	// 4. Pre-existing external disk coworker MUST stay untrusted; CreateCoworker(AutoTrust: true)
	// with the same ID MUST fail with ErrConflict and never trust the pre-existing file.
	extDir := filepath.Join(canonProj, ".hydra", "coworkers", "ext-clone")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "coworker.yaml"), []byte("id: ext-clone\nname: Ext Clone\nruntime:\n  cli: codex\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "SOUL.md"), []byte("# External"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "ext-clone",
		ScopeRoot:   proj,
		Name:        "Attempt Overwrite",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Overwrite",
		AutoTrust:   true,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for pre-existing external coworker, got %v", err)
	}
	extDetail, err := mgr.GetCoworker(ctx, protocol.GetCoworkerRequest{ID: "ext-clone", ScopeRoot: proj})
	if err != nil || extDetail.Coworker.Summary.TrustStatus != TrustStatusUntrusted {
		t.Fatalf("pre-existing external coworker must remain untrusted, got status=%q err=%v", extDetail.Coworker.Summary.TrustStatus, err)
	}

	// 5. AutoTrust: true on Global coworker succeeds cleanly.
	resGlobal, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "global-auto",
		Name:        "Global Auto",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Global",
		AutoTrust:   true,
	})
	if err != nil || resGlobal.Coworker.Summary.TrustStatus != TrustStatusTrusted {
		t.Fatalf("global CreateCoworker(AutoTrust: true) failed: err=%v status=%q", err, resGlobal.Coworker.Summary.TrustStatus)
	}

	// 6. AI Draft targeting Project-Local scope registers scope AND remains strictly untrusted!
	draftProj := filepath.Join(allowedBase, "draft-repo")
	if err := os.MkdirAll(draftProj, 0o755); err != nil {
		t.Fatal(err)
	}
	rt.mu.Lock()
	rt.autoFinishDraft = true
	rt.draftOutputText = `{"id":"ai-local","name":"AI Local","title":"Specialist","runtime":{"cli":"codex"},"permissions":{"cli_permission":"default"},"soul_md":"# AI Local"}`
	rt.mu.Unlock()

	if _, err := mgr.StartAIDraftCoworker(protocol.AIDraftCoworkerRequest{
		Prompt:    "Create a project-local specialist",
		CLI:       "codex",
		ScopeRoot: draftProj,
	}); err != nil {
		t.Fatalf("StartAIDraftCoworker: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	var drafted *protocol.CoworkerSummary
	for time.Now().Before(deadline) {
		listed, lerr := mgr.ListCoworkers(ctx, protocol.ListCoworkersRequest{})
		if lerr == nil {
			for i := range listed.Coworkers {
				if listed.Coworkers[i].ID == "ai-local" {
					c := listed.Coworkers[i]
					drafted = &c
					break
				}
			}
		}
		if drafted != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if drafted == nil {
		t.Fatalf("AI-drafted project-local coworker was not auto-discovered via ListCoworkers({})")
	}
	if drafted.TrustStatus != TrustStatusUntrusted {
		t.Fatalf("AI-drafted project-local coworker MUST remain untrusted, got %q", drafted.TrustStatus)
	}
}

func TestMergeKnownScopeRootsAndBuildKnownScopesWithExplicit(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	outsideBase := t.TempDir()

	projKnown := filepath.Join(allowedBase, "known-proj")
	projExtra := filepath.Join(allowedBase, "extra-proj")
	regularFile := filepath.Join(allowedBase, "not-a-dir")
	missingDir := filepath.Join(allowedBase, "missing-dir")

	for _, d := range []string{projKnown, projExtra} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(regularFile, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr, _, _, _, _ := newScopedTestManager(t, []string{allowedBase}, func() []string {
		return []string{projKnown}
	})

	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "known-bot",
		ScopeRoot:   projKnown,
		Name:        "Known Bot",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# Known",
	}); err != nil {
		t.Fatalf("create known-bot: %v", err)
	}

	normKnown, err := NormalizeScopeRoot(projKnown, mgr.fsPolicy())
	if err != nil {
		t.Fatalf("NormalizeScopeRoot(projKnown): %v", err)
	}
	normExtra, err := NormalizeScopeRoot(projExtra, mgr.fsPolicy())
	if err != nil {
		t.Fatalf("NormalizeScopeRoot(projExtra): %v", err)
	}

	// mergeKnownScopeRoots must deduplicate known + extra, skip empty, outside-allowed,
	// internal, missing, and non-directory paths.
	merged := mgr.mergeKnownScopeRoots([]string{
		"",
		"   ",
		projKnown, // duplicate of auto-discovered root
		outsideBase,
		filepath.Join(mgr.globalDir, "coworkers", "_drafts"),
		regularFile,
		missingDir,
		projExtra,
		projExtra, // duplicate extra
	})
	if len(merged) != 2 || merged[0] != normKnown || merged[1] != normExtra {
		t.Fatalf("mergeKnownScopeRoots returned %v, want [%s %s]", merged, normKnown, normExtra)
	}

	// buildKnownScopesWithExplicit uses the supplied coworkers slice count for normExtra
	// without re-listing normExtra on disk (projExtra has 0 coworkers on disk, yet we pass 2).
	summaries := mgr.buildKnownScopesWithExplicit(normExtra, []protocol.CoworkerSummary{
		{ID: "global-1", ScopeRoot: ""},
		{ID: "extra-1", ScopeRoot: normExtra},
		{ID: "extra-2", ScopeRoot: normExtra},
	})
	if len(summaries) != 2 {
		t.Fatalf("expected 2 known scope summaries, got %+v", summaries)
	}
	// Sorted by coworker_count DESC: extra-proj (2) before known-proj (1).
	if summaries[0].ScopeRoot != normExtra || summaries[0].CoworkerCount != 2 {
		t.Fatalf("summaries[0] = %+v, want scope=%s count=2", summaries[0], normExtra)
	}
	if summaries[1].ScopeRoot != normKnown || summaries[1].CoworkerCount != 1 {
		t.Fatalf("summaries[1] = %+v, want scope=%s count=1", summaries[1], normKnown)
	}
}
