package watcher

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	rebindContextStartTag = "<actrls_rebind_context>"
	rebindContextEndTag   = "</actrls_rebind_context>"
	maxRebindContextChars = 60000
)

func parseHistoryPrefix(raw string) []protocol.ContentMessage {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var msgs []protocol.ContentMessage
	if err := json.Unmarshal([]byte(raw), &msgs); err != nil {
		return nil
	}
	return msgs
}

func marshalHistoryPrefix(msgs []protocol.ContentMessage) string {
	if len(msgs) == 0 {
		return ""
	}
	norm := make([]protocol.ContentMessage, len(msgs))
	for i, msg := range msgs {
		msg.Seq = int64(i + 1)
		msg.HasCheckpoint = false
		norm[i] = msg
	}
	b, err := json.Marshal(norm)
	if err != nil {
		return ""
	}
	return string(b)
}

// buildRebindContextEnvelope serializes prior visible turns into a bounded wrapper
// prepended to the first prompt of a replacement/forked ACP session.
func buildRebindContextEnvelope(prefix []protocol.ContentMessage) string {
	if len(prefix) == 0 {
		return ""
	}
	blocks := make([]string, 0, len(prefix))
	for _, msg := range prefix {
		roleLabel := "Assistant"
		if msg.Role == "user" {
			roleLabel = "User"
		}
		md := strings.TrimSpace(msg.Markdown)
		if md == "" {
			continue
		}
		blocks = append(blocks, fmt.Sprintf("[%s]\n%s", roleLabel, md))
	}
	if len(blocks) == 0 {
		return ""
	}

	// Keep the most recent turns within maxRebindContextChars so context windows never overflow.
	total := 0
	kept := make([]string, 0, len(blocks))
	truncated := false
	for i := len(blocks) - 1; i >= 0; i-- {
		blk := blocks[i]
		if total+len(blk) > maxRebindContextChars && len(kept) > 0 {
			truncated = true
			break
		}
		if len(blk) > maxRebindContextChars {
			blk = blk[len(blk)-maxRebindContextChars:]
			truncated = true
		}
		kept = append(kept, blk)
		total += len(blk)
	}
	for i, j := 0, len(kept)-1; i < j; i, j = i+1, j-1 {
		kept[i], kept[j] = kept[j], kept[i]
	}

	var b strings.Builder
	b.WriteString(rebindContextStartTag)
	b.WriteString("\nThe user returned to an earlier point in this conversation. Treat the following messages as the exact prior conversation history before the user's next message:\n\n")
	if truncated {
		b.WriteString("[... earlier turns omitted ...]\n\n")
	}
	b.WriteString(strings.Join(kept, "\n\n"))
	b.WriteString("\n")
	b.WriteString(rebindContextEndTag)
	return b.String()
}

// stripRebindContextEnvelope strips our hidden context wrapper from the first user prompt
// on disk so the user never sees injected prompt boilerplate in the chat timeline.
func stripRebindContextEnvelope(md string) string {
	trimmed := strings.TrimSpace(md)
	if !strings.HasPrefix(trimmed, rebindContextStartTag) {
		return md
	}
	startIdx := 0
	endIdx := strings.LastIndex(trimmed, rebindContextEndTag)
	if endIdx <= startIdx || endIdx < len(rebindContextStartTag) {
		return md
	}
	rest := strings.TrimSpace(trimmed[endIdx+len(rebindContextEndTag):])
	return rest
}

// RewindSession handles conversation rewind (Codex native `thread/revert` or ACP lazy rebind),
// workspace checkpoint restoration (with automatic pre_restore snapshot), pending-rewind cancellation,
// and one-click undo of a previous workspace restore.
func (m *Manager) RewindSession(ctx context.Context, req protocol.RewindSessionPayload) (*protocol.RewindSessionResponse, *protocol.RPCError) {
	m.invalidateTmuxCache()
	agentType := strings.TrimSpace(req.Agent)
	sessionID := strings.TrimSpace(req.SessionID)
	key := m.runs.Key(agentType, sessionID)
	if !m.tryAcquireSessionOp(key) {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "another session mutation is already in progress"}
	}
	defer m.releaseSessionOp(key)

	cs, st, rpcErr := m.lookupSessionForAction(agentType, sessionID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if busyErr := m.checkSessionIdle(agentType, sessionID, cs); busyErr != nil {
		return nil, busyErr
	}
	if m.isPromptQueueDraining(key) {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is dispatching a queued prompt"}
	}

	// 1. Cancel pending ACP rewind (zero-cost undo before sending).
	if req.CancelPendingRewind {
		return m.cancelPendingRewind(ctx, agentType, sessionID, cs)
	}

	// 2. Undo a previous workspace restore using its pre_restore checkpoint ID.
	if cpID := strings.TrimSpace(req.RestoreCheckpointID); cpID != "" {
		return m.undoWorkspaceRestore(ctx, agentType, sessionID, cs, cpID)
	}

	if req.TargetSeq <= 0 || (!req.RewindConversation && !req.RestoreWorkspace) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "target_seq and at least one of rewind_conversation or restore_workspace are required"}
	}

	allMsgs, err := m.readFullDisplayMessages(agentType, sessionID, cs, st, false)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	targetMsg, userTurnIdx := findUserTurnOrdinal(allMsgs, req.TargetSeq)
	if targetMsg == nil || targetMsg.Role != "user" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "target_seq must reference a user message"}
	}

	resp := &protocol.RewindSessionResponse{
		OK:        true,
		SessionID: sessionID,
	}

	// Step A: Optional workspace restore first (capturing preRestoreSHA so we can atomically roll back if Step B fails).
	rollbackWorkspaceOnErr := func() {}
	if req.RestoreWorkspace {
		preRestoreID, rollback, rpcErr := m.restoreWorkspaceForRewind(ctx, agentType, sessionID, cs, targetMsg, req.TargetSeq)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp.PreRestoreCheckpointID = preRestoreID
		resp.WorkspaceRestored = true
		rollbackWorkspaceOnErr = rollback
	}

	// Step B: Optional conversation rewind.
	if req.RewindConversation {
		rt := m.runtimeMgr()
		if rt != nil && rt.SupportsNativeRevert(agentType) {
			if rpcErr := m.revertNativeConversation(ctx, rt, agentType, sessionID, cs, allMsgs, targetMsg, userTurnIdx, req.TargetSeq); rpcErr != nil {
				rollbackWorkspaceOnErr()
				return nil, rpcErr
			}
			resp.ConversationRewound = true
			resp.PendingRebind = false
			resp.RestoredPromptText = targetMsg.Markdown
		} else {
			if m.state == nil {
				rollbackWorkspaceOnErr()
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "state store not configured"}
			}
			if err := m.state.SetPendingRewind(agentType, sessionID, req.TargetSeq, targetMsg.Markdown); err != nil {
				rollbackWorkspaceOnErr()
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
			}
			m.ClearPendingUserMessages(agentType, sessionID)
			resp.ConversationRewound = true
			resp.PendingRebind = true
			resp.RestoredPromptText = targetMsg.Markdown
		}
	}

	m.clearPromptQueue(ctx, agentType, sessionID)
	m.recordAudit("rewind_session", "ok", fmt.Sprintf("agent=%s session=%s target_seq=%d conv=%v ws=%v pending_rebind=%v",
		agentType, sessionID, req.TargetSeq, resp.ConversationRewound, resp.WorkspaceRestored, resp.PendingRebind))
	m.NotifySessionStateChanged(ctx, agentType, sessionID)

	m.mu.RLock()
	latestCS, exists := m.sessions[m.runs.Key(agentType, sessionID)]
	m.mu.RUnlock()
	if exists {
		cs = latestCS
	}
	summary := m.buildSummary(cs, nil)
	resp.Summary = &summary
	return resp, nil
}

func (m *Manager) cancelPendingRewind(ctx context.Context, agentType, sessionID string, cs cachedSession) (*protocol.RewindSessionResponse, *protocol.RPCError) {
	if m.state != nil {
		if err := m.state.SetPendingRewind(agentType, sessionID, 0, ""); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
	}
	m.ClearPendingUserMessages(agentType, sessionID)
	m.clearPromptQueue(ctx, agentType, sessionID)
	m.recordAudit("rewind_session_cancel", "ok", fmt.Sprintf("agent=%s session=%s", agentType, sessionID))
	m.NotifySessionStateChanged(ctx, agentType, sessionID)
	summary := m.buildSummary(cs, nil)
	return &protocol.RewindSessionResponse{
		OK:        true,
		SessionID: sessionID,
		Summary:   &summary,
	}, nil
}

func (m *Manager) revertNativeConversation(
	ctx context.Context,
	rt RuntimeCoordinator,
	agentType, sessionID string,
	cs cachedSession,
	allMsgs []protocol.ContentMessage,
	targetMsg *protocol.ContentMessage,
	userTurnIdx int,
	targetSeq int64,
) *protocol.RPCError {
	if rpcErr := rt.RevertSession(ctx, agentType, sessionID, cs.rec.ProjectPath, targetMsg.TurnID, userTurnIdx); rpcErr != nil {
		return rpcErr
	}
	// Prune pre_turn checkpoints at/after targetSeq (keeping pre_restore intact for undo).
	if m.state != nil {
		if pruned, err := m.state.PruneCheckpointsFromSeq(agentType, sessionID, targetSeq); err == nil && len(pruned) > 0 {
			if cpMgr := m.checkpointMgr(); cpMgr != nil {
				cpMgr.DeleteRefs(ctx, cs.rec.ProjectPath, pruned)
			}
		}
		var lastContentSeq, lastUserSeq int64
		var lastAssistantMD string
		for _, msg := range allMsgs {
			if msg.Seq >= targetSeq {
				break
			}
			if msg.Role == "user" {
				lastUserSeq = msg.Seq
			} else if msg.Role == "assistant" {
				lastContentSeq = msg.Seq
				lastAssistantMD = msg.Markdown
			}
		}
		_ = m.state.ResetCursorsAfterRewind(agentType, sessionID, lastContentSeq, lastAssistantMD, lastUserSeq)
	}
	m.ClearPendingUserMessages(agentType, sessionID)
	m.scanAll(ctx, false)
	return nil
}

// executeACPRebindSend transparently spawns a replacement ACP session S2 carrying the truncated
// 1..K-1 history prefix, hides S1, migrates metadata/checkpoints, dispatches the prompt, and emits session.rebound.
func (m *Manager) executeACPRebindSend(
	ctx context.Context,
	agentType, oldSessionID string,
	cs cachedSession,
	st *store.SessionState,
	text string,
	attachments []protocol.PromptAttachment,
	patch runtime.ConfigPatch,
) (*protocol.SendPromptResponse, *protocol.RPCError) {
	rt := m.runtimeMgr()
	if rt == nil || !rt.HasNativeDriver(agentType) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "ACP rebind requires native interactive runtime"}
	}

	prefixMsgs, err := m.readFullDisplayMessages(agentType, oldSessionID, cs, st, true)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	effectivePatch := mergeInheritedConfigPatch(st, patch)

	// Open fresh replacement ACP session S2 before hiding S1 so failures leave S1 untouched.
	newSessionID, cfgState, rpcErr := rt.OpenNewEmptySession(ctx, agentType, cs.rec.ProjectPath, effectivePatch)
	if rpcErr != nil {
		return nil, rpcErr
	}

	input, rpcErr := m.resolvePromptInput(cs.rec.ProjectPath, text, attachments)
	if rpcErr != nil {
		rt.CloseSession(ctx, agentType, newSessionID)
		return nil, rpcErr
	}
	pendingMarkdown := formatPendingUserMarkdown(text, len(input.Images), input.Files)

	envelope := buildRebindContextEnvelope(prefixMsgs)
	if envelope != "" {
		if strings.TrimSpace(input.Text) != "" {
			input.Text = envelope + "\n\n" + input.Text
		} else {
			input.Text = envelope
		}
	}

	title := strings.TrimSpace(cs.rec.Title)
	if st != nil && strings.TrimSpace(st.SeededTitle) != "" {
		title = strings.TrimSpace(st.SeededTitle)
	}
	if title == "" {
		title = adapters.TruncatePreview(strings.TrimSpace(text), 60)
		if title == "" {
			title = "New Session"
		}
	}

	newState := buildDerivedSessionState(derivedSessionStateOpts{
		agentType:         agentType,
		sessionID:         newSessionID,
		projectPath:       cs.rec.ProjectPath,
		title:             title,
		historyPrefixJSON: marshalHistoryPrefix(prefixMsgs),
		inheritFlags:      true,
		parent:            st,
		cfgState:          cfgState,
	})

	if m.state != nil {
		if err := m.state.SaveReboundSession(newState); err != nil {
			rt.CloseSession(ctx, agentType, newSessionID)
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		// Copy checkpoints strictly before the rewind boundary onto S2 and pin matching Shadow Git refs.
		if st != nil && st.PendingRewindBeforeSeq > 1 {
			if copied, err := m.state.CopyCheckpoints(agentType, oldSessionID, newSessionID, "cp-rb-"+uuid.NewString()[:8], st.PendingRewindBeforeSeq-1); err == nil {
				m.pinCopiedCheckpointRefs(ctx, cs.rec.ProjectPath, copied)
			}
		}
	}

	// Capture pre-turn workspace checkpoint for S2's new user turn.
	baseLastSeq := int64(len(prefixMsgs))
	nextUserSeq := baseLastSeq + 1
	_ = m.capturePreTurnCheckpoint(ctx, agentType, newSessionID, cs.rec.ProjectPath, nextUserSeq)

	newKey := m.runs.Key(agentType, newSessionID)
	pendingID := m.enqueuePendingUserMessage(newKey, pendingMarkdown, countUserMessages(prefixMsgs), baseLastSeq, false)

	if rpcErr := rt.SendPrompt(ctx, agentType, newSessionID, cs.rec.ProjectPath, input, effectivePatch); rpcErr != nil {
		m.removePendingUserMessage(newKey, pendingID)
		if m.state != nil {
			if deletedIDs, _ := m.state.DeleteSessionCheckpoints(agentType, newSessionID); len(deletedIDs) > 0 {
				if cpMgr := m.checkpointMgr(); cpMgr != nil {
					cpMgr.DeleteRefs(ctx, cs.rec.ProjectPath, deletedIDs)
				}
			}
			_ = m.state.DeleteSessionState(agentType, newSessionID)
		}
		rt.CloseSession(ctx, agentType, newSessionID)
		return nil, rpcErr
	}

	// Prompt accepted on S2: supersede & hide S1, reclaim S1's old shadow refs, and close S1's live handle.
	if m.state != nil {
		_ = m.state.MarkSuperseded(agentType, oldSessionID, newSessionID)
		if oldCPIDs, err := m.state.DeleteSessionCheckpoints(agentType, oldSessionID); err == nil && len(oldCPIDs) > 0 {
			if cpMgr := m.checkpointMgr(); cpMgr != nil {
				cpMgr.DeleteRefs(ctx, cs.rec.ProjectPath, oldCPIDs)
			}
		}
	}
	m.ClearPendingUserMessages(agentType, oldSessionID)
	m.clearPromptQueue(ctx, agentType, oldSessionID)
	rt.CloseSession(ctx, agentType, oldSessionID)

	newCS := m.syntheticCachedSession(newState)
	newCS.rec.Status = "running"
	newCS.rec.UpdatedAt = m.now().Unix()
	m.mu.Lock()
	m.sessions[newKey] = newCS
	m.mu.Unlock()

	summary := m.buildSummary(newCS, &newState)
	m.recordAudit("rewind_rebind_send", "ok", fmt.Sprintf("agent=%s old=%s new=%s prefix_msgs=%d", agentType, oldSessionID, newSessionID, len(prefixMsgs)))

	if m.emit != nil {
		m.emit(ctx, "session.rebound", protocol.SessionReboundEvent{
			MachineID:    m.currentConfig().MachineID,
			AgentType:    agentType,
			OldSessionID: oldSessionID,
			NewSessionID: newSessionID,
			Summary:      summary,
		})
	}
	return &protocol.SendPromptResponse{
		OK:               true,
		ReboundSessionID: newSessionID,
		Summary:          &summary,
	}, nil
}
