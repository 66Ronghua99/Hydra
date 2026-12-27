package opencode

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	_ "modernc.org/sqlite"
)

func createTestOpenCodeDB(t *testing.T, dbPath string, walMode bool) *sql.DB {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if walMode {
		if _, err := db.Exec(`PRAGMA journal_mode=WAL;`); err != nil {
			_ = db.Close()
			t.Fatalf("enable WAL: %v", err)
		}
	}
	schema := `
	CREATE TABLE session (
		id TEXT PRIMARY KEY,
		title TEXT,
		directory TEXT NOT NULL,
		parent_id TEXT,
		time_created INTEGER,
		time_updated INTEGER
	);
	CREATE TABLE message (
		id TEXT PRIMARY KEY,
		session_id TEXT NOT NULL,
		time_created INTEGER,
		data TEXT NOT NULL
	);
	CREATE TABLE part (
		id TEXT PRIMARY KEY,
		message_id TEXT NOT NULL,
		session_id TEXT,
		time_created INTEGER,
		data TEXT NOT NULL
	);`
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		t.Fatalf("create schema: %v", err)
	}
	return db
}

func TestOpenCodeAdapterGoldenContentOnlyWALAndReadOnlyMtime(t *testing.T) {
	tmp := t.TempDir()
	allowedRoot := filepath.Join(tmp, "workspaces")
	projAllowed := filepath.Join(allowedRoot, "repo-a")
	projForbidden := filepath.Join(tmp, "outside-repo")
	if err := os.MkdirAll(projAllowed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(projForbidden, 0o755); err != nil {
		t.Fatal(err)
	}

	dbPath := filepath.Join(tmp, "opencode-data", "opencode.db")
	db := createTestOpenCodeDB(t, dbPath, true)

	// Session 1: allowed root, mixed visible text + reasoning/tool/step/patch/synthetic/ignored/corrupt JSON + system message.
	_, err := db.Exec(`INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)`,
		"ses_main", "Refactor Auth", projAllowed, "", 1796220000000, 1796220050000)
	if err != nil {
		t.Fatal(err)
	}
	// Session 2: child subagent session (parent_id != "") -> IsAutomated=true.
	_, err = db.Exec(`INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)`,
		"ses_child", "Subagent Explore", projAllowed, "ses_main", 1796220010000, 1796220020000)
	if err != nil {
		t.Fatal(err)
	}
	// Session 3: outside allowedRoots -> must be filtered out.
	_, err = db.Exec(`INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)`,
		"ses_outside", "Secret Project", projForbidden, "", 1796220010000, 1796220060000)
	if err != nil {
		t.Fatal(err)
	}

	// Messages for ses_main:
	// m1: system (must be skipped)
	// m2: user text
	// m3: assistant ONLY reasoning + tool + step-start + patch + synthetic + ignored + corrupt JSON (must NOT advance seq!)
	// m4: assistant real visible text + reasoning stripped
	// m5: corrupt message JSON (must be skipped gracefully)
	msgs := [][4]any{
		{"m1", "ses_main", 1796220001000, `{"role":"system"}`},
		{"m2", "ses_main", 1796220002000, `{"role":"user"}`},
		{"m3", "ses_main", 1796220003000, `{"role":"assistant"}`},
		{"m4", "ses_main", 1796220004000, `{"role":"assistant"}`},
		{"m5", "ses_main", 1796220005000, `{corrupt-json`},
		{"mc1", "ses_child", 1796220011000, `{"role":"user"}`},
		{"mc2", "ses_child", 1796220012000, `{"role":"assistant"}`},
		{"mo1", "ses_outside", 1796220011000, `{"role":"user"}`},
	}
	for _, m := range msgs {
		if _, err := db.Exec(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`, m[0], m[1], m[2], m[3]); err != nil {
			t.Fatal(err)
		}
	}

	parts := [][5]any{
		{"p1", "m1", "ses_main", 1796220001001, `{"type":"text","text":"system prompt"}`},
		{"p2", "m2", "ses_main", 1796220002001, `{"type":"text","text":"Fix login handler"}`},
		{"p3a", "m3", "ses_main", 1796220003001, `{"type":"reasoning","text":"deep secret thought"}`},
		{"p3b", "m3", "ses_main", 1796220003002, `{"type":"tool","tool":"bash","state":"completed"}`},
		{"p3c", "m3", "ses_main", 1796220003003, `{"type":"step-start"}`},
		{"p3d", "m3", "ses_main", 1796220003004, `{"type":"patch","hash":"abc"}`},
		{"p3e", "m3", "ses_main", 1796220003005, `{"type":"text","text":"synthetic hidden","synthetic":true}`},
		{"p3f", "m3", "ses_main", 1796220003006, `{"type":"text","text":"ignored hidden","ignored":true}`},
		{"p3g", "m3", "ses_main", 1796220003007, `{"type":"text","text":"   "}`},
		{"p3h", "m3", "ses_main", 1796220003008, `{broken part json`},
		{"p4a", "m4", "ses_main", 1796220004001, `{"type":"thinking","text":"should be stripped"}`},
		{"p4b", "m4", "ses_main", 1796220004002, `{"type":"text","text":"Updated auth.go cleanly."}`},
		{"p4c", "m4", "ses_main", 1796220004003, `{"type":"tool-invocation","name":"read"}`},
		{"pc1", "mc1", "ses_child", 1796220011001, `{"type":"text","text":"Explore repo"}`},
		{"pc2", "mc2", "ses_child", 1796220012001, `{"type":"text","text":"Done exploring."}`},
		{"po1", "mo1", "ses_outside", 1796220011001, `{"type":"text","text":"Forbidden"}`},
	}
	for _, p := range parts {
		if _, err := db.Exec(`INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)`, p[0], p[1], p[2], p[3], p[4]); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	// Pin known mtime to verify strictly read-only open never touches DB mtime.
	fixedMtime := time.Unix(1796220100, 0)
	if err := os.Chtimes(dbPath, fixedMtime, fixedMtime); err != nil {
		t.Fatal(err)
	}
	beforeInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	adp := New(dbPath, "")
	if adp.Name() != "opencode" || adp.BinaryName() != "opencode" {
		t.Fatalf("unexpected adapter name/binary: %s / %s", adp.Name(), adp.BinaryName())
	}
	if ef := adp.ExtraWatchFiles(); len(ef) != 2 {
		t.Fatalf("expected 2 ExtraWatchFiles, got %v", ef)
	}

	recs, err := adp.Discover(context.Background(), []string{allowedRoot})
	if err != nil {
		t.Fatalf("Discover error: %v", err)
	}
	if len(recs) != 2 {
		t.Fatalf("expected 2 allowed sessions (excluding outside), got %d: %+v", len(recs), recs)
	}

	byID := make(map[string]int)
	for i, r := range recs {
		byID[r.SessionID] = i
	}
	mainMeta := recs[byID["ses_main"]]
	childMeta := recs[byID["ses_child"]]

	if mainMeta.IsAutomated {
		t.Fatalf("main session should not be automated")
	}
	if !childMeta.IsAutomated {
		t.Fatalf("child session with parent_id must be marked IsAutomated=true")
	}
	if mainMeta.LatestAssistantSeq != 2 || mainMeta.LatestAssistantMarkdown != "Updated auth.go cleanly." {
		t.Fatalf("unexpected main session assistant seq/markdown: seq=%d md=%q", mainMeta.LatestAssistantSeq, mainMeta.LatestAssistantMarkdown)
	}

	// ParseSessionFile returns full content-only messages.
	fullRec, err := adp.ParseSessionFile(mainMeta.FilePath)
	if err != nil {
		t.Fatalf("ParseSessionFile error: %v", err)
	}
	if len(fullRec.Messages) != 2 {
		t.Fatalf("expected exactly 2 visible messages (user + assistant), got %d: %+v", len(fullRec.Messages), fullRec.Messages)
	}
	if fullRec.Messages[0].Role != "user" || fullRec.Messages[0].Markdown != "Fix login handler" || fullRec.Messages[0].Seq != 1 {
		t.Fatalf("unexpected message[0]: %+v", fullRec.Messages[0])
	}
	if fullRec.Messages[1].Role != "assistant" || fullRec.Messages[1].Markdown != "Updated auth.go cleanly." || fullRec.Messages[1].Seq != 2 {
		t.Fatalf("unexpected message[1]: %+v", fullRec.Messages[1])
	}

	// Verify DB mtime did NOT change, no stray sidecar files were created, and second Discover hits cache without re-querying.
	afterInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		t.Fatalf("opencode.db mtime changed! before=%v after=%v", beforeInfo.ModTime(), afterInfo.ModTime())
	}
	if _, err := os.Stat(dbPath + "-shm"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read-only Discover must not create stray opencode.db-shm, err=%v", err)
	}
	if adp.queryCount.Load() != 1 {
		t.Fatalf("expected 1 SQLite query before cache hit, got %d", adp.queryCount.Load())
	}
	if _, err := adp.Discover(context.Background(), []string{allowedRoot}); err != nil {
		t.Fatalf("second Discover error: %v", err)
	}
	if adp.queryCount.Load() != 1 {
		t.Fatalf("expected second Discover to hit cache, got queryCount=%d", adp.queryCount.Load())
	}

	// Verify live uncheckpointed WAL writes are read cleanly while another writer holds the DB open.
	liveWriter, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer liveWriter.Close()
	if _, err := liveWriter.Exec(`PRAGMA wal_autocheckpoint=0;`); err != nil {
		t.Fatal(err)
	}
	if _, err := liveWriter.Exec(`INSERT INTO message (id, session_id, time_created, data) VALUES ('m_wal', 'ses_main', 1796220005500, '{"role":"assistant"}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := liveWriter.Exec(`INSERT INTO part (id, message_id, session_id, time_created, data) VALUES ('p_wal', 'm_wal', 'ses_main', 1796220005501, '{"type":"text","text":"Live WAL reply"}')`); err != nil {
		t.Fatal(err)
	}
	walRec, err := adp.ParseSessionFile(mainMeta.FilePath)
	if err != nil {
		t.Fatalf("ParseSessionFile during live WAL: %v", err)
	}
	if walRec.LatestAssistantSeq != 3 || walRec.LatestAssistantMarkdown != "Live WAL reply" {
		t.Fatalf("expected live WAL message seq=3, got seq=%d md=%q", walRec.LatestAssistantSeq, walRec.LatestAssistantMarkdown)
	}

	// Appending ONLY a reasoning/tool assistant message must NOT advance LatestAssistantSeq.
	if _, err := liveWriter.Exec(`INSERT INTO message (id, session_id, time_created, data) VALUES ('m6', 'ses_main', 1796220006000, '{"role":"assistant"}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := liveWriter.Exec(`INSERT INTO part (id, message_id, session_id, time_created, data) VALUES ('p6', 'm6', 'ses_main', 1796220006001, '{"type":"reasoning","text":"silent thinking"}')`); err != nil {
		t.Fatal(err)
	}
	adp.InvalidateCaches()
	updatedRec, err := adp.ParseSessionFile(mainMeta.FilePath)
	if err != nil {
		t.Fatalf("ParseSessionFile after reasoning-only turn: %v", err)
	}
	if updatedRec.LatestAssistantSeq != 3 {
		t.Fatalf("LatestAssistantSeq must not advance on reasoning-only turn, got %d", updatedRec.LatestAssistantSeq)
	}
}

func TestOpenCodeAdapterMissingDBMissingTablesAndSymlinkRejection(t *testing.T) {
	tmp := t.TempDir()

	// 1. Missing DB must return (nil, nil) and NEVER create opencode.db.
	missingDB := filepath.Join(tmp, "does-not-exist", "opencode.db")
	adpMissing := New(missingDB, "")
	if ef := adpMissing.ExtraWatchFiles(); len(ef) != 0 {
		t.Fatalf("ExtraWatchFiles should be empty when parent dir missing, got %v", ef)
	}
	recs, err := adpMissing.Discover(context.Background(), []string{tmp})
	if err != nil || len(recs) != 0 {
		t.Fatalf("Discover on missing DB = (%v, %v), want (nil, nil)", recs, err)
	}
	if _, statErr := os.Stat(missingDB); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("Discover must never create missing opencode.db, statErr=%v", statErr)
	}

	// 2. DB missing required tables degrades gracefully to empty list without error.
	emptyDBPath := filepath.Join(tmp, "empty-schema", "opencode.db")
	if err := os.MkdirAll(filepath.Dir(emptyDBPath), 0o755); err != nil {
		t.Fatal(err)
	}
	edb, err := sql.Open("sqlite", emptyDBPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := edb.Exec(`CREATE TABLE other_table (id TEXT PRIMARY KEY);`); err != nil {
		t.Fatal(err)
	}
	_ = edb.Close()
	adpEmpty := New(emptyDBPath, "")
	recsEmpty, err := adpEmpty.Discover(context.Background(), []string{tmp})
	if err != nil || len(recsEmpty) != 0 {
		t.Fatalf("Discover on DB missing tables = (%v, %v), want empty/nil", recsEmpty, err)
	}

	// 3. Symlink opencode.db is rejected fail-closed.
	if runtime.GOOS != "windows" {
		realDB := filepath.Join(tmp, "real", "opencode.db")
		db := createTestOpenCodeDB(t, realDB, false)
		_ = db.Close()
		symDir := filepath.Join(tmp, "symdir")
		if err := os.MkdirAll(symDir, 0o755); err != nil {
			t.Fatal(err)
		}
		symDB := filepath.Join(symDir, "opencode.db")
		if err := os.Symlink(realDB, symDB); err != nil {
			t.Fatal(err)
		}
		adpSym := New(symDB, "")
		recsSym, err := adpSym.Discover(context.Background(), []string{tmp})
		if err != nil || len(recsSym) != 0 {
			t.Fatalf("Discover on symlink DB must return empty, got (%v, %v)", recsSym, err)
		}
	}
}

func TestOpenCodeAdapterReadOnlyDirImmutableFallback(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("read-only dir chmod test requires non-root unix")
	}
	tmp := t.TempDir()
	proj := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	roDir := filepath.Join(tmp, "ro-opencode")
	dbPath := filepath.Join(roDir, "opencode.db")
	db := createTestOpenCodeDB(t, dbPath, true)
	_, err := db.Exec(`INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) VALUES ('s1', 'RO Test', ?, '', 1796220000000, 1796220001000)`, proj)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO message (id, session_id, time_created, data) VALUES ('m1', 's1', 1796220000100, '{"role":"assistant"}')`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO part (id, message_id, session_id, time_created, data) VALUES ('p1', 'm1', 's1', 1796220000200, '{"type":"text","text":"Hello from read-only dir"}')`)
	if err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	// Remove -shm/-wal if leftover and lock directory 0555 so SQLite cannot create -shm.
	_ = os.Remove(dbPath + "-shm")
	if err := os.Chmod(roDir, 0o555); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(roDir, 0o755) }()

	adp := New(dbPath, "")
	recs, err := adp.Discover(context.Background(), []string{tmp})
	if err != nil {
		t.Fatalf("Discover in read-only dir error: %v", err)
	}
	if len(recs) != 1 || recs[0].LatestAssistantMarkdown != "Hello from read-only dir" {
		t.Fatalf("unexpected records in read-only dir: %+v", recs)
	}
}

func TestOpenCodeRunCommandOptionInjectionAndRelativeDirRejection(t *testing.T) {
	tmp := t.TempDir()
	proj := filepath.Join(tmp, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(tmp, "opencode.db")
	db := createTestOpenCodeDB(t, dbPath, false)
	// Insert rows with empty and relative directory values; buildSessionRecord must never turn them into ".".
	if _, err := db.Exec(`INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) VALUES ('s_empty', 'Empty Dir', '', '', 1796220000000, 1796220001000)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO session (id, title, directory, parent_id, time_created, time_updated) VALUES ('s_rel', 'Rel Dir', 'relative/sub', '', 1796220000000, 1796220001000)`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	fakeBin := filepath.Join(tmp, "opencode")
	if runtime.GOOS == "windows" {
		fakeBin += ".exe"
	}
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	adp := New(dbPath, fakeBin)

	// Empty and relative DB directory must parse as empty ProjectPath (never ".").
	for _, id := range []string{"s_empty", "s_rel"} {
		rec, err := adp.ParseSessionFile(sessionFilePath(dbPath, id))
		if err != nil {
			t.Fatalf("ParseSessionFile(%s): %v", id, err)
		}
		if rec.ProjectPath != "" {
			t.Fatalf("session %s expected empty ProjectPath for invalid/relative dir, got %q", id, rec.ProjectPath)
		}
	}

	// Dash-prefixed prompts are strictly terminated after "--" to prevent option injection.
	for _, prompt := range []string{"--yolo", "--attach=http://evil", "-"} {
		cmdNew, err := adp.RunNewSession(context.Background(), proj, prompt, adapters.PromptOptions{})
		if err != nil {
			t.Fatalf("RunNewSession(%q) error: %v", prompt, err)
		}
		wantNew := []string{fakeBin, "run", "--", prompt}
		if !reflect.DeepEqual(cmdNew.Args, wantNew) {
			t.Fatalf("RunNewSession(%q).Args = %v, want %v", prompt, cmdNew.Args, wantNew)
		}
		if cmdNew.Dir != proj {
			t.Fatalf("RunNewSession Dir = %q, want %q", cmdNew.Dir, proj)
		}

		cmdFollow, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   "ses_123",
			ProjectPath: proj,
		}, prompt, adapters.PromptOptions{})
		if err != nil {
			t.Fatalf("RunFollowUp(%q) error: %v", prompt, err)
		}
		wantFollow := []string{fakeBin, "run", "--session=ses_123", "--", prompt}
		if !reflect.DeepEqual(cmdFollow.Args, wantFollow) {
			t.Fatalf("RunFollowUp(%q).Args = %v, want %v", prompt, cmdFollow.Args, wantFollow)
		}
	}

	// Empty, ".", and relative project paths are rejected.
	for _, badPath := range []string{"", "   ", ".", "..", "relative/path"} {
		if _, err := adp.RunNewSession(context.Background(), badPath, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("RunNewSession(%q) expected error, got nil", badPath)
		}
		if _, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   "ses_123",
			ProjectPath: badPath,
		}, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("RunFollowUp(path=%q) expected error, got nil", badPath)
		}
	}

	// Invalid session IDs (dash prefix, whitespace, control chars, traversal) are rejected.
	for _, badID := range []string{"", "--attach=http://evil", "-s", "ses 123", "ses\t123", "ses\n123", "../etc", "."} {
		if _, err := adp.RunFollowUp(context.Background(), adapters.SessionRecord{
			SessionID:   badID,
			ProjectPath: proj,
		}, "hi", adapters.PromptOptions{}); err == nil {
			t.Fatalf("RunFollowUp(sessionID=%q) expected error, got nil", badID)
		}
	}
}
