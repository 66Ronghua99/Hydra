package store

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	_ "modernc.org/sqlite"
)

// SessionState tracks per-session content, user, read cursors, and watch/pin/origin/rewind flags.
type SessionState struct {
	AgentType              string
	SessionID              string
	LastContentSeq         int64
	LastContentHash        string
	LastUserSeq            int64
	LastReadSeq            int64
	Watched                bool
	Pinned                 bool
	EverRemote             bool
	CreatedRemotely        bool
	LastOrigin             string // "local" | "remote"
	PermissionMode         string
	Model                  string
	Effort                 string
	AgentMode              string
	NativeTakeoverPaneID   string
	Hidden                 bool
	SupersededBy           string
	PendingRewindBeforeSeq int64
	PendingRewindPrompt    string
	HistoryPrefixJSON      string
	PendingContextSeed     bool
	SeededProjectPath      string
	SeededTitle            string
	CustomTitle            string
	DismissedErrorAt       int64
	ParserVersion          int
}

// SessionCheckpoint persists a local Shadow Git workspace tree snapshot tied to a session turn.
type SessionCheckpoint struct {
	ID          string
	AgentType   string
	SessionID   string
	UserMsgSeq  int64
	TurnID      string
	ProjectPath string
	TreeSHA     string
	Kind        string // "pre_turn" | "pre_restore"
	CreatedAt   int64
}

// HasUnread reports whether there is assistant content newer than the last read cursor.
func (st SessionState) HasUnread() bool {
	return st.LastContentSeq > st.LastReadSeq
}

type stateKey struct {
	agentType string
	sessionID string
}

// StateStore persists local session cursors and metadata in SQLite (~/.hydra/state.db)
// with an in-memory write-through cache for O(1) steady-state reads and zero-SQL no-op syncs.
type StateStore struct {
	db      *sql.DB
	writeMu sync.Mutex
	cacheMu sync.RWMutex
	cache   map[stateKey]SessionState
}

func isFileDBPath(dbPath string) bool {
	return dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:")
}

// Open opens or initializes the local state store at dbPath.
func Open(dbPath string) (*StateStore, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, fmt.Errorf("db path must not be empty")
	}

	created := false
	if isFileDBPath(dbPath) {
		if runtime.GOOS == "windows" {
			if err := fssec.ValidateWindowsPathSyntax(dbPath); err != nil {
				if relErr := fssec.ValidateWindowsRelPathSyntax(dbPath); relErr != nil {
					return nil, fmt.Errorf("unsafe state db path: %w", err)
				}
			}
		} else if err := fssec.ValidateHostPathSyntax(dbPath); err != nil {
			return nil, fmt.Errorf("unsafe state db path: %w", err)
		}
		if info, lerr := os.Lstat(dbPath); lerr == nil {
			if fssec.IsReparseOrSymlink(info) {
				return nil, fmt.Errorf("refusing to open symlink or reparse point state db %q", dbPath)
			}
			if !info.Mode().IsRegular() {
				return nil, fmt.Errorf("state db path %q is not a regular file", dbPath)
			}
		} else if !errors.Is(lerr, os.ErrNotExist) {
			return nil, fmt.Errorf("stat state db file: %w", lerr)
		}

		dir := filepath.Dir(dbPath)
		if dir != "" && dir != "." {
			if err := fssec.EnsurePrivateDir(dir); err != nil {
				return nil, fmt.Errorf("create state db directory: %w", err)
			}
		}
		f, err := os.OpenFile(dbPath, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			created = true
			if closeErr := f.Close(); closeErr != nil {
				_ = os.Remove(dbPath)
				return nil, fmt.Errorf("close new state db file: %w", closeErr)
			}
			if aclErr := fssec.RestrictFile(dbPath); aclErr != nil {
				_ = os.Remove(dbPath)
				return nil, fmt.Errorf("restrict new state db file: %w", aclErr)
			}
		} else if !errors.Is(err, os.ErrExist) {
			return nil, fmt.Errorf("create state db file: %w", err)
		} else {
			if aclErr := fssec.RestrictFile(dbPath); aclErr != nil {
				return nil, fmt.Errorf("restrict existing state db file: %w", aclErr)
			}
		}
		if err := restrictSQLiteSidecars(dbPath); err != nil {
			return nil, err
		}
	}

	cleanupOnErr := func() {
		if created {
			_ = os.Remove(dbPath)
			_ = os.Remove(dbPath + "-wal")
			_ = os.Remove(dbPath + "-shm")
		}
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		cleanupOnErr()
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	if _, err := db.Exec(`
		PRAGMA journal_mode=WAL;
		PRAGMA synchronous=NORMAL;
		PRAGMA busy_timeout=5000;
		PRAGMA cache_size=-16000;
		PRAGMA temp_store=MEMORY;
		PRAGMA journal_size_limit=33554432;
	`); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}

	const schema = `
CREATE TABLE IF NOT EXISTS session_state (
	agent_type TEXT NOT NULL,
	session_id TEXT NOT NULL,
	last_content_seq INTEGER NOT NULL DEFAULT 0,
	last_content_hash TEXT NOT NULL DEFAULT '',
	last_user_seq INTEGER NOT NULL DEFAULT 0,
	last_read_seq INTEGER NOT NULL DEFAULT 0,
	watched INTEGER NOT NULL DEFAULT 0,
	pinned INTEGER NOT NULL DEFAULT 0,
	ever_remote INTEGER NOT NULL DEFAULT 0,
	created_remotely INTEGER NOT NULL DEFAULT 0,
	last_origin TEXT NOT NULL DEFAULT 'local',
	managed_pane_id TEXT NOT NULL DEFAULT '',
	managed_pane_created_at INTEGER NOT NULL DEFAULT 0,
	managed_pane_last_active_at INTEGER NOT NULL DEFAULT 0,
	permission_mode TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL DEFAULT '',
	effort TEXT NOT NULL DEFAULT '',
	agent_mode TEXT NOT NULL DEFAULT '',
	native_takeover_pane_id TEXT NOT NULL DEFAULT '',
	hidden INTEGER NOT NULL DEFAULT 0,
	superseded_by TEXT NOT NULL DEFAULT '',
	pending_rewind_before_seq INTEGER NOT NULL DEFAULT 0,
	pending_rewind_prompt TEXT NOT NULL DEFAULT '',
	history_prefix_json TEXT NOT NULL DEFAULT '',
	pending_context_seed INTEGER NOT NULL DEFAULT 0,
	seeded_project_path TEXT NOT NULL DEFAULT '',
	seeded_title TEXT NOT NULL DEFAULT '',
	custom_title TEXT NOT NULL DEFAULT '',
	dismissed_error_at INTEGER NOT NULL DEFAULT 0,
	parser_version INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (agent_type, session_id)
);
CREATE TABLE IF NOT EXISTS session_checkpoints (
	id TEXT PRIMARY KEY,
	agent_type TEXT NOT NULL,
	session_id TEXT NOT NULL,
	user_msg_seq INTEGER NOT NULL DEFAULT 0,
	turn_id TEXT NOT NULL DEFAULT '',
	project_path TEXT NOT NULL,
	tree_sha TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'pre_turn',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_checkpoints_lookup
	ON session_checkpoints(agent_type, session_id, kind, user_msg_seq);
CREATE INDEX IF NOT EXISTS idx_session_checkpoints_created
	ON session_checkpoints(agent_type, session_id, kind, created_at DESC);`
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}
	if err := migrateSessionStateColumns(db); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}
	if _, err := db.Exec(`CREATE INDEX IF NOT EXISTS idx_session_state_seeded ON session_state(agent_type, session_id) WHERE hidden = 0 AND pending_context_seed = 1;`); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}
	initialCache, err := loadAllSessionStates(db)
	if err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}
	if dbPath != ":memory:" {
		if err := restrictSQLiteSidecars(dbPath); err != nil {
			_ = db.Close()
			cleanupOnErr()
			return nil, err
		}
	}
	return &StateStore{db: db, cache: initialCache}, nil
}

func restrictSQLiteSidecars(dbPath string) error {
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		sib := dbPath + suffix
		if info, lerr := os.Lstat(sib); lerr == nil {
			if fssec.IsReparseOrSymlink(info) {
				return fmt.Errorf("refusing to open symlink or reparse point state db sidecar %q", sib)
			}
			if !info.Mode().IsRegular() {
				return fmt.Errorf("state db sidecar %q is not a regular file", sib)
			}
			if aclErr := fssec.RestrictFile(sib); aclErr != nil {
				return fmt.Errorf("restrict state db sidecar %q: %w", sib, aclErr)
			}
		} else if !errors.Is(lerr, os.ErrNotExist) {
			return fmt.Errorf("stat state db sidecar %q: %w", sib, lerr)
		}
	}
	return nil
}

func migrateSessionStateColumns(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA table_info(session_state)`)
	if err != nil {
		return err
	}
	cols := make(map[string]bool)
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if scanErr := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); scanErr != nil {
			_ = rows.Close()
			return scanErr
		}
		cols[name] = true
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if !cols["pinned"] {
		if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	if !cols["ever_remote"] {
		if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN ever_remote INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
		if _, err := db.Exec(`UPDATE session_state SET ever_remote = 1 WHERE last_origin = 'remote'`); err != nil {
			return err
		}
	}
	if !cols["created_remotely"] {
		if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN created_remotely INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	if !cols["managed_pane_id"] {
		if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN managed_pane_id TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	if !cols["managed_pane_created_at"] {
		if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN managed_pane_created_at INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	if !cols["managed_pane_last_active_at"] {
		if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN managed_pane_last_active_at INTEGER NOT NULL DEFAULT 0`); err != nil {
			return err
		}
	}
	for _, col := range []string{
		"permission_mode", "model", "effort", "agent_mode", "native_takeover_pane_id",
		"superseded_by", "pending_rewind_prompt", "history_prefix_json", "seeded_project_path", "seeded_title", "custom_title",
	} {
		if !cols[col] {
			if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN ` + col + ` TEXT NOT NULL DEFAULT ''`); err != nil {
				return err
			}
		}
	}
	for _, col := range []string{"hidden", "pending_rewind_before_seq", "pending_context_seed", "dismissed_error_at", "parser_version"} {
		if !cols[col] {
			if _, err := db.Exec(`ALTER TABLE session_state ADD COLUMN ` + col + ` INTEGER NOT NULL DEFAULT 0`); err != nil {
				return err
			}
		}
	}
	return nil
}

// Close flushes SQLite planner stats / passive WAL checkpoint and closes the database.
func (s *StateStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	_, _ = s.db.Exec(`PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);`)
	return s.db.Close()
}

func loadAllSessionStates(db *sql.DB) (map[stateKey]SessionState, error) {
	rows, err := db.Query(
		`SELECT agent_type, session_id, last_content_seq, last_content_hash, last_user_seq, last_read_seq,
		        watched, pinned, ever_remote, created_remotely, last_origin,
		        permission_mode, model, effort, agent_mode, native_takeover_pane_id,
		        hidden, superseded_by, pending_rewind_before_seq, pending_rewind_prompt,
		        history_prefix_json, pending_context_seed, seeded_project_path, seeded_title, custom_title,
		        dismissed_error_at, parser_version
		 FROM session_state`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[stateKey]SessionState, 64)
	for rows.Next() {
		var st SessionState
		var watched, pinned, everRemote, createdRemotely, hidden, pendingContextSeed int
		if err := rows.Scan(
			&st.AgentType, &st.SessionID, &st.LastContentSeq, &st.LastContentHash, &st.LastUserSeq, &st.LastReadSeq,
			&watched, &pinned, &everRemote, &createdRemotely, &st.LastOrigin,
			&st.PermissionMode, &st.Model, &st.Effort, &st.AgentMode, &st.NativeTakeoverPaneID,
			&hidden, &st.SupersededBy, &st.PendingRewindBeforeSeq, &st.PendingRewindPrompt,
			&st.HistoryPrefixJSON, &pendingContextSeed, &st.SeededProjectPath, &st.SeededTitle, &st.CustomTitle,
			&st.DismissedErrorAt, &st.ParserVersion,
		); err != nil {
			return nil, err
		}
		st.Watched = watched != 0
		st.Pinned = pinned != 0
		st.EverRemote = everRemote != 0
		st.CreatedRemotely = createdRemotely != 0
		st.Hidden = hidden != 0
		st.PendingContextSeed = pendingContextSeed != 0
		out[stateKey{agentType: st.AgentType, sessionID: st.SessionID}] = st
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *StateStore) putCache(st SessionState) {
	k := stateKey{agentType: st.AgentType, sessionID: st.SessionID}
	s.cacheMu.Lock()
	if s.cache == nil {
		s.cache = make(map[stateKey]SessionState)
	}
	s.cache[k] = st
	s.cacheMu.Unlock()
}

func (s *StateStore) deleteCache(agentType, sessionID string) {
	k := stateKey{agentType: agentType, sessionID: sessionID}
	s.cacheMu.Lock()
	delete(s.cache, k)
	s.cacheMu.Unlock()
}

// reloadCacheKeyLocked refreshes the cached entry for (agentType, sessionID) from SQLite.
// Caller must hold s.writeMu.
func (s *StateStore) reloadCacheKeyLocked(agentType, sessionID string) {
	st, err := getSessionState(s.db, agentType, sessionID)
	if err != nil {
		return
	}
	if st == nil {
		s.deleteCache(agentType, sessionID)
		return
	}
	s.putCache(*st)
}

type rowScanner interface {
	QueryRow(query string, args ...any) *sql.Row
}

func getSessionState(q rowScanner, agentType, sessionID string) (*SessionState, error) {
	var st SessionState
	var watched, pinned, everRemote, createdRemotely, hidden, pendingContextSeed int
	err := q.QueryRow(
		`SELECT agent_type, session_id, last_content_seq, last_content_hash, last_user_seq, last_read_seq,
		        watched, pinned, ever_remote, created_remotely, last_origin,
		        permission_mode, model, effort, agent_mode, native_takeover_pane_id,
		        hidden, superseded_by, pending_rewind_before_seq, pending_rewind_prompt,
		        history_prefix_json, pending_context_seed, seeded_project_path, seeded_title, custom_title,
		        dismissed_error_at, parser_version
		 FROM session_state WHERE agent_type = ? AND session_id = ?`,
		agentType, sessionID,
	).Scan(
		&st.AgentType, &st.SessionID, &st.LastContentSeq, &st.LastContentHash, &st.LastUserSeq, &st.LastReadSeq,
		&watched, &pinned, &everRemote, &createdRemotely, &st.LastOrigin,
		&st.PermissionMode, &st.Model, &st.Effort, &st.AgentMode, &st.NativeTakeoverPaneID,
		&hidden, &st.SupersededBy, &st.PendingRewindBeforeSeq, &st.PendingRewindPrompt,
		&st.HistoryPrefixJSON, &pendingContextSeed, &st.SeededProjectPath, &st.SeededTitle, &st.CustomTitle,
		&st.DismissedErrorAt, &st.ParserVersion,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	st.Watched = watched != 0
	st.Pinned = pinned != 0
	st.EverRemote = everRemote != 0
	st.CreatedRemotely = createdRemotely != 0
	st.Hidden = hidden != 0
	st.PendingContextSeed = pendingContextSeed != 0
	return &st, nil
}

// Get returns the persisted SessionState for (agentType, sessionID), or nil if absent.
// Served in O(1) from the write-through in-memory cache with zero SQLite queries.
func (s *StateStore) Get(agentType, sessionID string) (*SessionState, error) {
	k := stateKey{agentType: agentType, sessionID: sessionID}
	s.cacheMu.RLock()
	st, ok := s.cache[k]
	s.cacheMu.RUnlock()
	if !ok {
		return nil, nil
	}
	cp := st
	return &cp, nil
}
