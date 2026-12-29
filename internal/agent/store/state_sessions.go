package store

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"time"
)

// evalSyncNoOp checks whether SyncSessionBaselineOrUpdate on cur is a pure no-op
// requiring zero SQLite writes.
func evalSyncNoOp(cur SessionState, contentSeq int64, contentHash string, latestUserSeq int64, initialBaseline bool, parserVersion int) bool {
	hasSyncedCursors := cur.LastContentSeq > 0 || cur.LastUserSeq > 0 || cur.LastReadSeq > 0
	rebaseline := (cur.ParserVersion < parserVersion && hasSyncedCursors) ||
		(cur.ParserVersion == parserVersion && initialBaseline && contentSeq < cur.LastContentSeq && latestUserSeq <= cur.LastUserSeq)
	if rebaseline {
		return false
	}
	if cur.ParserVersion < parserVersion {
		return false
	}
	prevUserSeq := cur.LastUserSeq
	prevContentSeq := cur.LastContentSeq
	userSeq := cur.LastUserSeq
	if latestUserSeq > userSeq {
		return false
	}
	if contentSeq > cur.LastContentSeq && (contentHash != cur.LastContentHash || latestUserSeq > prevUserSeq || userSeq > prevContentSeq) {
		return false
	}
	if contentSeq == cur.LastContentSeq && cur.LastContentSeq > 0 && contentHash != cur.LastContentHash {
		return false
	}
	if initialBaseline || userSeq > cur.LastContentSeq {
		if cur.LastContentSeq > cur.LastReadSeq {
			return false
		}
	}
	return true
}

// SyncSessionBaselineOrUpdate atomically updates persisted content/user cursors
// and returns (state, hasNewAssistantContent, err).
func (s *StateStore) SyncSessionBaselineOrUpdate(
	agentType, sessionID string,
	latestAssistantSeq int64,
	latestAssistantMarkdown string,
	latestUserSeq int64,
	initialBaseline bool,
	parserVersion int,
) (SessionState, bool, error) {
	trimmed := strings.TrimSpace(latestAssistantMarkdown)
	contentHash := ""
	contentSeq := int64(0)
	if trimmed != "" && latestAssistantSeq > 0 {
		sum := sha256.Sum256([]byte(trimmed))
		contentHash = hex.EncodeToString(sum[:])
		contentSeq = latestAssistantSeq
	}
	if latestUserSeq < 0 {
		latestUserSeq = 0
	}
	if parserVersion < 0 {
		parserVersion = 0
	}

	k := stateKey{agentType: agentType, sessionID: sessionID}
	s.cacheMu.RLock()
	cachedCur, cachedOK := s.cache[k]
	s.cacheMu.RUnlock()
	if cachedOK && evalSyncNoOp(cachedCur, contentSeq, contentHash, latestUserSeq, initialBaseline, parserVersion) {
		return cachedCur, false, nil
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	s.cacheMu.RLock()
	cachedCur, cachedOK = s.cache[k]
	s.cacheMu.RUnlock()
	if cachedOK && evalSyncNoOp(cachedCur, contentSeq, contentHash, latestUserSeq, initialBaseline, parserVersion) {
		return cachedCur, false, nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return SessionState{}, false, err
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := getSessionState(tx, agentType, sessionID)
	if err != nil {
		return SessionState{}, false, err
	}
	now := time.Now().Unix()

	if cur == nil {
		readSeq := int64(0)
		if initialBaseline || latestUserSeq > contentSeq {
			readSeq = contentSeq
		}
		st := SessionState{
			AgentType:       agentType,
			SessionID:       sessionID,
			LastContentSeq:  contentSeq,
			LastContentHash: contentHash,
			LastUserSeq:     latestUserSeq,
			LastReadSeq:     readSeq,
			LastOrigin:      "local",
			ParserVersion:   parserVersion,
		}
		if _, err := tx.Exec(
			`INSERT INTO session_state (agent_type, session_id, last_content_seq, last_content_hash, last_user_seq, last_read_seq, watched, last_origin, parser_version, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 0, 'local', ?, ?)`,
			st.AgentType, st.SessionID, st.LastContentSeq, st.LastContentHash, st.LastUserSeq, st.LastReadSeq, st.ParserVersion, now,
		); err != nil {
			return SessionState{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return SessionState{}, false, err
		}
		s.putCache(st)
		hasNewAssistant := !initialBaseline && contentSeq > 0 && latestUserSeq <= contentSeq
		return st, hasNewAssistant, nil
	}

	hasSyncedCursors := cur.LastContentSeq > 0 || cur.LastUserSeq > 0 || cur.LastReadSeq > 0
	rebaseline := (cur.ParserVersion < parserVersion && hasSyncedCursors) ||
		(cur.ParserVersion == parserVersion && initialBaseline && contentSeq < cur.LastContentSeq && latestUserSeq <= cur.LastUserSeq)
	if rebaseline {
		wasCaughtUp := cur.LastReadSeq >= cur.LastContentSeq || cur.LastUserSeq > cur.LastContentSeq
		cur.LastContentSeq = contentSeq
		cur.LastContentHash = contentHash
		cur.LastUserSeq = latestUserSeq
		cur.ParserVersion = parserVersion
		if wasCaughtUp || cur.LastUserSeq > cur.LastContentSeq || cur.LastContentSeq == 0 {
			cur.LastReadSeq = cur.LastContentSeq
		} else {
			cur.LastReadSeq = cur.LastContentSeq - 1
		}
		if _, err := tx.Exec(
			`UPDATE session_state SET last_content_seq = ?, last_content_hash = ?, last_user_seq = ?, last_read_seq = ?, parser_version = ?, updated_at = ?
			 WHERE agent_type = ? AND session_id = ?`,
			cur.LastContentSeq, cur.LastContentHash, cur.LastUserSeq, cur.LastReadSeq, cur.ParserVersion, now, agentType, sessionID,
		); err != nil {
			return SessionState{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return SessionState{}, false, err
		}
		s.putCache(*cur)
		return *cur, false, nil
	}

	dirty := false
	if cur.ParserVersion < parserVersion {
		cur.ParserVersion = parserVersion
		dirty = true
	}
	prevUserSeq := cur.LastUserSeq
	prevContentSeq := cur.LastContentSeq

	if latestUserSeq > cur.LastUserSeq {
		if prevContentSeq > cur.LastReadSeq {
			cur.LastReadSeq = prevContentSeq
		}
		cur.LastUserSeq = latestUserSeq
		dirty = true
	}

	// Strict "No Change = No Update": advance content cursor only on new, non-empty Markdown
	// that either differs from the previous content or follows a new user turn.
	// Also detect in-place content growth at the same seq (e.g. kimi-code coalescing multiple
	// content.part chunks under one stepUuid) so newly appended final paragraphs are never dropped.
	hasNewAssistant := false
	if contentSeq > cur.LastContentSeq && (contentHash != cur.LastContentHash || latestUserSeq > prevUserSeq || cur.LastUserSeq > prevContentSeq) {
		cur.LastContentSeq = contentSeq
		cur.LastContentHash = contentHash
		hasNewAssistant = true
		dirty = true
	} else if contentSeq == cur.LastContentSeq && cur.LastContentSeq > 0 && contentHash != cur.LastContentHash {
		cur.LastContentHash = contentHash
		if cur.LastReadSeq >= cur.LastContentSeq {
			cur.LastReadSeq = cur.LastContentSeq - 1
		}
		hasNewAssistant = true
		dirty = true
	}

	// Baseline & Rule 1:
	// - initialBaseline suppresses startup notification spam even for existing rows that progressed while stopped.
	// - If the latest user turn occurred after the latest assistant content, all assistant content was already seen.
	if initialBaseline || cur.LastUserSeq > cur.LastContentSeq {
		if cur.LastContentSeq > cur.LastReadSeq {
			cur.LastReadSeq = cur.LastContentSeq
			dirty = true
		}
		hasNewAssistant = false
	}

	if dirty {
		if _, err := tx.Exec(
			`UPDATE session_state SET last_content_seq = ?, last_content_hash = ?, last_user_seq = ?, last_read_seq = ?, parser_version = ?, updated_at = ?
			 WHERE agent_type = ? AND session_id = ?`,
			cur.LastContentSeq, cur.LastContentHash, cur.LastUserSeq, cur.LastReadSeq, cur.ParserVersion, now, agentType, sessionID,
		); err != nil {
			return SessionState{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return SessionState{}, false, err
		}
		s.putCache(*cur)
	} else {
		s.putCache(*cur)
	}
	return *cur, hasNewAssistant, nil
}

// MarkRead advances last_read_seq monotonically to at least seq, upserting the session row if needed.
func (s *StateStore) MarkRead(agentType, sessionID string, seq int64) error {
	if seq < 0 {
		seq = 0
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, last_read_seq, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			last_read_seq = MAX(session_state.last_read_seq, excluded.last_read_seq),
			updated_at = excluded.updated_at`,
		agentType, sessionID, seq, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// SetWatched toggles the watched flag for a session, upserting the session row if needed.
func (s *StateStore) SetWatched(agentType, sessionID string, watched bool) error {
	w := 0
	if watched {
		w = 1
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, watched, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			watched = excluded.watched,
			updated_at = excluded.updated_at`,
		agentType, sessionID, w, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// SetPinned toggles the pinned (resident dashboard) flag for a session, upserting the session row if needed.
func (s *StateStore) SetPinned(agentType, sessionID string, pinned bool) error {
	p := 0
	if pinned {
		p = 1
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, pinned, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			pinned = excluded.pinned,
			updated_at = excluded.updated_at`,
		agentType, sessionID, p, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// SetCustomTitle persists or clears (when empty) an Owner-defined custom title for a session,
// upserting the session_state row without overwriting pinned, watched, or cursor columns.
func (s *StateStore) SetCustomTitle(agentType, sessionID, customTitle string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, custom_title, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			custom_title = excluded.custom_title,
			updated_at = excluded.updated_at`,
		agentType, sessionID, customTitle, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// DismissError advances dismissed_error_at monotonically to at least dismissedAt,
// upserting the session row if needed.
func (s *StateStore) DismissError(agentType, sessionID string, dismissedAt int64) error {
	now := time.Now().Unix()
	if dismissedAt <= 0 {
		dismissedAt = now
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, dismissed_error_at, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			dismissed_error_at = MAX(session_state.dismissed_error_at, excluded.dismissed_error_at),
			updated_at = excluded.updated_at`,
		agentType, sessionID, dismissedAt, now,
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// MarkRemoteOrigin sets last_origin to "remote" or "local", upserting the session row if needed.
// Setting remote=true also latches ever_remote=1 monotonically so Hydra-initiated sessions stay classified as human.
func (s *StateStore) MarkRemoteOrigin(agentType, sessionID string, remote bool) error {
	origin := "local"
	everRemote := 0
	if remote {
		origin = "remote"
		everRemote = 1
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, last_origin, ever_remote, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			last_origin = excluded.last_origin,
			ever_remote = MAX(session_state.ever_remote, excluded.ever_remote),
			updated_at = excluded.updated_at`,
		agentType, sessionID, origin, everRemote, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// MarkCreatedRemotely latches created_remotely=1 and ever_remote=1 for a session spawned via CreateSession.
func (s *StateStore) MarkCreatedRemotely(agentType, sessionID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, last_origin, ever_remote, created_remotely, updated_at)
		 VALUES (?, ?, 'remote', 1, 1, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			last_origin = 'remote',
			ever_remote = 1,
			created_remotely = 1,
			updated_at = excluded.updated_at`,
		agentType, sessionID, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// SetSessionConfig persists non-nil session runtime configuration fields (permission_mode, model, effort, agent_mode).
func (s *StateStore) SetSessionConfig(agentType, sessionID string, permMode, model, effort, agentMode *string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := getSessionState(tx, agentType, sessionID)
	if err != nil {
		return err
	}
	now := time.Now().Unix()
	var p, m, e, am string
	if cur != nil {
		p, m, e, am = cur.PermissionMode, cur.Model, cur.Effort, cur.AgentMode
	}
	if permMode != nil {
		p = strings.TrimSpace(*permMode)
	}
	if model != nil {
		m = strings.TrimSpace(*model)
	}
	if effort != nil {
		e = strings.TrimSpace(*effort)
	}
	if agentMode != nil {
		am = strings.TrimSpace(*agentMode)
	}
	if _, err := tx.Exec(
		`INSERT INTO session_state (agent_type, session_id, permission_mode, model, effort, agent_mode, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			permission_mode = excluded.permission_mode,
			model = excluded.model,
			effort = excluded.effort,
			agent_mode = excluded.agent_mode,
			updated_at = excluded.updated_at`,
		agentType, sessionID, p, m, e, am, now,
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.reloadCacheKeyLocked(agentType, sessionID)
	return nil
}

// SetNativeTakeover records that (agentType, sessionID) was explicitly taken over by the native runtime
// from local_tmux paneID (or "*" when taken over without a pane), preventing watcher scans from flipping
// control_mode back to local_tmux for that pane.
func (s *StateStore) SetNativeTakeover(agentType, sessionID, paneID string) error {
	paneID = strings.TrimSpace(paneID)
	if paneID == "" {
		paneID = "*"
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, last_origin, ever_remote, native_takeover_pane_id, updated_at)
		 VALUES (?, ?, 'remote', 1, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			last_origin = 'remote',
			ever_remote = 1,
			native_takeover_pane_id = excluded.native_takeover_pane_id,
			updated_at = excluded.updated_at`,
		agentType, sessionID, paneID, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// ResetCursorsAfterRewind resets persisted seq/hash/read cursors to match a natively reverted transcript.
func (s *StateStore) ResetCursorsAfterRewind(agentType, sessionID string, lastContentSeq int64, lastContentMarkdown string, lastUserSeq int64) error {
	if lastContentSeq < 0 {
		lastContentSeq = 0
	}
	if lastUserSeq < 0 {
		lastUserSeq = 0
	}
	trimmed := strings.TrimSpace(lastContentMarkdown)
	contentHash := ""
	if trimmed != "" && lastContentSeq > 0 {
		sum := sha256.Sum256([]byte(trimmed))
		contentHash = hex.EncodeToString(sum[:])
	} else {
		lastContentSeq = 0
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, last_content_seq, last_content_hash, last_user_seq, last_read_seq, pending_rewind_before_seq, pending_rewind_prompt, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, 0, '', ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			last_content_seq = excluded.last_content_seq,
			last_content_hash = excluded.last_content_hash,
			last_user_seq = excluded.last_user_seq,
			last_read_seq = excluded.last_read_seq,
			pending_rewind_before_seq = 0,
			pending_rewind_prompt = '',
			updated_at = excluded.updated_at`,
		agentType, sessionID, lastContentSeq, contentHash, lastUserSeq, lastContentSeq, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// SetPendingRewind records or clears an ACP lazy-rebind truncation point and saved prompt draft.
func (s *StateStore) SetPendingRewind(agentType, sessionID string, beforeSeq int64, prompt string) error {
	if beforeSeq <= 0 {
		beforeSeq = 0
		prompt = ""
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, pending_rewind_before_seq, pending_rewind_prompt, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			pending_rewind_before_seq = excluded.pending_rewind_before_seq,
			pending_rewind_prompt = excluded.pending_rewind_prompt,
			updated_at = excluded.updated_at`,
		agentType, sessionID, beforeSeq, prompt, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// MarkSuperseded hides oldSessionID from ListSessions and records the replacement session ID.
func (s *StateStore) MarkSuperseded(agentType, oldSessionID, newSessionID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (agent_type, session_id, hidden, superseded_by, pending_rewind_before_seq, pending_rewind_prompt, pending_context_seed, updated_at)
		 VALUES (?, ?, 1, ?, 0, '', 0, ?)
		 ON CONFLICT(agent_type, session_id) DO UPDATE SET
			hidden = 1,
			superseded_by = excluded.superseded_by,
			pending_rewind_before_seq = 0,
			pending_rewind_prompt = '',
			pending_context_seed = 0,
			updated_at = excluded.updated_at`,
		agentType, oldSessionID, strings.TrimSpace(newSessionID), time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, oldSessionID)
	}
	return err
}

// SaveReboundSession initializes a newly created replacement or forked session with inherited metadata and history prefix.
func (s *StateStore) SaveReboundSession(st SessionState) error {
	watched, pinned, everRemote, createdRemotely, hidden, pendingSeed := 0, 0, 0, 0, 0, 0
	if st.Watched {
		watched = 1
	}
	if st.Pinned {
		pinned = 1
	}
	if st.EverRemote {
		everRemote = 1
	}
	if st.CreatedRemotely {
		createdRemotely = 1
	}
	if st.Hidden {
		hidden = 1
	}
	if st.PendingContextSeed {
		pendingSeed = 1
	}
	origin := strings.TrimSpace(st.LastOrigin)
	if origin == "" {
		origin = "remote"
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO session_state (
			agent_type, session_id, last_content_seq, last_content_hash, last_user_seq, last_read_seq,
			watched, pinned, ever_remote, created_remotely, last_origin,
			permission_mode, model, effort, agent_mode, native_takeover_pane_id,
			hidden, superseded_by, pending_rewind_before_seq, pending_rewind_prompt,
			history_prefix_json, pending_context_seed, seeded_project_path, seeded_title, dismissed_error_at, parser_version, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(agent_type, session_id) DO UPDATE SET
			last_content_seq = excluded.last_content_seq,
			last_content_hash = excluded.last_content_hash,
			last_user_seq = excluded.last_user_seq,
			last_read_seq = excluded.last_read_seq,
			watched = excluded.watched,
			pinned = excluded.pinned,
			ever_remote = MAX(session_state.ever_remote, excluded.ever_remote),
			created_remotely = MAX(session_state.created_remotely, excluded.created_remotely),
			last_origin = excluded.last_origin,
			permission_mode = excluded.permission_mode,
			model = excluded.model,
			effort = excluded.effort,
			agent_mode = excluded.agent_mode,
			hidden = excluded.hidden,
			superseded_by = excluded.superseded_by,
			pending_rewind_before_seq = excluded.pending_rewind_before_seq,
			pending_rewind_prompt = excluded.pending_rewind_prompt,
			history_prefix_json = excluded.history_prefix_json,
			pending_context_seed = excluded.pending_context_seed,
			seeded_project_path = excluded.seeded_project_path,
			seeded_title = excluded.seeded_title,
			dismissed_error_at = MAX(session_state.dismissed_error_at, excluded.dismissed_error_at),
			parser_version = MAX(session_state.parser_version, excluded.parser_version),
			updated_at = excluded.updated_at`,
		st.AgentType, st.SessionID, st.LastContentSeq, st.LastContentHash, st.LastUserSeq, st.LastReadSeq,
		watched, pinned, everRemote, createdRemotely, origin,
		st.PermissionMode, st.Model, st.Effort, st.AgentMode, st.NativeTakeoverPaneID,
		hidden, st.SupersededBy, st.PendingRewindBeforeSeq, st.PendingRewindPrompt,
		st.HistoryPrefixJSON, pendingSeed, st.SeededProjectPath, st.SeededTitle, st.DismissedErrorAt, st.ParserVersion, time.Now().Unix(),
	)
	if err == nil {
		s.reloadCacheKeyLocked(st.AgentType, st.SessionID)
	}
	return err
}

// ClearPendingContextSeed clears pending_context_seed after the first prompt is dispatched on a mid-history ACP fork.
func (s *StateStore) ClearPendingContextSeed(agentType, sessionID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(
		`UPDATE session_state SET pending_context_seed = 0, updated_at = ? WHERE agent_type = ? AND session_id = ?`,
		time.Now().Unix(), agentType, sessionID,
	)
	if err == nil {
		s.reloadCacheKeyLocked(agentType, sessionID)
	}
	return err
}

// ListSeededSessions returns all non-hidden sessions awaiting their first prompt (e.g. newly created ACP mid-history forks).
func (s *StateStore) ListSeededSessions() ([]SessionState, error) {
	rows, err := s.db.Query(
		`SELECT agent_type, session_id, last_content_seq, last_content_hash, last_user_seq, last_read_seq,
		        watched, pinned, ever_remote, created_remotely, last_origin,
		        permission_mode, model, effort, agent_mode, native_takeover_pane_id,
		        hidden, superseded_by, pending_rewind_before_seq, pending_rewind_prompt,
		        history_prefix_json, pending_context_seed, seeded_project_path, seeded_title,
		        dismissed_error_at, parser_version
		 FROM session_state WHERE hidden = 0 AND pending_context_seed = 1`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SessionState
	for rows.Next() {
		var st SessionState
		var watched, pinned, everRemote, createdRemotely, hidden, pendingSeed int
		if err := rows.Scan(
			&st.AgentType, &st.SessionID, &st.LastContentSeq, &st.LastContentHash, &st.LastUserSeq, &st.LastReadSeq,
			&watched, &pinned, &everRemote, &createdRemotely, &st.LastOrigin,
			&st.PermissionMode, &st.Model, &st.Effort, &st.AgentMode, &st.NativeTakeoverPaneID,
			&hidden, &st.SupersededBy, &st.PendingRewindBeforeSeq, &st.PendingRewindPrompt,
			&st.HistoryPrefixJSON, &pendingSeed, &st.SeededProjectPath, &st.SeededTitle,
			&st.DismissedErrorAt, &st.ParserVersion,
		); err != nil {
			return nil, err
		}
		st.Watched = watched != 0
		st.Pinned = pinned != 0
		st.EverRemote = everRemote != 0
		st.CreatedRemotely = createdRemotely != 0
		st.Hidden = hidden != 0
		st.PendingContextSeed = pendingSeed != 0
		out = append(out, st)
	}
	return out, rows.Err()
}

// DeleteSessionState removes a session_state row (used to clean up an uncommitted replacement session on send failure).
func (s *StateStore) DeleteSessionState(agentType, sessionID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Exec(`DELETE FROM session_state WHERE agent_type = ? AND session_id = ?`, agentType, sessionID)
	if err == nil {
		s.deleteCache(agentType, sessionID)
	}
	return err
}
