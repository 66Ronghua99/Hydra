package taskhub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

func (s *Store) AppendEvent(ctx context.Context, ev TaskEvent) (*TaskEvent, error) {
	now := time.Now().Unix()
	if ev.CreatedAt == 0 {
		ev.CreatedAt = now
	}
	detailJSON := ""
	if len(ev.Detail) > 0 {
		b, err := json.Marshal(ev.Detail)
		if err != nil {
			b = []byte(`{"error":"marshal_failed"}`)
		}
		if len(b) > MaxEventDetailBytes {
			// Truncate safely while preserving valid JSON.
			truncPayload, _ := json.Marshal(map[string]any{
				"truncated": true,
				"preview":   truncateUTF8(string(b), MaxEventDetailBytes-128),
			})
			detailJSON = string(truncPayload)
		} else {
			detailJSON = string(b)
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var maxSeq int
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM task_events WHERE task_id = ?`, ev.TaskID).Scan(&maxSeq); err != nil {
		return nil, err
	}
	ev.Seq = maxSeq + 1
	res, err := tx.ExecContext(ctx, `
		INSERT INTO task_events (task_id, run_id, seq, kind, summary, detail_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		ev.TaskID, ev.RunID, ev.Seq, ev.Kind, truncateUTF8(ev.Summary, 512), detailJSON, ev.CreatedAt,
	)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	ev.ID = id
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	if detailJSON != "" {
		ev.Detail = nil
		_ = json.Unmarshal([]byte(detailJSON), &ev.Detail)
	}
	return &ev, nil
}

func (s *Store) ListEvents(ctx context.Context, taskID string, limit int) ([]TaskEvent, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, task_id, run_id, seq, kind, summary, detail_json, created_at
		FROM task_events WHERE task_id = ? ORDER BY seq ASC LIMIT ?`, taskID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]TaskEvent, 0)
	for rows.Next() {
		var (
			ev         TaskEvent
			detailJSON string
		)
		if err := rows.Scan(&ev.ID, &ev.TaskID, &ev.RunID, &ev.Seq, &ev.Kind, &ev.Summary, &detailJSON, &ev.CreatedAt); err != nil {
			return nil, err
		}
		if detailJSON != "" {
			_ = json.Unmarshal([]byte(detailJSON), &ev.Detail)
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

// GetLatestEventByKind returns the most recent event of the given kind for taskID
// ordered by seq DESC, id DESC, or ErrNotFound if no matching event exists.
func (s *Store) GetLatestEventByKind(ctx context.Context, taskID, kind string) (*TaskEvent, error) {
	var (
		ev         TaskEvent
		detailJSON string
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT id, task_id, run_id, seq, kind, summary, detail_json, created_at
		FROM task_events
		WHERE task_id = ? AND kind = ?
		ORDER BY seq DESC, id DESC
		LIMIT 1`, taskID, kind).Scan(
		&ev.ID, &ev.TaskID, &ev.RunID, &ev.Seq, &ev.Kind, &ev.Summary, &detailJSON, &ev.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if detailJSON != "" {
		_ = json.Unmarshal([]byte(detailJSON), &ev.Detail)
	}
	return &ev, nil
}

func (s *Store) CreateAsk(ctx context.Context, ask TaskAsk) (*TaskAsk, error) {
	now := time.Now().Unix()
	if strings.TrimSpace(ask.ID) == "" {
		ask.ID = "ask-" + uuid.NewString()[:8]
	}
	if strings.TrimSpace(ask.Status) == "" {
		ask.Status = AskStatusOpen
	}
	if ask.CreatedAt == 0 {
		ask.CreatedAt = now
	}
	optsJSON, err := marshalJSONString(ask.Options, "[]")
	if err != nil {
		return nil, err
	}
	ctxJSON, err := marshalJSONString(ask.Context, "{}")
	if err != nil {
		return nil, err
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO task_asks (id, task_id, run_id, kind, prompt, options_json, context_json, status, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		ask.ID, ask.TaskID, ask.RunID, ask.Kind, ask.Prompt, optsJSON, ctxJSON, ask.Status, ask.CreatedAt,
	)
	if err != nil {
		return nil, err
	}
	out := ask
	return &out, nil
}

func scanAsk(scanner interface{ Scan(dest ...any) error }) (TaskAsk, error) {
	var (
		a        TaskAsk
		optsJSON string
		ctxJSON  string
		resJSON  string
	)
	err := scanner.Scan(&a.ID, &a.TaskID, &a.RunID, &a.Kind, &a.Prompt, &optsJSON, &ctxJSON, &a.Status, &resJSON, &a.ResolvedBy, &a.CreatedAt, &a.ResolvedAt)
	if err != nil {
		return TaskAsk{}, err
	}
	if optsJSON != "" && optsJSON != "[]" {
		_ = json.Unmarshal([]byte(optsJSON), &a.Options)
	}
	if ctxJSON != "" && ctxJSON != "{}" {
		_ = json.Unmarshal([]byte(ctxJSON), &a.Context)
	}
	if resJSON != "" {
		_ = json.Unmarshal([]byte(resJSON), &a.Resolution)
	}
	return a, nil
}

func (s *Store) GetAsk(ctx context.Context, askID string) (*TaskAsk, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, task_id, run_id, kind, prompt, options_json, context_json, status, resolution_json, resolved_by, created_at, resolved_at
		FROM task_asks WHERE id = ?`, askID)
	a, err := scanAsk(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

func (s *Store) ListAsksByTask(ctx context.Context, taskID string) ([]TaskAsk, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, task_id, run_id, kind, prompt, options_json, context_json, status, resolution_json, resolved_by, created_at, resolved_at
		FROM task_asks WHERE task_id = ? ORDER BY created_at ASC`, taskID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]TaskAsk, 0)
	for rows.Next() {
		a, err := scanAsk(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) CountOpenAsksForTask(ctx context.Context, taskID string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_asks WHERE task_id = ? AND status = ?`,
		taskID, AskStatusOpen,
	).Scan(&count)
	return count, err
}

func (s *Store) CountNeedsYou(ctx context.Context) (int, error) {
	if s == nil || s.db == nil {
		return 0, nil
	}
	var openAsks int
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_asks a
		JOIN tasks t ON t.id = a.task_id
		WHERE a.status = ? AND t.archived = 0`,
		AskStatusOpen,
	).Scan(&openAsks); err != nil {
		return 0, err
	}
	var pendingGroups int
	if err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM task_groups WHERE status = ?`,
		TaskGroupStatusPendingApproval,
	).Scan(&pendingGroups); err != nil {
		return 0, err
	}
	return openAsks + pendingGroups, nil
}

func (s *Store) ListOpenAsks(ctx context.Context, projectRoot string) ([]TaskAsk, error) {
	query := `
		SELECT a.id, a.task_id, a.run_id, a.kind, a.prompt, a.options_json, a.context_json, a.status, a.resolution_json, a.resolved_by, a.created_at, a.resolved_at
		FROM task_asks a
		JOIN tasks t ON t.id = a.task_id
		WHERE a.status = ? AND t.archived = 0`
	args := []any{AskStatusOpen}
	if projectRoot != "" {
		query += ` AND t.project_root = ?`
		args = append(args, projectRoot)
	}
	query += ` ORDER BY a.created_at ASC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]TaskAsk, 0)
	for rows.Next() {
		a, err := scanAsk(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) ResolveAsk(ctx context.Context, askID, resolvedBy string, resolution map[string]any) (*TaskAsk, error) {
	resJSON, err := marshalJSONString(resolution, "{}")
	if err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_asks SET status = ?, resolution_json = ?, resolved_by = ?, resolved_at = ?
		WHERE id = ? AND status = ?`,
		AskStatusResolved, resJSON, resolvedBy, now, askID, AskStatusOpen,
	)
	if err != nil {
		return nil, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, ErrNotFound
	}
	return s.GetAsk(ctx, askID)
}

func (s *Store) ExpireAsk(ctx context.Context, askID string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE task_asks SET status = ?, resolved_at = ? WHERE id = ? AND status = ?`,
		AskStatusExpired, time.Now().Unix(), askID, AskStatusOpen,
	)
	return err
}

func (s *Store) ExpireOpenAsksForTask(ctx context.Context, taskID string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE task_asks SET status = ?, resolved_at = ? WHERE task_id = ? AND status = ?`,
		AskStatusExpired, time.Now().Unix(), taskID, AskStatusOpen,
	)
	return err
}
