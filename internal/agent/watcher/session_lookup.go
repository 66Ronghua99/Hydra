package watcher

import (
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *Manager) lookupSessionForAction(agentType, sessionID string) (cachedSession, *store.SessionState, *protocol.RPCError) {
	if _, ok := m.enabledAdapters()[agentType]; !ok {
		return cachedSession{}, nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "adapter not enabled"}
	}
	var st *store.SessionState
	if m.state != nil {
		st, _ = m.state.Get(agentType, sessionID)
	}
	key := m.runs.Key(agentType, sessionID)
	m.mu.RLock()
	cs, ok := m.sessions[key]
	m.mu.RUnlock()
	if !ok {
		// Allow newly seeded ACP forks/rebound sessions before their disk transcript is created.
		if st != nil && !st.Hidden && strings.TrimSpace(st.SeededProjectPath) != "" {
			cs = m.syntheticCachedSession(*st)
			ok = true
		} else if workDir, botOK := m.resolveAuthorizedBotSession(agentType, sessionID, ""); botOK {
			mode := "managed"
			status := "idle"
			if rt := m.runtimeMgr(); rt != nil {
				if rt.HasNativeDriver(agentType) {
					mode = "native"
				}
				if ov, hasOv := rt.OverlaySummary(agentType, sessionID); hasOv && ov.Status != "" {
					status = ov.Status
				}
			}
			if status == "idle" && m.isSessionRunning(agentType, sessionID) {
				status = "running"
			}
			cs = cachedSession{
				rec: adapters.SessionRecord{
					AgentType:   agentType,
					SessionID:   sessionID,
					ProjectPath: workDir,
					Status:      status,
					UpdatedAt:   m.now().Unix(),
					IsAutomated: true,
				},
				mode:               mode,
				effectiveAutomated: true,
			}
			ok = true
		}
	}
	if !ok {
		return cachedSession{}, st, &protocol.RPCError{Code: protocol.ErrNotFound, Message: "session not found"}
	}
	if strings.TrimSpace(cs.rec.ProjectPath) == "" || !m.isSessionPathAllowed(agentType, sessionID, cs.rec.ProjectPath) {
		return cachedSession{}, st, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "session project path outside allowed_roots"}
	}
	return cs, st, nil
}

func (m *Manager) syntheticCachedSession(st store.SessionState) cachedSession {
	prefix := parseHistoryPrefix(st.HistoryPrefixJSON)
	var latestAssistant string
	var latestUserSeq, latestAssistantSeq int64
	var updatedAt int64
	for _, msg := range prefix {
		if msg.Timestamp > updatedAt {
			updatedAt = msg.Timestamp
		}
		if msg.Role == "user" {
			latestUserSeq = msg.Seq
		} else if msg.Role == "assistant" {
			latestAssistantSeq = msg.Seq
			latestAssistant = msg.Markdown
		}
	}
	if updatedAt == 0 {
		updatedAt = m.now().Unix()
	}
	title := strings.TrimSpace(st.SeededTitle)
	if title == "" && len(prefix) > 0 {
		title = adapters.TruncatePreview(prefix[0].Markdown, 60)
	}
	mode := "managed"
	if rt := m.runtimeMgr(); rt != nil && rt.HasNativeDriver(st.AgentType) {
		mode = "native"
	}
	return cachedSession{
		rec: adapters.SessionRecord{
			AgentType:               st.AgentType,
			SessionID:               st.SessionID,
			Title:                   title,
			ProjectPath:             st.SeededProjectPath,
			Status:                  "idle",
			UpdatedAt:               updatedAt,
			Messages:                prefix,
			LatestUserSeq:           latestUserSeq,
			LatestAssistantSeq:      latestAssistantSeq,
			LatestAssistantMarkdown: latestAssistant,
		},
		mode:            mode,
		createdRemotely: st.CreatedRemotely,
	}
}

func (m *Manager) checkSessionIdle(agentType, sessionID string, cs cachedSession) *protocol.RPCError {
	rt := m.runtimeMgr()
	hasActiveRuntime := false
	if rt != nil {
		if ov, ok := rt.OverlaySummary(agentType, sessionID); ok {
			hasActiveRuntime = true
			if ov.Status == "waiting_input" || ov.PendingInteractionCount > 0 {
				return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is waiting for interaction response; answer or abort first"}
			}
			if ov.Status == "running" {
				return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is currently running"}
			}
			if cs.rec.AppDataDir != "" && cs.rec.Status == "running" && cs.rec.UpdatedAt > ov.LastActivityAt {
				return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is currently running"}
			}
		} else if rt.IsSessionWaitingInput(agentType, sessionID) {
			return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is waiting for interaction response; answer or abort first"}
		}
	}
	if (!hasActiveRuntime && cs.rec.Status == "running") || m.isSessionRunning(agentType, sessionID) || m.IsAdapterBackgroundRunning(agentType, sessionID) {
		return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session is currently running"}
	}
	return nil
}

// readFullDisplayMessages loads the merged, envelope-stripped message timeline for (agentType, sessionID)
// optionally applying pending_rewind_before_seq truncation.
func (m *Manager) readFullDisplayMessages(agentType, sessionID string, cs cachedSession, st *store.SessionState, applyPendingRewind bool) ([]protocol.ContentMessage, error) {
	prefix := []protocol.ContentMessage(nil)
	if st != nil && st.HistoryPrefixJSON != "" {
		prefix = parseHistoryPrefix(st.HistoryPrefixJSON)
	}

	var diskMsgs []protocol.ContentMessage
	if strings.TrimSpace(cs.rec.FilePath) != "" {
		adapter, ok := m.enabledAdapters()[agentType]
		if ok && adapters.IsUnderAnyRoot(cs.rec.FilePath, adapter.WatchRoots()) {
			if fresh, err := adapter.ParseSessionFile(cs.rec.FilePath); err == nil && fresh != nil {
				diskMsgs = fresh.Messages
			}
		}
	}

	out := make([]protocol.ContentMessage, 0, len(prefix)+len(diskMsgs))
	for i, msg := range prefix {
		msg.Seq = int64(i + 1)
		out = append(out, msg)
	}
	offset := int64(len(out))
	strippedFirstUser := false
	for _, msg := range diskMsgs {
		if !strippedFirstUser && msg.Role == "user" {
			msg.Markdown = stripRebindContextEnvelope(msg.Markdown)
			strippedFirstUser = true
		}
		msg.Seq += offset
		out = append(out, msg)
	}

	if applyPendingRewind && st != nil && st.PendingRewindBeforeSeq > 0 {
		trimmed := make([]protocol.ContentMessage, 0, len(out))
		for _, msg := range out {
			if msg.Seq < st.PendingRewindBeforeSeq {
				trimmed = append(trimmed, msg)
			}
		}
		out = trimmed
	}

	if m.state != nil && len(out) > 0 {
		if cps, err := m.state.ListPreTurnCheckpoints(agentType, sessionID); err == nil && len(cps) > 0 {
			for i := range out {
				if matchPreTurnCheckpointForMessage(out[i], cps) != nil {
					out[i].HasCheckpoint = true
				}
			}
		}
	}
	return out, nil
}

func findUserTurnOrdinal(msgs []protocol.ContentMessage, targetSeq int64) (targetMsg *protocol.ContentMessage, userTurnIdx int) {
	userIdx := -1
	lastUserTurnID := ""
	for i := range msgs {
		if msgs[i].Role == "user" {
			tid := strings.TrimSpace(msgs[i].TurnID)
			if tid == "" || tid != lastUserTurnID {
				userIdx++
			}
			lastUserTurnID = tid
		}
		if msgs[i].Seq == targetSeq {
			cp := msgs[i]
			return &cp, userIdx
		}
	}
	return nil, -1
}

func mergeInheritedConfigPatch(st *store.SessionState, override runtime.ConfigPatch) runtime.ConfigPatch {
	out := override
	if st == nil {
		return out
	}
	if out.PermissionMode == nil && st.PermissionMode != "" {
		v := st.PermissionMode
		out.PermissionMode = &v
	}
	if out.Model == nil && st.Model != "" {
		v := st.Model
		out.Model = &v
	}
	if out.Effort == nil && st.Effort != "" {
		v := st.Effort
		out.Effort = &v
	}
	if out.AgentMode == nil && st.AgentMode != "" {
		v := st.AgentMode
		out.AgentMode = &v
	}
	return out
}
