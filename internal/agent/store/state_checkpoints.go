package store

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// SaveCheckpoint inserts a local Shadow Git checkpoint record.
func (s *StateStore) SaveCheckpoint(cp SessionCheckpoint) error {
	if strings.TrimSpace(cp.ID) == "" || strings.TrimSpace(cp.AgentType) == "" || strings.TrimSpace(cp.SessionID) == "" || strings.TrimSpace(cp.TreeSHA) == "" {
		return fmt.Errorf("checkpoint id, agent_type, session_id, and tree_sha are required")
	}
	if cp.Kind == "" {
		cp.Kind = "pre_turn"
	}
	if cp.CreatedAt <= 0 {
		cp.CreatedAt = time.Now().Unix()
	}
	_, err := s.db.Exec(
		`INSERT INTO session_checkpoints (id, agent_type, session_id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		cp.ID, cp.AgentType, cp.SessionID, cp.UserMsgSeq, cp.TurnID, cp.ProjectPath, cp.TreeSHA, cp.Kind, cp.CreatedAt,
	)
	return err
}

// FindPreTurnCheckpoint returns the most recent pre_turn checkpoint for (agentType, sessionID, userMsgSeq).
func (s *StateStore) FindPreTurnCheckpoint(agentType, sessionID string, userMsgSeq int64) (*SessionCheckpoint, error) {
	var cp SessionCheckpoint
	err := s.db.QueryRow(
		`SELECT id, agent_type, session_id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at
		 FROM session_checkpoints
		 WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn' AND user_msg_seq = ?
		 ORDER BY created_at DESC LIMIT 1`,
		agentType, sessionID, userMsgSeq,
	).Scan(&cp.ID, &cp.AgentType, &cp.SessionID, &cp.UserMsgSeq, &cp.TurnID, &cp.ProjectPath, &cp.TreeSHA, &cp.Kind, &cp.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &cp, nil
}

// GetCheckpointByID fetches a checkpoint by primary key ID.
func (s *StateStore) GetCheckpointByID(id string) (*SessionCheckpoint, error) {
	var cp SessionCheckpoint
	err := s.db.QueryRow(
		`SELECT id, agent_type, session_id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at
		 FROM session_checkpoints WHERE id = ?`,
		id,
	).Scan(&cp.ID, &cp.AgentType, &cp.SessionID, &cp.UserMsgSeq, &cp.TurnID, &cp.ProjectPath, &cp.TreeSHA, &cp.Kind, &cp.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &cp, nil
}

// ListPreTurnCheckpoints returns all pre_turn checkpoints for (agentType, sessionID) ordered newest first.
func (s *StateStore) ListPreTurnCheckpoints(agentType, sessionID string) ([]SessionCheckpoint, error) {
	rows, err := s.db.Query(
		`SELECT id, agent_type, session_id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at
		 FROM session_checkpoints
		 WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn'
		 ORDER BY created_at DESC, rowid DESC`,
		agentType, sessionID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SessionCheckpoint
	for rows.Next() {
		var cp SessionCheckpoint
		if err := rows.Scan(&cp.ID, &cp.AgentType, &cp.SessionID, &cp.UserMsgSeq, &cp.TurnID, &cp.ProjectPath, &cp.TreeSHA, &cp.Kind, &cp.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, cp)
	}
	return out, rows.Err()
}

// ListPreTurnCheckpointSeqs returns the set of user_msg_seq values that have a pre_turn checkpoint.
func (s *StateStore) ListPreTurnCheckpointSeqs(agentType, sessionID string) (map[int64]bool, error) {
	rows, err := s.db.Query(
		`SELECT DISTINCT user_msg_seq FROM session_checkpoints
		 WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn' AND user_msg_seq > 0`,
		agentType, sessionID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64]bool)
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			return nil, err
		}
		out[seq] = true
	}
	return out, rows.Err()
}

// CopyCheckpoints copies pre_turn checkpoints with user_msg_seq <= maxSeq from oldSessionID to newSessionID
// (assigning fresh IDs with prefix newIDPrefix so both sessions can prune independently without colliding).
// Pass maxSeq <= 0 to copy all pre_turn checkpoints.
func (s *StateStore) CopyCheckpoints(agentType, oldSessionID, newSessionID, newIDPrefix string, maxSeq int64) ([]SessionCheckpoint, error) {
	var rows *sql.Rows
	var err error
	if maxSeq > 0 {
		rows, err = s.db.Query(
			`SELECT id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at
			 FROM session_checkpoints
			 WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn' AND user_msg_seq <= ?
			 ORDER BY user_msg_seq ASC, created_at ASC`,
			agentType, oldSessionID, maxSeq,
		)
	} else {
		rows, err = s.db.Query(
			`SELECT id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at
			 FROM session_checkpoints
			 WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn'
			 ORDER BY user_msg_seq ASC, created_at ASC`,
			agentType, oldSessionID,
		)
	}
	if err != nil {
		return nil, err
	}
	var src []SessionCheckpoint
	for rows.Next() {
		var cp SessionCheckpoint
		if scanErr := rows.Scan(&cp.ID, &cp.UserMsgSeq, &cp.TurnID, &cp.ProjectPath, &cp.TreeSHA, &cp.Kind, &cp.CreatedAt); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		src = append(src, cp)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(src) == 0 {
		return nil, nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var created []SessionCheckpoint
	for i, cp := range src {
		next := SessionCheckpoint{
			ID:          fmt.Sprintf("%s-%d", newIDPrefix, i),
			AgentType:   agentType,
			SessionID:   newSessionID,
			UserMsgSeq:  cp.UserMsgSeq,
			TurnID:      cp.TurnID,
			ProjectPath: cp.ProjectPath,
			TreeSHA:     cp.TreeSHA,
			Kind:        cp.Kind,
			CreatedAt:   cp.CreatedAt,
		}
		if _, err := tx.Exec(
			`INSERT INTO session_checkpoints (id, agent_type, session_id, user_msg_seq, turn_id, project_path, tree_sha, kind, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			next.ID, next.AgentType, next.SessionID, next.UserMsgSeq, next.TurnID, next.ProjectPath, next.TreeSHA, next.Kind, next.CreatedAt,
		); err != nil {
			return nil, err
		}
		created = append(created, next)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return created, nil
}

// PruneCheckpointsFromSeq deletes pre_turn checkpoints with user_msg_seq >= fromSeq and returns their deleted IDs.
func (s *StateStore) PruneCheckpointsFromSeq(agentType, sessionID string, fromSeq int64) ([]string, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.Query(
		`SELECT id FROM session_checkpoints WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn' AND user_msg_seq >= ?`,
		agentType, sessionID, fromSeq,
	)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		ids = append(ids, id)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, nil
	}
	if _, err := tx.Exec(
		`DELETE FROM session_checkpoints WHERE agent_type = ? AND session_id = ? AND kind = 'pre_turn' AND user_msg_seq >= ?`,
		agentType, sessionID, fromSeq,
	); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return ids, nil
}

// PruneOldCheckpoints retains at most maxKeep newest checkpoints per (agentType, sessionID) and returns pruned IDs.
func (s *StateStore) PruneOldCheckpoints(agentType, sessionID string, maxKeep int) ([]string, error) {
	if maxKeep <= 0 {
		return nil, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.Query(
		`SELECT id FROM session_checkpoints
		 WHERE agent_type = ? AND session_id = ?
		 ORDER BY created_at DESC, rowid DESC
		 LIMIT -1 OFFSET ?`,
		agentType, sessionID, maxKeep,
	)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		ids = append(ids, id)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, nil
	}
	for _, id := range ids {
		if _, err := tx.Exec(`DELETE FROM session_checkpoints WHERE id = ?`, id); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return ids, nil
}

// DeleteSessionCheckpoints removes all checkpoint rows for (agentType, sessionID) and returns their IDs
// so the caller can unpin corresponding Shadow Git refs.
func (s *StateStore) DeleteSessionCheckpoints(agentType, sessionID string) ([]string, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.Query(
		`SELECT id FROM session_checkpoints WHERE agent_type = ? AND session_id = ?`,
		agentType, sessionID,
	)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		ids = append(ids, id)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, nil
	}
	if _, err := tx.Exec(`DELETE FROM session_checkpoints WHERE agent_type = ? AND session_id = ?`, agentType, sessionID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return ids, nil
}
