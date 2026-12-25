package taskhub

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type draftTurnResult struct {
	err error
}

type draftSessionState struct {
	doneCh              chan draftTurnResult
	handledInteractions map[string]struct{}
	autoDenyCount       int
	aborted             bool
}

func buildTaskHubInternalRoots(globalDir string) []string {
	globalDir = strings.TrimSpace(globalDir)
	if globalDir == "" {
		return nil
	}
	cleanGlobal := filepath.Clean(globalDir)
	roots := []string{filepath.Join(cleanGlobal, "taskhub", "_drafts")}
	if eval, err := filepath.EvalSymlinks(cleanGlobal); err == nil {
		resolved := filepath.Clean(eval)
		if resolved != cleanGlobal {
			roots = append(roots, filepath.Join(resolved, "taskhub", "_drafts"))
		}
	}
	return roots
}

func isPathWithin(root, target string) bool {
	if root == "" || target == "" {
		return false
	}
	cleanRoot := filepath.Clean(root)
	cleanTarget := filepath.Clean(target)
	if cleanTarget == cleanRoot {
		return true
	}
	prefix := cleanRoot
	if !strings.HasSuffix(prefix, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(cleanTarget, prefix)
}

// IsInternalPath reports whether projectPath lies inside Hydra's internal TaskHub
// draft scratch directory (<GlobalDir>/taskhub/_drafts).
func (m *Manager) IsInternalPath(projectPath string) bool {
	if m == nil || strings.TrimSpace(projectPath) == "" {
		return false
	}
	roots := m.internalRoots
	if len(roots) == 0 && m.opts.GlobalDir != "" {
		roots = buildTaskHubInternalRoots(m.opts.GlobalDir)
	}
	if len(roots) == 0 {
		return false
	}
	cleanTarget := filepath.Clean(projectPath)
	for _, root := range roots {
		if isPathWithin(root, cleanTarget) {
			return true
		}
	}
	if eval, err := filepath.EvalSymlinks(cleanTarget); err == nil {
		resolved := filepath.Clean(eval)
		if resolved != cleanTarget {
			for _, root := range roots {
				if isPathWithin(root, resolved) {
					return true
				}
			}
		}
	}
	return false
}

func (m *Manager) ensureDraftScratchDir() (string, error) {
	if strings.TrimSpace(m.opts.GlobalDir) == "" {
		return "", fmt.Errorf("global dir is not configured")
	}
	if err := os.MkdirAll(m.opts.GlobalDir, 0o700); err != nil {
		return "", fmt.Errorf("create global dir: %w", err)
	}
	resolvedGlobal, err := filepath.EvalSymlinks(m.opts.GlobalDir)
	if err != nil {
		return "", fmt.Errorf("resolve global dir: %w", err)
	}
	cur := filepath.Clean(resolvedGlobal)
	for _, part := range []string{"taskhub", "_drafts"} {
		cur = filepath.Join(cur, part)
		if info, lErr := os.Lstat(cur); lErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return "", fmt.Errorf("symlink not permitted in draft scratch dir %q", cur)
			}
			if !info.IsDir() {
				return "", fmt.Errorf("expected directory at draft scratch path %q", cur)
			}
		} else if os.IsNotExist(lErr) {
			if mkErr := os.Mkdir(cur, 0o700); mkErr != nil {
				if !os.IsExist(mkErr) {
					return "", fmt.Errorf("create draft scratch dir %q: %w", cur, mkErr)
				}
				info2, lErr2 := os.Lstat(cur)
				if lErr2 != nil {
					return "", fmt.Errorf("stat draft scratch dir %q: %w", cur, lErr2)
				}
				if info2.Mode()&os.ModeSymlink != 0 {
					return "", fmt.Errorf("symlink not permitted in draft scratch dir %q", cur)
				}
				if !info2.IsDir() {
					return "", fmt.Errorf("expected directory at draft scratch path %q", cur)
				}
			}
		} else {
			return "", fmt.Errorf("stat draft scratch dir %q: %w", cur, lErr)
		}
	}
	return cur, nil
}

func (m *Manager) beginPendingDraftCreate() {
	m.mu.Lock()
	m.pendingDraftCreates++
	m.mu.Unlock()
}

func (m *Manager) endPendingDraftCreate() {
	m.mu.Lock()
	m.endPendingDraftCreateLocked()
	m.mu.Unlock()
}

func (m *Manager) endPendingDraftCreateLocked() {
	if m.pendingDraftCreates > 0 {
		m.pendingDraftCreates--
	}
	if m.pendingDraftCreates == 0 {
		clear(m.earlyDraftTurnFinish)
		clear(m.earlyDraftInteract)
		clear(m.earlyDraftPermDec)
	}
}

func (m *Manager) executeHeadlessDraftSession(ctx context.Context, jobID string, attempt int, req protocol.StartTaskHubDraftRequest) (string, error) {
	draftDir, err := m.ensureDraftScratchDir()
	if err != nil {
		return "", err
	}
	promptText, err := m.buildTaskHubDraftPrompt(req)
	if err != nil {
		return "", err
	}

	perm := protocol.PermissionModeReadOnly
	patch := runtime.ConfigPatch{
		PermissionMode:   &perm,
		ToolApprovalMode: runtime.ToolApprovalDeny,
		UseBotBroker:     true,
	}
	if req.Model != "" {
		model := req.Model
		patch.Model = &model
	}
	if req.Effort != "" {
		effort := req.Effort
		patch.Effort = &effort
	}

	if !m.updateDraftJobPhase(jobID, attempt, protocol.TaskHubDraftPhaseGenerating, "Generating structured blueprint") {
		return "", context.Canceled
	}

	m.beginPendingDraftCreate()
	creatingDraft := true
	defer func() {
		if creatingDraft {
			m.endPendingDraftCreate()
		}
	}()

	sessionID, _, rpcErr := m.rt.CreateSession(ctx, req.CLI, draftDir, runtime.PromptInput{Text: promptText}, patch)
	if rpcErr != nil {
		return "", fmt.Errorf("start draft session: %s", rpcErr.Message)
	}

	key := runtime.SessionKey{AgentType: req.CLI, SessionID: sessionID}
	doneCh := make(chan draftTurnResult, 1)
	var earlyItems []protocol.PendingInteraction
	var earlyPermDecs []runtime.PermissionDecision

	m.mu.Lock()
	m.knownDraftSessions[key] = struct{}{}
	if rec, ok := m.draftJobs[jobID]; ok && rec.job.Attempt == attempt {
		rec.sessionKey = key
	}
	if earlyErr, ok := m.earlyDraftTurnFinish[key]; ok {
		delete(m.earlyDraftTurnFinish, key)
		delete(m.earlyDraftInteract, key)
		delete(m.earlyDraftPermDec, key)
		doneCh <- draftTurnResult{err: earlyErr}
	} else {
		m.draftSessions[key] = &draftSessionState{
			doneCh:              doneCh,
			handledInteractions: make(map[string]struct{}),
		}
		if items, ok := m.earlyDraftInteract[key]; ok {
			earlyItems = append([]protocol.PendingInteraction(nil), items...)
			delete(m.earlyDraftInteract, key)
		}
		if decs, ok := m.earlyDraftPermDec[key]; ok {
			earlyPermDecs = append([]runtime.PermissionDecision(nil), decs...)
			delete(m.earlyDraftPermDec, key)
		}
	}
	creatingDraft = false
	m.endPendingDraftCreateLocked()
	m.mu.Unlock()

	if m.store != nil {
		_ = m.store.RecordDraftSession(context.Background(), req.CLI, sessionID)
	}

	for _, dec := range earlyPermDecs {
		m.handleDraftPermissionDecision(key, dec)
	}
	for _, item := range earlyItems {
		m.dispatchDraftInteraction(key, item)
	}
	if lister, ok := m.rt.(PendingInteractionLister); ok && lister != nil {
		for _, item := range lister.PendingInteractions(req.CLI, sessionID) {
			m.dispatchDraftInteraction(key, item)
		}
	}

	defer func() {
		m.mu.Lock()
		delete(m.draftSessions, key)
		delete(m.earlyDraftInteract, key)
		delete(m.earlyDraftPermDec, key)
		m.mu.Unlock()
		m.rt.CloseSession(context.Background(), req.CLI, sessionID)
	}()

	select {
	case res := <-doneCh:
		if res.err != nil {
			return "", fmt.Errorf("draft turn failed: %w", res.err)
		}
	case <-ctx.Done():
		_ = m.rt.CancelTurn(context.Background(), req.CLI, sessionID)
		return "", ctx.Err()
	}

	rawText := ""
	if reader, ok := m.rt.(DraftOutputReader); ok && reader != nil {
		rawText = strings.TrimSpace(reader.LastCompletedMarkdown(req.CLI, sessionID))
		if rawText == "" {
			live, liveErr := reader.GetSessionLiveState(ctx, req.CLI, sessionID, draftDir, false)
			if liveErr != nil {
				return "", fmt.Errorf("read draft output: %s", liveErr.Message)
			}
			rawText = extractDraftLiveStateText(live)
		}
	}
	if strings.TrimSpace(rawText) == "" {
		return "", fmt.Errorf("AI draft returned empty output")
	}
	return rawText, nil
}

func extractDraftLiveStateText(live *protocol.SessionLiveState) string {
	if live == nil {
		return ""
	}
	var parts []string
	for _, seg := range live.LiveSegments {
		if t := strings.TrimSpace(seg.Markdown); t != "" {
			parts = append(parts, t)
		}
	}
	if len(parts) > 0 {
		return strings.TrimSpace(strings.Join(parts, "\n\n"))
	}
	return strings.TrimSpace(live.StreamingMarkdown)
}

// --- Headless PR #185 Draft Interaction & Circuit-Breaker Guards ---

func (m *Manager) dispatchDraftInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	m.wg.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.wg.Done()
		m.handleDraftInteraction(key, item)
	}()
}

func (m *Manager) recordDraftAudit(status, detail string) {
	if m.guard != nil {
		m.guard.RecordAudit("taskhub_draft_interaction", status, detail)
	}
}

func (m *Manager) abortDraftSession(key runtime.SessionKey, doneCh chan draftTurnResult, err error) {
	select {
	case doneCh <- draftTurnResult{err: err}:
	default:
	}
	if m.rt != nil {
		_ = m.rt.CancelTurn(context.Background(), key.AgentType, key.SessionID)
	}
}

func (m *Manager) handleDraftInteraction(key runtime.SessionKey, item protocol.PendingInteraction) {
	interactionID := strings.TrimSpace(item.InteractionID)
	m.mu.Lock()
	ds, ok := m.draftSessions[key]
	if !ok || ds == nil || ds.aborted {
		m.mu.Unlock()
		return
	}
	if interactionID != "" {
		if _, seen := ds.handledInteractions[interactionID]; seen {
			m.mu.Unlock()
			return
		}
		ds.handledInteractions[interactionID] = struct{}{}
	}
	rejectOpt := pickDraftRejectOption(key.AgentType, item)
	if rejectOpt == "" {
		ds.aborted = true
		delete(m.draftSessions, key)
		doneCh := ds.doneCh
		m.mu.Unlock()
		reason := "no_reject_option"
		if strings.EqualFold(strings.TrimSpace(item.Kind), "question") {
			reason = "interactive_question"
		}
		m.recordDraftAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s kind=%s title=%q reason=%s", key.AgentType, key.SessionID, interactionID, item.Kind, strings.TrimSpace(item.Title), reason))
		m.abortDraftSession(key, doneCh, fmt.Errorf("headless draft aborted: runtime requested non-deniable %s (%q)", reason, strings.TrimSpace(item.Title)))
		return
	}
	ds.autoDenyCount++
	denyCount := ds.autoDenyCount
	if denyCount > maxDraftAutoDenies {
		ds.aborted = true
		delete(m.draftSessions, key)
		doneCh := ds.doneCh
		m.mu.Unlock()
		m.recordDraftAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s title=%q reason=auto_deny_limit count=%d", key.AgentType, key.SessionID, interactionID, strings.TrimSpace(item.Title), denyCount))
		m.abortDraftSession(key, doneCh, fmt.Errorf("headless draft aborted: model repeatedly attempted restricted tool calls (%d auto-denied)", denyCount))
		return
	}
	doneCh := ds.doneCh
	m.mu.Unlock()

	m.recordDraftAudit("auto_denied", fmt.Sprintf("agent=%s session=%s interaction=%s option=%s title=%q reason=headless_non_interactive count=%d", key.AgentType, key.SessionID, interactionID, rejectOpt, strings.TrimSpace(item.Title), denyCount))

	respCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rpcErr := m.rt.RespondInteraction(respCtx, key.AgentType, key.SessionID, runtime.InteractionResponse{
		InteractionID: interactionID,
		Decision:      rejectOpt,
	})
	if rpcErr != nil && rpcErr.Code != protocol.ErrNotFound {
		m.mu.Lock()
		shouldAbort := false
		if cur, still := m.draftSessions[key]; still && cur == ds && !cur.aborted {
			cur.aborted = true
			delete(m.draftSessions, key)
			shouldAbort = true
		}
		m.mu.Unlock()
		if shouldAbort {
			m.recordDraftAudit("aborted", fmt.Sprintf("agent=%s session=%s interaction=%s option=%s reason=respond_failed err=%q", key.AgentType, key.SessionID, interactionID, rejectOpt, rpcErr.Message))
			m.abortDraftSession(key, doneCh, fmt.Errorf("headless draft aborted: failed to auto-deny tool approval (%s): %s", rpcErr.Code, rpcErr.Message))
		}
	}
}

func (m *Manager) handleDraftPermissionDecision(key runtime.SessionKey, dec runtime.PermissionDecision) {
	m.mu.Lock()
	ds, isDraft := m.draftSessions[key]
	if !isDraft || ds == nil || ds.aborted {
		m.mu.Unlock()
		return
	}
	var abortErr error
	var auditDetail string
	var auditAutoDenied string
	switch {
	case dec.Verdict == "auto_denied" && dec.Reason == "headless_non_interactive":
		ds.autoDenyCount++
		if ds.autoDenyCount > maxDraftAutoDenies {
			ds.aborted = true
			delete(m.draftSessions, key)
			abortErr = fmt.Errorf("headless draft aborted: model repeatedly attempted restricted tool calls (%d auto-denied)", ds.autoDenyCount)
			auditDetail = fmt.Sprintf("agent=%s session=%s tool=%q reason=auto_deny_limit count=%d", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), ds.autoDenyCount)
		} else {
			auditAutoDenied = fmt.Sprintf("agent=%s session=%s tool=%q option=%s reason=headless_non_interactive count=%d", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), dec.OptionID, ds.autoDenyCount)
		}
	case dec.Verdict == "cancelled" && (dec.Reason == "headless_no_reject_option" || dec.Reason == "headless_interactive_question"):
		ds.aborted = true
		delete(m.draftSessions, key)
		abortErr = fmt.Errorf("headless draft aborted: runtime requested non-deniable interaction (%s: %q)", dec.Reason, strings.TrimSpace(dec.ToolTitle))
		auditDetail = fmt.Sprintf("agent=%s session=%s tool=%q reason=%s", key.AgentType, key.SessionID, strings.TrimSpace(dec.ToolTitle), dec.Reason)
	}
	doneCh := ds.doneCh
	shuttingDown := m.shuttingDown
	if abortErr != nil && !shuttingDown {
		m.wg.Add(1)
	}
	m.mu.Unlock()

	if auditAutoDenied != "" {
		m.recordDraftAudit("auto_denied", auditAutoDenied)
	}
	if abortErr == nil {
		return
	}
	m.recordDraftAudit("aborted", auditDetail)
	if shuttingDown {
		select {
		case doneCh <- draftTurnResult{err: abortErr}:
		default:
		}
		return
	}
	go func() {
		defer m.wg.Done()
		m.abortDraftSession(key, doneCh, abortErr)
	}()
}

func pickDraftRejectOption(agentType string, item protocol.PendingInteraction) string {
	if strings.EqualFold(strings.TrimSpace(item.Kind), "question") {
		return ""
	}
	fallback := ""
	for _, opt := range item.Options {
		scope := strings.ToLower(strings.TrimSpace(opt.Scope))
		if scope == "" {
			scope = clidesc.ClassifyOptionScope(agentType, opt.ID, "")
		}
		if scope != clidesc.OptionScopeReject {
			continue
		}
		normID := strings.ToLower(strings.TrimSpace(opt.ID))
		if normID == "reject_once" || normID == "decline" || normID == "deny" || normID == "reject" {
			return opt.ID
		}
		if fallback == "" {
			fallback = opt.ID
		}
	}
	return fallback
}
