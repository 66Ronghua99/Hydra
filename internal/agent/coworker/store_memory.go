package coworker

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// --- L2 Global Memory Staging Queue (coworker_memory_candidates) ---

// CreateMemoryCandidate inserts a pending global memory evolution candidate staged from a Workroom.
func (s *Store) CreateMemoryCandidate(c protocol.MemoryCandidate) (protocol.MemoryCandidate, error) {
	c.ScopeRoot = strings.TrimSpace(c.ScopeRoot)
	c.CoworkerID = strings.TrimSpace(c.CoworkerID)
	c.RoomID = strings.TrimSpace(c.RoomID)
	c.RoomTitle = strings.TrimSpace(c.RoomTitle)
	c.EntryMD = strings.TrimSpace(c.EntryMD)
	c.FlaggedReason = strings.TrimSpace(c.FlaggedReason)
	if err := ValidateCoworkerID(c.CoworkerID); err != nil {
		return protocol.MemoryCandidate{}, err
	}
	if err := ValidateRoomID(c.RoomID); err != nil {
		return protocol.MemoryCandidate{}, err
	}
	if c.EntryMD == "" {
		return protocol.MemoryCandidate{}, fmt.Errorf("%w: candidate entry_md is required", ErrInvalidInput)
	}
	if c.Status == "" {
		c.Status = MemoryCandidateStatusPending
	}
	if c.CreatedAt == 0 {
		c.CreatedAt = time.Now().Unix()
	}

	res, err := s.db.Exec(
		`INSERT INTO coworker_memory_candidates
		 (scope_root, coworker_id, room_id, room_title, entry_md, flagged_reason, status, created_at, resolved_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		c.ScopeRoot, c.CoworkerID, c.RoomID, c.RoomTitle, c.EntryMD, c.FlaggedReason, c.Status, c.CreatedAt, c.ResolvedAt,
	)
	if err != nil {
		return protocol.MemoryCandidate{}, fmt.Errorf("insert memory candidate: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return protocol.MemoryCandidate{}, fmt.Errorf("memory candidate id: %w", err)
	}
	c.ID = id
	return c, nil
}

// GetMemoryCandidate loads a single memory candidate by ID.
func (s *Store) GetMemoryCandidate(id int64) (protocol.MemoryCandidate, error) {
	if id <= 0 {
		return protocol.MemoryCandidate{}, fmt.Errorf("%w: invalid candidate_id", ErrInvalidInput)
	}
	row := s.db.QueryRow(
		`SELECT id, scope_root, coworker_id, room_id, room_title, entry_md, flagged_reason, status, created_at, resolved_at
		 FROM coworker_memory_candidates WHERE id = ?`,
		id,
	)
	c, err := scanMemoryCandidate(row)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.MemoryCandidate{}, fmt.Errorf("%w: memory candidate %d", ErrNotFound, id)
	}
	if err != nil {
		return protocol.MemoryCandidate{}, fmt.Errorf("get memory candidate: %w", err)
	}
	return c, nil
}

// ListMemoryCandidates lists staged candidates filtered by coworker and/or room and status.
// When status is empty, defaults to "pending". Use status="all" to return all statuses.
func (s *Store) ListMemoryCandidates(scopeRoot, coworkerID, roomID, status string) ([]protocol.MemoryCandidate, error) {
	scopeRoot = strings.TrimSpace(scopeRoot)
	coworkerID = strings.TrimSpace(coworkerID)
	roomID = strings.TrimSpace(roomID)
	status = strings.ToLower(strings.TrimSpace(status))
	if status == "" {
		status = MemoryCandidateStatusPending
	}

	var (
		clauses []string
		args    []any
	)
	if coworkerID != "" {
		clauses = append(clauses, "scope_root = ?", "coworker_id = ?")
		args = append(args, scopeRoot, coworkerID)
	} else if scopeRoot != "" {
		clauses = append(clauses, "scope_root = ?")
		args = append(args, scopeRoot)
	}
	if roomID != "" {
		clauses = append(clauses, "room_id = ?")
		args = append(args, roomID)
	}
	if status != "all" {
		clauses = append(clauses, "status = ?")
		args = append(args, status)
	}

	query := `SELECT id, scope_root, coworker_id, room_id, room_title, entry_md, flagged_reason, status, created_at, resolved_at
		FROM coworker_memory_candidates`
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " ORDER BY id DESC LIMIT 100"

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, fmt.Errorf("list memory candidates: %w", err)
	}
	defer rows.Close()

	out := make([]protocol.MemoryCandidate, 0)
	for rows.Next() {
		c, err := scanMemoryCandidate(rows)
		if err != nil {
			return nil, fmt.Errorf("scan memory candidate: %w", err)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ListPendingCandidatesForRoom returns pending candidates for a coworker scoped strictly
// to the given roomID, ordered oldest-first (id ASC) so newest entries appear at the tail.
func (s *Store) ListPendingCandidatesForRoom(scopeRoot, coworkerID, roomID string) ([]protocol.MemoryCandidate, error) {
	scopeRoot = strings.TrimSpace(scopeRoot)
	coworkerID = strings.TrimSpace(coworkerID)
	roomID = strings.TrimSpace(roomID)
	if coworkerID == "" || roomID == "" {
		return nil, nil
	}
	rows, err := s.db.Query(
		`SELECT id, scope_root, coworker_id, room_id, room_title, entry_md, flagged_reason, status, created_at, resolved_at
		 FROM coworker_memory_candidates
		 WHERE scope_root = ? AND coworker_id = ? AND room_id = ? AND status = ?
		 ORDER BY id ASC
		 LIMIT 100`,
		scopeRoot, coworkerID, roomID, MemoryCandidateStatusPending,
	)
	if err != nil {
		return nil, fmt.Errorf("list pending room candidates: %w", err)
	}
	defer rows.Close()

	out := make([]protocol.MemoryCandidate, 0)
	for rows.Next() {
		c, err := scanMemoryCandidate(rows)
		if err != nil {
			return nil, fmt.Errorf("scan pending room candidate: %w", err)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// CountPendingMemoryCandidatesByCoworker returns the number of pending memory candidates
// grouped by (scope_root, coworker_id) across all Workrooms.
func (s *Store) CountPendingMemoryCandidatesByCoworker() (map[[2]string]int, error) {
	rows, err := s.db.Query(
		`SELECT scope_root, coworker_id, COUNT(*)
		 FROM coworker_memory_candidates
		 WHERE status = ?
		 GROUP BY scope_root, coworker_id`,
		MemoryCandidateStatusPending,
	)
	if err != nil {
		return nil, fmt.Errorf("count pending memory candidates: %w", err)
	}
	defer rows.Close()

	counts := make(map[[2]string]int)
	for rows.Next() {
		var scopeRoot, coworkerID string
		var cnt int
		if err := rows.Scan(&scopeRoot, &coworkerID, &cnt); err != nil {
			return nil, fmt.Errorf("scan pending memory candidate count: %w", err)
		}
		if cnt > 0 {
			counts[[2]string{scopeRoot, coworkerID}] = cnt
		}
	}
	return counts, rows.Err()
}

// CountPendingMemoryCandidatesForCoworker returns the total number of pending memory
// candidates across all Workrooms for a specific coworker.
func (s *Store) CountPendingMemoryCandidatesForCoworker(scopeRoot, coworkerID string) (int, error) {
	scopeRoot = strings.TrimSpace(scopeRoot)
	coworkerID = strings.TrimSpace(coworkerID)
	if coworkerID == "" {
		return 0, nil
	}
	var cnt int
	if err := s.db.QueryRow(
		`SELECT COUNT(*)
		 FROM coworker_memory_candidates
		 WHERE scope_root = ? AND coworker_id = ? AND status = ?`,
		scopeRoot, coworkerID, MemoryCandidateStatusPending,
	).Scan(&cnt); err != nil {
		return 0, fmt.Errorf("count pending memory candidates for coworker: %w", err)
	}
	return cnt, nil
}

// TransitionMemoryCandidateStatus atomically transitions a candidate from fromStatus to toStatus.
func (s *Store) TransitionMemoryCandidateStatus(id int64, fromStatus, toStatus string) (protocol.MemoryCandidate, error) {
	if id <= 0 {
		return protocol.MemoryCandidate{}, fmt.Errorf("%w: invalid candidate_id", ErrInvalidInput)
	}
	resolvedAt := int64(0)
	if toStatus != MemoryCandidateStatusPending {
		resolvedAt = time.Now().Unix()
	}
	res, err := s.db.Exec(
		`UPDATE coworker_memory_candidates
		 SET status = ?, resolved_at = ?
		 WHERE id = ? AND status = ?`,
		toStatus, resolvedAt, id, fromStatus,
	)
	if err != nil {
		return protocol.MemoryCandidate{}, fmt.Errorf("update memory candidate status: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		cur, gerr := s.GetMemoryCandidate(id)
		if gerr != nil {
			return protocol.MemoryCandidate{}, gerr
		}
		return protocol.MemoryCandidate{}, fmt.Errorf("%w: candidate %d is already %s", ErrConflict, id, cur.Status)
	}
	return s.GetMemoryCandidate(id)
}

// --- Local Memory Revision History (coworker_memory_revisions, capped at 20 per target) ---

// RecordMemoryRevision inserts a local snapshot of MEMORY.md or ROOM_MEMORY.md and prunes
// older revisions beyond MaxMemoryRevisionsPerTarget (20) for that target inside one transaction.
func (s *Store) RecordMemoryRevision(rev protocol.MemoryRevision) (protocol.MemoryRevision, error) {
	targetType, scopeRoot, coworkerID, roomID, err := normalizeMemoryRevisionTarget(
		rev.TargetType, rev.ScopeRoot, rev.CoworkerID, rev.RoomID,
	)
	if err != nil {
		return protocol.MemoryRevision{}, err
	}
	rev.TargetType = targetType
	rev.ScopeRoot = scopeRoot
	rev.CoworkerID = coworkerID
	rev.RoomID = roomID
	rev.Actor = strings.TrimSpace(rev.Actor)
	rev.Action = strings.TrimSpace(rev.Action)
	rev.DiffSummary = strings.TrimSpace(rev.DiffSummary)
	if rev.Actor == "" {
		rev.Actor = "owner"
	}
	if rev.Action == "" {
		rev.Action = "owner_edit"
	}
	if rev.SHA256 == "" {
		rev.SHA256 = MemoryHash(rev.ContentMD)
	}
	if rev.CreatedAt == 0 {
		rev.CreatedAt = time.Now().Unix()
	}

	tx, err := s.db.Begin()
	if err != nil {
		return protocol.MemoryRevision{}, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(
		`INSERT INTO coworker_memory_revisions
		 (target_type, scope_root, coworker_id, room_id, actor, action, diff_summary, content_md, sha256, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		rev.TargetType, rev.ScopeRoot, rev.CoworkerID, rev.RoomID,
		rev.Actor, rev.Action, rev.DiffSummary, rev.ContentMD, rev.SHA256, rev.CreatedAt,
	)
	if err != nil {
		return protocol.MemoryRevision{}, fmt.Errorf("insert memory revision: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return protocol.MemoryRevision{}, fmt.Errorf("memory revision id: %w", err)
	}
	rev.ID = id

	// Retain at most MaxMemoryRevisionsPerTarget (20) most recent snapshots for this target.
	if _, err := tx.Exec(
		`DELETE FROM coworker_memory_revisions
		 WHERE target_type = ? AND scope_root = ? AND coworker_id = ? AND room_id = ?
		   AND id NOT IN (
		     SELECT id FROM coworker_memory_revisions
		     WHERE target_type = ? AND scope_root = ? AND coworker_id = ? AND room_id = ?
		     ORDER BY id DESC
		     LIMIT ?
		   )`,
		rev.TargetType, rev.ScopeRoot, rev.CoworkerID, rev.RoomID,
		rev.TargetType, rev.ScopeRoot, rev.CoworkerID, rev.RoomID,
		MaxMemoryRevisionsPerTarget,
	); err != nil {
		return protocol.MemoryRevision{}, fmt.Errorf("prune memory revisions: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return protocol.MemoryRevision{}, fmt.Errorf("commit memory revision: %w", err)
	}
	return rev, nil
}

// ListMemoryRevisions returns up to limit (capped at 20) recent revisions newest-first for a target.
func (s *Store) ListMemoryRevisions(targetType, scopeRoot, coworkerID, roomID string, limit int) ([]protocol.MemoryRevision, error) {
	targetType, scopeRoot, coworkerID, roomID, err := normalizeMemoryRevisionTarget(
		targetType, scopeRoot, coworkerID, roomID,
	)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > MaxMemoryRevisionsPerTarget {
		limit = MaxMemoryRevisionsPerTarget
	}

	rows, err := s.db.Query(
		`SELECT id, target_type, scope_root, coworker_id, room_id, actor, action, diff_summary, content_md, sha256, created_at
		 FROM coworker_memory_revisions
		 WHERE target_type = ? AND scope_root = ? AND coworker_id = ? AND room_id = ?
		 ORDER BY id DESC
		 LIMIT ?`,
		targetType, scopeRoot, coworkerID, roomID, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("list memory revisions: %w", err)
	}
	defer rows.Close()

	out := make([]protocol.MemoryRevision, 0)
	for rows.Next() {
		r, err := scanMemoryRevision(rows)
		if err != nil {
			return nil, fmt.Errorf("scan memory revision: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// GetMemoryRevision loads a single memory revision snapshot by ID.
func (s *Store) GetMemoryRevision(id int64) (protocol.MemoryRevision, error) {
	if id <= 0 {
		return protocol.MemoryRevision{}, fmt.Errorf("%w: invalid revision_id", ErrInvalidInput)
	}
	row := s.db.QueryRow(
		`SELECT id, target_type, scope_root, coworker_id, room_id, actor, action, diff_summary, content_md, sha256, created_at
		 FROM coworker_memory_revisions WHERE id = ?`,
		id,
	)
	r, err := scanMemoryRevision(row)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.MemoryRevision{}, fmt.Errorf("%w: memory revision %d", ErrNotFound, id)
	}
	if err != nil {
		return protocol.MemoryRevision{}, fmt.Errorf("get memory revision: %w", err)
	}
	return r, nil
}

func normalizeMemoryRevisionTarget(targetType, scopeRoot, coworkerID, roomID string) (string, string, string, string, error) {
	targetType = strings.ToLower(strings.TrimSpace(targetType))
	scopeRoot = strings.TrimSpace(scopeRoot)
	coworkerID = strings.TrimSpace(coworkerID)
	roomID = strings.TrimSpace(roomID)
	switch targetType {
	case MemoryTargetCoworker:
		if err := ValidateCoworkerID(coworkerID); err != nil {
			return "", "", "", "", err
		}
		roomID = ""
	case MemoryTargetWorkroom:
		if err := ValidateRoomID(roomID); err != nil {
			return "", "", "", "", err
		}
		scopeRoot = ""
		coworkerID = ""
	default:
		return "", "", "", "", fmt.Errorf("%w: invalid target_type %q (want coworker or workroom)", ErrInvalidInput, targetType)
	}
	return targetType, scopeRoot, coworkerID, roomID, nil
}

func scanMemoryCandidate(sc rowScanner) (protocol.MemoryCandidate, error) {
	var c protocol.MemoryCandidate
	if err := sc.Scan(
		&c.ID, &c.ScopeRoot, &c.CoworkerID, &c.RoomID, &c.RoomTitle,
		&c.EntryMD, &c.FlaggedReason, &c.Status, &c.CreatedAt, &c.ResolvedAt,
	); err != nil {
		return protocol.MemoryCandidate{}, err
	}
	return c, nil
}

func scanMemoryRevision(sc rowScanner) (protocol.MemoryRevision, error) {
	var r protocol.MemoryRevision
	if err := sc.Scan(
		&r.ID, &r.TargetType, &r.ScopeRoot, &r.CoworkerID, &r.RoomID,
		&r.Actor, &r.Action, &r.DiffSummary, &r.ContentMD, &r.SHA256, &r.CreatedAt,
	); err != nil {
		return protocol.MemoryRevision{}, err
	}
	return r, nil
}
