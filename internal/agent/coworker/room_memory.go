package coworker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	workroomMemoryFile     = "ROOM_MEMORY.md"
	workroomMemoryPrevFile = "ROOM_MEMORY.md.prev"
)

// roomMemoryPathsLocked validates roomID, verifies no symlink escape in workrooms/<roomID>,
// and returns (roomDir, memPath, prevPath). When createDir is true, ensures 0700 dirs exist.
func (m *Manager) roomMemoryPathsLocked(roomID string, createDir bool) (string, string, string, error) {
	if err := ValidateRoomID(roomID); err != nil {
		return "", "", "", err
	}
	if strings.TrimSpace(m.globalDir) == "" {
		return "", "", "", fmt.Errorf("%w: coworker global directory is not configured", ErrInvalidInput)
	}
	workroomsRoot := filepath.Join(m.globalDir, "workrooms")
	if info, err := os.Lstat(workroomsRoot); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", "", fmt.Errorf("%w: workrooms directory must not be a symlink", ErrInvalidInput)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", "", "", fmt.Errorf("stat workrooms dir: %w", err)
	}
	if createDir {
		if err := os.MkdirAll(workroomsRoot, 0o700); err != nil {
			return "", "", "", fmt.Errorf("create workrooms dir: %w", err)
		}
	}

	roomDir := filepath.Join(workroomsRoot, roomID)
	if err := ensureContainedPath(workroomsRoot, roomDir); err != nil {
		return "", "", "", err
	}
	if info, err := os.Lstat(roomDir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", "", fmt.Errorf("%w: workroom directory must not be a symlink", ErrInvalidInput)
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if createDir {
			if err := os.MkdirAll(roomDir, 0o700); err != nil {
				return "", "", "", fmt.Errorf("create workroom memory dir: %w", err)
			}
		}
	} else {
		return "", "", "", fmt.Errorf("stat workroom dir: %w", err)
	}

	memPath := filepath.Join(roomDir, workroomMemoryFile)
	prevPath := filepath.Join(roomDir, workroomMemoryPrevFile)
	for _, p := range []string{memPath, prevPath} {
		if err := ensureContainedPath(roomDir, p); err != nil {
			return "", "", "", err
		}
		if info, lerr := os.Lstat(p); lerr == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				return "", "", "", fmt.Errorf("%w: symlink or non-regular file not permitted at %s", ErrInvalidInput, filepath.Base(p))
			}
		} else if !errors.Is(lerr, os.ErrNotExist) {
			return "", "", "", fmt.Errorf("lstat %s: %w", filepath.Base(p), lerr)
		}
	}
	return roomDir, memPath, prevPath, nil
}

// ReadRoomMemory safely reads <globalDir>/workrooms/<roomID>/ROOM_MEMORY.md (returning "" if absent).
func (m *Manager) ReadRoomMemory(roomID string) (string, error) {
	m.roomMemMu.Lock()
	defer m.roomMemMu.Unlock()
	return m.readRoomMemoryLocked(roomID)
}

func (m *Manager) readRoomMemoryLocked(roomID string) (string, error) {
	_, memPath, _, err := m.roomMemoryPathsLocked(roomID, false)
	if err != nil {
		return "", err
	}
	b, err := os.ReadFile(memPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", fmt.Errorf("read %s: %w", workroomMemoryFile, err)
	}
	return string(b), nil
}

// CleanupRoomMemoryDir safely removes <globalDir>/workrooms/<roomID> when a room is deleted.
func (m *Manager) CleanupRoomMemoryDir(roomID string) {
	m.roomMemMu.Lock()
	defer m.roomMemMu.Unlock()
	if err := ValidateRoomID(roomID); err != nil || strings.TrimSpace(m.globalDir) == "" {
		return
	}
	workroomsRoot := filepath.Join(m.globalDir, "workrooms")
	roomDir := filepath.Join(workroomsRoot, roomID)
	if err := ensureContainedPath(workroomsRoot, roomDir); err != nil {
		return
	}
	if info, err := os.Lstat(roomDir); err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return
	}
	_ = os.RemoveAll(roomDir)
}

func buildRoomMemoryResult(content string) CoworkerMemoryResult {
	return CoworkerMemoryResult{
		OK:                true,
		MemoryMD:          content,
		SHA256:            MemoryHash(content),
		Bytes:             len(content),
		LimitBytes:        MaxMemoryFileBytes,
		InlineBudgetBytes: MaxInlineRoomMemoryBytes,
	}
}

func appendMarkdownEntry(existing, trimmedEntry string) string {
	if strings.TrimSpace(existing) == "" {
		return trimmedEntry + "\n"
	}
	sep := "\n"
	if !strings.HasSuffix(existing, "\n") {
		sep = "\n\n"
	} else if !strings.HasSuffix(existing, "\n\n") {
		sep = "\n"
	} else {
		sep = ""
	}
	return existing + sep + trimmedEntry + "\n"
}

func normalizeMemoryContent(raw string) string {
	if strings.TrimSpace(raw) != "" && !strings.HasSuffix(raw, "\n") {
		return raw + "\n"
	}
	return raw
}

// recordMemoryRevisionWithBaseline records a local revision snapshot for a coworker or
// workroom memory target. On the very first mutation for a target (0 existing revisions),
// it seeds a "baseline" snapshot of oldContent first so the Owner can immediately restore
// to the pre-mutation state via RollbackMemoryRevision.
func (m *Manager) recordMemoryRevisionWithBaseline(targetType, scopeRoot, coworkerID, roomID, actor, action, oldContent, newContent string) {
	if m.store == nil {
		return
	}
	existing, err := m.store.ListMemoryRevisions(targetType, scopeRoot, coworkerID, roomID, 1)
	if err == nil && len(existing) == 0 {
		_, _ = m.store.RecordMemoryRevision(protocol.MemoryRevision{
			TargetType:  targetType,
			ScopeRoot:   scopeRoot,
			CoworkerID:  coworkerID,
			RoomID:      roomID,
			Actor:       "system",
			Action:      "baseline",
			DiffSummary: fmt.Sprintf("initial snapshot (%d B)", len(oldContent)),
			ContentMD:   oldContent,
			SHA256:      MemoryHash(oldContent),
		})
	}
	_, _ = m.store.RecordMemoryRevision(protocol.MemoryRevision{
		TargetType:  targetType,
		ScopeRoot:   scopeRoot,
		CoworkerID:  coworkerID,
		RoomID:      roomID,
		Actor:       actor,
		Action:      action,
		DiffSummary: BuildMemoryDiffSummary(action, oldContent, newContent),
		ContentMD:   newContent,
		SHA256:      MemoryHash(newContent),
	})
}

// CoworkerRoomMemoryOp executes "show", "append", or atomic CAS "edit"/"replace" on L1 ROOM_MEMORY.md,
// enforcing read-only mode, active/completed room state, secret scanning, size caps, shared
// per-member write rate quotas, symlink containment, and local 20-revision snapshots.
func (m *Manager) CoworkerRoomMemoryOp(roomID, coworkerID string, in CoworkerMemoryInput) (CoworkerMemoryResult, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return CoworkerMemoryResult{}, err
	}
	if _, err := m.store.GetWorkroomMember(roomID, coworkerID); err != nil {
		return CoworkerMemoryResult{}, err
	}

	action := strings.ToLower(strings.TrimSpace(in.Action))
	if action == "" || action == "show" {
		mem, err := m.ReadRoomMemory(room.ID)
		if err != nil {
			return CoworkerMemoryResult{}, err
		}
		return buildRoomMemoryResult(mem), nil
	}

	if action != "append" && action != "edit" && action != "replace" {
		return CoworkerMemoryResult{}, fmt.Errorf("%w: unsupported room-memory action %q (want show, append, edit, or replace)", ErrInvalidInput, in.Action)
	}
	if m.isReadOnly() {
		return CoworkerMemoryResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if room.Status == WorkroomStatusArchived || room.Status == WorkroomStatusPaused {
		return CoworkerMemoryResult{}, fmt.Errorf("%w: workroom %q is %s; room memory writes are disabled", ErrConflict, roomID, room.Status)
	}

	roomToken, _ := m.store.GetWorkroomToken(roomID)
	derivedToken := ""
	if strings.TrimSpace(roomToken) != "" {
		derivedToken = DeriveMemberToken(roomToken, coworkerID)
	}

	switch action {
	case "append":
		trimmed := strings.TrimSpace(in.Entry)
		if trimmed == "" {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: room-memory append entry is required", ErrInvalidInput)
		}
		if len(trimmed) > MaxMemoryAppendBytes {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: room-memory append entry exceeds maximum size (%d > %d bytes)", ErrInvalidInput, len(trimmed), MaxMemoryAppendBytes)
		}
		if err := ValidateMemoryContent(trimmed, roomToken, derivedToken); err != nil {
			return CoworkerMemoryResult{}, err
		}
		refund, err := m.reserveMemoryWriteQuota(roomID, coworkerID)
		if err != nil {
			return CoworkerMemoryResult{}, err
		}

		m.roomMemMu.Lock()
		_, memPath, _, err := m.roomMemoryPathsLocked(roomID, true)
		if err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, err
		}
		existing, err := m.readRoomMemoryLocked(roomID)
		if err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, err
		}
		next := appendMarkdownEntry(existing, trimmed)
		if len(next) > MaxMemoryFileBytes {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, fmt.Errorf("%w: ROOM_MEMORY.md would exceed maximum disk size (%d > %d bytes); compact with 'hydra coworker room-memory edit' first", ErrInvalidInput, len(next), MaxMemoryFileBytes)
		}
		if err := atomicWriteFile(memPath, []byte(next), 0o600); err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, err
		}
		m.roomMemMu.Unlock()

		m.recordMemoryRevisionWithBaseline(MemoryTargetWorkroom, "", "", roomID, "@"+coworkerID, "append", existing, next)
		return buildRoomMemoryResult(next), nil

	case "edit", "replace":
		expectedHash := strings.ToLower(strings.TrimSpace(in.ExpectedHash))
		if expectedHash == "" {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: expected_hash is required for room-memory %s", ErrInvalidInput, action)
		}
		normalized := normalizeMemoryContent(in.Content)
		if len(normalized) > MaxMemoryFileBytes {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: ROOM_MEMORY.md exceeds maximum disk size (%d > %d bytes)", ErrInvalidInput, len(normalized), MaxMemoryFileBytes)
		}
		if err := ValidateMemoryContent(normalized, roomToken, derivedToken); err != nil {
			return CoworkerMemoryResult{}, err
		}
		refund, err := m.reserveMemoryWriteQuota(roomID, coworkerID)
		if err != nil {
			return CoworkerMemoryResult{}, err
		}

		m.roomMemMu.Lock()
		_, memPath, prevPath, err := m.roomMemoryPathsLocked(roomID, true)
		if err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, err
		}
		existing, err := m.readRoomMemoryLocked(roomID)
		if err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, err
		}
		curHash := MemoryHash(existing)
		if expectedHash != curHash {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, fmt.Errorf("%w: ROOM_MEMORY.md sha256 mismatch (expected %s, current %s); run 'hydra coworker room-memory show' and retry", ErrConflict, expectedHash, curHash)
		}
		if strings.TrimSpace(existing) != "" && strings.TrimSpace(normalized) == "" {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, fmt.Errorf("%w: refusing to replace non-empty ROOM_MEMORY.md with empty content", ErrInvalidInput)
		}
		if err := atomicWriteFile(prevPath, []byte(existing), 0o600); err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, fmt.Errorf("backup %s: %w", workroomMemoryPrevFile, err)
		}
		if err := atomicWriteFile(memPath, []byte(normalized), 0o600); err != nil {
			m.roomMemMu.Unlock()
			refund()
			return CoworkerMemoryResult{}, err
		}
		m.roomMemMu.Unlock()

		m.recordMemoryRevisionWithBaseline(MemoryTargetWorkroom, "", "", roomID, "@"+coworkerID, action, existing, normalized)
		return buildRoomMemoryResult(normalized), nil
	}

	return CoworkerMemoryResult{}, fmt.Errorf("%w: unsupported room-memory action %q", ErrInvalidInput, in.Action)
}

// --- Owner RPC Service Methods for Room Memory, L2 Candidates & Revision Rollback ---

func (m *Manager) GetWorkroomMemory(_ context.Context, req protocol.GetWorkroomMemoryRequest) (*protocol.GetWorkroomMemoryResponse, error) {
	roomID := strings.TrimSpace(req.RoomID)
	if _, err := m.store.GetWorkroom(roomID); err != nil {
		return nil, err
	}
	content, err := m.ReadRoomMemory(roomID)
	if err != nil {
		return nil, err
	}
	return &protocol.GetWorkroomMemoryResponse{
		RoomID:            roomID,
		ContentMD:         content,
		SHA256:            MemoryHash(content),
		Bytes:             len(content),
		LimitBytes:        MaxMemoryFileBytes,
		InlineBudgetBytes: MaxInlineRoomMemoryBytes,
	}, nil
}

func (m *Manager) UpdateWorkroomMemory(_ context.Context, req protocol.UpdateWorkroomMemoryRequest) (*protocol.UpdateWorkroomMemoryResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(req.RoomID)
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return nil, err
	}
	if room.Status == WorkroomStatusArchived {
		return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, roomID)
	}

	normalized := normalizeMemoryContent(req.ContentMD)
	if len(normalized) > MaxMemoryFileBytes {
		return nil, fmt.Errorf("%w: ROOM_MEMORY.md exceeds maximum disk size (%d > %d bytes)", ErrInvalidInput, len(normalized), MaxMemoryFileBytes)
	}
	expectedHash := strings.ToLower(strings.TrimSpace(req.ExpectedHash))

	m.roomMemMu.Lock()
	_, memPath, prevPath, err := m.roomMemoryPathsLocked(roomID, true)
	if err != nil {
		m.roomMemMu.Unlock()
		return nil, err
	}
	existing, err := m.readRoomMemoryLocked(roomID)
	if err != nil {
		m.roomMemMu.Unlock()
		return nil, err
	}
	curHash := MemoryHash(existing)
	if expectedHash != "" && expectedHash != curHash {
		m.roomMemMu.Unlock()
		return nil, fmt.Errorf("%w: ROOM_MEMORY.md sha256 mismatch (expected %s, current %s); reload and retry", ErrConflict, expectedHash, curHash)
	}
	if err := atomicWriteFile(prevPath, []byte(existing), 0o600); err != nil {
		m.roomMemMu.Unlock()
		return nil, fmt.Errorf("backup %s: %w", workroomMemoryPrevFile, err)
	}
	if err := atomicWriteFile(memPath, []byte(normalized), 0o600); err != nil {
		m.roomMemMu.Unlock()
		return nil, err
	}
	m.roomMemMu.Unlock()

	newHash := MemoryHash(normalized)
	if normalized != existing {
		m.recordMemoryRevisionWithBaseline(MemoryTargetWorkroom, "", "", roomID, "owner", "owner_edit", existing, normalized)
	}
	return &protocol.UpdateWorkroomMemoryResponse{
		OK:                true,
		RoomID:            roomID,
		ContentMD:         normalized,
		SHA256:            newHash,
		Bytes:             len(normalized),
		LimitBytes:        MaxMemoryFileBytes,
		InlineBudgetBytes: MaxInlineRoomMemoryBytes,
	}, nil
}

func (m *Manager) ListMemoryCandidates(_ context.Context, req protocol.ListMemoryCandidatesRequest) (*protocol.ListMemoryCandidatesResponse, error) {
	items, err := m.store.ListMemoryCandidates(req.ScopeRoot, req.CoworkerID, req.RoomID, req.Status)
	if err != nil {
		return nil, err
	}
	if items == nil {
		items = []protocol.MemoryCandidate{}
	}
	return &protocol.ListMemoryCandidatesResponse{Candidates: items}, nil
}

func (m *Manager) PromoteMemoryCandidate(_ context.Context, req protocol.PromoteMemoryCandidateRequest) (*protocol.PromoteMemoryCandidateResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	cand, err := m.store.GetMemoryCandidate(req.CandidateID)
	if err != nil {
		return nil, err
	}
	if cand.Status != MemoryCandidateStatusPending {
		return nil, fmt.Errorf("%w: candidate %d is already %s", ErrConflict, cand.ID, cand.Status)
	}
	if ContainsPinnedMarker(cand.EntryMD) {
		return nil, fmt.Errorf("%w: candidate may not contain Owner pinned rules markers", ErrInvalidInput)
	}
	roomToken, _ := m.store.GetWorkroomToken(cand.RoomID)
	derivedToken := ""
	if strings.TrimSpace(roomToken) != "" {
		derivedToken = DeriveMemberToken(roomToken, cand.CoworkerID)
	}
	if err := ValidateMemoryContent(cand.EntryMD, roomToken, derivedToken); err != nil {
		return nil, err
	}

	// Atomically claim candidate before writing MEMORY.md to prevent concurrent double-promote.
	promoted, err := m.store.TransitionMemoryCandidateStatus(cand.ID, MemoryCandidateStatusPending, MemoryCandidateStatusPromoted)
	if err != nil {
		return nil, err
	}

	oldMem, updatedMem, err := m.roster.AppendMemoryWithPrev(cand.ScopeRoot, cand.CoworkerID, cand.EntryMD)
	if err != nil {
		// Roll back candidate status on disk write failure (e.g., 32 KiB limit reached).
		_, _ = m.store.TransitionMemoryCandidateStatus(cand.ID, MemoryCandidateStatusPromoted, MemoryCandidateStatusPending)
		return nil, err
	}

	newHash := MemoryHash(updatedMem)
	m.recordMemoryRevisionWithBaseline(MemoryTargetCoworker, cand.ScopeRoot, cand.CoworkerID, "", "owner", "promote", oldMem, updatedMem)
	m.emitRosterUpdated(cand.ScopeRoot)

	return &protocol.PromoteMemoryCandidateResponse{
		OK:        true,
		Candidate: promoted,
		MemoryMD:  updatedMem,
		SHA256:    newHash,
	}, nil
}

func (m *Manager) DismissMemoryCandidate(_ context.Context, req protocol.DismissMemoryCandidateRequest) (*protocol.DismissMemoryCandidateResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	dismissed, err := m.store.TransitionMemoryCandidateStatus(req.CandidateID, MemoryCandidateStatusPending, MemoryCandidateStatusDismissed)
	if err != nil {
		return nil, err
	}
	m.emitRosterUpdated(dismissed.ScopeRoot)
	return &protocol.DismissMemoryCandidateResponse{
		OK:        true,
		Candidate: dismissed,
	}, nil
}

func (m *Manager) ListMemoryRevisions(_ context.Context, req protocol.ListMemoryRevisionsRequest) (*protocol.ListMemoryRevisionsResponse, error) {
	items, err := m.store.ListMemoryRevisions(req.TargetType, req.ScopeRoot, req.CoworkerID, req.RoomID, req.Limit)
	if err != nil {
		return nil, err
	}
	if items == nil {
		items = []protocol.MemoryRevision{}
	}
	return &protocol.ListMemoryRevisionsResponse{Revisions: items}, nil
}

func (m *Manager) RollbackMemoryRevision(_ context.Context, req protocol.RollbackMemoryRevisionRequest) (*protocol.RollbackMemoryRevisionResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	rev, err := m.store.GetMemoryRevision(req.RevisionID)
	if err != nil {
		return nil, err
	}

	switch rev.TargetType {
	case MemoryTargetWorkroom:
		room, err := m.store.GetWorkroom(rev.RoomID)
		if err != nil {
			return nil, err
		}
		if room.Status == WorkroomStatusArchived {
			return nil, fmt.Errorf("%w: workroom %q is archived", ErrConflict, rev.RoomID)
		}
		normalized := normalizeMemoryContent(rev.ContentMD)
		if len(normalized) > MaxMemoryFileBytes {
			return nil, fmt.Errorf("%w: ROOM_MEMORY.md exceeds maximum disk size (%d > %d bytes)", ErrInvalidInput, len(normalized), MaxMemoryFileBytes)
		}

		m.roomMemMu.Lock()
		_, memPath, prevPath, err := m.roomMemoryPathsLocked(rev.RoomID, true)
		if err != nil {
			m.roomMemMu.Unlock()
			return nil, err
		}
		existing, err := m.readRoomMemoryLocked(rev.RoomID)
		if err != nil {
			m.roomMemMu.Unlock()
			return nil, err
		}
		if err := atomicWriteFile(prevPath, []byte(existing), 0o600); err != nil {
			m.roomMemMu.Unlock()
			return nil, fmt.Errorf("backup %s: %w", workroomMemoryPrevFile, err)
		}
		if err := atomicWriteFile(memPath, []byte(normalized), 0o600); err != nil {
			m.roomMemMu.Unlock()
			return nil, err
		}
		m.roomMemMu.Unlock()

		newHash := MemoryHash(normalized)
		recorded, rerr := m.store.RecordMemoryRevision(protocol.MemoryRevision{
			TargetType:  MemoryTargetWorkroom,
			RoomID:      rev.RoomID,
			Actor:       "owner",
			Action:      "rollback",
			DiffSummary: fmt.Sprintf("rollback to #%d (%d B)", rev.ID, len(normalized)),
			ContentMD:   normalized,
			SHA256:      newHash,
		})
		if rerr != nil {
			return nil, rerr
		}
		return &protocol.RollbackMemoryRevisionResponse{
			OK:         true,
			TargetType: MemoryTargetWorkroom,
			RoomID:     rev.RoomID,
			ContentMD:  normalized,
			SHA256:     newHash,
			Revision:   recorded,
		}, nil

	case MemoryTargetCoworker:
		_, normalized, newHash, err := m.roster.RestoreMemory(rev.ScopeRoot, rev.CoworkerID, rev.ContentMD)
		if err != nil {
			return nil, err
		}
		recorded, rerr := m.store.RecordMemoryRevision(protocol.MemoryRevision{
			TargetType:  MemoryTargetCoworker,
			ScopeRoot:   rev.ScopeRoot,
			CoworkerID:  rev.CoworkerID,
			Actor:       "owner",
			Action:      "rollback",
			DiffSummary: fmt.Sprintf("rollback to #%d (%d B)", rev.ID, len(normalized)),
			ContentMD:   normalized,
			SHA256:      newHash,
		})
		if rerr != nil {
			return nil, rerr
		}
		m.emitRosterUpdated(rev.ScopeRoot)
		return &protocol.RollbackMemoryRevisionResponse{
			OK:         true,
			TargetType: MemoryTargetCoworker,
			ScopeRoot:  rev.ScopeRoot,
			CoworkerID: rev.CoworkerID,
			ContentMD:  normalized,
			SHA256:     newHash,
			Revision:   recorded,
		}, nil

	default:
		return nil, fmt.Errorf("%w: unsupported revision target_type %q", ErrInvalidInput, rev.TargetType)
	}
}
