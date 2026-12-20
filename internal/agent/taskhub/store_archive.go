package taskhub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func archiveCutoff(olderThanHours int) (int64, bool) {
	if olderThanHours > 0 {
		return time.Now().Add(-time.Duration(olderThanHours) * time.Hour).Unix(), true
	}
	return 0, false
}

// ListArchivableTaskGroupIDs returns IDs of non-archived, non-draft, non-pending_approval
// task groups in scope that have at least one task, zero non-terminal tasks, and (when
// olderThanHours > 0) whose group and member tasks were all last updated at or before the cutoff.
func (s *Store) ListArchivableTaskGroupIDs(ctx context.Context, projectRoot string, olderThanHours int) ([]string, error) {
	cutoff, applyCutoff := archiveCutoff(olderThanHours)
	args := []any{
		TaskGroupStatusArchived,
		TaskGroupStatusDraft,
		TaskGroupStatusPendingApproval,
		TaskStatusCompleted,
		TaskStatusFailed,
		TaskStatusCancelled,
	}
	where := `g.status NOT IN (?, ?, ?)
		AND EXISTS (SELECT 1 FROM tasks t WHERE t.task_group_id = g.id)
		AND NOT EXISTS (
			SELECT 1 FROM tasks t
			WHERE t.task_group_id = g.id
			  AND t.status NOT IN (?, ?, ?)
		)`
	if projectRoot != "" {
		where += ` AND g.project_root = ?`
		args = append(args, projectRoot)
	}
	if applyCutoff {
		where += ` AND g.updated_at <= ? AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_group_id = g.id AND t.updated_at > ?)`
		args = append(args, cutoff, cutoff)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT g.id FROM task_groups g WHERE `+where+` ORDER BY g.created_at ASC, g.id ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		if id != "" {
			ids = append(ids, id)
		}
	}
	return ids, rows.Err()
}

// ArchiveDoneTaskGroup atomically verifies that groupID is a non-archived active/paused task group
// with at least one task, zero non-terminal tasks, and (when olderThanHours > 0) all timestamps
// at or before the cutoff, then archives the group and cascade-archives all unarchived terminal
// member tasks in the same transaction.
func (s *Store) ArchiveDoneTaskGroup(ctx context.Context, groupID string, olderThanHours int) (*TaskGroup, int, bool, error) {
	if strings.TrimSpace(groupID) == "" {
		return nil, 0, false, nil
	}
	cutoff, applyCutoff := archiveCutoff(olderThanHours)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, 0, false, err
	}
	defer func() { _ = tx.Rollback() }()

	row := tx.QueryRowContext(ctx, `SELECT `+taskGroupSelectCols+` FROM task_groups WHERE id = ?`, groupID)
	existing, err := scanTaskGroup(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, 0, false, nil
	}
	if err != nil {
		return nil, 0, false, err
	}
	if existing.Status == TaskGroupStatusArchived ||
		existing.Status == TaskGroupStatusDraft ||
		existing.Status == TaskGroupStatusPendingApproval {
		return nil, 0, false, nil
	}

	var totalCount, nonTerminalCount int
	var maxUpdatedAt int64
	if err := tx.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COALESCE(SUM(CASE WHEN status NOT IN (?, ?, ?) THEN 1 ELSE 0 END), 0),
			COALESCE(MAX(updated_at), 0)
		FROM tasks
		WHERE task_group_id = ?`,
		TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled, groupID,
	).Scan(&totalCount, &nonTerminalCount, &maxUpdatedAt); err != nil {
		return nil, 0, false, err
	}
	if totalCount == 0 || nonTerminalCount > 0 {
		return nil, 0, false, nil
	}
	if applyCutoff && (existing.UpdatedAt > cutoff || maxUpdatedAt > cutoff) {
		return nil, 0, false, nil
	}

	now := time.Now().Unix()
	existing.Status = TaskGroupStatusArchived
	existing.UpdatedAt = now
	if _, err := tx.ExecContext(ctx, `
		UPDATE task_groups SET status = ?, updated_at = ?
		WHERE id = ?`,
		existing.Status, existing.UpdatedAt, existing.ID,
	); err != nil {
		return nil, 0, false, err
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE tasks SET archived = 1, updated_at = ?
		WHERE task_group_id = ? AND archived = 0 AND status IN (?, ?, ?)`,
		now, existing.ID,
		TaskStatusCompleted, TaskStatusFailed, TaskStatusCancelled,
	)
	if err != nil {
		return nil, 0, false, err
	}
	archivedTasks, _ := res.RowsAffected()
	if err := tx.Commit(); err != nil {
		return nil, 0, false, err
	}
	return &existing, int(archivedTasks), true, nil
}

type taskDisjointSet struct {
	parent map[string]string
}

func newTaskDisjointSet() *taskDisjointSet {
	return &taskDisjointSet{parent: make(map[string]string)}
}

func (d *taskDisjointSet) find(x string) string {
	root := x
	for {
		p, ok := d.parent[root]
		if !ok {
			d.parent[root] = root
			break
		}
		if p == root {
			break
		}
		root = p
	}
	curr := x
	for curr != root {
		next := d.parent[curr]
		d.parent[curr] = root
		curr = next
	}
	return root
}

func (d *taskDisjointSet) union(a, b string) {
	if a == "" || b == "" {
		return
	}
	ra, rb := d.find(a), d.find(b)
	if ra != rb {
		d.parent[rb] = ra
	}
}

// ArchiveStandaloneTasks atomically archives fully terminal standalone workflow chains
// (connected components via root_id, parent_id, and depends_on, plus any orphaned terminal
// tasks belonging to already-archived or missing task groups). If any linked task in a
// connected component is non-terminal or belongs to a non-archived task group, the entire
// component is preserved unarchived. Optionally purges dependency-unreferenced archived tasks.
func (s *Store) ArchiveStandaloneTasks(ctx context.Context, projectRoot string, olderThanHours int, purgeArchived bool) (int, int, error) {
	cutoff, applyCutoff := archiveCutoff(olderThanHours)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	type scanRow struct {
		id          string
		rootID      string
		parentID    string
		projectRoot string
		taskGroupID string
		groupStatus string
		status      string
		dependsRaw  string
		updatedAt   int64
	}

	rows, err := tx.QueryContext(ctx, `
		SELECT
			t.id, t.root_id, t.parent_id, t.project_root,
			t.task_group_id, COALESCE(g.status, ''), t.status, t.depends_on_json, t.updated_at
		FROM tasks t
		LEFT JOIN task_groups g ON g.id = t.task_group_id
		WHERE t.archived = 0`)
	if err != nil {
		return 0, 0, err
	}
	unarchived := make([]scanRow, 0)
	for rows.Next() {
		var r scanRow
		if err := rows.Scan(
			&r.id, &r.rootID, &r.parentID, &r.projectRoot,
			&r.taskGroupID, &r.groupStatus, &r.status, &r.dependsRaw, &r.updatedAt,
		); err != nil {
			_ = rows.Close()
			return 0, 0, err
		}
		unarchived = append(unarchived, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, 0, err
	}
	_ = rows.Close()

	dsu := newTaskDisjointSet()
	for _, r := range unarchived {
		dsu.find(r.id)
		if rid := strings.TrimSpace(r.rootID); rid != "" {
			dsu.union(r.id, rid)
		}
		if pid := strings.TrimSpace(r.parentID); pid != "" {
			dsu.union(r.id, pid)
		}
		if r.dependsRaw != "" && r.dependsRaw != "[]" {
			var deps []string
			if json.Unmarshal([]byte(r.dependsRaw), &deps) == nil {
				for _, dep := range deps {
					if dep = strings.TrimSpace(dep); dep != "" {
						dsu.union(r.id, dep)
					}
				}
			}
		}
	}

	type compState struct {
		blocked  bool
		maxUpdAt int64
		taskIDs  []string
	}
	comps := make(map[string]*compState)
	for _, r := range unarchived {
		rep := dsu.find(r.id)
		st := comps[rep]
		if st == nil {
			st = &compState{}
			comps[rep] = st
		}
		if r.updatedAt > st.maxUpdAt {
			st.maxUpdAt = r.updatedAt
		}
		inActiveGroup := r.taskGroupID != "" && r.groupStatus != "" && r.groupStatus != TaskGroupStatusArchived
		if inActiveGroup || !IsTerminalTaskStatus(r.status) {
			st.blocked = true
			continue
		}
		if projectRoot == "" || r.projectRoot == projectRoot {
			st.taskIDs = append(st.taskIDs, r.id)
		}
	}

	var toArchive []string
	for _, st := range comps {
		if st.blocked || len(st.taskIDs) == 0 {
			continue
		}
		if applyCutoff && st.maxUpdAt > cutoff {
			continue
		}
		toArchive = append(toArchive, st.taskIDs...)
	}

	var archived int64
	const batchSize = 500
	for start := 0; start < len(toArchive); start += batchSize {
		end := start + batchSize
		if end > len(toArchive) {
			end = len(toArchive)
		}
		batch := toArchive[start:end]
		placeholders := make([]string, len(batch))
		uArgs := make([]any, len(batch))
		for i, id := range batch {
			placeholders[i] = "?"
			uArgs[i] = id
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE tasks SET archived = 1 WHERE archived = 0 AND id IN (`+strings.Join(placeholders, ",")+`)`,
			uArgs...,
		)
		if err != nil {
			return 0, 0, err
		}
		n, _ := res.RowsAffected()
		archived += n
	}

	var purged int64
	if purgeArchived {
		// Collect task IDs (and full subtrees for chain dependencies) referenced by any active task's depends_on
		// so purging never blocks or corrupts downstream dependency checks.
		depRefs := make(map[string]bool)
		var chainRoots []string
		depRows, err := tx.QueryContext(ctx, `SELECT depends_on_json, depends_mode FROM tasks WHERE archived = 0 AND depends_on_json != '[]'`)
		if err != nil {
			return 0, 0, err
		}
		for depRows.Next() {
			var raw, mode string
			if depRows.Scan(&raw, &mode) == nil {
				var ids []string
				if json.Unmarshal([]byte(raw), &ids) == nil {
					for _, id := range ids {
						depRefs[id] = true
						if strings.EqualFold(strings.TrimSpace(mode), DependsModeChain) {
							chainRoots = append(chainRoots, id)
						}
					}
				}
			}
		}
		if err := depRows.Err(); err != nil {
			_ = depRows.Close()
			return 0, 0, err
		}
		_ = depRows.Close()
		for _, rootDep := range chainRoots {
			subRows, sErr := tx.QueryContext(ctx, `
				WITH RECURSIVE subtree(id) AS (
					SELECT id FROM tasks WHERE id = ?
					UNION ALL
					SELECT t.id FROM tasks t JOIN subtree s ON t.parent_id = s.id
				)
				SELECT id FROM subtree`, rootDep)
			if sErr != nil {
				return 0, 0, sErr
			}
			for subRows.Next() {
				var subID string
				if subRows.Scan(&subID) == nil && subID != "" {
					depRefs[subID] = true
				}
			}
			if err := subRows.Err(); err != nil {
				_ = subRows.Close()
				return 0, 0, err
			}
			_ = subRows.Close()
		}

		pArgs := []any{}
		pWhere := `archived = 1`
		if projectRoot != "" {
			pWhere += ` AND project_root = ?`
			pArgs = append(pArgs, projectRoot)
		}
		candRows, err := tx.QueryContext(ctx, `SELECT id FROM tasks WHERE `+pWhere, pArgs...)
		if err != nil {
			return 0, 0, err
		}
		var purgeIDs []string
		for candRows.Next() {
			var id string
			if candRows.Scan(&id) == nil && !depRefs[id] {
				purgeIDs = append(purgeIDs, id)
			}
		}
		if err := candRows.Err(); err != nil {
			_ = candRows.Close()
			return 0, 0, err
		}
		_ = candRows.Close()
		for _, id := range purgeIDs {
			if pRes, err := tx.ExecContext(ctx, `DELETE FROM tasks WHERE id = ?`, id); err == nil {
				n, _ := pRes.RowsAffected()
				purged += n
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return int(archived), int(purged), nil
}

// ArchiveTasks archives fully terminal task groups as atomic units (never stripping individual
// subtasks from in-progress groups) plus terminal standalone tasks, then optionally purges.
func (s *Store) ArchiveTasks(ctx context.Context, projectRoot string, olderThanHours int, purgeArchived bool) (int, int, error) {
	groupIDs, err := s.ListArchivableTaskGroupIDs(ctx, projectRoot, olderThanHours)
	if err != nil {
		return 0, 0, err
	}
	totalArchived := 0
	for _, gid := range groupIDs {
		_, nTasks, ok, err := s.ArchiveDoneTaskGroup(ctx, gid, olderThanHours)
		if err != nil {
			return totalArchived, 0, err
		}
		if ok {
			totalArchived += nTasks
		}
	}
	standaloneArchived, purged, err := s.ArchiveStandaloneTasks(ctx, projectRoot, olderThanHours, purgeArchived)
	if err != nil {
		return totalArchived, 0, err
	}
	return totalArchived + standaloneArchived, purged, nil
}
