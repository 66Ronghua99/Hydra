package coworker

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxConcurrentSetupSessions      = 4
	defaultSetupSessionIdleTTL      = 30 * time.Minute
	defaultSetupSessionReapInterval = 2 * time.Minute
	maxSetupPromptBytes             = 32 * 1024
	maxSetupMessages                = 100
	maxSetupMessagesTotalBytes      = 1024 * 1024 // 1 MiB
	setupLiveUpdateThrottle         = 150 * time.Millisecond

	SetupStatusIdle         = "idle"
	SetupStatusRunning      = "running"
	SetupStatusWaitingInput = "waiting_input"
	SetupStatusError        = "error"
	SetupStatusClosed       = "closed"
)

type setupKey struct {
	scopeRoot  string
	coworkerID string
}

type setupSessionRecord struct {
	setupID              string
	revision             int64
	key                  setupKey
	sessionKey           runtime.SessionKey
	workDir              string
	agentType            string
	model                string
	effort               string
	status               string
	activity             *protocol.LiveActivity
	streamingMarkdown    string
	messages             []protocol.CoworkerSetupMessage
	pendingInteractions  []protocol.PendingInteraction
	lastError            string
	createdAt            int64
	updatedAt            int64
	lastActivityAt       time.Time
	inFlight             bool
	delivering           bool
	deferredTurnFinished bool
	deferredTurnErr      error
	msgSeq               int
	lastLiveEmit         time.Time
	liveEmitTimer        *time.Timer
	liveEmitPending      bool
}

func newSetupID() (string, error) {
	var raw [6]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate setup session id: %w", err)
	}
	return "setup-" + hex.EncodeToString(raw[:]), nil
}

func (r *setupSessionRecord) appendMessageLocked(role, bodyMD string, nowUnix int64) {
	r.msgSeq++
	r.messages = append(r.messages, protocol.CoworkerSetupMessage{
		ID:        fmt.Sprintf("msg-%d", r.msgSeq),
		Role:      role,
		BodyMD:    bodyMD,
		CreatedAt: nowUnix,
	})
	// Enforce 100 messages & 1 MiB total body cap by trimming oldest entries.
	for len(r.messages) > maxSetupMessages {
		r.messages = r.messages[1:]
	}
	totalBytes := 0
	for _, msg := range r.messages {
		totalBytes += len(msg.BodyMD)
	}
	for totalBytes > maxSetupMessagesTotalBytes && len(r.messages) > 1 {
		totalBytes -= len(r.messages[0].BodyMD)
		r.messages = r.messages[1:]
	}
}

func (r *setupSessionRecord) snapshotLocked(machineID string) protocol.CoworkerSetupSessionState {
	msgs := make([]protocol.CoworkerSetupMessage, len(r.messages))
	copy(msgs, r.messages)
	var pending []protocol.PendingInteraction
	if len(r.pendingInteractions) > 0 {
		pending = make([]protocol.PendingInteraction, len(r.pendingInteractions))
		copy(pending, r.pendingInteractions)
	}
	var act *protocol.LiveActivity
	if r.activity != nil {
		cp := *r.activity
		act = &cp
	}
	return protocol.CoworkerSetupSessionState{
		SetupID:             r.setupID,
		Revision:            r.revision,
		MachineID:           machineID,
		CoworkerID:          r.key.coworkerID,
		ScopeRoot:           r.key.scopeRoot,
		WorkDir:             r.workDir,
		AgentType:           r.agentType,
		Model:               r.model,
		Effort:              r.effort,
		Status:              r.status,
		Activity:            act,
		StreamingMarkdown:   r.streamingMarkdown,
		Messages:            msgs,
		PendingInteractions: pending,
		LastError:           r.lastError,
		CreatedAt:           r.createdAt,
		UpdatedAt:           r.updatedAt,
	}
}

func (r *setupSessionRecord) stopThrottleTimerLocked() {
	if r.liveEmitTimer != nil {
		r.liveEmitTimer.Stop()
		r.liveEmitTimer = nil
	}
	r.liveEmitPending = false
}

func buildSetupBootstrapPrompt(detail protocol.CoworkerDetail, workDir, ownerPrompt string) string {
	var b strings.Builder
	b.WriteString("# Hydra 1-on-1 Ephemeral Coworker Setup Chat\n\n")
	fmt.Fprintf(&b, "You are **%s** (`@%s`) in a temporary 1-on-1 configuration session with the Owner.\n", detail.Summary.Name, detail.Summary.ID)
	fmt.Fprintf(&b, "- Your working directory (`cwd`) is strictly your own configuration folder: `%s`\n", workDir)
	b.WriteString("- Inside this folder live `coworker.yaml`, `SOUL.md`, `MEMORY.md`, and your private `skills/` directory.\n")
	b.WriteString("- **Private Skills**: Install or author private skills under `./skills/<skill-slug>/SKILL.md` (lowercase slug `^[a-z0-9][a-z0-9._-]{0,63}$`, YAML frontmatter with `name` and `description`, optional helper files under `scripts/`/`templates/`/`references/`, NO symlinks).\n")
	b.WriteString("- **Strict Boundaries**: NEVER modify files outside your configuration folder, NEVER write to global `~/.gemini/skills` or `~/.codex/skills`, and NEVER create symlinks inside `skills/`.\n")
	b.WriteString("- **Communication**: Reply directly in normal Markdown to the Owner (this is a direct 1-on-1 setup chat, NOT a Workroom; do not invoke `hydra coworker send`).\n\n")
	b.WriteString("## Owner Request\n\n")
	b.WriteString(ownerPrompt)
	return b.String()
}

func (m *Manager) buildSetupRuntimePatch(cli, model, effort string) runtime.ConfigPatch {
	// Security invariant: use PermissionDefault (never PermissionWorkspaceWrite or
	// PermissionFullAccess) so ACP requires Owner approval on commands/network tools
	// while Codex stays sandboxed to workspace-write with approvalPolicy="on-request".
	defaultPerm := PermissionDefault
	patch := runtime.ConfigPatch{
		UseBotBroker:     true,
		PermissionMode:   &defaultPerm,
		AutoApproveTools: false,
		ToolApprovalMode: runtime.ToolApprovalNone,
	}
	if model != "" {
		if m.guard == nil || m.guard.ValidateModel(cli, model) == nil {
			patch.Model = &model
		}
	}
	if effort != "" {
		patch.Effort = &effort
	}
	// Never elevate AgentMode or PermissionFullAccess in Setup Chat.
	return patch
}

// IsSetupSession reports whether (agentType, sessionID) belongs to an active
// ephemeral 1v1 Coworker Setup Session.
func (m *Manager) IsSetupSession(agentType, sessionID string) bool {
	if m == nil {
		return false
	}
	key := runtime.SessionKey{
		AgentType: strings.TrimSpace(agentType),
		SessionID: strings.TrimSpace(sessionID),
	}
	if key.AgentType == "" || key.SessionID == "" {
		return false
	}
	m.mu.Lock()
	_, ok := m.setupBySessionKey[key]
	m.mu.Unlock()
	return ok
}

func (m *Manager) emitSetupSessionUpdated(sk setupKey, closed bool, snap *protocol.CoworkerSetupSessionState) {
	if m.onEvent == nil {
		return
	}
	m.onEvent(protocol.EventCoworkerSetupSessionUpdated, protocol.CoworkerSetupSessionUpdatedEvent{
		MachineID:  m.machineID,
		CoworkerID: sk.coworkerID,
		ScopeRoot:  sk.scopeRoot,
		Closed:     closed,
		Session:    snap,
	})
}

func validateSetupPrompt(raw string) (string, error) {
	prompt := strings.TrimSpace(raw)
	if prompt == "" {
		return "", fmt.Errorf("%w: prompt is required", ErrInvalidInput)
	}
	if len(prompt) > maxSetupPromptBytes {
		return "", fmt.Errorf("%w: prompt exceeds %d byte limit", ErrInvalidInput, maxSetupPromptBytes)
	}
	return prompt, nil
}

// --- Setup Session RPC Methods ---

func (m *Manager) GetCoworkerSetupSession(_ context.Context, req protocol.GetCoworkerSetupSessionRequest) (*protocol.GetCoworkerSetupSessionResponse, error) {
	if err := ValidateCoworkerID(strings.TrimSpace(req.ID)); err != nil {
		return nil, err
	}
	normScope, err := NormalizeScopeRoot(req.ScopeRoot, m.fsPolicy())
	if err != nil {
		return nil, err
	}
	sk := setupKey{scopeRoot: normScope, coworkerID: strings.TrimSpace(req.ID)}

	m.mu.Lock()
	rec, ok := m.setupSessions[sk]
	if !ok {
		m.mu.Unlock()
		return &protocol.GetCoworkerSetupSessionResponse{Active: false}, nil
	}
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()

	return &protocol.GetCoworkerSetupSessionResponse{
		Active:  true,
		Session: &snap,
	}, nil
}

func (m *Manager) StartCoworkerSetupSession(ctx context.Context, req protocol.StartCoworkerSetupSessionRequest) (*protocol.StartCoworkerSetupSessionResponse, error) {
	if m.rt == nil {
		return nil, fmt.Errorf("runtime manager is not configured")
	}
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	prompt, err := validateSetupPrompt(req.Prompt)
	if err != nil {
		return nil, err
	}
	detail, err := m.roster.Get(req.ScopeRoot, strings.TrimSpace(req.ID))
	if err != nil {
		return nil, err
	}
	normScope := detail.Summary.ScopeRoot
	// Security red line: refuse starting an execution session for any coworker with
	// a validation error (e.g. symlink/oversized skill) or an untrusted/modified
	// Project-Local Coworker so unreviewed SOUL.md/skills can never run.
	if detail.Summary.ValidationError != "" {
		return nil, fmt.Errorf("%w: coworker %q has validation error: %s", ErrUntrusted, detail.Summary.ID, detail.Summary.ValidationError)
	}
	if normScope != "" && detail.Summary.TrustStatus != TrustStatusTrusted {
		return nil, fmt.Errorf("%w: project-local coworker %q is %s and must be trusted before starting a setup session", ErrUntrusted, detail.Summary.ID, detail.Summary.TrustStatus)
	}

	cli := strings.TrimSpace(detail.Summary.Runtime.CLI)
	if cli == "" {
		cli = "codex"
	}
	model := strings.TrimSpace(detail.Summary.Runtime.Model)
	effort := detail.Summary.Runtime.Effort
	if err := m.validateRuntimeSpec(cli, model, effort, ""); err != nil {
		return nil, err
	}

	_, workDir, err := m.roster.CoworkerDir(normScope, detail.Summary.ID)
	if err != nil {
		return nil, err
	}
	setupID, err := newSetupID()
	if err != nil {
		return nil, err
	}

	sk := setupKey{scopeRoot: normScope, coworkerID: detail.Summary.ID}
	now := m.nowTime()
	nowUnix := now.Unix()

	rec := &setupSessionRecord{
		setupID:        setupID,
		revision:       1,
		key:            sk,
		workDir:        workDir,
		agentType:      cli,
		model:          model,
		effort:         effort,
		status:         SetupStatusRunning,
		createdAt:      nowUnix,
		updatedAt:      nowUnix,
		lastActivityAt: now,
		inFlight:       true,
		delivering:     true,
	}
	rec.appendMessageLocked("owner", prompt, nowUnix)

	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: coworker manager is shutting down", ErrConflict)
	}
	if m.isReadOnlyLocked() {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if _, exists := m.setupSessions[sk]; exists {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: a setup session is already active for coworker %q", ErrConflict, detail.Summary.ID)
	}
	if len(m.setupSessions) >= maxConcurrentSetupSessions {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: maximum concurrent setup sessions (%d) reached; close an existing setup chat first", ErrConflict, maxConcurrentSetupSessions)
	}
	m.setupSessions[sk] = rec
	m.pendingCreates++
	m.mu.Unlock()

	patch := m.buildSetupRuntimePatch(cli, model, effort)
	bootstrapPrompt := buildSetupBootstrapPrompt(detail, workDir, prompt)

	sessionID, _, rpcErr := m.rt.CreateSession(ctx, cli, workDir, runtime.PromptInput{Text: bootstrapPrompt}, patch)
	if rpcErr != nil {
		m.mu.Lock()
		if cur, ok := m.setupSessions[sk]; ok && cur == rec {
			delete(m.setupSessions, sk)
		}
		m.endPendingCreateLocked()
		m.mu.Unlock()
		return nil, rpcErr
	}

	// Persist session ID immediately so watcher filters it out even across daemon restarts.
	if m.store != nil {
		_ = m.store.RecordSetupSession(cli, sessionID)
	}
	m.recordKnownSession(cli, sessionID)

	key := runtime.SessionKey{AgentType: cli, SessionID: sessionID}
	var (
		earlyFinished bool
		earlyErr      error
		earlyInteract []protocol.PendingInteraction
		stillActive   bool
		snap          protocol.CoworkerSetupSessionState
	)
	m.mu.Lock()
	if cur, ok := m.setupSessions[sk]; ok && cur == rec && !m.shuttingDown && !m.isReadOnlyLocked() {
		stillActive = true
		rec.sessionKey = key
		rec.delivering = false
		m.setupBySessionKey[key] = sk
		if eErr, ok := m.earlyTurnFinished[key]; ok {
			earlyFinished = true
			earlyErr = eErr
			delete(m.earlyTurnFinished, key)
		}
		if items, ok := m.earlyInteractions[key]; ok {
			earlyInteract = items
			delete(m.earlyInteractions, key)
		}
		snap = rec.snapshotLocked(m.machineID)
	}
	m.endPendingCreateLocked()
	m.mu.Unlock()

	if !stillActive {
		_ = m.rt.CancelTurn(context.Background(), cli, sessionID)
		m.rt.CloseSession(context.Background(), cli, sessionID)
		return nil, fmt.Errorf("%w: setup session was closed while starting", ErrConflict)
	}

	for _, item := range earlyInteract {
		m.handleSetupInteractionRequested(key, item)
	}
	for _, item := range m.rt.PendingInteractions(cli, sessionID) {
		m.handleSetupInteractionRequested(key, item)
	}

	if earlyFinished && !m.rt.IsSessionBusy(cli, sessionID) {
		m.handleSetupTurnFinished(key, earlyErr)
		m.mu.Lock()
		if cur, ok := m.setupSessions[sk]; ok && cur == rec {
			snap = cur.snapshotLocked(m.machineID)
		}
		m.mu.Unlock()
		return &protocol.StartCoworkerSetupSessionResponse{
			OK:      true,
			Session: snap,
		}, nil
	}

	m.mu.Lock()
	if cur, ok := m.setupSessions[sk]; ok && cur == rec {
		snap = cur.snapshotLocked(m.machineID)
	}
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
	return &protocol.StartCoworkerSetupSessionResponse{
		OK:      true,
		Session: snap,
	}, nil
}

func (m *Manager) SendCoworkerSetupPrompt(ctx context.Context, req protocol.SendCoworkerSetupPromptRequest) (*protocol.SendCoworkerSetupPromptResponse, error) {
	if m.rt == nil {
		return nil, fmt.Errorf("runtime manager is not configured")
	}
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if err := ValidateCoworkerID(strings.TrimSpace(req.ID)); err != nil {
		return nil, err
	}
	prompt, err := validateSetupPrompt(req.Prompt)
	if err != nil {
		return nil, err
	}
	normScope, err := NormalizeScopeRoot(req.ScopeRoot, m.fsPolicy())
	if err != nil {
		return nil, err
	}
	sk := setupKey{scopeRoot: normScope, coworkerID: strings.TrimSpace(req.ID)}

	now := m.nowTime()
	nowUnix := now.Unix()

	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: coworker manager is shutting down", ErrConflict)
	}
	if m.isReadOnlyLocked() {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	rec, ok := m.setupSessions[sk]
	if !ok {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: no active setup session for coworker %q", ErrNotFound, sk.coworkerID)
	}
	if rec.inFlight || rec.status == SetupStatusRunning || rec.status == SetupStatusWaitingInput {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: setup session is busy", ErrConflict)
	}
	rec.inFlight = true
	rec.delivering = true
	rec.deferredTurnFinished = false
	rec.deferredTurnErr = nil
	rec.status = SetupStatusRunning
	rec.lastError = ""
	rec.streamingMarkdown = ""
	rec.activity = nil
	rec.updatedAt = nowUnix
	rec.lastActivityAt = now
	rec.appendMessageLocked("owner", prompt, nowUnix)
	rec.revision++
	key := rec.sessionKey
	workDir := rec.workDir
	cli := rec.agentType
	model := rec.model
	effort := rec.effort
	m.mu.Unlock()

	patch := m.buildSetupRuntimePatch(cli, model, effort)
	rpcErr := m.rt.SendPrompt(ctx, key.AgentType, key.SessionID, workDir, runtime.PromptInput{Text: prompt}, patch)
	if rpcErr != nil {
		m.mu.Lock()
		if cur, exists := m.setupSessions[sk]; exists && cur == rec {
			cur.inFlight = false
			cur.delivering = false
			cur.deferredTurnFinished = false
			cur.deferredTurnErr = nil
			cur.status = SetupStatusError
			cur.lastError = rpcErr.Message
			cur.updatedAt = m.nowTime().Unix()
			cur.revision++
			snap := cur.snapshotLocked(m.machineID)
			m.mu.Unlock()
			m.emitSetupSessionUpdated(sk, false, &snap)
			return nil, rpcErr
		}
		m.mu.Unlock()
		return nil, rpcErr
	}

	var (
		deferredFinished bool
		deferredErr      error
		snap             protocol.CoworkerSetupSessionState
	)
	m.mu.Lock()
	if cur, exists := m.setupSessions[sk]; exists && cur == rec {
		cur.delivering = false
		if cur.deferredTurnFinished {
			deferredFinished = true
			deferredErr = cur.deferredTurnErr
			cur.deferredTurnFinished = false
			cur.deferredTurnErr = nil
		}
		snap = cur.snapshotLocked(m.machineID)
	}
	m.mu.Unlock()

	if deferredFinished && !m.rt.IsSessionBusy(key.AgentType, key.SessionID) {
		m.handleSetupTurnFinished(key, deferredErr)
		m.mu.Lock()
		if cur, exists := m.setupSessions[sk]; exists && cur == rec {
			snap = cur.snapshotLocked(m.machineID)
		}
		m.mu.Unlock()
		return &protocol.SendCoworkerSetupPromptResponse{
			OK:      true,
			Session: snap,
		}, nil
	}

	m.emitSetupSessionUpdated(sk, false, &snap)
	return &protocol.SendCoworkerSetupPromptResponse{
		OK:      true,
		Session: snap,
	}, nil
}

func (m *Manager) RespondCoworkerSetupInteraction(ctx context.Context, req protocol.RespondCoworkerSetupInteractionRequest) (*protocol.RespondCoworkerSetupInteractionResponse, error) {
	if m.rt == nil {
		return nil, fmt.Errorf("runtime manager is not configured")
	}
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if err := ValidateCoworkerID(strings.TrimSpace(req.ID)); err != nil {
		return nil, err
	}
	interactionID := strings.TrimSpace(req.InteractionID)
	if interactionID == "" {
		return nil, fmt.Errorf("%w: interaction_id is required", ErrInvalidInput)
	}
	normScope, err := NormalizeScopeRoot(req.ScopeRoot, m.fsPolicy())
	if err != nil {
		return nil, err
	}
	sk := setupKey{scopeRoot: normScope, coworkerID: strings.TrimSpace(req.ID)}

	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: coworker manager is shutting down", ErrConflict)
	}
	if m.isReadOnlyLocked() {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	rec, ok := m.setupSessions[sk]
	if !ok {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: no active setup session for coworker %q", ErrNotFound, sk.coworkerID)
	}
	key := rec.sessionKey
	m.mu.Unlock()

	rpcErr := m.rt.RespondInteraction(ctx, key.AgentType, key.SessionID, runtime.InteractionResponse{
		InteractionID: interactionID,
		Decision:      strings.TrimSpace(req.Decision),
		Answers:       req.Answers,
		CustomTexts:   req.CustomTexts,
	})
	if rpcErr != nil {
		return nil, rpcErr
	}

	var snap protocol.CoworkerSetupSessionState
	m.mu.Lock()
	if cur, exists := m.setupSessions[sk]; exists && cur == rec {
		filtered := cur.pendingInteractions[:0]
		for _, item := range cur.pendingInteractions {
			if item.InteractionID != interactionID {
				filtered = append(filtered, item)
			}
		}
		cur.pendingInteractions = filtered
		if len(cur.pendingInteractions) == 0 && cur.inFlight {
			cur.status = SetupStatusRunning
		}
		now := m.nowTime()
		cur.updatedAt = now.Unix()
		cur.lastActivityAt = now
		cur.revision++
		snap = cur.snapshotLocked(m.machineID)
	}
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
	return &protocol.RespondCoworkerSetupInteractionResponse{
		OK:      true,
		Session: snap,
	}, nil
}

func (m *Manager) AbortCoworkerSetupTurn(ctx context.Context, req protocol.AbortCoworkerSetupTurnRequest) (*protocol.AbortCoworkerSetupTurnResponse, error) {
	if m.rt == nil {
		return nil, fmt.Errorf("runtime manager is not configured")
	}
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	if err := ValidateCoworkerID(strings.TrimSpace(req.ID)); err != nil {
		return nil, err
	}
	normScope, err := NormalizeScopeRoot(req.ScopeRoot, m.fsPolicy())
	if err != nil {
		return nil, err
	}
	sk := setupKey{scopeRoot: normScope, coworkerID: strings.TrimSpace(req.ID)}

	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: coworker manager is shutting down", ErrConflict)
	}
	if m.isReadOnlyLocked() {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	rec, ok := m.setupSessions[sk]
	if !ok {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: no active setup session for coworker %q", ErrNotFound, sk.coworkerID)
	}
	key := rec.sessionKey
	m.mu.Unlock()

	if key.SessionID != "" {
		_ = m.rt.CancelTurn(ctx, key.AgentType, key.SessionID)
	}

	var snap protocol.CoworkerSetupSessionState
	m.mu.Lock()
	if cur, exists := m.setupSessions[sk]; exists && cur == rec {
		cur.stopThrottleTimerLocked()
		cur.inFlight = false
		cur.delivering = false
		cur.deferredTurnFinished = false
		cur.deferredTurnErr = nil
		cur.status = SetupStatusIdle
		cur.activity = nil
		cur.streamingMarkdown = ""
		cur.pendingInteractions = nil
		now := m.nowTime()
		cur.updatedAt = now.Unix()
		cur.lastActivityAt = now
		cur.revision++
		snap = cur.snapshotLocked(m.machineID)
	}
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
	return &protocol.AbortCoworkerSetupTurnResponse{
		OK:      true,
		Session: snap,
	}, nil
}

func (m *Manager) CloseCoworkerSetupSession(_ context.Context, req protocol.CloseCoworkerSetupSessionRequest) (*protocol.CloseCoworkerSetupSessionResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	id := strings.TrimSpace(req.ID)
	if err := ValidateCoworkerID(id); err != nil {
		return nil, err
	}
	normScope, err := NormalizeScopeRoot(req.ScopeRoot, m.fsPolicy())
	if err != nil {
		return nil, err
	}
	sk := setupKey{scopeRoot: normScope, coworkerID: id}
	m.destroySetupSession(sk, true)

	var summaryPtr *protocol.CoworkerSummary
	if detail, gerr := m.roster.Get(normScope, id); gerr == nil {
		s := detail.Summary
		m.attachPendingMemoryCount(&s)
		summaryPtr = &s
	}
	return &protocol.CloseCoworkerSetupSessionResponse{
		OK:       true,
		Coworker: summaryPtr,
	}, nil
}

func (m *Manager) destroySetupSession(sk setupKey, emitEvents bool) {
	m.mu.Lock()
	rec, ok := m.setupSessions[sk]
	if ok {
		rec.stopThrottleTimerLocked()
		rec.status = SetupStatusClosed
		rec.revision++
		delete(m.setupSessions, sk)
		if rec.sessionKey.SessionID != "" {
			delete(m.setupBySessionKey, rec.sessionKey)
		}
	}
	m.mu.Unlock()

	if ok && m.rt != nil && rec.sessionKey.SessionID != "" {
		_ = m.rt.CancelTurn(context.Background(), rec.sessionKey.AgentType, rec.sessionKey.SessionID)
		m.rt.CloseSession(context.Background(), rec.sessionKey.AgentType, rec.sessionKey.SessionID)
	}
	if emitEvents {
		m.emitSetupSessionUpdated(sk, true, nil)
		m.emitRosterUpdated(sk.scopeRoot)
	}
}

func (m *Manager) closeAllSetupSessions() {
	m.mu.Lock()
	if len(m.setupSessions) == 0 {
		m.mu.Unlock()
		return
	}
	toClose := make([]*setupSessionRecord, 0, len(m.setupSessions))
	for _, rec := range m.setupSessions {
		rec.stopThrottleTimerLocked()
		rec.status = SetupStatusClosed
		rec.revision++
		toClose = append(toClose, rec)
	}
	clear(m.setupSessions)
	clear(m.setupBySessionKey)
	shuttingDown := m.shuttingDown
	m.mu.Unlock()

	seenScopes := make(map[string]struct{}, len(toClose))
	for _, rec := range toClose {
		if m.rt != nil && rec.sessionKey.SessionID != "" {
			_ = m.rt.CancelTurn(context.Background(), rec.sessionKey.AgentType, rec.sessionKey.SessionID)
			m.rt.CloseSession(context.Background(), rec.sessionKey.AgentType, rec.sessionKey.SessionID)
		}
		if !shuttingDown {
			m.emitSetupSessionUpdated(rec.key, true, nil)
			seenScopes[rec.key.scopeRoot] = struct{}{}
		}
	}
	for scopeRoot := range seenScopes {
		m.emitRosterUpdated(scopeRoot)
	}
}

// --- Runtime Event Handlers for Setup Sessions ---

func (m *Manager) handleSetupTurnFinished(key runtime.SessionKey, turnErr error) {
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists {
		m.mu.Unlock()
		return
	}
	if rec.delivering {
		rec.deferredTurnFinished = true
		rec.deferredTurnErr = turnErr
		m.mu.Unlock()
		return
	}
	workDir := rec.workDir
	streamFallback := strings.TrimSpace(rec.streamingMarkdown)
	m.mu.Unlock()

	var assistantMD string
	if turnErr == nil && m.rt != nil {
		assistantMD = strings.TrimSpace(m.rt.LastCompletedMarkdown(key.AgentType, key.SessionID))
		if assistantMD == "" {
			if live, rpcErr := m.rt.GetSessionLiveState(m.baseCtx(), key.AgentType, key.SessionID, workDir, false); rpcErr == nil && live != nil {
				assistantMD = extractLiveStateText(live)
			}
		}
		if assistantMD == "" {
			assistantMD = streamFallback
		}
	}

	var (
		snap   protocol.CoworkerSetupSessionState
		active bool
	)
	now := m.nowTime()
	nowUnix := now.Unix()
	m.mu.Lock()
	if cur, ok := m.setupSessions[sk]; ok && cur == rec {
		active = true
		cur.stopThrottleTimerLocked()
		cur.inFlight = false
		cur.activity = nil
		cur.streamingMarkdown = ""
		cur.pendingInteractions = nil
		cur.updatedAt = nowUnix
		cur.lastActivityAt = now
		if turnErr != nil {
			cur.status = SetupStatusError
			cur.lastError = turnErr.Error()
		} else {
			cur.status = SetupStatusIdle
			cur.lastError = ""
			if assistantMD != "" {
				cur.appendMessageLocked("assistant", assistantMD, nowUnix)
			}
		}
		cur.revision++
		snap = cur.snapshotLocked(m.machineID)
	}
	m.mu.Unlock()

	if !active {
		return
	}
	m.emitSetupSessionUpdated(sk, false, &snap)
	// Always refresh roster after each turn so newly installed skills / SOUL.md edits
	// and updated Project-Local trust_status ("modified") appear immediately.
	m.emitRosterUpdated(sk.scopeRoot)
}

func (m *Manager) handleSetupInteractionRequested(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists {
		m.mu.Unlock()
		return
	}
	replaced := false
	for i := range rec.pendingInteractions {
		if rec.pendingInteractions[i].InteractionID == item.InteractionID {
			rec.pendingInteractions[i] = item
			replaced = true
			break
		}
	}
	if !replaced {
		rec.pendingInteractions = append(rec.pendingInteractions, item)
	}
	rec.status = SetupStatusWaitingInput
	now := m.nowTime()
	rec.updatedAt = now.Unix()
	rec.lastActivityAt = now
	rec.revision++
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
}

func (m *Manager) handleSetupInteractionResolved(key runtime.SessionKey, interactionID string) {
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists {
		m.mu.Unlock()
		return
	}
	filtered := rec.pendingInteractions[:0]
	for _, item := range rec.pendingInteractions {
		if item.InteractionID != interactionID {
			filtered = append(filtered, item)
		}
	}
	rec.pendingInteractions = filtered
	if len(rec.pendingInteractions) == 0 {
		if rec.inFlight {
			rec.status = SetupStatusRunning
		} else {
			rec.status = SetupStatusIdle
		}
	}
	now := m.nowTime()
	rec.updatedAt = now.Unix()
	rec.lastActivityAt = now
	rec.revision++
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()

	m.emitSetupSessionUpdated(sk, false, &snap)
}

// OnRuntimeLiveUpdate routes streaming activity and markdown deltas for active
// ephemeral Setup Sessions with 150ms throttling (never leaking to session.live_update).
func (m *Manager) OnRuntimeLiveUpdate(ev protocol.SessionLiveUpdateEvent) {
	if m == nil {
		return
	}
	key := runtime.SessionKey{
		AgentType: strings.TrimSpace(ev.AgentType),
		SessionID: strings.TrimSpace(ev.SessionID),
	}
	m.mu.Lock()
	sk, ok := m.setupBySessionKey[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	rec, exists := m.setupSessions[sk]
	if !exists || m.shuttingDown {
		m.mu.Unlock()
		return
	}
	if ev.Activity != nil {
		cp := *ev.Activity
		rec.activity = &cp
	}
	if ev.ResetStream {
		rec.streamingMarkdown = ""
	}
	if len(ev.LiveSegments) > 0 {
		var parts []string
		for _, seg := range ev.LiveSegments {
			if t := strings.TrimSpace(seg.Markdown); t != "" {
				parts = append(parts, t)
			}
		}
		if len(parts) > 0 {
			rec.streamingMarkdown = strings.Join(parts, "\n\n")
		}
	} else if ev.StreamingMarkdown != "" {
		rec.streamingMarkdown = ev.StreamingMarkdown
	}
	now := m.nowTime()
	rec.updatedAt = now.Unix()
	rec.lastActivityAt = now
	rec.revision++

	elapsed := now.Sub(rec.lastLiveEmit)
	if rec.lastLiveEmit.IsZero() || elapsed >= setupLiveUpdateThrottle {
		rec.stopThrottleTimerLocked()
		rec.lastLiveEmit = now
		snap := rec.snapshotLocked(m.machineID)
		m.mu.Unlock()
		m.emitSetupSessionUpdated(sk, false, &snap)
		return
	}
	if !rec.liveEmitPending {
		rec.liveEmitPending = true
		delay := setupLiveUpdateThrottle - elapsed
		if delay < 10*time.Millisecond {
			delay = 10 * time.Millisecond
		}
		rec.liveEmitTimer = time.AfterFunc(delay, func() {
			m.flushSetupLiveUpdate(sk, rec)
		})
	}
	m.mu.Unlock()
}

func (m *Manager) flushSetupLiveUpdate(sk setupKey, rec *setupSessionRecord) {
	m.mu.Lock()
	if cur, ok := m.setupSessions[sk]; !ok || cur != rec || m.shuttingDown {
		m.mu.Unlock()
		return
	}
	rec.liveEmitPending = false
	rec.liveEmitTimer = nil
	rec.lastLiveEmit = m.nowTime()
	snap := rec.snapshotLocked(m.machineID)
	m.mu.Unlock()
	m.emitSetupSessionUpdated(sk, false, &snap)
}

// --- Background Idle Reaper ---

func (m *Manager) setupIdleReaperLoop() {
	ctx := m.baseCtx()
	interval := m.setupReapInterval
	if interval <= 0 {
		interval = defaultSetupSessionReapInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.reapIdleSetupSessions(m.nowTime())
		}
	}
}

func (m *Manager) reapIdleSetupSessions(now time.Time) {
	ttl := m.setupIdleTTL
	if ttl <= 0 {
		ttl = defaultSetupSessionIdleTTL
	}
	var expired []setupKey
	m.mu.Lock()
	for sk, rec := range m.setupSessions {
		if !rec.inFlight && rec.status != SetupStatusRunning && rec.status != SetupStatusWaitingInput && now.Sub(rec.lastActivityAt) >= ttl {
			expired = append(expired, sk)
		}
	}
	m.mu.Unlock()

	for _, sk := range expired {
		m.destroySetupSession(sk, true)
	}
}
