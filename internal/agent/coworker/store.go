package coworker

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CoworkerTrustRecord persists Owner trust approval for a repo-local Coworker blueprint.
type CoworkerTrustRecord struct {
	ScopeRoot  string
	CoworkerID string
	ConfigHash string
	Trusted    bool
	UpdatedAt  int64
}

// CreateWorkroomInput specifies initial fields when creating a Workroom in SQLite.
type CreateWorkroomInput struct {
	ID                 string
	Title              string
	Goal               string
	Charter            string
	LeadCoworkerID     string
	Workspaces         []protocol.WorkroomWorkspaceMount
	Members            []protocol.WorkroomMember
	MaxAutonomousTurns int
	SoftEscalateTurns  int
	TurnStallWarnSec   *int
	TurnStallHardSec   *int
	AutoRotateOnIdle   bool
}

// WorkroomPatch updates mutable fields on a Workroom when non-nil.
type WorkroomPatch struct {
	Title                     *string
	Goal                      *string
	Charter                   *string
	Status                    *string
	PauseReason               *string
	LeadCoworkerID            *string
	Workspaces                *[]protocol.WorkroomWorkspaceMount
	MaxAutonomousTurns        *int
	SoftEscalateTurns         *int
	TurnStallWarnSec          *int
	TurnStallHardSec          *int
	AutonomousTurnsSinceOwner *int
	NeedsOwnerAttention       *bool
	AutoRotateOnIdle          *bool
	CompletionSummary         *string
	ArchivedAt                *int64
}

// MemberPatch updates mutable fields on a WorkroomMember when non-nil.
type MemberPatch struct {
	DisplayName           *string
	Title                 *string
	Avatar                *string
	Color                 *string
	RoleTag               *string
	ReportsTo             *string
	RoomMandate           *string
	WorkspaceAccess       *map[string]string
	SessionAgentType      *string
	SessionID             *string
	Status                *string
	LastError             *string
	ConsecutiveFailures   *int
	PendingRefreshSummary *string
	LastActiveAt          *int64
}

// Store persists Coworker trust records, Workrooms, members, session history,
// and messages in a dedicated SQLite database (~/.hydra/coworkers.db).
type Store struct {
	db               *sql.DB
	thresholdsMu     sync.RWMutex
	healthThresholds ContextHealthThresholds
}

// SetContextHealthThresholds overrides the default Fresh/Warm/Heavy thresholds used
// when hydrating WorkroomMember.ContextHealth.
func (s *Store) SetContextHealthThresholds(th ContextHealthThresholds) {
	s.thresholdsMu.Lock()
	s.healthThresholds = normalizeContextHealthThresholds(th)
	s.thresholdsMu.Unlock()
}

func (s *Store) getContextHealthThresholds() ContextHealthThresholds {
	s.thresholdsMu.RLock()
	th := s.healthThresholds
	s.thresholdsMu.RUnlock()
	return normalizeContextHealthThresholds(th)
}

func isFileDBPath(dbPath string) bool {
	return dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:")
}

// OpenStore opens or initializes the dedicated Coworkers SQLite database at dbPath.
func OpenStore(dbPath string) (*Store, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, fmt.Errorf("%w: db path must not be empty", ErrInvalidInput)
	}

	created := false
	if isFileDBPath(dbPath) {
		dir := filepath.Dir(dbPath)
		if dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				return nil, fmt.Errorf("create coworker db directory: %w", err)
			}
		}
		f, err := os.OpenFile(dbPath, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			created = true
			if closeErr := f.Close(); closeErr != nil {
				_ = os.Remove(dbPath)
				return nil, fmt.Errorf("close new coworker db file: %w", closeErr)
			}
			if chmodErr := os.Chmod(dbPath, 0o600); chmodErr != nil {
				_ = os.Remove(dbPath)
				return nil, fmt.Errorf("chmod new coworker db file: %w", chmodErr)
			}
		} else if !errors.Is(err, os.ErrExist) {
			return nil, fmt.Errorf("create coworker db file: %w", err)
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
		PRAGMA foreign_keys=ON;
		PRAGMA busy_timeout=5000;
		PRAGMA cache_size=-16000;
		PRAGMA temp_store=MEMORY;
		PRAGMA journal_size_limit=33554432;
	`); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, fmt.Errorf("configure coworker sqlite pragmas: %w", err)
	}

	s := &Store{db: db}
	if err := s.initSchema(); err != nil {
		_ = db.Close()
		cleanupOnErr()
		return nil, err
	}
	return s, nil
}

// Close flushes SQLite planner stats / passive WAL checkpoint and closes the connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	_, _ = s.db.Exec(`PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);`)
	return s.db.Close()
}

func (s *Store) initSchema() error {
	schema := `
CREATE TABLE IF NOT EXISTS coworker_trusts (
	scope_root TEXT NOT NULL,
	coworker_id TEXT NOT NULL,
	config_hash TEXT NOT NULL,
	trusted INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (scope_root, coworker_id)
);

CREATE TABLE IF NOT EXISTS coworker_known_scopes (
	scope_root TEXT PRIMARY KEY,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workrooms (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	goal TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'active',
	pause_reason TEXT NOT NULL DEFAULT '',
	lead_coworker_id TEXT NOT NULL DEFAULT '',
	workspaces_json TEXT NOT NULL DEFAULT '[]',
	max_autonomous_turns INTEGER NOT NULL DEFAULT 40,
	soft_escalate_turns INTEGER NOT NULL DEFAULT 10,
	turn_stall_warn_sec INTEGER NOT NULL DEFAULT 600,
	turn_stall_hard_sec INTEGER NOT NULL DEFAULT 3600,
	autonomous_turns_since_owner INTEGER NOT NULL DEFAULT 0,
	soft_escalated_at_turn INTEGER NOT NULL DEFAULT 0,
	watchdog_nudged INTEGER NOT NULL DEFAULT 0,
	needs_owner_attention INTEGER NOT NULL DEFAULT 0,
	completion_summary TEXT NOT NULL DEFAULT '',
	feed_epoch_msg_id INTEGER NOT NULL DEFAULT 0,
	feed_epoch_count INTEGER NOT NULL DEFAULT 0,
	room_token TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	archived_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS workroom_members (
	room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
	coworker_id TEXT NOT NULL,
	scope_root TEXT NOT NULL DEFAULT '',
	display_name TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	avatar TEXT NOT NULL DEFAULT '',
	color TEXT NOT NULL DEFAULT '',
	workspace_access_json TEXT NOT NULL DEFAULT '{}',
	session_agent_type TEXT NOT NULL DEFAULT '',
	session_id TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'idle',
	last_error TEXT NOT NULL DEFAULT '',
	consecutive_failures INTEGER NOT NULL DEFAULT 0,
	last_read_msg_id INTEGER NOT NULL DEFAULT 0,
	bootstrap_sent INTEGER NOT NULL DEFAULT 0,
	pending_refresh_summary TEXT NOT NULL DEFAULT '',
	pending_refresh_continue TEXT NOT NULL DEFAULT '',
	joined_at INTEGER NOT NULL,
	last_active_at INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (room_id, coworker_id)
);

CREATE TABLE IF NOT EXISTS workroom_member_sessions (
	id TEXT PRIMARY KEY,
	room_id TEXT NOT NULL,
	coworker_id TEXT NOT NULL,
	session_agent_type TEXT NOT NULL,
	session_id TEXT NOT NULL,
	handoff_summary TEXT NOT NULL DEFAULT '',
	started_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY (room_id, coworker_id) REFERENCES workroom_members(room_id, coworker_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workroom_member_sessions_member
	ON workroom_member_sessions(room_id, coworker_id, started_at);

CREATE INDEX IF NOT EXISTS idx_workroom_members_session
	ON workroom_members(session_agent_type, session_id);

CREATE INDEX IF NOT EXISTS idx_workroom_member_sessions_session
	ON workroom_member_sessions(session_agent_type, session_id);

CREATE TABLE IF NOT EXISTS workroom_messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
	sender_type TEXT NOT NULL,
	sender_id TEXT NOT NULL,
	recipients_json TEXT NOT NULL DEFAULT '[]',
	kind TEXT NOT NULL DEFAULT 'message',
	ref_msg_id INTEGER NOT NULL DEFAULT 0,
	body_md TEXT NOT NULL,
	attachments_json TEXT NOT NULL DEFAULT '[]',
	meta_json TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workroom_schedules (
	id TEXT PRIMARY KEY,
	room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	cron_expr TEXT NOT NULL,
	timezone TEXT NOT NULL DEFAULT 'UTC',
	recipients_json TEXT NOT NULL DEFAULT '[]',
	prompt_md TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1,
	skip_if_busy INTEGER NOT NULL DEFAULT 1,
	created_by_type TEXT NOT NULL DEFAULT 'owner',
	created_by_id TEXT NOT NULL DEFAULT 'owner',
	last_fired_minute INTEGER NOT NULL DEFAULT 0,
	last_fired_at INTEGER NOT NULL DEFAULT 0,
	last_status TEXT NOT NULL DEFAULT '',
	last_error TEXT NOT NULL DEFAULT '',
	run_count INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workroom_schedules_room
	ON workroom_schedules(room_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_workroom_schedules_enabled
	ON workroom_schedules(enabled, room_id);

CREATE INDEX IF NOT EXISTS idx_workrooms_status_updated
	ON workrooms(status, updated_at DESC, created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_workrooms_attention
	ON workrooms(needs_owner_attention, status)
	WHERE needs_owner_attention = 1;

CREATE INDEX IF NOT EXISTS idx_workroom_messages_room_id
	ON workroom_messages(room_id, id);

CREATE INDEX IF NOT EXISTS idx_workroom_messages_room_sender
	ON workroom_messages(room_id, sender_type, sender_id, id);

CREATE TABLE IF NOT EXISTS coworker_draft_sessions (
	agent_type TEXT NOT NULL,
	session_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (agent_type, session_id)
);

CREATE TABLE IF NOT EXISTS coworker_setup_sessions (
	agent_type TEXT NOT NULL,
	session_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (agent_type, session_id)
);

CREATE TABLE IF NOT EXISTS coworker_memory_candidates (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	scope_root TEXT NOT NULL DEFAULT '',
	coworker_id TEXT NOT NULL,
	room_id TEXT NOT NULL,
	room_title TEXT NOT NULL DEFAULT '',
	entry_md TEXT NOT NULL,
	flagged_reason TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL,
	resolved_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_coworker_memory_candidates_coworker
	ON coworker_memory_candidates(scope_root, coworker_id, status);

CREATE INDEX IF NOT EXISTS idx_coworker_memory_candidates_room
	ON coworker_memory_candidates(room_id, coworker_id, status);

CREATE INDEX IF NOT EXISTS idx_coworker_memory_candidates_status
	ON coworker_memory_candidates(status, scope_root, coworker_id);

CREATE TABLE IF NOT EXISTS coworker_memory_revisions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	target_type TEXT NOT NULL,
	scope_root TEXT NOT NULL DEFAULT '',
	coworker_id TEXT NOT NULL DEFAULT '',
	room_id TEXT NOT NULL DEFAULT '',
	actor TEXT NOT NULL,
	action TEXT NOT NULL,
	diff_summary TEXT NOT NULL DEFAULT '',
	content_md TEXT NOT NULL,
	sha256 TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coworker_memory_revisions_target
	ON coworker_memory_revisions(target_type, scope_root, coworker_id, room_id, id DESC);

CREATE TABLE IF NOT EXISTS coworker_groups (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	default_lead_id TEXT NOT NULL DEFAULT '',
	default_charter TEXT NOT NULL DEFAULT '',
	revision INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coworker_group_members (
	group_id TEXT NOT NULL REFERENCES coworker_groups(id) ON DELETE CASCADE,
	coworker_id TEXT NOT NULL,
	scope_root TEXT NOT NULL DEFAULT '',
	default_access TEXT NOT NULL DEFAULT 'ro',
	role_tag TEXT NOT NULL DEFAULT 'member',
	default_reports_to TEXT NOT NULL DEFAULT '',
	default_mandate TEXT NOT NULL DEFAULT '',
	sort_order INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (group_id, coworker_id, scope_root)
);

CREATE INDEX IF NOT EXISTS idx_group_members_group_sort
	ON coworker_group_members(group_id, sort_order);

CREATE TABLE IF NOT EXISTS workroom_linked_groups (
	room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
	group_id TEXT NOT NULL REFERENCES coworker_groups(id) ON DELETE CASCADE,
	sync_mode TEXT NOT NULL DEFAULT 'manual',
	last_synced_rev INTEGER NOT NULL DEFAULT 1,
	synced_member_ids_json TEXT NOT NULL DEFAULT '[]',
	linked_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (room_id, group_id)
);

CREATE INDEX IF NOT EXISTS idx_linked_groups_group
	ON workroom_linked_groups(group_id);

CREATE TABLE IF NOT EXISTS workroom_roster_events (
	room_id TEXT NOT NULL REFERENCES workrooms(id) ON DELETE CASCADE,
	rev INTEGER NOT NULL,
	kind TEXT NOT NULL,
	payload_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	PRIMARY KEY (room_id, rev)
);
`
	if _, err := s.db.Exec(schema); err != nil {
		return fmt.Errorf("init coworker schema: %w", err)
	}
	if err := s.ensureColumnExists("workrooms", "soft_escalated_at_turn", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "watchdog_nudged", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "auto_rotate_on_idle", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "feed_epoch_msg_id", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "feed_epoch_count", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "turn_stall_warn_sec", "INTEGER NOT NULL DEFAULT 600"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "turn_stall_hard_sec", "INTEGER NOT NULL DEFAULT 3600"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "roster_rev", "INTEGER NOT NULL DEFAULT 1"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workrooms", "charter", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_members", "seen_roster_rev", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_members", "role_tag", "TEXT NOT NULL DEFAULT 'member'"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_members", "reports_to", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_members", "room_mandate", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("coworker_group_members", "role_tag", "TEXT NOT NULL DEFAULT 'member'"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("coworker_group_members", "default_reports_to", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("coworker_group_members", "default_mandate", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_linked_groups", "synced_member_ids_json", "TEXT NOT NULL DEFAULT '[]'"); err != nil {
		return err
	}
	addedMsgCount, err := s.ensureColumnExistsReport("workrooms", "message_count", "INTEGER NOT NULL DEFAULT 0")
	if err != nil {
		return err
	}
	addedLastMsgID, err := s.ensureColumnExistsReport("workrooms", "last_msg_id", "INTEGER NOT NULL DEFAULT 0")
	if err != nil {
		return err
	}
	addedEarlierCount, err := s.ensureColumnExistsReport("workrooms", "earlier_message_count", "INTEGER NOT NULL DEFAULT 0")
	if err != nil {
		return err
	}
	// Maintain workrooms message_count / last_msg_id via SQLite triggers so ListWorkrooms
	// never has to scan all historical workroom_messages rows (even for raw SQL inserts).
	const triggerSQL = `
CREATE TRIGGER IF NOT EXISTS trg_workroom_messages_ai
AFTER INSERT ON workroom_messages
BEGIN
	UPDATE workrooms
	SET message_count = message_count + 1,
	    last_msg_id = CASE WHEN NEW.id > last_msg_id THEN NEW.id ELSE last_msg_id END
	WHERE id = NEW.room_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_workroom_messages_ad
AFTER DELETE ON workroom_messages
BEGIN
	UPDATE workrooms
	SET message_count = MAX(0, message_count - 1),
	    last_msg_id = COALESCE((SELECT MAX(id) FROM workroom_messages WHERE room_id = OLD.room_id), 0),
	    earlier_message_count = CASE
	        WHEN feed_epoch_msg_id > 0 AND OLD.id < feed_epoch_msg_id AND OLD.kind != 'context_refresh'
	        THEN MAX(0, earlier_message_count - 1)
	        ELSE earlier_message_count
	    END
	WHERE id = OLD.room_id;
END;
`
	if _, err := s.db.Exec(triggerSQL); err != nil {
		return fmt.Errorf("create workroom message triggers: %w", err)
	}
	if addedMsgCount || addedLastMsgID || addedEarlierCount {
		if _, err := s.db.Exec(`
			UPDATE workrooms SET
				message_count = (SELECT COUNT(*) FROM workroom_messages m WHERE m.room_id = workrooms.id),
				last_msg_id = COALESCE((SELECT MAX(m.id) FROM workroom_messages m WHERE m.room_id = workrooms.id), 0),
				earlier_message_count = (
					SELECT COUNT(*) FROM workroom_messages m
					WHERE m.room_id = workrooms.id
					  AND workrooms.feed_epoch_msg_id > 0
					  AND m.id < workrooms.feed_epoch_msg_id
					  AND m.kind != 'context_refresh'
				)
		`); err != nil {
			return fmt.Errorf("backfill workroom message counters: %w", err)
		}
	}
	if err := s.ensureColumnExists("workroom_messages", "meta_json", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_members", "bootstrap_sent", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureColumnExists("workroom_members", "pending_refresh_continue", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	for _, col := range []string{
		"turn_count",
		"prompt_bytes",
		"assistant_bytes",
		"compaction_count",
		"last_input_tokens",
		"context_window_tokens",
		"last_compacted_at",
		"heavy_reminded_at",
	} {
		if err := s.ensureColumnExists("workroom_member_sessions", col, "INTEGER NOT NULL DEFAULT 0"); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ensureColumnExists(table, column, colDef string) error {
	rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return fmt.Errorf("inspect %s columns: %w", table, err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			cid       int
			name      string
			colType   string
			notNull   int
			dfltValue sql.NullString
			pk        int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dfltValue, &pk); err != nil {
			return fmt.Errorf("scan %s column: %w", table, err)
		}
		if name == column {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate %s columns: %w", table, err)
	}
	rows.Close()
	if _, err := s.db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, column, colDef)); err != nil {
		return fmt.Errorf("alter table %s add %s: %w", table, column, err)
	}
	return nil
}

func (s *Store) ensureColumnExistsReport(table, column, colDef string) (bool, error) {
	rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return false, fmt.Errorf("inspect %s columns: %w", table, err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			cid       int
			name      string
			colType   string
			notNull   int
			dfltValue sql.NullString
			pk        int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dfltValue, &pk); err != nil {
			return false, fmt.Errorf("scan %s column: %w", table, err)
		}
		if name == column {
			return false, nil
		}
	}
	if err := rows.Err(); err != nil {
		return false, fmt.Errorf("iterate %s columns: %w", table, err)
	}
	rows.Close()
	if _, err := s.db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, column, colDef)); err != nil {
		return false, fmt.Errorf("alter table %s add %s: %w", table, column, err)
	}
	return true, nil
}

// --- Coworker Trust CRUD ---

// GetCoworkerTrust fetches the Owner trust record for a repo-local Coworker.
func (s *Store) GetCoworkerTrust(scopeRoot, coworkerID string) (CoworkerTrustRecord, bool, error) {
	var rec CoworkerTrustRecord
	var trustedInt int
	err := s.db.QueryRow(
		`SELECT scope_root, coworker_id, config_hash, trusted, updated_at
		 FROM coworker_trusts WHERE scope_root = ? AND coworker_id = ?`,
		scopeRoot, coworkerID,
	).Scan(&rec.ScopeRoot, &rec.CoworkerID, &rec.ConfigHash, &trustedInt, &rec.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return CoworkerTrustRecord{}, false, nil
	}
	if err != nil {
		return CoworkerTrustRecord{}, false, fmt.Errorf("get coworker trust: %w", err)
	}
	rec.Trusted = trustedInt != 0
	return rec, true, nil
}

// SetCoworkerTrust upserts the Owner trust record for a repo-local Coworker.
func (s *Store) SetCoworkerTrust(scopeRoot, coworkerID, configHash string, trusted bool) error {
	if strings.TrimSpace(scopeRoot) == "" {
		return fmt.Errorf("%w: scope_root is required for trust record", ErrInvalidInput)
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		return err
	}
	trustedInt := 0
	if trusted {
		trustedInt = 1
	}
	now := time.Now().Unix()
	_, err := s.db.Exec(
		`INSERT INTO coworker_trusts (scope_root, coworker_id, config_hash, trusted, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(scope_root, coworker_id) DO UPDATE SET
			config_hash = excluded.config_hash,
			trusted = excluded.trusted,
			updated_at = excluded.updated_at`,
		scopeRoot, coworkerID, configHash, trustedInt, now,
	)
	if err != nil {
		return fmt.Errorf("set coworker trust: %w", err)
	}
	return nil
}

// DeleteCoworkerTrust removes the trust record for a repo-local Coworker.
func (s *Store) DeleteCoworkerTrust(scopeRoot, coworkerID string) error {
	_, err := s.db.Exec(
		`DELETE FROM coworker_trusts WHERE scope_root = ? AND coworker_id = ?`,
		scopeRoot, coworkerID,
	)
	if err != nil {
		return fmt.Errorf("delete coworker trust: %w", err)
	}
	return nil
}

// --- Shared Low-Level SQL & Validation Helpers ---

type rowScanner interface {
	Scan(dest ...any) error
}

func randomHex(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func isUniqueConstraintError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint failed") || strings.Contains(msg, "primary key")
}

func isForeignKeyError(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(strings.ToLower(err.Error()), "foreign key constraint failed")
}

func validateWorkspaces(workspaces []protocol.WorkroomWorkspaceMount) error {
	seen := make(map[string]struct{}, len(workspaces))
	for _, ws := range workspaces {
		if err := ValidateMountID(ws.ID); err != nil {
			return err
		}
		if _, dup := seen[ws.ID]; dup {
			return fmt.Errorf("%w: duplicate workspace mount id %q", ErrInvalidInput, ws.ID)
		}
		seen[ws.ID] = struct{}{}
		if err := ValidateWorkspaceAccess(ws.Access); err != nil {
			return err
		}
	}
	return nil
}
