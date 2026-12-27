package orch

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

// OpenSQLiteOpts controls secure file creation and connection setup when opening
// an orchestration SQLite database (e.g. tasks.db, coworkers.db).
type OpenSQLiteOpts struct {
	CreateExclusive0600 bool
}

func isFileDBPath(dbPath string) bool {
	return dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:")
}

// OpenSQLiteDB opens or initializes an orchestration SQLite database using a
// single-writer connection pool and tuned WAL pragmas. When CreateExclusive0600
// is set on a file-backed path, new database files are created atomically with
// 0600 permissions inside a 0700 parent directory.
//
// The returned cleanupOnErr helper removes a newly created DB file (and WAL/SHM
// sidecars) if caller schema migration fails.
func OpenSQLiteDB(dbPath string, opts OpenSQLiteOpts) (*sql.DB, func(), error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, nil, fmt.Errorf("db path must not be empty")
	}

	created := false
	if isFileDBPath(dbPath) {
		dir := filepath.Dir(dbPath)
		if dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				return nil, nil, fmt.Errorf("create sqlite db directory: %w", err)
			}
		}
		if opts.CreateExclusive0600 {
			f, err := os.OpenFile(dbPath, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
			if err == nil {
				created = true
				if chmodErr := f.Chmod(0o600); chmodErr != nil {
					_ = f.Close()
					_ = os.Remove(dbPath)
					return nil, nil, fmt.Errorf("chmod new sqlite db file: %w", chmodErr)
				}
				if closeErr := f.Close(); closeErr != nil {
					_ = os.Remove(dbPath)
					return nil, nil, fmt.Errorf("close new sqlite db file: %w", closeErr)
				}
			} else if errors.Is(err, os.ErrExist) {
				info, lerr := os.Lstat(dbPath)
				if lerr != nil {
					return nil, nil, fmt.Errorf("lstat sqlite db file: %w", lerr)
				}
				if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
					return nil, nil, fmt.Errorf("refusing to open symlink or non-regular sqlite db file at %q", dbPath)
				}
			} else {
				return nil, nil, fmt.Errorf("create sqlite db file: %w", err)
			}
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
		return nil, nil, fmt.Errorf("open sqlite db: %w", err)
	}
	// SQLite WAL works best with a single writer connection pool in Go to avoid SQLITE_BUSY under -race.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		`PRAGMA journal_mode=WAL;`,
		`PRAGMA synchronous=NORMAL;`,
		`PRAGMA foreign_keys=ON;`,
		`PRAGMA busy_timeout=5000;`,
		`PRAGMA cache_size=-16000;`,
		`PRAGMA temp_store=MEMORY;`,
		`PRAGMA journal_size_limit=33554432;`,
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			cleanupOnErr()
			return nil, nil, fmt.Errorf("configure sqlite pragma (%s): %w", p, err)
		}
	}

	return db, cleanupOnErr, nil
}

// CloseSQLiteDB runs planner optimization and a passive WAL checkpoint before closing db.
func CloseSQLiteDB(db *sql.DB) error {
	if db == nil {
		return nil
	}
	_, _ = db.Exec(`PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);`)
	return db.Close()
}

// EnsureColumnExists adds column to table with colDef if it does not already exist.
func EnsureColumnExists(db *sql.DB, table, column, colDef string) error {
	_, err := EnsureColumnExistsReport(db, table, column, colDef)
	return err
}

// EnsureColumnExistsReport adds column to table with colDef if missing and reports
// whether the ALTER TABLE migration was applied.
func EnsureColumnExistsReport(db *sql.DB, table, column, colDef string) (bool, error) {
	rows, err := db.Query(fmt.Sprintf(`PRAGMA table_info(%s);`, table))
	if err != nil {
		return false, fmt.Errorf("inspect %s columns: %w", table, err)
	}
	exists := false
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			_ = rows.Close()
			return false, fmt.Errorf("scan %s table_info: %w", table, err)
		}
		if strings.EqualFold(name, column) {
			exists = true
		}
	}
	if err := rows.Close(); err != nil {
		return false, err
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	if exists {
		return false, nil
	}
	if _, err := db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s;`, table, column, colDef)); err != nil {
		return false, fmt.Errorf("add column %s.%s: %w", table, column, err)
	}
	return true, nil
}

// MarshalJSONString marshals v to JSON or returns fallback when marshaling fails.
func MarshalJSONString(v any, fallback string) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fallback
	}
	return string(b)
}
