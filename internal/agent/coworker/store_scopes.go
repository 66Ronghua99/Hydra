package coworker

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// UpsertKnownScope records a non-empty canonical project scope_root in SQLite so
// Project-Local coworkers remain discoverable across reloads and daemon restarts.
func (s *Store) UpsertKnownScope(scopeRoot string, updatedAt int64) error {
	scopeRoot = strings.TrimSpace(scopeRoot)
	if scopeRoot == "" {
		return nil
	}
	if updatedAt <= 0 {
		updatedAt = time.Now().Unix()
	}
	_, err := s.db.Exec(
		`INSERT INTO coworker_known_scopes (scope_root, updated_at)
		 VALUES (?, ?)
		 ON CONFLICT(scope_root) DO UPDATE SET
			updated_at = excluded.updated_at`,
		scopeRoot, updatedAt,
	)
	if err != nil {
		return fmt.Errorf("upsert coworker known scope: %w", err)
	}
	return nil
}

// ListKnownScopes returns all persisted known project scope_root values.
func (s *Store) ListKnownScopes() ([]string, error) {
	rows, err := s.db.Query(
		`SELECT scope_root FROM coworker_known_scopes
		 WHERE scope_root != ''
		 ORDER BY updated_at DESC, scope_root ASC`,
	)
	if err != nil {
		return nil, fmt.Errorf("list coworker known scopes: %w", err)
	}
	defer rows.Close()

	out := make([]string, 0)
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, fmt.Errorf("scan coworker known scope: %w", err)
		}
		if strings.TrimSpace(p) != "" {
			out = append(out, p)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate coworker known scopes: %w", err)
	}
	return out, nil
}

// ListTrustScopes returns all distinct non-empty scope_root values recorded in coworker_trusts.
func (s *Store) ListTrustScopes() ([]string, error) {
	rows, err := s.db.Query(
		`SELECT DISTINCT scope_root FROM coworker_trusts
		 WHERE scope_root != ''
		 ORDER BY scope_root ASC`,
	)
	if err != nil {
		return nil, fmt.Errorf("list coworker trust scopes: %w", err)
	}
	defer rows.Close()

	out := make([]string, 0)
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, fmt.Errorf("scan coworker trust scope: %w", err)
		}
		if strings.TrimSpace(p) != "" {
			out = append(out, p)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate coworker trust scopes: %w", err)
	}
	return out, nil
}

// ListWorkroomWorkspacePaths extracts all non-empty workspace mount paths from workrooms.
func (s *Store) ListWorkroomWorkspacePaths() ([]string, error) {
	rows, err := s.db.Query(
		`SELECT workspaces_json FROM workrooms
		 WHERE workspaces_json != '' AND workspaces_json != '[]'`,
	)
	if err != nil {
		return nil, fmt.Errorf("list workroom workspace paths: %w", err)
	}
	defer rows.Close()

	out := make([]string, 0)
	for rows.Next() {
		var wsJSON string
		if err := rows.Scan(&wsJSON); err != nil {
			return nil, fmt.Errorf("scan workroom workspaces_json: %w", err)
		}
		var mounts []protocol.WorkroomWorkspaceMount
		if err := json.Unmarshal([]byte(wsJSON), &mounts); err != nil {
			// Skip malformed rows rather than breaking discovery.
			continue
		}
		for _, ws := range mounts {
			if p := strings.TrimSpace(ws.Path); p != "" {
				out = append(out, p)
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate workroom workspace paths: %w", err)
	}
	return out, nil
}
