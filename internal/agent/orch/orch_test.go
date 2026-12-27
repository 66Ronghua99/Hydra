package orch

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestOpenSQLiteDBAndEnsureColumn(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "sub", "test.db")
	db, cleanup, err := OpenSQLiteDB(dbPath, OpenSQLiteOpts{CreateExclusive0600: true})
	if err != nil {
		t.Fatalf("OpenSQLiteDB: %v", err)
	}
	defer func() {
		if err := CloseSQLiteDB(db); err != nil {
			t.Fatalf("CloseSQLiteDB: %v", err)
		}
	}()
	_ = cleanup

	info, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("stat db: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 db perm, got %o", perm)
	}

	if _, err := db.Exec(`CREATE TABLE items (id TEXT PRIMARY KEY);`); err != nil {
		t.Fatalf("create table: %v", err)
	}
	added, err := EnsureColumnExistsReport(db, "items", "meta", "TEXT NOT NULL DEFAULT ''")
	if err != nil || !added {
		t.Fatalf("expected added=true, got (%v, %v)", added, err)
	}
	added2, err := EnsureColumnExistsReport(db, "items", "meta", "TEXT NOT NULL DEFAULT ''")
	if err != nil || added2 {
		t.Fatalf("expected second EnsureColumnExistsReport added=false, got (%v, %v)", added2, err)
	}
	if got := MarshalJSONString(map[string]int{"a": 1}, "{}"); got != `{"a":1}` {
		t.Fatalf("unexpected MarshalJSONString: %q", got)
	}
}

func TestUDSServerAndTokenFileLifecycle(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "ho-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmp) })
	sockPath := filepath.Join(tmp, "t.sock")

	mux := http.NewServeMux()
	mux.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Msg string `json:"msg"`
		}
		if err := DecodeJSONBody(r, &body, DefaultMaxUDSBodyBytes); err != nil {
			WriteJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		WriteJSON(w, http.StatusOK, map[string]string{"echo": body.Msg})
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv := NewUDSServer(sockPath, mux, nil)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("UDSServer.Start: %v", err)
	}
	defer srv.Close()

	client := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sockPath)
			},
		},
	}
	resp, err := client.Post("http://unix/ping", "application/json", strings.NewReader(`{"msg":"hello"}`))
	if err != nil {
		t.Fatalf("POST /ping: %v", err)
	}
	defer resp.Body.Close()
	var out map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out["echo"] != "hello" {
		t.Fatalf("unexpected echo response: %+v err=%v", out, err)
	}

	tokDir := filepath.Join(tmp, "tokens")
	tokPath, err := WriteTokenFile(tokDir, "r1.tok", []byte("secret\n"))
	if err != nil {
		t.Fatalf("WriteTokenFile: %v", err)
	}
	raw, err := ReadVerifiedTokenFile(tokDir, "r1.tok", 1024)
	if err != nil || string(raw) != "secret\n" {
		t.Fatalf("ReadVerifiedTokenFile: raw=%q err=%v", string(raw), err)
	}
	if _, err := WriteTokenFile(tokDir, "r2.tok", []byte("old\n")); err != nil {
		t.Fatalf("WriteTokenFile r2: %v", err)
	}
	CleanupStaleTokenFiles(tokDir, func(name string) bool { return name == "r1.tok" })
	if _, err := os.Stat(tokPath); err != nil {
		t.Fatalf("expected kept r1.tok to remain: %v", err)
	}
	if _, err := os.Stat(filepath.Join(tokDir, "r2.tok")); !os.IsNotExist(err) {
		t.Fatalf("expected stale r2.tok removed, got err=%v", err)
	}
}

func TestPathSecContainmentAndNoSymlink(t *testing.T) {
	base := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("nope"), 0o600); err != nil {
		t.Fatalf("write outside: %v", err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(base, "escape.txt")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	if err := EnsureContainedPath(base, filepath.Join(base, "..", "etc")); err == nil {
		t.Fatalf("expected traversal rejected")
	}
	if _, err := ReadFileNoSymlink(base, filepath.Join(base, "escape.txt"), 1024); err == nil {
		t.Fatalf("expected escaping symlink rejected")
	}
	okFile := filepath.Join(base, "safe.txt")
	if err := WriteFileNoSymlink(base, okFile, []byte("ok"), 0o600); err != nil {
		t.Fatalf("WriteFileNoSymlink: %v", err)
	}
	got, err := ReadFileNoSymlink(base, okFile, 1024)
	if err != nil || string(got) != "ok" {
		t.Fatalf("ReadFileNoSymlink: got=%q err=%v", string(got), err)
	}
	sub, err := EnsureSubdirNoSymlink(base, "taskhub", "_drafts")
	resolvedBase, _ := filepath.EvalSymlinks(base)
	if err != nil || !IsPathWithin(resolvedBase, sub) {
		t.Fatalf("EnsureSubdirNoSymlink: sub=%q err=%v", sub, err)
	}
	for _, bad := range []string{"", ".", "..", "a/b", "a/../b", `a\b`, "bad\x00name"} {
		if _, err := EnsureSubdirNoSymlink(base, bad); err == nil {
			t.Fatalf("expected EnsureSubdirNoSymlink to reject segment %q", bad)
		}
	}
}

type fakePatchPolicy struct {
	allowFull bool
}

func (f fakePatchPolicy) AllowFullAccess(string) bool                  { return f.allowFull }
func (f fakePatchPolicy) ValidateModel(string, string) *protocol.RPCError     { return nil }
func (f fakePatchPolicy) ValidateAgentMode(string, string) *protocol.RPCError { return nil }

func TestBuildRuntimeConfigPatchStripsPrivilegedModeOnReadOnlyOrDowngrade(t *testing.T) {
	p1 := BuildRuntimeConfigPatch(RuntimePatchInput{
		CLI:           "codex",
		CLIPermission: protocol.PermissionModeFullAccess,
		AgentMode:     "auto",
		ForceReadOnly: true,
		Policy:        fakePatchPolicy{allowFull: true},
	})
	if !p1.UseBotBroker || p1.PermissionMode == nil || *p1.PermissionMode != protocol.PermissionModeReadOnly || p1.AgentMode != nil || p1.AutoApproveTools {
		t.Fatalf("unexpected forced read-only patch: %+v", p1)
	}

	p2 := BuildRuntimeConfigPatch(RuntimePatchInput{
		CLI:           "codex",
		CLIPermission: protocol.PermissionModeFullAccess,
		AgentMode:     "yolo",
		Policy:        fakePatchPolicy{allowFull: false},
	})
	if p2.PermissionMode == nil || *p2.PermissionMode != protocol.PermissionModeDefault || p2.AgentMode != nil || p2.AutoApproveTools {
		t.Fatalf("unexpected downgraded patch: %+v", p2)
	}
}

type fakeDraftRT struct {
	mu          sync.Mutex
	onCreate    func(key runtime.SessionKey)
	cancelCalls int
	closeCalls  int
	busy        bool
	output      string
}

func (f *fakeDraftRT) CreateSession(_ context.Context, cli, _ string, _ runtime.PromptInput, _ runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError) {
	sid := "s-draft-1"
	if f.onCreate != nil {
		f.onCreate(runtime.SessionKey{AgentType: cli, SessionID: sid})
	}
	return sid, &protocol.SessionConfigState{}, nil
}

func (f *fakeDraftRT) CancelTurn(_ context.Context, _, _ string) *protocol.RPCError {
	f.mu.Lock()
	f.cancelCalls++
	f.busy = false
	f.mu.Unlock()
	return nil
}

func (f *fakeDraftRT) CloseSession(_ context.Context, _, _ string) {
	f.mu.Lock()
	f.closeCalls++
	f.mu.Unlock()
}

func (f *fakeDraftRT) RespondInteraction(_ context.Context, _, _ string, _ runtime.InteractionResponse) *protocol.RPCError {
	return nil
}

func (f *fakeDraftRT) IsSessionBusy(_, _ string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.busy
}

func (f *fakeDraftRT) LastCompletedMarkdown(_, _ string) string {
	return f.output
}

func (f *fakeDraftRT) GetSessionLiveState(_ context.Context, _, _, _ string, _ bool) (*protocol.SessionLiveState, *protocol.RPCError) {
	return &protocol.SessionLiveState{StreamingMarkdown: f.output}, nil
}

func TestHeadlessDraftRunnerCircuitBreakerAndAbort(t *testing.T) {
	rt := &fakeDraftRT{output: `{"ok":true}`, busy: true}
	var auditMu sync.Mutex
	var audits []string
	runner := NewHeadlessDraftRunner(HeadlessDraftOptions{
		Runtime:     rt,
		AuditAction: "test_draft",
		AuditFn: func(action, status, detail string) {
			auditMu.Lock()
			audits = append(audits, action+":"+status)
			auditMu.Unlock()
		},
		MaxDenies: 2,
	})
	defer runner.Shutdown()

	rt.onCreate = func(key runtime.SessionKey) {
		// Fire 3 early auto-deny decisions -> triggers circuit breaker (>2).
		for i := 0; i < 3; i++ {
			runner.OnPermissionDecision(key, runtime.PermissionDecision{
				ToolTitle: "Bash",
				Verdict:   "auto_denied",
				Reason:    "headless_non_interactive",
			})
		}
	}

	_, err := runner.Run(context.Background(), RunDraftInput{
		CLI:        "codex",
		WorkDir:    t.TempDir(),
		PromptText: "draft something",
	})
	if err == nil || !strings.Contains(err.Error(), "repeatedly attempted restricted tool calls") {
		t.Fatalf("expected circuit breaker abort error, got %v", err)
	}

	auditMu.Lock()
	gotAudits := append([]string(nil), audits...)
	auditMu.Unlock()
	sawAutoDenied, sawAborted := false, false
	for _, a := range gotAudits {
		if a == "test_draft:auto_denied" {
			sawAutoDenied = true
		}
		if a == "test_draft:aborted" {
			sawAborted = true
		}
	}
	if !sawAutoDenied || !sawAborted {
		t.Fatalf("expected both auto_denied and aborted audit entries, got %v", gotAudits)
	}
	rt.mu.Lock()
	gotCancel := rt.cancelCalls
	gotClose := rt.closeCalls
	rt.mu.Unlock()
	if gotCancel < 1 || gotClose < 1 {
		t.Fatalf("expected CancelTurn and CloseSession invoked, got cancel=%d close=%d", gotCancel, gotClose)
	}

	res := AbortSessionTurn(context.Background(), rt, runtime.SessionKey{AgentType: "codex", SessionID: "s1"}, 100*time.Millisecond, true)
	if !res.Settled {
		t.Fatalf("expected AbortSessionTurn settled, got %+v", res)
	}
}

func TestTurnFenceStateMachine(t *testing.T) {
	var f TurnFence
	if f.DeferIfDelivering(nil) {
		t.Fatalf("expected DeferIfDelivering=false when idle")
	}
	g1 := f.BeginDelivery()
	if g1 != 1 || !f.Delivering {
		t.Fatalf("unexpected BeginDelivery state: gen=%d delivering=%v", g1, f.Delivering)
	}
	if !f.DeferIfDelivering(context.DeadlineExceeded) {
		t.Fatalf("expected DeferIfDelivering=true while delivering")
	}
	deferred, err := f.EndDelivery()
	if !deferred || err != context.DeadlineExceeded || f.Delivering {
		t.Fatalf("unexpected EndDelivery result: deferred=%v err=%v delivering=%v", deferred, err, f.Delivering)
	}
	g2 := f.BeginAbort()
	if g2 != 2 || !f.Aborting {
		t.Fatalf("unexpected BeginAbort state: gen=%d aborting=%v", g2, f.Aborting)
	}
	f.EndAbort()
	if f.Aborting {
		t.Fatalf("expected Aborting=false after EndAbort")
	}
}

func TestSessionRegistryResolutionAndProtection(t *testing.T) {
	reg := NewSessionRegistry()
	reg.Register(SessionTag{
		Key:         runtime.SessionKey{AgentType: "codex", SessionID: "s-lead"},
		Kind:        SessionOwnerCoworkerMember,
		OwnerID:     "rm-1:lead",
		WorkDir:     "/wt/rm-1",
		ProjectRoot: "/proj/app",
		Protected:   true,
	})
	reg.AddFallbackLookup(func(agentType, sessionID string) bool {
		return agentType == "agy" && sessionID == "s-hist"
	})
	reg.AddFallbackResolver(func(agentType, sessionID string) (string, string, bool) {
		if agentType == "agy" && sessionID == "s-hist" {
			return "/wt/hist", "/proj/hist", true
		}
		return "", "", false
	})
	reg.AddInternalPathMatcher(func(p string) bool {
		return strings.Contains(p, "_drafts")
	})

	if !reg.IsOwnedSession("codex", "s-lead") || !reg.IsProtected("codex", "s-lead") {
		t.Fatalf("expected registered lead session owned and protected")
	}
	if !reg.IsOwnedSession("agy", "s-hist") {
		t.Fatalf("expected fallback historical session owned")
	}
	wd, pr, ok := reg.ResolveSession("agy", "s-hist")
	if !ok || wd != "/wt/hist" || pr != "/proj/hist" {
		t.Fatalf("unexpected resolved fallback session: %q %q %v", wd, pr, ok)
	}
	if !reg.IsInternalPath("/tmp/taskhub/_drafts") || reg.IsInternalPath("/proj/app") {
		t.Fatalf("unexpected IsInternalPath behavior")
	}
}
