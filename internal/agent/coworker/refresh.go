package coworker

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	RefreshModeGraceful = "graceful"
	RefreshModeForce    = "force"

	RefreshStatusWrappingUp = "wrapping_up"
	RefreshStatusQueued     = "queued"
	RefreshStatusReset      = "reset"
	RefreshStatusSkipped    = "skipped"

	defaultWrapupTimeout = 90 * time.Second

	gracefulRefreshTimeoutSummary  = "[Graceful refresh timed out — rotated cleanly; review recent timeline & MEMORY.md]"
	gracefulRefreshFallbackSummary = "[Graceful refresh completed — rotated cleanly; review recent timeline & MEMORY.md]"
)

type refreshPhase uint8

const (
	refreshPhaseNone refreshPhase = iota
	refreshPhaseQueuedForWrapup
	refreshPhaseWrappingUp
)

// CoworkerMemoryInput describes a UDS coworker memory operation.
type CoworkerMemoryInput struct {
	Action       string
	Entry        string
	ExpectedHash string
	Content      string
}

// CoworkerMemoryResult returns MEMORY.md or ROOM_MEMORY.md content along with CAS hash,
// budget metadata, and L2 staging queue status.
type CoworkerMemoryResult struct {
	OK                     bool
	MemoryMD               string
	SHA256                 string
	Bytes                  int
	LimitBytes             int
	InlineBudgetBytes      int
	PinnedPresent          bool
	Staged                 bool
	CandidateID            int64
	FlaggedReason          string
	PendingCandidatesCount int
}

func buildMemoryResult(content string) CoworkerMemoryResult {
	_, _, hasPinned := ExtractPinnedMemoryBlock(content)
	return CoworkerMemoryResult{
		OK:                true,
		MemoryMD:          content,
		SHA256:            MemoryHash(content),
		Bytes:             len(content),
		LimitBytes:        MaxMemoryFileBytes,
		InlineBudgetBytes: MaxInlineMemoryBytes,
		PinnedPresent:     hasPinned,
	}
}

func (m *Manager) maxMemoryWritesPerTurn() int {
	if m.maxMemWritesPerTurn > 0 {
		return m.maxMemWritesPerTurn
	}
	return defaultMaxMemoryWritesPerTurn
}

func (m *Manager) maxMemoryWritesPerHour() int {
	if m.maxMemWritesPerHour > 0 {
		return m.maxMemWritesPerHour
	}
	return defaultMaxMemoryWritesPerHour
}

// reserveMemoryWriteQuota checks and reserves one write slot under m.mu.
// The returned refund function must be called if the subsequent disk write fails.
func (m *Manager) reserveMemoryWriteQuota(roomID, coworkerID string) (func(), error) {
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}
	now := m.nowTime()
	cutoff := now.Add(-time.Hour)
	maxTurn := m.maxMemoryWritesPerTurn()
	maxHour := m.maxMemoryWritesPerHour()

	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.ensureMemberStateLocked(mk)

	if st.memWritesTurnGen != st.turnGen {
		st.memWritesTurnGen = st.turnGen
		st.memWritesInTurn = 0
	}
	if st.memWritesInTurn >= maxTurn {
		return nil, fmt.Errorf("%w: memory write quota exceeded for current turn (max %d per turn)", ErrConflict, maxTurn)
	}

	pruned := st.memWriteTimes[:0]
	for _, ts := range st.memWriteTimes {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}
	st.memWriteTimes = pruned
	if len(st.memWriteTimes) >= maxHour {
		return nil, fmt.Errorf("%w: memory write hourly quota exceeded (max %d per hour)", ErrConflict, maxHour)
	}

	st.memWritesInTurn++
	st.memWriteTimes = append(st.memWriteTimes, now)
	recordedTurnGen := st.turnGen
	refunded := false

	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if refunded {
			return
		}
		refunded = true
		cur, ok := m.members[mk]
		if !ok {
			return
		}
		if cur.memWritesTurnGen == recordedTurnGen && cur.memWritesInTurn > 0 {
			cur.memWritesInTurn--
		}
		for i := len(cur.memWriteTimes) - 1; i >= 0; i-- {
			if cur.memWriteTimes[i].Equal(now) {
				cur.memWriteTimes = append(cur.memWriteTimes[:i], cur.memWriteTimes[i+1:]...)
				break
			}
		}
	}, nil
}

// CoworkerMemoryOp executes "show", "append", or atomic CAS "edit"/"replace" on a coworker's MEMORY.md,
// enforcing read-only mode, active/completed room state, deterministic secret scanning,
// prompt-injection quarantine, size limits, per-turn/hourly rate quotas, and Owner pinned-block immutability.
func (m *Manager) CoworkerMemoryOp(roomID, coworkerID string, in CoworkerMemoryInput) (CoworkerMemoryResult, error) {
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return CoworkerMemoryResult{}, err
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		return CoworkerMemoryResult{}, err
	}

	pendingCount := func() int {
		if member.Ephemeral {
			return 0
		}
		cnt, cerr := m.store.CountPendingMemoryCandidatesForCoworker(member.ScopeRoot, member.CoworkerID)
		if cerr != nil {
			return 0
		}
		return cnt
	}

	action := strings.ToLower(strings.TrimSpace(in.Action))
	if action == "" || action == "show" {
		mem, err := m.readMemberMemory(roomID, member)
		if err != nil {
			return CoworkerMemoryResult{}, err
		}
		res := buildMemoryResult(mem)
		res.PendingCandidatesCount = pendingCount()
		return res, nil
	}

	if action != "append" && action != "edit" && action != "replace" {
		return CoworkerMemoryResult{}, fmt.Errorf("%w: unsupported memory action %q (want show, append, edit, or replace)", ErrInvalidInput, in.Action)
	}

	if m.isReadOnly() {
		return CoworkerMemoryResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if room.Status == WorkroomStatusArchived || room.Status == WorkroomStatusPaused {
		return CoworkerMemoryResult{}, fmt.Errorf("%w: workroom %q is %s; memory writes are disabled", ErrConflict, roomID, room.Status)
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
			return CoworkerMemoryResult{}, fmt.Errorf("%w: memory append entry is required", ErrInvalidInput)
		}
		if ContainsPinnedMarker(trimmed) {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: memory append may not contain Owner pinned rules markers", ErrInvalidInput)
		}
		if len(trimmed) > MaxMemoryAppendBytes {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: memory append entry exceeds maximum size (%d > %d bytes)", ErrInvalidInput, len(trimmed), MaxMemoryAppendBytes)
		}
		if err := ValidateMemoryContent(trimmed, roomToken, derivedToken); err != nil {
			return CoworkerMemoryResult{}, err
		}
		refund, err := m.reserveMemoryWriteQuota(roomID, coworkerID)
		if err != nil {
			return CoworkerMemoryResult{}, err
		}

		// High-risk prompt-injection entries are quarantined in coworker_memory_candidates
		// for Owner review; clean routine entries write directly to MEMORY.md with
		// a 20-revision rollback trail.
		flagged := DetectMemoryInjectionRisk(trimmed)
		if flagged != "" {
			if member.Ephemeral {
				refund()
				return CoworkerMemoryResult{}, fmt.Errorf("%w: memory append rejected by injection guard (rule: %s)", ErrInvalidInput, flagged)
			}
			cand, err := m.store.CreateMemoryCandidate(protocol.MemoryCandidate{
				ScopeRoot:     member.ScopeRoot,
				CoworkerID:    member.CoworkerID,
				RoomID:        room.ID,
				RoomTitle:     room.Title,
				EntryMD:       trimmed,
				FlaggedReason: flagged,
				Status:        MemoryCandidateStatusPending,
			})
			if err != nil {
				refund()
				return CoworkerMemoryResult{}, err
			}
			m.emitRosterUpdated(member.ScopeRoot)

			mem, _ := m.readMemberMemory(roomID, member)
			res := buildMemoryResult(mem)
			res.Staged = true
			res.CandidateID = cand.ID
			res.FlaggedReason = cand.FlaggedReason
			res.PendingCandidatesCount = pendingCount()
			return res, nil
		}

		oldMem, updated, err := m.appendMemberMemoryWithPrev(roomID, member, trimmed)
		if err != nil {
			refund()
			return CoworkerMemoryResult{}, err
		}
		if !member.Ephemeral {
			m.recordMemoryRevisionWithBaseline(MemoryTargetCoworker, member.ScopeRoot, member.CoworkerID, "", "@"+coworkerID, "append", oldMem, updated)
			m.emitRosterUpdated(member.ScopeRoot)
		}
		res := buildMemoryResult(updated)
		res.PendingCandidatesCount = pendingCount()
		return res, nil

	case "edit", "replace":
		if strings.TrimSpace(in.ExpectedHash) == "" {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: expected_hash is required for memory %s", ErrInvalidInput, action)
		}
		if len(in.Content) > MaxMemoryFileBytes {
			return CoworkerMemoryResult{}, fmt.Errorf("%w: MEMORY.md exceeds maximum disk size (%d > %d bytes)", ErrInvalidInput, len(in.Content), MaxMemoryFileBytes)
		}
		if err := ValidateMemoryContent(in.Content, roomToken, derivedToken); err != nil {
			return CoworkerMemoryResult{}, err
		}
		refund, err := m.reserveMemoryWriteQuota(roomID, coworkerID)
		if err != nil {
			return CoworkerMemoryResult{}, err
		}
		oldMem, updated, _, err := m.replaceMemberMemory(roomID, member, in.ExpectedHash, in.Content)
		if err != nil {
			refund()
			return CoworkerMemoryResult{}, err
		}
		if !member.Ephemeral {
			m.recordMemoryRevisionWithBaseline(MemoryTargetCoworker, member.ScopeRoot, member.CoworkerID, "", "@"+coworkerID, action, oldMem, updated)
			m.emitRosterUpdated(member.ScopeRoot)
		}
		res := buildMemoryResult(updated)
		res.PendingCandidatesCount = pendingCount()
		return res, nil
	}

	return CoworkerMemoryResult{}, fmt.Errorf("%w: unsupported memory action %q", ErrInvalidInput, in.Action)
}

func normalizeRefreshMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", RefreshModeGraceful:
		return RefreshModeGraceful, nil
	case RefreshModeForce:
		return RefreshModeForce, nil
	default:
		return "", fmt.Errorf("%w: unsupported refresh mode %q (want graceful or force)", ErrInvalidInput, raw)
	}
}

func (m *Manager) stopWrapupWatchLocked(st *memberTurnState) {
	if st != nil && st.wrapupCancel != nil {
		st.wrapupCancel()
		st.wrapupCancel = nil
	}
}

func (m *Manager) effectiveWrapupTimeout() time.Duration {
	if m.wrapupTimeout > 0 {
		return m.wrapupTimeout
	}
	return defaultWrapupTimeout
}

// completeRefreshWithSummary persists a refresh handoff summary, emits a single
// context_refresh timeline marker, and runs Phase 2 session archival/rotation.
func (m *Manager) completeRefreshWithSummary(roomID, coworkerID, summary, continuePrompt string) {
	summary = strings.TrimSpace(summary)
	if summary == "" {
		summary = gracefulRefreshFallbackSummary
	}
	continuePrompt = strings.TrimSpace(continuePrompt)
	_ = m.store.UpdateMemberRuntimeState(roomID, coworkerID, nil, &summary, &continuePrompt)

	marker, err := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeCoworker,
		SenderID:   coworkerID,
		Recipients: []string{},
		Kind:       MessageKindContextRefresh,
		BodyMD:     summary,
	})
	if err == nil {
		m.emitWorkroomMessage(roomID, marker)
	}

	m.executeDeferredRefresh(roomID, coworkerID, summary, continuePrompt)
}

func (m *Manager) refreshSingleMember(
	ctx context.Context,
	room protocol.WorkroomSummary,
	member protocol.WorkroomMember,
	mode, note, handoffSummary string,
) (string, protocol.WorkroomMember, error) {
	status, updated, startWrapup, err := m.prepareRefreshSingleMember(ctx, room, member, mode, note, handoffSummary)
	if err != nil {
		return "", updated, err
	}
	if startWrapup != nil {
		startWrapup()
	}
	return status, updated, nil
}

// prepareRefreshSingleMember updates in-memory and DB refresh state for a single member
// and returns an optional startWrapup closure that launches the async Phase 1 wrap-up turn.
// Separating preparation from launch allows RefreshWorkroomAll to snapshot and broadcast
// workroom.updated before any wrap-up goroutine can finish and emit workroom.member_status(idle).
func (m *Manager) prepareRefreshSingleMember(
	ctx context.Context,
	room protocol.WorkroomSummary,
	member protocol.WorkroomMember,
	mode, note, handoffSummary string,
) (string, protocol.WorkroomMember, func(), error) {
	note = strings.TrimSpace(note)
	handoffSummary = strings.TrimSpace(handoffSummary)
	mk := memberKey{roomID: room.ID, coworkerID: member.CoworkerID}

	// Unstarted member (not in error state) has no session to rotate.
	if member.SessionID == "" && member.Status != MemberStatusError {
		m.mu.Lock()
		if st, ok := m.members[mk]; ok {
			m.stopWrapupWatchLocked(st)
			st.refreshPhase = refreshPhaseNone
			st.pendingRefreshNote = ""
		}
		m.mu.Unlock()
		return RefreshStatusSkipped, member, nil, nil
	}

	if mode == RefreshModeForce {
		summary := handoffSummary
		if summary == "" {
			summary = note
		}
		if summary == "" {
			summary = "Owner forced context reset."
		}
		updated := m.forceResetMember(ctx, room.ID, member, summary)
		return RefreshStatusReset, updated, nil, nil
	}

	// Graceful mode on an error member degrades immediately to a clean reset so we
	// never block waiting for wrap-up on a potentially broken session.
	if member.Status == MemberStatusError {
		summary := handoffSummary
		if summary == "" {
			summary = note
		}
		if summary == "" {
			summary = "Context reset from error state."
		}
		updated := m.forceResetMember(ctx, room.ID, member, summary)
		return RefreshStatusReset, updated, nil, nil
	}

	// Graceful mode on an active/idle member with a live session.
	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	m.stopAutoRotateTimerLocked(st)
	if st.refreshPhase == refreshPhaseWrappingUp {
		m.mu.Unlock()
		return RefreshStatusWrappingUp, member, nil, nil
	}
	if st.refreshPhase == refreshPhaseQueuedForWrapup {
		if note != "" {
			st.pendingRefreshNote = note
		}
		m.mu.Unlock()
		return RefreshStatusQueued, member, nil, nil
	}
	if st.inFlight || member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput {
		st.refreshPhase = refreshPhaseQueuedForWrapup
		st.pendingRefreshNote = note
		m.mu.Unlock()
		return RefreshStatusQueued, member, nil, nil
	}

	// Member is idle with an existing session: atomically claim Phase 1 wrap-up turn.
	st.inFlight = true
	st.turnDispatched = false
	st.refreshPhase = refreshPhaseWrappingUp
	st.pendingRefreshNote = note
	st.sentInCurrentTurn = 0
	st.explicitIdle = false
	st.nudgeAttempted = false
	st.watchdogTurn = false
	st.aborted = false
	st.turnGen++
	st.turnStartedAt = m.nowTime()
	wrapGen := st.turnGen
	m.mu.Unlock()

	running := MemberStatusRunning
	emptyErr := ""
	updated, uerr := m.store.UpdateWorkroomMember(room.ID, member.CoworkerID, MemberPatch{
		Status:    &running,
		LastError: &emptyErr,
	})
	if uerr == nil {
		member = updated
		m.emitMemberStatus(room.ID, updated)
	}

	roomID := room.ID
	coworkerID := member.CoworkerID
	startWrapup := func() {
		m.wg.Add(1)
		go func() {
			defer m.wg.Done()
			m.runGracefulWrapupTurn(roomID, coworkerID, wrapGen, note)
		}()
	}

	return RefreshStatusWrappingUp, member, startWrapup, nil
}

func (m *Manager) forceResetMember(ctx context.Context, roomID string, member protocol.WorkroomMember, summary string) protocol.WorkroomMember {
	mk := memberKey{roomID: roomID, coworkerID: member.CoworkerID}

	m.mu.Lock()
	st := m.ensureMemberStateLocked(mk)
	m.stopTurnStallWatchLocked(st)
	m.stopWrapupWatchLocked(st)
	m.stopAutoRotateTimerLocked(st)
	if st.inFlight || member.Status == MemberStatusRunning || member.Status == MemberStatusWaitingInput {
		st.aborted = true
	}
	st.delivering = false
	st.turnDispatched = false
	st.deferredTurnFinished = false
	st.deferredTurnErr = nil
	st.staleTurnFinishesToIgnore = 0
	st.refreshPhase = refreshPhaseNone
	st.pendingRefreshNote = ""
	st.turnGen++
	st.inFlight = true
	m.mu.Unlock()

	if m.rt != nil && member.SessionID != "" && member.SessionAgentType != "" {
		cancelCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		_ = m.rt.CancelTurn(cancelCtx, member.SessionAgentType, member.SessionID)
		cancel()
	}

	m.completeRefreshWithSummary(roomID, member.CoworkerID, summary, "")
	if fresh, err := m.store.GetWorkroomMember(roomID, member.CoworkerID); err == nil {
		return fresh
	}
	return member
}

func (m *Manager) startWrapupTimeoutWatch(mk memberKey, key runtime.SessionKey, expectedGen uint64) context.Context {
	timeout := m.effectiveWrapupTimeout()
	watchCtx, watchCancel := context.WithCancel(m.baseCtx())

	m.mu.Lock()
	st, ok := m.members[mk]
	if !ok || !st.inFlight || st.turnGen != expectedGen || st.refreshPhase != refreshPhaseWrappingUp {
		m.mu.Unlock()
		watchCancel()
		return watchCtx
	}
	m.stopWrapupWatchLocked(st)
	st.wrapupCancel = watchCancel
	m.mu.Unlock()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer watchCancel()

		timer := time.NewTimer(timeout)
		defer timer.Stop()

		select {
		case <-watchCtx.Done():
			return
		case <-timer.C:
		}

		m.mu.Lock()
		cur, exists := m.members[mk]
		if !exists || !cur.inFlight || cur.turnGen != expectedGen || cur.refreshPhase != refreshPhaseWrappingUp {
			m.mu.Unlock()
			return
		}
		m.stopTurnStallWatchLocked(cur)
		cur.wrapupCancel = nil
		cur.aborted = true
		cur.delivering = false
		cur.deferredTurnFinished = false
		cur.deferredTurnErr = nil
		cur.refreshPhase = refreshPhaseNone
		cur.pendingRefreshNote = ""
		cur.turnGen++
		m.mu.Unlock()

		if m.rt != nil && key.SessionID != "" && key.AgentType != "" {
			cancelCtx, cancel := context.WithTimeout(m.baseCtx(), 2*time.Second)
			_ = m.rt.CancelTurn(cancelCtx, key.AgentType, key.SessionID)
			cancel()
		}
		// If the coworker already submitted a real handoff summary via `hydra coworker refresh`
		// just before the timeout fired, reuse it without overwriting or emitting a duplicate marker.
		if memberRT, rerr := m.store.GetMemberRuntimeState(mk.roomID, mk.coworkerID); rerr == nil && strings.TrimSpace(memberRT.PendingRefreshSummary) != "" {
			m.executeDeferredRefresh(mk.roomID, mk.coworkerID, memberRT.PendingRefreshSummary, memberRT.PendingRefreshContinue)
			return
		}
		m.completeRefreshWithSummary(mk.roomID, mk.coworkerID, gracefulRefreshTimeoutSummary, "")
	}()

	return watchCtx
}

func (m *Manager) runGracefulWrapupTurn(roomID, coworkerID string, expectedGen uint64, note string) {
	mk := memberKey{roomID: roomID, coworkerID: coworkerID}

	fallbackRotate := func(summary string) {
		m.mu.Lock()
		st, ok := m.members[mk]
		if !ok || st.turnGen != expectedGen || st.refreshPhase != refreshPhaseWrappingUp {
			m.mu.Unlock()
			return
		}
		m.stopTurnStallWatchLocked(st)
		m.stopWrapupWatchLocked(st)
		st.delivering = false
		st.deferredTurnFinished = false
		st.deferredTurnErr = nil
		st.refreshPhase = refreshPhaseNone
		st.pendingRefreshNote = ""
		st.turnGen++
		m.mu.Unlock()
		m.completeRefreshWithSummary(roomID, coworkerID, summary, "")
	}

	if m.rt == nil {
		fallbackRotate(gracefulRefreshFallbackSummary)
		return
	}

	clearWrapup := func() bool {
		released := false
		m.mu.Lock()
		if st, ok := m.members[mk]; ok && st.turnGen == expectedGen {
			m.stopTurnStallWatchLocked(st)
			m.stopWrapupWatchLocked(st)
			st.delivering = false
			st.deferredTurnFinished = false
			st.deferredTurnErr = nil
			st.refreshPhase = refreshPhaseNone
			st.pendingRefreshNote = ""
			st.inFlight = false
			released = true
		}
		m.mu.Unlock()
		return released
	}

	room, err := m.store.GetWorkroom(roomID)
	if err != nil || room.Status == WorkroomStatusArchived {
		releasedSlot := clearWrapup()
		if err != nil {
			idle := MemberStatusIdle
			if updated, uerr := m.store.UpdateWorkroomMember(roomID, coworkerID, MemberPatch{Status: &idle}); uerr == nil {
				m.emitMemberStatus(roomID, updated)
			}
			if releasedSlot {
				m.drainPendingRoomDeliveries(roomID)
			}
		}
		return
	}
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil || member.SessionID == "" {
		fallbackRotate(gracefulRefreshFallbackSummary)
		return
	}

	detail, err := m.loadMemberBlueprint(room.ID, member)
	if err != nil {
		fallbackRotate(gracefulRefreshFallbackSummary)
		return
	}

	cli := strings.TrimSpace(member.SessionAgentType)
	if cli == "" {
		cli = strings.TrimSpace(detail.Summary.Runtime.CLI)
	}
	if cli == "" {
		cli = "codex"
	}

	primaryDir, additionalDirs, isMemberRO, _, err := m.resolveRuntimeWorkspaces(room, member, cli)
	if err != nil {
		fallbackRotate(gracefulRefreshFallbackSummary)
		return
	}
	patch := m.buildRuntimePatch(detail, cli, isMemberRO, additionalDirs)

	roomToken, err := m.store.GetWorkroomToken(room.ID)
	if err != nil {
		fallbackRotate(gracefulRefreshFallbackSummary)
		return
	}
	tokenFilePath, ctxFilePath, err := m.writeMemberAuthFilesIfPresent(room.ID, member.CoworkerID, roomToken)
	if err != nil {
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrConflict) {
			if clearWrapup() {
				m.drainPendingRoomDeliveries(roomID)
			}
			return
		}
		fallbackRotate(gracefulRefreshFallbackSummary)
		return
	}

	cliPrefix := m.coworkerCLIPrefixForMember(room.ID, member.CoworkerID, tokenFilePath, ctxFilePath)
	roomMem, _ := m.ReadRoomMemory(room.ID)
	prompt := FormatGracefulWrapupPrompt(room, member, cliPrefix, note, len(detail.MemoryMD), len(roomMem))
	key := runtime.SessionKey{AgentType: cli, SessionID: member.SessionID}

	m.mu.Lock()
	st, ok := m.members[mk]
	if !ok || st.turnGen != expectedGen || st.refreshPhase != refreshPhaseWrappingUp {
		m.mu.Unlock()
		return
	}
	m.sessionIndex[key] = mk
	st.sessionKey = key
	st.delivering = true
	st.turnDispatched = true
	st.deferredTurnFinished = false
	st.deferredTurnErr = nil
	m.mu.Unlock()

	wrapCtx := m.startWrapupTimeoutWatch(mk, key, expectedGen)

	rpcErr := m.rt.SendPrompt(wrapCtx, cli, member.SessionID, primaryDir, runtime.PromptInput{Text: prompt}, patch)
	if rpcErr != nil {
		fallbackRotate(gracefulRefreshTimeoutSummary)
		return
	}

	var (
		earlyFinished bool
		earlyErr      error
		seqBefore     uint64
		sameGen       bool
	)
	m.mu.Lock()
	if cur, exists := m.members[mk]; exists && cur.inFlight && cur.turnGen == expectedGen && !cur.aborting {
		sameGen = true
		cur.delivering = false
		if cur.deferredTurnFinished {
			earlyFinished = true
			earlyErr = cur.deferredTurnErr
			cur.deferredTurnFinished = false
			cur.deferredTurnErr = nil
		}
		seqBefore = cur.turnFinishedSeq
	}
	m.mu.Unlock()

	if sameGen && earlyFinished && (m.rt == nil || !m.rt.IsSessionBusy(key.AgentType, key.SessionID)) {
		m.handleTurnFinishedForGen(key, earlyErr, expectedGen, seqBefore)
	}
}
