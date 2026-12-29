package watcher

import (
	"context"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	maxQueuedPromptsPerSession = 20
	maxTotalQueuedImageBytes   = 24 << 20 // 24 MiB across all sessions on the daemon
	maxQueuePreviewRunes       = 120
	maxQueuePauseReasonRunes   = 180
)

// PromptPolicyChecker re-verifies local ControlGuard security policies
// immediately before auto-dispatching or inserting a queued prompt.
type PromptPolicyChecker interface {
	Mode() string
	ValidatePromptPolicy(agentType, projectPath string, cfg guard.PromptConfig) *protocol.RPCError
}

type queuedPrompt struct {
	QueueID          string
	AgentType        string
	SessionID        string
	ProjectPath      string
	Text             string
	Preview          string
	Images           []runtime.ResolvedImage
	ImageBytes       int64
	FileRefs         []protocol.PromptAttachment
	FilePaths        []string
	Patch            runtime.ConfigPatch
	CreatedAt        int64
	State            string // "queued" | "dispatching" | "paused"
	MarkRemoteOrigin bool
}

type sessionPromptQueue struct {
	agentType                 string
	sessionID                 string
	items                     []*queuedPrompt
	paused                    bool
	pauseReason               string
	draining                  bool
	interruptTargetID         string
	generation                uint64
	turnFinishedWhileDraining bool
	turnErrWhileDraining      error
	waitingBackgroundIdle     bool
}

// SetPolicyChecker attaches a ControlGuard-backed policy validator that is
// re-checked before auto-dispatching or inserting queued prompts.
func (m *Manager) SetPolicyChecker(p PromptPolicyChecker) {
	m.lifeMu.Lock()
	m.policy = p
	m.lifeMu.Unlock()
}

func (m *Manager) policyChecker() PromptPolicyChecker {
	m.lifeMu.Lock()
	p := m.policy
	m.lifeMu.Unlock()
	return p
}

func (m *Manager) validateQueuedPromptPolicy(agentType, projectPath string, patch runtime.ConfigPatch) *protocol.RPCError {
	promptCfg := guard.PromptConfig{
		PermissionMode: patch.PermissionMode,
		Model:          patch.Model,
		Effort:         patch.Effort,
		AgentMode:      patch.AgentMode,
	}
	if checker := m.policyChecker(); checker != nil {
		return checker.ValidatePromptPolicy(agentType, projectPath, promptCfg)
	}
	return guard.ValidatePromptPolicyFromConfig(m.currentConfig(), agentType, promptCfg)
}

func cloneStringPtr(s *string) *string {
	if s == nil {
		return nil
	}
	v := *s
	return &v
}

func cloneConfigPatch(p runtime.ConfigPatch) runtime.ConfigPatch {
	return runtime.ConfigPatch{
		PermissionMode:   cloneStringPtr(p.PermissionMode),
		Model:            cloneStringPtr(p.Model),
		Effort:           cloneStringPtr(p.Effort),
		AgentMode:        cloneStringPtr(p.AgentMode),
		AutoApproveTools: p.AutoApproveTools,
		ToolApprovalMode: p.ToolApprovalMode,
	}
}

func cloneResolvedImages(imgs []runtime.ResolvedImage) []runtime.ResolvedImage {
	if len(imgs) == 0 {
		return nil
	}
	out := make([]runtime.ResolvedImage, len(imgs))
	copy(out, imgs)
	return out
}

func extractProjectFileRefs(attachments []protocol.PromptAttachment) []protocol.PromptAttachment {
	var refs []protocol.PromptAttachment
	for _, att := range attachments {
		if strings.ToLower(strings.TrimSpace(att.Type)) != "project_file" {
			continue
		}
		refs = append(refs, protocol.PromptAttachment{
			Type:      "project_file",
			Name:      strings.TrimSpace(att.Name),
			Path:      strings.TrimSpace(att.Path),
			StartLine: att.StartLine,
			EndLine:   att.EndLine,
		})
	}
	return refs
}

func sanitizeQueuePauseReason(raw, fallback string) string {
	clean := protocol.SanitizeErrorSummaryMax(raw, maxQueuePauseReasonRunes)
	if clean == "" {
		clean = protocol.SanitizeErrorSummaryMax(fallback, maxQueuePauseReasonRunes)
	}
	if clean == "" {
		return "Auto-send paused"
	}
	return clean
}

func buildQueuedPromptPreview(text string, input runtime.PromptInput) string {
	if strings.TrimSpace(text) != "" {
		return adapters.TruncatePreview(text, maxQueuePreviewRunes)
	}
	fallback := formatPendingUserMarkdown(text, len(input.Images), input.Files)
	if strings.TrimSpace(fallback) != "" {
		return adapters.TruncatePreview(fallback, maxQueuePreviewRunes)
	}
	return adapters.TruncatePreview(derivePromptTitle(input), maxQueuePreviewRunes)
}

func (qp *queuedPrompt) toView() protocol.QueuedPromptView {
	var filePaths []string
	if len(qp.FilePaths) > 0 {
		filePaths = make([]string, len(qp.FilePaths))
		copy(filePaths, qp.FilePaths)
	}
	return protocol.QueuedPromptView{
		QueueID:         qp.QueueID,
		Text:            qp.Text,
		Preview:         qp.Preview,
		AttachmentCount: len(qp.Images) + len(qp.FileRefs),
		ImageCount:      len(qp.Images),
		FilePaths:       filePaths,
		CreatedAt:       qp.CreatedAt,
		State:           qp.State,
	}
}

func (q *sessionPromptQueue) viewsLocked() []protocol.QueuedPromptView {
	if q == nil || len(q.items) == 0 {
		return []protocol.QueuedPromptView{}
	}
	out := make([]protocol.QueuedPromptView, 0, len(q.items))
	for _, item := range q.items {
		out = append(out, item.toView())
	}
	return out
}

func (m *Manager) isPromptQueueEligible(agentType string, cs cachedSession, st *store.SessionState) bool {
	rt := m.runtimeMgr()
	if rt == nil || !rt.HasNativeDriver(agentType) {
		return false
	}
	if cs.mode == "local_tmux" {
		return false
	}
	if strings.TrimSpace(cs.rec.AppDataDir) != "" {
		return false
	}
	if st != nil && st.PendingRewindBeforeSeq > 0 {
		return false
	}
	return true
}

func (m *Manager) hasQueuedOrDraining(key string) bool {
	m.queueMu.Lock()
	q := m.promptQueues[key]
	has := q != nil && (len(q.items) > 0 || q.draining)
	m.queueMu.Unlock()
	return has
}

func (m *Manager) isPromptQueueDraining(key string) bool {
	m.queueMu.Lock()
	q := m.promptQueues[key]
	draining := q != nil && q.draining
	m.queueMu.Unlock()
	return draining
}

func (m *Manager) queuedPromptCount(key string) int {
	m.queueMu.Lock()
	q := m.promptQueues[key]
	n := 0
	if q != nil {
		n = len(q.items)
	}
	m.queueMu.Unlock()
	return n
}

func (m *Manager) queuedPromptViews(agentType, sessionID string) ([]protocol.QueuedPromptView, bool, string) {
	key := m.runs.Key(agentType, sessionID)
	m.queueMu.Lock()
	q := m.promptQueues[key]
	if q == nil || len(q.items) == 0 {
		m.queueMu.Unlock()
		return []protocol.QueuedPromptView{}, false, ""
	}
	views := q.viewsLocked()
	paused := q.paused
	reason := q.pauseReason
	m.queueMu.Unlock()
	return views, paused, reason
}

func (m *Manager) emitQueueUpdated(ctx context.Context, agentType, sessionID string) {
	if m.emit == nil {
		return
	}
	if m.state != nil {
		if st, err := m.state.Get(agentType, sessionID); err == nil && st != nil && st.Hidden {
			return
		}
	}
	if ctx == nil {
		ctx = m.baseCtx
		if ctx == nil {
			ctx = context.Background()
		}
	}
	views, paused, reason := m.queuedPromptViews(agentType, sessionID)
	_ = m.emit(ctx, protocol.EventSessionQueueUpdated, protocol.SessionQueueUpdatedEvent{
		MachineID:     m.currentConfig().MachineID,
		AgentType:     agentType,
		SessionID:     sessionID,
		QueuedPrompts: views,
		QueuePaused:   paused,
		PauseReason:   reason,
	})
}

func (m *Manager) enqueueQueuedPrompt(
	ctx context.Context,
	agentType, sessionID string,
	cs cachedSession,
	text string,
	attachments []protocol.PromptAttachment,
	patch runtime.ConfigPatch,
) (*protocol.SendPromptResponse, *protocol.RPCError) {
	if m.isStopping() {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session watcher is shutting down"}
	}
	// Validate text, images (base64/MIME/size), and @file references (symlink/secret/size) fast on RPC.
	input, rpcErr := m.resolvePromptInput(cs.rec.ProjectPath, text, attachments)
	if rpcErr != nil {
		return nil, rpcErr
	}

	var imgBytes int64
	for _, img := range input.Images {
		imgBytes += int64(img.SizeBytes)
	}
	fileRefs := extractProjectFileRefs(attachments)
	var filePaths []string
	if len(input.Files) > 0 {
		filePaths = make([]string, 0, len(input.Files))
		for _, f := range input.Files {
			if rel := strings.TrimSpace(f.RelPath); rel != "" {
				filePaths = append(filePaths, rel)
			}
		}
	}

	queueID := "qp-" + uuid.NewString()
	item := &queuedPrompt{
		QueueID:          queueID,
		AgentType:        agentType,
		SessionID:        sessionID,
		ProjectPath:      cs.rec.ProjectPath,
		Text:             text,
		Preview:          buildQueuedPromptPreview(text, input),
		Images:           cloneResolvedImages(input.Images),
		ImageBytes:       imgBytes,
		FileRefs:         fileRefs,
		FilePaths:        filePaths,
		Patch:            cloneConfigPatch(patch),
		CreatedAt:        m.now().Unix(),
		State:            "queued",
		MarkRemoteOrigin: true,
	}

	key := m.runs.Key(agentType, sessionID)
	bgRunning := m.IsAdapterBackgroundRunning(agentType, sessionID)
	m.queueMu.Lock()
	if m.promptQueues == nil {
		m.promptQueues = make(map[string]*sessionPromptQueue)
	}
	q := m.promptQueues[key]
	if q != nil && len(q.items) >= maxQueuedPromptsPerSession {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("pending prompt queue full (max %d per session)", maxQueuedPromptsPerSession),
		}
	}
	if m.totalQueuedImageBytes+imgBytes > maxTotalQueuedImageBytes {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: "pending prompt queue image memory limit exceeded (max 24 MiB)",
		}
	}
	if q == nil {
		q = &sessionPromptQueue{
			agentType: agentType,
			sessionID: sessionID,
		}
		m.promptQueues[key] = q
	}
	if bgRunning {
		q.waitingBackgroundIdle = true
	}
	if q.paused {
		item.State = "paused"
	}
	q.items = append(q.items, item)
	m.totalQueuedImageBytes += imgBytes

	view := item.toView()
	views := q.viewsLocked()
	paused := q.paused
	reason := q.pauseReason
	wasDraining := q.draining
	m.queueMu.Unlock()

	m.recordAudit("enqueue_prompt", "ok", fmt.Sprintf("agent=%s session=%s queue_id=%s images=%d files=%d queue_len=%d",
		agentType, sessionID, queueID, len(item.Images), len(item.FileRefs), len(views)))
	m.emitQueueUpdated(ctx, agentType, sessionID)
	m.NotifySessionStateChanged(ctx, agentType, sessionID)

	// Guard against the race where the active turn or background work completed while resolvePromptInput was running.
	if !paused && !wasDraining && !m.isStopping() {
		latestCS := cs
		if cur, ok := m.getCachedSession(key); ok {
			latestCS = cur
		}
		if m.checkSessionIdle(agentType, sessionID, latestCS) == nil {
			m.queueMu.Lock()
			if qCur := m.promptQueues[key]; qCur != nil && qCur.waitingBackgroundIdle {
				qCur.waitingBackgroundIdle = false
			}
			m.queueMu.Unlock()
			m.tryStartFIFOOrTargetDispatch(agentType, sessionID, "")
		}
	}

	return &protocol.SendPromptResponse{
		OK:            true,
		Queued:        true,
		QueuedPrompt:  &view,
		QueuedPrompts: views,
		QueuePaused:   paused,
		PauseReason:   reason,
	}, nil
}

// CancelQueuedPrompt removes a pending queued prompt by queueID for a session.
func (m *Manager) CancelQueuedPrompt(ctx context.Context, agentType, sessionID, queueID string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	queueID = strings.TrimSpace(queueID)
	if agentType == "" || sessionID == "" || queueID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and queue_id are required"}
	}
	if _, _, rpcErr := m.lookupSessionForAction(agentType, sessionID); rpcErr != nil {
		return nil, rpcErr
	}

	key := m.runs.Key(agentType, sessionID)
	m.queueMu.Lock()
	q := m.promptQueues[key]
	if q == nil {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "queued prompt not found"}
	}
	idx := -1
	for i, item := range q.items {
		if item.QueueID == queueID {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "queued prompt not found"}
	}
	removed := q.items[idx]
	q.items = append(q.items[:idx], q.items[idx+1:]...)
	m.subtractQueuedImageBytesLocked(removed.ImageBytes)
	if q.interruptTargetID == queueID {
		q.interruptTargetID = ""
	}
	if len(q.items) == 0 && !q.draining {
		q.paused = false
		q.pauseReason = ""
		q.interruptTargetID = ""
		delete(m.promptQueues, key)
	}
	views := q.viewsLocked()
	paused := q.paused
	reason := q.pauseReason
	if len(views) == 0 {
		paused = false
		reason = ""
	}
	m.queueMu.Unlock()

	m.recordAudit("cancel_queued_prompt", "ok", fmt.Sprintf("agent=%s session=%s queue_id=%s remaining=%d",
		agentType, sessionID, queueID, len(views)))
	m.emitQueueUpdated(ctx, agentType, sessionID)
	m.NotifySessionStateChanged(ctx, agentType, sessionID)

	return &protocol.QueuedPromptActionResponse{
		OK:            true,
		QueuedPrompts: views,
		QueuePaused:   paused,
		PauseReason:   reason,
	}, nil
}

// InsertQueuedPrompt (Stop & Send) prioritizes queueID to the front of the queue,
// cancels any active native turn, and dispatches queueID once the session settles to idle.
func (m *Manager) InsertQueuedPrompt(ctx context.Context, agentType, sessionID, queueID string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError) {
	agentType = strings.TrimSpace(agentType)
	sessionID = strings.TrimSpace(sessionID)
	queueID = strings.TrimSpace(queueID)
	if agentType == "" || sessionID == "" || queueID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "agent, session_id, and queue_id are required"}
	}
	if m.isStopping() {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "session watcher is shutting down"}
	}

	key := m.runs.Key(agentType, sessionID)
	if !m.tryAcquireSessionOp(key) {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "another session mutation is already in progress"}
	}
	defer m.releaseSessionOp(key)

	cs, st, rpcErr := m.lookupSessionForAction(agentType, sessionID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if st != nil && st.PendingRewindBeforeSeq > 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session has a pending rewind; send or cancel rewind first"}
	}
	if !m.isPromptQueueEligible(agentType, cs, st) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "prompt queueing requires native interactive runtime"}
	}

	// Pre-check item existence and re-verify ControlGuard policy BEFORE cancelling any running turn.
	m.queueMu.Lock()
	q := m.promptQueues[key]
	if q == nil {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "queued prompt not found"}
	}
	if q.draining {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "a queued prompt is currently being dispatched"}
	}
	var preTarget *queuedPrompt
	for _, item := range q.items {
		if item.QueueID == queueID {
			preTarget = item
			break
		}
	}
	if preTarget == nil {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "queued prompt not found"}
	}
	targetPatch := cloneConfigPatch(preTarget.Patch)
	m.queueMu.Unlock()

	if policyErr := m.validateQueuedPromptPolicy(agentType, cs.rec.ProjectPath, targetPatch); policyErr != nil {
		return nil, policyErr
	}

	rt := m.runtimeMgr()
	rtBusy := rt != nil && rt.IsSessionBusy(agentType, sessionID)
	idleErr := m.checkSessionIdle(agentType, sessionID, cs)
	if !rtBusy && idleErr != nil {
		return nil, idleErr
	}

	var immediateItem *queuedPrompt
	var immediateGen uint64

	m.queueMu.Lock()
	q = m.promptQueues[key]
	if q == nil {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "queued prompt not found"}
	}
	if q.draining {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "a queued prompt is currently being dispatched"}
	}
	idx := -1
	for i, item := range q.items {
		if item.QueueID == queueID {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.queueMu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "queued prompt not found"}
	}

	target := q.items[idx]
	if idx > 0 {
		copy(q.items[1:idx+1], q.items[0:idx])
		q.items[0] = target
	}
	q.paused = false
	q.pauseReason = ""
	for i := 1; i < len(q.items); i++ {
		q.items[i].State = "queued"
	}

	if rtBusy {
		target.State = "dispatching"
		q.interruptTargetID = queueID
	} else {
		target.State = "dispatching"
		q.items = q.items[1:]
		q.interruptTargetID = ""
		q.waitingBackgroundIdle = false
		q.draining = true
		q.turnFinishedWhileDraining = false
		q.turnErrWhileDraining = nil
		immediateItem = target
		immediateGen = q.generation
	}
	m.queueMu.Unlock()

	if immediateItem != nil {
		m.recordAudit("insert_queued_prompt", "ok", fmt.Sprintf("agent=%s session=%s queue_id=%s mode=immediate",
			agentType, sessionID, queueID))
		m.emitQueueUpdated(ctx, agentType, sessionID)
		m.NotifySessionStateChanged(ctx, agentType, sessionID)
		m.launchQueuedDispatch(immediateItem, immediateGen)

		views, paused, reason := m.queuedPromptViews(agentType, sessionID)
		return &protocol.QueuedPromptActionResponse{
			OK:            true,
			QueuedPrompts: views,
			QueuePaused:   paused,
			PauseReason:   reason,
		}, nil
	}

	// Active native turn in progress: cancel it now and wait for either sync idle
	// transition (e.g. waiting_input -> idle) or async OnTurnFinished settlement.
	cancelErr := rt.CancelTurn(ctx, agentType, sessionID)
	if cancelErr != nil && cancelErr.Code != protocol.ErrNotFound {
		m.queueMu.Lock()
		if curQ := m.promptQueues[key]; curQ != nil && curQ.interruptTargetID == queueID {
			curQ.interruptTargetID = ""
			curQ.paused = true
			curQ.pauseReason = sanitizeQueuePauseReason(cancelErr.Message, "Failed to interrupt active turn")
			for _, it := range curQ.items {
				it.State = "paused"
			}
		}
		m.queueMu.Unlock()
		m.emitQueueUpdated(ctx, agentType, sessionID)
		m.NotifySessionStateChanged(ctx, agentType, sessionID)
		return nil, cancelErr
	}

	// If CancelTurn transitioned waiting_input -> idle synchronously (without firing OnTurnFinished)
	// or the turn already settled before CancelTurn returned, claim interruptTargetID atomically.
	// If OnNativeTurnFinished already claimed interruptTargetID concurrently, this is a safe no-op.
	if !rt.IsSessionBusy(agentType, sessionID) {
		m.tryStartFIFOOrTargetDispatch(agentType, sessionID, queueID)
	}

	m.recordAudit("insert_queued_prompt", "ok", fmt.Sprintf("agent=%s session=%s queue_id=%s mode=interrupt",
		agentType, sessionID, queueID))
	m.emitQueueUpdated(ctx, agentType, sessionID)
	m.NotifySessionStateChanged(ctx, agentType, sessionID)

	views, paused, reason := m.queuedPromptViews(agentType, sessionID)
	return &protocol.QueuedPromptActionResponse{
		OK:            true,
		QueuedPrompts: views,
		QueuePaused:   paused,
		PauseReason:   reason,
	}, nil
}

// PauseAllPromptQueues pauses every non-empty or in-flight prompt queue on the daemon
// (invoked when the machine switches into read-only kill-switch mode).
func (m *Manager) PauseAllPromptQueues(ctx context.Context, reason string) {
	cleanReason := sanitizeQueuePauseReason(reason, "Machine switched to read-only mode")
	type affectedSession struct {
		agentType string
		sessionID string
	}
	var affected []affectedSession

	m.queueMu.Lock()
	for _, q := range m.promptQueues {
		if q == nil || (len(q.items) == 0 && !q.draining && q.interruptTargetID == "") {
			continue
		}
		q.paused = true
		q.pauseReason = cleanReason
		q.interruptTargetID = ""
		for _, item := range q.items {
			item.State = "paused"
		}
		affected = append(affected, affectedSession{agentType: q.agentType, sessionID: q.sessionID})
	}
	m.queueMu.Unlock()

	if len(affected) == 0 {
		return
	}
	m.recordAudit("prompt_queues_paused_all", "ok", fmt.Sprintf("count=%d reason=%s", len(affected), cleanReason))
	for _, s := range affected {
		m.emitQueueUpdated(ctx, s.agentType, s.sessionID)
		m.NotifySessionStateChanged(ctx, s.agentType, s.sessionID)
	}
}

func (m *Manager) pauseSessionPromptQueue(ctx context.Context, agentType, sessionID, reason string) bool {
	key := m.runs.Key(agentType, sessionID)
	cleanReason := sanitizeQueuePauseReason(reason, "Session was stopped")
	changed := false

	m.queueMu.Lock()
	if q := m.promptQueues[key]; q != nil && (len(q.items) > 0 || q.draining || q.interruptTargetID != "") {
		q.paused = true
		q.pauseReason = cleanReason
		q.interruptTargetID = ""
		for _, item := range q.items {
			item.State = "paused"
		}
		changed = true
	}
	m.queueMu.Unlock()

	if changed {
		m.emitQueueUpdated(ctx, agentType, sessionID)
		m.NotifySessionStateChanged(ctx, agentType, sessionID)
	}
	return changed
}

func (m *Manager) clearPromptQueue(ctx context.Context, agentType, sessionID string) bool {
	key := m.runs.Key(agentType, sessionID)
	return m.clearPromptQueueByKey(ctx, key, agentType, sessionID)
}

func (m *Manager) clearPromptQueueByKey(ctx context.Context, key, agentType, sessionID string) bool {
	var hadItems bool
	m.queueMu.Lock()
	if q := m.promptQueues[key]; q != nil {
		if agentType == "" {
			agentType = q.agentType
		}
		if sessionID == "" {
			sessionID = q.sessionID
		}
		if len(q.items) > 0 || q.paused || q.interruptTargetID != "" {
			hadItems = true
		}
		for _, item := range q.items {
			m.subtractQueuedImageBytesLocked(item.ImageBytes)
		}
		q.items = nil
		q.paused = false
		q.pauseReason = ""
		q.interruptTargetID = ""
		q.waitingBackgroundIdle = false
		q.turnFinishedWhileDraining = false
		q.turnErrWhileDraining = nil
		q.generation++
		if !q.draining {
			delete(m.promptQueues, key)
		}
	}
	m.queueMu.Unlock()

	if hadItems && agentType != "" && sessionID != "" {
		m.emitQueueUpdated(ctx, agentType, sessionID)
	}
	return hadItems
}

func (m *Manager) clearAllPromptQueues() {
	m.queueMu.Lock()
	for key, q := range m.promptQueues {
		if q != nil {
			q.generation++
			q.items = nil
			q.paused = false
			q.pauseReason = ""
			q.interruptTargetID = ""
			q.turnFinishedWhileDraining = false
			q.turnErrWhileDraining = nil
		}
		delete(m.promptQueues, key)
	}
	m.totalQueuedImageBytes = 0
	m.queueMu.Unlock()
}

func (m *Manager) subtractQueuedImageBytesLocked(n int64) {
	if n <= 0 {
		return
	}
	m.totalQueuedImageBytes -= n
	if m.totalQueuedImageBytes < 0 {
		m.totalQueuedImageBytes = 0
	}
}
